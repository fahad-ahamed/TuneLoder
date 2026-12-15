#!/usr/bin/env node
/**
 * TuneLoad Telegram bot — v2 "zero-typing" edition.
 *
 * Every interaction happens through INLINE KEYBOARD BUTTONS (live progress
 * included); nothing has to be typed:
 *
 *   video link    →  [320] [256] [192] [128]  + [Cancel]      → tap → downloads
 *   playlist link →  track picker (paged, tap to select ✓, All N, page ◀ ▶)
 *                    [Download N] [Quality ▾] [Cancel]        → tap → downloads
 *   live process  →  the status message is EDITED live: ▓▓▓░░ 45% 1.2MiB/s ETA 8s
 *   queue         →  sending another link while busy QUEUES it (position notice)
 *   cancel        →  [✖ Cancel] kills the active download + clears the queue,
 *                    then lists exactly what was cancelled (with remove buttons
 *                    for individual queue items via /cancel)
 *   retry         →  failures come with a [🔁 Retry N failed] button
 *
 * Chunk system for Telegram's 50MB bot-upload cap is unchanged: bigger tracks
 * are split into ≤45MB parts with ffmpeg stream-copy (unlimited total size).
 *
 * Runs detached (spawned by /api/telegram). Config: data/tgbot.json
 *   { "token": "123:ABC…", "username": "…" }
 *
 * Server copies of every sent file are deleted immediately after the send
 * (auto-clean), so nothing piles up.
 */

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";

// TL_APP_DIR beats cwd — Next standalone chdir()s into .next/standalone (see providers.ts)
const ROOT = process.env.TL_APP_DIR || process.cwd();
// paths are overridable so an isolated test instance can run next to production
const CFG_FILE = process.env.TG_CONFIG_FILE || path.join(ROOT, "data", "tgbot.json");
const LOG_FILE = process.env.TG_LOG_FILE || path.join(ROOT, "data", "tgbot.log");
const PID_FILE = process.env.TG_PID_FILE || path.join(ROOT, "data", "tgbot.pid");
/** per-chat settings persist across bot restarts: { "chatId": { mode, quality, queue } } */
let STATE_FILE = process.env.TG_STATE_FILE || path.join(ROOT, "data", "tgbot-state.json");
/** test hook: point the state file somewhere else (isolated per test case) */
export function _test_stateFile(newPath) {
  if (newPath) STATE_FILE = newPath;
  return STATE_FILE;
}

/** broadcast user registry: { "chatId": { u, f, ls } } — every interaction
 *  upserts it, so /admin → Broadcast (and the auto-migration on bot change)
 *  knows exactly which chats to reach. 0o600: it is PII (usernames). */
let USERS_FILE = process.env.TG_USERS_FILE || path.join(ROOT, "data", "tgbot-users.json"); // let: the test hook re-points it
export function _test_usersFile(newPath) {
  return newPath ? (USERS_FILE = newPath) : USERS_FILE;
}
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); } catch { return {}; }
}
function ensureUser(chatId, from) {
  try {
    const k = String(chatId);
    const users = loadUsers();
    const prev = users[k] ?? {};
    const next = {
      u: from?.username ? String(from.username).slice(0, 64) : prev.u ?? null,
      f: from?.first_name ? String(from.first_name).slice(0, 64) : prev.f ?? null,
      ls: Date.now(),
    };
    // rewrite only on change or when the lastSeen stamp is >5min stale —
    // writing on every tap would churn the file for no benefit
    if (prev.u === next.u && prev.f === next.f && prev.ls && Date.now() - prev.ls < 300_000) return;
    users[k] = next;
    fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
    atomicWrite(USERS_FILE, JSON.stringify(users, null, 2));
  } catch (e) {
    log(`ensureUser: ${e.message}`);
  }
}
export function _test_ensureUser(chatId, from) {
  ensureUser(chatId, from);
}

/** admin-authored broadcast: /api/bot-broadcast writes data/broadcast.json
 *  ({id, text, status:"pending"}) → we deliver it to every known user with
 *  flood-safe pacing. kind:"migration" is the auto note sent when the bot
 *  token changes (old token tells users the new bot's link). */
let BROADCAST_FILE = process.env.TG_BROADCAST_FILE || path.join(ROOT, "data", "broadcast.json"); // let: the test hook re-points it
export function _test_broadcastFile(newPath) {
  return newPath ? (BROADCAST_FILE = newPath) : BROADCAST_FILE;
}
const BROADCAST_POLL_MS = 10_000;
const BROADCAST_GAP_MS = 350; // sendMessage pacing (per-chat limit is the real wall)
const BROADCAST_DEADLINE_MS = 10 * 60_000; // hard stop so one broadcast can't run forever
let broadcastBusy = false;

/** optional user gate: TG_ALLOWED_IDS="12345,67890" (comma/space separated) or
 *  data/tgbot.json { "allowedIds": [...] } restricts the bot to those Telegram
 *  user ids — anyone else gets a "not authorized" note and NOTHING runs (the
 *  old bot answered EVERY Telegram account, including /ip & /link which expose
 *  server infrastructure). Unset/empty = open to everyone (old behaviour). */
const ALLOWED_IDS = (() => {
  const env = String(process.env.TG_ALLOWED_IDS ?? "").trim();
  if (env) return new Set(env.split(/[\s,;]+/).filter(Boolean).map(String));
  try {
    const arr = JSON.parse(fs.readFileSync(CFG_FILE, "utf8")).allowedIds;
    if (Array.isArray(arr) && arr.length) return new Set(arr.map((x) => String(x)));
  } catch { /* no config file yet */ }
  return null; // open to everyone
})();

/** infra commands (/ip, /link) reveal exit IPs, egress config and tunnel URLs.
 *  TG_ADMIN_IDS="123,456" (or data/tgbot.json → { "adminIds": [...] }) locks
 *  them to those senders. When unset they stay available as before (the proxy
 *  URL is always credential-redacted regardless). */
const ADMIN_IDS = (() => {
  const env = String(process.env.TG_ADMIN_IDS ?? "").trim();
  const ids = new Set(env.split(/[\s,;]+/).filter(Boolean).map(String));
  try {
    const arr = JSON.parse(fs.readFileSync(CFG_FILE, "utf8")).adminIds;
    if (Array.isArray(arr)) for (const x of arr) ids.add(String(x));
  } catch { /* no config file yet */ }
  return ids.size ? ids : null;
})();

/** proxy URLs can carry credentials (user:pass@host) — they must never reach
 *  chat output, which is forwarded to Telegram's servers and may be screenshotted */
function redactProxy(u) {
  return String(u || "").replace(/(\/\/[^:/@]+:)[^@\s]*(@)/, "$1***$2");
}

async function deliverBroadcast(token, bc) {
  // a NEWER pending broadcast may have replaced ours between ticks — never
  // clobber it with our "sending" state (the old code erased it → lost)
  try {
    const cur = JSON.parse(fs.readFileSync(BROADCAST_FILE, "utf8"));
    if (cur?.id && cur.id !== bc.id) {
      log(`broadcast ${bc.id}: superseded by ${cur.id} — skipped`);
      return;
    }
  } catch { /* file gone — deliver anyway */ }
  const users = loadUsers();
  const ids = Object.keys(users);
  bc.status = "sending";
  bc.sent = 0;
  bc.failed = 0;
  atomicWrite(BROADCAST_FILE, JSON.stringify(bc, null, 2));
  log(`broadcast ${bc.id}: delivering to ${ids.length} user(s)`);
  for (const id of ids) {
    try {
      const r = await fetch(`${TG_BASE}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: id, text: bc.text }),
        signal: AbortSignal.timeout(30_000),
      }).then((x) => x.json());
      if (r?.ok) {
        bc.sent++;
      } else {
        const ra = Number(r?.parameters?.retry_after) || 0;
        if (ra > 0 && ra <= 30) {
          await sleep((ra + 1) * 1000);
          const r2 = await fetch(`${TG_BASE}/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: id, text: bc.text }),
            signal: AbortSignal.timeout(30_000),
          }).then((x) => x.json());
          if (r2?.ok) bc.sent++;
          else bc.failed++;
        } else {
          bc.failed++;
        }
        // 403/400 (blocked, chat not found) are expected for dead chats —
        // don't spam the log with them; log anything else once
        if (!/blocked|chat not found|kicked|deactivated|peers/i.test(String(r?.description))) {
          log(`broadcast → ${id}: ${String(r?.description).slice(0, 90)}`);
        }
      }
    } catch {
      bc.failed++;
    }
    if (Date.now() - new Date(bc.createdAt ?? Date.now()).getTime() > BROADCAST_DEADLINE_MS) {
      bc.note = "deadline hit — stopped early";
      break;
    }
    await sleep(BROADCAST_GAP_MS);
  }
  bc.finishedAt = Date.now();
  bc.status = "done";
  writeBroadcastFinal(bc);
  log(`broadcast ${bc.id}: done — sent ${bc.sent}, failed ${bc.failed}`);
}

/** final broadcast write that cannot clobber a NEWER pending broadcast the
 *  admin queued while this one was still delivering */
function writeBroadcastFinal(bc) {
  try {
    const cur = JSON.parse(fs.readFileSync(BROADCAST_FILE, "utf8"));
    if (cur?.id && cur.id !== bc.id) return; // a newer broadcast owns the file now
  } catch { /* fall through — plain write */ }
  atomicWrite(BROADCAST_FILE, JSON.stringify(bc, null, 2));
}

async function broadcastTick(token) {
  if (broadcastBusy) return;
  let bc = null;
  try { bc = JSON.parse(fs.readFileSync(BROADCAST_FILE, "utf8")); } catch { return; }
  if (!bc?.id || !bc.text || !bc.status) return;
  if (bc.status === "pending") {
    broadcastBusy = true;
    try {
      await deliverBroadcast(token, bc);
    } catch (e) {
      log(`broadcast error: ${e.message}`);
      try {
        atomicWrite(
          BROADCAST_FILE,
          JSON.stringify({ ...bc, status: "done", finishedAt: Date.now(), note: `error: ${String(e.message).slice(0, 120)}` }, null, 2)
        );
      } catch { /* noop */ }
    } finally {
      broadcastBusy = false;
    }
    return;
  }
  // a "sending" broadcast that never finished = the bot died mid-run → close
  // it out so the next one can start (never re-send: that would double-ping)
  if (bc.status === "sending" && !bc.finishedAt) {
    const age = Date.now() - new Date(bc.createdAt ?? 0).getTime();
    if (age > 15 * 60_000) {
      try {
        atomicWrite(
          BROADCAST_FILE,
          JSON.stringify({ ...bc, status: "done", finishedAt: Date.now(), note: "stale sending state closed" }, null, 2)
        );
      } catch { /* noop */ }
    }
  }
}
export function _test_broadcastTick(token) {
  return broadcastTick(token);
}

// Telegram Bot API base (override for tests; production default unchanged)
const TG_BASE = (process.env.TG_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
const API_BASE = process.env.TUNELOAD_API_BASE || `http://127.0.0.1:${process.env.PORT || 3000}`;
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const FFPROBE_BIN = process.env.FFPROBE_BIN || path.join(path.dirname(FFMPEG_BIN), "ffprobe");
// single-upload ceiling — clamped to Telegram's REAL 50MB upload cap (an
// oversized env value used to make every send fail); files above it leave as
// a direct HTTP transfer instead of being split into parts
export const UPLOAD_LIMIT = Math.min(50, Math.max(1, Number(process.env.TG_UPLOAD_LIMIT_MB) || 49)) * 1024 * 1024;
const QUALITIES = [320, 256, 192, 128];
/** video ladder — but the REAL heights a video offers come from /api/formats;
 *  this is only the validation set (the engine falls back DOWN the ladder ≤H) */
const VIDEO_HEIGHTS = [144, 240, 360, 480, 720, 1080, 1440, 2160];

/* ------------------------------------------------------------------ */
/* dynamic video formats (shared engine endpoint /api/formats)          */
/* the bot and the website always offer the SAME real qualities          */
/* ------------------------------------------------------------------ */

const FMT_TTL_MS = 10 * 60_000;
const fmtCache = new Map(); // videoId → { at, data }
async function getFormats(deps, videoId, force = false) {
  const hit = fmtCache.get(videoId);
  if (!force && hit && Date.now() - hit.at < FMT_TTL_MS) return hit.data;
  try {
    const r = await deps.api("/api/formats", { videoId });
    if (r?.ok && r.data?.ok && r.data?.videoId === videoId) {
      fmtCache.set(videoId, { at: Date.now(), data: r.data });
      if (fmtCache.size > 120) {
        const oldest = fmtCache.keys().next().value;
        if (oldest) fmtCache.delete(oldest);
      }
      return r.data;
    }
  } catch { /* fall through to the stale copy */ }
  return hit?.data ?? null;
}

/* ------------------------------------------------------------------ */
/* job shape: audio {track, quality} · video {track, height, container} */
/* ------------------------------------------------------------------ */

const isVideoJob = (j) => j?.height != null;
const jobKeyOf = (j) =>
  isVideoJob(j)
    ? `${j.track.videoId}:v${j.height}${j.container === "webm" ? "w" : ""}`
    : `${j.track.videoId}:${j.quality}`;
const jobLabel = (j) => (isVideoJob(j) ? `${j.height}p ${j.container === "webm" ? "webm" : "mp4"}` : `${j.quality}kbps`);
/** body for /api/cancel — must match the key the job runs under */
const cancelBody = (j) =>
  isVideoJob(j)
    ? { videoId: j.track.videoId, mode: "video", height: j.height, container: j.container ?? "mp4" }
    : { videoId: j.track.videoId, bitrate: j.quality };
/** build a job from the chat's saved media choice */
const jobFromMedia = (sess, track) =>
  sess.media === "video"
    ? { track, height: sess.vheight, container: sess.vcontainer }
    : { track, quality: sess.quality };
const mediaLabel = (sess) =>
  sess.media === "video" ? `🎬 ${sess.vheight}p ${sess.vcontainer}` : `🎵 ${sess.quality}kbps`;
/** project name shown in every message — refreshed from /api/internal-config
 *  (settings.branding.name, editable in /admin); default keeps the old look */
let BRAND = "TuneLoad";
const PAGE_SIZE = 10; // tracks per picker page

const log = (msg) => {
  // stdout only — spawn stdio already mirrors it into LOG_FILE; appending here
  // too wrote every line twice (duplicate log spam)
  console.log(`[${new Date().toISOString()}] ${msg}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** tmp + rename — a crash mid-write used to tear the JSON, and the next boot
 *  silently reset queues / registries to {} (lost queues, lost broadcast) */
function atomicWrite(file, data, mode = 0o600) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

/** engine-provided filename → bare, dot-free, filesystem-safe basename
 *  (the old replace missed "..", letting a weird name escape the job tmpDir) */
const safeBase = (name) =>
  path.basename(String(name || "file")).replace(/^\.+/, "").replace(/[\\/:*?"<>|]+/g, "_") || "file";

/* ------------------------------------------------------------------ */
/* per-chat settings persistence (mode + quality survive restarts)     */
/* ------------------------------------------------------------------ */

function loadChatState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveChatState(chatId, patch) {
  try {
    const st = loadChatState();
    const k = String(chatId);
    st[k] = { ...(st[k] ?? {}), ...patch };
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    atomicWrite(STATE_FILE, JSON.stringify(st, null, 2));
    log(`chat ${k} state saved: mode=${st[k].mode} quality=${st[k].quality} queue=${(st[k].queue ?? []).length}`);
  } catch { /* noop */ }
}

/**
 * MULTI-USER crash safety: every chat's pending queue AND its in-flight
 * downloads are persisted. On the next boot the actives are re-queued FIRST,
 * so the track that was mid-flight when the bot died is never lost.
 */
function persistQueue(chatId, sess) {
  const row = (j) => ({
    v: j.track.videoId,
    t: j.track.title,
    a: j.track.author,
    d: j.track.duration ?? null,
    // audio jobs carry q (bitrate); video jobs carry h + c (height/container)
    ...(isVideoJob(j) ? { h: j.height, c: j.container ?? "mp4" } : { q: j.quality }),
  });
  saveChatState(chatId, {
    media: sess.media,
    vheight: sess.vheight,
    vcontainer: sess.vcontainer,
    active: [...sess.actives.values()].slice(0, 8).map(row),
    queue: (sess.queue ?? []).slice(0, 200).map(row),
  });
}

/** stored queue rows → real queue jobs (drop anything malformed) */
function reviveQueue(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    if (!r || typeof r.v !== "string" || !/^[a-zA-Z0-9_-]{11}$/.test(r.v)) continue;
    const track = { videoId: r.v, title: String(r.t ?? r.v), author: String(r.a ?? ""), duration: r.d ?? null };
    if (r.h != null && VIDEO_HEIGHTS.includes(r.h)) {
      out.push({ track, height: r.h, container: r.c === "webm" ? "webm" : "mp4" });
    } else if (QUALITIES.includes(r.q)) {
      out.push({ track, quality: r.q });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* youtube url parsing (JS port of src/lib/ytd/providers.ts)           */
/* ------------------------------------------------------------------ */

export function parseYouTubeUrl(raw) {
  const s = String(raw ?? "").trim().replace(/^["'<]+|["'>]+$/g, "");
  if (!s) return { videoId: null, playlistId: null };
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return { videoId: s, playlistId: null };

  let u = null;
  try {
    u = new URL(s.startsWith("http://") || s.startsWith("https://") ? s : `https://${s}`);
  } catch {
    u = null;
  }
  if (!u) {
    const vid = s.match(/(?:v=|be\/|shorts\/|embed\/|live\/)([a-zA-Z0-9_-]{11})/);
    const list = s.match(/[?&]list=([a-zA-Z0-9_-]+)/);
    return { videoId: vid?.[1] ?? null, playlistId: list?.[1] ?? null };
  }

  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  let videoId = null;
  let playlistId = u.searchParams.get("list");

  if (host === "youtu.be") {
    videoId = parts[0] ?? null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") videoId = u.searchParams.get("v");
    else if (["shorts", "embed", "live", "v"].includes(parts[0] ?? "")) videoId = parts[1] ?? null;
  }

  if (videoId && !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) videoId = null;
  if (playlistId && !/^[a-zA-Z0-9_-]{10,}$/.test(playlistId)) playlistId = null;
  return { videoId, playlistId };
}

export function findYouTubeLink(text) {
  for (const tok of String(text ?? "").split(/\s+/)) {
    const t = tok.replace(/^<|>$/g, "");
    if (/youtu\.be|youtube\.com|youtube-nocookie\.com/i.test(t)) return t;
    // bare 11-char video ID — the website accepts it, so the bot does too (parity)
    if (/^[a-zA-Z0-9_-]{11}$/.test(t)) return t;
  }
  return null;
}

/** Spotify track/album/playlist link (open.spotify.com or spotify: URI) */
export function findSpotifyLink(text) {
  for (const tok of String(text ?? "").split(/\s+/)) {
    const t = tok.replace(/^<|>$/g, "");
    if (/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|album|playlist)|spotify:(track|album|playlist)[:/]/i.test(t)) {
      return t;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* youtube SEARCH (source-bot parity)                                  */
/* yt2mp3-bot's "send any text → 5 results as buttons" port: yt-dlp     */
/* flat ytsearch. Uses the engine's maintained egress path             */
/* (data/config.json settings.proxyUrl — TunnelWatch keeps it healthy) */
/* so search survives YouTube IP blocks exactly like downloads do.     */
/* ------------------------------------------------------------------ */

const SEARCH_BIN = process.env.YTDLP_BIN || "yt-dlp";
const SEARCH_LIMIT = 5;

function fmtSearchDur(sec) {
  const s = Math.round(Number(sec));
  if (!Number.isFinite(s) || s <= 0) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
    : `${m}:${String(ss).padStart(2, "0")}`;
}

export function ytSearch(query, limit = SEARCH_LIMIT) {
  return new Promise((resolve, reject) => {
    let proxy = "";
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "config.json"), "utf8"));
      proxy = String(cfg?.settings?.proxyUrl ?? "");
    } catch { /* no config → direct */ }
    const args = [
      "--quiet", "--no-warnings", "--flat-playlist", "--dump-single-json",
      "--force-ipv4", "--socket-timeout", "20", "--retries", "2",
      "--js-runtimes", process.env.YTDLP_JS_RUNTIME || "node",
      ...(proxy ? ["--proxy", proxy] : []),
      `ytsearch${limit}:${String(query).slice(0, 200)}`,
    ];
    execFile(SEARCH_BIN, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(String(err.message || "yt-dlp search failed").slice(0, 120)));
      try {
        const j = JSON.parse(String(stdout || "{}"));
        const out = [];
        for (const e of Array.isArray(j?.entries) ? j.entries : []) {
          if (!e?.id) continue;
          out.push({
            videoId: e.id,
            title: String(e.title ?? "Unknown"),
            author: String(e.channel ?? e.uploader ?? ""),
            duration: fmtSearchDur(e.duration),
          });
          if (out.length >= limit) break;
        }
        resolve(out);
      } catch {
        reject(new Error("search result parse failed"));
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/* network status helpers (source-bot /ip parity)                      */
/* egress path (TunnelWatch-managed), WARP state, exit IPs, tunnels    */
/* ------------------------------------------------------------------ */

function execNow(bin, args, timeout = 12000) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout }, (err, stdout) =>
        resolve({ err, out: String(stdout ?? "").trim() })
      );
    } catch (e) {
      resolve({ err: e, out: "" });
    }
  });
}

/** last trycloudflare URL from a tunnel unit's journal — quick tunnels get a
    fresh hostname on every restart, so the journal is the only source of truth */
async function tunnelUrl(svc) {
  // fast path: tunnel-url.service keeps the CURRENT quick-tunnel URL on disk
  // (updated within 15s of any cloudflared restart) — no 400-line journal scan
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "tunnel-url.json"), "utf8"));
    if (svc === "tunnel-http" && j.url && Date.now() - (j.at ?? 0) < 6 * 3600_000) return j.url;
  } catch { /* no file yet — fall back to the journal */ }
  const r = await execNow("journalctl", ["-u", svc, "--no-pager", "-n", "400", "-o", "cat"], 15000);
  const all = String(r.out ?? "").match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g) ?? [];
  return all.length ? all[all.length - 1] : "";
}

async function ipStatusText() {
  const lines = [];
  let proxyUrl = "";
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "config.json"), "utf8"));
    proxyUrl = String(cfg?.settings?.proxyUrl ?? "");
  } catch { /* default direct */ }
  lines.push(`🛡 Egress: ${redactProxy(proxyUrl) || "direct"}`);

  const warp = await execNow("warp-cli", ["--accept-tos", "status"]);
  lines.push(
    !warp.err && warp.out
      ? `☁️ WARP: ${warp.out.split("\n").join(" · ")}`
      : "☁️ WARP: warp-cli পাওয়া যায়নি"
  );

  const [wip, dip] = await Promise.all([
    execNow("curl", ["-s", "--max-time", "10", "--socks5-hostname", "127.0.0.1:40000", "https://api.ipify.org"]),
    execNow("curl", ["-s", "--max-time", "10", "https://api.ipify.org"]),
  ]);
  lines.push(!wip.err && wip.out ? `🌐 WARP exit IP: ${wip.out}` : "🌐 WARP exit IP: probe ফেল");
  if (!dip.err && dip.out) lines.push(`🏠 Direct IP: ${dip.out}`);

  // TunnelWatch verdict — the log tail shows the freshest probe/rotation notes
  try {
    const tw = await execNow("tail", ["-n", "2", "/var/log/tunnelwatch.log"]);
    if (tw.out) lines.push(`👁 TunnelWatch (সর্বশেষ):\n${tw.out.split("\n").map((l) => `  ${l}`).join("\n")}`);
  } catch { /* unreadable — skip */ }

  const [tWeb, stWeb, stTW] = await Promise.all([
    tunnelUrl("tunnel-http"),
    execNow("systemctl", ["is-active", "tunnel-http"]),
    execNow("systemctl", ["is-active", "tunnelwatch"]),
  ]);
  const dot = (r) => (r.out === "active" ? "✅ active" : `❌ ${r.out || "?"}`);
  if (tWeb) lines.push(`🔗 ${BRAND} web: ${tWeb}`);
  lines.push(`🚇 Tunnels: ${BRAND} ${dot(stWeb)} · TunnelWatch ${dot(stTW)}`);
  return lines.join("\n");
}

/** human-friendly error lines (source-bot parity: live streams get an
    explicit refusal instead of a raw yt-dlp dump) */
function friendlyError(msg) {
  const s = String(msg ?? "");
  if (/live event|is_live|live stream|live now|\blive\b.*premiere/i.test(s))
    return "🛑 লাইভ স্ট্রিম ডাউনলোড করা যায় না / live streams are not supported";
  return s;
}

/* ------------------------------------------------------------------ */
/* single-file delivery — never split, never re-encoded                  */
/* ------------------------------------------------------------------ */

/** plan the transfer for a file above Telegram's upload cap: ONE message,
 *  ONE inline button — the site's streaming endpoint (/api/download-file,
 *  Range/206) serves the untouched original file, byte-for-byte identical,
 *  any size. Pure function → unit-tested in scripts/tgbot_send_test.mjs */
export function buildDirectTransfer(tunnel, meta, size, kind = "audio") {
  const mb = Math.round(size / 1048576);
  const q = meta.quality ? ` · ${meta.quality}` : "";
  const icon = kind === "video" ? "🎬" : "🎵";
  if (!tunnel) {
    // tunnel briefly restarting — NEVER fall back to parts; say so honestly
    return {
      text: `⚠️ ${meta.title}\n${icon}${q} · ${mb}MB\n\nএই ফাইলটা Telegram-এর 50MB আপলোড লিমিটের বাইরে, আর সাইটের টানেল এই মুহূর্তে রিস্টার্ট হচ্ছে। একটু পরে আবার লিঙ্ক দিন — পুরো ফাইল একবারেই পাবেন (কখনো ভাগে ভাগে আসে না)।`,
      keyboard: null,
    };
  }
  const name = String(meta.filename ?? "");
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
  const hM = name.match(/\[(\d{3,4})p\]/i);
  const brM = name.match(/\[(\d{2,3})kbps\]/i);
  const u = new URL("/api/download-file", tunnel);
  u.searchParams.set("v", String(meta.videoId ?? ""));
  let link = "";
  if (hM && meta.videoId && ext) {
    u.searchParams.set("mode", "video");
    u.searchParams.set("h", hM[1]);
    u.searchParams.set("c", ext === "webm" ? "webm" : ext === "mkv" ? "mkv" : "mp4");
    u.searchParams.set("t", String(meta.title ?? ""));
    u.searchParams.set("a", String(meta.author ?? ""));
    link = u.toString();
  } else if (brM && meta.videoId) {
    u.searchParams.set("b", brM[1]);
    u.searchParams.set("t", String(meta.title ?? ""));
    u.searchParams.set("a", String(meta.author ?? ""));
    link = u.toString();
  }
  if (!link) {
    // can't address this exact spec (e.g. [source] m4a) → one-tap website flow
    return {
      text: `📦 ${meta.title}\n${icon}${q} · ${mb}MB\n\nএই ফাইলটা Telegram-এর 50MB আপলোড লিমিটের বাইরে — নিচের বাটনে সাইট খুলে এক চ্যাপে পুরো ফাইল ডাউনলোড করুন:`,
      keyboard: {
        inline_keyboard: [[
          { text: "🌐 TuneLoad সাইটে খুলুন", url: `${tunnel}/?url=${encodeURIComponent(`https://youtu.be/${meta.videoId}`)}` },
        ]],
      },
    };
  }
  return {
    text: `📦 ${meta.title}\n${icon}${q} · ${mb}MB — সম্পূর্ণ এক ফাইল (ভাগ নেই, রি-এনকোড নেই — আসল ফাইলের প্রতিটা বাইট অক্ষত)।\n⬇️ নিচের বাটনে চাপুন — সাইটের সার্ভার থেকে স্ট্রিম হয়ে পুরো ফাইলটা একবারে নামবে।`,
    keyboard: {
      inline_keyboard: [[
        { text: `⬇️ পুরো ফাইল ডাউনলোড (${mb}MB)`, url: link },
      ]],
    },
  };
}

/* ------------------------------------------------------------------ */
/* real transport                                                      */
/* ------------------------------------------------------------------ */

export function realDeps(token) {
  const TG_DEBUG = process.env.TG_DEBUG === "1";
  // Telegram rate limits (HTTP 429 + retry_after) and transient 5xx answers get
  // automatic retries with backoff — a busy bot must never silently drop
  // messages just because it talked too fast for a moment.
  const tgFetch = async (method, params, fileBody = null, attempt = 1) => {
    const MAX_ATTEMPTS = 4;
    try {
      const init = fileBody
        ? { method: "POST", body: fileBody, signal: AbortSignal.timeout(120_000) }
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(params ?? {}),
            signal: AbortSignal.timeout(30_000),
          };
      const t0 = Date.now();
      const r = await fetch(`${TG_BASE}/bot${token}/${method}`, init);
      const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
      if (TG_DEBUG) log(`tgCall ${method} → ${r.ok ? "ok" : `FAIL (${j.description ?? r.status})`} in ${Date.now() - t0}ms`);
      if (!j.ok) {
        // Telegram doesn't always wrap flood control in HTTP 429: it also
        // arrives as error_code 400 with "Too Many Requests: retry after N"
        // in the description (seen 2026-11-30: sendAudio → "Bad Request: too
        // Many Requests: retry after 8" → 19/20 sent, 1 dropped as failed).
        // Parse the description too and treat any "Too Many Requests" as a
        // rate limit, with or without a retry_after parameter.
        const desc = String(j.description ?? "");
        const ra =
          Number(j.parameters?.retry_after) ||
          Number(desc.match(/retry after (\d+)/i)?.[1]) ||
          0;
        const rateLimited =
          j.error_code === 429 || ra > 0 || /too many requests/i.test(desc);
        if (rateLimited && attempt < MAX_ATTEMPTS) {
          const wait = Math.min(20, ra || 2) * 1000 + 250;
          log(`tg ${method}: rate limited — retry ${attempt + 1}/${MAX_ATTEMPTS} in ${Math.round(wait / 100) / 10}s`);
          await sleep(wait);
          return tgFetch(method, params, fileBody, attempt + 1);
        }
        if (r.status >= 500 && attempt < MAX_ATTEMPTS) {
          await sleep(1200 * attempt);
          return tgFetch(method, params, fileBody, attempt + 1);
        }
        throw new Error(`tg ${method}: ${j.description ?? r.status}`);
      }
      return j.result;
    } catch (e) {
      if (TG_DEBUG && !/^tg /.test(String(e.message))) {
        log(`tgCall ${method} error: ${e.message}`);
      }
      throw e;
    }
  };

  // GLOBAL audio-upload pacer: Telegram's per-chat media flood window is
  // ~1 upload/s sustained — a 20-track batch fired back-to-back trips
  // "Too Many Requests: retry after 8" mid-batch (2026-11-30: 19/20 sent,
  // 1 failed). Keep a minimum gap between consecutive audio uploads across
  // ALL chats (each run already chains its own sends; two chats at once
  // still interleave here). The retry_after honoring in tgFetch stays as
  // the second line of defense.
  const AUDIO_SEND_GAP_MS = 500;
  let audioPace = Promise.resolve();

  return {
    tgCall: async (method, params) => tgFetch(method, params),

    sendAudio: (chatId, filePath, meta) => {
      const go = audioPace.then(async () => {
        await sleep(AUDIO_SEND_GAP_MS);
        const buf = fs.readFileSync(filePath);
        const fd = new FormData();
        fd.append("chat_id", String(chatId));
        fd.append("audio", new Blob([buf], { type: "audio/mpeg" }), meta.filename);
        if (meta.title) fd.append("title", String(meta.title).slice(0, 64));
        if (meta.author) fd.append("performer", String(meta.author).slice(0, 64));
        const caption = `${meta.title}${meta.part ? ` · ${meta.part}` : ""} · ${meta.bitrate}kbps · ${BRAND}`;
        fd.append("caption", caption.slice(0, 900));
        return tgFetch("sendAudio", { chat_id: String(chatId) }, fd);
      });
      audioPace = go.then(() => {}, () => {}); // a failed send must not stall the pacer
      return go;
    },

    // VIDEO delivery — same pacer as audio (Telegram's per-chat media flood
    // window applies to every media type). supports_streaming lets big phones
    // start watching before the whole file lands.
    sendVideo: (chatId, filePath, meta) => {
      const go = audioPace.then(async () => {
        await sleep(AUDIO_SEND_GAP_MS);
        const buf = fs.readFileSync(filePath);
        const fd = new FormData();
        fd.append("chat_id", String(chatId));
        fd.append("video", new Blob([buf], { type: /webm$/i.test(meta.filename) ? "video/webm" : "video/mp4" }), meta.filename);
        fd.append("supports_streaming", "true");
        const caption = `${meta.title}${meta.part ? ` · ${meta.part}` : ""} · ${meta.quality} · ${BRAND}`;
        fd.append("caption", caption.slice(0, 900));
        return tgFetch("sendVideo", { chat_id: String(chatId) }, fd);
      });
      audioPace = go.then(() => {}, () => {});
      return go;
    },

    // FILE delivery for video — videos go as DOCUMENTS (files), not streamable
    // video messages: exact filename in the chat, tap-to-download, plays with
    // any external player, no player-quota surprises. Same pacer as audio.
    // (sendVideo stays available for future opt-ins but is not routed here.)
    sendDocument: (chatId, filePath, meta) => {
      const go = audioPace.then(async () => {
        await sleep(AUDIO_SEND_GAP_MS);
        const buf = fs.readFileSync(filePath);
        const fd = new FormData();
        fd.append("chat_id", String(chatId));
        fd.append("document", new Blob([buf], { type: /webm$/i.test(meta.filename) ? "video/webm" : "video/mp4" }), meta.filename);
        const caption = `${meta.title}${meta.part ? ` · ${meta.part}` : ""} · ${meta.quality} · ${BRAND}`;
        fd.append("caption", caption.slice(0, 900));
        return tgFetch("sendDocument", { chat_id: String(chatId) }, fd);
      });
      audioPace = go.then(() => {}, () => {});
      return go;
    },

    api: async (route, body) => {
      const init =
        body === undefined
          ? { method: "GET", headers: internalKeyHeaders() }
          : {
              method: "POST",
              headers: { "Content-Type": "application/json", ...internalKeyHeaders() },
              body: JSON.stringify(body),
            };
      // route-aware timeout + one retry: a hung engine request must never wedge
      // the bot (fetch-audio legitimately runs minutes; everything else is fast)
      // spotify-info is legitimately long too: every Spotify track is
      // YouTube-matched inside the request (ytsearch spawns via a 6-wide pool)
      // — a 50-track playlist ran ~25s warm on the 1GB VPS, so 100+ tracks or
      // one slow YouTube round blew the old 30s cap and the user saw
      // "engine unreachable: The operation was aborted due to timeout"
      // (2026-11-30, Spotify link). Same class of long call as fetch-audio.
      // formats probe legitimately runs long too: full yt-dlp -J extraction
      // (EJS challenge solve) can take up to ~45s on a throttled network
      const isLong = route.includes("fetch-audio") || route.includes("spotify-info") || route.includes("formats");
      // 660s > the engine's 600s per-run yt-dlp cap — one full slow run + its
      // response must still fit inside the bot's window
      const timeoutMs = isLong ? 660_000 : 30_000;
      const DEBUG = process.env.TG_DEBUG === "1";
      const attempt = async (n) => {
        const t0 = Date.now();
        try {
          if (DEBUG) log(`api → ${route} (try ${n})`);
          if (isLong) {
            // undici (global fetch) has a FIXED 300s headersTimeout that used to
            // kill every fetch-audio the backlogged engine answered later than
            // that — the logs show 467 downloads dying at exactly ~300.7s with
            // "fetch failed". Raw node:http has no such cap, so the bot's own
            // timeout is the only limit, same { ok, status, data } contract.
            const res = await httpLong(`${API_BASE}${route}`, body, timeoutMs);
            const ms = Date.now() - t0;
            if (ms > 8_000) log(`slow api ${route}: ${ms}ms`);
            else if (DEBUG) log(`api ← ${route} ${res.status} in ${ms}ms`);
            return res;
          }
          const r = await fetch(`${API_BASE}${route}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
          const data = await r.json().catch(() => ({}));
          const ms = Date.now() - t0;
          if (ms > 8_000) log(`slow api ${route}: ${ms}ms`);
          else if (DEBUG) log(`api ← ${route} ${r.status} in ${ms}ms`);
          return { ok: r.ok, status: r.status, data };
        } catch (e) {
          log(`api ${route} error after ${Date.now() - t0}ms (try ${n}): ${e.message}`);
          return { ok: false, status: 0, data: { error: `engine unreachable: ${e.message}` } };
        }
      };
      let res = await attempt(1);
      if (res.status === 0 && !isLong) {
        await sleep(800);
        res = await attempt(2);
      }
      return res;
    },

    removeFile: (p) => {
      try { fs.rmSync(p, { force: true }); } catch { /* noop */ }
    },

    log,
  };
}

/* ------------------------------------------------------------------ */
/* internal key (server ↔ bot shared secret for /api/fetch-audio)      */
/* ------------------------------------------------------------------ */

let _internalKeyHeaders = null;
function internalKeyHeaders() {
  if (_internalKeyHeaders) return _internalKeyHeaders;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "internal-key.json"), "utf8"));
    if (j?.key) _internalKeyHeaders = { "x-internal-key": j.key };
  } catch { /* server creates it lazily — header missing until then */ }
  return _internalKeyHeaders ?? {};
}

/**
 * Long POST to the engine over raw node:http. Global fetch (undici) enforces a
 * fixed 300s headersTimeout no matter what AbortSignal says — every fetch-audio
 * request the backlogged engine answered after 5 minutes died with
 * "fetch failed" at ~300.7s (467 playlist tracks in data/tgbot.log). node:http
 * has no such cap; req.setTimeout() below is socket-inactivity based and the
 * engine sends nothing until it finishes, so `timeoutMs` (the BOT's choice)
 * is the only limit. Resolves — never rejects — with the same shape the
 * fetch path returns: { ok, status, data }.
 */
function httpLong(url, body, timeoutMs) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const payload = JSON.stringify(body ?? {});
      // https-aware: the long routes used to hang if TUNELOAD_API_BASE was
      // ever https — plain http.request cannot speak TLS
      const req = (u.protocol === "https:" ? https : http).request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...internalKeyHeaders(),
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            let data = {};
            try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* keep {} */ }
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode ?? 0,
              data,
            });
          });
        }
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)));
      req.on("error", (e) =>
        resolve({ ok: false, status: 0, data: { error: `engine unreachable: ${e.message}` } })
      );
      req.write(payload);
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, data: { error: `engine unreachable: ${e.message}` } });
    }
  });
}

/* ------------------------------------------------------------------ */
/* bot logic (testable — deps injectable)                              */
/* ------------------------------------------------------------------ */

const PROGRESS_POLL_MS = 1300; // live progress edit cadence
const EDIT_MIN_MS = 1300;      // Telegram edit rate-limit safety

const HELP = [
  "YouTube / Spotify লিংক পাঠান — বাকিটা বাটনে।",
  "• গানের নাম লিখলেও সার্চ হবে",
  "• 🎵 Audio (MP3 64–320 kbps) বা 🎬 Video (144p–4K MP4/WebM) —",
  "  video resolution গুলো প্রতিটা ভিডিওর আসল ফরম্যাট থেকে আসে",
  "• প্লেলিস্ট → ট্র্যাক বাছুন, তারপর ⬇ Download",
  "• ডাউনলোড চলাকালীন লাইভ % দেখা যায়, ✖ Cancel আছে",
  "• ব্যস্ত থাকলে নতুন লিংক কিউতে ঢুকবে",
  "",
  "কমান্ড: /mode · /quality · /jobs · /status · /cancel · /ip · /link · /search <নাম> · /help",
].join("\n");

function bar(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return "▓".repeat(filled) + "░".repeat(10 - filled);
}

function kb(rows) {
  return { inline_keyboard: rows.map((r) => r.filter(Boolean)) };
}
const B = (text, data) => ({ text, callback_data: data });

const modeBtn = (sess) =>
  B(
    sess.mode === "manual"
      ? "✋ Download mode: MANUAL — tap for Auto"
      : "🤖 Download mode: AUTO — tap for Manual",
    "mode"
  );

const modeText = (sess) =>
  [
    sess.mode === "manual"
      ? [
          "✋ Manual mode চালু —",
          `প্রতিটা লিংক সাথে সাথে ডাউনলোড হবে: ${mediaLabel(sess)}`,
          "কোয়ালিটি/রেজোলিউশন বদলাতে /quality (🎬 Video-ও সেখানেই)।",
        ]
      : [
          "🤖 Auto mode চালু —",
          "ভিডিও → লিংক দিলে 🎵 Audio / 🎬 Video কোয়ালিটি বাছবেন, প্লেলিস্ট → ট্র্যাক বাছবেন।",
          "নিচের বাটনে tap করলে Manual (সাথে সাথে ডাউনলোড)।",
        ],
    "",
    `ডাউনলোড ধরন: ${mediaLabel(sess)} — নিচের 🎵 Audio / 🎬 Video বাটনে বদলান`,
    "✋ Manual + 🎬 Video = প্রতিটা লিংক সরাসরি ভিডিও ডাউনলোড হবে",
  ].flat().join("\n");

/** /mode panel = engine mode + DOWNLOAD MEDIA kind (audio vs video) */
const modePanelRows = (sess) => [
  [modeBtn(sess)],
  [
    B(`${sess.media === "audio" ? "✓ " : ""}🎵 Audio (MP3)`, "mm:audio"),
    B(`${sess.media === "video" ? "✓ " : ""}🎬 Video (${sess.vheight}p)`, "mm:video"),
  ],
];

export function createBot(deps) {
  // deps.sendAudio / deps.sendDocument default to deps.tgCall — the real deps
  // upload multipart files inside these wrappers; a deps object implementing
  // only tgCall (mock tests, embedders) still gets working file delivery
  deps.sendAudio ??= (chatId, file, meta) => deps.tgCall("sendAudio", { chatId, file, meta });
  deps.sendDocument ??= (chatId, file, meta) => deps.tgCall("sendDocument", { chatId, file, meta });
  /** chatId → session */
  const sessions = new Map();
  const chatStore = loadChatState();

  // keep BRAND in sync with /admin → Branding (cheap read, every 30s)
  const refreshBrand = async () => {
    try {
      const c = await deps.api("/api/internal-config");
      const n = c?.data?.branding?.name;
      if (n && typeof n === "string" && n.trim()) BRAND = n.trim();
    } catch { /* keep last known good name */ }
  };
  void refreshBrand();
  const brandTimer = setInterval(refreshBrand, 30_000);
  if (brandTimer.unref) brandTimer.unref();
  const getSession = (chatId) => {
    if (!sessions.has(chatId)) {
      const stored = chatStore[String(chatId)] ?? {};
      sessions.set(chatId, {
        chatId, // sessions know their own chat (queue persistence needs it)
        quality: QUALITIES.includes(stored.quality) ? stored.quality : 320,
        mode: stored.mode === "manual" ? "manual" : "auto", // 🤖 auto | ✋ manual
        // download media kind + video defaults (persisted per chat)
        media: stored.media === "video" ? "video" : "audio", // 🎵 audio | 🎬 video
        vheight: VIDEO_HEIGHTS.includes(stored.vheight) ? stored.vheight : 720,
        vcontainer: stored.vcontainer === "webm" ? "webm" : "mp4",
        fmt: null,           // dynamic format probe for the pending video (from /api/formats)
        picker: null,        // { tracks, selected:Set, page }
        pendingVideo: null,  // { track } awaiting quality choice
        vqOpen: false,       // the video-quality keyboard is showing for pendingVideo/picker
        // restored after a crash/restart: in-flight actives go FIRST (they were
        // furthest along), then the pending queue — nothing is lost anymore
        queue: reviveQueue([...(Array.isArray(stored.active) ? stored.active : []), ...(Array.isArray(stored.queue) ? stored.queue : [])]),
        actives: new Map(),  // jobKey → { track, quality } (parallel downloads)
        runActive: false,    // a queue run is draining (guards pump re-entry)
        lastFailed: [],      // [{ track, quality }] for the Retry button
        searchResults: null,       // { query, results: [{videoId,title,author,duration}] } — type-to-search
        pendingPlaylistLink: null, // watch?v=…&list=… URL awaiting the “video only / full playlist” tap
        cancelRequested: false,
        cancelWasUser: false,
        editAt: 0,           // last live-edit timestamp
        runToken: 0,         // bumped per queue run (stale pollers exit on it)
      });
    }
    return sessions.get(chatId);
  };

  const send = (chatId, text, extra) =>
    deps.tgCall("sendMessage", { chat_id: chatId, text, ...extra }).catch((e) =>
      deps.log(`sendMessage: ${e.message}`)
    );

  const editMsg = async (chatId, messageId, text, markup) => {
    // accept BOTH shapes — some call sites pass kb(...) directly, others pass
    // { reply_markup: kb(...) }; a double-wrapped keyboard makes the REAL
    // Telegram API reject the edit with "Bad Request: can't parse inline
    // keyboard", which silently killed every picker update in production.
    const rm = markup?.inline_keyboard ? markup : (markup?.reply_markup ?? null);
    try {
      await deps.tgCall("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(rm ? { reply_markup: rm } : {}),
      });
    } catch (e) {
      const m = String(e.message);
      if (!/message is not modified|MESSAGE_ID_INVALID|message to edit not found/i.test(m)) {
        deps.log(`editMessageText: ${m.slice(0, 120)}`);
      }
    }
  };

  const answerCb = (id) =>
    deps.tgCall("answerCallbackQuery", { callback_query_id: id }).catch(() => {});

  /* ---------------- keyboards ---------------- */

  /* audio quality keyboard — the classic rows + the 🎬 entry point */
  const qualityRows = (sess) => [
    QUALITIES.map((q) => B(`${sess.quality === q ? "✓ " : ""}${q} kbps`, `q:${q}`)),
    [B("🎬 Video quality…", "media:video")],
    [modeBtn(sess)],
    [B("✖ Cancel", "cx")],
  ];

  /* video quality keyboard — heights ONLY from the real format probe
     (sess.fmt); until it lands nothing is tappable, so an unavailable
     resolution can never be offered as a button */
  const videoQualityRows = (sess) => {
    const fmt = sess.fmt;
    const rows = [];
    if (fmt?.video?.length) {
      const hs = fmt.video.map((v) => v.height);
      for (let i = 0; i < hs.length; i += 4) {
        rows.push(hs.slice(i, i + 4).map((h) => B(`${sess.vheight === h ? "✓ " : ""}${h}p`, `vh:${h}`)));
      }
      const cts = fmt.containers?.length ? fmt.containers : ["mp4"];
      if (cts.length > 1) {
        rows.push(cts.map((c) => B(`${sess.vcontainer === c ? "✓ " : ""}${c.toUpperCase()}`, `vc:${c}`)));
      }
    } else {
      rows.push([B("⏳ Detecting formats…", "noop")]);
    }
    rows.push([B("🎵 Audio instead", "media:audio")]);
    rows.push([modeBtn(sess)]);
    rows.push([B("✖ Cancel", "cx")]);
    return rows;
  };

  const pendingVideoText = (sess) => {
    const pv = sess.pendingVideo;
    if (!pv) return "";
    const t = pv.track;
    let sizeLine = "";
    if (sess.vqOpen && sess.fmt?.video?.length) {
      const v = sess.fmt.video.find((x) => x.height === sess.vheight);
      if (v?.sizeBytes) sizeLine = `\n📦 ~${Math.max(1, Math.round(v.sizeBytes / 1048576))}MB · ${v.height}p ${sess.vcontainer}`;
    }
    return `${sess.vqOpen ? "🎬" : "🎵"} ${t.title}\n👤 ${t.author}${t.duration ? `\n⏱ ${t.duration}` : ""}${sizeLine}\n\n${
      sess.vqOpen ? "Tap a video quality to download:" : "Tap a quality to download — 🎵 Audio or 🎬 Video:"
    }`;
  };

  /* search results (source-bot parity): the list itself is the keyboard */
  const searchRows = (sess) => {
    const sr = sess.searchResults;
    const rows = (sr?.results ?? []).map((r, i) => [
      B(`🎵 ${String(r.title).slice(0, 42)}${r.duration ? ` · ${r.duration}` : ""}`, `s:${i}`),
    ]);
    rows.push([B("✖ Cancel", "cx")]);
    return rows;
  };

  const searchText = (sess) => {
    const sr = sess.searchResults;
    return [
      `🔍 "${sr.query}" — ${sr.results.length}টা রেজাল্ট:`,
      "",
      ...sr.results.map(
        (r, i) =>
          `${i + 1}. ${String(r.title).slice(0, 60)}${r.duration ? ` · ${r.duration}` : ""}${r.author ? `\n   👤 ${r.author}` : ""}`
      ),
      "",
      "Auto mode → quality picker আসবে · Manual mode → সাথে সাথে ডাউনলোড",
    ].join("\n");
  };

  const pickerRows = (sess) => {
    const p = sess.picker;
    const n = p.tracks.length;
    const pages = Math.max(1, Math.ceil(n / PAGE_SIZE));
    const from = p.page * PAGE_SIZE;
    const rows = [];

    // track number buttons (selected → ✓n), 5 per row
    for (let r = 0; r < Math.ceil(Math.min(PAGE_SIZE, n - from) / 5); r++) {
      rows.push(
        Array.from({ length: 5 }, (_, c) => {
          const idx = from + r * 5 + c;
          if (idx >= n) return null;
          const sel = p.selected.has(idx);
          return B(sel ? `✓${idx + 1}` : `${idx + 1}`, `t:${idx}`);
        })
      );
    }

    rows.push([B(`All ${n}`, "all"), B("✓ This page", "pgall")]);
    if (pages > 1) {
      rows.push([
        p.page > 0 ? B("◀ Prev", `p:${p.page - 1}`) : null,
        B(`${p.page + 1}/${pages}`, "noop"),
        p.page + 1 < pages ? B("Next ▶", `p:${p.page + 1}`) : null,
      ]);
    }
    const count = p.selected.size || n;
    rows.push([B(`⬇ Download ${count}`, "go")]);
    rows.push([B(`🎵 ${sess.quality} kbps`, "qual"), B(`🎬 ${sess.vheight}p`, "qualv"), B("✖ Cancel", "cx")]);
    rows.push([modeBtn(sess)]);
    return rows;
  };

  const pickerText = (sess) => {
    const p = sess.picker;
    const total = p.tracks.length;
    const showing = p.tracks.slice(p.page * PAGE_SIZE, p.page * PAGE_SIZE + PAGE_SIZE);
    const lines = showing.map((t, i) => {
      const idx = p.page * PAGE_SIZE + i;
      const mark = p.selected.has(idx) ? "✓ " : "";
      const dur = t.duration ? ` · ${t.duration}` : "";
      return `${mark}${idx + 1}. ${String(t.title).slice(0, 48)}${dur}`;
    });
    return [
      `📋 ${p.title}`,
      `👤 ${p.author} · ${total} tracks${p.selected.size ? ` · ${p.selected.size} selected` : ""}`,
      "",
      ...lines,
      "",
      "Tap numbers to pick · All for everything · then ⬇ Download",
    ].join("\n");
  };

  /* ---------------- queue panel (the /cancel view) ---------------- */

  const queuePanel = (sess) => {
    const actives = [...sess.actives.values()];
    const items = sess.queue;
    const lines = [];
    actives.forEach((a) => lines.push(`▶ now: ${a.track.title.slice(0, 55)}`));
    items.forEach((it, i) => lines.push(`${i + 1}. ${it.track.title.slice(0, 55)}`));
    const text = items.length || actives.length
      ? `Queue (${items.length + actives.length}):\n\n${lines.join("\n").slice(0, 3500)}`
      : "Queue is empty — send a YouTube link.";
    const rows = items.slice(0, 30).map((it, i) => [B(`✖ #${i + 1}`, `rm:${i}`)]);
    if (actives.length || items.length > 1) rows.push([B("🛑 Cancel everything", "cancel")]);
    return { text, markup: kb(rows) };
  };

  /* ---------------- queue + runner ---------------- */

  // MULTI-USER: the engine caches/dedupes per job key (audio id:bitrate,
  // video id:vHEIGHT[w]), so two chats asking for the SAME track at the SAME
  // quality share one engine job. Killing that job because ONE user tapped
  // Cancel would murder the other user's download too — so only send the
  // engine cancel when nobody else is still using the key.
  function jobKeyBusyElsewhere(selfChatId, job) {
    const key = jobKeyOf(job);
    for (const [cid, s] of sessions) {
      if (cid === selfChatId) continue;
      for (const a of s.actives.values()) {
        if (jobKeyOf(a) === key) return true;
      }
      if (s.queue.some((j) => jobKeyOf(j) === key)) return true;
    }
    return false;
  }

  function enqueue(sess, jobs) {
    sess.queue.push(...jobs);
    persistQueue(sess.chatId, sess); // crash-safe: persisted immediately
  }

  function pump(chatId) {
    const sess = getSession(chatId);
    if (sess.runActive) return undefined; // already draining
    sess.runActive = true;
    return runQueue(chatId, sess).finally(() => {
      sess.runActive = false;
    });
  }

  /* per-message edit coalescer: ONE in-flight edit per message, same text is
     skipped entirely (Telegram's "message is not modified" error burned API
     calls for nothing), and Telegram's edit rate limit is respected */
  const editChains = new Map(); // `${chatId}:${messageId}` → { chain, lastText, lastAt }
  function coalescedEdit(chatId, messageId, text, markup, opts = {}) {
    const k = `${chatId}:${messageId}`;
    const st = editChains.get(k) ?? { chain: Promise.resolve(), lastText: null, lastAt: 0 };
    editChains.set(k, st);
    if (st.lastText === text && markup === undefined && !opts.force) return st.chain;
    const wait = Math.max(0, st.lastAt + EDIT_MIN_MS - Date.now());
    st.lastText = text;
    st.chain = st.chain
      .then(() => sleep(wait))
      .then(() => {
        st.lastAt = Date.now();
        return editMsg(chatId, messageId, text, markup);
      })
      .catch(() => {});
    return st.chain;
  }

  async function runQueue(chatId, sess) {
    // Bot queue parallelism — admin-controlled ("Engine settings → botParallel",
    // read fresh at every queue run via /api/internal-config; engine asleep → 2).
    // HISTORY: this used to be hardcoded 1 — naive parallel workers on the 1GB
    // VPS caused swap-thrash + engine timeouts ("engine unreachable"). 2 is the
    // safe default: it hides the sequential Telegram send of track N behind the
    // download+encode of track N+1 without multiplying engine load. The engine
    // keeps its own maxConcurrency gate regardless of this value.
    let conc = 2;
    try {
      const cfg = await deps.api("/api/internal-config");
      const n = Number(cfg?.data?.botParallel);
      if (Number.isInteger(n) && n >= 1 && n <= 4) conc = n;
    } catch { /* engine unreachable → safe default */ }

    const failed = [];
    const skipped = [];
    let done = 0;
    let statusMsgId = null;
    let runDone = false;

    const myToken = ++sess.runToken; // a newer run invalidates this poller
    const live = new Map(); // jobKey → { title, pct, speed, eta, phase, sending }

    const renderText = () => {
      const rows = [...live.values()].slice(0, 4);
      const lines = rows.map((L) => {
        const line = L.sending
          ? "📤 sending to Telegram…"
          : L.phase === "encoding"
            ? L.kind === "video"
              ? "🎬 merging streams…"
              : "🎧 encoding MP3…"
            : L.pct != null
              ? `${bar(L.pct)} ${Math.round(L.pct)}%${L.speed ? ` · ${L.speed}` : ""}${L.eta ? ` · ETA ${L.eta}` : ""}`
              : "🔄 starting…";
        return `▶ ${String(L.title).slice(0, 46)}\n   ${line}`;
      });
      return `⬇ Queue — ✅ ${done} done · ▶ ${live.size} running · ⏳ ${sess.queue.length} waiting\n\n${lines.join("\n\n") || "…"}`;
    };

    // ONE shared in-flight send: parallel workers + the progress poller all
    // await the SAME promise instead of each firing their own sendMessage.
    // Bug history: two workers finishing near-simultaneously both saw
    // statusMsgId === null and each sent its own "⬇ Queue" panel — the loser
    // was orphaned (never edited again) and sat in the chat as a frozen
    // duplicate. With N parallel sends the user got double/triple panels.
    let statusMsgPromise = null;
    const ensureStatusMsg = async () => {
      if (statusMsgId) return statusMsgId;
      if (!statusMsgPromise) {
        statusMsgPromise = deps
          .tgCall("sendMessage", {
            chat_id: chatId,
            text: renderText(),
            reply_markup: kb([[B("🛑 Cancel all", "cancel")]]),
          })
          .then((m) => {
            statusMsgId = m?.message_id ?? null;
            return statusMsgId;
          })
          .catch(() => null)
          .finally(() => {
            statusMsgPromise = null;
          });
      }
      return statusMsgPromise;
    };

    // ONE poller for the whole run: refreshes every active job's engine
    // progress, then publishes a coalesced edit (never same-text spam)
    const poller = (async () => {
      for (;;) {
        await sleep(PROGRESS_POLL_MS);
        if (sess.runToken !== myToken || runDone) return;
        if (!live.size) continue;
        try {
          for (const [key, L] of live) {
            if (L.sending) continue;
            const r = await deps.api(`/api/progress?key=${encodeURIComponent(key)}`);
            const j = r?.data;
            if (j && j.phase !== "idle") {
              L.pct = j.pct;
              L.speed = j.speed;
              L.eta = j.eta;
              L.phase = j.phase;
            }
          }
          const mid = await ensureStatusMsg();
          if (mid) await coalescedEdit(chatId, mid, renderText());
        } catch { /* noop */ }
      }
    })();

    // sends stay SEQUENTIAL (Telegram ordering + rate limits) while downloads
    // run up to `conc` in parallel
    let sendChain = Promise.resolve();

    const worker = async () => {
      for (;;) {
        if (sess.cancelRequested) break;
        const job = sess.queue.shift();
        if (!job) break;
        persistQueue(sess.chatId, sess); // job left the queue → persist
        const key = jobKeyOf(job);
        sess.actives.set(key, job); // the FULL job (audio or video spec)
        persistQueue(sess.chatId, sess); // actives changed → persist
        live.set(key, { title: job.track.title, phase: "starting", kind: isVideoJob(job) ? "video" : "audio" });

        try {
          const res = await fetchTrack(sess, job);
          if (res === "cancelled") {
            skipped.push(job);
            sess.cancelRequested = true; // user wants the WHOLE run gone
            break;
          }
          if (typeof res === "string") {
            // SELF-HEAL (2026-12-01): Spotify-matched uploads die on YouTube
            // (private/removed) and the 14-day match cache keeps serving the
            // same dead videoId — Retry then fails identically forever and a
            // playlist feels like "only one song came down". Ask the engine to
            // forget that stale match, re-search YouTube NOW and re-queue this
            // job once with the fresh upload. Tracks that never came from a
            // Spotify match cost zero searches (the endpoint gates on the cache).
            if (
              !job.track.__rematched &&
              /private|removed|age.?restricted|unavailable|not a video|copyright/i.test(res)
            ) {
              const re = await deps.api("/api/spotify-rematch", {
                title: job.track.title,
                author: job.track.author,
                exclude: job.track.videoId,
              });
              const nv = re?.data?.videoId;
              if (re?.ok && re?.data?.healed && nv && nv !== job.track.videoId) {
                deps.log(`rematch ${job.track.videoId} → ${nv} (${job.track.title.slice(0, 40)}) — retrying with fresh upload`);
                job.track = { ...job.track, videoId: nv, __rematched: true };
                sess.queue.push(job);
                persistQueue(sess.chatId, sess);
                continue;
              }
            }
            failed.push({ ...job, error: friendlyError(res) });
          } else {
            const L = live.get(key);
            if (L) L.sending = true;
            const mid = await ensureStatusMsg();
            if (mid) await coalescedEdit(chatId, mid, renderText());
            const mine = sendChain.then(() => deliverFile(chatId, sess, res, job));
            sendChain = mine.then(() => {}, () => {});
            const sentOk = await mine;
            if (sentOk === true) {
              done++;
              // PIN the live status at the BOTTOM: the delivered audio just
              // landed BELOW the current status message, so delete + re-send
              // it — the fresh copy is last in the chat again (without this,
              // the status block drifts up as files pile in beneath it)
              live.delete(key); // drop the delivered row before re-pinning
              if (statusMsgId) {
                // capture + null BEFORE the async delete: a second worker
                // finishing right now must not edit/delete this dying message
                // or re-send against the stale id
                const mid = statusMsgId;
                statusMsgId = null;
                deps.tgCall("deleteMessage", { chat_id: chatId, message_id: mid }).catch(() => {});
                editChains.delete(`${chatId}:${mid}`);
              }
              await ensureStatusMsg();
            } else {
              failed.push({ ...job, error: friendlyError(String(sentOk).slice(0, 160)) });
            }
          }
        } finally {
          sess.actives.delete(key);
          live.delete(key);
          persistQueue(sess.chatId, sess);
        }
      }
    };

    // SUPERVISOR: keep up to `conc` workers alive while there is work. Bug
    // history: a playlist landing MID-RUN (pump() early-returns on runActive)
    // was drained by the LONE surviving worker of the earlier near-empty queue
    // — the other workers had already exited on empty queue — so a 100-track
    // playlist showed "▶ 1 running" for hours (log: 14:13 single video →
    // 14:15 playlist lands → 14:18 solo drain begins). The supervisor tops
    // workers back up the moment new queue items appear, and re-reads
    // botParallel on top-ups so admin changes apply to a still-running run.
    let alive = 0;
    const spawnWorker = () => {
      alive++;
      worker().finally(() => {
        alive--;
      });
    };
    for (let i = 0; i < conc; i++) spawnWorker();
    let concReadAt = 0;
    for (;;) {
      if (sess.cancelRequested) break;
      if (alive < conc && sess.queue.length > 0) {
        if (Date.now() - concReadAt > 30_000) {
          try {
            const cfg = await deps.api("/api/internal-config");
            const n = Number(cfg?.data?.botParallel);
            if (Number.isInteger(n) && n >= 1 && n <= 4) conc = n;
          } catch { /* keep the last known good value */ }
          concReadAt = Date.now();
        }
        while (alive < conc) spawnWorker();
      }
      if (alive === 0 && sess.queue.length === 0) break;
      await sleep(700);
    }

    // wait for the last sequential send to land before summarizing
    await sendChain.catch(() => {});
    runDone = true;

    const rest = sess.queue.splice(0);
    persistQueue(sess.chatId, sess); // drained/cancelled → persist empty
    const skippedAll = [...skipped, ...rest];
    sess.cancelRequested = false;

    // summaries go out as a FRESH message at the very bottom (after the last
    // delivered file): the old status block above them is deleted first, so
    // the auto-clean notice ends up last in the chat, not buried mid-scroll
    const closeStatus = () => {
      if (statusMsgId) {
        deps.tgCall("deleteMessage", { chat_id: chatId, message_id: statusMsgId }).catch(() => {});
        editChains.delete(`${chatId}:${statusMsgId}`);
        statusMsgId = null;
      }
    };

    if (sess.cancelWasUser) {
      sess.cancelWasUser = false;
      let summary = `✖ Cancelled — ${done} sent, ${failed.length + skippedAll.length} skipped.`;
      if (skippedAll.length) {
        summary += `\n\nSkipped:\n${skippedAll.map((j) => `• ${j.track.title.slice(0, 60)}`).join("\n").slice(0, 3000)}`;
      }
      closeStatus();
      await send(chatId, summary);
      return;
    }

    if (failed.length) {
      sess.lastFailed = failed;
      const errLines = failed
        .slice(0, 8)
        .map((f) => `• ${f.track.title.slice(0, 40)} — ${String(f.error).slice(0, 80)}`)
        .join("\n");
      const text = `⚠️ ${done}/${done + failed.length + skippedAll.length} sent — ${failed.length} failed:\n${errLines}${failed.length > 8 ? `\n… +${failed.length - 8} more` : ""}`;
      const markup = kb([[B(`🔁 Retry ${failed.length} failed`, "retry")]]);
      closeStatus();
      await send(chatId, text, { reply_markup: markup });
    } else if (statusMsgId) {
      closeStatus();
      await send(chatId, `✅ All done — ${done}/${done} sent · server copies auto-deleted.`);
    } else if (done > 0) {
      await send(chatId, `✅ All done — ${done} sent`);
    }
  }

  // Same song twice in one playlist (or two chats at once): the engine's
  // cache dedupes per videoId+bitrate, so parallel fetches receive the SAME
  // on-disk path — the first job's removeFile() then deletes the file under
  // the second job's copyFileSync → ENOENT (seen 2026-12-01: "90/93 sent —
  // 3 failed", duplicate OST tracks in a 93-track list). Fix: serialize
  // same-key fetches here AND self-heal vanished files with one re-fetch.
  const fetchInflight = new Map();

  /**
   * Download one track via the engine (fetch-audio). Does NOT send — sending
   * is sequentialized in the queue runner. Returns "cancelled" | error-string
   * | { file, filename, bitrate }.
   */
  async function fetchTrack(sess, job) {
    const key = jobKeyOf(job);
    while (fetchInflight.has(key)) {
      try { await fetchInflight.get(key); } catch { /* predecessor failed — try our own fetch */ }
    }
    const run = (async () => {
      try {
        const params = () => ({
          videoId: job.track.videoId,
          title: job.track.title,
          author: job.track.author,
          ...(isVideoJob(job)
            ? { mode: "video", height: job.height, container: job.container ?? "mp4" }
            : { bitrate: job.quality }),
        });
        // ENGINE BUSY (503, queue at its load-shedding cap): wait and retry
        // instead of failing the track — the queue drains as other users'
        // jobs finish. 4 tries × 20s ≈ 80s of patience per track.
        let res = null;
        const BUSY_RETRY_MS = Number(process.env.TG_BUSY_RETRY_MS) || 20_000;
        for (let busyTry = 0; busyTry < 4; busyTry++) {
          res = await deps.api("/api/fetch-audio", params());
          if (res.ok || !(res.data?.busy || res.status === 503)) break;
          if (busyTry < 3) {
            deps.log(`fetchTrack ${key}: engine busy (queue full) — retry ${busyTry + 1}/3 in ${Math.round(BUSY_RETRY_MS / 1000)}s`);
            await sleep(BUSY_RETRY_MS);
          }
        }
        if (!res.ok) {
          if (res.data?.cancelled || /cancel/i.test(String(res.data?.error))) return "cancelled";
          throw new Error(res.data?.hint || res.data?.error || `HTTP ${res.status}`);
        }
        let { path: file, filename, bitrate, mode } = res.data;
        let tmpDir = null;
        let privateFile;
        try {
          // MULTI-USER: the engine may hand the SAME cached file to several
          // chats (dedupe per videoId+bitrate). The first chat that finishes
          // deletes the server copy — the next chat would then send a vanished
          // file. So every job works on its OWN temp copy in its OWN directory,
          // deleted after send.
          tmpDir = fs.mkdtempSync(path.join(path.dirname(file), "job-"));
          privateFile = path.join(tmpDir, safeBase(filename));
          fs.copyFileSync(file, privateFile);
        } catch (e) {
          // ENOENT here = the engine's copy vanished between its own existsSync
          // and our copy (a same-song job's removeFile landed first, or the
          // sweeper timer fired). One clean re-fetch heals every variant:
          // cache miss → fresh download → fresh path.
          try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
          deps.log(`fetchTrack ${key}: engine copy vanished (${String(e.message).slice(0, 80)}) — re-fetching`);
          await sleep(1000);
          const retry = await deps.api("/api/fetch-audio", params());
          if (!retry.ok) {
            if (retry.data?.cancelled || /cancel/i.test(String(retry.data?.error))) return "cancelled";
            throw new Error(`re-fetch after vanished file failed: ${retry.data?.hint || retry.data?.error || `HTTP ${retry.status}`}`);
          }
          ({ path: file, filename, bitrate, mode } = retry.data);
          try {
            tmpDir = fs.mkdtempSync(path.join(path.dirname(file), "job-"));
            privateFile = path.join(tmpDir, safeBase(filename));
            fs.copyFileSync(file, privateFile);
          } catch (e2) {
            // a failed SECOND attempt used to leak its fresh tmpDir (only the
            // first attempt's cleanup ran)
            try { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
            throw e2;
          }
        }
        // NOTE: the engine cache copy is intentionally KEPT (the sweeper's
        // TTL + cache cap own it) — repeats land on the cache instantly and
        // the same-song dedupe never has its file pulled out from under it
        return { file: privateFile, tmpDir, filename, bitrate, mode: mode ?? (isVideoJob(job) ? "video" : "audio") };
      } catch (e) {
        deps.log(`fetchTrack ${jobKeyOf(job)} (${job.track.title}) failed: ${String(e.message).slice(0, 120)}`);
        return String(e.message).slice(0, 160);
      }
    })();
    fetchInflight.set(key, run);
    try {
      return await run;
    } finally {
      if (fetchInflight.get(key) === run) fetchInflight.delete(key);
    }
  }

  /** send a fetched file as ONE complete file and clean everything up */
  async function deliverFile(chatId, sess, fetched, job) {
    const { file, tmpDir, filename, bitrate, mode } = fetched;
    try {
      const meta = {
        filename,
        title: job.track.title,
        author: job.track.author,
        // caption quality: video → "720p mp4", audio → "320kbps"
        quality: mode === "video" ? jobLabel(job) : filename.includes("[source]") ? "source m4a" : `${bitrate}kbps`,
        videoId: job.track.videoId, // for the single-file direct-transfer link
      };
      await sendSingleFile(chatId, file, meta, mode === "video" ? "video" : "audio");
      return true;
    } catch (e) {
      return String(e.message).slice(0, 160);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* noop */ }
    }
  }

  /** ONE complete file per download — never split, never re-encoded.
   *  ≤UPLOAD_LIMIT → a single direct Telegram upload (byte-identical).
   *  Above that, Telegram's own 50MB upload cap makes one media upload
   *  impossible, so the file leaves as a DIRECT HTTP TRANSFER: one message,
   *  one inline button — the site's streaming endpoint serves the untouched
   *  original file (Range/206, byte-for-byte, any size). The old ffmpeg
   *  splitter is GONE: it re-wrapped every part (-reset_timestamps → received
   *  bytes ≠ original) and one dropped part = permanently missing data. */
  async function sendSingleFile(chatId, file, meta, kind = "audio") {
    const size = fs.statSync(file).size;
    if (size <= UPLOAD_LIMIT) {
      const send = kind === "video" ? deps.sendDocument : deps.sendAudio;
      await send(chatId, file, meta);
      return 1;
    }
    const mb = Math.round(size / 1048576);
    deps.log(`direct transfer: ${mb}MB ${meta.filename} — single-file HTTP delivery (no chunking)`);
    const tunnel = await tunnelUrl("tunnel-http").catch(() => "");
    const note = buildDirectTransfer(tunnel, meta, size, kind);
    const payload = {
      chat_id: String(chatId),
      text: note.text,
      disable_web_page_preview: true,
    };
    if (note.keyboard) payload.reply_markup = JSON.stringify(note.keyboard);
    await deps.tgCall("sendMessage", payload);
    return 1;
  }

  /* ---------------- link intake ---------------- */

  async function handleLink(chatId, url, placeholderId = null, source = "yt") {
    const sess = getSession(chatId);
    // "spotify" → /api/spotify-info (metadata + YouTube match); the response
    // reuses the exact /api/info shapes, so every branch below is identical
    const info = await deps.api(source === "spotify" ? "/api/spotify-info" : "/api/info", { url });
    if (!info.ok) throw new Error(info.data?.error || "Could not read that link");
    const d = info.data;
    const spTag = source === "spotify" ? "🟢 Spotify · matched on YouTube" : "";

    /* ✋ MANUAL mode: link → download starts INSTANTLY with the saved quality.
       No quality question, no track picker — exactly like a downloader bot. */
    if (sess.mode === "manual") {
      // Manual downloads respect the saved MEDIA kind too: 🎵 audio → bitrate,
      // 🎬 video → height+container (no questions, exactly like before)
      const q = sess.quality;
      if (d.type === "video") {
        const t = d.track;
        const busy = !!(sess.actives.size || sess.queue.length); // actives is a Map — the old `sess.active` never existed, so "queued" wording never showed
        enqueue(sess, [jobFromMedia(sess, t)]);
        await send(
          chatId,
          `✋ Manual mode · ${mediaLabel(sess)}${spTag ? ` · ${spTag}` : ""} — download ${busy ? "queued" : "started"}:\n🎵 ${t.title}\n👤 ${t.author}`
        );
        pump(chatId);
        return;
      }
      const tracks = d.tracks ?? [];
      if (!tracks.length) throw new Error("Playlist came back empty — try a different link");
      const cap = 100; // safety valve for mega-playlists
      const list = tracks.slice(0, cap);
      enqueue(
        sess,
        list.map((t) => jobFromMedia(sess, t))
      );
      const spLine = spTag ? `${spTag} (${d.matchedCount ?? list.length}/${d.trackCount ?? tracks.length} songs)\n` : "";
      const msg = `${spLine}✋ Manual mode · ${mediaLabel(sess)} — queueing ALL ${list.length}${tracks.length > cap ? ` (of ${tracks.length})` : ""} tracks:\n📋 ${d.title}`;
      if (placeholderId) await editMsg(chatId, placeholderId, msg);
      else await send(chatId, msg);
      pump(chatId);
      return;
    }

    if (d.type === "video") {
      const t = d.track;
      const busy = !!(sess.actives.size || sess.queue.length); // actives is a Map (was: nonexistent sess.active)
      sess.pendingVideo = { track: t };
      sess.vqOpen = false;
      // DYNAMIC FORMATS: probe in the background so the 🎬 Video keyboard is
      // ready the instant the user taps it (no page reload, no waiting)
      void getFormats(deps, t.videoId).then((f) => {
        if (sess.pendingVideo?.track.videoId === t.videoId && f) sess.fmt = f;
      });
      const note = busy
        ? "\n\n(downloads are running — this one joins the queue)"
        : "";
      const vtext = `${spTag ? `${spTag}\n` : ""}🎵 ${t.title}\n👤 ${t.author}${t.duration ? `\n⏱ ${t.duration}` : ""}${note}\n\nTap a quality to download — 🎵 Audio or 🎬 Video:`;
      const vkb = { reply_markup: kb(qualityRows(sess)) };
      // the watch+list “video only” tap passes its own message id → EDIT it into
      // the picker instead of stacking another message on top of the choice
      if (placeholderId) await editMsg(chatId, placeholderId, vtext, vkb);
      else await send(chatId, vtext, vkb);
      return;
    }

    // playlist → interactive picker (turn the ⏳ placeholder into the picker)
    const tracks = d.tracks ?? [];
    if (!tracks.length) throw new Error("Playlist came back empty — try a different link");
    sess.picker = {
      tracks,
      title: d.title,
      author: d.author,
      selected: new Set(),
      page: 0,
    };
    const pickerHead = spTag ? `${spTag}\n\n` : "";
    if (placeholderId) {
      await editMsg(chatId, placeholderId, `${pickerHead}${pickerText(sess)}`, { reply_markup: kb(pickerRows(sess)) });
    } else {
      await send(chatId, `${pickerHead}${pickerText(sess)}`, { reply_markup: kb(pickerRows(sess)) });
    }
  }

  /* ---------------- callback routing ---------------- */

  async function handleCallback(chatId, data, messageId, cbId) {
    const sess = getSession(chatId);

    // global: kill the active download + clear the whole queue
    if (data === "cancel") {
      const hasWork = sess.actives.size > 0 || sess.queue.length > 0;
      if (!hasWork) {
        // STALE BUTTON on a finished/cancelled status message: honest reply +
        // clear the dead keyboard. The old code set cancelRequested here, and
        // the NEXT queue run then skipped its first job ("0 sent, 1 skipped").
        sess.cancelRequested = false;
        sess.cancelWasUser = false;
        await answerCb(cbId);
        await editMsg(chatId, messageId, "Nothing is running — queue is empty.", kb([]));
        return;
      }
      sess.cancelRequested = true;
      sess.cancelWasUser = true;
      await answerCb(cbId);
      // immediate visible feedback — the old tap showed nothing (spinner only)
      await editMsg(chatId, messageId, "🛑 Cancelling — stopping downloads and clearing the queue…", kb([]));
      for (const a of sess.actives.values()) {
        if (!jobKeyBusyElsewhere(chatId, a)) {
          // nobody else needs this engine job — kill it for real
          await deps.api("/api/cancel", cancelBody(a)).catch(() => {});
        }
      }
      // (shared job: the other user's download keeps running; this chat just
      // abandons the rest of its queue and stops showing progress)
      return;
    }

    if (data === "retry") {
      const failed = sess.lastFailed.splice(0);
      if (!failed.length) return answerCb(cbId);
      enqueue(sess, failed.map(({ error, ...job }) => job));
      await answerCb(cbId);
      await send(chatId, `🔁 Retrying ${failed.length} track${failed.length > 1 ? "s" : ""}…`);
      pump(chatId);
      return;
    }

    // remove one queue item (from the /cancel queue panel)
    if (data.startsWith("rm:")) {
      const idx = Number(data.slice(3));
      // bounds check — a negative/oversized index used to splice(-1) the LAST item
      if (!Number.isInteger(idx) || idx < 0 || idx >= sess.queue.length) {
        await answerCb(cbId);
        return;
      }
      const removed = sess.queue.splice(idx, 1)[0];
      persistQueue(sess.chatId, sess);
      await answerCb(cbId);
      const panel = queuePanel(sess);
      await editMsg(chatId, messageId, `Removed: ${removed ? removed.track.title.slice(0, 50) : "—"}\n\n${panel.text}`, panel.markup);
      return;
    }

    if (data === "cx") {
      sess.picker = null;
      sess.pendingVideo = null;
      sess.searchResults = null;
      sess.pendingPlaylistLink = null;
      sess.vqOpen = false;
      sess.fmt = null;
      await answerCb(cbId);
      await editMsg(chatId, messageId, "✖ Cancelled. Send a new link anytime.", kb([]));
      return;
    }

    // search result tap (source-bot parity: search → tap → download flow)
    if (data.startsWith("s:")) {
      const r = sess.searchResults?.results?.[Number(data.slice(2))];
      if (!r) {
        await answerCb(cbId);
        await editMsg(chatId, messageId, "⌛ এই সার্চ শেষ হয়ে গেছে — আবার গানের নাম লিখো।");
        return;
      }
      await answerCb(cbId);
      const track = { videoId: r.videoId, title: r.title, author: r.author, duration: r.duration };
      if (sess.mode === "manual") {
        const busy = sess.actives.size > 0 || sess.queue.length > 0;
        enqueue(sess, [jobFromMedia(sess, track)]);
        await editMsg(
          chatId,
          messageId,
          `✋ Manual mode · ${mediaLabel(sess)} — download ${busy ? "queued" : "started"}:\n🎵 ${track.title}\n👤 ${track.author}`
        );
        pump(chatId);
      } else {
        sess.pendingVideo = { track };
        sess.vqOpen = false;
        void getFormats(deps, track.videoId).then((f) => {
          if (sess.pendingVideo?.track.videoId === track.videoId && f) sess.fmt = f;
        });
        await editMsg(
          chatId,
          messageId,
          `🎵 ${track.title}\n👤 ${track.author}${track.duration ? `\n⏱ ${track.duration}` : ""}\n\nTap a quality to download — 🎵 Audio or 🎬 Video:`,
          { reply_markup: kb(qualityRows(sess)) }
        );
      }
      return;
    }

    // watch?v=…&list=… → “🎬 video only” tap (source-bot parity)
    if (data.startsWith("only:")) {
      const vid = data.slice(5);
      await answerCb(cbId);
      if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        await editMsg(chatId, messageId, "⌛ Expired — send the link again.");
        return;
      }
      try {
        // handleLink’s video branch edits THIS message into the quality picker
        await handleLink(chatId, `https://www.youtube.com/watch?v=${vid}`, messageId);
      } catch (e) {
        await editMsg(chatId, messageId, `⚠️ ${String(e.message).slice(0, 300)}`);
      }
      return;
    }

    // watch?v=…&list=… → “📋 full playlist” tap (source-bot parity)
    if (data === "plist") {
      const link = sess.pendingPlaylistLink;
      sess.pendingPlaylistLink = null;
      await answerCb(cbId);
      if (!link) {
        await editMsg(chatId, messageId, "⌛ Expired — send the playlist link again.");
        return;
      }
      await editMsg(chatId, messageId, "⏳ Reading the playlist — fetching the full track list…");
      try {
        await handleLink(chatId, link, messageId);
      } catch (e) {
        await editMsg(chatId, messageId, `⚠️ ${String(e.message).slice(0, 300)}`);
      }
      return;
    }

    if (data === "noop") return answerCb(cbId);

    // download-mode toggle (the ONE button that flips Auto ↔ Manual)
    if (data === "mode") {
      sess.mode = sess.mode === "manual" ? "auto" : "manual";
      saveChatState(chatId, { mode: sess.mode, quality: sess.quality });
      await answerCb(cbId);
      if (sess.picker) {
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
      } else if (sess.pendingVideo) {
        const note = sess.mode === "manual" ? "\n\n✋ Manual ON — next link downloads instantly." : "";
        await editMsg(
          chatId,
          messageId,
          `${pendingVideoText(sess).split("\n\n")[0]}${note}\n\nTap a quality to download — 🎵 Audio or 🎬 Video:`,
          { reply_markup: kb(qualityRows(sess)) }
        );
      } else {
        await editMsg(chatId, messageId, modeText(sess), { reply_markup: kb(modePanelRows(sess)) });
      }
      return;
    }

    // ---- MEDIA KIND from the /mode panel (mm:) — sets the download kind ----
    if (data === "mm:audio" || data === "mm:video") {
      const wantVideo = data === "mm:video";
      sess.media = wantVideo ? "video" : "audio";
      sess.vqOpen = false;
      saveChatState(chatId, { media: sess.media, vheight: sess.vheight, vcontainer: sess.vcontainer, quality: sess.quality, mode: sess.mode });
      await answerCb(cbId);
      await editMsg(chatId, messageId, modeText(sess), { reply_markup: kb(modePanelRows(sess)) });
      return;
    }

    // ---- MEDIA KIND: 🎬 Video ⇄ 🎵 Audio (the separate Audio/Video options) --
    if (data === "media:video" || data === "media:audio") {
      const wantVideo = data === "media:video";
      sess.media = wantVideo ? "video" : "audio";
      sess.vqOpen = wantVideo;
      saveChatState(chatId, { media: sess.media, vheight: sess.vheight, vcontainer: sess.vcontainer, quality: sess.quality, mode: sess.mode });
      await answerCb(cbId);

      // pending video → redraw as the video quality keyboard (probe FIRST if
      // it hasn't landed — only real resolutions become buttons)
      if (sess.pendingVideo) {
        if (wantVideo && !sess.fmt) {
          await editMsg(chatId, messageId, `${pendingVideoText(sess).split("\n\n")[0]}\n\n⏳ Detecting available video formats…`, kb([]));
          const f = await getFormats(deps, sess.pendingVideo.track.videoId, true);
          if (sess.pendingVideo) sess.fmt = f;
        }
        await editMsg(chatId, messageId, pendingVideoText(sess), { reply_markup: kb(wantVideo ? videoQualityRows(sess) : qualityRows(sess)) });
        // SPEED: warm the default video into the engine cache while the user
        // reads the keyboard — a tap on the default height then lands ~instant
        if (wantVideo && sess.fmt && (sess.fmt.durationSec ?? 0) <= 900) {
          void deps
            .api("/api/prefetch", { videoId: sess.pendingVideo.track.videoId, mode: "video", height: sess.vheight, container: sess.vcontainer })
            .catch(() => {});
        }
        return;
      }
      // playlist picker → back to the picker with the media-aware buttons
      if (sess.picker) {
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      await editMsg(chatId, messageId, wantVideo ? "🎬 Video mode — send a YouTube link and tap a resolution." : "🎵 Audio mode — send a link and tap a bitrate.", kb([]));
      return;
    }

    // video quality taps (from the pending-video keyboard or the picker's 🎬)
    if (data.startsWith("vh:")) {
      const h = Number(data.slice(3));
      if (!VIDEO_HEIGHTS.includes(h)) return answerCb(cbId);
      sess.vheight = h;
      sess.vqOpen = true;
      saveChatState(chatId, { vheight: h, vcontainer: sess.vcontainer, media: "video" });
      // picker context: choose the quality for the playlist, back to the picker
      if (sess.picker) {
        sess.media = "video";
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      const pv = sess.pendingVideo;
      sess.pendingVideo = null;
      sess.vqOpen = false;
      if (pv) {
        enqueue(sess, [{ track: pv.track, height: h, container: sess.vcontainer }]); // before awaits — cancel must see it
        await answerCb(cbId);
        pump(chatId);
      } else {
        await answerCb(cbId);
        await send(chatId, `🎬 Default video quality set: ${h}p — links in Video mode download at it instantly.`);
      }
      return;
    }

    // video container taps (mp4/webm) — redraw the video keyboard
    if (data.startsWith("vc:")) {
      const c = data.slice(3) === "webm" ? "webm" : "mp4";
      sess.vcontainer = c;
      saveChatState(chatId, { vcontainer: c });
      await answerCb(cbId);
      if (sess.pendingVideo) {
        await editMsg(chatId, messageId, pendingVideoText(sess), { reply_markup: kb(videoQualityRows(sess)) });
      }
      return;
    }

    // quality taps (work for pending video AND for the open picker)
    if (data.startsWith("q:")) {
      const q = Number(data.slice(2));
      if (!QUALITIES.includes(q)) return answerCb(cbId);
      sess.quality = q;
      saveChatState(chatId, { quality: q, mode: sess.mode, media: sess.media, vheight: sess.vheight, vcontainer: sess.vcontainer });

      if (sess.picker) {
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      const pv = sess.pendingVideo;
      sess.pendingVideo = null;
      if (pv) {
        enqueue(sess, [{ track: pv.track, quality: q }]); // before awaits — cancel must see it
        await answerCb(cbId);
        pump(chatId);
      } else {
        await send(
          chatId,
          `🎚 Default quality set: ${q}kbps${sess.mode === "manual" ? " — links now download instantly (Manual mode)" : ""}`
        );
      }
      return;
    }

    // picker actions (with an expired-picker guard: analysis can take seconds,
    // and a tap that lands before the picker exists must not be silently lost)
    if (!sess.picker && /^(t:|all$|pgall$|p:|go$|qual$|qualv$)/.test(data)) {
      await answerCb(cbId);
      await editMsg(chatId, messageId, "⌛ This track picker has expired — send the playlist link again.");
      return;
    }
    if (sess.picker) {
      const p = sess.picker;
      if (data.startsWith("t:")) {
        const idx = Number(data.slice(2));
        // stale buttons from an older picker must not poison the new one
        if (!Number.isInteger(idx) || idx < 0 || idx >= p.tracks.length) {
          await answerCb(cbId);
          return;
        }
        if (p.selected.has(idx)) p.selected.delete(idx);
        else p.selected.add(idx);
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      if (data === "all") {
        p.selected = new Set(p.tracks.map((_, i) => i));
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      if (data === "pgall") {
        const from = p.page * PAGE_SIZE;
        const to = Math.min(p.tracks.length, from + PAGE_SIZE);
        for (let i = from; i < to; i++) p.selected.add(i);
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      if (data.startsWith("p:")) {
        p.page = Math.max(0, Number(data.slice(2)) || 0);
        await answerCb(cbId);
        await editMsg(chatId, messageId, pickerText(sess), { reply_markup: kb(pickerRows(sess)) });
        return;
      }
      if (data === "qual") {
        await answerCb(cbId);
        await editMsg(chatId, messageId,
          `🎚 Pick quality for this playlist — current: ${sess.quality}kbps`,
          { reply_markup: kb(qualityRows(sess)) });
        return;
      }
      if (data === "qualv") {
        await answerCb(cbId);
        sess.vqOpen = true;
        if (!sess.fmt) {
          // dynamic probe for the playlist's representative (first) track —
          // only the heights it actually has become buttons
          await editMsg(chatId, messageId, "⏳ Detecting available video formats…", kb([]));
          const f = await getFormats(deps, p.tracks[0]?.videoId ?? "", true);
          if (f) sess.fmt = f;
        }
        await editMsg(chatId, messageId,
          `🎬 Pick video quality for this playlist — current: ${sess.vheight}p ${sess.vcontainer}`,
          { reply_markup: kb(videoQualityRows(sess)) });
        return;
      }
      if (data === "go") {
        const sel = p.selected.size ? [...p.selected].sort((a, b) => a - b) : p.tracks.map((_, i) => i);
        // stale picker buttons can hold indexes beyond the CURRENT track list —
        // filter them or jobFromMedia(undefined) crashes the worker outside its try
        const safe = sel.filter((i) => i >= 0 && i < p.tracks.length);
        if (!safe.length) {
          sess.picker = null;
          await answerCb(cbId);
          await editMsg(chatId, messageId, "⌛ This track picker has expired — send the playlist link again.");
          return;
        }
        const jobs = safe.map((i) => jobFromMedia(sess, p.tracks[i]));
        sess.picker = null;
        enqueue(sess, jobs); // synchronously FIRST — a /cancel arriving mid-edit must see the queue
        await answerCb(cbId);
        await editMsg(chatId, messageId, `📦 ${safe.length} track${safe.length > 1 ? "s" : ""} · ${mediaLabel(sess)} — starting queue…`);
        pump(chatId);
        return;
      }
    }

    await answerCb(cbId);
  }

  /* ---------------- YouTube search flow (source-bot parity) ---------------- */

  async function doSearch(chatId, query) {
    const sess = getSession(chatId);
    const waitMsg = await send(chatId, `🔍 খোঁজা হচ্ছে: "${String(query).slice(0, 80)}" … (searching YouTube)`);
    if (!waitMsg?.message_id) return;
    let results;
    try {
      results = await ytSearch(query, SEARCH_LIMIT);
    } catch (e) {
      await editMsg(chatId, waitMsg.message_id, `❌ সার্চ ব্যর্থ (search failed): ${String(e.message).slice(0, 180)}`);
      return;
    }
    if (!results.length) {
      await editMsg(chatId, waitMsg.message_id, `😔 কিছু পাওয়া যায়নি — বানান বদলে দেখো ("${String(query).slice(0, 60)}")`);
      return;
    }
    sess.searchResults = { query: String(query), results };
    await editMsg(chatId, waitMsg.message_id, searchText(sess), { reply_markup: kb(searchRows(sess)) });
  }

  /* ---------------- text / commands ---------------- */

  async function handleText(chatId, rawText, fromId = "") {
    const text = String(rawText ?? "").trim();
    const sess = getSession(chatId);

    if (/^\/start/.test(text)) {
      return send(chatId, `👋 ${BRAND} bot — লিংক পাঠান, বাকিটা বাটনে।\n\n${HELP}`, {
        reply_markup: kb(modePanelRows(sess)),
      });
    }
    if (/^\/help/.test(text)) {
      return send(chatId, HELP);
    }

    if (/^\/cancel/.test(text)) {
      const panel = queuePanel(sess);
      return send(chatId, panel.text, { reply_markup: panel.markup });
    }

    if (/^\/status/.test(text)) {
      const r = await deps.api("/api/status");
      const d = r.data ?? {};
      const q = d.queue ?? {};
      // REAL cookie verdicts (stored by the engine's YouTube probe) — honest
      // per-set state, never a canned "armed" line
      let cookieLine = "";
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "cookies", "sets.json"), "utf8"));
        const rows = Object.entries(meta)
          .sort((a, b) => Number(a[0]) - Number(b[0]))
          .map(([id, m]) => {
            const v = m?.verify;
            if (!v) return `  set #${id} — ⏳ এখনো যাচাই হয়নি`;
            const ago = Math.max(0, Math.round((Date.now() - new Date(v.at).getTime()) / 60000));
            return v.ok
              ? `  set #${id} — ✅ কাজ করছে (${ago}মিনিট আগে যাচাই)`
              : `  set #${id} — ❌ বাদ (${v.kind === "auth" ? "YouTube reject" : v.kind}) · ${String(v.message).slice(0, 70)}`;
          });
        // cap the list — many sets used to blow the 4096-char message limit silently
        if (rows.length) cookieLine = `\nCookie sets (real):\n${rows.slice(0, 12).join("\n")}${rows.length > 12 ? `\n  …+${rows.length - 12} more` : ""}`;
      } catch { /* no meta file — skip */ }
      return send(
        chatId,
        `Engine: yt-dlp ${d.ytdlp ? "✅" : "❌"} · ffmpeg ${d.ffmpeg ? "✅" : "❌"} · cookie sets ${d.cookieSets ?? "—"}\nQueue: ${q.running ?? 0} running · ${q.waiting ?? 0} waiting${cookieLine}\nDownload mode: ${sess.mode === "manual" ? "✋ Manual" : "🤖 Auto"} · Default quality: ${sess.quality}kbps`
      );
    }

    if (/^\/mode/.test(text)) {
      return send(chatId, modeText(sess), { reply_markup: kb(modePanelRows(sess)) });
    }

    if (/^\/quality/.test(text)) {
      return send(chatId, "Tap a default quality — 🎵 audio bitrate or 🎬 video resolution (also offered on every link):", {
        reply_markup: kb([
          QUALITIES.map((x) => B(`${sess.quality === x ? "✓ " : ""}${x} kbps`, `q:${x}`)),
          [2160, 1440, 1080, 720, 480, 360].map((h) => B(`${sess.vheight === h ? "✓ " : ""}${h}p`, `vh:${h}`)),
          [modeBtn(sess)],
        ]),
      });
    }

    if (/^\/search/.test(text)) {
      const q = text.replace(/^\/search(@\w+)?\s*/i, "").trim();
      if (!q) {
        return send(chatId, "🔍 ব্যবহার: /search <গানের নাম> — অথবা সরাসরি নাম লিখে পাঠাও।");
      }
      try {
        await doSearch(chatId, q);
      } catch (e) {
        await send(chatId, `⚠️ ${String(e.message).slice(0, 300)}`);
      }
      return;
    }

    // /ip — source-bot parity: egress path, WARP, exit IPs, tunnel URLs/state.
    // Infra disclosure: when TG_ADMIN_IDS is configured, only those senders
    // get it (the egress line is credential-redacted for everyone either way).
    if (/^\/ip/.test(text)) {
      if (ADMIN_IDS && !ADMIN_IDS.has(String(fromId))) {
        return send(chatId, "⛔ /ip শুধু admin-দের জন্য (TG_ADMIN_IDS দিয়ে কে admin সেট করুন)।");
      }
      const wait = await send(chatId, "🛡 নেটওয়ার্ক স্ট্যাটাস আনা হচ্ছে… (checking egress paths & tunnels)");
      const body = await ipStatusText();
      if (wait?.message_id) await editMsg(chatId, wait.message_id, body);
      else await send(chatId, body);
      return;
    }

    // /link — the website's CURRENT tunnel URL. Quick tunnels rotate whenever
    // cloudflared/tunnelwatch restarts, so a saved old link "doesn't work" —
    // users need a command that always returns the live one.
    if (/^\/link/.test(text)) {
      if (ADMIN_IDS && !ADMIN_IDS.has(String(fromId))) {
        return send(chatId, "⛔ /link শুধু admin-দের জন্য (TG_ADMIN_IDS দিয়ে কে admin সেট করুন)।");
      }
      const url = await tunnelUrl("tunnel-http").catch(() => null);
      return send(
        chatId,
        url
          ? `🌐 ${BRAND} website:\n${url}\n\nসার্ভার রিস্টার্টে লিংক বদলাতে পারে — যেকোনো সময় /link লিখে সর্বশেষ লিংক নিয়ে নাও।`
          : "⚠️ টানেল URL পাওয়া যায়নি — কিছুক্ষণ পরে আবার /link দাও (অথবা /ip দিয়ে নেটওয়ার্ক স্টেটাস দেখো)।"
      );
    }

    // /jobs — source-bot parity: running + queued jobs for this chat
    if (/^\/jobs/.test(text)) {
      const lines = [];
      [...sess.actives.values()].forEach((a) =>
        lines.push(`▶ এখন চলছে: ${a.track.title.slice(0, 55)} · ${jobLabel(a)}`)
      );
      sess.queue.forEach((j, i) =>
        lines.push(`${i + 1}. ⏳ ${j.track.title.slice(0, 55)} · ${jobLabel(j)}`)
      );
      let engineLine = "Engine: unreachable";
      try {
        const r = await deps.api("/api/status");
        const q = r?.data?.queue ?? {};
        engineLine = `Engine: ${q.running ?? 0} running · ${q.waiting ?? 0} waiting · max ${q.max ?? "?"}`;
      } catch { /* keep default */ }
      const failedLine = sess.lastFailed.length
        ? `\n⚠️ আগে ${sess.lastFailed.length}টা ফেল হয়েছে — ⚠️ মেসেজের [🔁 Retry] বাটনে tap করে আবার চালাও।`
        : "";
      const resumeNote = sess.queue.length
        ? "\n💾 কাগুলো সার্ভার রিস্টার্টেও বেঁচে থাকে — অটো resume হবে।"
        : "";
      const head = sess.actives.size || sess.queue.length
        ? `📋 তোমার কাজ — ▶ ${sess.actives.size} চলছে · ⏳ ${sess.queue.length} অপেক্ষমাণ\n`
        : "📭 এই চ্যাটে চলন্ত বা অপেক্ষমাণ কোনো কাজ নেই।\n";
      // Telegram hard-caps one message at 4096 chars — a long queue used to
      // fail silently. Send line-grouped chunks of ≤3,500 chars instead.
      const parts = [head + engineLine, ...lines, failedLine, resumeNote].filter(Boolean);
      let buf = "";
      for (const part of parts) {
        if (buf.length + part.length > 3500 && buf) { await send(chatId, buf); buf = ""; }
        buf += (buf ? "\n" : "") + part;
      }
      if (buf) await send(chatId, buf);
      return;
    }

    const link = findYouTubeLink(text);
    if (link) {
      try {
        // watch?v=…&list=… carries BOTH a video and a playlist — ask which one
        // (source-bot parity: “🎬 শুধু এই ভিডিও / 📋 পুরো প্লেলিস্ট”) instead of
        // silently going playlist-first
        const parsed = parseYouTubeUrl(link);
        if (parsed.videoId && parsed.playlistId) {
          sess.pendingPlaylistLink = link;
          await send(
            chatId,
            "এই লিংকে ভিডিও + প্লেলিস্ট দুটোই আছে — কোনটা?",
            {
              reply_markup: kb([
                [B("🎬 শুধু ভিডিও", `only:${parsed.videoId}`)],
                [B("📋 পুরো প্লেলিস্ট", "plist")],
              ]),
            }
          );
          return;
        }
        // playlists can take a while to analyze (full track list) — give the
        // user instant feedback and turn the placeholder into the picker
        const isPlaylist = /[?&]list=|\/playlist\?/.test(link);
        let placeholder = null;
        if (isPlaylist) {
          placeholder = await send(chatId, "⏳ Reading the playlist — fetching the full track list…");
        }
        await handleLink(chatId, link, placeholder?.message_id ?? null);
      } catch (e) {
        await send(chatId, `⚠️ ${String(e.message).slice(0, 300)}`);
      }
      return;
    }

    // Spotify link → same flow through /api/spotify-info (songs matched on
    // YouTube, then the identical queue/picker/quality machinery runs)
    const spLink = findSpotifyLink(text);
    if (spLink) {
      try {
        const isList = /\/(album|playlist)|spotify:(album|playlist)[:/]/i.test(spLink);
        let placeholder = null;
        if (isList) {
          placeholder = await send(
            chatId,
            "⏳ Spotify পড়া হচ্ছে — গানগুলো YouTube-এ match করা হচ্ছে… (বড় তালিকায় একটু সময় লাগে)"
          );
        }
        await handleLink(chatId, spLink, placeholder?.message_id ?? null, "spotify");
      } catch (e) {
        await send(chatId, `⚠️ ${String(e.message).slice(0, 300)}`);
      }
      return;
    }

    // unknown /command — do NOT feed it into search
    if (/^\/[a-z]/i.test(text) && text.length < 40) {
      return send(chatId, "🤔 অজানা কমান্ড — /help দেখো, অথবা সরাসরি গানের নাম লিখে সার্চ করো।");
    }

    // plain text (no link anywhere) → YouTube search, exactly like the source
    // bot: "send any text, get 5 results as buttons"
    if (text.length >= 2) {
      try {
        await doSearch(chatId, text);
      } catch (e) {
        await send(chatId, `❌ সার্চ ব্যর্থ: ${String(e.message).slice(0, 180)}`);
      }
      return;
    }

    return send(chatId, "Send me a YouTube or Spotify link (video / track / album / playlist) — everything else is buttons.");
  }

  // CRASH RECOVERY: any chat that had a pending queue when the bot died gets
  // it back — session is materialized (reviveQueue already ran), the user is
  // told what happened, and the queue RESUMES immediately.
  for (const [cid, st] of Object.entries(chatStore)) {
    if (Array.isArray(st.queue) && st.queue.length) {
      const sess = getSession(cid);
      if (!sess.queue.length) continue; // nothing survived validation
      deps
        .log(`restoring ${sess.queue.length} queued track(s) for chat ${cid} after restart`);
      send(cid, `🔄 Bot restarted — your queue (${sess.queue.length} track${sess.queue.length > 1 ? "s" : ""}) survived and is resuming now.`);
      pump(cid);
    }
  }

  return { handleText, handleCallback, sessions };
}

/* ------------------------------------------------------------------ */
/* single-instance lock, crash guards, graceful stop                   */
/* ------------------------------------------------------------------ */

const LOCK_FILE = process.env.TG_LOCK_FILE || path.join(ROOT, "data", "tgbot.lock");

/** returns true when THIS process owns the lock (stale locks are broken) */
function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  const create = () => {
    const fd = fs.openSync(LOCK_FILE, "wx");
    fs.writeFileSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  };
  try {
    return create();
  } catch {
    // lock exists → is its pid alive?
    try {
      const pid = Number(fs.readFileSync(LOCK_FILE, "utf8"));
      if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0);
          return false; // a live bot already runs — exit (no duplicates)
        } catch { /* dead pid → stale lock */ }
      }
    } catch { /* unreadable → stale lock */ }
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch { /* noop */ }
    try { return create(); } catch { return false; }
  }
}

process.on("exit", () => {
  // remove the lock ONLY if it is still OURS — an unconditional rm would erase
  // a lock owned by a newer instance (that's how duplicate bots used to appear)
  try {
    if (fs.readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) {
      fs.rmSync(LOCK_FILE, { force: true });
    }
  } catch { /* lock already gone */ }
});
// guards: a crashing update handler must NEVER silently kill the whole bot
process.on("uncaughtException", (e) => {
  log(`uncaughtException (bot keeps running): ${String(e?.stack || e).slice(0, 400)}`);
});
process.on("unhandledRejection", (r) => {
  log(`unhandledRejection (bot keeps running): ${String(r?.message || r).slice(0, 300)}`);
});
process.on("SIGTERM", () => {
  log("SIGTERM — shutting down gracefully");
  process.exit(0);
});

/* ------------------------------------------------------------------ */
/* main loop (long polling)                                            */
/* ------------------------------------------------------------------ */

async function main() {
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
  } catch {
    log("no data/tgbot.json — nothing to do, exiting");
    process.exit(0);
  }
  const token = cfg.token;
  if (!token) {
    log("config has no token — exiting");
    process.exit(0);
  }

  // duplicate-instance protection (supervisor + admin page both spawn us)
  if (!acquireLock()) {
    log("another tgbot instance is already running (lock held) — exiting");
    process.exit(1);
  }

  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch { /* noop */ }

  // broadcast poller: deliver admin /api/bot-broadcast writes (10s cadence);
  // one immediate run catches a pending write that landed while we were down
  broadcastTick(token).catch((e) => log(`broadcastTick: ${e.message}`));
  setInterval(() => broadcastTick(token).catch(() => {}), BROADCAST_POLL_MS).unref?.();

  const me = await fetch(`${TG_BASE}/bot${token}/getMe`, { signal: AbortSignal.timeout(8_000) })
    .then((r) => r.json())
    .catch(() => null);
  if (!me?.ok) {
    log(`getMe failed: ${JSON.stringify(me).slice(0, 200)} — exiting so Settings shows disconnected`);
    process.exit(1);
  }
  log(`connected as @${me.result.username} — engine at ${API_BASE}`);

  const deps = realDeps(token);
  const bot = createBot(deps);

  let offset = 0;
  for (;;) {
    let res = null;
    try {
      const r = await fetch(
        `${TG_BASE}/bot${token}/getUpdates?timeout=25&offset=${offset}`,
        { signal: AbortSignal.timeout(35_000) }
      );
      res = await r.json();
    } catch {
      await sleep(2000);
      continue;
    }
    if (!res || !res.ok) {
      const code = res?.error_code;
      const desc = String(res?.description ?? "unknown");
      log(`getUpdates failed: ${desc}`);
      if (code === 401) process.exit(1); // bad token — nothing to heal
      if (code === 409 && /webhook is active/i.test(desc)) {
        // a leftover webhook (the token was used on some other bot platform
        // before) blocks polling FOREVER — drop it once and keep polling here
        try {
          const d = await fetch(`${TG_BASE}/bot${token}/deleteWebhook`, { method: "POST" })
            .then((r) => r.json());
          log(`deleteWebhook: ${JSON.stringify(d).slice(0, 120)}`);
        } catch (e) {
          log(`deleteWebhook request failed: ${e.message}`);
        }
      } else if (code === 409) {
        process.exit(1); // genuine duplicate poller — lock/sweep owns this case
      }
      if (code === 429) {
        // honor Telegram's retry_after — blind 3s retries deepen the flood
        // window (seen 2026-11-28: 429 × 2 + Bad Gateway storm at 23:45)
        const ra =
          Number(res?.parameters?.retry_after) ||
          Number(String(desc).match(/retry after (\d+)/i)?.[1]) ||
          5;
        await sleep((ra + 1) * 1000);
        continue;
      }
      await sleep(3000);
      continue;
    }
    if (res.result?.length) log(`updates: ${res.result.length} delivered (offset ${offset})`);
    for (const u of res.result ?? []) {
      offset = u.update_id + 1;

      // optional allowlist gate — unauthorized users never reach the handlers
      // (and never enter the broadcast registry via ensureUser)
      if (ALLOWED_IDS) {
        const senderId = String(u.callback_query?.from?.id ?? u.message?.from?.id ?? "");
        if (!senderId || !ALLOWED_IDS.has(senderId)) {
          const denyChat = u.callback_query?.message?.chat?.id ?? u.message?.chat?.id;
          if (Number.isFinite(denyChat)) {
            fetch(`${TG_BASE}/bot${token}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: denyChat, text: "⛔ এই bot টা private — তোমার জন্য নেই।" }),
              signal: AbortSignal.timeout(15_000),
            }).catch(() => {});
          }
          continue;
        }
      }

      // button taps → callback_query
      const cbq = u.callback_query;
      if (cbq?.message?.chat?.id != null && cbq.data) {
        const chatId = cbq.message.chat.id;
        const messageId = cbq.message.message_id;
        ensureUser(chatId, cbq.from); // broadcast registry
        bot
          .handleCallback(chatId, cbq.data, messageId, cbq.id)
          .catch((e) => log(`callback error: ${e.message}`));
        continue;
      }

      const msg = u.message;
      if (!msg?.text) continue;
      const chatId = msg.chat?.id;
      ensureUser(chatId, msg.from); // broadcast registry
      // fire-and-forget so new links keep arriving (and queueing) while busy
      bot.handleText(chatId, msg.text, msg.from?.id ?? "").catch((e) => {
        log(`update error: ${e.message}`);
      });
    }
  }
}

const isMain =
  process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;

if (isMain) {
  main().catch((e) => {
    log(`fatal: ${e.message}`);
    process.exit(1);
  });
}

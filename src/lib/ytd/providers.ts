/**
 * Download engine — "ytdown.to"-style: server-side yt-dlp with tuned speed flags,
 * MULTI cookie sets with auto-switch, on-disk MP3 cache. First healthy
 * provider wins. (No PO-token server, no third-party mirror proxies — the
 * fastest honest path is yt-dlp itself with parallel fragments.)
 *
 * v4 speed pass ("click → download like the online converters"):
 *   - POT provider + cobalt mirror chain REMOVED: the POT supervisor added a
 *     port-probe to every resolve and the mirrors burned up to 24s of 8s
 *     timeouts before a failure verdict. yt-dlp (with the EJS challenge
 *     solver) is now the only path — cookie sets → direct.
 *   - Parallelism up: default engine gate 4 (no cookies) / 2 (cookies armed),
 *     fragment concurrency -N 16, retry backoff 3s/8s, run gap 150ms,
 *     circuit-breaker pause 15s.
 *   - autoPrefetchPlaylist now ON by default (settings.ts) — the server
 *     pre-prepares playlist tracks right after analysis so a click lands on
 *     the on-disk cache (~1s delivery).
 *
 * v3 playlist-survival fixes ("2 downloads then everything fails" root causes):
 *   - VIDEO problems (private/members-only/age-gated/removed) no longer cool
 *     cookie sets down — only real engine rejections do (was: whole playlist
 *     died because two tracks poisoned both sets for 3 minutes).
 *   - Rejections rest the set 45s→90s→180s (growing) instead of a flat 3 min.
 *   - ALL sets cooling → the track WAITS out the nearest cooldown (≤90s)
 *     instead of instant-failing.
 *   - Sticky-set is only cleared when the sticky set itself failed.
 *   - Live settings from the dashboard (concurrency, pacing) apply instantly.
 *
 * v2 reliability fixes (playlist "2 downloads then fail" root causes):
 *   - GLOBAL ENGINE GATE: yt-dlp runs are serialized-ish so YouTube never sees
 *     unbounded parallel hammering from the same IP/cookie account.
 *   - Failure classification: auth-rejections cool a cookie set down,
 *     rate-limit errors less so, transient errors (timeouts) don't poison it.
 *   - Whole-chain retry with backoff before giving up.
 *   - CANCEL support: /api/cancel kills the running yt-dlp for a video.
 *
 * Provider chain (each attempt):
 *   0. on-disk cache                     → instant (repeat downloads)
 *   1. yt-dlp + last-good cookie set      → sticky: the set that worked last time
 *   2. yt-dlp + other cookie sets         → AUTO-SWITCH when a set is rejected
 *   3. yt-dlp direct                      → fastest when the network is clean
 */

import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { updateJob, parseDownloadLine, jobKey } from "./jobs";
import { getSettings, effectiveMaxConcurrency } from "./settings";
import { egressProxyArgs, classifyProxy, recordRun, recordFlip, currentMode } from "./egress";

// Next standalone server.js chdir()s into .next/standalone — resolve the real
// app dir from TL_APP_DIR (exported by start.sh) so data/ survives redeploys
// and matches tgbot/cleanup; falls back to cwd for dev / bare runs.
export const PROJECT_ROOT = process.env.TL_APP_DIR || process.cwd();
export const COOKIE_DIR = path.join(PROJECT_ROOT, "data", "cookies");
const COOKIE_STATE_FILE = path.join(COOKIE_DIR, "state.json");
const COOKIE_META_FILE = path.join(COOKIE_DIR, "sets.json");

const AUDIO_CACHE_DIR = path.join(PROJECT_ROOT, "data", "audio");
export { AUDIO_CACHE_DIR };
/** hard cap for the MP3 cache (evict oldest first) — AUDIO_CACHE_GB env, default 8 GB */
const CACHE_CAP_BYTES =
  Math.max(1, Number(process.env.AUDIO_CACHE_GB) || 8) * 1024 * 1024 * 1024;

const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg"; // PATH lookup (matches YTDLP_BIN); override via .env
/** JS challenge runtime for yt-dlp (needs node ≥22; containers may bundle one → "node:/path/to/dir") */
const JS_RUNTIME = process.env.YTDLP_JS_RUNTIME || "node";

export { JS_RUNTIME };

export function engineBinaries() {
  return { ytdlp: YTDLP_BIN, ffmpeg: FFMPEG_BIN };
}

/* ------------------------------------------------------------------ */
/* media specs — one engine, two kinds of output                        */
/*   audio: yt-dlp → bestaudio → ffmpeg mp3 transcode (existing path)   */
/*   video: yt-dlp → bestvideo+bestaudio → ffmpeg merge (new path)      */
/* Everything downstream (gate, cookie chain, breaker, cancel, cache,   */
/* jobs) is shared — the spec only changes the yt-dlp selector and the  */
/* on-disk cache naming.                                                */
/* ------------------------------------------------------------------ */

export const VIDEO_HEIGHTS = [144, 240, 360, 480, 720, 1080, 1440, 2160] as const;
export type VideoContainer = "mp4" | "webm";
export type MediaSpec =
  | { kind: "audio"; bitrate: number; /** true → serve the original m4a, no re-encode */ passThrough?: boolean }
  | { kind: "video"; height: number; container: VideoContainer };

export function videoJobKey(videoId: string, height: number, container: VideoContainer): string {
  return `${videoId}:v${height}${container === "webm" ? "w" : ""}`;
}

export function mediaKey(videoId: string, spec: MediaSpec): string {
  return spec.kind === "audio" ? jobKey(videoId, spec.bitrate) : videoJobKey(videoId, spec.height, spec.container);
}

/** cache-name prefix for a spec (audio `${id}-${br}[s].`, video `${id}-v{h}[w].`).
 *  The `s` suffix keeps passthrough m4a files under their own prefix so they
 *  can never collide with a same-bitrate encoded mp3 (or a pre-passthrough
 *  fake-upscale one) in the prefix-globbing cache lookup. */
function mediaCachePrefix(videoId: string, spec: MediaSpec): string {
  return spec.kind === "audio"
    ? `${videoId}-${spec.bitrate}${spec.passThrough ? "s" : ""}`
    : `${videoId}-v${spec.height}${spec.container === "webm" ? "w" : ""}`;
}

/** resolved on-disk file for a spec — null when not (yet) in the cache.
 *  Prefix-globs so a video merged into an unexpected container (yt-dlp falls
 *  back to mkv for codecs mp4 can't hold) still resolves honestly. */
function findMediaFile(videoId: string, spec: MediaSpec): string | null {
  const prefixes = spec.kind === "audio"
    ? [`${videoId}-${spec.bitrate}.`, `${videoId}-${spec.bitrate}s.`]
    : [`${mediaCachePrefix(videoId, spec)}.`];
  try {
    for (const f of fs.readdirSync(AUDIO_CACHE_DIR)) {
      if (!prefixes.some((p) => f.startsWith(p))) continue;
      if (f.endsWith(".part") || f.endsWith(".ytdl") || f.includes(".temp.")) continue;
      if (/\.f\d+\./.test(f)) continue; // yt-dlp intermediate (video-only / audio-only fragment)
      const p = path.join(AUDIO_CACHE_DIR, f);
      try { if (fs.statSync(p).size > 0) return p; } catch { /* raced away */ }
    }
  } catch { /* cache dir missing */ }
  return null;
}

/**
 * How many yt-dlp children may run at once. Parallel fragments inside ONE run
 * (-N 16) plus a few parallel runs make single tracks and playlists both land
 * fast — like the online converters. Cookie accounts are more ban-prone under
 * parallel hammering, so the auto default is 2 with cookies armed, 4 without.
 * Hosts override via env, admins override live from the dashboard.
 */
export function maxConcurrency(): number {
  const n = Number(process.env.MAX_CONCURRENCY ?? (listCookieSets().length > 0 ? 2 : 4));
  const auto = Number.isFinite(n) && n >= 1 && n <= 16 ? Math.floor(n) : 4;
  return effectiveMaxConcurrency(auto);
}

export function engineQueueInfo(): { running: number; waiting: number; max: number } {
  const g = gate();
  // jobs parked in withGate wait via waitOrCancel polling, NOT in a queue —
  // the honest waiting count is in-flight minus actually-running (the old
  // `g.queue.length` was always 0, so /admin and the bot's /status lied)
  return { running: g.running, waiting: Math.max(0, inFlightCount() - g.running), max: g.max };
}

/**
 * Load-shedding cap: the maximum number of jobs allowed to sit in the engine
 * at once (running + waiting). HISTORY: there was NO cap — under many parallel
 * users the waiting pile grew without bound, every pile-up held an HTTP
 * request open, and the box died of memory exhaustion (the "everything hangs,
 * even SSH" outage of 2026-12-07). Now the N+1th job is refused immediately
 * with kind:"busy" so the site and bot can show "server busy" and retry
 * instead of silently hanging. Admins override via /admin (queueCap).
 */
export function queueCap(): number {
  const s = getSettings();
  const n = Number(s.queueCap);
  return Number.isFinite(n) && n >= 4 && n <= 100 ? Math.floor(n) : 12;
}

/** true when the engine queue has hit its cap — callers return an honest "busy" */
export function queueIsFull(): boolean {
  return inFlightCount() >= queueCap();
}

/* ------------------------------------------------------------------ */
/* cookie sets (multi, auto-switch)                                     */
/* ------------------------------------------------------------------ */

// module-scoped state survives HMR/bundle-duplication badly (two module
// instances fought over state.json) — this state lives on globalThis instead
const gCookieSt = globalThis as unknown as { __tlMigrated?: boolean; __tlLastGood?: number | null };
function migrateLegacyCookieFile() {
  // old single-file layout: data/cookies.txt → data/cookies/cookies-1.txt
  if (gCookieSt.__tlMigrated) return;
  gCookieSt.__tlMigrated = true;
  try {
    const legacy = path.join(PROJECT_ROOT, "data", "cookies.txt");
    if (fs.existsSync(legacy)) {
      fs.mkdirSync(COOKIE_DIR, { recursive: true });
      const existing = listCookieSets();
      const next = existing.length ? Math.max(...existing) + 1 : 1;
      fs.renameSync(legacy, cookieSetPath(next));
    }
  } catch { /* noop */ }
}

export function listCookieSets(): number[] {
  migrateLegacyCookieFile();
  try {
    return fs
      .readdirSync(COOKIE_DIR)
      .map((f) => f.match(/^cookies-(\d+)\.txt$/)?.[1])
      .filter((x): x is string => !!x)
      .map(Number)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function cookieSetPath(id: number): string {
  return path.join(COOKIE_DIR, `cookies-${id}.txt`);
}

export function cookieSetsInfo() {
  return listCookieSets().map((id) => {
    try {
      const p = cookieSetPath(id);
      const st = fs.statSync(p);
      const lines = fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).length;
      return { id, lines, bytes: st.size, updated: st.mtime.toISOString() };
    } catch {
      return { id, lines: 0, bytes: 0, updated: "" };
    }
  });
}

function lastGoodSet(): number | null {
  if (gCookieSt.__tlLastGood === undefined) {
    try {
      gCookieSt.__tlLastGood =
        JSON.parse(fs.readFileSync(COOKIE_STATE_FILE, "utf8")).lastGoodSet ?? null;
    } catch { gCookieSt.__tlLastGood = null; }
  }
  return gCookieSt.__tlLastGood ?? null;
}

function saveLastGoodSet(id: number | null) {
  gCookieSt.__tlLastGood = id;
  try {
    fs.mkdirSync(COOKIE_DIR, { recursive: true });
    fs.writeFileSync(COOKIE_STATE_FILE, JSON.stringify({ lastGoodSet: id }));
  } catch { /* noop */ }
}

export function cookiesEnabled(): boolean {
  return orderedCookieSets().length > 0;
}

export function activeCookieSet(): number | null {
  return lastGoodSet();
}

/** Forget the sticky set when it was removed / disabled (sign-out, toggle off). */
export function saveLastGoodSetIfRemoved() {
  const sticky = lastGoodSet();
  if (sticky == null) return;
  if (!orderedCookieSets().includes(sticky)) saveLastGoodSet(null);
}

/* per-set origin + label (direct sign-in vs manual cookies.txt) + REAL verdict */
export type CookieSetOrigin = "signin" | "manual";
export type CookieVerdict = { at: string; ok: boolean; kind: string; message: string };
type CookieSetMeta = { origin: CookieSetOrigin; label?: string; createdAt?: string; verify?: CookieVerdict };

/** engine ignores a YouTube-rejected set for this long after its verdict */
const AUTH_VERDICT_TTL_MS = 30 * 60 * 1000;

function readSetMeta(): Record<string, CookieSetMeta> {
  try {
    return JSON.parse(fs.readFileSync(COOKIE_META_FILE, "utf8")) ?? {};
  } catch {
    return {};
  }
}

export function writeCookieSetMeta(id: number, meta: Partial<CookieSetMeta>) {
  try {
    fs.mkdirSync(COOKIE_DIR, { recursive: true });
    const all = readSetMeta();
    all[String(id)] = { ...(all[String(id)] ?? {}), ...meta };
    fs.writeFileSync(COOKIE_META_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
  } catch { /* noop */ }
}

export function cookieSetOrigin(id: number): CookieSetOrigin {
  return readSetMeta()[String(id)]?.origin === "signin" ? "signin" : "manual";
}

export function cookieSetLabel(id: number): string | undefined {
  return readSetMeta()[String(id)]?.label;
}

export function clearCookieSetMeta(id: number) {
  try {
    const all = readSetMeta();
    delete all[String(id)];
    fs.writeFileSync(COOKIE_META_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
  } catch { /* noop */ }
}

/** The last REAL YouTube verdict recorded for this set (probeCookieFile). */
export function cookieSetVerdict(id: number): CookieVerdict | undefined {
  return readSetMeta()[String(id)]?.verify;
}

/** Persist a real probe verdict for a set. */
export function saveCookieVerdict(id: number, v: CookieVerdict) {
  writeCookieSetMeta(id, { verify: v });
}

/**
 * Cookie sets the engine is allowed to use RIGHT NOW, in try-order:
 *   1. sticky last-good set (if its system is still enabled)
 *   2. direct sign-in sessions (freshest sessions first)
 *   3. manual cookies.txt sets
 * Both auth systems are admin toggles (settings.auth) — a disabled system's
 * sets are excluded even when they exist, so admins can A/B them freely.
 * With BOTH toggles off the engine falls back to the unauthenticated chain.
 */
export function orderedCookieSets(): number[] {
  const auth = getSettings().auth;
  if (!auth.manualCookies && !auth.signIn) return [];
  const eligible = listCookieSets().filter((id) => {
    if (cookieSetOrigin(id) === "signin" ? !auth.signIn : !auth.manualCookies) return false;
    // REAL rejection: a fresh probe verdict where YouTube itself refused the
    // session (auth) → the set is excluded from the engine chain until the TTL
    // passes or an admin re-verifies it. rate/video/transient never exile a set.
    const v = cookieSetVerdict(id);
    if (v && !v.ok && v.kind === "auth" && Date.now() - new Date(v.at).getTime() < AUTH_VERDICT_TTL_MS) {
      return false;
    }
    return true;
  });
  if (!eligible.length) return [];
  const lgs = lastGoodSet();
  const sticky = lgs != null && eligible.includes(lgs) ? [lgs] : [];
  const sign = eligible.filter((id) => cookieSetOrigin(id) === "signin" && !sticky.includes(id));
  const manual = eligible.filter((id) => cookieSetOrigin(id) === "manual" && !sticky.includes(id));
  return [...sticky, ...sign, ...manual];
}

/* per-set cooldown with failure classification (v3 — playlist survival):
   - engine rejection ("sign in to confirm…") → set rests, growing with repeats
     (45s → 90s → 180s): brief pauses recover a playlist, 3-min kills didn't
   - rate-limit (429 / throttling)            → shorter rest (30s → 60s → 120s)
   - VIDEO problems (private / members-only / age-gated / removed) → the SET is
     healthy, the video is the problem → NO cooldown (this poisoned playlists!)
   - transient (timeout / network)            → no cooldown (retry freely)     */
type SetHealth = { fails: number; until: number };
const gHealth = globalThis as unknown as { __tlSetHealth?: Map<number, SetHealth> };
function healthMap(): Map<number, SetHealth> {
  return gHealth.__tlSetHealth ?? (gHealth.__tlSetHealth = new Map<number, SetHealth>());
}

const isAuthFailure = (msg: string) =>
  /sign in|not a bot|confirm|use ?\(?-?\)?cookies?|\b403\b/i.test(msg);
const isRateLimit = (msg: string) => /429|too many requests|rate.?limit|throttl/i.test(msg);
/** the video itself can't be downloaded by ANY account — never blame the cookie set */
const isVideoProblem = (msg: string) =>
  /private video|members?.?only|age.?restrict|video (is )?unavailable|content isn.?t available|removed by|premiere|does not exist|no longer available|copyright/i.test(msg);

function noteSetResult(id: number, ok: boolean, errMsg?: string) {
  const m = healthMap();
  const h = m.get(id) ?? { fails: 0, until: 0 };
  if (ok) {
    h.fails = 0;
    h.until = 0;
    m.set(id, h);
    return;
  }
  if (errMsg && isVideoProblem(errMsg)) return; // cookie set stays healthy
  h.fails += 1;
  if (errMsg && isAuthFailure(errMsg)) {
    h.until = Date.now() + Math.min(180_000, 45_000 * 2 ** (h.fails - 1));
  } else if (errMsg && isRateLimit(errMsg)) {
    h.until = Date.now() + Math.min(120_000, 30_000 * 2 ** (h.fails - 1));
  } // transient: no cooldown — the retry handles it
  m.set(id, h);
}
function setCooling(id: number): boolean {
  const h = healthMap().get(id);
  return !!h && h.until > Date.now();
}

/* server-wide circuit breaker: several consecutive failed TRACKS mean the
   IP/account is being throttled as a whole — pause briefly instead of letting
   every remaining playlist track slam the same wall at full speed. */
const gBreaker = globalThis as unknown as { __tlBreaker?: { streak: number; pausedUntil: number } };
function breaker(): { streak: number; pausedUntil: number } {
  return gBreaker.__tlBreaker ?? (gBreaker.__tlBreaker = { streak: 0, pausedUntil: 0 });
}

/* ------------------------------------------------------------------ */
/* URL parsing                                                        */
/* ------------------------------------------------------------------ */

export function parseYouTubeUrl(raw: string): { videoId: string | null; playlistId: string | null } {
  const s = raw.trim().replace(/^["'<]+|["'>]+$/g, "");
  if (!s) return { videoId: null, playlistId: null };

  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return { videoId: s, playlistId: null };

  let u: URL | null = null;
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

  let videoId: string | null = null;
  let playlistId: string | null = u.searchParams.get("list");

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

/* ------------------------------------------------------------------ */
/* engine gate — serialize yt-dlp children (rate-limit friendliness)    */
/* ------------------------------------------------------------------ */

type Gate = { running: number; max: number; waiting: number; lastRunEnd: number };
const gGate = globalThis as unknown as { __tlGate?: Gate };
function gate(): Gate {
  if (!gGate.__tlGate) {
    gGate.__tlGate = { running: 0, max: maxConcurrency(), waiting: 0, lastRunEnd: 0 };
  }
  const g = gGate.__tlGate;
  g.max = maxConcurrency(); // live: dashboard changes apply to the very next run
  return g;
}
const RUN_GAP_MS_DEFAULT = 150; // tiny pacing gap between engine runs (admin overrides live)

async function withGate<T>(key: string | null, fn: () => Promise<T>): Promise<T> {
  const g = gate();
  // queue-position feedback: while a tracked job waits for a slot, publish
  // "queued" + position so /api/progress, the site and the bot can show
  // "আপনার অবস্থান #N" instead of a silent spinner
  const tracked = key != null;
  if (tracked) g.waiting++;
  try {
    // wait for a free slot; the wait itself is cancellable and re-checks the slot
    // after every wake (a released waiter that lost the race loops instead of
    // over-counting g.running — the old code incremented unconditionally)
    for (;;) {
      if (g.running < g.max) break;
      if (tracked) updateJob(key, { phase: "queued", position: g.waiting });
      const cancelled = key
        ? await waitOrCancel(key, 500)
        : await new Promise<boolean>((r) => setTimeout(() => r(false), 500));
      if (cancelled) throw new Error("Cancelled");
    }
    g.running++;
    try {
      const gap = Math.max(RUN_GAP_MS_DEFAULT, getSettings().runGapMs);
      const wait = g.lastRunEnd + gap - Date.now();
      if (wait > 0) {
        const cancelled = key
          ? await waitOrCancel(key, wait)
          : await new Promise<boolean>((r) => setTimeout(() => r(false), wait));
        if (cancelled) throw new Error("Cancelled");
      }
      return await fn();
    } finally {
      g.running--;
      g.lastRunEnd = Date.now();
    }
  } finally {
    if (tracked) g.waiting--;
  }
}

/* ------------------------------------------------------------------ */
/* cancellation — kill the yt-dlp child for a key                      */
/* ------------------------------------------------------------------ */

import type { ChildProcess } from "child_process";
const gRunners = globalThis as unknown as { __tlRunners?: Map<string, ChildProcess> };
function runners(): Map<string, ChildProcess> {
  return gRunners.__tlRunners ?? (gRunners.__tlRunners = new Map<string, ChildProcess>());
}
const gCancelled = globalThis as unknown as { __tlCancelled?: Set<string> };
function cancelledSet(): Set<string> {
  return gCancelled.__tlCancelled ?? (gCancelled.__tlCancelled = new Set<string>());
}

/** Kill a spawned child AND its whole process group. yt-dlp forks its own
 *  ffmpeg for merges/postprocessing — a plain child.kill() orphaned those
 *  children, which kept writing into data/audio after a cancel/timeout.
 *  Engine children are spawned detached (own group), so -pid reaches everyone. */
function killTree(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    return;
  } catch { /* not a group leader / already dead → fall through */ }
  try { child.kill("SIGKILL"); } catch { /* already dead */ }
}

/** cancel an engine job — legacy (videoId, bitrate) = audio; a bare job key
 *  string cancels ANY job (video keys look like `id:v720` / `id:v720w`) */
export function cancelJob(videoIdOrKey: string, bitrate?: number): boolean {
  const key = bitrate != null ? jobKey(videoIdOrKey, bitrate) : videoIdOrKey;
  cancelledSet().add(key);
  updateJob(key, { phase: "cancelled" });
  wakeKey(key); // any wait (gate / breaker / backoff / cooldown) stops immediately
  const child = runners().get(key);
  if (!child) return true; // nothing running → treat as cancelled
  killTree(child);
  return true;
}

function isCancelled(key: string): boolean {
  return cancelledSet().has(key);
}
function clearCancelled(key: string) {
  cancelledSet().delete(key);
}

/* cancellable waits — every "sleep" in the engine registers here so /api/cancel
   wakes it the same instant instead of leaving the job hanging for 6-90 s */
const gWaiters = globalThis as unknown as { __tlWaiters?: Map<string, Set<() => void>> };
function waiters(): Map<string, Set<() => void>> {
  return gWaiters.__tlWaiters ?? (gWaiters.__tlWaiters = new Map<string, Set<() => void>>());
}
function wakeKey(key: string) {
  const set = waiters().get(key);
  if (!set) return;
  for (const w of set) w();
  waiters().delete(key);
}
/** sleep up to `ms`; resolves true as soon as the key is cancelled, false on timeout */
function waitOrCancel(key: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (isCancelled(key)) return resolve(true);
    const set = waiters().get(key) ?? waiters().set(key, new Set()).get(key)!;
    const finish = (cancelled: boolean) => {
      clearTimeout(t);
      set.delete(fire);
      if (set.size === 0) waiters().delete(key);
      resolve(cancelled);
    };
    const fire = () => finish(true);
    set.add(fire);
    const t = setTimeout(() => finish(false), ms);
  });
}

/* ------------------------------------------------------------------ */
/* yt-dlp runner → final mp3 on disk                                   */
/* ------------------------------------------------------------------ */

/** yt-dlp selector + post-processing args per media kind. The AUDIO strings
 *  are byte-identical to the pre-video engine — audio behavior is untouched. */
function ytDlpFormatArgs(spec: MediaSpec): string[] {
  if (spec.kind === "audio") {
    // AUDIO: download the best audio stream + a sidecar thumbnail ONLY — no
    // ExtractAudio postprocessor. Passthrough-vs-MP3 is decided AFTER the
    // download (finalizeAudio) from the file's REAL bitrate, so a cold format
    // probe can never trigger a needless minutes-long LAME encode of a long
    // video (the 2026-12-14 "long videos encode forever" fix).
    // --write-thumbnail (sidecar jpg) instead of --embed-thumbnail: yt-dlp's
    // embedder needs mutagen for opus/webm sources and mutagen is not
    // installed — cover art is embedded in finalize with ffmpeg instead,
    // which is safe for every source container.
    return [
      "-f", "bestaudio[ext=m4a]/bestaudio/best",
      "--write-thumbnail",
      "--convert-thumbnails", "jpg",
      "--add-metadata",
    ];
  }
  // VIDEO: prefer the requested container's natural codecs; fall back down the
  // ladder (container-native pair → any merge → single progressive file) so a
  // height whose webm-only 4K variant lacks h264 still delivers a playable
  // file. yt-dlp + ffmpeg do the actual merge (A/V sync is theirs).
  if (spec.container === "mp4") {
    return [
      "-f",
      `bv*[height<=${spec.height}][ext=mp4]+ba[ext=m4a]/` +
        `b[height<=${spec.height}][ext=mp4]/` +
        `bv*[height<=${spec.height}]+ba/b[height<=${spec.height}]`,
      "--merge-output-format", "mp4",
      "--add-metadata",
    ];
  }
  return [
    "-f",
    `bv*[height<=${spec.height}]+ba[acodec^=opus]/` +
      `bv*[height<=${spec.height}]+ba/b[height<=${spec.height}]`,
    "--merge-output-format", "webm",
    "--add-metadata",
  ];
}

function runYtDlp(
  videoId: string,
  spec: MediaSpec,
  cookieFile: string | null,
  onLog: (line: string) => void,
  altClient = false,
  cookieAlt = false,
  /** one-shot egress override for the flip attempt: null = direct (no proxy);
   *  undefined = use the configured proxyUrl as usual */
  proxyOverride?: string | null
): Promise<string> {
  const key = mediaKey(videoId, spec);
  // NOTE: never clearCancelled() here — a cancel that landed while the job sat
  // in the gate/backoff queue must stay honoured (the old code wiped the flag
  // at the start of every fresh attempt, so a queued-then-cancelled job ran to
  // completion anyway). resolveMediaInner (fresh user intent) owns the clear.

  return new Promise<string>((resolve, reject) => {
    if (isCancelled(key)) {
      cleanStrays(videoId, spec);
      return reject(new Error("Cancelled"));
    }
    fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });

    const outTemplate = spec.kind === "audio"
      ? path.join(AUDIO_CACHE_DIR, `${audioRawPrefix(videoId, spec.bitrate)}%(ext)s`)
      : path.join(AUDIO_CACHE_DIR, `${mediaCachePrefix(videoId, spec)}.%(ext)s`);
    const args = [
      ...(cookieFile ? ["--cookies", cookieFile] : []),
      "--js-runtimes", JS_RUNTIME, // solve YouTube n-challenges (formats disappear without it)
      // fetch the version-matched challenge-solver script when no local
      // yt-dlp-ejs distribution is installed — cached after the first run
      "--remote-components", "ejs:github",
      // alt player clients (android/ios) sit in a DIFFERENT throttle pool than
      // the web client — rescues downloads when YouTube locks web formats,
      // which is exactly what kills playlists mid-run on datacenter IPs
      ...(altClient ? ["--extractor-args", "youtube:player_client=android,ios"] : []),
      // cookie-carrying clients that YouTube does NOT force into SABR-only
      // streaming (yt-dlp #12482) — used when the web client returns empty
      // formats for a logged-in session
      ...(cookieAlt ? ["--extractor-args", "youtube:player_client=web_creator,tv_embedded,mweb"] : []),
      // optional egress proxy (admin setting) — the escape hatch when YouTube
      // flags this server's IP so hard that even cookie sessions get empty
      // formats (every player client 403s). Read fresh per run: saving in the
      // admin panel applies to the very next download, no restart
      ...(proxyOverride !== undefined
        ? proxyOverride
          ? ["--proxy", proxyOverride]
          : []
        : egressProxyArgs()),
      "--force-ipv4",
      "--no-warnings",
      "--no-playlist",
      "--newline",
      "--socket-timeout", "15",
      "--retries", "3",
      "--fragment-retries", "5",
      "--extractor-retries", "2",
      // 8 parallel fragment connections (was 16): through the single WARP pipe
      // 16 connections per job × several jobs saturate memory + TCP buffers
      // and contended so badly that 3 parallel tracks took LONGER than
      // sequential. 8 keeps a single track fast while letting the machine
      // breathe under several users (the 2026-12-07 OOM outage).
      "-N", "8",
      ...ytDlpFormatArgs(spec),
      "--ffmpeg-location", FFMPEG_BIN,
      "-o", outTemplate,
      `https://www.youtube.com/watch?v=${videoId}`,
    ];

    // live egress stats: which path THIS run uses (admin → Network/Egress)
    const usedProxy = proxyOverride !== undefined ? proxyOverride : (egressProxyArgs()[1] ?? "");
    const usedKind = classifyProxy(usedProxy);
    // detached → own process group: killTree() can take yt-dlp AND its ffmpeg children down
    const child = spawn(YTDLP_BIN, args, { env: process.env, detached: true });
    runners().set(key, child);
    let stderrTail: string[] = [];
    let timer: ReturnType<typeof setTimeout>;
    // STALL WATCHDOG: a 600s absolute cap alone lets a wedged transfer sit
    // there for ten minutes ("logo-তে আটকে গেছে"). Any progress line resets a
    // shorter 90s stall timer — no output for 90s means the transfer is dead:
    // kill it, the retry rounds / honest error take over instead of silence.
    let lastDataAt = Date.now();
    let stallTimer: ReturnType<typeof setInterval> | null = null;

    const finish = (fn: () => void) => {
      clearTimeout(timer);
      if (stallTimer) clearInterval(stallTimer);
      killTree(child);
      fn();
    };

    timer = setTimeout(() => {
      finish(() => reject(new Error("yt-dlp timed out after 600s")));
    }, 600_000);

    stallTimer = setInterval(() => {
      if (Date.now() - lastDataAt > 90_000) {
        finish(() => reject(new Error("yt-dlp stalled — no progress for 90s (killed by stall watchdog)")));
      }
    }, 15_000);

    child.stdout?.on("data", (d: Buffer) => {
      lastDataAt = Date.now();
      const lines = d.toString().split("\n").filter((l) => l.includes("[download]") || l.includes("[Merger]"));
      if (lines.length) onLog(lines[lines.length - 1].trim());
    });
    child.stderr?.on("data", (d: Buffer) => {
      lastDataAt = Date.now();
      for (const l of d.toString().split("\n")) {
        if (l.trim()) { stderrTail.push(l.trim()); if (stderrTail.length > 6) stderrTail.shift(); }
      }
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", async (code) => {
      clearTimeout(timer);
      if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
      if (runners().get(key) === child) runners().delete(key);
      if (isCancelled(key)) {
        clearCancelled(key);
        cleanStrays(videoId, spec);
        return reject(new Error("Cancelled"));
      }
      try {
        let outFile: string | null = null;
        if (code === 0) {
          if (spec.kind === "audio") {
            // finalize decides passthrough vs MP3 from the REAL file
            const raw = findRawAudio(videoId, spec.bitrate);
            outFile = raw ? await finalizeAudio(videoId, spec, raw) : findMediaFile(videoId, spec);
          } else {
            outFile = findMediaFile(videoId, spec);
          }
        }
        // a cancel that landed DURING finalize used to be overwritten by the
        // "done" phase below — honour it before reporting success
        if (isCancelled(key)) {
          cleanStrays(videoId, spec);
          return reject(new Error("Cancelled"));
        }
        if (code === 0 && outFile) {
          recordRun(usedKind, true);
          resolve(outFile);
        } else {
          recordRun(usedKind, false);
          cleanStrays(videoId, spec);
          reject(new Error(stderrTail.join(" | ").slice(0, 400) || `yt-dlp exited with code ${code}`));
        }
      } catch (e) {
        cleanStrays(videoId, spec);
        reject(e);
      }
    });
  });
}

/** remove partial/temp leftovers from a failed or cancelled run (thumbs, .part,
 *  merge fragments, source streams) — the audio run keeps its final .mp3, a
 *  video run keeps nothing (no complete file = retry from scratch) */
function cleanStrays(videoId: string, spec: MediaSpec) {
  const prefixes = spec.kind === "audio"
    ? [`${mediaCachePrefix(videoId, spec)}.`, audioRawPrefix(videoId, spec.bitrate)]
    : [`${mediaCachePrefix(videoId, spec)}.`];
  try {
    for (const prefix of prefixes) {
      for (const f of fs.readdirSync(AUDIO_CACHE_DIR)) {
        if (!f.startsWith(prefix)) continue;
        // raw intermediates are never a final deliverable — always removable
        if (prefix === audioRawPrefix(videoId, spec.kind === "audio" ? spec.bitrate : 0)) {
          try { fs.rmSync(path.join(AUDIO_CACHE_DIR, f), { force: true }); } catch { /* noop */ }
          continue;
        }
        if (spec.kind === "audio" && /\.(mp3|m4a)$/.test(f)) continue;
        try { fs.rmSync(path.join(AUDIO_CACHE_DIR, f), { force: true }); } catch { /* noop */ }
      }
    }
  } catch { /* noop */ }
}

/* ------------------------------------------------------------------ */
/* audio finalize — passthrough-vs-transcode from the REAL file         */
/* ------------------------------------------------------------------ */

/** The download-only audio intermediate (never a final deliverable — the
 *  final files live under `${id}-${br}` (mp3) / `${id}-${br}s` (m4a)). */
function audioRawPrefix(videoId: string, bitrate: number): string {
  return `${videoId}-${bitrate}raw.`;
}

function findRawAudio(videoId: string, bitrate: number): string | null {
  const prefix = audioRawPrefix(videoId, bitrate);
  try {
    for (const f of fs.readdirSync(AUDIO_CACHE_DIR)) {
      if (!f.startsWith(prefix)) continue;
      if (f.endsWith(".part") || f.endsWith(".ytdl") || f.includes(".temp.")) continue;
      if (f.endsWith(".jpg")) continue; // sidecar thumbnail
      const p = path.join(AUDIO_CACHE_DIR, f);
      try { if (fs.statSync(p).size > 0) return p; } catch { /* raced away */ }
    }
  } catch { /* cache dir missing */ }
  return null;
}

/** remove the download-only intermediate + sidecar after finalize / on fail */
function sweepAudioRaw(videoId: string, bitrate: number) {
  const prefix = audioRawPrefix(videoId, bitrate);
  try {
    for (const f of fs.readdirSync(AUDIO_CACHE_DIR)) {
      if (!f.startsWith(prefix)) continue;
      try { fs.rmSync(path.join(AUDIO_CACHE_DIR, f), { force: true }); } catch { /* noop */ }
    }
  } catch { /* noop */ }
}

type AudioProbe = { ext: string; audioKbps: number; durationSec: number };

function ffprobeAudio(file: string): Promise<AudioProbe> {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffprobe", [
      "-v", "quiet", "-print_format", "json",
      "-show_format", "-show_streams", file,
    ], { env: process.env });
    let out = "";
    // 30s hard cap — a wedged probe used to hang the job (and its gate slot)
    // forever, unkillable because it was never registered in runners()
    const probeCap = setTimeout(() => {
      try { ff.kill("SIGKILL"); } catch { /* noop */ }
      reject(new Error("ffprobe timed out after 30s (transient — retry)"));
    }, 30_000);
    ff.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    ff.on("error", (e) => { clearTimeout(probeCap); reject(e); });
    ff.on("close", (code) => {
      clearTimeout(probeCap);
      if (code !== 0) return reject(new Error("ffprobe failed on the downloaded audio"));
      try {
        const j = JSON.parse(out) as {
          format?: { duration?: string; bit_rate?: string };
          streams?: Array<{ codec_type?: string; bit_rate?: string }>;
        };
        const audio = (j.streams ?? []).find((s) => s.codec_type === "audio");
        const kbps = Math.round(Number(audio?.bit_rate ?? j.format?.bit_rate ?? 0) / 1000);
        const durationSec = Number(j.format?.duration ?? 0);
        const ext = file.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "m4a";
        resolve({ ext, audioKbps: kbps, durationSec });
      } catch {
        reject(new Error("ffprobe output unreadable"));
      }
    });
  });
}

/**
 * Decide passthrough vs MP3 transcode from the DOWNLOADED file itself (no
 * probe-cache dependency). An m4a whose REAL bitrate covers the request is
 * remuxed (cover art embedded, audio stream-copied — ZERO re-encode) into the
 * passthrough cache slot; everything else is transcoded to MP3 with LIVE
 * percent progress. Long videos stop paying minutes of serial LAME encode
 * unless a down-encode was actually requested.
 */
async function finalizeAudio(
  videoId: string,
  spec: MediaSpec & { kind: "audio" },
  rawFile: string
): Promise<string> {
  const key = mediaKey(videoId, spec);
  const br = spec.bitrate;
  const cover = rawFile.replace(/\.[a-z0-9]+$/i, ".jpg");

  let probe: AudioProbe;
  try {
    probe = await ffprobeAudio(rawFile);
  } catch (e) {
    sweepAudioRaw(videoId, br);
    throw e;
  }
  // a cancel that landed during the probe must not keep encoding
  if (isCancelled(key)) {
    sweepAudioRaw(videoId, br);
    throw new Error("Cancelled");
  }

  const runFfmpeg = (args: string[], outPath: string, withPct: boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const ff = spawn(FFMPEG_BIN, ["-y", ...args, outPath], { env: process.env });
      runners().set(key, ff); // cancelJob kills it like any engine child
      let cap: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        try { ff.kill("SIGKILL"); } catch { /* noop */ }
      }, 900_000); // local CPU job — 15 min hard cap covers 6h+ audio

      ff.stdout?.on("data", (chunk: Buffer) => {
        if (isCancelled(key)) {
          try { ff.kill("SIGKILL"); } catch { /* noop */ }
          return;
        }
        if (withPct) {
          const m = chunk.toString().match(/out_time_us=(\d+)/);
          if (m && probe.durationSec > 0) {
            const pct = (Number(m[1]) / 1_000_000 / probe.durationSec) * 100;
            updateJob(key, { phase: "encoding", pct: Math.min(99, Math.max(0, pct)) });
          }
        }
      });

      ff.on("close", (code) => {
        if (cap) { clearTimeout(cap); cap = null; }
        if (runners().get(key) === ff) runners().delete(key);
        if (isCancelled(key)) {
          try { fs.rmSync(outPath, { force: true }); } catch { /* noop */ }
          return reject(new Error("Cancelled"));
        }
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg encode failed (code ${code})`));
      });
      ff.on("error", (e) => {
        if (cap) { clearTimeout(cap); cap = null; }
        if (runners().get(key) === ff) runners().delete(key);
        reject(e);
      });
    });

  // PASSTHROUGH: original m4a covers the request → stream-copy remux
  if (probe.ext === "m4a" && probe.audioKbps > 0 && br >= probe.audioKbps - 16) {
    const finalPath = path.join(AUDIO_CACHE_DIR, `${videoId}-${br}s.m4a`);
    const args: string[] = ["-i", rawFile];
    if (fs.existsSync(cover)) args.push("-i", cover);
    args.push(
      ...(fs.existsSync(cover)
        ? ["-map", "0:a", "-map", "1:v", "-c:a", "copy", "-c:v", "copy", "-disposition:v:0", "attached_pic"]
        : ["-map", "0", "-c", "copy"]),
      "-map_metadata", "0",
    );
    await runFfmpeg(args, finalPath, false);
    sweepAudioRaw(videoId, br);
    updateJob(key, { phase: "done", pct: 100 });
    return finalPath;
  }

  // TRANSCODE: a genuine down-encode (request < source) or non-m4a source
  const finalPath = path.join(AUDIO_CACHE_DIR, `${videoId}-${br}.mp3`);
  const args: string[] = ["-i", rawFile];
  if (fs.existsSync(cover)) args.push("-i", cover);
  args.push(
    ...(fs.existsSync(cover)
      ? ["-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-b:a", `${br}k`, "-c:v", "copy", "-disposition:v:0", "attached_pic"]
      : ["-map", "0:a", "-c:a", "libmp3lame", "-b:a", `${br}k`]),
    "-id3v2_version", "3", "-map_metadata", "0",
  );
  updateJob(key, { phase: "encoding", pct: 0 });
  await runFfmpeg(args, finalPath, true);
  sweepAudioRaw(videoId, br);
  updateJob(key, { phase: "done", pct: 100 });
  return finalPath;
}

/**
 * Cache-only lookup by job key (`id:320` audio / `id:v720[w]` video) — pure
 * disk truth, no engine work. /api/progress uses it for the honest `ready`
 * flag (job memory can say "done" after the sweeper evicted the file) and
 * /api/download-file stream mode uses it to answer instantly instead of
 * holding the request through a full re-resolve.
 */
export function cachedMediaPath(key: string): { path: string; size: number } | null {
  const m = key.match(/^([a-zA-Z0-9_-]{11}):(\d{2,4}|v\d{3,4}w?)$/);
  if (!m) return null;
  const [, id, tail] = m;
  const prefixes = tail.startsWith("v")
    ? [`${id}-${tail}.`]
    : [`${id}-${tail}.`, `${id}-${tail}s.`];
  try {
    for (const f of fs.readdirSync(AUDIO_CACHE_DIR)) {
      if (!prefixes.some((p) => f.startsWith(p))) continue;
      if (f.endsWith(".part") || f.endsWith(".ytdl") || f.includes(".temp.")) continue;
      if (/\.f\d+\./.test(f)) continue; // yt-dlp intermediate fragment
      const p = path.join(AUDIO_CACHE_DIR, f);
      try {
        const st = fs.statSync(p);
        if (st.size > 0) return { path: p, size: st.size };
      } catch { /* raced away */ }
    }
  } catch { /* cache dir missing */ }
  return null;
}

/* ------------------------------------------------------------------ */
/* cache maintenance                                                    */
/* ------------------------------------------------------------------ */

function evictCacheIfNeeded() {
  try {
    const files = fs
      .readdirSync(AUDIO_CACHE_DIR)
      // mp3 (audio) + mp4/webm/mkv (video merges) — one shared cap, oldest out.
      // never evict in-flight files: *raw.* intermediates being finalized and
      // anything written in the last 2 min (possibly mid-stream to a client)
      .filter((f) => /\.(mp3|mp4|webm|mkv|m4a)$/i.test(f))
      .filter((f) => !/-raw\./i.test(f))
      .map((f) => {
        const p = path.join(AUDIO_CACHE_DIR, f);
        return { p, st: fs.statSync(p) };
      })
      .filter((f) => Date.now() - f.st.mtimeMs > 120_000)
      .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);

    let total = files.reduce((n, f) => n + f.st.size, 0);
    for (const f of files) {
      if (total <= CACHE_CAP_BYTES) break;
      try { fs.rmSync(f.p, { force: true }); total -= f.st.size; } catch { /* noop */ }
    }
  } catch { /* noop */ }
}

/* ------------------------------------------------------------------ */
/* resolver                                                            */
/* ------------------------------------------------------------------ */

export type ResolvedAudio = {
  provider: string; // "ytdlp" | "ytdlp+ckN" | "none"
  localFile?: string;
  cached?: boolean;
  cancelled?: boolean;
  /** failure class for "provider: none": video | auth | rate | network | timeout | unknown */
  kind?: string;
  logs: string[];
};

/* cheap existence probe: a missing video answers 404 at the thumbnail CDN,
   a live one answers 200 — saves the 65-second multi-provider detour on
   removed/wrong-ID requests (measured: hqdefault.jpg) */
export async function videoExists(videoId: string): Promise<boolean | null> {
  try {
    const res = await fetch(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, {
      method: "HEAD",
      signal: AbortSignal.timeout(6_000),
    });
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null; // inconclusive (rate-limited CDN etc.) → let the chain decide
  } catch {
    return null;
  }
}

/** terminal-failure classification from the last provider error messages */
function classifyFailure(logs: string[]): string {
  const joined = logs.join(" | ").slice(-600);
  if (/timed out|timeout/i.test(joined)) return "timeout";
  if (isVideoProblem(joined)) return "video";
  if (isAuthFailure(joined)) return "auth";
  if (isRateLimit(joined)) return "rate";
  if (/fetch failed|network|ENOTFOUND|ECONNREFUSED|unreachable/i.test(joined)) return "network";
  return "unknown";
}

/* in-flight dedup: a prefetch and a real download share ONE job */
const gInFlight = globalThis as unknown as { __tlInFlight?: Map<string, Promise<ResolvedAudio>> };
function inFlightMap(): Map<string, Promise<ResolvedAudio>> {
  return gInFlight.__tlInFlight ?? (gInFlight.__tlInFlight = new Map<string, Promise<ResolvedAudio>>());
}

export function prefetchStatus(videoId: string, bitrate: number): "cached" | "running" | "idle" {
  return prefetchStatusKey(videoId, { kind: "audio", bitrate });
}

/** spec-aware prefetch status (audio keeps the classic signature above) */
export function prefetchStatusKey(videoId: string, spec: MediaSpec): "cached" | "running" | "idle" {
  if (findMediaFile(videoId, spec)) return "cached";
  if (inFlightMap().has(mediaKey(videoId, spec))) return "running";
  return "idle";
}

/** how many engine jobs are in flight right now (queue-cap checks in routes) */
export function inFlightCount(): number {
  return inFlightMap().size;
}

async function resolveMediaInner(videoId: string, spec: MediaSpec): Promise<ResolvedAudio> {
  const logs: string[] = [];
  const key = mediaKey(videoId, spec);

  // AUDIO passthrough-vs-transcode is decided AFTER the download by
  // finalizeAudio (from the file's real bitrate) — no upfront probe needed.
  // a fresh resolve is a fresh user intent: drop any stale cancel flag from a
  // previous run, otherwise a cancelled track could NEVER be downloaded again
  // (the flag was only cleared inside runYtDlp, which a cancelled loop skips)
  clearCancelled(key);
  updateJob(key, { phase: "starting" });

  const progress = (line: string) => {
    logs.push(line.slice(0, 26));
    const p = parseDownloadLine(line);
    if (p) updateJob(key, { phase: p.pct >= 99.5 ? "encoding" : "downloading", ...p });
  };

  // 0) instant cache hit
  const cachedFile = findMediaFile(videoId, spec);
  if (cachedFile) {
    logs.push("cache: hit");
    updateJob(key, { phase: "done", pct: 100 });
    return { provider: "ytdlp", localFile: cachedFile, cached: true, logs };
  }

  // 0.5) cheap existence probe — a removed/wrong-ID video fails in ~1s with an
  // honest "video" verdict instead of burning 65s across the whole chain
  const exists = await videoExists(videoId);
  if (exists === false) {
    logs.push(`probe: video ${videoId} does not exist (thumbnail 404)`);
    updateJob(key, { phase: "error", kind: "video" });
    return { provider: "none", kind: "video", logs };
  }

  // server-wide circuit breaker: a streak of failed tracks means YouTube is
  // throttling this IP/account — one short shared pause, then resume. Jobs
  // arriving INSIDE an open pause window wait out the remainder too (the old
  // code let them slip past and hammer the wall the pause was guarding).
  const br = breaker();
  if (br.streak >= 4) {
    if (Date.now() < br.pausedUntil) {
      const rest = br.pausedUntil - Date.now();
      logs.push(`breaker: inside pause window — waiting ${Math.ceil(rest / 1000)}s`);
      if (await waitOrCancel(key, rest)) {
        updateJob(key, { phase: "cancelled" });
        return { provider: "none", cancelled: true, kind: "cancelled", logs };
      }
    } else {
      logs.push(`breaker: ${br.streak} consecutive failures — pausing 15s`);
      br.pausedUntil = Date.now() + 15_000;
      const wasCancelled = await waitOrCancel(key, 15_000);
      br.streak = 2; // repeated badness keeps some pressure on
      if (wasCancelled) {
        updateJob(key, { phase: "cancelled" });
        return { provider: "none", cancelled: true, kind: "cancelled", logs };
      }
    }
  }

  // whole chain (cookie sets → direct) with THREE fast retry rounds and short
  // backoff: transient throttles and short cooldowns clear in seconds.
  let videoProblem = false;
  let userCancelled = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      logs.push(`retry: round ${attempt + 1}`);
      if (await waitOrCancel(key, attempt === 1 ? 3_000 : 8_000)) { userCancelled = true; break; }
    }
    if (isCancelled(key)) { userCancelled = true; break; }

    // every ELIGIBLE cookie set cooling → WAIT OUT the NEAREST cooldown instead
    // of dropping the track. (The old code counted disabled/exiled sets too and
    // waited out the FARTHEST cooldown — up to 90s of needless sleep.)
    const eligible = orderedCookieSets();
    const coolingNow = eligible.filter((id) => setCooling(id));
    if (eligible.length > 0 && coolingNow.length === eligible.length) {
      const nearest = Math.min(
        ...coolingNow.map((id) => (healthMap().get(id)?.until ?? Date.now()) - Date.now())
      );
      const waitMs = Math.max(0, Math.min(90_000, nearest + 1_000));
      if (waitMs > 0) {
        logs.push(`cookies: all sets cooling — waiting ${Math.round(waitMs / 1000)}s`);
        if (await waitOrCancel(key, waitMs)) { userCancelled = true; break; }
        if (isCancelled(key)) { userCancelled = true; break; }
      }
    }

    const orderedSets = orderedCookieSets().filter((id) => !setCooling(id));

    // 1) yt-dlp with cookie sets — sticky first, AUTO-SWITCH immediately on failure
    for (const id of orderedSets) {
      if (isCancelled(key)) { userCancelled = true; break; }
      try {
        const f = await withGate(key, () =>
          runYtDlp(videoId, spec, cookieSetPath(id), progress)
        );
        evictCacheIfNeeded();
        noteSetResult(id, true);
        saveLastGoodSet(id);
        logs.push(`ytdlp-ck${id}: ok`);
        updateJob(key, { phase: "done", pct: 100 });
        return { provider: `ytdlp+ck${id}`, localFile: f, logs };
      } catch (e) {
        const msg = (e as Error).message;
        if (/^Cancelled$/.test(msg)) {
          return { provider: "none", cancelled: true, kind: "cancelled", logs };
        }
        if (isVideoProblem(msg)) {
          // the VIDEO is the problem — no account will fix it; stop the whole
          // chain now instead of retrying for another minute
          videoProblem = true;
          break;
        }
        // web client returned empty formats for this session? the cookie can
        // still be LIVE — SABR-safe cookie-capable clients are the second rung
        try {
          const f = await withGate(key, () =>
            runYtDlp(videoId, spec, cookieSetPath(id), progress, false, true)
          );
          evictCacheIfNeeded();
          noteSetResult(id, true);
          saveLastGoodSet(id);
          logs.push(`ytdlp-ck${id}+cookiealt: ok`);
          updateJob(key, { phase: "done", pct: 100 });
          return { provider: `ytdlp+ck${id}+ca`, localFile: f, logs };
        } catch (e2) {
          const msg2 = (e2 as Error).message;
          if (/^Cancelled$/.test(msg2)) {
            return { provider: "none", cancelled: true, kind: "cancelled", logs };
          }
          if (isVideoProblem(msg2)) {
            videoProblem = true;
            break;
          }
          noteSetResult(id, false, msg2);
          if (id === lastGoodSet()) saveLastGoodSet(null); // only un-stick the set that failed
          logs.push(`ytdlp-ck${id}: ${msg2.slice(0, 160)}`);
        }
      }
    }
    if (videoProblem) break;

    // 2) yt-dlp direct (no cookies) — retry rounds also try android/ios player
    //    clients, whose format pool YouTube throttles separately from the web
    if (!isCancelled(key)) {
      try {
        const f = await withGate(key, () => runYtDlp(videoId, spec, null, progress, attempt >= 1));
        evictCacheIfNeeded();
        logs.push(attempt >= 1 ? "ytdlp-direct+alt: ok" : "ytdlp-direct: ok");
        updateJob(key, { phase: "done", pct: 100 });
        return { provider: attempt >= 1 ? "ytdlp-alt" : "ytdlp", localFile: f, logs };
      } catch (e) {
        const msg = (e as Error).message;
        if (/^Cancelled$/.test(msg)) {
          return { provider: "none", cancelled: true, kind: "cancelled", logs };
        }
        if (isVideoProblem(msg)) {
          videoProblem = true;
          break;
        }
        logs.push(`ytdlp-direct: ${msg.slice(0, 160)}`);
      }
    }
    // 3) egress flip (rounds 2-3 only): YouTube flags egress paths ASYMMETRICALLY —
    //    the same track can bot-check through WARP while passing on the server's
    //    own IP (and the other way around hours later). One flipped-egress
    //    attempt carrying the sticky cookie set + android/ios clients rescues
    //    exactly that, without disturbing the normal ladder ordering.
    // egressMode "all": the flip also fires in round 1 — every path gets tried ASAP
    if ((attempt >= 1 || currentMode() === "all") && orderedCookieSets().length > 0 && !isCancelled(key)) {
      // no cookie sets → the flip would just repeat the direct+alt attempt above
      recordFlip(); // live counter for the admin's Network/Egress card
      const flipId = orderedCookieSets()[0];
      const flipPath = flipId ? cookieSetPath(flipId) : null;
      try {
        const f = await withGate(key, () =>
          runYtDlp(videoId, spec, flipPath, progress, true, false, null)
        );
        evictCacheIfNeeded();
        if (flipId) {
          noteSetResult(flipId, true);
          saveLastGoodSet(flipId);
        }
        logs.push("ytdlp-egressflip+alt: ok");
        updateJob(key, { phase: "done", pct: 100 });
        return { provider: "ytdlp-eflip", localFile: f, logs };
      } catch (e) {
        const msg = (e as Error).message;
        if (/^Cancelled$/.test(msg)) {
          return { provider: "none", cancelled: true, kind: "cancelled", logs };
        }
        logs.push(`ytdlp-egressflip: ${msg.slice(0, 160)}`);
      }
    }
    if (userCancelled || videoProblem || isCancelled(key)) break;
  }

  // loop exits: user-cancel / video-problem / all 3 rounds exhausted — each
  // gets its own honest verdict (the old code returned a bare {provider:"none"}
  // for cancels too, so the breaker counted user actions as engine failures)
  if (userCancelled || isCancelled(key)) {
    cancelledSet().delete(key);
    updateJob(key, { phase: "cancelled" });
    return { provider: "none", cancelled: true, kind: "cancelled", logs };
  }
  const kind = videoProblem ? "video" : classifyFailure(logs);
  updateJob(key, { phase: "error", kind });
  return { provider: "none", kind, logs };
}

/** shared dedupe/load-shedding wrapper — resolveAudio and resolveVideo both
 *  land here; one engine queue serves every kind */
export function resolveMedia(
  videoId: string,
  spec: MediaSpec,
  /** ZIP/batch pipelines pass waitIfFull — their items WAIT for a gate slot
   *  instead of being refused as "busy" (a 13+-track playlist zip used to
   *  silently drop everything past queueCap into _FAILED.txt). Single user
   *  downloads still get the honest instant "busy" (no hanging requests). */
  opts?: { waitIfFull?: boolean }
): Promise<ResolvedAudio> {
  const key = mediaKey(videoId, spec);
  const m = inFlightMap();
  const existing = m.get(key);
  if (existing) {
    // A request arriving right after a cancel is a FRESH intent: clear the
    // stale cancel flag so the in-flight job continues and this caller gets a
    // real result. (The old code joined the dying promise and echoed
    // "Cancelled" back at the user.)
    clearCancelled(key);
    return existing;
  }
  // LOAD-SHEDDING: refuse the job while the queue is at cap (see queueCap()).
  // Hanging here instead is what piled hundreds of open HTTP requests onto
  // the box and took the whole server down under many parallel users.
  if (queueIsFull() && !opts?.waitIfFull) {
    const waiting = engineQueueInfo().waiting;
    return Promise.resolve({
      provider: "none",
      kind: "busy",
      logs: [`queue: full (${waiting} waiting, cap ${queueCap()}) — refused without hanging`],
    });
  }
  const p = resolveMediaInner(videoId, spec)
    .then((res) => {
      // circuit-breaker accounting: success heals, failure builds pressure —
      // but VIDEO problems, user cancels and BUSY refusals are not engine failures
      if (res.cancelled || res.kind === "video" || res.kind === "busy") return res; // not engine failures
      if (res.provider !== "none") breaker().streak = 0;
      else {
        const br = breaker();
        br.streak += 1;
        br.pausedUntil = 0; // allow the next track to open a pause window
      }
      return res;
    })
    .finally(() => m.delete(key));
  m.set(key, p);
  return p;
}

export function resolveAudio(
  videoId: string,
  bitrate: number,
  opts?: { waitIfFull?: boolean }
): Promise<ResolvedAudio> {
  return resolveMedia(videoId, { kind: "audio", bitrate }, opts);
}

/** video resolve — same engine chain (cookie sets → direct), merge included */
export function resolveVideo(
  videoId: string,
  height: number,
  container: VideoContainer
): Promise<ResolvedAudio> {
  return resolveMedia(videoId, { kind: "video", height, container });
}

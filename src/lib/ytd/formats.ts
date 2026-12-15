/**
 * Dynamic format detection — the single source of truth for "what can this
 * video actually give me RIGHT NOW". One yt-dlp -J probe, shared by the
 * website (/api/formats) and the Telegram bot, so both interfaces always
 * offer the same options.
 *
 * Everything shown to a user comes from this probe — nothing is hardcoded:
 *   audio → the source's real audio bitrates (abr) + best source format
 *   video → every height that actually exists (144p…2160p) with its
 *           container options (mp4 when an h264/m4a or progressive mp4
 *           variant is there, webm when vp9/av1 is) and ~size estimates
 *
 * The probe runs through the SAME egress path as downloads (engine yt-dlp +
 * EJS challenge solver + optional cookie set + optional proxy), so a video
 * whose formats the site can download is a video whose formats the site can
 * list — and vice versa.
 */

import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { getSettings } from "./settings";

const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const JS_RUNTIME = process.env.YTDLP_JS_RUNTIME || process.env.JS_RUNTIME || "node";

/* ------------------------------------------------------------------ */
/* probe cache (10 min) — repeat opens and the bot's re-fetches are     */
/* instant; YouTube format availability rarely flips faster than that   */
/* ------------------------------------------------------------------ */

export type VideoFormatOption = {
  height: number;
  /** containers that actually exist at this height, best-first */
  exts: string[];
  fps?: number;
  /** best-effort size of the video(+audio) payload at this height, bytes */
  sizeBytes?: number;
};

export type FormatInfo = {
  videoId: string;
  title?: string;
  durationSec?: number;
  /** distinct source audio bitrates (rounded to the mp3 ladder), desc */
  audioKbps: number[];
  /** the best real audio source (what "Original" would give) */
  bestAudio?: { kbps?: number; ext: string };
  /** every height the source actually offers, best-first */
  video: VideoFormatOption[];
  /** merged container choices across heights, best-first */
  containers: string[];
  probedAt: number;
};

type CacheRow = { at: number; data: FormatInfo };
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 120;

const g = globalThis as unknown as { __tlFmtCache?: Map<string, CacheRow>; __tlFmtInflight?: Map<string, Promise<FormatInfo>>; __tlFmtDiskLoaded?: boolean };
function cache(): Map<string, CacheRow> {
  return g.__tlFmtCache ?? (g.__tlFmtCache = new Map<string, CacheRow>());
}
function inflight(): Map<string, Promise<FormatInfo>> {
  return g.__tlFmtInflight ?? (g.__tlFmtInflight = new Map<string, Promise<FormatInfo>>());
}

/* disk mirror: survives restarts/rebuilds so a video probed before (by the
   website OR the bot) opens with its real chips instantly after a deploy */
const DISK_CACHE_FILE = path.join(
  process.env.TL_APP_DIR || process.cwd(),
  "data",
  "format-cache.json",
);
function diskLoad(): void {
  if (g.__tlFmtDiskLoaded) return;
  g.__tlFmtDiskLoaded = true;
  try {
    const arr = JSON.parse(fs.readFileSync(DISK_CACHE_FILE, "utf8")) as Array<[string, CacheRow]>;
    const c = cache();
    for (const [k, v] of arr) if (!c.has(k)) c.set(k, v);
    const now = Date.now();
    for (const [k, v] of c) if (now - v.at >= CACHE_TTL_MS) c.delete(k);
  } catch { /* fresh start */ }
}
function diskSave(): void {
  try {
    fs.mkdirSync(path.dirname(DISK_CACHE_FILE), { recursive: true });
    fs.writeFileSync(DISK_CACHE_FILE, JSON.stringify([...cache().entries()]));
  } catch { /* non-fatal — memory cache still works */ }
}

export function cachedFormatInfo(videoId: string): FormatInfo | null {
  diskLoad();
  const hit = cache().get(videoId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    cache().delete(videoId);
    cache().set(videoId, hit); // refresh LRU position
    return hit.data;
  }
  if (hit) cache().delete(videoId);
  return null;
}

/** canonical mp3 ladder — source abrs are snapped onto it for clean chips */
const KBPS_LADDER = [320, 256, 224, 192, 160, 128, 112, 96, 80, 64, 48];
function snapKbps(abr: number): number | null {
  if (!Number.isFinite(abr) || abr <= 0) return null;
  let best: number | null = null;
  let bestD = Infinity;
  for (const step of KBPS_LADDER) {
    const d = Math.abs(step - abr);
    if (d < bestD) { bestD = d; best = step; }
  }
  return bestD <= 16 ? best : null; // anything between rungs is noise
}

type RawFormat = {
  format_id?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  height?: number;
  fps?: number;
  abr?: number;
  filesize?: number;
  filesize_approx?: number;
};

/* ------------------------------------------------------------------ */
/* probe                                                                */
/* ------------------------------------------------------------------ */

function ytDlpJson(videoId: string, cookieFile: string | null, useProxy = false, altClient = false): Promise<Record<string, unknown>> {
  const s = getSettings();
  const args = [
    "--dump-single-json",
    "--no-playlist",
    "--no-warnings",
    "--force-ipv4",
    "--socket-timeout", "15",
    "--retries", "2",
    "--extractor-retries", "1",
    "--js-runtimes", JS_RUNTIME, // solve YouTube n-challenges (formats disappear without it)
    "--remote-components", "ejs:github",
    ...(cookieFile ? ["--cookies", cookieFile] : []),
    ...(useProxy && s.proxyUrl ? ["--proxy", s.proxyUrl] : []),
    `https://www.youtube.com/watch?v=${videoId}`,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP_BIN, args, { env: process.env });
    const stdout: Buffer[] = [];
    const stderr: string[] = [];
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* noop */ }
      reject(new Error("format probe timed out after 45s"));
    }, 45_000);
    child.stdout?.on("data", (d: Buffer) => stdout.push(d));
    child.stderr?.on("data", (d: Buffer) => {
      stderr.push(d.toString());
      if (stderr.length > 5) stderr.shift();
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`yt-dlp -J exit ${code}: ${stderr.join(" ").slice(-200)}`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(stdout).toString("utf8")) as Record<string, unknown>);
      } catch {
        reject(new Error("format probe JSON unparseable"));
      }
    });
  });
}

/** newest cookie set (mirrors meta.ts cookieArgs) — bot-check rescue, not required */
function newestCookieFile(): string | null {
  const dir = process.env.TL_APP_DIR
    ? path.join(process.env.TL_APP_DIR, "data", "cookies")
    : path.join(process.cwd(), "data", "cookies");
  try {
    const f = fs
      .readdirSync(dir)
      .filter((n) => /^cookies-\d+\.txt$/.test(n))
      .map((n) => path.join(dir, n))
      .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.m - a.m)[0];
    return f?.p ?? null;
  } catch {
    return null;
  }
}

function summarize(videoId: string, j: Record<string, unknown>): FormatInfo {
  const formats = (Array.isArray(j.formats) ? j.formats : []) as RawFormat[];
  const info: FormatInfo = {
    videoId,
    title: typeof j.title === "string" ? j.title.slice(0, 150) : undefined,
    durationSec: Number.isFinite(Number(j.duration)) && Number(j.duration) > 0 ? Math.round(Number(j.duration)) : undefined,
    audioKbps: [],
    video: [],
    containers: [],
    probedAt: Date.now(),
  };

  const audioSet = new Set<number>();
  let bestAbr = 0;
  let bestAudioExt = "";
  const byHeight = new Map<number, { exts: Set<string>; size: number; fps: number }>();
  let hasMp4 = false;
  let hasWebm = false;

  for (const f of formats) {
    const vcodec = typeof f.vcodec === "string" ? f.vcodec : "";
    const acodec = typeof f.acodec === "string" ? f.acodec : "";
    const ext = typeof f.ext === "string" ? f.ext.toLowerCase() : "";
    const isVideo = !!vcodec && vcodec !== "none";
    const isAudio = !!acodec && acodec !== "none";
    const size = Number.isFinite(f.filesize) && (f.filesize as number) > 0
      ? (f.filesize as number)
      : Number.isFinite(f.filesize_approx) && (f.filesize_approx as number) > 0
        ? (f.filesize_approx as number)
        : undefined;

    if (isAudio && !isVideo) {
      const k = snapKbps(Number(f.abr));
      if (k) audioSet.add(k);
      if (Number(f.abr) > bestAbr) {
        bestAbr = Number(f.abr);
        bestAudioExt = ext;
      }
    }

    if (isVideo) {
      const h = Math.round(Number(f.height));
      if (!Number.isFinite(h) || h <= 0) continue;
      const row = byHeight.get(h) ?? { exts: new Set<string>(), size: 0, fps: 0 };
      if (ext) row.exts.add(ext);
      if (size && size > row.size) row.size = size;
      if (Number(f.fps) > row.fps) row.fps = Number(f.fps);
      byHeight.set(h, row);
      if (ext === "mp4" || vcodec.startsWith("avc1") || vcodec.startsWith("h264")) hasMp4 = true;
      if (ext === "webm" || vcodec.startsWith("vp9") || vcodec.startsWith("av01")) hasWebm = true;
    }
  }

  info.audioKbps = [...audioSet].sort((a, b) => b - a);
  if (bestAbr > 0) info.bestAudio = { kbps: Math.round(bestAbr), ext: bestAudioExt || "m4a" };
  info.video = [...byHeight.entries()]
    .map(([height, row]) => ({
      height,
      exts: [...row.exts].sort((a, b) => (a === "mp4" ? -1 : b === "mp4" ? 1 : 0)),
      fps: row.fps || undefined,
      sizeBytes: row.size || undefined,
    }))
    .sort((a, b) => b.height - a.height);
  info.containers = [hasMp4 ? "mp4" : null, hasWebm ? "webm" : null].filter((x): x is string => !!x);
  return info;
}

/**
 * Probe one video's real formats (10-min cache; concurrent callers share one
 * probe). Cookie attempt first (mirrors the engine chain), then direct.
 */
export async function probeFormats(videoId: string): Promise<FormatInfo> {
  const cached = cachedFormatInfo(videoId);
  if (cached) return cached;
  const running = inflight().get(videoId);
  if (running) return running;

  const p = (async () => {
    let lastErr: Error | null = null;
    // attempt ladder mirrors the engine's egress options: cookie+direct (the
    // usual fast path) → cookie+proxy (WARP rescue when YouTube bot-checks
    // the datacenter IP) → bare+proxy → android/ios clients (a DIFFERENT
    // throttle pool — rescues strict/VEVO videos the web client refuses; the
    // engine's resolve ladder has this rung, the probe was missing it)
    const attempts: Array<{ cookie: string | null; proxy: boolean; alt?: boolean }> = [
      { cookie: newestCookieFile(), proxy: false },
      { cookie: newestCookieFile(), proxy: true },
      { cookie: null, proxy: true },
      { cookie: newestCookieFile(), proxy: false, alt: true },
      { cookie: newestCookieFile(), proxy: true, alt: true },
    ];
    for (const a of attempts) {
      try {
        const j = await ytDlpJson(videoId, a.cookie, a.proxy, a.alt);
        const info = summarize(videoId, j);
        const c = cache();
        c.set(videoId, { at: Date.now(), data: info });
        while (c.size > CACHE_MAX) {
          const oldest = c.keys().next().value as string | undefined;
          if (!oldest) break;
          c.delete(oldest);
        }
        diskSave();
        return info;
      } catch (e) {
        lastErr = e as Error;
      }
    }
    throw lastErr ?? new Error("format probe failed");
  })();

  inflight().set(videoId, p);
  try {
    return await p;
  } finally {
    inflight().delete(videoId);
  }
}

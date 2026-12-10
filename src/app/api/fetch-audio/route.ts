import { NextRequest } from "next/server";
import fs from "fs";
import { resolveAudio, resolveVideo, cookiesEnabled, VIDEO_HEIGHTS, type VideoContainer } from "@/lib/ytd/providers";
import { hasInternalKey, getInternalKey } from "@/lib/ytd/internalkey";
import { startSweeper, scheduleRemoval } from "@/lib/ytd/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// no maxDuration — self-hosted VPS has no execution-time limit

function validBitrate(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) && Number.isInteger(v) && v >= 32 && v <= 320 ? v : null;
}
function validHeight(n: unknown): number | null {
  const v = Number(n);
  return (VIDEO_HEIGHTS as readonly number[]).includes(v) ? v : null;
}
function validContainer(c: unknown): VideoContainer {
  return c === "webm" ? "webm" : "mp4";
}

function safeName(s: string, fallback: string): string {
  const clean = s
    .normalize("NFKD")
    // \p{M} = vowel signs / combining marks — without it Bangla names lose their কার ("মন মাঝে" → "মন মঝ")
    .replace(/[^\p{L}\p{N}\p{M} ()\-'.,&]/gu, "")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean || fallback;
}

/**
 * Internal endpoint used by the Telegram bot: same engine as /api/download
 * (cookie-set auto-switch included) but returns JSON with the on-disk path
 * instead of streaming. Protected by the shared internal key
 * (data/internal-key.json → header `x-internal-key`) — it used to expose
 * server file paths with no auth at all.
 * `mode:"video"` (+ height, container) resolves the merged video file; audio
 * behavior (body shape, key header, error contract) is unchanged.
 */
export async function POST(req: NextRequest) {
  // materialize the shared key file on every hit — the bot reads this same
  // file; without this a headerless bot 401s forever (file never gets created)
  getInternalKey();
  if (!hasInternalKey(req)) {
    return Response.json({ ok: false, error: "Not authorized (missing internal key)" }, { status: 401 });
  }
  let body: {
    videoId?: string;
    bitrate?: number;
    mode?: string;
    height?: number;
    container?: string;
    title?: string;
    author?: string;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }

  const videoId = (body.videoId ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return Response.json({ ok: false, error: "Missing or invalid videoId" }, { status: 400 });
  }
  const mode = body.mode === "video" ? "video" : "audio";
  const title = (body.title ?? "").slice(0, 200) || `YouTube ${videoId}`;
  const author = (body.author ?? "").slice(0, 200) || "Unknown";

  startSweeper();

  const h = validHeight(body.height) ?? 720;
  const br = validBitrate(body.bitrate) ?? 320;
  const ct = validContainer(body.container);

  const resolved = mode === "video"
    ? await resolveVideo(videoId, h, ct)
    : await resolveAudio(videoId, br);

  // LOAD-SHEDDING (see /api/download): honest "busy" instead of hanging the
  // bot's worker on an unbounded pile — the bot retries with backoff.
  if (resolved.kind === "busy") {
    return Response.json(
      {
        ok: false,
        busy: true,
        error: "Server busy",
        hint: "সার্ভার ব্যস্ত — কিউ ভরা। বট একটু পরে আবার চেষ্টা করবে।",
        kind: "busy",
      },
      { status: 503, headers: { "Retry-After": "20" } }
    );
  }

  if (resolved.cancelled) {
    return Response.json({ ok: false, error: "Cancelled", cancelled: true }, { status: 422 });
  }

  if (resolved.provider === "none") {
    // honest messages per failure class — never blame cookies for a dead video
    const hint =
      resolved.kind === "video"
        ? "This video can't be downloaded — it's private, removed, age-restricted or not a video."
        : cookiesEnabled()
          ? resolved.kind === "rate"
            ? "YouTube is rate-limiting the server — try again in a minute."
            : "All cookie sets were rejected — add a fresh cookies.txt via Settings."
          : "Server IP rate-limited — add cookies via Settings.";
    return Response.json(
      {
        ok: false,
        error: resolved.kind === "video" ? "This video is unavailable." : "All providers failed on this network.",
        hint,
        kind: resolved.kind ?? "unknown",
        logs: resolved.logs.slice(-6),
      },
      { status: resolved.kind === "video" ? 404 : 422 }
    );
  }

  let outFile: string | null = null;
  try {
    // the engine always lands an on-disk file now (cache or yt-dlp output)
    outFile = resolved.localFile ?? null;
    if (!outFile || !fs.existsSync(outFile)) throw new Error("no output produced");

    const size = fs.statSync(outFile).size;
    const ext = (outFile.match(/\.([a-z0-9]+)$/i)?.[1] ?? (mode === "video" ? "mp4" : "mp3")).toLowerCase();

    // NOTE: no scheduled removal — engine outputs ALWAYS live in the cache dir
    // (data/audio) and the sweeper's TTL + cache cap own them. The old 20-min
    // safety net deleted cache copies out from under repeat downloads: a bot
    // fetch of a cached track erased it 20 min later, so the same track paid a
    // full re-download. Website repeats already kept cache copies — now the
    // bot path does too.

    return Response.json({
      ok: true,
      path: outFile,
      mode,
      ...(mode === "video"
        ? { height: h, container: ext === "webm" ? "webm" : "mp4", filename: `${safeName(title, "youtube-video")} [${h}p].${ext}` }
        : ext === "mp3"
          ? { bitrate: br, filename: `${safeName(title, "youtube-audio")} [${br}kbps].mp3` }
          // passthrough (or any non-mp3 audio): honest name with the real codec
          : { bitrate: br, filename: `${safeName(title, "youtube-audio")} [source].${ext}` }),
      size,
      provider: resolved.provider,
      cached: resolved.cached === true,
    });
  } catch (e) {
    if (outFile) scheduleRemoval(outFile, 5_000);
    return Response.json(
      { ok: false, error: `Conversion failed: ${(e as Error).message}`, logs: resolved.logs.slice(-6) },
      { status: 422 }
    );
  }
}

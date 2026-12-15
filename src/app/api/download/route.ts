import { NextRequest } from "next/server";
import fs from "fs";
import { Readable } from "stream";
import { resolveAudio, resolveVideo, cookiesEnabled, AUDIO_CACHE_DIR, VIDEO_HEIGHTS, mediaKey, queueIsFull, PROJECT_ROOT, type VideoContainer } from "@/lib/ytd/providers";
import { updateJob } from "@/lib/ytd/jobs";
import { startSweeper, scheduleRemoval } from "@/lib/ytd/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// no maxDuration — self-hosted VPS has no execution-time limit

const AUTO_CLEAN_GRACE_MS = 60_000; // server copy deleted ~60s after the download completes

/** audio: mp3 transcode target — the classic ladder plus the dynamic tiers the
 *  format probe can add (any sane mp3 bitrate 32–320 works: it's a re-encode) */
function validBitrate(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) && Number.isInteger(v) && v >= 32 && v <= 320 ? v : null;
}
/** video: only ladder heights; the engine falls back DOWN the ladder (≤H) */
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

export async function POST(req: NextRequest) {
  let body: {
    videoId?: string;
    bitrate?: number;
    mode?: string;
    height?: number;
    container?: string;
    title?: string;
    author?: string;
    start?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers: { "Content-Type": "application/json" } });
  }

  const videoId = (body.videoId ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return new Response(JSON.stringify({ error: "Missing or invalid videoId" }), { status: 400, headers: { "Content-Type": "application/json" } });
  }
  const mode = body.mode === "video" ? "video" : "audio";
  const title = (body.title ?? "").slice(0, 200) || `YouTube ${videoId}`;
  const author = (body.author ?? "").slice(0, 200) || "Unknown";

  startSweeper();

  // resolve through the SHARED provider chain (cookie sets auto-switch, gate,
  // breaker, cache) — the spec is the only audio/video difference
  const h = mode === "video" ? (validHeight(body.height) ?? 720) : 0;
  const br = validBitrate(body.bitrate) ?? 320;
  const ct = validContainer(body.container);
  const key = mode === "video"
    ? mediaKey(videoId, { kind: "video", height: h, container: ct })
    : mediaKey(videoId, { kind: "audio", bitrate: br });

  // TWO-PHASE DOWNLOAD (start mode): answer immediately, let the client poll
  // /api/progress, then fetch the finished file from GET /api/download-file
  // (cache hit → instant stream). One request held through the whole
  // download+encode has a >100s TTFB through the Cloudflare tunnel — the edge
  // kills it (Safari "Load failed") even though the engine finishes fine.
  if (body.start === true) {
    if (queueIsFull()) {
      updateJob(key, { phase: "error", kind: "busy" });
      return new Response(
        JSON.stringify({ busy: true, error: "Server busy", hint: "সার্ভার ব্যস্ত — কিউ ভরা আছে। কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।" }),
        { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "15" } }
      );
    }
    // a fresh start is a fresh intent: wipe any stale terminal row for this
    // key NOW (a previous "done" that the sweeper has since evicted would
    // otherwise make the UI show Save while the engine is still working)
    updateJob(key, { phase: "starting", pct: 0, size: undefined, speed: undefined, eta: undefined, position: undefined, delivered: undefined, kind: undefined });
    // kick off WITHOUT awaiting — resolveMedia dedupes concurrent starts
    const started = mode === "video"
      ? resolveVideo(videoId, h, ct)
      : resolveAudio(videoId, br);
    void started
      .then((res) => {
        // safety net: mark terminal states the inner runner may not record
        if (res.cancelled) updateJob(key, { phase: "cancelled" });
        else if (res.provider === "none" && res.kind !== "busy")
          updateJob(key, { phase: "error", kind: res.kind ?? "unknown" });
      })
      .catch(() => updateJob(key, { phase: "error", kind: "unknown" }));
    return new Response(
      JSON.stringify({ started: true, key }),
      { headers: { "Content-Type": "application/json" } }
    );
  }

  const resolved =
    mode === "video"
      ? await resolveVideo(videoId, h, ct)
      : await resolveAudio(videoId, br);

  // LOAD-SHEDDING: the engine queue is at cap — answer NOW with an honest 503
  // so the browser can show "server busy" and auto-retry, instead of holding
  // this request open forever (that pile-up is what took the whole box down).
  if (resolved.kind === "busy") {
    updateJob(key, { phase: "error", kind: "busy" });
    return new Response(
      JSON.stringify({ busy: true, error: "Server busy", hint: "সার্ভার ব্যস্ত — কিউ ভরা আছে। কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।" }),
      { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "15" } }
    );
  }

  if (resolved.cancelled) {
    return new Response(
      JSON.stringify({ error: "Cancelled", cancelled: true }),
      { status: 422, headers: { "Content-Type": "application/json" } }
    );
  }

  if (resolved.provider === "none") {
    // honest failure messages per failure class (the old text blamed cookie
    // sets even when the video itself was the problem)
    const messages: Record<string, { error: string; hint: string }> = {
      video: {
        error: "This video can't be downloaded — it's private, removed, age-restricted or not a video.",
        hint: "Double-check the link in YouTube. No cookie set can fix a missing video.",
      },
      auth: {
        error: "All providers failed on this network.",
        hint: cookiesEnabled()
          ? "All cookie sets were rejected by YouTube. Admin: open /admin → Cookie sets and paste a fresh cookies.txt (one fresh set is enough — the engine auto-switches)."
          : "This server's IP is rate-limited by YouTube. Admin: open /admin → Cookie sets, paste a cookies.txt (30-second fix) and retry.",
      },
      rate: {
        error: "YouTube is rate-limiting this server right now.",
        hint: "Try again in a minute — the engine already waited out the cooldowns. Cookies help: /admin → Cookie sets.",
      },
      timeout: {
        error: "The download timed out.",
        hint: "The network or YouTube was too slow — retry once; the engine keeps partial progress out of the cache.",
      },
      network: {
        error: "Network failure while contacting the providers.",
        hint: "Check the server's internet connection, then retry.",
      },
    };
    const m = messages[resolved.kind ?? ""] ?? messages.auth;
    return new Response(
      JSON.stringify({
        error: m.error,
        hint: m.hint,
        kind: resolved.kind ?? "unknown",
        logs: resolved.logs.slice(-6).map((l) => l.split(PROJECT_ROOT).join("[app]")),
      }),
      { status: resolved.kind === "video" ? 404 : 422, headers: { "Content-Type": "application/json" } }
    );
  }

  // 2) produce the final file — the engine always lands an on-disk file now
  //    (cache or yt-dlp output); stream it straight from disk
  let outFile: string | null = null;
  try {
    outFile = resolved.localFile ?? null;
    if (!outFile || !fs.existsSync(outFile)) throw new Error("no output produced");

    const size = fs.statSync(outFile).size;
    const ext = (outFile.match(/\.([a-z0-9]+)$/i)?.[1] ?? (mode === "video" ? "mp4" : "mp3")).toLowerCase();
    const fileName =
      mode === "video"
        ? `${safeName(title, "youtube-video")} [${h}p].${ext}`
        : ext === "m4a"
          ? `${safeName(`${title}`, "youtube-audio")} [source m4a].m4a`
          : `${safeName(`${title}`, "youtube-audio")} [${br}kbps].mp3`;
    const contentType =
      ext === "webm" ? "video/webm"
      : ext === "mkv" ? "video/x-matroska"
      : ext === "m4a" ? "audio/mp4"
      : mode === "video" ? "video/mp4" : "audio/mpeg";

    // stream from disk (memory-safe for big files)
    const nodeStream = fs.createReadStream(outFile);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    // honesty marker: when the response body has been fully streamed the job
    // is flagged delivered → the UI shows "Sent to your browser ✓" (a served
    // stream can still be lost in the browser's download manager)
    nodeStream.on("close", () => {
      updateJob(key, { delivered: true });
    });

    // AUTO-CLEAN: temp/converted copies are deleted shortly after serving.
    // The engine cache copy (data/audio) is NOT — the sweeper's cache TTL
    // (180 min default, AUDIO_CACHE_TTL_MIN env) owns it, so repeat downloads
    // still land on the cache.
    const isCacheCopy = outFile.startsWith(AUDIO_CACHE_DIR);
    const cleanupFile = outFile; // narrowed const for the stream callbacks
    const cleanup = (ms: number) => {
      if (!isCacheCopy) scheduleRemoval(cleanupFile, ms);
    };
    nodeStream.on("close", () => cleanup(AUTO_CLEAN_GRACE_MS));
    nodeStream.on("error", () => cleanup(AUTO_CLEAN_GRACE_MS));

    return new Response(webStream, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        "Cache-Control": "no-store",
        "X-Provider": resolved.provider,
        "X-Cache": resolved.cached === true ? "hit" : "miss",
        "X-Media": mode,
      },
    });
  } catch (e) {
    if (outFile) scheduleRemoval(outFile!, 5_000);
    return new Response(
      JSON.stringify({ error: `Conversion failed: ${(e as Error).message}`, logs: resolved.logs.slice(-6).map((l) => l.split(PROJECT_ROOT).join("[app]")) }),
      { status: 422, headers: { "Content-Type": "application/json" } }
    );
  }
}

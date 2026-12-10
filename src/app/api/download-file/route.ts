import { NextRequest } from "next/server";
import fs from "fs";
import { Readable } from "stream";
import { resolveAudio, resolveVideo, AUDIO_CACHE_DIR, VIDEO_HEIGHTS, mediaKey, type VideoContainer } from "@/lib/ytd/providers";
import { updateJob } from "@/lib/ytd/jobs";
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
function validContainer(c: string | null): VideoContainer {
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
 * NATIVE-delivery endpoint (admin → Engine settings → delivery = "native").
 * The browser opens this URL directly, so the file lands in the browser's own
 * download manager UI (like any other downloader) instead of a page-held blob.
 * Same engine underneath: cookie auto-switch, retries, cache, auto-clean.
 * `mode=video` (+ `h` height, `c` container) delivers the merged video;
 * the classic audio params are unchanged.
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const videoId = (sp.get("v") ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return Response.json({ error: "Missing or invalid videoId" }, { status: 400 });
  }
  const mode = sp.get("mode") === "video" ? "video" : "audio";
  const title = (sp.get("t") ?? "").slice(0, 200) || `YouTube ${videoId}`;
  const author = (sp.get("a") ?? "").slice(0, 200) || "Unknown";

  startSweeper();

  const h = validHeight(sp.get("h")) ?? 720;
  const br = validBitrate(sp.get("b")) ?? 320;
  const ct = validContainer(sp.get("c"));
  const key = mode === "video"
    ? mediaKey(videoId, { kind: "video", height: h, container: ct })
    : mediaKey(videoId, { kind: "audio", bitrate: br });

  const resolved = mode === "video"
    ? await resolveVideo(videoId, h, ct)
    : await resolveAudio(videoId, br);

  // LOAD-SHEDDING (see /api/download): honest 503 instead of a hanging stream
  if (resolved.kind === "busy") {
    return Response.json(
      { busy: true, error: "Server busy", hint: "সার্ভার ব্যস্ত — কয়েক সেকেন্ড পরে আবার চেষ্টা করুন।" },
      { status: 503, headers: { "Retry-After": "15" } }
    );
  }

  if (resolved.cancelled) {
    return Response.json({ error: "Cancelled", cancelled: true }, { status: 422 });
  }
  if (resolved.provider === "none") {
    return Response.json(
      {
        error: "All providers failed on this network.",
        logs: resolved.logs.slice(-6),
      },
      { status: 422 }
    );
  }

  let outFile: string | null = null;
  try {
    // the engine always lands an on-disk file now (cache or yt-dlp output)
    outFile = resolved.localFile ?? null;
    if (!outFile || !fs.existsSync(outFile)) throw new Error("no output produced");

    const size = fs.statSync(outFile).size;
    const ext = (outFile.match(/\.([a-z0-9]+)$/i)?.[1] ?? (mode === "video" ? "mp4" : "mp3")).toLowerCase();
    const fileName = mode === "video"
      ? `${safeName(title, "youtube-video")} [${h}p].${ext}`
      : ext === "mp3"
        ? `${safeName(title, "youtube-audio")} [${br}kbps].mp3`
        : `${safeName(title, "youtube-audio")} [source].${ext}`;
    const contentType =
      ext === "m4a" ? "audio/mp4"
      : ext === "webm" ? (mode === "video" ? "video/webm" : "audio/webm")
      : ext === "mkv" ? "video/x-matroska"
      : mode === "video" ? "video/mp4" : "audio/mpeg";

    const nodeStream = fs.createReadStream(outFile);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    // honesty marker: fully streamed → delivered (UI shows "Sent ✓")
    nodeStream.on("close", () => {
      updateJob(key, { delivered: true });
    });

    // cache copies are owned by the sweeper TTL; temp/converted copies go now.
    // ⚠️ compare against the TL_APP_DIR-aware cache dir — process.cwd() in
    // standalone mode is .next/standalone, so the old check never matched and
    // every native download deleted its own cache copy 60s later (repeats
    // always missed the cache and paid the full download+encode again)
    const isCacheCopy = outFile.startsWith(AUDIO_CACHE_DIR);
    const cleanup = (ms: number) => {
      if (!isCacheCopy) scheduleRemoval(outFile!, ms);
    };
    nodeStream.on("close", () => cleanup(60_000));
    nodeStream.on("error", () => cleanup(60_000));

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
    if (outFile) scheduleRemoval(outFile, 5_000);
    return Response.json(
      { error: `Conversion failed: ${(e as Error).message}`, logs: resolved.logs.slice(-6) },
      { status: 422 }
    );
  }
}

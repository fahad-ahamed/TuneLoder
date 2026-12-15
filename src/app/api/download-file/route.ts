import { NextRequest } from "next/server";
import fs from "fs";
import { resolveAudio, resolveVideo, cachedMediaPath, AUDIO_CACHE_DIR, VIDEO_HEIGHTS, mediaKey, PROJECT_ROOT, type VideoContainer } from "@/lib/ytd/providers";
import { updateJob } from "@/lib/ytd/jobs";
import { startSweeper, scheduleRemoval } from "@/lib/ytd/cleanup";
import { activity } from "@/lib/ytd/activity";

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
 *
 * `stream=1` (used by the download manager's Save button): TUNNEL-SAFE mode.
 * Without it this endpoint holds the request until the engine finishes —
 * through the Cloudflare tunnel that is a >100s TTFB, and the edge KILLS the
 * connection (Safari: "Load failed") even though the engine finishes fine.
 * With stream=1 the route answers instantly: file in cache → stream it now;
 * otherwise kick the engine and reply 202 {reprocessing} — the client polls
 * /api/progress and re-GETs, so no long-held request ever exists.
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
  const streamMode = sp.get("stream") === "1";

  startSweeper();

  const h = validHeight(sp.get("h")) ?? 720;
  const br = validBitrate(sp.get("b")) ?? 320;
  const ct = validContainer(sp.get("c"));
  const key = mode === "video"
    ? mediaKey(videoId, { kind: "video", height: h, container: ct })
    : mediaKey(videoId, { kind: "audio", bitrate: br });

  if (streamMode) {
    const cached = cachedMediaPath(key);
    // instant path — straight from the cache copy. Range → 206 slice, so a
    // device-side save resumes from the bytes it already has instead of
    // starting over; a 1-byte probe costs nothing
    // the sweeper can delete the file between cachedMediaPath() and this
    // stat — fall through to the honest 202 engine path instead of an
    // unhandled throw answering a bare 500 (2026-12-15 audit race fix)
    let cachedSize = 0;
    try { cachedSize = fs.statSync(cached?.path ?? "").size; } catch { /* swept mid-flight */ }
    if (cached && cachedSize > 0) {
      const rng = parseRange(req, cachedSize);
      const headers = deliveryHeaders(cached.path, { mode, title, author, br, h });
      if (!rng) updateJob(key, { delivered: true });
      return streamFile(cached.path, { ...headers, "X-Cache": "hit", "X-Media": mode }, key, undefined, rng ? rng.start : 0, rng?.end);
    }
    // not on disk → start the engine (deduped, non-awaited) and answer NOW.
    void (mode === "video" ? resolveVideo(videoId, h, ct) : resolveAudio(videoId, br))
      .then((res) => {
        if (res.cancelled) updateJob(key, { phase: "cancelled" });
        else if (res.provider === "none" && res.kind !== "busy")
          updateJob(key, { phase: "error", kind: res.kind ?? "unknown" });
      })
      .catch(() => updateJob(key, { phase: "error", kind: "unknown" }));
    return Response.json(
      {
        reprocessing: true,
        key,
        hint: "ফাইল ক্যাশে নেই — আবার প্রস্তুত হচ্ছে। Save চাপা থাকলে progress দেখাবে।",
      },
      { status: 202, headers: { "Retry-After": "5", "Cache-Control": "no-store" } }
    );
  }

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
        logs: publicLogs(resolved.logs),
      },
      { status: 422 }
    );
  }

  let outFile: string | null = null;
  try {
    // the engine always lands an on-disk file now (cache or yt-dlp output)
    outFile = resolved.localFile ?? null;
    if (!outFile || !fs.existsSync(outFile)) throw new Error("no output produced");

    const headers = deliveryHeaders(outFile, { mode, title, author, br, h });

    // cache copies are owned by the sweeper TTL; temp/converted copies go now.
    // ⚠️ compare against the TL_APP_DIR-aware cache dir — process.cwd() in
    // standalone mode is .next/standalone, so the old check never matched and
    // every native download deleted its own cache copy 60s later (repeats
    // always missed the cache and paid the full download+encode again)
    const isCacheCopy = outFile.startsWith(AUDIO_CACHE_DIR);
    const cleanup = (ms: number) => {
      if (!isCacheCopy) scheduleRemoval(outFile!, ms);
    };

    const rng = (() => {
      try { return parseRange(req, fs.statSync(outFile).size); } catch { return null; }
    })();
    return streamFile(
      outFile,
      {
        ...headers,
        "X-Provider": resolved.provider,
        "X-Cache": resolved.cached === true ? "hit" : "miss",
        "X-Media": mode,
      },
      key,
      cleanup,
      rng ? rng.start : 0,
      rng?.end
    );
  } catch (e) {
    // never scheduleRemoval a cache copy (same rule as the streaming paths —
    // an error mid-response used to delete the fresh cache entry)
    if (outFile && !outFile.startsWith(AUDIO_CACHE_DIR)) scheduleRemoval(outFile, 5_000);
    return Response.json(
      { error: `Conversion failed: ${(e as Error).message}`, logs: publicLogs(resolved.logs) },
      { status: 422 }
    );
  }
}

/** public error tails must not disclose absolute server paths */
function publicLogs(logs: string[]): string[] {
  return logs.slice(-6).map((l) => l.split(PROJECT_ROOT).join("[app]"));
}

/** Content-Type + attachment filename for a resolved cache file */
function deliveryHeaders(
  outFile: string,
  p: { mode: "audio" | "video"; title: string; author: string; br: number; h: number }
): Record<string, string> {
  const ext = (outFile.match(/\.([a-z0-9]+)$/i)?.[1] ?? (p.mode === "video" ? "mp4" : "mp3")).toLowerCase();
  const fileName = p.mode === "video"
    ? `${safeName(p.title, "youtube-video")} [${p.h}p].${ext}`
    : ext === "mp3"
      ? `${safeName(p.title, "youtube-audio")} [${p.br}kbps].mp3`
      : `${safeName(p.title, "youtube-audio")} [source].${ext}`;
  const contentType =
    ext === "m4a" ? "audio/mp4"
    : ext === "webm" ? (p.mode === "video" ? "video/webm" : "audio/webm")
    : ext === "mkv" ? "video/x-matroska"
    : p.mode === "video" ? "video/mp4" : "audio/mpeg";
  return {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
  };
}

/** stream an on-disk file as the response; honest "delivered" marker +
 *  post-transfer cleanup for non-cache (temp/converted) copies.
 *  ABORT-PROOF: browsers cancel streams all the time (user navigates, the
 *  save queue's probe never reads the body, range requests…). Readable.toWeb
 *  threw "Invalid state: Controller is already closed" as an uncaughtException
 *  on every cancel — killing the whole server process and every in-flight
 *  download with it. Hand-rolled controller + closed flag never throws. */
function streamFile(
  outFile: string,
  headers: Record<string, string>,
  key: string,
  cleanup?: (ms: number) => void,
  start = 0,
  end?: number
): Response {
  const size = fs.statSync(outFile).size;
  // a Range request with start=0 is STILL partial (bytes=0-0 → 1 byte) —
  // that's the device-side save probe, so partial-ness must come from the
  // presence of the range, not from start > 0
  const partial = start > 0 || end != null;
  const nodeStream = fs.createReadStream(outFile, partial ? { start, end: end ?? size - 1 } : undefined);
  let closed = false;
  const finish = (ok: boolean) => {
    if (closed) return;
    closed = true;
    nodeStream.destroy();
    if (ok && !partial) updateJob(key, { delivered: true });
    // full stream = all bytes reached the device, but the save may still be in
    // its delivery step (share sheet / anchor) — keep 10min; a confirmed save
    // removes it sooner via /api/save-confirmed
    cleanup?.(ok ? 600_000 : 300_000);
  };
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
        } catch {
          // controller already closed (client aborted) — stop reading, never throw
          finish(false);
        }
      });
      nodeStream.on("end", () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
        if (!partial) {
          updateJob(key, { delivered: true });
          activity("serve", `${key} fully delivered — ${(size / 1048576).toFixed(1)} MB`);
        } else if (start > 0) {
          // a REAL resume (a 0-0 probe also ends "partial" — not an event)
          activity("resume", `${key} resumed at byte ${start} — transfer completed`);
        }
        // client went away mid-stream — keep the file 5min so the device can
        // reconnect and RESUME from its partial bytes (never delete mid-save)
        cleanup?.(600_000);
      });
      nodeStream.on("error", () => finish(false));
      nodeStream.on("close", () => finish(false));
    },
    cancel() {
      // client aborted — tear down cleanly instead of crashing the process
      finish(false);
    },
  });

  return new Response(webStream, {
    status: partial ? 206 : 200,
    headers: {
      ...headers,
      // Next strips Content-Length for stream bodies — the save progress bar
      // (and any client) reads the true size from this header instead; it
      // survives every proxy intact
      "X-Media-Size": String(size),
      "Accept-Ranges": "bytes",
      ...(partial ? { "Content-Range": `bytes ${start}-${end ?? size - 1}/${size}` } : {}),
      "Cache-Control": "no-store",
    },
  });
}

/** parse `Range: bytes=start-[end]` — the resume primitive: the device-side
 *  save re-requests from the bytes already written to disk. null → 200 full */
function parseRange(req: NextRequest, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (!m || size <= 0) return null;
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (!Number.isFinite(start) || start > end || start >= size) return null;
  return { start, end };
}

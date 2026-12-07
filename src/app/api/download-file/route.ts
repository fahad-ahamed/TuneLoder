import { NextRequest } from "next/server";
import fs from "fs";
import { Readable } from "stream";
import { resolveAudio, AUDIO_CACHE_DIR } from "@/lib/ytd/providers";
import { updateJob, jobKey } from "@/lib/ytd/jobs";
import { startSweeper, scheduleRemoval } from "@/lib/ytd/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// no maxDuration — self-hosted VPS has no execution-time limit

const ALLOWED_BITRATES = [320, 256, 192, 128, 96, 64];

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
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const videoId = (sp.get("v") ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return Response.json({ error: "Missing or invalid videoId" }, { status: 400 });
  }
  const bitrate = ALLOWED_BITRATES.includes(Number(sp.get("b"))) ? Number(sp.get("b")) : 320;
  const title = (sp.get("t") ?? "").slice(0, 200) || `YouTube ${videoId}`;
  const author = (sp.get("a") ?? "").slice(0, 200) || "Unknown";

  startSweeper();

  const resolved = await resolveAudio(videoId, bitrate);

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

  let mp3File: string | null = null;
  try {
    // the engine always lands an on-disk file now (cache or yt-dlp output)
    mp3File = resolved.localFile ?? null;
    if (!mp3File || !fs.existsSync(mp3File)) throw new Error("no output produced");

    const size = fs.statSync(mp3File).size;
    const fileName = `${safeName(title, "youtube-audio")} [${bitrate}kbps].mp3`;

    const nodeStream = fs.createReadStream(mp3File);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    // honesty marker: fully streamed → delivered (UI shows "Sent ✓")
    nodeStream.on("close", () => {
      updateJob(jobKey(videoId, bitrate), { delivered: true });
    });

    // cache copies are owned by the sweeper TTL; temp/converted copies go now.
    // ⚠️ compare against the TL_APP_DIR-aware cache dir — process.cwd() in
    // standalone mode is .next/standalone, so the old check never matched and
    // every native download deleted its own cache copy 60s later (repeats
    // always missed the cache and paid the full download+encode again)
    const isCacheCopy = mp3File.startsWith(AUDIO_CACHE_DIR);
    const cleanup = (ms: number) => {
      if (!isCacheCopy) scheduleRemoval(mp3File!, ms);
    };
    nodeStream.on("close", () => cleanup(60_000));
    nodeStream.on("error", () => cleanup(60_000));

    return new Response(webStream, {
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        "Cache-Control": "no-store",
        "X-Provider": resolved.provider,
        "X-Cache": resolved.cached === true ? "hit" : "miss",
      },
    });
  } catch (e) {
    if (mp3File) scheduleRemoval(mp3File, 5_000);
    return Response.json(
      { error: `Conversion failed: ${(e as Error).message}`, logs: resolved.logs.slice(-6) },
      { status: 422 }
    );
  }
}

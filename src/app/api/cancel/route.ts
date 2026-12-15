import { NextRequest } from "next/server";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";
import { cancelJob, mediaKey, VIDEO_HEIGHTS } from "@/lib/ytd/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Cancel an in-flight engine job (used by the Telegram bot's Cancel button and
 * the site's per-track cancel). Kills the running yt-dlp child; the download
 * route that started it will return {"error":"Cancelled"}.
 * Audio: {videoId, bitrate} (unchanged). Video: {videoId, mode:"video",
 * height, container?} — the key must match the job that is running.
 */
export async function POST(req: NextRequest) {
  // cancellation is intentionally public (the site's own buttons need it) —
  // a per-IP window keeps it from becoming a free kill-switch for abusers
  if (!rateLimit(`cancel:${clientIp(req)}`, 30, 60_000)) {
    return Response.json({ error: "Too many requests" }, { status: 429 });
  }
  let body: { videoId?: string; bitrate?: number; mode?: string; height?: number; container?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const videoId = (body.videoId ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return Response.json({ error: "Missing or invalid videoId" }, { status: 400 });
  }
  if (body.mode === "video") {
    const height = (VIDEO_HEIGHTS as readonly number[]).includes(Number(body.height)) ? Number(body.height) : 720;
    const container = body.container === "webm" ? "webm" : "mp4";
    cancelJob(mediaKey(videoId, { kind: "video", height, container }));
    return Response.json({ ok: true });
  }
  // audio (any sane mp3 bitrate — must match what started the job)
  const bitrate = Number.isInteger(Number(body.bitrate)) && Number(body.bitrate) >= 32 && Number(body.bitrate) <= 320
    ? Number(body.bitrate)
    : 320;
  cancelJob(videoId, bitrate);
  return Response.json({ ok: true });
}

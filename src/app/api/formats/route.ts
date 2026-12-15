import { NextRequest, NextResponse } from "next/server";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";
import { probeFormats } from "@/lib/ytd/formats";
import { videoExists } from "@/lib/ytd/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Dynamic format options for ONE video — the shared source of truth for the
 * website's Audio/Video chips and the Telegram bot's inline keyboards. Every
 * option in the response was actually seen in the source's format list this
 * probe; nothing is hardcoded, so an unavailable resolution/container is
 * never offered anywhere.
 */
export async function POST(req: NextRequest) {
  let body: { videoId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!rateLimit(`fmt:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests — slow down a little." }, { status: 429 });
  }
  const videoId = (body.videoId ?? "").trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return NextResponse.json({ error: "Missing or invalid videoId" }, { status: 400 });
  }

  // dead link → fail here in ~1s instead of a 45s probe
  const exists = await videoExists(videoId);
  if (exists === false) {
    return NextResponse.json(
      { error: "This video doesn't exist — it was removed or the ID is wrong." },
      { status: 404 }
    );
  }

  try {
    const info = await probeFormats(videoId);
    return NextResponse.json({ ok: true, ...info });
  } catch (e) {
    return NextResponse.json(
      { error: `Format probe failed: ${(e as Error).message.slice(0, 180)}` },
      { status: 502 }
    );
  }
}

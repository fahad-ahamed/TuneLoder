import { NextRequest, NextResponse } from "next/server";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";
import { cachedMatch, forgetMatch, matchOnYouTube, storeMatch } from "@/lib/spotify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST { title, author, exclude } — self-heal for dead Spotify matches.
 *
 * Every Spotify song is matched to ONE YouTube upload and cached 14 days.
 * Uploads do die (private / removed / age-restricted) — the bot then retries
 * the same dead videoId forever and a playlist feels like "only 1 song came
 * down" (seen 2026-12-01: Pal Pal + Jhol retried twice, same failure, while
 * a fresh ytsearch returns a different, alive upload).
 *
 * Contract: heal ONLY what the cache actually matched (the bot sends the dead
 * videoId as `exclude`) — a plain YouTube-link track that died has no
 * "alternative upload" concept and pays zero searches here. Otherwise forget
 * the stale entry, re-search YouTube right now, cache the fresh upload and
 * hand it back; the bot retries the job once with the new videoId.
 */
export async function POST(req: NextRequest) {
  if (!rateLimit(`rematch:${clientIp(req)}`, 10, 60_000)) {
    return NextResponse.json({ error: "Too many requests — try again in a minute." }, { status: 429 });
  }
  let body: { title?: string; author?: string; exclude?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const title = String(body.title ?? "").trim().slice(0, 200);
  const author = String(body.author ?? "").trim().slice(0, 200);
  const exclude = String(body.exclude ?? "").trim();
  if (!title || !author) {
    return NextResponse.json({ error: "Missing 'title' or 'author'" }, { status: 400 });
  }
  if (!/^[a-zA-Z0-9_-]{11}$/.test(exclude)) {
    return NextResponse.json({ error: "Missing or invalid 'exclude' videoId" }, { status: 400 });
  }

  const query = `${author} ${title} audio`.replace(/\s+/g, " ").trim();
  const cached = cachedMatch(query);
  if (cached !== exclude) {
    // not a cached Spotify match — nothing this endpoint can heal
    return NextResponse.json({ healed: false, reason: "not a cached match" });
  }

  forgetMatch(query); // the cached upload is dead — stop serving it
  const m = await matchOnYouTube(query);
  if (!m || !m.videoId || m.videoId === exclude) {
    return NextResponse.json({ healed: false, reason: "no different upload found" });
  }
  storeMatch(query, m.videoId);
  return NextResponse.json({ healed: true, videoId: m.videoId, title: m.title });
}

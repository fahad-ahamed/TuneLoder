import { NextRequest, NextResponse } from "next/server";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";
import {
  parseSpotifyUrl,
  getSpotifyEntity,
  matchOnYouTube,
  mapPool,
  cachedMatch,
  storeMatch,
  flushMatchCache,
  type SpotifyEntity,
  type SpotifyMetaTrack,
  type YtMatch,
} from "@/lib/spotify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MATCH_POOL = 6; // parallel ytsearch jobs (flat list lookups, no download)

/**
 * POST { url } — Spotify track/album/playlist link.
 * Returns the same shape the page already consumes from /api/info
 * ({ type: "video" | "playlist", ... }) so the UI and download flows stay
 * identical; each track's videoId is the best YouTube match for the Spotify
 * song, while title/author/thumbnail keep the SPOTIFY metadata.
 */
export async function POST(req: NextRequest) {
  // one request fans out up to ~6 parallel YouTube searches for up to 200
  // tracks — without a cap an anonymous client burns CPU + YouTube quota
  if (!rateLimit(`spinfo:${clientIp(req)}`, 6, 60_000)) {
    return NextResponse.json({ error: "Too many requests — try again in a minute." }, { status: 429 });
  }
  let body: { url?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const url = String(body.url ?? "").trim();
  const parsed = parseSpotifyUrl(url);
  if (!parsed) {
    return NextResponse.json(
      { error: "Not a Spotify link — paste an open.spotify.com track/album/playlist URL" },
      { status: 400 }
    );
  }

  let entity: SpotifyEntity;
  try {
    entity = await getSpotifyEntity(parsed.kind, parsed.id);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 422 });
  }

  if (!entity.tracks.length) {
    return NextResponse.json({ error: "Spotify entity has no tracks — it may be private or empty" }, { status: 422 });
  }

  // de-dup identical songs before matching (same title+author+duration)
  const seen = new Set<string>();
  const unique: SpotifyMetaTrack[] = entity.tracks.filter((t) => {
    const k = `${t.title}|${t.author}|${t.durationMs ?? 0}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // match each Spotify song to a YouTube upload (fixed pool, honest failures).
  // Cache first: a song seen in the last 14 days (any chat/request) returns
  // instantly — only cache misses spawn a real ytsearch.
  const matched: { meta: SpotifyMetaTrack; match: YtMatch | null }[] = await mapPool(unique, MATCH_POOL, async (t) => {
    const query = `${t.author} ${t.title} audio`.replace(/\s+/g, " ").trim();
    const expectedSec = t.durationMs ? Math.round(t.durationMs / 1000) : undefined;
    const hit = cachedMatch(query);
    if (hit) return { meta: t, match: { videoId: hit, title: t.title } };
    const m = await matchOnYouTube(query, 30_000, expectedSec);
    storeMatch(query, m?.videoId ?? null);
    return { meta: t, match: m };
  });

  // one retry pass for the misses — a transient ytsearch failure (network
  // blip, busy box) must not shrink a 50-song playlist down to "2 matched",
  // which reads to the user as "playlist-এ মাত্র ১-২টা track detect করে"
  // (complaint 2026-12-01). Misses stay uncached, so this is the only cost.
  const misses = matched.filter((r) => !r.match);
  if (misses.length) {
    await mapPool(misses, MATCH_POOL, async (r) => {
      const query = `${r.meta.author} ${r.meta.title} audio`.replace(/\s+/g, " ").trim();
      const expectedSec = r.meta.durationMs ? Math.round(r.meta.durationMs / 1000) : undefined;
      const m = await matchOnYouTube(query, 30_000, expectedSec);
      if (m) {
        storeMatch(query, m.videoId);
        r.match = m;
      }
    });
    flushMatchCache();
  }
  flushMatchCache(); // best-effort — repeat requests must not re-search these

  const tracks = matched
    .filter((r) => r.match)
    .map((r) => ({
      videoId: r.match!.videoId,
      title: r.meta.title,
      author: r.meta.author,
      // honesty: the UI shows WHICH YouTube upload matched (Spotify links are
      // search-matched; a bad match is visible before any download)
      matchedTitle: r.match!.title !== r.meta.title ? r.match!.title : undefined,
      thumbnail: entity.cover || `https://i.ytimg.com/vi/${r.match!.videoId}/hqdefault.jpg`,
      duration: r.meta.durationMs ? undefined : r.match?.duration,
    }));

  if (!tracks.length) {
    return NextResponse.json(
      { error: "No YouTube matches found for these Spotify songs — try again" },
      { status: 422 }
    );
  }

  const isVideo = parsed.kind === "track";
  return NextResponse.json({
    type: isVideo ? "video" : "playlist",
    kind: entity.kind,
    playlistId: `spotify:${entity.kind}:${entity.id}`,
    title: entity.title,
    author: entity.author,
    thumbnail: entity.cover,
    trackCount: unique.length,
    matchedCount: tracks.length,
    source: entity.source,
    // video shape uses `track`; playlist shape uses `tracks`
    ...(isVideo ? { track: tracks[0] } : { tracks }),
  });
}

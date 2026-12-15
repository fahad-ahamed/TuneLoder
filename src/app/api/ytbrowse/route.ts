import { NextRequest, NextResponse } from "next/server";
import { spawn } from "child_process";
import { engineBinaries, orderedCookieSets, cookieSetPath } from "@/lib/ytd/providers";
import { getSettings } from "@/lib/ytd/settings";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Browse-YouTube data source: YouTube SEARCH + discovery feeds (trending /
 * music / gaming / classics) through yt-dlp's flat-playlist extractor — the
 * same binary, egress path (WARP/direct) and cookie chain the download engine
 * already uses, so the datacenter IP never hits YouTube directly.
 *
 * WHY IT USED TO SHOW THE SAME VIDEOS: the old config sorted music/gaming by
 * ALL-TIME view count (sp=CAMSAhAB) seeded from one static query — that list
 * is literally "the classics of YouTube" and never changes. Now every feed
 * rotates through a SEED POOL on each refresh and all discovery feeds use
 * "sort by views + uploaded this week" (sp=CAMSAggC), so the lists genuinely
 * change between visits. All-time classics stay reachable as their own feed.
 *
 * Speed (stale-while-revalidate): the LAST good list per feed+query is served
 * INSTANTLY (even past its TTL, up to 45 min) while a background refresh with
 * the next seed runs; the client re-polls once and gets the fresh list.
 *
 * Cost control for the small box:
 *  - flat playlist only (metadata; no per-video format probes)
 *  - 5-minute fresh window per seed + 45-minute stale window
 *  - max 2 concurrent yt-dlp search spawns; honest 503 beyond that
 */

type BrowseItem = {
  videoId: string;
  title: string;
  author: string;
  durationSec?: number;
  views?: number;
  thumb: string;
};

type Entry = { at: number; items: BrowseItem[]; seed: string };

const CACHE_TTL_MS = 5 * 60 * 1000;
const STALE_MAX_MS = 45 * 60 * 1000;
const CACHE_MAX = 120;
const MAX_CONCURRENT = 2;
const SPAWN_TIMEOUT_MS = 30_000;
const MAX_ITEMS = 40;

/** sort-by-views + uploaded-this-week → fresh + popular, rotates naturally */
const SP_WEEK = "CAMSAggC";
/** sort-by-views, all time → the classics (dedicated feed, no rotation needed) */
const SP_ALL = "CAMSAhAB";

// broad, high-volume seeds — with the this-week filter, niche queries return
// only 1-2 results while broad categories always have massive weekly pools
const FEEDS: Record<string, { seeds: string[]; sp: string }> = {
  trending: { seeds: ["trending", "popular", "new", "viral", "top"], sp: SP_WEEK },
  music: { seeds: ["music", "songs", "new song", "music video", "hits"], sp: SP_WEEK },
  gaming: { seeds: ["gaming", "gameplay", "walkthrough", "gaming highlights", "esports"], sp: SP_WEEK },
  classics: { seeds: ["music", "gaming"], sp: SP_ALL },
};

/** last good list per feed+q — served instantly, refreshed in the background */
const lastGood = new Map<string, Entry>();
/** per-seed cache — cheap repeats while a seed is fresh */
const seedCache = new Map<string, Entry>();
/** seed rotation pointer per feed+q — every refresh moves to the next seed */
const seedIdx = new Map<string, number>();
let running = 0;
const inflightBg = new Set<string>();

function cachePut(map: Map<string, Entry>, key: string, items: BrowseItem[], seed: string) {
  if (map.size >= CACHE_MAX) {
    const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) map.delete(oldest[0]);
  }
  map.set(key, { at: Date.now(), items, seed });
}

function flatThumb(id: string, entry: Record<string, unknown>): string {
  const thumbs = entry.thumbnails as { url?: string; width?: number }[] | undefined;
  // prefer a mid-size thumbnail (hq/mq) — the biggest is often a webp crop
  const usable = (thumbs ?? [])
    .filter((t) => typeof t.url === "string" && (t.width ?? 0) <= 640 && (t.width ?? 0) > 0)
    .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
  return usable || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

function normalize(entry: Record<string, unknown>, i: number): BrowseItem | null {
  const id = typeof entry.id === "string" && /^[a-zA-Z0-9_-]{11}$/.test(entry.id)
    ? entry.id
    : (typeof entry.url === "string" ? (entry.url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1] ?? null) : null);
  if (!id) return null;
  const title = String(entry.title ?? `Video ${i + 1}`).slice(0, 150);
  const author = String(entry.uploader ?? entry.channel ?? "YouTube").slice(0, 120);
  const durationSec = Number.isFinite(Number(entry.duration)) && Number(entry.duration) > 0
    ? Math.round(Number(entry.duration))
    : undefined;
  const views = Number.isFinite(Number(entry.view_count)) && Number(entry.view_count) > 0
    ? Number(entry.view_count)
    : undefined;
  return { videoId: id, title, author, durationSec, views, thumb: flatThumb(id, entry) };
}

/** One yt-dlp flat-playlist run; resolves with the parsed JSON. */
function runFlatPlaylist(url: string, playlistItems: number): Promise<Record<string, unknown>> {
  const { ytdlp } = engineBinaries();
  const s = getSettings();
  const cookieSets = orderedCookieSets();
  const cookieFile = cookieSets.length > 0 ? cookieSetPath(cookieSets[0]) : null;

  const args = [
    "--flat-playlist",
    "--dump-single-json",
    "--no-warnings",
    "--force-ipv4",
    "--socket-timeout", "15",
    "--retries", "2",
    "--extractor-retries", "2",
    "--playlist-items", `1:${playlistItems}`,
    ...(cookieFile ? ["--cookies", cookieFile] : []),
    ...(s.proxyUrl ? ["--proxy", s.proxyUrl] : []),
    url,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(ytdlp, args, { env: process.env });
    let out = "";
    let errTail = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Search timed out — try again in a moment"));
    }, SPAWN_TIMEOUT_MS);

    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => {
      errTail = (errTail + d.toString()).slice(-500);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`yt-dlp could not start: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = errTail.split("\n").filter(Boolean).pop() ?? `yt-dlp exited ${code}`;
        reject(new Error(msg.replace(/^ERROR:\s*/i, "").slice(0, 180)));
        return;
      }
      try {
        resolve(JSON.parse(out) as Record<string, unknown>);
      } catch {
        reject(new Error("Could not parse the YouTube listing"));
      }
    });
  });
}

/** next seed for this feed+q (rotation pointer) + the target URL for it */
function seedTarget(feed: string, q: string, lk: string): { seed: string; target: string } {
  if (feed === "search") {
    return { seed: q, target: `ytsearch${Math.min(MAX_ITEMS, 30)}:${q}` };
  }
  const cfg = FEEDS[feed];
  const idx = (seedIdx.get(lk) ?? 0) % cfg.seeds.length;
  seedIdx.set(lk, idx + 1);
  const seed = cfg.seeds[idx];
  return { seed, target: `https://www.youtube.com/results?search_query=${encodeURIComponent(seed)}&sp=${cfg.sp}` };
}

/** one fresh fetch: rotates the seed, fills both caches, returns the items */
async function fetchFresh(lk: string, feed: string, q: string): Promise<Entry> {
  if (running >= MAX_CONCURRENT) {
    throw Object.assign(new Error("Server busy — try again in a few seconds"), { busy: true });
  }
  running++;
  try {
    // seed rotation WITH fallback: a this-week filtered seed can come back
    // sparse — try up to 3 seeds and keep the fullest list
    let best: Entry | null = null;
    const tries = feed === "search" ? 1 : 3;
    for (let t = 0; t < tries; t++) {
      const { seed, target } = seedTarget(feed, q, lk);
      const j = await runFlatPlaylist(target, MAX_ITEMS);
      const entries = Array.isArray(j.entries) ? (j.entries as Record<string, unknown>[]) : [];
      const items = entries
        .map(normalize)
        .filter((x): x is BrowseItem => x !== null)
        .slice(0, MAX_ITEMS);
      const e: Entry = { at: Date.now(), items, seed };
      // same CACHE_MAX eviction as cachePut — an attacker rotating unique
      // queries used to grow this map (and RSS) without bound
      if (lastGood.size >= CACHE_MAX) {
        const oldest = [...lastGood.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) lastGood.delete(oldest[0]);
      }
      lastGood.set(lk, e);
      if (items.length >= 10 || feed === "search") {
        if (feed !== "search") cachePut(seedCache, `${lk}|${seed}`, items, seed);
        return e;
      }
      if (!best || items.length > best.items.length) best = e;
    }
    if (best && best.items.length > 0) return best; // sparse but honest
    throw new Error("No videos found — try a different query");
  } finally {
    running--;
  }
}

/** background SWR refresh (never awaited by the request thread) */
function kickBg(lk: string, feed: string, q: string): void {
  if (inflightBg.has(lk)) return;
  inflightBg.add(lk);
  fetchFresh(lk, feed, q)
    .catch(() => { /* keep serving the last-good list */ })
    .finally(() => inflightBg.delete(lk));
}

type BrowseResult = { items: BrowseItem[]; cached: boolean; stale: boolean; seed: string };

async function browse(feed: string, q: string, force: boolean): Promise<BrowseResult> {
  const lk = `${feed}:${q.trim().toLowerCase()}`;
  const lg = lastGood.get(lk);

  if (lg && Date.now() - lg.at < CACHE_TTL_MS && !force) {
    return { items: lg.items, cached: true, stale: false, seed: lg.seed };
  }
  // STALE-WHILE-REVALIDATE: past the fresh window, serve the last list
  // immediately and refresh with the NEXT seed in the background — re-entry
  // into Browse never waits for a yt-dlp spawn again
  if (lg && Date.now() - lg.at < STALE_MAX_MS && !force) {
    kickBg(lk, feed, q);
    return { items: lg.items, cached: false, stale: true, seed: lg.seed };
  }
  const e = await fetchFresh(lk, feed, q);
  return { items: e.items, cached: false, stale: false, seed: e.seed };
}

export async function POST(req: NextRequest) {
  // unbounded unique queries would grow the SWR caches forever + spawn yt-dlp
  // per request — anonymous fan-out gets a per-IP sliding window
  if (!rateLimit(`ytb:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests — slow down a little." }, { status: 429 });
  }
  let body: { q?: string; feed?: string; force?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  return handle(String(body.feed ?? "trending"), String(body.q ?? ""), body.force === true);
}

export async function GET(req: NextRequest) {
  if (!rateLimit(`ytb:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many requests — slow down a little." }, { status: 429 });
  }
  const sp = req.nextUrl.searchParams;
  return handle(
    sp.get("feed") ?? (sp.get("q") ? "search" : "trending"),
    sp.get("q") ?? "",
    sp.get("force") === "1"
  );
}

async function handle(feedRaw: string, qRaw: string, force: boolean) {
  const feed = ["search", ...Object.keys(FEEDS)].includes(feedRaw) ? feedRaw : "trending";
  const q = qRaw.trim().slice(0, 120);
  if (feed === "search" && !q) {
    return NextResponse.json({ error: "Missing search query" }, { status: 400 });
  }
  try {
    const r = await browse(feed, q, force);
    return NextResponse.json({
      ok: true,
      feed,
      q: feed === "search" ? q : "",
      items: r.items,
      cached: r.cached,
      stale: r.stale,
      seed: r.seed,
      updating: r.stale,
    });
  } catch (e) {
    const err = e as Error & { busy?: boolean };
    return NextResponse.json(
      { error: err.message || "Browse failed" },
      { status: err.busy ? 503 : 502 }
    );
  }
}

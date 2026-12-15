import { NextRequest } from "next/server";
import { rateLimit, clientIp } from "@/lib/ytd/ratelimit";
import fs from "fs";
import { cachedMediaPath } from "@/lib/ytd/providers";
import { scheduleRemoval } from "@/lib/ytd/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** the device reports a save finished 100% — only NOW may the engine copy go.
 *  Cleanup is gated on this verified-save confirm (never on stream end): an
 *  interrupted or slow save always finds its file still on the server. The
 *  180min sweeper stays as the backstop for saves that never happen. */
export async function POST(req: NextRequest) {
  // public by design (the browser confirms its save) — rate-capped so it can
  // not be weaponized as a cache-eviction hammer
  if (!rateLimit(`sc:${clientIp(req)}`, 60, 60_000)) {
    return Response.json({ error: "Too many requests" }, { status: 429 });
  }
  let body: { key?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const key = String(body.key ?? "");
  if (!/^[A-Za-z0-9_-]{6,24}:[a-z0-9]{1,8}$/i.test(key)) {
    return Response.json({ error: "Invalid key" }, { status: 400 });
  }
  const cached = cachedMediaPath(key);
  if (cached && fs.existsSync(cached.path)) {
    // verified save → the cached copy is no longer needed; remove shortly
    // (small grace window in case a retry/second delivery still wants it)
    scheduleRemoval(cached.path, 45_000);
    return Response.json({ ok: true, cleanup: "scheduled" });
  }
  return Response.json({ ok: true, cleanup: "none" });
}

import { NextRequest, NextResponse } from "next/server";
import { getJob } from "@/lib/ytd/jobs";
import { cachedMediaPath } from "@/lib/ytd/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key") ?? "";
  // audio keys: `id:320` · video keys: `id:v720` / `id:v2160w` (webm)
  if (!/^[a-zA-Z0-9_-]{11}:[a-z0-9]{1,6}$/.test(key)) {
    return NextResponse.json({ phase: "idle" });
  }
  const j = getJob(key);
  if (!j) return NextResponse.json({ phase: "idle" });
  // honest readiness: "done" in job memory is not enough — the sweeper can
  // evict the cache copy later, so the UI must never offer Save for a file
  // that is not actually on disk right now
  const f = cachedMediaPath(key);
  return NextResponse.json({
    ...j,
    ready: j.phase === "done" ? f != null : undefined,
    sizeBytes: f?.size,
  });
}

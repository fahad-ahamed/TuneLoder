import { NextRequest, NextResponse } from "next/server";
import { getJob } from "@/lib/ytd/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get("key") ?? "";
  // audio keys: `id:320` · video keys: `id:v720` / `id:v2160w` (webm)
  if (!/^[a-zA-Z0-9_-]{11}:[a-z0-9]{1,6}$/.test(key)) {
    return NextResponse.json({ phase: "idle" });
  }
  return NextResponse.json(getJob(key) ?? { phase: "idle" });
}

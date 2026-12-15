import { NextRequest, NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/ytd/admin";
import { egressSnapshot, resetStats, egressProxyArgs, classifyProxy } from "@/lib/ytd/egress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unauthorized() {
  return NextResponse.json({ error: "Admin login required" }, { status: 401 });
}

/**
 * Admin-only live egress readout (admin → Network/Egress card):
 *   mode      the admin's chosen path policy (auto/warp/direct/all)
 *   path      what the NEXT engine spawn will actually use
 *   stats     runs/fails per path + egress-flips (persisted 60s cadence)
 *   switches  recent tunnelwatch log lines (PATH SWITCH, probe FAILs, …)
 *
 * POST {reset:true} zeroes the counters.
 */
export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  const snap = egressSnapshot();
  return NextResponse.json({
    ok: true,
    ...snap,
    // what the next spawn would use — the honest "live" view
    nextArgs: egressProxyArgs().join(" ") || "(direct)",
    nextKind: classifyProxy(egressProxyArgs()[1]),
  });
}

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  let body: { reset?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (body.reset) {
    resetStats();
    return NextResponse.json({ ok: true, reset: true });
  }
  return NextResponse.json({ error: "Nothing to do" }, { status: 400 });
}

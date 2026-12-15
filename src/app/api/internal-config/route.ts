import { NextRequest } from "next/server";
import { hasInternalKey } from "@/lib/ytd/internalkey";
import { getSettings } from "@/lib/ytd/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Bot-only config readout (x-internal-key header, same secret as
 * /api/fetch-audio). The bot's queue runner polls this at the start of every
 * queue run so "Engine settings → botParallel" applies instantly, without a
 * bot restart. Admin-cookie routes (/api/settings) are deliberately not
 * readable by the bot.
 */
export async function GET(req: NextRequest) {
  if (!hasInternalKey(req)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const s = getSettings();
  // branding.name feeds every bot message ("TuneLoad" until renamed in /admin)
  return Response.json({ botParallel: s.botParallel, maxConcurrency: s.maxConcurrency, branding: s.branding });
}

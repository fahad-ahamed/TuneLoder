import { NextRequest } from "next/server";
import { isAdminRequest } from "@/lib/ytd/admin";
import { activityFeed } from "@/lib/ytd/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** admin-only: live process history — engine phases, file serves, resumes,
 *  auto sweeps, manual cleans, config changes (newest first) */
export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  return Response.json({ events: activityFeed() });
}

import { NextRequest } from "next/server";
import { isAdminRequest } from "@/lib/ytd/admin";
import { cleanAll } from "@/lib/ytd/cleanup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** admin-only: manual full server clean — engine cache + temp downloads.
 *  In-flight downloads keep their open file handle (POSIX semantics), so a
 *  running transfer never breaks; future re-downloads just re-run the engine. */
export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  try {
    const r = await cleanAll();
    return Response.json({ ok: true, files: r.files, bytes: r.bytes });
  } catch (e) {
    return Response.json({ error: `Clean failed: ${(e as Error).message}` }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/ytd/admin";
import {
  clearGoogleConfig,
  googleConfigured,
  parseEmailList,
  readGoogleConfig,
  redirectUriFor,
  saveGoogleConfig,
} from "@/lib/ytd/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unauthorized() {
  return NextResponse.json({ error: "Admin login required" }, { status: 401 });
}

/**
 * GET — status probe for the admin dashboard.
 * Public part: whether Google sign-in is configured (the login card shows the
 * button without logging in first). Secret-bearing fields only go out with an
 * admin session; the client secret itself NEVER leaves the server.
 */
export async function GET(req: NextRequest) {
  const authed = isAdminRequest(req);
  const configured = googleConfigured();
  if (!authed) return NextResponse.json({ configured, authed: false });

  const cfg = readGoogleConfig();
  return NextResponse.json({
    configured,
    authed: true,
    clientId: cfg?.clientId ?? "",
    clientSecretSet: !!cfg?.clientSecret,
    // masked hint so the admin can tell a stored secret apart from a fresh one
    clientSecretHint: cfg?.clientSecret
      ? `${cfg.clientSecret.slice(0, 3)}…${cfg.clientSecret.slice(-4)}`
      : "",
    emails: cfg?.emails ?? [],
    redirectUri: redirectUriFor(req),
  });
}

/**
 * POST — save the Google OAuth config (admin only).
 * Body: { clientId, clientSecret, emails } — an empty clientSecret keeps the
 * stored one (so re-saving the email list alone doesn't need a re-paste).
 */
export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  let body: { clientId?: string; clientSecret?: string; emails?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const clientId = String(body.clientId ?? "").trim();
  const clientSecret = String(body.clientSecret ?? "").trim();
  const emails = parseEmailList(body.emails);

  if (clientId && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(clientId)) {
    return NextResponse.json(
      { error: "Client ID should look like 1234567890-abc123.apps.googleusercontent.com" },
      { status: 400 }
    );
  }
  const current = readGoogleConfig();
  const secretToStore = clientSecret || current?.clientSecret || "";
  if (clientId && !secretToStore) {
    return NextResponse.json(
      { error: "Paste the client secret too (or leave the client id empty to disable)" },
      { status: 400 }
    );
  }
  if (!clientId) {
    // clearing everything = disable; an explicit empty save is treated as reset
    clearGoogleConfig();
    return NextResponse.json({ ok: true, configured: false });
  }

  const invalid = emails.filter((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  if (emails.length === 0 || invalid.length > 0) {
    return NextResponse.json(
      {
        error: emails.length === 0
          ? "Add at least one allowed email — nobody may sign in without one"
          : `Not a valid email: ${invalid[0]}`,
      },
      { status: 400 }
    );
  }

  saveGoogleConfig({ clientId, clientSecret: secretToStore, emails });
  return NextResponse.json({ ok: true, configured: googleConfigured() });
}

/** DELETE — disable Google sign-in (removes the stored config). */
export async function DELETE(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  clearGoogleConfig();
  return NextResponse.json({ ok: true, configured: false });
}

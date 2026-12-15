import { NextRequest, NextResponse } from "next/server";
import {
  GOOGLE_STATE_COOKIE,
  googleConfigured,
  issueGoogleState,
  readGoogleConfig,
  redirectUriFor,
} from "@/lib/ytd/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET — start the Google OAuth roundtrip: set the signed CSRF state cookie
 * and 302 to Google's consent screen. `prompt=select_account` so a second
 * admin account on the same browser can switch Google identities.
 */
export async function GET(req: NextRequest) {
  const base = redirectUriFor(req).replace("/api/admin/google/callback", "");
  const fail = (msg: string) =>
    NextResponse.redirect(`${base}/admin?google_error=${encodeURIComponent(msg)}`);

  if (!googleConfigured()) {
    return fail("Google sign-in is not configured yet — set it up in the admin dashboard.");
  }
  const cfg = readGoogleConfig();
  if (!cfg) return fail("Google sign-in is not configured yet.");

  const state = issueGoogleState();
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", cfg.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUriFor(req));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("prompt", "select_account");

  const res = NextResponse.redirect(authUrl.toString());
  res.cookies.set(GOOGLE_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600, // matches STATE_TTL_MS
    secure: proto === "https",
  });
  return res;
}

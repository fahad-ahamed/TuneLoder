import { NextRequest, NextResponse } from "next/server";
import { COOKIE_NAME, issueSession } from "@/lib/ytd/admin";
import {
  GOOGLE_STATE_COOKIE,
  googleEmailAllowed,
  readGoogleConfig,
  redirectUriFor,
  verifyGoogleState,
  verifyIdToken,
} from "@/lib/ytd/google";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET — Google OAuth callback: verify CSRF state + code-exchange + id_token
 * claims, then (email allow-listed) issue the SAME admin session the password
 * login issues and land on /admin signed in. Every failure path bounces back
 * to /admin with an honest `google_error` message.
 */
export async function GET(req: NextRequest) {
  const base = redirectUriFor(req).replace("/api/admin/google/callback", "");
  const fail = (msg: string) => {
    const res = NextResponse.redirect(`${base}/admin?google_error=${encodeURIComponent(msg)}`);
    res.cookies.set(GOOGLE_STATE_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
    return res;
  };

  const sp = req.nextUrl.searchParams;
  const oauthErr = sp.get("error");
  if (oauthErr) {
    return fail(
      oauthErr === "access_denied"
        ? "Google sign-in was cancelled on the consent screen."
        : `Google returned an error: ${oauthErr}`
    );
  }

  const code = sp.get("code") ?? "";
  const state = sp.get("state") ?? "";
  if (!code || !state) return fail("Callback arrived without a code or state.");

  // CSRF: the signed state must match the cookie set at /start, and both must
  // verify against the HMAC + TTL.
  const cookieState = req.cookies.get(GOOGLE_STATE_COOKIE)?.value ?? "";
  if (!cookieState || cookieState !== state || !verifyGoogleState(state)) {
    return fail("Session expired or state mismatch — start the sign-in again.");
  }

  const cfg = readGoogleConfig();
  if (!cfg) return fail("Google sign-in is not configured anymore.");

  // token exchange (server-to-server; the secret never touches the browser)
  let idToken = "";
  try {
    const body = new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUriFor(req),
      grant_type: "authorization_code",
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => ({}))) as {
      id_token?: string;
      error_description?: string;
      error?: string;
    };
    if (!res.ok) {
      return fail(j.error_description ?? j.error ?? `Token exchange failed (HTTP ${res.status})`);
    }
    if (!j.id_token) return fail("Google did not return an id_token.");
    idToken = j.id_token;
  } catch (e) {
    return fail(`Token exchange failed: ${(e as Error).message.slice(0, 140)}`);
  }

  // verify signature + claims BEFORE trusting anything
  let email = "";
  try {
    const claims = await verifyIdToken(idToken, cfg.clientId);
    email = String(claims.email ?? "");
  } catch (e) {
    return fail(`Sign-in rejected: ${(e as Error).message}`);
  }

  // allow-list: the feature signs in ONLY the emails the admin listed
  if (!email || !googleEmailAllowed(email)) {
    return fail(
      `The account ${email || "(unknown)"} is not on the admin allow-list. Add it in the dashboard first.`
    );
  }

  // success — same session type as the password login (full admin access)
  const { token, maxAgeSeconds } = issueSession();
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  const res = NextResponse.redirect(`${base}/admin`);
  res.cookies.set(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSeconds,
    secure: proto === "https",
  });
  res.cookies.set(GOOGLE_STATE_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
}

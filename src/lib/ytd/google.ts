/**
 * Google sign-in for the admin panel.
 *
 *  - Config (client id/secret + the allow-listed emails) lives in
 *    data/admin.json under `google`, editable from /admin → Google sign-in;
 *    .env (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_ADMIN_EMAILS)
 *    works as a read-only fallback for headless setups.
 *  - A successful Google sign-in issues the SAME admin session as the
 *    password login (see admin.ts issueSession) — one session type for the
 *    whole admin surface, so every protected route keeps working untouched.
 *  - The OAuth `state` is an HMAC-signed token bound to a HttpOnly cookie
 *    (CSRF); the returned id_token is verified against Google's public
 *    JWKS (RS256 signature, iss, aud, exp, email_verified).
 *  - The client secret is NEVER returned to the browser — the dashboard
 *    only shows a masked hint.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";

const ROOT = process.env.TL_APP_DIR || process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const ADMIN_FILE = path.join(DATA_DIR, "admin.json");
const SECRET_FILE = path.join(DATA_DIR, "admin-secret.json");

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes — one consent roundtrip
export const GOOGLE_STATE_COOKIE = "tl_gstate";

export type GoogleAuthConfig = {
  clientId: string;
  clientSecret: string;
  emails: string[];
};

/* ---------------- config store (data/admin.json) ---------------- */

type AdminStoreFile = { hash?: string; google?: GoogleAuthConfig };

function readStore(): AdminStoreFile {
  try {
    return JSON.parse(fs.readFileSync(ADMIN_FILE, "utf8")) as AdminStoreFile;
  } catch {
    return {};
  }
}

function writeStore(store: AdminStoreFile) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 0600 — this file holds the admin password hash + OAuth secret
  fs.writeFileSync(ADMIN_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
}

function cleanEmail(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

/** Parse a free-form email list ("a@b.com, c@d.com" / newline / JSON array —
 *  array items are split too, so ["a@b.com, c@d.com"] behaves like the string). */
export function parseEmailList(v: unknown): string[] {
  const parts = Array.isArray(v)
    ? v.flatMap((x) => String(x).split(/[\s,;]+/))
    : typeof v === "string"
      ? v.split(/[\s,;]+/)
      : [];
  return parts.map(cleanEmail).filter(Boolean);
}

/** Read the effective Google config: dashboard store wins over .env. */
export function readGoogleConfig(): GoogleAuthConfig | null {
  const stored = readStore().google;
  if (stored && stored.clientId && stored.clientSecret) {
    return {
      clientId: stored.clientId,
      clientSecret: stored.clientSecret,
      emails: Array.isArray(stored.emails) ? stored.emails : [],
    };
  }
  const envId = (process.env.GOOGLE_CLIENT_ID ?? "").trim();
  const envSecret = (process.env.GOOGLE_CLIENT_SECRET ?? "").trim();
  const envEmails = parseEmailList(process.env.GOOGLE_ADMIN_EMAILS ?? "");
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, emails: envEmails };
  return null;
}

export function saveGoogleConfig(cfg: GoogleAuthConfig) {
  const store = readStore();
  store.google = {
    clientId: cfg.clientId.trim(),
    clientSecret: cfg.clientSecret.trim(),
    emails: cfg.emails.map(cleanEmail).filter(Boolean),
  };
  writeStore(store);
}

export function clearGoogleConfig() {
  const store = readStore();
  if (store.google === undefined) return;
  delete store.google;
  writeStore(store);
}

/** True only when every piece is present — an allow-list of ZERO emails
 *  means nobody may sign in, so the feature stays off. */
export function googleConfigured(): boolean {
  const c = readGoogleConfig();
  return !!c && !!c.clientId && !!c.clientSecret && c.emails.length > 0;
}

export function googleEmailAllowed(email: string): boolean {
  const c = readGoogleConfig();
  if (!c || c.emails.length === 0) return false;
  return c.emails.includes(email.trim().toLowerCase());
}

/* ---------------- OAuth state (CSRF) ---------------- */

function hmacSecret(): string {
  // same secret file the password sessions use — one signing secret per install
  try {
    const j = JSON.parse(fs.readFileSync(SECRET_FILE, "utf8")) as { s?: string };
    if (j.s) return j.s;
  } catch { /* generate below */ }
  const s = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SECRET_FILE, JSON.stringify({ s }), { mode: 0o600 });
  } catch { /* read-only fs: ephemeral value for this boot */ }
  return s;
}

/** `g.<nonce>.<exp>.<sig32>` — signed and later verified with HMAC. */
export function issueGoogleState(): string {
  const exp = Date.now() + STATE_TTL_MS;
  const nonce = crypto.randomBytes(12).toString("base64url");
  const sig = crypto
    .createHmac("sha256", hmacSecret())
    .update(`gstate.${nonce}.${exp}`)
    .digest("hex")
    .slice(0, 32);
  return `g.${nonce}.${exp}.${sig}`;
}

export function verifyGoogleState(state: string | undefined | null): boolean {
  if (!state) return false;
  const m = String(state).match(/^g\.([A-Za-z0-9_-]+)\.(\d+)\.([0-9a-f]{32})$/);
  if (!m) return false;
  const [, nonce, exp, sig] = m;
  if (Number(exp) < Date.now()) return false;
  const expect = crypto
    .createHmac("sha256", hmacSecret())
    .update(`gstate.${nonce}.${exp}`)
    .digest("hex")
    .slice(0, 32);
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
  } catch {
    return false;
  }
}

/* ---------------- origin / redirect URI ---------------- */

/** Public origin of THIS request (behind the cloudflared tunnel x-forwarded-* headers win). */
export function originOf(req: Request): string {
  // optional pin: when TRUSTED_ORIGIN is set, client-influenceable forward
  // headers can never steer the OAuth redirect_uri / post-login redirect
  const trusted = String(process.env.TRUSTED_ORIGIN ?? "").trim();
  if (trusted) {
    try { return new URL(trusted).origin; } catch { /* malformed — ignore */ }
  }
  const proto = req.headers.get("x-forwarded-proto") ?? "http";
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "localhost:3000";
  return `${proto}://${host}`;
}

export function redirectUriFor(req: Request): string {
  return `${originOf(req)}/api/admin/google/callback`;
}

/* ---------------- id_token verification (JWKS, no extra deps) ---------------- */

type IdTokenClaims = {
  email?: string;
  email_verified?: boolean;
  aud?: string | string[];
  exp?: number;
  iss?: string;
  nonce?: string;
};

let jwksCache: { keys: Record<string, unknown>[]; at: number } | null = null;

async function googleJwks(): Promise<Record<string, unknown>[]> {
  if (jwksCache && Date.now() - jwksCache.at < 6 * 3600 * 1000) return jwksCache.keys;
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
  const j = (await res.json()) as { keys?: Record<string, unknown>[] };
  if (!Array.isArray(j.keys) || j.keys.length === 0) throw new Error("JWKS has no keys");
  jwksCache = { keys: j.keys, at: Date.now() };
  return j.keys;
}

/**
 * Verify a Google-issued id_token: RS256 signature against Google's JWKS,
 * then iss / aud / exp / email_verified claims. Returns the claims on
 * success; throws with an honest message otherwise.
 */
export async function verifyIdToken(idToken: string, clientId: string): Promise<IdTokenClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed id_token");
  let header: { alg?: string; kid?: string };
  let claims: IdTokenClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("Unparseable id_token");
  }
  if (header.alg !== "RS256") throw new Error(`Unexpected token algorithm ${header.alg}`);

  const keys = await googleJwks();
  const jwk = keys.find((k) => (k as { kid?: string }).kid === header.kid) ?? keys[0];
  let pub: crypto.KeyObject;
  try {
    pub = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: "jwk" });
  } catch {
    throw new Error("Could not build Google public key");
  }
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], "base64url");
  const ok = crypto.createVerify("RSA-SHA256").update(data).verify(pub, sig);
  if (!ok) throw new Error("id_token signature is invalid");

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp < now) throw new Error("id_token expired");
  const iss = claims.iss ?? "";
  if (iss !== "accounts.google.com" && iss !== "https://accounts.google.com") {
    throw new Error("id_token issuer is not Google");
  }
  const aud = Array.isArray(claims.aud) ? claims.aud[0] : claims.aud;
  if (aud !== clientId) throw new Error("id_token audience does not match this app");
  if (claims.email_verified !== true) throw new Error("Google account email is not verified");
  if (!claims.email) throw new Error("id_token carries no email");
  return claims;
}

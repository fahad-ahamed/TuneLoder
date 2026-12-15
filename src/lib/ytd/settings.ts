/**
 * Live engine settings — persisted to data/config.json, editable from the
 * admin dashboard AT ANY TIME; every engine run reads them fresh (no restart).
 *
 *  maxConcurrency    parallel yt-dlp runs (0 = auto: env or cookie-aware default)
 *  runGapMs          breathing room between engine runs (anti rate-limit pacing)
 *  autoPrefetchPlaylist  server pre-prepares playlist tracks right after analysis
 *                        so clicks land on the cache (opt-in — costs bandwidth)
 *  delivery          single-video delivery to the browser:
 *                      "blob"   — fetch + save (classic, stays on the page)
 *                      "native" — browser's own download manager UI
 *  playlistDelivery  how a PLAYLIST is delivered (Chrome's multiple-download
 *                    prompt silently drops every automatic download after the
 *                    first — measured on Chrome 158):
 *                      "zip"      — one click = one zip (default, works everywhere)
 *                      "separate" — separate MP3s with an explicit warning
 */

import fs from "fs";
import path from "path";

// TL_APP_DIR beats cwd — see providers.ts (standalone chdir + rebuild wipes)
const ROOT = process.env.TL_APP_DIR || process.cwd();
const CONFIG_FILE = path.join(ROOT, "data", "config.json");

export type AuthSettings = {
  manualCookies: boolean; // manually exported cookies.txt sets (/admin → Cookie sets)
  signIn: boolean; // direct sign-in sessions (/admin → YouTube সাইন-ইন)
};

/**
 * Branding — editable from /admin, applies to every entry point:
 *   name    project name shown on the website (header/title/footer) and in
 *           every Telegram bot message ("TuneLoad" until changed)
 *   colours custom colour grading (admin → Theme): accent pair drives buttons,
 *           chips, icons and gradients; bgDark/bgLight drive the page
 *           backgrounds. All values are #rrggbb hex, validated below — an
 *           invalid value keeps the previous one (never breaks the site).
 */
export type BrandingSettings = {
  name: string;
  acc: string;
  acc2: string;
  bgDark: string;
  bgLight: string;
};

export type EgressMode = "auto" | "warp" | "direct" | "all";

export type EngineSettings = {
  egressMode: EgressMode; // outbound path to YouTube — auto (tunnelwatch
  // manages WARP↔direct) · warp (force socks5://127.0.0.1:40000) · direct
  // (server's own IP) · all (current path + flip on first failure)
  maxConcurrency: number; // 0 = auto
  botParallel: number; // bot queue workers (1-4; default 2)
  queueCap: number; // max jobs allowed in the engine at once (running + waiting) —
  // the N+1th job gets an honest "server busy" instead of hanging forever;
  // this is the load-shedding that keeps the box alive under many users
  proxyUrl: string; // yt-dlp --proxy ("" = off) — escape hatch when YouTube flags the VPS IP
  cleanTtlMin: number; // server full-clean limit (minutes): a cache file no
  // user has downloaded within this window is swept — admin-configurable
  runGapMs: number;
  autoPrefetchPlaylist: boolean;
  delivery: "blob" | "native";
  playlistDelivery: "zip" | "separate";
  auth: AuthSettings;
  branding: BrandingSettings;
};

export const BRANDING_DEFAULTS: BrandingSettings = {
  name: "TuneLoad",
  acc: "#f43f5e",
  acc2: "#e11d48",
  bgDark: "#09090b",
  bgLight: "#fafafa",
};

const DEFAULTS: EngineSettings = {
  egressMode: "auto",
  maxConcurrency: 0,
  botParallel: 2, // hides Telegram upload time behind the next download; 1GB RAM-safe
  queueCap: 12, // refuse the 13th parallel job with "busy" — no more silent pile-ups
  proxyUrl: "",
  cleanTtlMin: 30,
  runGapMs: 250,
  autoPrefetchPlaylist: true, // server pre-prepares tracks → click lands on the cache (~1s)
  delivery: "native",
  playlistDelivery: "zip",
  auth: { manualCookies: true, signIn: true },
  branding: BRANDING_DEFAULTS,
};

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function cleanHex(v: unknown, fallback: string): string {
  const s = typeof v === "string" ? v.trim() : "";
  return HEX_RE.test(s) ? s.toLowerCase() : fallback;
}
function cleanName(v: unknown, fallback: string): string {
  const s = typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").trim() : "";
  return s ? s.slice(0, 40) : fallback;
}

function readStore(): { settings?: Partial<EngineSettings> } {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function getSettings(): EngineSettings {
  const s = readStore().settings ?? {};
  const a = (s.auth ?? {}) as Partial<AuthSettings>;
  const b = (s.branding ?? {}) as Partial<BrandingSettings>;
  return {
    egressMode: s.egressMode === "warp" || s.egressMode === "direct" || s.egressMode === "all" ? s.egressMode : "auto",
    maxConcurrency: clampInt(s.maxConcurrency, 0, 16, DEFAULTS.maxConcurrency),
    botParallel: clampInt(s.botParallel, 1, 4, DEFAULTS.botParallel),
    queueCap: clampInt(s.queueCap, 4, 100, DEFAULTS.queueCap),
    proxyUrl: typeof s.proxyUrl === "string" ? s.proxyUrl.trim().slice(0, 300) : "",
    cleanTtlMin: clampInt(s.cleanTtlMin, 1, 720, DEFAULTS.cleanTtlMin),
    runGapMs: clampInt(s.runGapMs, 0, 10_000, DEFAULTS.runGapMs),
    autoPrefetchPlaylist: s.autoPrefetchPlaylist !== false,
    delivery: s.delivery === "blob" ? "blob" : "native", // native default —
    // the browser's own download manager owns the transfer (zero JS memory,
    // native progress/resume) — same fast path the Telegram bot uses
    playlistDelivery: s.playlistDelivery === "separate" ? "separate" : "zip",
    auth: {
      manualCookies: a.manualCookies !== false,
      signIn: a.signIn !== false,
    },
    branding: {
      name: cleanName(b.name, BRANDING_DEFAULTS.name),
      acc: cleanHex(b.acc, BRANDING_DEFAULTS.acc),
      acc2: cleanHex(b.acc2, BRANDING_DEFAULTS.acc2),
      bgDark: cleanHex(b.bgDark, BRANDING_DEFAULTS.bgDark),
      bgLight: cleanHex(b.bgLight, BRANDING_DEFAULTS.bgLight),
    },
  };
}

export function saveSettings(patch: Partial<EngineSettings>): EngineSettings {
  const next = { ...getSettings(), ...patch };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const store = readStore();
  store.settings = next;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(store, null, 2), { mode: 0o600 });
  return next;
}

/** Resolve the real concurrency cap: config override > env > cookie-aware auto. */
export function effectiveMaxConcurrency(cookieAwareAuto: number): number {
  const s = getSettings();
  if (s.maxConcurrency >= 1) return Math.min(16, s.maxConcurrency);
  return Math.max(1, Math.min(16, cookieAwareAuto));
}

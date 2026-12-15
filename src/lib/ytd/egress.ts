/**
 * Egress control + live stats (admin → Network/Egress card).
 *
 * The engine's outbound path to YouTube is data/config.json → settings.proxyUrl:
 *   ""                          = the server's own IP (direct)
 *   socks5://127.0.0.1:40000    = Cloudflare WARP (tunnelwatch's preferred path)
 * tunnelwatch.py (root service) probes both and rewrites proxyUrl on the fly.
 *
 * NEW: the admin picks a MODE —
 *   auto   (default) tunnelwatch manages the path, engine follows proxyUrl
 *   warp             force WARP for every spawn (tunnelwatch's switches no-op
 *                    for the engine; the watcher also honours the lock)
 *   direct           force the server's own IP
 *   all              follow proxyUrl AND flip it on the first failure inside
 *                    the retry ladder (egress-flip starts one round earlier)
 *
 * Live stats: every engine run records which path it used and whether it
 * survived; PATH SWITCH lines from /var/log/tunnelwatch.log surface in the
 * admin card. Counters persist to data/egress-stats.json (60s cadence).
 */

import fs from "fs";
import path from "path";
import { getSettings, type EngineSettings } from "./settings";

const ROOT = process.env.TL_APP_DIR || process.cwd();
const STATS_FILE = path.join(ROOT, "data", "egress-stats.json");
const LOG_FILE = process.env.TUNNELWATCH_LOG || "/var/log/tunnelwatch.log";

export const WARP_PROXY_URL = process.env.WARP_PROXY_URL || "socks5://127.0.0.1:40000";

export type EgressMode = "auto" | "warp" | "direct" | "all";
export type EgressKind = "warp" | "direct" | "proxy";

const MODES: readonly EgressMode[] = ["auto", "warp", "direct", "all"];

export function isEgressMode(v: unknown): v is EgressMode {
  return typeof v === "string" && (MODES as readonly string[]).includes(v);
}

export function currentMode(): EgressMode {
  const m = (getSettings() as EngineSettings).egressMode;
  return isEgressMode(m) ? m : "auto";
}

/** proxy args for ONE yt-dlp spawn, honouring the admin's mode */
export function egressProxyArgs(): string[] {
  const mode = currentMode();
  if (mode === "direct") return [];
  if (mode === "warp") return ["--proxy", WARP_PROXY_URL];
  // auto / all follow config.proxyUrl (tunnelwatch-managed)
  const raw = (getSettings() as EngineSettings).proxyUrl;
  return raw ? ["--proxy", raw] : [];
}

export function classifyProxy(p: string | null | undefined): EgressKind {
  if (!p) return "direct";
  const v = String(p).trim();
  if (v === WARP_PROXY_URL) return "warp";
  return "proxy";
}

/* ---------------- stats ---------------- */

type EgressStats = {
  startedAt: number;
  runs: { warp: number; direct: number; proxy: number };
  fails: { warp: number; direct: number; proxy: number };
  flips: number;
};

function emptyStats(): EgressStats {
  return { startedAt: Date.now(), runs: { warp: 0, direct: 0, proxy: 0 }, fails: { warp: 0, direct: 0, proxy: 0 }, flips: 0 };
}

// module state lives on globalThis (survives HMR/bundle duplication)
const g = globalThis as unknown as { __tlEgressStats?: EgressStats; __tlEgressFlush?: number };

function stats(): EgressStats {
  if (!g.__tlEgressStats) {
    try {
      const j = JSON.parse(fs.readFileSync(STATS_FILE, "utf8")) as EgressStats;
      g.__tlEgressStats = j && j.runs ? j : emptyStats();
    } catch {
      g.__tlEgressStats = emptyStats();
    }
  }
  return g.__tlEgressStats;
}

function flush(): void {
  const s = stats();
  const now = Date.now();
  if (!g.__tlEgressFlush || now - g.__tlEgressFlush > 60_000) {
    g.__tlEgressFlush = now;
    try {
      fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
      fs.writeFileSync(STATS_FILE, JSON.stringify(s, null, 2));
    } catch { /* read-only fs — memory only */ }
  }
}

export function recordRun(kind: EgressKind, ok: boolean): void {
  const s = stats();
  s.runs[kind] += 1;
  if (!ok) s.fails[kind] += 1;
  flush();
}

export function recordFlip(): void {
  stats().flips += 1;
  flush();
}

export function resetStats(): void {
  g.__tlEgressStats = emptyStats();
  try { fs.writeFileSync(STATS_FILE, JSON.stringify(g.__tlEgressStats, null, 2)); } catch { /* noop */ }
}

/** recent PATH SWITCH / health lines from the tunnelwatch log (best effort) */
function readSwitches(): { at: string; line: string }[] {
  try {
    const raw = fs.readFileSync(LOG_FILE, "utf8");
    const lines = raw.split("\n").filter((l) =>
      /PATH SWITCH|WARP healthy|probe FAIL|rotation fixed|PATH LOCK|egressMode|ERROR warp-cli/.test(l)
    );
    return lines.slice(-8).map((l) => {
      const m = l.match(/^\[([^\]]+)\]\s*(.*)$/);
      return { at: m?.[1] ?? "", line: (m?.[2] ?? l).slice(0, 140) };
    }).reverse();
  } catch {
    return [];
  }
}

export function egressSnapshot(): {
  mode: EgressMode;
  path: EgressKind;
  stats: EgressStats;
  switches: { at: string; line: string }[];
} {
  const mode = currentMode();
  const path = mode === "direct" ? "direct" : mode === "warp" ? "warp" : classifyProxy((getSettings() as EngineSettings).proxyUrl);
  return { mode, path, stats: stats(), switches: readSwitches() };
}

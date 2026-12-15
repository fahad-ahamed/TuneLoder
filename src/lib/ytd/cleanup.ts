/**
 * Auto-clean: downloads never pile up on the server.
 *
 *  - served temp copies (.tmp-downloads) are deleted after a short grace so
 *    a browser retry can still hit the cache
 *  - the engine cache (data/audio) survives the admin-set clean limit
 *    (cleanTtlMin, default 30 min) — repeat downloads inside the window stay
 *    instant; after it, files are swept (the admin panel can also clean now)
 *  - a background sweeper deletes anything past its age as a safety net
 *    (covers aborted streams, TG bot crashes, orphaned temp files)
 */

import fs from "fs";
import path from "path";
import { getSettings } from "./settings";
import { activity } from "./activity";

// keep in sync with providers.ts — TL_APP_DIR beats cwd (see note there)
const PROJECT_ROOT = process.env.TL_APP_DIR || process.cwd();
const AUDIO_DIR = path.join(PROJECT_ROOT, "data", "audio");
const TMP_DIR = path.join(PROJECT_ROOT, ".tmp-downloads");
const SWEEP_INTERVAL_MS = 5 * 60_000; // every 5 min — tight 30-min adherence
const TMP_MAX_AGE_MS = 30 * 60_000; // temp copies: 30 min and gone

/** cache TTL comes from admin settings (cleanTtlMin — default 30 min): a
 *  cache file nobody downloads within that window is swept. The old
 *  AUDIO_CACHE_TTL_MIN env stays as fallback for fresh installs. */
function audioCacheTtlMs(): number {
  try {
    return Math.max(1, getSettings().cleanTtlMin) * 60_000;
  } catch {
    return Math.max(1, Number(process.env.AUDIO_CACHE_TTL_MIN) || 180) * 60_000;
  }
}

const g = globalThis as unknown as { __tuneloadSweeper?: boolean };

export function startSweeper() {
  if (g.__tuneloadSweeper) return;
  g.__tuneloadSweeper = true;
  const t = setInterval(() => sweepNow(), SWEEP_INTERVAL_MS);
  t.unref?.();
  sweepNow();
}

export function sweepNow() {
  const tmpCutoff = Date.now() - TMP_MAX_AGE_MS;
  const audioCutoff = Date.now() - audioCacheTtlMs();
  let swept = 0;
  const dirs: Array<[string, number]> = [
    [AUDIO_DIR, audioCutoff],
    [TMP_DIR, tmpCutoff],
  ];
  for (const [dir, cutoff] of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(dir, f);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) {
          // rmSync needs recursive:true for directories — without it the EISDIR
          // throw was swallowed and the bot's job-* work dirs never swept
          fs.rmSync(p, { recursive: st.isDirectory(), force: true });
          swept++;
        }
      } catch { /* noop */ }
    }
  }
  if (swept > 0) activity("clean", `auto sweep: ${swept} file(s) past the clean limit`);
}

/** manual full clean (admin panel button): wipe the engine cache + temp dir.
 *  ASYNC: the sync version rmSync'd every file on the request thread — a big
 *  cache froze the whole event loop for seconds while it walked the dir. */
export async function cleanAll(): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const dir of [AUDIO_DIR, TMP_DIR]) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of entries) {
      const p = path.join(dir, f);
      try {
        const st = fs.statSync(p);
        bytes += st.size;
        files++;
        await fs.promises.rm(p, { recursive: st.isDirectory(), force: true });
      } catch { /* noop */ }
    }
  }
  activity("clean", `manual full clean: ${files} file(s) — ${(bytes / 1048576).toFixed(1)} MB freed`);
  return { files, bytes };
}

/** schedule a single file for deletion (grace period default 60s) */
export function scheduleRemoval(file: string, delayMs = 60_000) {
  try {
    const t = setTimeout(() => {
      try { fs.rmSync(file, { force: true }); } catch { /* noop */ }
    }, delayMs);
    t.unref?.();
  } catch { /* noop */ }
}

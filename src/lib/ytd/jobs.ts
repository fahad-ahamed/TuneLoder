/**
 * Live download-job progress registry (key = `${videoId}:${bitrate}`).
 * Shared by /api/download, /api/prefetch (same deduped job), the ZIP batch
 * pipeline and the UI's /api/progress polling so the browser can show % /
 * speed / ETA while yt-dlp runs — downloads stop *feeling* slow.
 */

export type JobPhase =
  | "queued"
  | "starting"
  | "downloading"
  | "encoding"
  | "done"
  | "error"
  | "cancelled";

export type Job = {
  key: string;
  phase: JobPhase;
  pct?: number;
  size?: string;
  speed?: string;
  eta?: string;
  updatedAt: number;
  /** position in the engine queue when phase === "queued" (1-based) */
  position?: number;
  /** full response has been streamed to the client (honest "Sent ✓" in the UI) */
  delivered?: boolean;
  /** terminal failure class: video | auth | rate | network | timeout | unknown */
  kind?: string;
};

import { activity } from "./activity";

const g = globalThis as unknown as { __tlJobs?: Map<string, Job> };
const jobs: Map<string, Job> = g.__tlJobs ?? (g.__tlJobs = new Map<string, Job>());

export function jobKey(videoId: string, bitrate: number): string {
  return `${videoId}:${bitrate}`;
}

export function updateJob(key: string, patch: Partial<Omit<Job, "key" | "updatedAt">>) {
  // sweep stale rows here too — getJob() only prunes keys that get polled, so
  // failed batch jobs nobody ever polled again grew the map forever
  if (jobs.size > 400) {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, j] of jobs) if (j.updatedAt < cutoff) jobs.delete(k);
  }
  const prev = jobs.get(key);
  // live process history: phase transitions only (per-percent updates are noise)
  if (patch.phase && patch.phase !== prev?.phase) {
    activity("engine", `${key} → ${patch.phase}`);
  }
  jobs.set(key, {
    key,
    phase: prev?.phase ?? "starting",
    ...prev,
    ...patch,
    updatedAt: Date.now(),
  });
}

export function getJob(key: string): Job | null {
  const j = jobs.get(key);
  if (!j) return null;
  if (Date.now() - j.updatedAt > 10 * 60_000) {
    jobs.delete(key);
    return null;
  }
  return j;
}

/** all live jobs — the batch/ZIP pipeline reads rows for its items from here */
export function allJobs(): Job[] {
  return [...jobs.values()];
}

/** yt-dlp --newline lines: `[download]  4.2% of ~3.20MiB at 1.50MiB/s ETA 00:06` */
const DL_LINE =
  /\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*([\d.]+\s?\w+))?(?:\s+at\s+([^\s]+\/s))?(?:\s+ETA\s+(\S+))?/;

export function parseDownloadLine(line: string): {
  pct: number;
  size?: string;
  speed?: string;
  eta?: string;
} | null {
  const m = DL_LINE.exec(line);
  if (!m) return null;
  const speed = m[3] && !/unknown/i.test(m[3]) ? m[3] : undefined;
  return {
    pct: Math.min(100, parseFloat(m[1])),
    size: m[2],
    speed,
    eta: m[4],
  };
}

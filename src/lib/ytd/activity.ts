/**
 * Admin "live process history" — a small in-memory ring of recent server
 * events (engine phases, file serves, resumes, cleans, config changes).
 * globalThis keeps the buffer across dev HMR; the cap keeps it bounded.
 */

export type ActivityEvent = { t: number; kind: string; text: string };

const g = globalThis as unknown as { __tlActivity?: ActivityEvent[] };
const buf: ActivityEvent[] = g.__tlActivity ?? (g.__tlActivity = []);

export function activity(kind: string, text: string): void {
  try {
    buf.unshift({ t: Date.now(), kind, text });
    if (buf.length > 150) buf.length = 150;
  } catch { /* logging must never throw */ }
}

export function activityFeed(): ActivityEvent[] {
  try { return buf.slice(0, 120); } catch { return []; }
}

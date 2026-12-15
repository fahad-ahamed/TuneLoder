/**
 * Tiny in-memory sliding-window rate limiter — no deps, self-sweeping.
 * globalThis keeps buckets across dev HMR; the sweep keeps the map bounded
 * so attacker-rotated IPs cannot grow it forever.
 */

const g = globalThis as unknown as { __tlRate?: Map<string, number[]> };
function buckets(): Map<string, number[]> {
  return g.__tlRate ?? (g.__tlRate = new Map());
}

/** true = allowed; false = over the limit (caller answers 429) */
export function rateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const b = buckets().get(key) ?? [];
  while (b.length && now - b[0] > windowMs) b.shift();
  if (b.length >= limit) return false;
  b.push(now);
  buckets().set(key, b);
  if (buckets().size > 5000) {
    for (const [k, v] of buckets()) {
      if (!v.length || now - v[v.length - 1] > windowMs) buckets().delete(k);
    }
  }
  return true;
}

/** best-effort client IP behind the tunnel (x-forwarded-for first hop) */
export function clientIp(req: Request): string {
  const xf = req.headers.get("x-forwarded-for") ?? "";
  return xf.split(",")[0].trim() || req.headers.get("x-real-ip") || "local";
}

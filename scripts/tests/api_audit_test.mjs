#!/usr/bin/env node
/**
 * TuneLoad API audit test battery — run on the server:
 *   sudo node scripts/tests/api_audit_test.mjs [baseUrl]
 * Covers: auth gates, input validation, rate limits, admin routes (with a
 * minted session), a full single-download lifecycle, Range/206 resume proof,
 * and a small concurrency burst. Exit code 0 = every check passed.
 */
import fs from "fs";
import crypto from "crypto";
import path from "path";

const BASE = process.argv[2] || "http://127.0.0.1:3000";
const ROOT = process.env.TL_APP_DIR || "/home/ubuntu/tuneload";
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ""}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`); }
};

/* mint an admin session exactly like admin.ts does */
function adminCookie() {
  const { s } = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "admin-secret.json"), "utf8"));
  const exp = Date.now() + 3600_000;
  const sig = crypto.createHmac("sha256", s).update(`admin.${exp}`).digest("hex").slice(0, 32);
  return `tl_admin=admin.${exp}.${sig}`;
}
function internalKey() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "data", "internal-key.json"), "utf8")).key ?? "";
  } catch { return ""; }
}
const ADMIN = adminCookie();

async function req(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, opts);
  let body = null;
  try { body = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body, headers: res.headers };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`\n=== TuneLoad API battery vs ${BASE} ===\n`);

/* ---------- 1. status + proxy redaction ---------- */
{
  const r = await req("/api/status");
  ok("GET /api/status 200", r.status === 200);
  ok("public status hides proxyUrl", !r.body?.settings?.proxyUrl, `proxyUrl=${JSON.stringify(r.body?.settings?.proxyUrl)}`);
  ok("status exposes delivery + cleanTtlMin", typeof r.body?.settings?.delivery === "string" && !!r.body?.settings?.cleanTtlMin);
}

/* ---------- 2. input validation ---------- */
{
  const bad = await req("/api/download-file?v=short&b=320");
  ok("download-file rejects bad videoId (400)", bad.status === 400);
  const bad2 = await req("/api/download", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId: "../../etc/passwd", bitrate: 320 }),
  });
  ok("download rejects path-traversal videoId (400)", bad2.status === 400);
  const bad3 = await req("/api/cancel", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId: "x".repeat(300) }),
  });
  ok("cancel rejects oversized videoId (400)", bad3.status === 400);
  const bad4 = await req("/api/save-confirmed", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "no-such-key" }),
  });
  ok("save-confirmed rejects bad key (400)", bad4.status === 400);
}

/* ---------- 3. auth gates ---------- */
{
  const a = await req("/api/admin/clean", { method: "POST" });
  ok("admin/clean without session → 403", a.status === 403);
  const b = await req("/api/admin/activity");
  ok("admin/activity without session → 403", b.status === 403);
  const c = await req("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  ok("settings POST without session → 401/403", c.status === 401 || c.status === 403, `got ${c.status}`);
  const d = await req("/api/fetch-audio", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  ok("fetch-audio without internal key → 401/403", d.status === 401 || d.status === 403, `got ${d.status}`);
  const e = await req("/api/internal-config");
  ok("internal-config without key → 403", e.status === 403);
  const ik = internalKey();
  if (ik) {
    const f = await req("/api/internal-config", { headers: { "x-internal-key": ik } });
    ok("internal-config with key → 200", f.status === 200);
  }
  const g = await req("/api/settings", { headers: { cookie: ADMIN } });
  ok("settings GET with minted session → 200", g.status === 200);
  const h = await req("/api/admin/activity", { headers: { cookie: ADMIN } });
  ok("admin/activity with session → 200 + events", h.status === 200 && Array.isArray(h.body?.events));
}

/* ---------- 4. rate limits ---------- */
{
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await req("/api/admin/auth", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: `wrong-${i}` }),
    });
    if (r.status === 429) { hit429 = true; break; }
  }
  ok("admin login rate limit fires (429 within 12 tries)", hit429);
  let info429 = false;
  for (let i = 0; i < 32; i++) {
    const r = await req("/api/info", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=AAAAAAAAAAA${i % 10}` }),
    });
    if (r.status === 429) { info429 = true; break; }
  }
  ok("info rate limit fires (429 within 32 tries)", info429);
}

/* ---------- 5. full single-download lifecycle (audio 128) ---------- */
{
  const VID = process.env.TEST_VID || "hTB65yIuuE4"; // short track, fast prep
  const t0 = Date.now();
  const start = await req("/api/download", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId: VID, bitrate: 128, start: true }),
  });
  ok("download start accepted", start.status === 200 || start.status === 202, `status ${start.status}`);
  let done = false, delivered = false;
  for (let i = 0; i < 120; i++) {
    await sleep(1500);
    const p = await req(`/api/progress?key=${VID}:128`);
    if (p.body?.phase === "done") { done = true; delivered = !!p.body?.delivered; break; }
    if (p.body?.phase === "error") break;
  }
  ok("engine reaches phase=done", done, `${Math.round((Date.now() - t0) / 1000)}s`);
  const file = await fetch(`${BASE}/api/download-file?v=${VID}&b=128&stream=1&t=audit&a=test`);
  const size = Number(file.headers.get("x-media-size") ?? 0);
  ok("delivery 200 + attachment + size", file.status === 200 && size > 10000,
    `size=${size} cd=${(file.headers.get("content-disposition") ?? "").slice(0, 30)}`);
  ok("Accept-Ranges exposed", file.headers.get("accept-ranges") === "bytes");
  const buf = Buffer.from(await file.arrayBuffer());
  ok("streamed bytes match advertised size", buf.length === size, `${buf.length}/${size}`);
  const slice = await fetch(`${BASE}/api/download-file?v=${VID}&b=128&stream=1&t=audit&a=test`, {
    headers: { Range: "bytes=100-299" },
  });
  const sb = Buffer.from(await slice.arrayBuffer());
  ok("Range 206 resume slice", slice.status === 206 && sb.length === 200 && sb.equals(buf.subarray(100, 300)),
    `code ${slice.status} len ${sb.length}`);
}

/* ---------- 6. concurrency burst (3 parallel) ---------- */
{
  const vids = ["-qLQ10H9gfA", "hTB65yIuuE4", "kJQP7kiw5Fk"].slice(0, 3);
  const t0 = Date.now();
  const results = await Promise.all(vids.map(async (v, i) => {
    const br = [192, 256, 320][i];
    await req("/api/download", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId: v, bitrate: br, start: true }),
    });
    for (let k = 0; k < 120; k++) {
      await sleep(1500);
      const p = await req(`/api/progress?key=${v}:${br}`);
      if (p.body?.phase === "done") return true;
      if (p.body?.phase === "error" || p.body?.phase === "cancelled") return false;
    }
    return false;
  }));
  ok("3 parallel downloads all complete", results.every(Boolean), `${results.filter(Boolean).length}/3 in ${Math.round((Date.now() - t0) / 1000)}s`);
}

/* ---------- 7. zip pipeline guard ---------- */
{
  const mk = await req("/api/batch", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items: [{ videoId: "hTB65yIuuE4", title: "Audit track", author: "audit" }], bitrate: 128, title: "audit zip" }),
  });
  ok("batch created", mk.status === 200 && !!mk.body?.id, `count=${mk.body?.count}`);
  if (mk.body?.id) {
    const zip = await fetch(`${BASE}/api/download-zip?id=${mk.body.id}`);
    const ab = Buffer.from(await zip.arrayBuffer());
    const isZip = ab[0] === 0x50 && ab[1] === 0x4b;
    ok("zip streamed + valid PK signature", zip.status === 200 && isZip && ab.length > 5000, `${ab.length} bytes`);
  }
  const b404 = await req("/api/download-zip?id=does-not-exist");
  ok("unknown batch → 404", b404.status === 404);
}

/* ---------- 8. bot process + ytbrowse ---------- */
{
  const r = await req("/api/ytbrowse", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ feed: "trending" }),
  });
  ok("ytbrowse trending 200 + items", r.status === 200 && Array.isArray(r.body?.items) && r.body.items.length > 0, `${r.body?.items?.length ?? 0} items`);
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===\n`);
process.exit(fail ? 1 : 0);

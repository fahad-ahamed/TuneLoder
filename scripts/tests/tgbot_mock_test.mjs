#!/usr/bin/env node
/**
 * TuneLoader bot mock suite v3 — runs the REAL tgbot.mjs against mocked
 * transports. Focus of v3: the three 2026-12-07 additions —
 *   1. user registry (ensureUser → data/tgbot-users.json)
 *   2. broadcast delivery (data/broadcast.json → every known user, pacer,
 *      retry_after honoring, stale-sending recovery)
 *   3. engine-busy (503) retry patience in fetchTrack
 * Plus the classic link-parsing sanity checks.
 * Run: node scripts/tests/tgbot_mock_test.mjs
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import assert from "node:assert";

/* ---------- isolated environment (must be set BEFORE the import) ---------- */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tlbot-v3-"));
let PORT = 0;
const tgCalls = []; // {chat_id, text, at}
let four29Once = false; // first sendMessage for chat 777 answers 429, then ok

const mockTg = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let p = {};
    try { p = JSON.parse(body || "{}"); } catch { /* noop */ }
    const m = req.url.match(/\/bot[^/]+\/(\w+)/);
    const method = m?.[1] ?? "unknown";
    if (method === "sendMessage") {
      if (String(p.chat_id) === "777" && four29Once) {
        four29Once = false;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 1", parameters: { retry_after: 1 } }));
        return;
      }
      tgCalls.push({ chat_id: p.chat_id, text: p.text, at: Date.now() });
      res.end(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: {} }));
  });
});
await mockTg.listen(0);
PORT = mockTg.address().port;

process.env.TG_API_BASE = `http://127.0.0.1:${PORT}`;
process.env.TG_USERS_FILE = path.join(TMP, "users.json");
process.env.TG_BROADCAST_FILE = path.join(TMP, "broadcast.json");
process.env.TG_STATE_FILE = path.join(TMP, "state.json");
process.env.TG_BUSY_RETRY_MS = "60"; // fast tests; production default 20s

const tgbot = await import("../tgbot.mjs");

/* ---------- tiny harness ---------- */
let pass = 0;
let fail = 0;
const fails = [];
function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (e) {
    fail++;
    fails.push(`${name}: ${e.message}`);
    console.log(`  ❌ FAIL: ${name} — ${e.message}`);
  }
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2));

/* ---------------- 1. link parsing sanity ---------------- */
ok("parseYouTubeUrl extracts videoId", () => {
  const r = tgbot.parseYouTubeUrl("https://www.youtube.com/watch?v=kJQP7kiw5Fk");
  assert.equal(r.videoId, "kJQP7kiw5Fk");
});
ok("findYouTubeLink ignores non-links", () => {
  assert.equal(tgbot.findYouTubeLink("কোনো লিংক নেই এখানে"), null);
});
ok("findYouTubeLink finds youtu.be", () => {
  assert.ok(tgbot.findYouTubeLink("দেখো https://youtu.be/aqz-KE-bpKQ দারুণ"));
});

/* ---------------- 2. user registry ---------------- */
ok("ensureUser registers a new chat", () => {
  tgbot._test_ensureUser(101, { username: "fahad", first_name: "Fahad" });
  const u = readJson(process.env.TG_USERS_FILE);
  assert.equal(u["101"].u, "fahad");
  assert.equal(u["101"].f, "Fahad");
});
ok("ensureUser adds a second chat", () => {
  tgbot._test_ensureUser(777, { username: "raja" });
  const u = readJson(process.env.TG_USERS_FILE);
  assert.ok(u["777"] && Object.keys(u).length === 2, `keys=${Object.keys(u)}`);
});
ok("ensureUser throttles rewrites (<5min, unchanged)", () => {
  tgbot._test_ensureUser(101, { username: "fahad", first_name: "Fahad" });
  const before = readJson(process.env.TG_USERS_FILE)["101"].ls;
  tgbot._test_ensureUser(101, { username: "fahad", first_name: "Fahad" });
  const after = readJson(process.env.TG_USERS_FILE)["101"].ls;
  assert.equal(before, after, "file was rewritten when it should be throttled");
});
ok("ensureUser picks up username changes immediately", () => {
  tgbot._test_ensureUser(101, { username: "fahad-ahamed" });
  assert.equal(readJson(process.env.TG_USERS_FILE)["101"].u, "fahad-ahamed");
});

/* ---------------- 3. broadcast delivery ---------------- */
ok("broadcast delivers to every known user", async () => {
  four29Once = false;
  tgCalls.length = 0;
  writeJson(process.env.TG_BROADCAST_FILE, {
    id: "b1",
    kind: "manual",
    text: "🔔 নতুন ফিচার এসেছে!",
    createdAt: Date.now(),
    status: "pending",
  });
  await tgbot._test_broadcastTick("TESTTOKEN");
  const bc = readJson(process.env.TG_BROADCAST_FILE);
  assert.equal(bc.status, "done", `status=${bc.status}`);
  assert.equal(bc.sent, 2, `sent=${bc.sent}`);
  assert.equal(bc.failed, 0, `failed=${bc.failed}`);
  assert.equal(tgCalls.length, 2, `calls=${tgCalls.length}`);
  assert.ok(bc.finishedAt > 0);
});
ok("broadcast honors retry_after (429 once → retry → ok)", async () => {
  four29Once = true; // first attempt for chat 777 will 429
  tgCalls.length = 0;
  writeJson(process.env.TG_BROADCAST_FILE, {
    id: "b2",
    kind: "manual",
    text: "retry test",
    createdAt: Date.now(),
    status: "pending",
  });
  await tgbot._test_broadcastTick("TESTTOKEN");
  const bc = readJson(process.env.TG_BROADCAST_FILE);
  assert.equal(bc.status, "done");
  assert.equal(bc.sent, 2, `sent=${bc.sent}`);
  assert.equal(bc.failed, 0, `failed=${bc.failed}`);
  assert.equal(tgCalls.length, 3, `calls=${tgCalls.length} (2 sends + 1 after-429 retry)`);
});
ok("stale 'sending' broadcast is closed, never re-sent", async () => {
  tgCalls.length = 0;
  writeJson(process.env.TG_BROADCAST_FILE, {
    id: "b3",
    kind: "manual",
    text: "old run",
    createdAt: Date.now() - 20 * 60_000, // > 15min → stale
    status: "sending",
  });
  await tgbot._test_broadcastTick("TESTTOKEN");
  const bc = readJson(process.env.TG_BROADCAST_FILE);
  assert.equal(bc.status, "done");
  assert.match(String(bc.note), /stale/);
  assert.equal(tgCalls.length, 0, "must NOT re-send the old broadcast");
});
ok("no pending broadcast → no sends", async () => {
  tgCalls.length = 0;
  writeJson(process.env.TG_BROADCAST_FILE, { id: "b4", text: "x", status: "done", finishedAt: 1 });
  await tgbot._test_broadcastTick("TESTTOKEN");
  assert.equal(tgCalls.length, 0);
});

/* ---------------- 4. engine-busy retry in fetchTrack ---------------- */
ok("fetchTrack retries on 503 busy and delivers once the queue drains", async () => {
  // real tiny "mp3" on disk — the bot temp-copies it like a real engine result
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlengine-"));
  const mp3 = path.join(engineDir, "kJQP7kiw5Fk-320.mp3");
  fs.writeFileSync(mp3, Buffer.alloc(2048, 7));

  let fetchCalls = 0;
  let audioSends = 0;
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route) => {
      if (route === "/api/internal-config") {
        return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      }
      if (route === "/api/info") {
        return { ok: true, data: { track: { videoId: "kJQP7kiw5Fk", title: "Busy Retry Song", author: "Tester" } } };
      }
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/fetch-audio") {
        fetchCalls++;
        if (fetchCalls <= 2) return { ok: false, status: 503, data: { busy: true, error: "Server busy" } };
        return { ok: true, data: { path: mp3, filename: "Busy Retry Song [320kbps].mp3", size: 2048, bitrate: 320, cached: false } };
      }
      return { ok: false };
    },
    tgCall: async (method) => {
      if (method === "sendMessage") return { ok: true, result: { message_id: 500 } };
      if (method === "sendAudio") {
        audioSends++;
        return { ok: true, result: { message_id: 501 } };
      }
      return { ok: true, result: { message_id: 502 } };
    },
  };
  const bot = tgbot.createBot(deps);
  await bot.handleText(4242, "https://www.youtube.com/watch?v=kJQP7kiw5Fk");

  // wait for the queue to drain (≤10s; retries sleep 60ms each)
  const t0 = Date.now();
  while (audioSends === 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  assert.equal(fetchCalls, 3, `fetchCalls=${fetchCalls} (2 busy + 1 success)`);
  assert.equal(audioSends, 1, `audioSends=${audioSends}`);
});

ok("fetchTrack gives up honestly after 4 busy refusals", async () => {
  let fetchCalls = 0;
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route) => {
      if (route === "/api/internal-config") return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      if (route === "/api/info") return { ok: true, data: { track: { videoId: "aqz-KE-bpKQ", title: "Dead Queue Song", author: "Tester" } } };
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/fetch-audio") {
        fetchCalls++;
        return { ok: false, status: 503, data: { busy: true } };
      }
      return { ok: false };
    },
    tgCall: async () => ({ ok: true, result: { message_id: 600 } }),
  };
  const bot = tgbot.createBot(deps);
  await bot.handleText(4243, "https://youtu.be/aqz-KE-bpKQ");
  const t0 = Date.now();
  while (fetchCalls < 4 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  await new Promise((r) => setTimeout(r, 300)); // let the worker log the failure
  assert.equal(fetchCalls, 4, `fetchCalls=${fetchCalls} (gave up after the 4th)`);
});

/* ---------------- wrap up ---------------- */
mockTg.close();
console.log(`\n=== BOT MOCK RESULT v3: ${pass} passed, ${fail} failed ===`);
if (fails.length) console.log(fails.map((f) => `  - ${f}`).join("\n"));
process.exit(fail ? 1 : 0);

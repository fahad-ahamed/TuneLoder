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
// async tests were fire-and-forget — process.exit killed them before any
// assertion ran, so the suite always "passed". Serialize async tests (they
// share the _test_* re-pointed files) and await the chain before wrap-up.
let chain = Promise.resolve();
function ok(name, fn) {
  // async bodies are detected WITHOUT calling them (constructor.name), so
  // nothing runs at registration time — async tests execute strictly in
  // declaration order on the chain (they share _test_* re-pointed files)
  const isAsync = fn.constructor?.name === "AsyncFunction";
  if (!isAsync) {
    try {
      fn();
      pass++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (e) {
      fail++;
      fails.push(`${name}: ${e.message}`);
      console.log(`  ❌ FAIL: ${name} — ${e.message}`);
    }
    return;
  }
  chain = chain
    .then(() => fn())
    .then(
      () => { pass++; console.log(`  ✅ PASS: ${name}`); },
      (e) => {
        fail++;
        fails.push(`${name}: ${e.message}`);
        console.log(`  ❌ FAIL: ${name} — ${e.message}`);
      }
    );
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
  // the mock does NOT record the 429'd attempt (only successful sends are
  // pushed to tgCalls) → 2 recorded sends: the 777 retry after 429 + 101
  assert.equal(tgCalls.length, 2, `calls=${tgCalls.length} (recorded sends)`);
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
        return { ok: true, data: { type: "video", track: { videoId: "kJQP7kiw5Fk", title: "Busy Retry Song", author: "Tester" } } };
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
  // default mode is AUTO (link → quality keyboard) — these tests exercise the
  // queue runner, so switch to manual first (the "mode" callback toggles)
  await bot.handleCallback(4242, "mode", 500, "cbm");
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
      if (route === "/api/info") return { ok: true, data: { type: "video", track: { videoId: "aqz-KE-bpKQ", title: "Dead Queue Song", author: "Tester" } } };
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
  await bot.handleCallback(4243, "mode", 600, "cbm"); // auto → manual
  await bot.handleText(4243, "https://youtu.be/aqz-KE-bpKQ");
  const t0 = Date.now();
  while (fetchCalls < 4 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  await new Promise((r) => setTimeout(r, 300)); // let the worker log the failure
  assert.equal(fetchCalls, 4, `fetchCalls=${fetchCalls} (gave up after the 4th)`);
});


ok("video flow: 🎬 tap → real resolutions → vh tap → sendDocument file (≤45MB)", async () => {
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlvid-"));
  const mp4 = path.join(engineDir, "aJOTLh0FxfE-v360.mp4");
  fs.writeFileSync(mp4, Buffer.alloc(4096, 9));

  let fetchBody = null;
  let videoSends = 0;
  let audioSends = 0;
  let formatsCalls = 0;
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route, body) => {
      if (route === "/api/internal-config") return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      if (route === "/api/info") {
        return { ok: true, data: { type: "video", track: { videoId: "aJOTLh0FxfE", title: "Video Test Clip", author: "Tester" } } };
      }
      if (route === "/api/formats") {
        formatsCalls++;
        return {
          ok: true,
          data: {
            ok: true,
            videoId: "aJOTLh0FxfE",
            audioKbps: [128],
            video: [{ height: 720, exts: ["mp4", "webm"] }, { height: 360, exts: ["mp4"] }],
            containers: ["mp4", "webm"],
          },
        };
      }
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/fetch-audio") {
        fetchBody = body;
        return { ok: true, data: { path: mp4, filename: "Video Test Clip [360p].mp4", size: 4096, mode: "video", height: 360, container: "mp4", cached: false } };
      }
      return { ok: false };
    },
    tgCall: async (method) => {
      if (method === "sendMessage") return { ok: true, result: { message_id: 700 } };
      if (method === "sendDocument") { videoSends++; return { ok: true, result: { message_id: 701 } }; }
      if (method === "sendAudio") { audioSends++; return { ok: true, result: { message_id: 702 } }; }
      return { ok: true, result: { message_id: 703 } };
    },
  };
  const bot = tgbot.createBot(deps);
  const chat = 4244;
  await bot.handleText(chat, "https://youtu.be/aJOTLh0FxfE"); // → audio keyboard + bg probe
  await bot.handleCallback(chat, "media:video", 700, "cb1");  // → video keyboard (fetches formats)
  await bot.handleCallback(chat, "vh:360", 700, "cb2");       // → enqueue video job 360p

  const t0 = Date.now();
  while (videoSends === 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(formatsCalls >= 1, true, "format probe was called");
  assert.equal(fetchBody?.mode, "video", `fetch-audio body mode=${fetchBody?.mode}`);
  assert.equal(fetchBody?.height, 360, `fetch-audio height=${fetchBody?.height}`);
  assert.equal(fetchBody?.container, "mp4", `fetch-audio container=${fetchBody?.container}`);
  assert.equal(videoSends, 1, `videoSends=${videoSends}`);
  assert.equal(audioSends, 0, "a video job must NOT go out as audio");
});

ok("manual video mode: link downloads instantly at the saved height", async () => {
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlvid2-"));
  const mp4 = path.join(engineDir, "dQw4w9WgXcQ-v720w.webm");
  fs.writeFileSync(mp4, Buffer.alloc(2048, 5));

  let fetchBody = null;
  let videoSends = 0;
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route, body) => {
      if (route === "/api/internal-config") return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      if (route === "/api/info") return { ok: true, data: { type: "video", track: { videoId: "dQw4w9WgXcQ", title: "Manual Video Song", author: "Tester" } } };
      if (route === "/api/formats") return { ok: true, data: { ok: true, videoId: "dQw4w9WgXcQ", video: [{ height: 1080, exts: ["webm"] }, { height: 720, exts: ["webm"] }], containers: ["webm"] } };
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/fetch-audio") {
        fetchBody = body;
        return { ok: true, data: { path: mp4, filename: "Manual Video Song [720p].webm", size: 2048, mode: "video", height: 720, container: "webm", cached: false } };
      }
      return { ok: false };
    },
    tgCall: async (method) => {
      if (method === "sendMessage") return { ok: true, result: { message_id: 800 } };
      if (method === "sendDocument") { videoSends++; return { ok: true, result: { message_id: 801 } }; }
      return { ok: true, result: { message_id: 802 } };
    },
  };
  const bot = tgbot.createBot(deps);
  const chat = 4245;
  await bot.handleCallback(chat, "mode", 800, "cbm");    // auto → manual
  await bot.handleCallback(chat, "media:video", 800, "cbv"); // audio → video (720p default)
  await bot.handleCallback(chat, "vc:webm", 800, "cbc"); // webm container
  await bot.handleText(chat, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

  const t0 = Date.now();
  while (videoSends === 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fetchBody?.mode, "video", `mode=${fetchBody?.mode}`);
  assert.equal(fetchBody?.height, 720, `height=${fetchBody?.height}`);
  assert.equal(fetchBody?.container, "webm", `container=${fetchBody?.container}`);
  assert.equal(videoSends, 1, `videoSends=${videoSends}`);
});

ok("video queue rows survive restart (persist + revive keep h/c)", async () => {
  // a video job left IN FLIGHT (fetch never answers) must persist as a
  // video-shaped row (h + c) — on the next boot reviveQueue rebuilds it
  const mp4 = path.join(os.tmpdir(), "tlpersist-720p.mp4");
  fs.writeFileSync(mp4, Buffer.alloc(1024, 5));
  let releaseFetch;
  const gate = new Promise((res) => { releaseFetch = res; });
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route, body) => {
      if (route === "/api/internal-config") return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      if (route === "/api/info") return { ok: true, data: { type: "video", track: { videoId: "9bZkp7q19f0", title: "Persist Song", author: "Tester" } } };
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/fetch-audio") { await gate; return { ok: true, data: { path: mp4, filename: "Persist Song [720p].mp4", size: 1024, mode: "video", height: 720, container: "mp4", cached: false } }; }
      return { ok: false };
    },
    tgCall: async () => ({ ok: true, result: { message_id: 950 } }),
  };
  const bot = tgbot.createBot(deps);
  const chat = 4299;
  await bot.handleCallback(chat, "mode", 900, "cbm");        // auto → manual
  await bot.handleCallback(chat, "media:video", 900, "cbv"); // audio → video
  await bot.handleText(chat, "https://youtu.be/9bZkp7q19f0"); // in-flight video job
  const t0 = Date.now();
  let st = {};
  while (Date.now() - t0 < 8000) {
    st = JSON.parse(fs.readFileSync(process.env.TG_STATE_FILE, "utf8"));
    const rows2 = [...(st[String(chat)]?.queue ?? []), ...(st[String(chat)]?.active ?? [])];
    if (rows2.some((r) => r?.h === 720 && r?.c === "mp4")) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const rows = [...(st[String(chat)]?.queue ?? []), ...(st[String(chat)]?.active ?? [])];
  releaseFetch();
  assert.equal(rows.some((r) => r?.h === 720 && r?.c === "mp4"), true, `video row for 720p persisted: ${JSON.stringify(rows)}`);
});


ok("/mode panel: 🎵 Audio / 🎬 Video selection persists and drives downloads", async () => {
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), "tlmode-"));
  const mp4 = path.join(engineDir, "kJQP7kiw5Fk-v720.mp4");
  fs.writeFileSync(mp4, Buffer.alloc(1024, 3));

  let fetchBody = null;
  let videoSends = 0;
  let edits = [];
  const deps = {
    log: () => {},
    removeFile: () => {},
    api: async (route, body) => {
      if (route === "/api/internal-config") return { ok: true, data: { botParallel: 2, branding: { name: "TestBrand" } } };
      if (route === "/api/info") return { ok: true, data: { type: "video", track: { videoId: "kJQP7kiw5Fk", title: "Mode Panel Song", author: "Tester" } } };
      if (route === "/api/formats") return { ok: true, data: { ok: true, videoId: "kJQP7kiw5Fk", video: [{ height: 720, exts: ["mp4"] }], containers: ["mp4"] } };
      if (route.startsWith("/api/progress")) return { ok: false };
      if (route === "/api/prefetch") return { ok: true, data: { status: "started" } };
      if (route === "/api/fetch-audio") {
        fetchBody = body;
        return { ok: true, data: { path: mp4, filename: "Mode Panel Song [720p].mp4", size: 1024, mode: "video", height: 720, container: "mp4", cached: false } };
      }
      return { ok: false };
    },
    tgCall: async (method, params) => {
      if (method === "sendMessage") return { ok: true, result: { message_id: 900 } };
      if (method === "editMessageText") { edits.push(String(params?.text ?? "")); return { ok: true, result: { message_id: 901 } }; }
      if (method === "sendDocument") { videoSends++; return { ok: true, result: { message_id: 902 } }; }
      return { ok: true, result: { message_id: 903 } };
    },
  };
  const bot = tgbot.createBot(deps);
  const chat = 4246;
  await bot.handleCallback(chat, "mode", 900, "cb1");     // auto → manual, panel redraws
  await bot.handleCallback(chat, "mm:video", 900, "cb2"); // media: audio → video in the panel
  const st = JSON.parse(fs.readFileSync(process.env.TG_STATE_FILE, "utf8"));
  assert.equal(st[String(chat)]?.media, "video", `persisted media=${st[String(chat)]?.media}`);
  // modeText shows the current media kind via mediaLabel ("🎬 720p mp4")
  assert.equal(edits.some((t) => t.includes("🎬") && t.includes("720p")), true, "mode panel mentions the video choice");
  await bot.handleText(chat, "https://www.youtube.com/watch?v=kJQP7kiw5Fk");
  const t0 = Date.now();
  while (videoSends === 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 150));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fetchBody?.mode, "video", `fetch mode=${fetchBody?.mode}`);
  assert.equal(fetchBody?.height, 720, `fetch height=${fetchBody?.height}`);
  assert.equal(videoSends, 1, `videoSends=${videoSends}`);
})

/* ---------------- wrap up ---------------- */
await chain; // let every async test actually finish before judging results
mockTg.close();
console.log(`\n=== BOT MOCK RESULT v3: ${pass} passed, ${fail} failed ===`);
if (fails.length) console.log(fails.map((f) => `  - ${f}`).join("\n"));
process.exit(fail ? 1 : 0);

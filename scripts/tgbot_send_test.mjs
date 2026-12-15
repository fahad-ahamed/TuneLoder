// tgbot single-file delivery tests — run: node scripts/tgbot_send_test.mjs
// (tgbot.mjs only boots the bot when executed directly; importing is safe)
import { buildDirectTransfer, UPLOAD_LIMIT } from "./tgbot.mjs";
import assert from "node:assert";

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`✓ ${name}`); }
  catch (e) { fail++; console.log(`✗ ${name}: ${e.message}`); }
};

t("UPLOAD_LIMIT is 49MB (under Telegram's real 50MB cap)", () => {
  assert.strictEqual(UPLOAD_LIMIT, 49 * 1024 * 1024);
});

t("big VIDEO → one direct link with mode/h/c/t/a, no parts", () => {
  const r = buildDirectTransfer("https://x-y-z.trycloudflare.com",
    { filename: "My Video [720p].mp4", title: "My Video", author: "Chan", videoId: "0ARGFgT0l6c", quality: "720p mp4" },
    129074868, "video");
  const btn = r.keyboard.inline_keyboard[0][0];
  assert.ok(btn.url.includes("/api/download-file?v=0ARGFgT0l6c"), "videoId param");
  assert.ok(btn.url.includes("mode=video"), "mode=video");
  assert.ok(btn.url.includes("h=720"), "h=720");
  assert.ok(btn.url.includes("c=mp4"), "c=mp4");
  assert.ok(btn.url.includes("t=My+Video"), "title param");
  assert.ok(btn.url.includes("a=Chan"), "author param");
  assert.ok(btn.text.includes("123MB"), "size in button");
  assert.ok(!r.text.includes("part"), "never mentions parts");
  assert.ok(r.text.includes("123MB"), "size in text");
});

t("big AUDIO → direct link with b=bitrate", () => {
  const r = buildDirectTransfer("https://x.trycloudflare.com",
    { filename: "Song [320kbps].mp3", title: "Song", author: "A", videoId: "CNkmxWhrzm0", quality: "320kbps" },
    80 * 1024 * 1024, "audio");
  const btn = r.keyboard.inline_keyboard[0][0];
  assert.ok(btn.url.includes("b=320"), "bitrate param");
  assert.ok(!btn.url.includes("mode=video"), "no video mode");
  assert.ok(btn.text.includes("80MB"), "size in button");
});

t("webm video keeps its container", () => {
  const r = buildDirectTransfer("https://x.trycloudflare.com",
    { filename: "V [720p].webm", title: "V", author: "A", videoId: "0ARGFgT0l6c" }, 90 << 20, "video");
  assert.ok(r.keyboard.inline_keyboard[0][0].url.includes("c=webm"));
});

t("tunnel down → honest fallback, NO parts, no broken link", () => {
  const r = buildDirectTransfer("", { filename: "F [720p].mp4", title: "T", author: "A", videoId: "v" }, 99 << 20, "video");
  assert.strictEqual(r.keyboard, null);
  assert.ok(!/part/i.test(r.text), "no parts promise");
  assert.ok(r.text.includes("50MB"), "explains the Telegram cap");
});

t("unaddressable spec ([source] m4a) → website one-tap fallback", () => {
  const r = buildDirectTransfer("https://x.trycloudflare.com",
    { filename: "Long [source].m4a", title: "Long", author: "A", videoId: "CNkmxWhrzm0" }, 120 << 20, "audio");
  const btn = r.keyboard.inline_keyboard[0][0];
  assert.ok(btn.url.startsWith("https://x.trycloudflare.com/?url="), "site ?url= flow");
  assert.ok(!btn.url.includes("/api/download-file"), "no invalid direct link");
});

console.log(`\n${pass} passed, ${fail} failed — single-file delivery planner`);
process.exit(fail ? 1 : 0);

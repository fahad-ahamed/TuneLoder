import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { isAdminRequest } from "@/lib/ytd/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// TL_APP_DIR beats cwd — the standalone server chdir()s into .next/standalone,
// so a cwd-based ROOT here spawned the bot with a split-brain data dir
const ROOT = process.env.TL_APP_DIR || process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const CFG_FILE = path.join(DATA_DIR, "tgbot.json");
const PID_FILE = path.join(DATA_DIR, "tgbot.pid");
const LOG_FILE = path.join(DATA_DIR, "tgbot.log");
const BOT_SCRIPT = path.join(ROOT, "scripts", "tgbot.mjs");

function readConfig(): { token?: string; username?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* migration — when the bot token changes, the OLD bot (the one users   */
/* actually have a chat with) announces the new bot to every known user */
/* ------------------------------------------------------------------ */

const USERS_FILE = path.join(DATA_DIR, "tgbot-users.json");
const BROADCAST_FILE = path.join(DATA_DIR, "broadcast.json");
const MIGRATION_GAP_MS = 350;
const MIGRATION_DEADLINE_MS = 90_000;

function knownUsers(): Record<string, { u?: string | null; f?: string | null; ls?: number }> {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); } catch { return {}; }
}

function brandName(): string {
  try {
    // avoid a settings.ts import cycle risk — read data/config.json directly
    const store = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "config.json"), "utf8"));
    const n = String(store?.settings?.branding?.name ?? "").trim();
    return n ? n.slice(0, 40) : "TuneLoad";
  } catch {
    return "TuneLoad";
  }
}

async function tgSend(token: string, body: Record<string, unknown>): Promise<{ ok: boolean; description?: string; retryAfter?: number }> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).then((x) => x.json());
    const ra = Number(r?.parameters?.retry_after) || 0;
    return { ok: !!r?.ok, description: r?.description, retryAfter: ra };
  } catch (e) {
    return { ok: false, description: (e as Error).message };
  }
}

/** Tell every known user (from the OLD token, which they all have a chat
 *  with) that a new bot is live. Telegram forbids a brand-new bot from
 *  messaging people who never opened a chat with it — so the announcement
 *  MUST go out before the old token is retired. Returns {sent, failed}. */
async function sendMigrationAnnouncement(oldToken: string, newUsername: string | null): Promise<{ sent: number; failed: number }> {
  const users = knownUsers();
  const ids = Object.keys(users);
  if (!ids.length || !newUsername) return { sent: 0, failed: 0 };
  const text =
    `🔔 ${brandName()} — নতুন বট চালু হয়েছে!\n\n` +
    `বট বদলে গেছে, তাই একবার নতুন বট থেকে /start দিতে হবে:\n` +
    `👉 https://t.me/${newUsername}\n\n` +
    `এই পুরনো বট খুব শীঘ্রই বন্ধ হয়ে যাবে। নতুন বটে সব আগের মতোই কাজ করবে — লিংক পাঠাও, বাকিটা বাটনে।`;
  const deadline = Date.now() + MIGRATION_DEADLINE_MS;
  let sent = 0;
  let failed = 0;
  for (const id of ids) {
    if (Date.now() > deadline) break;
    let r = await tgSend(oldToken, { chat_id: id, text });
    if (!r.ok && r.retryAfter && r.retryAfter <= 30) {
      await new Promise((res) => setTimeout(res, (r.retryAfter! + 1) * 1000));
      r = await tgSend(oldToken, { chat_id: id, text });
    }
    if (r.ok) sent++; else failed++;
    await new Promise((res) => setTimeout(res, MIGRATION_GAP_MS));
  }
  // record the result so /admin → Broadcast shows it (written as "done" —
  // the bot's poller only picks up "pending" files, so no double-send)
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      BROADCAST_FILE,
      JSON.stringify(
        { id: `m${Date.now().toString(36)}`, kind: "migration", text, createdAt: Date.now(), status: "done", sent, failed, finishedAt: Date.now() },
        null,
        2
      ),
      { mode: 0o600 }
    );
  } catch { /* best-effort */ }
  return { sent, failed };
}

/** true only when the process is ALIVE — kill(pid,0) lies for zombie children
    (the detached bot becomes an unreaped zombie when it dies, and signal-0
    succeeds against a zombie), so read /proc/<pid>/stat state instead */
function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const m = st.match(/\)\s+(\S)\s/); // state char sits after "…) comm"
    return !(m && m[1] === "Z");
  } catch {
    return false; // no /proc entry → gone
  }
}

function botRunning(): boolean {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8"));
    if (isAlive(pid)) return true;
  } catch { /* no pidfile */ }
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* noop */ }
  return false;
}

/** EVERY live tgbot.mjs process on this machine — orphans happen whenever the
    pidfile went missing/stale, and a single orphan holding the lock makes every
    future connect fail with "another instance is already running". */
function findBotPids(): number[] {
  const pids: number[] = [];
  try {
    for (const ent of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      if (pid === process.pid) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${ent}/cmdline`, "utf8");
        if (cmd.includes("tgbot.mjs")) pids.push(pid);
      } catch { /* process vanished */ }
    }
  } catch { /* no /proc (shouldn't happen on linux) */ }
  return pids;
}

/** async sleep — the old Atomics.wait BLOCKED the whole Node event loop, so
 *  one bot connect/disconnect froze every other request for up to ~9s */
const nap = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function stopBot(): Promise<void> {
  // pidfile first (fast path), then every tgbot.mjs process — disconnect must
  // actually kill ALL of them, not just whatever the pidfile happens to name
  const targets = new Set<number>(findBotPids());
  try {
    const pid = Number(fs.readFileSync(PID_FILE, "utf8"));
    if (Number.isFinite(pid) && pid > 0) targets.add(pid);
  } catch { /* no pidfile */ }
  targets.delete(process.pid);
  for (const pid of targets) {
    try { process.kill(pid, "SIGTERM"); } catch { /* already dead */ }
  }
  // wait for real exit (lock release + getUpdates stop) — max 4s, then SIGKILL.
  // WITHOUT this wait the next connect spawns a bot that hits the dying
  // instance's lock and exits instantly — the "disconnect → connect fails" bug.
  const t0 = Date.now();
  for (;;) {
    if (![...targets].some(isAlive) || Date.now() - t0 > 4000) break;
    await nap(150);
  }
  for (const pid of targets) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
  }
  await nap(300); // let even a SIGKILLed process be reaped before a respawn
  try { fs.rmSync(PID_FILE, { force: true }); } catch { /* noop */ }
  try { fs.rmSync(path.join(DATA_DIR, "tgbot.lock"), { force: true }); } catch { /* noop */ }
}

async function startBot(): Promise<number | null> {
  if (!fs.existsSync(BOT_SCRIPT)) return null;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  await stopBot(); // sweeps orphans too — a clean slate before every spawn
  const log = fs.openSync(LOG_FILE, "a");
  const logStart = (() => {
    try { return fs.statSync(LOG_FILE).size; } catch { return 0; }
  })();
  const child = spawn(process.execPath, ["scripts/tgbot.mjs"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env },
  });
  child.unref();
  child.on("exit", () => {}); // reap promptly — an unreaped zombie fakes "alive"
  const childPid = typeof child.pid === "number" ? child.pid : -1;
  // verdict-based verify — the bot either logs "connected as @…" (real token,
  // Telegram answered) or dies (lock held / token rejected). A fixed short nap
  // lied once: the getMe round-trip outlived the check → stale pid.
  const t0 = Date.now();
  let verdict: "alive" | "dead" | null = null;
  // the bot's getMe is capped at 8s (tgbot.mjs), so 9s here always yields a verdict
  while (Date.now() - t0 < 9000 && !verdict) {
    await nap(250);
    if (!isAlive(childPid)) { verdict = "dead"; break; }
    try {
      const fresh = fs.readFileSync(LOG_FILE, "utf8").slice(logStart);
      if (fresh.includes("connected as @")) verdict = "alive";
    } catch { /* log not flushed yet */ }
  }
  if (!verdict) verdict = "alive"; // belt & braces — should not happen anymore
  if (verdict === "dead") {
    try { fs.rmSync(PID_FILE, { force: true }); } catch { /* noop */ }
    return null;
  }
  fs.writeFileSync(PID_FILE, String(childPid));
  return childPid;
}

/* ------------------------------------------------------------------ */

function unauthorized() {
  return NextResponse.json({ error: "Admin login required" }, { status: 401 });
}

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  const cfg = readConfig();
  let running = botRunning();
  // auto-heal: token saved but bot died (dev restart, crash) → start it again
  if (cfg?.token && !running) {
    void startBot();
    running = botRunning();
  }
  let logTail = "";
  try {
    logTail = fs.readFileSync(LOG_FILE, "utf8").slice(-1200);
  } catch { /* noop */ }
  return NextResponse.json({
    connected: !!cfg?.token,
    username: cfg?.username ?? null,
    running,
    scriptPresent: fs.existsSync(BOT_SCRIPT),
    log: logTail,
  });
}

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  let body: { token?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const token = String(body.token ?? "").trim();
  if (!/^\d{5,12}:[A-Za-z0-9_-]{30,60}$/.test(token)) {
    return NextResponse.json(
      { error: "That doesn't look like a bot token. BotFather gives you something like 123456789:AAH… — copy the whole thing." },
      { status: 400 }
    );
  }

  // validate against Telegram before saving
  let me: { ok?: boolean; result?: { username?: string }; description?: string } | null = null;
  try {
    me = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: AbortSignal.timeout(10_000),
    }).then((r) => r.json());
  } catch {
    me = null;
  }
  if (!me?.ok) {
    // help the admin diagnose WHY: structurally-valid-but-unknown tokens are
    // almost always a partial copy (notification previews truncate) or a
    // revoked/deleted bot — show the token's shape so they can compare
    const colon = token.indexOf(":");
    const shape = colon > 0 ? `${token.slice(0, colon)}:… · ${token.length} chars` : `${token.length} chars`;
    const throttled = /too many requests/i.test(String(me?.description ?? ""));
    if (throttled) {
      return NextResponse.json(
        {
          error: `Telegram is flood-limiting this token (${shape}, ${me?.description}). That almost never happens to a fresh bot unless the token is ALSO being used somewhere else right now — a bot platform (basicdeploy etc.) or another app where it was added. Remove the bot there (or /revoke it in @BotFather and use the fresh token), wait a minute, then connect again. Your currently connected bot is untouched.`,
        },
        { status: 422 }
      );
    }
    return NextResponse.json(
      {
        error:
          token.length < 42
            ? `Telegram rejected this token — ${shape}. Real tokens are ~45 characters, this one is shorter: you almost certainly copied only part of it (notification previews truncate). In @BotFather open the full message, or /mybots → your bot → API Token, and copy the whole token with the copy button — don't retype it.`
            : `Telegram rejected this token — ${shape}${me?.description ? ` (${me.description})` : ""}. The format looks right but Telegram doesn't recognize it. Usual causes: a partial copy, the bot was deleted (/deletebot), or the token was revoked (/revoke). @BotFather → /mybots → this bot → API Token always gives the current valid one. Then tap the eye icon in the form and compare with what you pasted.`,
      },
      { status: 422 }
    );
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });

  // MIGRATION: the old token must announce the new bot BEFORE it's retired
  // (a fresh bot cannot message users who never started a chat with it).
  // Only on a genuine token CHANGE — reconnecting the same bot skips this.
  const oldCfg = readConfig();
  let migration: { sent: number; failed: number; skipped?: boolean } | null = null;
  if (oldCfg?.token && oldCfg.token !== token && me.result?.username) {
    try {
      migration = await sendMigrationAnnouncement(oldCfg.token, me.result.username);
    } catch {
      migration = { sent: 0, failed: 0, skipped: true };
    }
  }

  fs.writeFileSync(CFG_FILE, JSON.stringify({ token, username: me.result?.username ?? null }, null, 2), {
    mode: 0o600,
  });
  const pid = await startBot();

  return NextResponse.json({
    ok: true,
    username: me.result?.username ?? null,
    pid: pid ?? null,
    migration,
    note: pid
      ? "Bot is live. Open Telegram, send your bot any YouTube link and it will reply with the MP3."
      : "Token saved, but the bot process exited immediately — check the log under the form (it states why: usually a token that Telegram rejects or a leftover instance, which this deploy now kills automatically).",
  });
}

export async function DELETE(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  await stopBot();
  try { fs.rmSync(CFG_FILE, { force: true }); } catch { /* noop */ }
  return NextResponse.json({ connected: false, running: false });
}

import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { isAdminRequest } from "@/lib/ytd/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Broadcast bridge (admin only): write a message to data/broadcast.json and
 * the bot delivers it to every known user (data/tgbot-users.json, populated
 * by every bot interaction) with flood-safe pacing.
 *
 * GET  → how many users the bot knows + the last broadcast result
 * POST → queue a new broadcast { text } (the bot picks it up within ~10s)
 */

const ROOT = process.env.TL_APP_DIR || process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const USERS_FILE = path.join(DATA_DIR, "tgbot-users.json");
const BROADCAST_FILE = path.join(DATA_DIR, "broadcast.json");

function readBroadcast(): Record<string, unknown> | null {
  try { return JSON.parse(fs.readFileSync(BROADCAST_FILE, "utf8")); } catch { return null; }
}

function userCount(): number {
  try {
    return Object.keys(JSON.parse(fs.readFileSync(USERS_FILE, "utf8"))).length;
  } catch {
    return 0;
  }
}

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const bc = readBroadcast();
  return NextResponse.json({
    users: userCount(),
    last: bc,
    // the bot process must be alive to deliver (it polls every 10s)
  });
}

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: { text?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const text = String(body.text ?? "").trim();
  if (!text) {
    return NextResponse.json({ error: "খালি মেসেজ পাঠানো যায় না — লেখা দিন।" }, { status: 400 });
  }
  if (text.length > 3500) {
    return NextResponse.json({ error: `মেসেজ খুব বড় (${text.length} অক্ষর) — সর্বোচ্চ ৩৫০০।` }, { status: 400 });
  }
  const users = userCount();
  if (users === 0) {
    return NextResponse.json(
      { error: "বট এখনো কোনো user চিনতে পারেনি — বটে কেউ /start দিলে তাদের তালিকায় ঢুকবে, তখন broadcast কাজ করবে।" },
      { status: 422 }
    );
  }
  const prev = readBroadcast();
  if (prev && (prev.status === "pending" || (prev.status === "sending" && !prev.finishedAt))) {
    return NextResponse.json(
      { error: "আগের একটা broadcast এখনো পাঠানো হচ্ছে — শেষ হওয়ার পরে আবার চেষ্টা করুন।" },
      { status: 409 }
    );
  }
  const record = {
    id: `b${Date.now().toString(36)}`,
    kind: "manual",
    text,
    createdAt: Date.now(),
    status: "pending",
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(BROADCAST_FILE, JSON.stringify(record, null, 2), { mode: 0o600 });
  return NextResponse.json({ ok: true, queued: true, users, id: record.id });
}

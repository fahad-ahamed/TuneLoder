import { NextRequest, NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/ytd/admin";
import { getSettings, saveSettings, type EngineSettings, type BrandingSettings } from "@/lib/ytd/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function unauthorized() {
  return NextResponse.json({ error: "Admin login required" }, { status: 401 });
}

export async function GET(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  return NextResponse.json(getSettings());
}

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return unauthorized();
  let body: Partial<EngineSettings>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const current = getSettings();
  const patch: Partial<EngineSettings> = {};
  if (body.maxConcurrency !== undefined) {
    const n = Number(body.maxConcurrency);
    // keep in sync with settings.ts clamp (0-16); 0 = auto (env default)
    if (!Number.isInteger(n) || n < 0 || n > 16) {
      return NextResponse.json({ error: "maxConcurrency must be 0-16 (0 = auto)" }, { status: 400 });
    }
    patch.maxConcurrency = n;
  }
  if (body.botParallel !== undefined) {
    const n = Number(body.botParallel);
    // 1-4; the bot's queue reads this via /api/internal-config at each queue run
    if (!Number.isInteger(n) || n < 1 || n > 4) {
      return NextResponse.json({ error: "botParallel must be 1-4" }, { status: 400 });
    }
    patch.botParallel = n;
  }
  if (body.proxyUrl !== undefined) {
    const p = String(body.proxyUrl ?? "").trim().slice(0, 300);
    // "" clears; otherwise only real proxy schemes — typos would silently
    // break every download
    if (p && !/^(https?|socks4|socks5|h2):\/\//i.test(p)) {
      return NextResponse.json(
        { error: "proxyUrl must start with http://, https://, socks4://, socks5:// (or be empty)" },
        { status: 400 },
      );
    }
    patch.proxyUrl = p;
  }
  if (body.runGapMs !== undefined) {
    const n = Number(body.runGapMs);
    // keep in sync with settings.ts clamp (0-10000)
    if (!Number.isFinite(n) || n < 0 || n > 10_000) {
      return NextResponse.json({ error: "runGapMs must be 0-10000" }, { status: 400 });
    }
    patch.runGapMs = Math.floor(n);
  }
  if (body.cleanTtlMin !== undefined) {
    const n = Number(body.cleanTtlMin);
    // keep in sync with settings.ts clamp (1-720 minutes)
    if (!Number.isInteger(n) || n < 1 || n > 720) {
      return NextResponse.json({ error: "cleanTtlMin must be 1-720 minutes" }, { status: 400 });
    }
    patch.cleanTtlMin = n;
  }
  if (body.autoPrefetchPlaylist !== undefined) {
    patch.autoPrefetchPlaylist = body.autoPrefetchPlaylist === true;
  }
  if (body.delivery !== undefined) {
    if (body.delivery !== "blob" && body.delivery !== "native") {
      return NextResponse.json({ error: "delivery must be 'blob' or 'native'" }, { status: 400 });
    }
    patch.delivery = body.delivery;
  }
  if (body.playlistDelivery !== undefined) {
    if (body.playlistDelivery !== "zip" && body.playlistDelivery !== "separate") {
      return NextResponse.json({ error: "playlistDelivery must be 'zip' or 'separate'" }, { status: 400 });
    }
    patch.playlistDelivery = body.playlistDelivery;
  }
  if (body.egressMode !== undefined) {
    if (body.egressMode !== "auto" && body.egressMode !== "warp" && body.egressMode !== "direct" && body.egressMode !== "all") {
      return NextResponse.json({ error: "egressMode must be auto, warp, direct or all" }, { status: 400 });
    }
    patch.egressMode = body.egressMode;
  }
  if (body.auth !== undefined && typeof body.auth === "object") {
    // per-key merge so a partial toggle patch never flips the other system
    patch.auth = {
      manualCookies: body.auth.manualCookies === undefined ? current.auth.manualCookies : body.auth.manualCookies === true,
      signIn: body.auth.signIn === undefined ? current.auth.signIn : body.auth.signIn === true,
    };
  }

  if (body.branding !== undefined && typeof body.branding === "object") {
    // per-key merge; every value validated — an invalid hex keeps the current
    // one (getSettings also re-validates on read, so a bad value can never
    // reach the pages or the bot)
    const b = body.branding as Partial<BrandingSettings>;
    const HEX = /^#[0-9a-fA-F]{6}$/;
    const hex = (v: unknown, cur: string) =>
      v === undefined ? cur : HEX.test(String(v).trim()) ? String(v).trim().toLowerCase() : cur;
    const name =
      b.name === undefined
        ? current.branding.name
        : typeof b.name === "string" && b.name.replace(/\s+/g, " ").trim()
          ? b.name.replace(/[\r\n\t]+/g, " ").trim().slice(0, 40)
          : current.branding.name;
    patch.branding = {
      name,
      acc: hex(b.acc, current.branding.acc),
      acc2: hex(b.acc2, current.branding.acc2),
      bgDark: hex(b.bgDark, current.branding.bgDark),
      bgLight: hex(b.bgLight, current.branding.bgLight),
    };
  }

  const settings = saveSettings(patch);
  return NextResponse.json({ ok: true, settings });
}

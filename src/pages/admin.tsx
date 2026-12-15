"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Music4,
  Loader2,
  Lock,
  ShieldCheck,
  Bot,
  Trash2,
  KeyRound,
  LogOut,
  ListMusic,
  RefreshCw,
  HardDrive,
  Clock3,
  SlidersHorizontal,
  Eye,
  EyeOff,
  Megaphone,
  LogIn,
  Copy,
  CheckCircle2,
  Network,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import ThemeToggle from "@/components/theme-toggle";

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

type CookieVerdict = { at: string; ok: boolean; kind: string; message: string };

type CookieSet = { id: number; lines: number; bytes: number; updated: string; verify?: CookieVerdict | null };

type EgressSnap = {
  ok: boolean;
  mode: "auto" | "warp" | "direct" | "all";
  path: "warp" | "direct" | "proxy";
  nextKind: "warp" | "direct" | "proxy";
  nextArgs: string;
  stats: { startedAt: number; runs: { warp: number; direct: number; proxy: number }; fails: { warp: number; direct: number; proxy: number }; flips: number };
  switches: { at: string; line: string }[];
};

type SignInSet = { id: number; label: string; lines: number; updated: string; verify?: CookieVerdict | null };

type SignInState = {
  auth?: { manualCookies: boolean; signIn: boolean };
  sets?: SignInSet[];
  signedIn?: boolean;
  activeSystem?: "armed" | "none";
};

type EngineStatus = {
  ffmpeg?: boolean;
  ytdlp?: boolean;
  cookies?: boolean;
  cookieSets?: number;
  maxConcurrency?: number;
  tgUsername?: string | null;
  queue?: { running?: number; waiting?: number; max?: number };
  settings?: {
    maxConcurrency?: number;
    botParallel?: number;
    proxyUrl?: string;
    runGapMs?: number;
    autoPrefetchPlaylist?: boolean;
    cleanTtlMin?: number;
    delivery?: "blob" | "native";
    playlistDelivery?: "zip" | "separate";
  };
};

type TgStatus = {
  connected?: boolean;
  username?: string | null;
  running?: boolean;
  scriptPresent?: boolean;
  log?: string;
};

/* ------------------------------------------------------------------ */
/* page                                                                */
/* ------------------------------------------------------------------ */

export default function AdminPage() {
  const [booting, setBooting] = useState(true);
  const [authed, setAuthed] = useState(false);
  const [customPassword, setCustomPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  // project name from settings.branding — header/footer render it, /admin →
  // Branding changes it (onBrand flows down from the dashboard)
  const [brand, setBrand] = useState("TuneLoad");
  // Google's callback bounces OAuth failures back as ?google_error=… — the
  // user lands LOGGED OUT on the login card, so surface the message here.
  // (No Google button on the login card by design — the feature lives in the
  // dashboard's Google sign-in card.)
  const [googleError, setGoogleError] = useState<string | null>(null);

  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("google_error");
    if (!p) return;
    setGoogleError(p);
    window.history.replaceState(null, "", "/admin"); // don't stick in the URL
  }, []);

  useEffect(() => {
    fetch("/api/admin/auth")
      .then((r) => r.json())
      .then((d) => {
        setAuthed(!!d.authed);
        setCustomPassword(!!d.customPassword);
      })
      .catch(() => {})
      .finally(() => setBooting(false));
    fetch("/api/status")
      .then((r) => r.json())
      .then((d) => {
        const b = d?.branding ?? d?.settings?.branding;
        if (!b) return;
        setBrand(b.name);
        document.title = `${b.name} — Admin`;
        const el = document.documentElement;
        el.style.setProperty("--brand-acc", b.acc);
        el.style.setProperty("--brand-acc2", b.acc2);
        el.style.setProperty("--brand-bg-dark", b.bgDark);
        el.style.setProperty("--brand-bg-light", b.bgLight);
      })
      .catch(() => {});
  }, []);

  const login = async () => {
    if (!password.trim()) return;
    setLoggingIn(true);
    setLoginError(null);
    try {
      const res = await fetch("/api/admin/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Login failed");
      setAuthed(true);
      setPassword("");
      toast.success("Welcome, admin");
    } catch (e) {
      const msg = (e as Error).message;
      setLoginError(msg); // stays visible under the input — toast alone was missed
      toast.error(msg);
    } finally {
      setLoggingIn(false);
    }
  };

  const logout = async () => {
    try {
      const res = await fetch("/api/admin/auth", { method: "DELETE" });
      if (!res.ok) throw new Error("Logout failed — try again");
      setAuthed(false);
      toast("Logged out");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <div className="min-h-screen flex flex-col page-bg text-foreground">
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 -translate-x-1/2 h-[420px] w-[680px] rounded-full brand-tint blur-[120px]" />
        <div className="absolute bottom-0 right-0 h-[300px] w-[400px] rounded-full brand-tint-weak blur-[110px]" />
      </div>

      <header className="relative z-10 border-b border-border/60">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 h-16 flex items-center justify-between">
          <a href="/" className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl brand-grad grid place-items-center brand-shadow">
              <Music4 className="h-5 w-5 text-white" />
            </div>
            <div className="leading-tight">
              <div className="font-bold tracking-tight text-[17px]">{brand} Admin</div>
              <div className="text-[11px] text-muted-foreground/80 font-medium">Control room</div>
            </div>
          </a>
          <div className="flex items-center gap-2">
            <ThemeToggle />
            {authed && (
              <Button
                variant="outline"
                size="sm"
                onClick={logout}
                className="border-border bg-card/60 hover:bg-secondary hover:text-foreground gap-1.5"
              >
                <LogOut className="h-4 w-4" /> <span className="hidden sm:inline">Log out</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="relative z-10 flex-1 mx-auto w-full max-w-3xl px-4 sm:px-6 py-10 pb-24">
        {booting ? (
          <div className="grid place-items-center py-24 text-muted-foreground/80">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        ) : authed ? (
          <AdminDashboard onPasswordCustom={() => setCustomPassword(true)} onBrand={setBrand} />
        ) : (
          <LoginCard
            password={password}
            setPassword={setPassword}
            onSubmit={login}
            busy={loggingIn}
            error={loginError}
            googleError={googleError}
            customPassword={customPassword}
          />
        )}
      </main>

      <footer className="relative z-10 mt-auto border-t border-border/60 page-glass">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 h-14 flex items-center justify-between text-xs text-muted-foreground/70">
          <span className="font-medium text-muted-foreground/80">{brand} Admin</span>
          <a href="/" className="hover:text-muted-foreground">← back to the site</a>
        </div>
      </footer>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* login card                                                          */
/* ------------------------------------------------------------------ */

function LoginCard({
  password,
  setPassword,
  onSubmit,
  busy,
  error,
  googleError,
  customPassword,
}: {
  password: string;
  setPassword: (v: string) => void;
  onSubmit: () => void;
  busy: boolean;
  error: string | null;
  googleError?: string | null;
  customPassword: boolean;
}) {
  return (
    <section className="mx-auto max-w-sm mt-10">
      <div className="rounded-2xl border border-border bg-card/50 p-6 backdrop-blur">
        <div className="h-12 w-12 rounded-xl brand-grad grid place-items-center brand-shadow mx-auto">
          <Lock className="h-6 w-6 text-white" />
        </div>
        <h1 className="mt-4 text-center text-xl font-bold tracking-tight">Admin login</h1>
        <p className="mt-1.5 text-center text-sm text-muted-foreground/80">
          Cookie sets, Telegram bot and engine controls live here.
        </p>
        {googleError && (
          <p className="mt-3 rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400 text-center leading-relaxed">
            {googleError}
          </p>
        )}
        <form
          className="mt-6 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Admin password"
            autoFocus
            className="h-11 bg-card/80 border-border brand-focus"
          />
          {error && (
            <p className="text-sm font-medium text-red-600 dark:text-red-400 text-center">
              {error}
            </p>
          )}
          <Button
            type="submit"
            disabled={busy || !password.trim()}
            className="w-full h-11 font-semibold brand-grad brand-shadow"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
            <span className="ml-1.5">{busy ? "Checking…" : "Unlock"}</span>
          </Button>
        </form>
        {!customPassword && (
          <p className="mt-4 text-[11px] text-muted-foreground/70 text-center leading-relaxed">
            Default password comes from <span className="font-mono">.env</span> →{" "}
            <span className="font-mono">ADMIN_PASSWORD</span>. Change it after your first login.
          </p>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* dashboard                                                           */
/* ------------------------------------------------------------------ */

function AdminDashboard({ onPasswordCustom, onBrand }: { onPasswordCustom: () => void; onBrand: (name: string) => void }) {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [cookieSets, setCookieSets] = useState<CookieSet[]>([]);
  const [cookieText, setCookieText] = useState("");
  const [tg, setTg] = useState<TgStatus | null>(null);
  const [tgToken, setTgToken] = useState("");
  const [showTgToken, setShowTgToken] = useState(false);
  const [tgBusy, setTgBusy] = useState(false);
  const [bcUsers, setBcUsers] = useState<number | null>(null);
  const [bcText, setBcText] = useState("");
  const [bcBusy, setBcBusy] = useState(false);
  const [bcLast, setBcLast] = useState<Record<string, unknown> | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [ckBusy, setCkBusy] = useState(false);
  // Network/Egress live card (কোন path, কয়টা block/flip — live)
  const [egress, setEgress] = useState<EgressSnap | null>(null);
  const [egressBusy, setEgressBusy] = useState(false);
  const [signin, setSignin] = useState<SignInState | null>(null);
  const [signinText, setSigninText] = useState("");
  const [signinBusy, setSigninBusy] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState<number | null>(null); // set id or -1 = all
  const [authBusy, setAuthBusy] = useState(false);
  const [conc, setConc] = useState<string>("");
  const [botPar, setBotPar] = useState<string>("");
  const [proxy, setProxy] = useState<string>("");
  const [gap, setGap] = useState<string>("");
  const [prefetch, setPrefetch] = useState(false);
  const [delivery, setDelivery] = useState<"blob" | "native">("native");
  const [plDelivery, setPlDelivery] = useState<"zip" | "separate">("zip");
  const [cleanTtl, setCleanTtl] = useState("30");
  const [cleanBusy, setCleanBusy] = useState(false);
  const [cleanResult, setCleanResult] = useState<string | null>(null);
  const [feed, setFeed] = useState<{ t: number; kind: string; text: string }[]>([]);
  // Spotify sp_dc cookie (optional — richer metadata + web-API fallback)
  const [spCookie, setSpCookie] = useState("");
  const [spPreview, setSpPreview] = useState<string | null>(null);
  const [spBusy, setSpBusy] = useState(false);
  // branding (project name + colour grading) — applied site-wide + to the bot
  const [brandName, setBrandName] = useState("TuneLoad");
  const [brandAcc, setBrandAcc] = useState("#f43f5e");
  const [brandAcc2, setBrandAcc2] = useState("#e11d48");
  const [brandBgDark, setBrandBgDark] = useState("#09090b");
  const [brandBgLight, setBrandBgLight] = useState("#fafafa");
  const [brandBusy, setBrandBusy] = useState(false);
  const brandSeeded = useRef(false);

  const applyBranding = useCallback((b: { acc: string; acc2: string; bgDark: string; bgLight: string }) => {
    const el = document.documentElement;
    el.style.setProperty("--brand-acc", b.acc);
    el.style.setProperty("--brand-acc2", b.acc2);
    el.style.setProperty("--brand-bg-dark", b.bgDark);
    el.style.setProperty("--brand-bg-light", b.bgLight);
  }, []);

  const saveBranding = async (override?: { name?: string; acc: string; acc2: string; bgDark: string; bgLight: string }) => {
    setBrandBusy(true);
    try {
      const payload = override ?? {
        name: brandName,
        acc: brandAcc,
        acc2: brandAcc2,
        bgDark: brandBgDark,
        bgLight: brandBgLight,
      };
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branding: payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      const b = data.settings?.branding;
      if (b) {
        setBrandName(b.name);
        setBrandAcc(b.acc);
        setBrandAcc2(b.acc2);
        setBrandBgDark(b.bgDark);
        setBrandBgLight(b.bgLight);
        onBrand(b.name);
        applyBranding(b);
        document.title = `${b.name} — Admin`;
      }
      toast.success("Saved — website ও Telegram bot-এ apply হয়েছে");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBrandBusy(false);
    }
  };
  const [setBusy, setSetBusy] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // hydrate the settings form from whatever the server reports — but never
  // clobber edits the admin is mid-way through (the status auto-refreshes)
  const hydrateSettings = useCallback((s: EngineStatus["settings"]) => {
    if (!s) return;
    setConc((c) => (formDirty ? c : String(s.maxConcurrency ?? 0)));
    setBotPar((c) => (formDirty ? c : String(s.botParallel ?? 2)));
    setProxy((c) => (formDirty ? c : (s.proxyUrl ?? "")));
    setGap((g) => (formDirty ? g : String(s.runGapMs ?? 250)));
    setPrefetch((v) => (formDirty ? v : !!s.autoPrefetchPlaylist));
    setDelivery((d) => (formDirty ? d : s.delivery === "blob" ? "blob" : "native"));
    setCleanTtl((v) => (formDirty ? v : String(s.cleanTtlMin ?? 30)));
    setPlDelivery((d) => (formDirty ? d : s.playlistDelivery === "separate" ? "separate" : "zip"));
  }, [formDirty]);

  const refresh = useCallback(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((d) => {
        setStatus(d);
        hydrateSettings(d?.settings);
        const b = d?.settings?.branding;
        if (b && !brandSeeded.current) {
          brandSeeded.current = true;
          onBrand(b.name);
          setBrandName(b.name);
          setBrandAcc(b.acc);
          setBrandAcc2(b.acc2);
          setBrandBgDark(b.bgDark);
          setBrandBgLight(b.bgLight);
          document.title = `${b.name} — Admin`;
        }
      })
      .catch(() => setStatus(null));
    fetch("/api/cookies")
      .then((r) => r.json())
      .then((d) => setCookieSets(d?.sets ?? []))
      .catch(() => {});
    fetch("/api/ytauth")
      .then((r) => r.json())
      .then(setSignin)
      .catch(() => setSignin(null));
    fetch("/api/telegram")
      .then((r) => r.json())
      .then(setTg)
      .catch(() => setTg(null));
    fetch("/api/spotify-cookie")
      .then((r) => r.json())
      .then((d) => setSpPreview(d?.preview ?? null))
      .catch(() => {});
    fetch("/api/bot-broadcast")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        setBcUsers(d?.users ?? 0);
        setBcLast(d?.last ?? null);
      })
      .catch(() => {});
  }, [hydrateSettings]);

  useEffect(() => {
    refresh();
    refreshTimer.current = setInterval(refresh, 30_000);
    return () => {
      if (refreshTimer.current) clearInterval(refreshTimer.current);
    };
  }, [refresh]);

  const addCookieSet = async () => {
    setCkBusy(true);
    try {
      const res = await fetch("/api/cookies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: cookieText }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success(
        data?.verdict?.message
          ? `Cookie set #${data.id} যোগ হয়েছে — YouTube যাচাই: ${data.verdict.message}`
          : `Cookie set #${data.id} added — ${data.count} active, auto-switch armed`
      );
      setCookieText("");
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCkBusy(false);
    }
  };

  const removeSet = async (id: number) => {
    try {
      const res = await fetch(`/api/cookies?id=${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`Could not remove cookie set ${id}`);
      toast(`Cookie set ${id} removed`);
    } catch (e) {
      toast.error((e as Error).message);
    }
    refresh();
  };

  const saveSpCookie = async (clear = false) => {
    setSpBusy(true);
    try {
      const res = await fetch("/api/spotify-cookie", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: clear ? "" : spCookie.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      setSpPreview(data?.preview ?? null);
      if (clear) {
        setSpCookie("");
        toast.success("Spotify cookie মুছে ফেলা হয়েছে");
      } else {
        toast.success("Spotify cookie সেভ হয়েছে — পরের Spotify link-এ কাজ করবে");
        setSpCookie("");
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSpBusy(false);
    }
  };

  /** REAL re-verification — ask YouTube about a set (or all sets) right now. */
  const verifySets = async (id?: number) => {
    setVerifyBusy(id ?? -1);
    try {
      const res = await fetch("/api/cookies/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(id ? { id } : {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      for (const r of data.results ?? []) {
        if (r.ok) toast.success(`Set #${r.id} — YouTube যাচাই ✓ ${r.message}`);
        else toast.error(`Set #${r.id} — YouTube প্রত্যাখ্যান ✗ ${r.message}`);
      }
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setVerifyBusy(null);
    }
  };

  /** Direct sign-in: paste the captured session → auto-normalized cookie set. */
  const saveSignIn = async () => {
    setSigninBusy(true);
    try {
      const res = await fetch("/api/ytauth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: signinText }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      if (data.guest) {
        toast.warning(
          `সেশন সেভ হয়েছে (set #${data.id}) — কিন্তু এতে লগইন cookie পাওয়া যায়নি (guest)। YouTube যাচাই: ${data?.verdict?.message ?? "—"}`
        );
      } else {
        toast.success(
          `সাইন-ইন সেভ ও যাচাই ✓ (set #${data.id} · ${data.cookieCount} cookies · ${data.authFound?.length ?? 0}টি লগইন cookie) — ${data?.verdict?.message ?? ""}`
        );
      }
      setSigninText("");
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSigninBusy(false);
    }
  };

  const signOutSet = async (id: number) => {
    const ok = await fetch(`/api/ytauth?id=${id}`, { method: "DELETE" })
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) toast(`Sign-in session ${id} removed`);
    else toast.error(`Session ${id} remove failed — try again`);
    refresh();
  };

  /** Auth system toggles — engine chain re-reads them on every run. */
  const toggleAuth = async (key: "manualCookies" | "signIn", value: boolean) => {
    setAuthBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auth: { [key]: value } }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success(value ? "সিস্টেম চালু হয়েছে — পরের ডাউনলোড থেকেই প্রযোজ্য" : "সিস্টেম বন্ধ হয়েছে — পরের ডাউনলোড থেকেই প্রযোজ্য");
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setAuthBusy(false);
    }
  };

  const saveEngineSettings = async () => {
    setSetBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          maxConcurrency: Number(conc) || 0,
          botParallel: Number(botPar) || 2,
          proxyUrl: proxy.trim(),
          // typed 0 must stay 0 (the old `Number(gap) || 900` silently turned it into 900);
          // empty/NaN → 900 fallback
          runGapMs: gap.trim() !== "" && Number.isFinite(Number(gap)) ? Math.floor(Number(gap)) : 900,
          autoPrefetchPlaylist: prefetch,
          delivery,
          playlistDelivery: plDelivery,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success("Engine settings saved — applied instantly, no restart needed");
      setFormDirty(false);
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSetBusy(false);
    }
  };

  /** Network/Egress: live snapshot + mode change (auto/warp/direct/all) */
  const loadEgress = useCallback(() => {
    fetch("/api/egress")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setEgress(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadEgress();
    const iv = setInterval(loadEgress, 10_000);
    return () => clearInterval(iv);
  }, [loadEgress]);

  const saveEgress = async (mode: EgressSnap["mode"]) => {
    setEgressBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ egressMode: mode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success(
        mode === "auto"
          ? "Egress: AUTO — tunnelwatch path বেছে নেবে (WARP ↔ direct auto-rotate)"
          : mode === "warp"
            ? "Egress: WARP locked — সব request socks5://127.0.0.1:40000 দিয়ে যাবে"
            : mode === "direct"
              ? "Egress: DIRECT — সব request সার্ভারের নিজের IP দিয়ে যাবে"
              : "Egress: ALL — প্রথম চেষ্টা বর্তমান path, ফেল করলে সাথে সাথে flip"
      );
      loadEgress();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setEgressBusy(false);
    }
  };

  const resetEgressStats = async () => {
    await fetch("/api/egress", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reset: true }) }).catch(() => {});
    loadEgress();
  };

  /** live process history — engine phases, serves, resumes, cleans (2s poll) */
  const loadFeed = useCallback(() => {
    fetch("/api/admin/activity")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setFeed(d?.events ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadFeed();
    const iv = setInterval(loadFeed, 2000);
    return () => clearInterval(iv);
  }, [loadFeed]);

  const saveCleanTtl = async () => {
    setCleanBusy(true);
    try {
      const n = Number(cleanTtl);
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cleanTtlMin: n }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success(`সার্ভার clean লিমিট: ${n} মিনিট — ফাইল তৈরির ${n} মিনিট পর্যন্ত কেউ download না করলে auto clean হবে`);
      setFormDirty(false);
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCleanBusy(false);
    }
  };

  const manualClean = async () => {
    if (!window.confirm("সার্ভারের সব download ফাইল (engine cache + temp) এখনই মুছে যাবে — নিশ্চিত?")) return;
    setCleanBusy(true);
    try {
      const res = await fetch("/api/admin/clean", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      const msg = `${data.files} ফাইল মুছে গেছে · ${(Number(data.bytes) / 1048576).toFixed(1)} MB খালি হয়েছে`;
      setCleanResult(msg);
      toast.success(`সার্ভার full clean সম্পন্ন — ${msg}`);
      loadFeed();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCleanBusy(false);
    }
  };

  const connectBot = async () => {
    setTgBusy(true);
    try {
      const res = await fetch("/api/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: tgToken.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      const mig = data?.migration;
      toast.success(
        mig && !mig.skipped
          ? `Bot @${data.username ?? "bot"} connected — migration message sent to ${mig.sent ?? 0} user${mig.failed ? `, ${mig.failed} failed` : ""}!`
          : `Bot @${data.username ?? "bot"} connected — send it a YouTube link in Telegram!`
      );
      setTgToken("");
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setTgBusy(false);
    }
  };

  const disconnectBot = async () => {
    setTgBusy(true);
    try {
      const res = await fetch("/api/telegram", { method: "DELETE" });
      if (!res.ok) throw new Error("Could not disconnect the bot");
      toast("Bot disconnected");
    } catch (e) {
      toast.error((e as Error).message);
    }
    refresh();
    setTgBusy(false);
  };

  const sendBroadcast = async () => {
    if (!bcText.trim()) return;
    setBcBusy(true);
    try {
      const res = await fetch("/api/bot-broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: bcText.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success(`Broadcast queued — ${data.users} user-এর কাছে ~১০ সেকেন্ডের মধ্যে পৌঁছাবে।`);
      setBcText("");
      refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBcBusy(false);
    }
  };

  const changePassword = async () => {
    if (!newPassword.trim()) return;
    setPwBusy(true);
    try {
      const res = await fetch("/api/admin/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Failed");
      toast.success("Password changed — it now lives in data/admin.json (and .env where writable)");
      setNewPassword("");
      onPasswordCustom();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setPwBusy(false);
    }
  };

  const q = status?.queue ?? {};

  return (
    <div className="space-y-8">
      {/* engine status */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <ListMusic className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Engine status</h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={refresh}
            className="ml-auto h-7 px-2 text-muted-foreground/80 hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
        <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
          {[
            { label: "yt-dlp", ok: status?.ytdlp },
            { label: "ffmpeg", ok: status?.ffmpeg },
            { label: "cookie sets", ok: status?.cookies, extra: status?.cookieSets ? `${status.cookieSets} set${status.cookieSets > 1 ? "s" : ""}` : undefined },
            { label: "downloads", ok: (q.running ?? 0) > 0 ? true : undefined, extra: `${q.running ?? 0}/${q.max ?? 1} · ${q.waiting ?? 0} waiting` },
          ].map((s) => (
            <div
              key={s.label}
              className={`rounded-xl border p-3 text-center ${
                s.ok === undefined
                  ? "border-border bg-card/40 text-muted-foreground/80"
                  : s.ok
                    ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400"
                    : "border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-600 dark:text-red-400"
              }`}
            >
              <div className="text-xs font-semibold">{s.label}</div>
              <div className="text-[10px] opacity-80 mt-0.5">
                {s.ok === undefined ? "checking…" : s.extra ?? (s.ok ? "active" : "off")}
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground/70">
          Downloads run serialized ({q.max ?? 1} at a time) with automatic cookie-set failover and
          retry — that's what keeps long playlists stable. Finished files are auto-deleted from
          the server after serving.
        </p>
      </section>

      {/* Spotify sp_dc cookie */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <Music4 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          <h2 className="text-sm font-semibold">Spotify cookie (sp_dc) · ঐচ্ছিক</h2>
          <Badge
            variant="outline"
            className={`ml-auto text-[10px] ${
              spPreview
                ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400"
                : "border-border text-muted-foreground"
            }`}
          >
            {spPreview ? `saved · ${spPreview}` : "not set"}
          </Badge>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          Spotify link → গানের নাম পড়ে YouTube-এ match করে MP3 বানায়। sp_dc cookie দিলে বড়
          playlist-এ matching আরও নিখুঁত হয়। পাবেন: spotify.com → DevTools → Application →
          Cookies → <span className="font-mono">sp_dc</span>।
        </p>
        <div className="mt-3 flex gap-2">
          <Input
            type="password"
            placeholder="sp_dc=… (paste the cookie value)"
            value={spCookie}
            onChange={(e) => setSpCookie(e.target.value)}
            className="flex-1 h-10 bg-card/70 border-border font-mono text-sm focus-visible:ring-emerald-500/50"
          />
          <Button
            disabled={spBusy || !spCookie.trim()}
            onClick={() => saveSpCookie(false)}
            className="h-10 px-4 brand-grad"
          >
            {spBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
          </Button>
          <Button
            disabled={spBusy || !spPreview}
            variant="outline"
            onClick={() => saveSpCookie(true)}
            className="h-10 px-3"
          >
            Clear
          </Button>
        </div>
      </section>

      {/* branding — project name + colour grading (site + bot) */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <Music4 className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Branding</h2>
          <Badge variant="outline" className="ml-auto brand-badge brand-text text-[10px]">
            site + bot
          </Badge>
        </div>
        <p className="mt-2 text-xs text-muted-foreground/80">
          Project name আর রঙ — website ও Telegram bot দুই জায়গাতেই apply হয়।
        </p>
        <label className="mt-3 block text-xs font-semibold text-foreground/80">Project name</label>
        <Input
          value={brandName}
          onChange={(e) => setBrandName(e.target.value)}
          placeholder="TuneLoad"
          className="mt-1.5 h-10 bg-card/70 border-border"
        />
        <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
          {([
            ["Accent 1", brandAcc, setBrandAcc],
            ["Accent 2", brandAcc2, setBrandAcc2],
            ["Dark bg", brandBgDark, setBrandBgDark],
            ["Light bg", brandBgLight, setBrandBgLight],
          ] as const).map(([label, val, set]) => (
            <div key={label}>
              <label className="text-[10px] font-semibold text-muted-foreground">{label}</label>
              <input
                type="color"
                value={val}
                onChange={(e) => set(e.target.value)}
                className="mt-1 h-10 w-full cursor-pointer rounded-lg border border-border bg-card/70"
              />
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {([
            ["Rose", "#f43f5e", "#e11d48"],
            ["Blue", "#3b82f6", "#2563eb"],
            ["Green", "#10b981", "#059669"],
            ["Purple", "#8b5cf6", "#7c3aed"],
            ["Orange", "#f97316", "#ea580c"],
            ["Teal", "#14b8a6", "#0d9488"],
          ] as const).map(([name, a1, a2]) => (
            <button
              key={name}
              onClick={() => { setBrandAcc(a1); setBrandAcc2(a2); }}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-white border border-border"
              style={{ backgroundImage: `linear-gradient(90deg, ${a1}, ${a2})` }}
              aria-label={`${name} preset`}
            >
              {name}
            </button>
          ))}
        </div>
        <div className="mt-3 flex gap-2">
          <Button
            onClick={() => saveBranding()}
            disabled={brandBusy || !brandName.trim()}
            className="h-9 px-4 brand-bg font-semibold"
          >
            {brandBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
          </Button>
          <Button
            variant="outline"
            disabled={brandBusy}
            onClick={() => saveBranding({ name: brandName, acc: "#f43f5e", acc2: "#e11d48", bgDark: "#09090b", bgLight: "#fafafa" })}
            className="h-9 px-3"
          >
            Reset colours
          </Button>
        </div>
      </section>

      {/* engine settings (live) */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Engine settings</h2>
          <Badge variant="outline" className="ml-auto brand-badge brand-text text-[10px]">
            live · no restart
          </Badge>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          Change how the download engine works at any time — settings apply to the very next run.
        </p>

        <div className="mt-4 grid sm:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-semibold text-foreground/80">
              Max concurrent downloads · একসাথে কত ডাউনলোড{" "}
              <span className="font-normal text-muted-foreground">
                · এখন কার্যকর (effective): <b className="font-mono text-foreground/90">{status?.maxConcurrency ?? "…"}</b>
              </span>
            </label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              yt-dlp একসাথে কত ডাউনলোড চালাবে (0 = auto: cookie থাকলে ২, না থাকলে ৪)। বেশি =
              দ্রুত, কিন্তু YouTube throttle করতে পারে।
            </p>
            <Input
              type="number"
              min={0}
              max={8}
              value={conc}
              onChange={(e) => { setConc(e.target.value); setFormDirty(true); }}
              className="mt-2 h-10 bg-card/70 border-border font-mono text-sm "
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">
              Bot queue parallel · bot একসাথে কয়টা ট্র্যাক নামাবে (1–4)
            </label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              Bot queue-তে একসাথে কত ট্র্যাক নামবে। বাড়ালে playlist দ্রুত হয় — 1GB RAM-এ ২,
              2GB+ হলে ৪।
            </p>
            <Input
              type="number"
              min={1}
              max={4}
              value={botPar}
              onChange={(e) => { setBotPar(e.target.value); setFormDirty(true); }}
              className="mt-2 h-10 bg-card/70 border-border font-mono text-sm "
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">
              Download proxy (ঐচ্ছিক) · YouTube IP-block এর সমাধান
            </label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              YouTube IP flag করলে proxy দিন —{" "}
              <span className="font-mono">http://user:pass@host:port</span>। খালি = বন্ধ।
            </p>
            <Input
              type="text"
              placeholder="socks5://user:pass@host:port (খালি = বন্ধ)"
              value={proxy}
              onChange={(e) => { setProxy(e.target.value); setFormDirty(true); }}
              className="mt-2 h-10 bg-card/70 border-border font-mono text-sm "
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">Gap between runs (ms) · প্রতি ডাউনলোডের মাঝে বিরতি</label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              এক ডাউনলোড শেষ হয়ে পরেরটার আগে কত ms অপেক্ষা (ডিফল্ট ২৫০)। YouTube বাধা দিতে
              শুরু করলে বাড়ান (৫০০–১০০০)।
            </p>
            <Input
              type="number"
              min={200}
              max={10000}
              step={100}
              value={gap}
              onChange={(e) => { setGap(e.target.value); setFormDirty(true); }}
              className="mt-2 h-10 bg-card/70 border-border font-mono text-sm "
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">Website download delivery</label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              Blob = page waits and saves (classic). Native = the browser's own download-manager UI
              handles the file (feels like any other downloader).
            </p>
            <div className="mt-2 inline-flex rounded-xl border border-border bg-card/70 p-1 gap-1">
              {(["blob", "native"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => { setDelivery(m); setFormDirty(true); }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    delivery === m ? "brand-bg" : "text-muted-foreground hover:text-foreground"
                  }`}
                  aria-pressed={delivery === m}
                >
                  {m === "blob" ? "Blob (on-page)" : "Native (browser UI)"}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">Playlist delivery · প্লেলিস্ট ডাউনলোড</label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              ZIP সব ব্রাউজার/ফোনে নিরাপদ (এক click = এক ফাইল); Separate MP3s-এ Chrome বারবার
              অনুমতি চায় এবং না দিলে বাকিগুলো বাদ পড়ে।
            </p>
            <div className="mt-2 inline-flex rounded-xl border border-border bg-card/70 p-1 gap-1">
              {(["zip", "separate"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => { setPlDelivery(m); setFormDirty(true); }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    plDelivery === m ? "brand-bg" : "text-muted-foreground hover:text-foreground"
                  }`}
                  aria-pressed={plDelivery === m}
                >
                  {m === "zip" ? "One ZIP (recommended)" : "Separate MP3s"}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="text-xs font-semibold text-foreground/80">Auto-prefetch playlists</label>
            <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-relaxed">
              After a playlist is analyzed, the server quietly prepares the first 50 tracks at the
              selected quality. Clicks then finish in ~1s (costs bandwidth/requests).
            </p>
            <button
              onClick={() => { setPrefetch((v) => !v); setFormDirty(true); }}
              className={`mt-2 h-10 px-4 rounded-xl text-xs font-semibold border transition-all ${
                prefetch
                  ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                  : "border-border bg-card/70 text-muted-foreground"
              }`}
              aria-pressed={prefetch}
            >
              {prefetch ? "ON — server pre-prepares tracks" : "OFF — prepare on click only"}
            </button>
          </div>
        </div>

        <Button
          onClick={saveEngineSettings}
          disabled={setBusy}
          size="sm"
          className="mt-4 brand-bg font-semibold"
        >
          {setBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <SlidersHorizontal className="h-4 w-4" />}
          Save engine settings
        </Button>
      </section>

      {/* ============ NETWORK / EGRESS — live path + stats ============ */}
      <section className="rounded-2xl border border-border bg-card/50 p-5 backdrop-blur">
        <div className="flex items-center justify-between">
          <h2 className="font-bold text-sm flex items-center gap-2">
            <Network className="h-4 w-4 text-primary" /> Network / Egress · কোন path দিয়ে YouTube যাবে
          </h2>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground" onClick={resetEgressStats}>
            reset stats
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground/80 mt-1 leading-relaxed">
          WARP = Cloudflare tunnel (socks5://127.0.0.1:40000) · DIRECT = সার্ভারের নিজের IP।
          AUTO-তে tunnelwatch স্বয়ংক্রিয়ভাবে path বদলায় (block হলে flip, লগ নিচে)।
        </p>
        <div className="mt-3 inline-flex flex-wrap rounded-xl border border-border bg-card/70 p-1 gap-1">
          {(["auto", "warp", "direct", "all"] as const).map((m) => (
            <button
              key={m}
              disabled={egressBusy}
              onClick={() => { void saveEgress(m); }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                egress?.mode === m ? "brand-bg" : "text-muted-foreground hover:text-foreground"
              }`}
              aria-pressed={egress?.mode === m}
            >
              {m === "auto" ? "AUTO (tunnelwatch)" : m === "warp" ? "WARP only" : m === "direct" ? "Server IP only" : "ALL (flip fast)"}
            </button>
          ))}
        </div>
        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
          <div className="rounded-xl border border-border bg-background/40 p-3">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Next spawn</div>
            <div className={`mt-1 text-sm font-bold ${egress?.nextKind === "warp" ? "text-sky-600 dark:text-sky-400" : egress?.nextKind === "direct" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}>
              {egress ? egress.nextKind.toUpperCase() : "…"}
            </div>
          </div>
          <div className="rounded-xl border border-border bg-background/40 p-3">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground" title="প্রতিটা yt-dlp process spawn = ১ run — একটা download-এ retry/cookie-switch/flip থাকলে একাধিক run গোনা হয়">yt-dlp runs · WARP / direct</div>
            <div className="mt-1 text-sm font-bold">{egress ? `${egress.stats.runs.warp} / ${egress.stats.runs.direct}` : "…"}</div>
          </div>
          <div className="rounded-xl border border-border bg-background/40 p-3">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Fails · WARP / direct</div>
            <div className="mt-1 text-sm font-bold text-red-600 dark:text-red-400">{egress ? `${egress.stats.fails.warp} / ${egress.stats.fails.direct}` : "…"}</div>
          </div>
          <div className="rounded-xl border border-border bg-background/40 p-3">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Auto flips</div>
            <div className="mt-1 text-sm font-bold">{egress ? egress.stats.flips : "…"}</div>
          </div>
        </div>
        {egress?.switches?.length ? (
          <div className="mt-3 rounded-xl border border-border bg-background/40 p-3 max-h-44 overflow-y-auto">
            <div className="text-[10px] uppercase tracking-wide text-muted-foreground mb-1">tunnelwatch log (সর্বশেষ)</div>
            <div className="font-mono text-[11px] leading-relaxed text-muted-foreground space-y-0.5">
              {egress.switches.map((s, i) => (
                <div key={i}><span className="text-foreground/70">{s.at}</span> — {s.line}</div>
              ))}
            </div>
          </div>
        ) : (
          <div className="mt-3 text-[11px] text-muted-foreground">tunnelwatch log entry নেই এখনো — WARP/direct বদল হলে এখানে live দেখা যাবে।</div>
        )}
      </section>

      {/* cookie sets */}
      {/* server downloads & clean — TTL setting + manual clean + live history */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold">Server downloads & clean · লাইভ প্রসেস হিস্ট্রি</h2>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          সার্ভারের প্রতিটা download ফাইল একটা clean লিমিট পায় (নিচে মিনিটে সেট করা): ফাইল তৈরি
          হওয়ার ওই সময়ের মধ্যে কেউ download না করলে সেটা auto clean হয়ে যায়। এক ক্লিকে সার্ভার
          full clean করা যায়, আর প্রতিটা প্রসেস (engine download · encode · serve · resume · clean)
          নিচে লাইভ দেখা যায়।
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input
            value={cleanTtl}
            onChange={(e) => { setCleanTtl(e.target.value.replace(/[^0-9]/g, "")); setFormDirty(true); }}
            className="w-24 h-9 text-sm"
            inputMode="numeric"
            aria-label="clean limit minutes"
          />
          <span className="text-xs text-muted-foreground">মিনিট (1-720)</span>
          <Button onClick={saveCleanTtl} disabled={cleanBusy || !cleanTtl} className="h-9 text-xs" variant="outline">
            সময় সেভ
          </Button>
          <Button onClick={manualClean} disabled={cleanBusy} className="h-9 text-xs" variant="destructive">
            এখনই Full Clean
          </Button>
          {cleanResult && (
            <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{cleanResult}</span>
          )}
        </div>
        <div className="mt-4 rounded-xl border border-border/60 bg-background/40 p-3 max-h-56 overflow-y-auto">
          {feed.length === 0 ? (
            <div className="text-[11px] text-muted-foreground/70">
              এখনো কোনো প্রসেস হয়নি — কেউ download দিলে এখানে লাইভ দেখা যাবে।
            </div>
          ) : (
            <div className="space-y-1">
              {feed.slice(0, 40).map((e, i) => (
                <div key={`${e.t}-${i}`} className="text-[11px] flex gap-2 leading-relaxed">
                  <span className="text-muted-foreground/70 shrink-0">
                    {new Date(e.t).toLocaleTimeString()}
                  </span>
                  <span
                    className={`shrink-0 font-semibold ${
                      e.kind === "error"
                        ? "text-red-600 dark:text-red-400"
                        : e.kind === "clean"
                          ? "text-amber-600 dark:text-amber-400"
                          : e.kind === "serve" || e.kind === "resume"
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-primary"
                    }`}
                  >
                    [{e.kind}]
                  </span>
                  <span className="text-foreground/80 break-all">{e.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* auth systems — admin's on/off switches */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Auth systems</h2>
          {signin?.activeSystem === "armed" && (
            <Badge variant="outline" className="ml-auto border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400 text-[10px]">
              armed
            </Badge>
          )}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          <b>দুটোই চালু থাকলে:</b> আগে সাইন-ইন সেশন, পরে cookie set — যেটা কাজ করে সেটাতেই
          stick করে।
        </p>
        <div className="mt-3 grid sm:grid-cols-2 gap-2">
          {[
            {
              key: "signIn" as const,
              title: "Direct সাইন-ইন সেশন",
              sub: "নিচের সাইন-ইন থেকে তৈরি",
              on: signin?.auth?.signIn !== false,
              count: signin?.sets?.length ?? 0,
            },
            {
              key: "manualCookies" as const,
              title: "ম্যানুয়াল cookie sets",
              sub: "নিচে 'YouTube cookie sets' থেকে",
              on: signin?.auth?.manualCookies !== false,
              count: cookieSets.length,
            },
          ].map((t) => (
            <button
              key={t.key}
              type="button"
              disabled={authBusy}
              onClick={() => toggleAuth(t.key, !t.on)}
              className={`rounded-xl border p-3 text-left transition-colors ${
                t.on
                  ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40"
                  : "border-border bg-card/40 opacity-70"
              } ${authBusy ? "opacity-50" : ""}`}
            >
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full border ${
                    t.on ? "bg-emerald-500 border-emerald-500" : "border-muted-foreground/50"
                  }`}
                />
                <span className="text-xs font-semibold">{t.title}</span>
                <Badge variant="outline" className="ml-auto text-[10px] border-border">
                  {t.count} set
                </Badge>
              </div>
              <div className="text-[10px] text-muted-foreground/80 mt-1.5">
                {t.sub} · {t.on ? "চালু ✓" : "বন্ধ"}
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* direct sign-in (cookies-less login) */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">YouTube সাইন-ইন (Direct sign-in)</h2>
          {signin?.signedIn && (
            <Badge variant="outline" className="ml-auto border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400 text-[10px]">
              signed in ✓
            </Badge>
          )}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          YouTube লগইন সেশনের cookie লাইন এখানে paste করুন — ফরম্যাট অটো-ডিটেক্ট (header ·
          cookies.txt · JSON)।
        </p>
        <ol className="mt-3 space-y-1.5 text-[11px] leading-relaxed text-muted-foreground/90 list-none">
          <li><b className="text-foreground/90">১.</b> আপনার ব্রাউজারে <span className="font-mono text-foreground/90">youtube.com</span> খুলুন এবং যেই Google account দিয়ে ডাউনলোড করতে চান সেটায় Sign in করুন।</li>
          <li><b className="text-foreground/90">২.</b> সেই ট্যাবে <span className="font-mono text-foreground/90">F12</span> চাপুন → <b>Network</b> ট্যাব → পেজ Reload (<span className="font-mono">F5</span>) → লিস্টের যেকোনো request-এ ক্লিক → <b>Request Headers</b>-এ <span className="font-mono text-foreground/90">cookie:</span> লাইনটি <b>পুরোটা</b> কপি করুন।</li>
          <li><b className="text-foreground/90">৩.</b> নিচের বাক্সে Paste করে <b>সাইন-ইন সেভ করুন</b> চাপুন — ব্যস! এরপর engine সাইন-ইন সেশন দিয়েই ডাউনলোড করবে।</li>
        </ol>
        <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground/70">
          মোবাইলে F12 নেই — ডেস্কটপ ব্রাউজারে করুন। নিরাপত্তার জন্য আলাদা/সেকেন্ডারি Google
          account ব্যবহার করাই ভালো।
        </p>

        {signin?.sets?.length ? (
          <div className="mt-3 rounded-xl border border-border divide-y divide-border">
            {signin.sets.map((s) => (
              <div key={s.id} className="flex items-center gap-3 px-3.5 py-2.5">
                <div className={`h-2 w-2 rounded-full shrink-0 ${s.verify ? (s.verify.ok ? "bg-emerald-400" : "bg-red-500") : "bg-emerald-400"}`} />
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-semibold truncate">
                    {s.label}
                    {s.verify && (
                      <span className={`ml-2 text-[10px] font-medium ${s.verify.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"}`}>
                        {s.verify.ok ? "✓ YouTube যাচাইকৃত" : "✗ YouTube প্রত্যাখ্যান"}
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-muted-foreground/80 truncate" suppressHydrationWarning>
                    {s.lines} cookies{s.updated ? ` · saved ${new Date(s.updated).toLocaleString()}` : ""}
                    {s.verify && !s.verify.ok ? ` · ${s.verify.message.slice(0, 90)}` : ""}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={verifyBusy !== null}
                  onClick={() => verifySets(s.id)}
                  className="h-7 px-2.5 border-border bg-card/60 hover:bg-secondary"
                >
                  {verifyBusy === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />} যাচাই
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => signOutSet(s.id)}
                  className="h-7 px-2.5 border-border bg-card/60 hover:bg-red-100 dark:hover:bg-red-950/40 hover:text-red-700 dark:text-red-300 hover:border-red-300 dark:border-red-900/60"
                >
                  <LogOut className="h-3.5 w-3.5" /> Sign out
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 rounded-xl border border-dashed border-border px-3.5 py-2.5 text-[11px] text-muted-foreground/80">
            কোনো সেশন নেই — উপরের ৩ ধাপ করলেই হবে।
          </div>
        )}

        <textarea
          value={signinText}
          onChange={(e) => setSigninText(e.target.value)}
          placeholder="cookie: SID=…; HSID=…; SSID=…; SAPISID=…; …  অথবা cookies.txt / JSON paste করুন"
          rows={5}
          className="mt-3 w-full rounded-xl border border-border bg-card/70 p-3 font-mono text-[11px] text-foreground/80 placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-[color:var(--brand-acc)]/70"
        />
        <Button
          onClick={saveSignIn}
          disabled={!signinText.trim() || signinBusy}
          size="sm"
          className="brand-bg font-semibold"
        >
          {signinBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
          সাইন-ইন সেভ করুন
        </Button>
      </section>

      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">YouTube cookie sets</h2>
          {cookieSets.length > 0 && (
            <Badge variant="outline" className="ml-auto border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400 text-[10px]">
              auto-switch on
            </Badge>
          )}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          cookies.txt (“Get cookies.txt LOCALLY” extension) paste করুন — YouTube একটা রিজেক্ট
          করলে পরের সেটে অটো-সুইচ হয়।
        </p>

        {cookieSets.length > 0 && (
          <div className="mt-3 rounded-xl border border-border divide-y divide-border">
            {cookieSets.map((s) => (
              <div key={s.id} className="flex items-center gap-3 px-3.5 py-2.5">
                <div className={`h-2 w-2 rounded-full shrink-0 ${s.verify ? (s.verify.ok ? "bg-emerald-400" : "bg-red-500") : "bg-emerald-400"}`} />
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-semibold">
                    Set #{s.id}
                    {s.verify && (
                      <span className={`ml-2 text-[10px] font-medium ${s.verify.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400"}`}>
                        {s.verify.ok ? "✓ YouTube যাচাইকৃত" : "✗ YouTube প্রত্যাখ্যান"}
                      </span>
                    )}
                    {cookieSets.length > 1 && (
                      <button onClick={() => verifySets()} disabled={verifyBusy !== null} className="ml-2 text-[10px] text-muted-foreground hover:text-[var(--brand-acc)] disabled:opacity-50">
                        {verifyBusy === -1 ? "সব যাচাই চলছে…" : "· সব যাচাই"}
                      </button>
                    )}
                  </div>
                  <div className="text-[10px] text-muted-foreground/80 truncate" suppressHydrationWarning>
                    {s.lines} cookies{s.updated ? ` · updated ${new Date(s.updated).toLocaleString()}` : ""}
                    {s.verify && !s.verify.ok ? ` · ${s.verify.message.slice(0, 90)}` : ""}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={verifyBusy !== null}
                  onClick={() => verifySets(s.id)}
                  className="h-7 px-2.5 border-border bg-card/60 hover:bg-secondary"
                >
                  {verifyBusy === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />} যাচাই
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => removeSet(s.id)}
                  className="h-7 px-2.5 border-border bg-card/60 hover:bg-red-100 dark:hover:bg-red-950/40 hover:text-red-700 dark:text-red-300 hover:border-red-300 dark:border-red-900/60"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        <textarea
          value={cookieText}
          onChange={(e) => setCookieText(e.target.value)}
          placeholder="# Netscape HTTP Cookie File …"
          rows={5}
          className="mt-3 w-full rounded-xl border border-border bg-card/70 p-3 font-mono text-[11px] text-foreground/80 placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-[color:var(--brand-acc)]/70"
        />
        <Button
          onClick={addCookieSet}
          disabled={!cookieText.trim() || ckBusy}
          size="sm"
          className="brand-bg font-semibold"
        >
          {ckBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
          Add cookie set
        </Button>
      </section>

      {/* telegram bot */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Telegram bot</h2>
          {tg?.connected && (
            <Badge
              variant="outline"
              className={`ml-auto text-[10px] ${
                tg.running
                  ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400"
                  : "border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 text-amber-600 dark:text-amber-400"
              }`}
            >
              {tg.running ? "running" : "restarting…"}
            </Badge>
          )}
        </div>

        {tg?.connected && (
          <div className="mt-3 space-y-3">
            <div className="rounded-xl border border-border bg-card/40 p-3.5">
              <div className="text-xs font-semibold text-foreground">
                Connected as {tg.username ? `@${tg.username}` : "bot"}
              </div>
              <p className="text-[11px] text-muted-foreground/80 mt-1 leading-relaxed">
                Users send the bot any YouTube link — everything after that is buttons: quality
                (320/256/192/128), playlist track picker, live progress with % · speed · ETA,
                queue (new links while busy are queued), and Cancel anytime. Tracks over 50MB
                arrive as ≤50MB parts — unlimited total size. Server copies auto-delete after send.
              </p>
              {tg.log && (
                <details className="mt-2">
                  <summary className="text-[11px] text-muted-foreground/70 cursor-pointer hover:text-muted-foreground">
                    bot log tail
                  </summary>
                  <pre className="mt-1.5 max-h-32 overflow-auto rounded-lg page-glass p-2 text-[10px] leading-relaxed text-muted-foreground/80 whitespace-pre-wrap">
                    {tg.log}
                  </pre>
                </details>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 space-y-3">
          <p className="text-xs leading-relaxed text-muted-foreground/80">
            {tg?.connected ? (
              <>
                Want a different bot? Paste its token below and hit connect — the running bot is
                replaced instantly, no disconnect needed. If the new token turns out wrong, your
                current bot keeps running untouched.
              </>
            ) : (
              <>
                Download MP3s straight inside Telegram: create a bot with{" "}
                <span className="text-foreground/80">@BotFather</span> (send /newbot, copy the
                token), paste it below and hit connect.
              </>
            )}
          </p>
          <div className="relative">
            <Input
              value={tgToken}
              onChange={(e) => setTgToken(e.target.value)}
              type={showTgToken ? "text" : "password"}
              placeholder="123456789:AAH…"
              className="h-10 pr-10 bg-card/70 border-border font-mono text-xs "
            />
            <button
              type="button"
              onClick={() => setShowTgToken((v) => !v)}
              aria-label={showTgToken ? "Hide token" : "Show token"}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground/70 hover:text-foreground"
            >
              {showTgToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          <p className="text-[11px] text-muted-foreground/60">
            A real token is ~45 characters like <span className="font-mono">1234567890:AAHxxx…</span> —
            tap the eye to compare what you pasted with BotFather, character for character.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={connectBot}
              disabled={!tgToken.trim() || tgBusy}
              size="sm"
              className="brand-bg font-semibold"
            >
              {tgBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bot className="h-4 w-4" />}
              {tg?.connected ? "Connect & replace bot" : "Connect bot"}
            </Button>
            {tg?.connected && (
              <Button
                onClick={disconnectBot}
                disabled={tgBusy}
                size="sm"
                variant="outline"
                className="border-border bg-card/60 hover:bg-red-100 dark:hover:bg-red-950/40 hover:text-red-700 dark:text-red-300 hover:border-red-300 dark:border-red-900/60"
              >
                <Trash2 className="h-4 w-4" /> Disconnect
              </Button>
            )}
          </div>
        </div>
      </section>

      {/* broadcast — message every known bot user; auto-migration on token change */}
      <section className="rounded-2xl border border-border bg-card/50 p-5">
        <div className="flex items-center gap-2">
          <Megaphone className="h-4 w-4 brand-text" />
          <h2 className="text-sm font-semibold">Broadcast / Migration</h2>
          <Badge variant="outline" className="ml-auto text-[10px] border-border bg-card/60 text-muted-foreground">
            {bcUsers === null ? "…" : `${bcUsers} user`}
          </Badge>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
          সব bot user-এর কাছে একটা মেসেজ পাঠান (নোটিশ, ঘোষণা, নতুন ফিচার)। user তালিকা হলো বটে
          অন্তত একবার মেসেজ দিয়েছে এমন সব চ্যাট — বট প্রতিটা interaction-এ তালিকা আপডেট করে।
          <span className="block mt-1">
            বট বদলালে (নতুন token connect) পুরনো বট নিজেই সব user-কে নতুন বটের লিংক পাঠিয়ে দেয় —
            এটাই migration, আলাদা করে কিছু করতে হয় না।
          </span>
        </p>
        <div className="mt-3 space-y-2.5">
          <textarea
            value={bcText}
            onChange={(e) => setBcText(e.target.value.slice(0, 3500))}
            placeholder="যা পাঠাতে চান সেটা লিখুন… (ইমোজি চলবে, সর্বোচ্চ ৩৫০০ অক্ষর)"
            rows={3}
            className="w-full rounded-xl border border-border bg-card/70 p-3 text-xs leading-relaxed outline-none focus:ring-2 focus:ring-ring/40 min-h-[72px] resize-y"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={sendBroadcast} disabled={!bcText.trim() || bcBusy} size="sm" className="brand-bg font-semibold">
              {bcBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Megaphone className="h-4 w-4" />}
              Send to all users
            </Button>
            {bcUsers === 0 && (
              <span className="text-[11px] text-muted-foreground/70">
                এখনো কোনো user নেই — বটে কেউ /start দিলে তালিকায় ঢুকবে।
              </span>
            )}
          </div>
          {bcLast && (
            <p className="text-[11px] text-muted-foreground/70 leading-relaxed">
              Last:{" "}
              {bcLast.kind === "migration"
                ? "migration notice"
                : "broadcast"}{" "}
              · sent {String(bcLast.sent ?? 0)}, failed {String(bcLast.failed ?? 0)}
              {bcLast.finishedAt ? ` · ${new Date(Number(bcLast.finishedAt)).toLocaleString()}` : bcLast.status === "pending" ? " · queued…" : bcLast.status === "sending" ? " · sending…" : ""}
              {bcLast.note ? ` · ${String(bcLast.note).slice(0, 60)}` : ""}
            </p>
          )}
        </div>
      </section>

      {/* password + auto-clean info */}
      <section className="grid sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-border bg-card/50 p-5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 brand-text" />
            <h2 className="text-sm font-semibold">Change password</h2>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
            New password is stored in <span className="font-mono text-muted-foreground">data/admin.json</span>{" "}
            (and synced to .env when writable). Min 4 characters.
          </p>
          <div className="mt-3 space-y-2.5">
            <Input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="New admin password"
              className="h-10 bg-card/70 border-border "
            />
            <Button
              onClick={changePassword}
              disabled={!newPassword.trim() || pwBusy}
              size="sm"
              className="brand-bg font-semibold"
            >
              {pwBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
              Save password
            </Button>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-card/50 p-5">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 brand-text" />
            <h2 className="text-sm font-semibold">Auto-clean</h2>
            <Badge variant="outline" className="ml-auto border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400 text-[10px]">
              always on
            </Badge>
          </div>
          <ul className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-muted-foreground/80">
            <li className="flex gap-1.5"><Clock3 className="h-3 w-3 mt-0.5 shrink-0 text-muted-foreground/70" /> Website downloads: server copy deleted ~60s after serving</li>
            <li className="flex gap-1.5"><Clock3 className="h-3 w-3 mt-0.5 shrink-0 text-muted-foreground/70" /> Bot sends: deleted right after the Telegram upload</li>
            <li className="flex gap-1.5"><Clock3 className="h-3 w-3 mt-0.5 shrink-0 text-muted-foreground/70" /> Safety sweeper: anything older than 30 min goes</li>
          </ul>
        </div>
      </section>

      <GoogleSigninCard />

      <Separator className="bg-secondary" />

      <div className="text-[11px] leading-relaxed text-muted-foreground/70">
        Engine: yt-dlp (JS-challenge solved, 16 parallel fragments) · parallel downloads
        (configurable) · cookie-set auto-switch → direct fallback, with fast retries and
        cancellation. Keep at least one fresh cookie set here for datacenter IPs.
      </div>
    </div>
  );
}


/* ------------------------------------------------------------------ */
/* Google sign-in — login-card button + dashboard configuration        */
/* ------------------------------------------------------------------ */

function GoogleGLogo() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" aria-hidden="true">
      <path fill="#EA4335" d="M12 5.3c1.7 0 3.2.6 4.4 1.7l3.3-3.3C17.7 1.9 15.1.9 12 .9 7.4.9 3.4 3.5 1.5 7.3l3.9 3C6.3 7.7 8.9 5.3 12 5.3z" />
      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.7-2.4 3.6l3.8 2.9c2.2-2.1 3.6-5.1 3.6-8.7z" />
      <path fill="#FBBC05" d="M5.4 14.1a7.2 7.2 0 0 1 0-4.6l-3.9-3a11.9 11.9 0 0 0 0 10.6l3.9-3z" />
      <path fill="#34A853" d="M12 23.1c3 0 5.5-1 7.4-2.7l-3.8-2.9c-1 .7-2.3 1.1-3.6 1.1-3.1 0-5.7-2.4-6.6-5l-3.9 3C3.4 20.5 7.4 23.1 12 23.1z" />
    </svg>
  );
}

function GoogleLoginButton() {
  return (
    <a href="/api/admin/google/start" className="block">
      <Button
        variant="outline"
        className="w-full h-11 font-semibold bg-white text-neutral-800 hover:bg-neutral-100 hover:text-neutral-900 border-neutral-300 dark:bg-white dark:text-neutral-800 dark:hover:bg-neutral-100 gap-2"
      >
        <GoogleGLogo />
        Sign in with Google
      </Button>
    </a>
  );
}

/** Dashboard card: paste the OAuth client id/secret + allow-listed emails. */
function GoogleSigninCard() {
  const [configured, setConfigured] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [secretHint, setSecretHint] = useState("");
  const [emails, setEmails] = useState("");
  const [redirectUri, setRedirectUri] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [gError, setGError] = useState<string | null>(null);

  // Google's callback bounces OAuth problems back as ?google_error=… — show
  // them here, inside the card where the feature lives (the login card stays
  // password-only)
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("google_error");
    if (p) setGError(p);
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    fetch("/api/admin/google")
      .then((r) => r.json())
      .then((d) => {
        setConfigured(!!d?.configured);
        setClientId(d?.clientId ?? "");
        setSecretHint(d?.clientSecretHint ?? "");
        setEmails(Array.isArray(d?.emails) ? d.emails.join(", ") : "");
        setRedirectUri(d?.redirectUri ?? "");
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  const save = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, clientSecret, emails }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? "Save failed");
      toast.success("Google sign-in saved — the admin login card now shows the Google button");
      setClientSecret("");
      load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/google", { method: "DELETE" });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Disable failed");
      toast.success("Google sign-in disabled");
      load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copyUri = async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable */ }
  };

  return (
    <section className="rounded-2xl border border-border bg-card/50 p-5">
      <div className="flex items-center gap-2">
        <LogIn className="h-4 w-4 brand-text" />
        <h2 className="text-sm font-semibold">Google sign-in</h2>
        {loading ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin ml-auto text-muted-foreground" />
        ) : (
          <Badge
            variant="outline"
            className={`ml-auto text-[10px] ${
              configured
                ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-600 dark:text-emerald-400"
                : "border-border bg-secondary/50 text-muted-foreground"
            }`}
          >
            {configured ? "enabled" : "not configured"}
          </Badge>
        )}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground/80">
        Sign in to this admin panel with a Google account instead of the password — a successful
        sign-in grants the SAME full admin access. Setup: create an OAuth client (type “Web
        application”) at <span className="font-mono">console.cloud.google.com</span> → APIs &amp; Services →
        Credentials, register this exact redirect URI there, then paste the client id/secret and the
        admin email(s) below.
      </p>
      {!loading && redirectUri && (
        <div className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-card/70 px-3 py-2">
          <span className="font-mono text-[11px] truncate flex-1" title={redirectUri}>
            Redirect URI: {redirectUri}
          </span>
          <Button variant="ghost" size="sm" onClick={copyUri} className="h-7 px-2 text-xs shrink-0">
            {copied ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      )}
      <div className="mt-3 space-y-2.5">
        <Input
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="Google OAuth Client ID (1234… .apps.googleusercontent.com)"
          className="h-10 bg-card/70 border-border font-mono text-xs"
        />
        <Input
          type="password"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          placeholder={secretHint ? `Client secret (stored: ${secretHint}) — leave empty to keep` : "Google OAuth Client Secret"}
          className="h-10 bg-card/70 border-border font-mono text-xs"
        />
        <Input
          value={emails}
          onChange={(e) => setEmails(e.target.value)}
          placeholder="Allowed emails, comma separated (e.g. you@gmail.com)"
          className="h-10 bg-card/70 border-border"
        />
        <div className="flex gap-2">
          <Button onClick={save} disabled={busy || loading} size="sm" className="brand-bg font-semibold">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
            Save
          </Button>
          {configured && (
            <Button
              onClick={disable}
              disabled={busy}
              size="sm"
              variant="outline"
              className="border-border bg-card/60 hover:text-red-600 dark:hover:text-red-400 gap-1.5"
            >
              <Trash2 className="h-4 w-4" /> Disable
            </Button>
          )}
        </div>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground/70">
        The client secret is stored server-side (data/admin.json, 0600) and never sent back to the
        browser. Anyone NOT on the email list is rejected even with valid Google credentials.
      </p>
      {gError && (
        <p className="mt-3 text-sm font-medium text-red-600 dark:text-red-400 leading-relaxed">
          {gError}
        </p>
      )}
      <div className="mt-4 border-t border-border pt-4">
        <GoogleLoginButton />
        <p className="mt-2 text-[11px] text-muted-foreground/70 leading-relaxed">
          Sign in with Google — only allow-listed admin emails get in, same full access as the password.
        </p>
      </div>
    </section>
  );
}

"use client";
/**
 * DownloadManager — the global "download window" that survives navigation.
 *
 *  - Floating badge button (bottom-left): brand-grad, shows active count; tap
 *    → drawer with progress, Save, cancel, retry.
 *  - DownloadsButton: the same entry point for page headers (index/browse).
 *  - Re-entry popup: finished-but-unsaved downloads greet the user with a
 *    "ready to save" toast (the gesture the browser needs to save the file).
 *  - Listens for `tl-dlm-open` (dispatched by dlm.openManager()).
 *
 * Styling mirrors the site's own vocabulary: brand-grad / brand-shadow
 * accents, rounded-2xl cards, border-border, bg-card/50 + backdrop-blur —
 * same tokens as the watch-view download panel and admin cards.
 *
 * Everything runs client-side; the actual downloads live in the server's
 * engine queue and keep running while the user browses away or closes the tab.
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Download, X, RefreshCcw, Trash2, Save, Loader2, CheckCircle2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import * as dlm from "@/lib/dlm";
import type { DlmItem } from "@/lib/dlm";

function Bar({ it }: { it: DlmItem }) {
  const pct = Math.min(100, Math.max(0, it.pct ?? 0));
  return (
    <div className="mt-2">
      <div className="h-1.5 rounded-full bg-secondary overflow-hidden">
        <div className="h-full brand-bg transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
        <span>
          {it.queuePos != null
            ? `⏳ queue — position #${it.queuePos}`
            : pct > 0
              ? `${Math.round(pct)}%`
              : "starting…"}
        </span>
        <span className="flex gap-2">
          {it.speed && <span>{it.speed}</span>}
          {it.eta && <span>ETA {it.eta}</span>}
        </span>
      </div>
    </div>
  );
}

function Row({ it }: { it: DlmItem }) {
  const [busy, setBusy] = useState(false);
  const modeLabel = it.mode === "video" ? `${it.height}p ${it.container}` : `${it.bitrate}kbps`;
  const saving = it.status === "done" && !!it.save;
  return (
    <div className="rounded-xl border border-border bg-background/40 p-3">
      <div className="flex items-start gap-2">
        <div className="mt-0.5 shrink-0">
          {it.status === "active" && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          {it.status === "done" && !it.save && <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />}
          {saving && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
          {it.status === "failed" && <XCircle className="h-4 w-4 text-red-600 dark:text-red-400" />}
          {it.status === "cancelled" && <XCircle className="h-4 w-4 text-muted-foreground" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold leading-snug line-clamp-2">{it.title}</div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            {it.mode === "video" ? "🎬" : "🎵"} {modeLabel}
            {it.status === "done" && !it.save && (it.saved ? (it.native ? " · ব্রাউজারে পাঠানো ✓" : " · saved ✓") : " · ready — Save চাপলে ফাইল পাবেন")}
            {saving && it.save && (it.save.preparing
              ? " · আবার প্রস্তুত হচ্ছে…"
              : ` · saving${it.save.pct != null ? ` ${Math.round(it.save.pct)}%` : ""}${it.save.mb != null ? ` · ${it.save.mb.toFixed(1)}MB${it.save.totalMb ? ` / ${it.save.totalMb.toFixed(1)}MB` : ""}` : ""}${it.save.mbps != null ? ` · ${it.save.mbps.toFixed(1)} MB/s` : ""}`)}
            {it.status === "failed" && " · failed"}
            {it.status === "cancelled" && " · cancelled"}
          </div>
          {/* live SAVE transfer progress (server → this device) */}
          {saving && it.save && (
            <div className="mt-2">
              <div className="h-1.5 rounded-full bg-secondary overflow-hidden">
                {it.save.preparing || it.save.pct == null ? (
                  <div className="h-full w-1/3 brand-bg animate-pulse rounded-full" />
                ) : (
                  <div className="h-full brand-bg transition-all duration-300" style={{ width: `${Math.min(100, Math.max(2, it.save.pct))}%` }} />
                )}
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {it.save.preparing
                  ? "⏳ ক্যাশে নেই — ইঞ্জিন ফাইলটা আবার বানাচ্ছে, তারপর নিজে থেকেই সেভ হবে"
                  : `ডিভাইসে আসছে… ${[
                      it.save.totalMb != null
                        ? `${it.save.mb.toFixed(1)}/${it.save.totalMb.toFixed(1)}MB`
                        : `${it.save.mb.toFixed(1)}MB`,
                      it.save.totalMb != null
                        ? `${Math.max(0, it.save.totalMb - it.save.mb).toFixed(1)}MB বাকি`
                        : null,
                      it.save.mbps != null ? `${it.save.mbps.toFixed(1)} MB/s` : null,
                    ].filter(Boolean).join(" · ")}`}
              </div>
            </div>
          )}
          {it.status === "active" && <Bar it={it} />}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {it.status === "active" && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-red-600" onClick={() => dlm.cancel(it.key)}>
              Cancel
            </Button>
          )}
          {it.status === "done" && !it.saved && !it.save && (
            <Button
              size="sm"
              className="h-7 px-2.5 text-xs gap-1 brand-grad brand-shadow font-semibold"
              onClick={() => dlm.save(it)}
            >
              <Save className="h-3 w-3" /> Save
            </Button>
          )}
          {it.status === "done" && it.save && (
            <Button size="sm" disabled className="h-7 px-2.5 text-xs gap-1 brand-grad brand-shadow font-semibold opacity-70">
              <Loader2 className="h-3 w-3 animate-spin" /> {it.save.preparing ? "প্রস্তুত হচ্ছে…" : "Saving…"}
            </Button>
          )}
          {it.status === "done" && it.saved && !it.save && (
            <Button variant="outline" size="sm" className="h-7 px-2 text-xs gap-1 border-border bg-card/60" onClick={() => dlm.save(it)}>
              <Save className="h-3 w-3" /> Again
            </Button>
          )}
          {(it.status === "failed" || it.status === "cancelled") && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs gap-1 border-border bg-card/60"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await fetch("/api/download", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(
                      it.mode === "video"
                        ? { videoId: it.videoId, mode: "video", height: it.height, container: it.container, start: true }
                        : { videoId: it.videoId, bitrate: it.bitrate, start: true }
                    ),
                  });
                  // a 4xx/5xx used to register the row as active anyway — it
                  // then sat at "starting…" until the idle-resume gave up
                  if (!res.ok) {
                    const err = await res.json().catch(() => ({}));
                    toast.error(String(err?.hint || err?.error || "Retry failed — try again"));
                    return;
                  }
                  dlm.register({
                    key: it.key,
                    videoId: it.videoId,
                    title: it.title,
                    author: it.author,
                    mode: it.mode,
                    bitrate: it.bitrate,
                    height: it.height,
                    container: it.container,
                  });
                } catch (e) {
                  toast.error((e as Error).message || "Network error — try again");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <RefreshCcw className="h-3 w-3" /> Retry
            </Button>
          )}
          {it.status !== "active" && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground hover:text-red-600" aria-label="Remove from list" onClick={() => dlm.remove(it.key)}>
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** header entry point — icon + live active-count badge */
export function DownloadsButton({ className = "" }: { className?: string }) {
  const [, force] = useState(0);
  useEffect(() => dlm.subscribe(() => force((x) => x + 1)), []);
  const n = dlm.activeCount();
  return (
    <Button
      variant="outline"
      size="sm"
      aria-label="Downloads"
      onClick={() => dlm.openManager()}
      className={`relative border-border bg-card/60 hover:bg-secondary hover:text-foreground gap-1.5 ${className}`}
    >
      <Download className="h-4 w-4" />
      <span className="hidden sm:inline">Downloads</span>
      {n > 0 && (
        <span className="absolute -top-1.5 -right-1.5 h-5 min-w-5 px-1 rounded-full brand-bg text-white text-[10px] font-bold grid place-items-center">
          {n}
        </span>
      )}
    </Button>
  );
}

/** floating badge + drawer — mounted once in _app.tsx */
export default function DownloadManager() {
  const [, force] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => dlm.subscribe(() => force((x) => x + 1)), []);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener("tl-dlm-open", onOpen);
    return () => window.removeEventListener("tl-dlm-open", onOpen);
  }, []);

  // RE-ENTRY POPUP: coming back with finished-but-unsaved downloads → the
  // same "save it now" prompt the old page-held flow used to give
  useEffect(() => {
    const t = setTimeout(() => {
      const ready = dlm.unsavedDone();
      if (ready.length === 0) return;
      toast(ready.length === 1 ? "✅ আপনার download রেডি!" : `✅ ${ready.length}টা download রেডি!`, {
        description: ready.map((i) => i.title.slice(0, 40)).join(" · "),
        action: {
          label: "Save করুন",
          onClick: () => setOpen(true),
        },
        duration: 15_000,
      });
    }, 1200);
    return () => clearTimeout(t);
  }, []);

  const items = dlm.snapshot();
  const active = items.filter((i) => i.status === "active");
  const done = items.filter((i) => i.status === "done");
  const dead = items.filter((i) => i.status === "failed" || i.status === "cancelled");
  const readyCount = done.filter((i) => !i.saved).length;

  return (
    <>
      {/* floating badge — hidden while the drawer is open */}
      {!open && (
        <button
          onClick={() => setOpen(true)}
          aria-label={`Downloads (${active.length} active${readyCount ? `, ${readyCount} ready` : ""})`}
          className={`fixed bottom-5 left-5 z-[60] h-12 w-12 rounded-full brand-grad brand-shadow grid place-items-center text-white transition-transform hover:scale-105 ${active.length || readyCount ? "animate-pulse" : ""}`}
        >
          <Download className="h-5 w-5" />
          {active.length + readyCount > 0 && (
            <span className="absolute -top-1 -right-1 h-6 min-w-6 px-1 rounded-full bg-red-600 text-white text-xs font-bold grid place-items-center border-2 border-background">
              {active.length + readyCount}
            </span>
          )}
        </button>
      )}

      {open && (
        <div className="fixed inset-0 z-[70]">
          <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" onClick={() => setOpen(false)} />
          <div role="dialog" aria-modal="true" aria-label="Downloads" className="absolute bottom-0 left-0 right-0 sm:left-auto sm:right-5 sm:bottom-5 sm:w-[400px] max-h-[75vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-border bg-card/95 shadow-2xl backdrop-blur">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-border/60 bg-card/95 backdrop-blur px-4 py-3">
              <div className="flex items-center gap-2.5 font-bold text-sm">
                <div className="h-7 w-7 rounded-lg brand-grad grid place-items-center brand-shadow">
                  <Download className="h-3.5 w-3.5 text-white" />
                </div>
                Downloads
                {active.length > 0 && <span className="text-[11px] font-semibold text-muted-foreground">({active.length} চলছে)</span>}
              </div>
              <Button variant="ghost" size="sm" className="h-8 w-8 p-0" aria-label="Close" onClick={() => setOpen(false)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="p-3 space-y-3">
              <p className="text-[11px] text-muted-foreground leading-relaxed px-1">
                💡 Download সার্ভারে চলে — এখান থেকে back দিয়ে চলে গেলে বা সাইট বন্ধ করলেও থামবে না।
                Ready হলে ব্রাউজার নিজেই ফাইল নামায়: address bar-এর download icon-এ progress
                দেখুন (iPhone: ফাইল থাকবে Files app → Safari Downloads-এ); ফিরে এসে <b>Save</b> চাপলেও শুরু হবে।
              </p>
              {items.length === 0 && (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  কোনো download নেই — Browse YouTube-এ ভিডিওর ⬇ বাটন বা এখানে লিংক দিয়ে শুরু করুন।
                </div>
              )}
              {active.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground px-1">চলছে</div>
                  {active.map((it) => <Row key={it.key} it={it} />)}
                </div>
              )}
              {done.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground px-1">Ready</div>
                  {done.map((it) => <Row key={it.key} it={it} />)}
                </div>
              )}
              {dead.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground px-1">Failed / cancelled</div>
                  {dead.map((it) => <Row key={it.key} it={it} />)}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

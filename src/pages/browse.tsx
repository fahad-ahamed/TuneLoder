"use client";

/**
 * Browse YouTube — a YouTube-style discovery page for TuneLoad.
 *
 *  - Search + Trending / Music / Gaming feeds via /api/ytbrowse (yt-dlp flat
 *    playlist through the engine's proxy/cookie chain — nothing hardcoded).
 *  - Watch: embedded youtube-nocookie player + the video's REAL download
 *    options (shared /api/formats probe) — audio ladder + every resolution /
 *    container the source actually offers.
 *  - Downloads go through the SAME proven engine endpoints as the front page
 *    (/api/download + /api/progress + /api/cancel), with live progress,
 *    503-busy auto-retry and one-tap cancel.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Youtube,
  Search,
  Loader2,
  Download,
  Music,
  Film,
  Ban,
  CheckCircle2,
  XCircle,
  ChevronLeft,
  Clock3,
  Flame,
  Crown,
  Gamepad2,
  Disc3,
  ArrowLeft,
} from "lucide-react";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import ThemeToggle from "@/components/theme-toggle";
import DownloadSheet, { type SheetTarget } from "@/components/dl-sheet";
import { DownloadsButton } from "@/components/dl-manager";
import * as dlm from "@/lib/dlm";

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

type BrowseItem = {
  videoId: string;
  title: string;
  author: string;
  durationSec?: number;
  views?: number;
  thumb: string;
};

type MediaSpec =
  | { mode: "audio"; bitrate: number }
  | { mode: "video"; height: number; container: "mp4" | "webm" };

type FormatInfo = {
  audio: number[];
  video: Array<{ height: number; exts: string[]; fps?: number; sizeBytes?: number }>;
  containers: string[];
};

type DlState = {
  status: "queued" | "downloading" | "done" | "error" | "sent";
  /** spec this row belongs to — an audio finish must not mark the video done */
  spec?: string;
  ms?: number;
  sizeKB?: number;
  hint?: string;
  enc?: boolean;
  pct?: number;
  speed?: string;
  eta?: string;
  queuePos?: number;
};

type Feed = "trending" | "music" | "gaming" | "classics" | "search";

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function fmtViews(n?: number): string | null {
  if (!n || n < 1) return null;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B views`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M views`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K views`;
  return `${n} views`;
}

function fmtDuration(sec?: number): string | null {
  if (!sec || sec <= 0) return null;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtBytes(n?: number): string | null {
  if (!n || n < 1024) return null;
  if (n >= 1024 * 1024 * 1024) return `~${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `~${Math.round(n / (1024 * 1024))} MB`;
}

function fmtMs(ms?: number): string | null {
  if (!ms) return null;
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function safeName(s: string, fallback: string): string {
  const clean = s
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\p{M} ()\-'.,&]/gu, "")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean || fallback;
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function specKey(videoId: string, spec: MediaSpec): string {
  return spec.mode === "audio" ? `${videoId}:${spec.bitrate}` : `${videoId}:v${spec.height}${spec.container === "webm" ? "w" : ""}`;
}

function specTag(sp: MediaSpec): string {
  return sp.mode === "video" ? `v${sp.height}${sp.container === "webm" ? "w" : "m"}` : `a${sp.bitrate}`;
}
function tagRow(row: DlState, sp: MediaSpec): DlState {
  return { ...row, spec: specTag(sp) };
}

/* ------------------------------------------------------------------ */
/* page                                                                */
/* ------------------------------------------------------------------ */

/** iOS (especially the standalone PWA) has no download-manager UI —
 *  a.download anchors are silently dropped there, so iOS always uses the
 *  in-page save ladder (blob / OPFS + share) regardless of the admin
 *  "native" delivery setting. Native stays for desktop/Android. */
const IS_IOS_DEVICE = typeof navigator !== "undefined" &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
   (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

export default function BrowsePage() {
  const [items, setItems] = useState<BrowseItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeFeed, setActiveFeed] = useState<Feed>("trending");
  const [query, setQuery] = useState("");
  const [searchLabel, setSearchLabel] = useState("");

  // selected video → watch view
  const [selected, setSelected] = useState<BrowseItem | null>(null);
  // download-window (⬇ on every card) + silent revalidation token
  const [sheetItem, setSheetItem] = useState<SheetTarget | null>(null);
  const loadSeq = useRef(0);
  const [formats, setFormats] = useState<FormatInfo | null>(null);
  const [probing, setProbing] = useState(false);
  const [media, setMedia] = useState<"audio" | "video">("audio");
  const [bitrate, setBitrate] = useState(320);
  const [vSpec, setVSpec] = useState<{ height: number; container: "mp4" | "webm" } | null>(null);

  // per-video download state (one at a time on this page keeps the small box happy)
  const [dl, setDl] = useState<Record<string, DlState>>({});
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const waitFlag = useRef<{ stop: boolean } | null>(null); // abandoned watch view kills its poller
  // which video the user is ON — a stale /api/formats probe must not win
  const selRef = useRef<string | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);

  // delivery mode + branding from /api/status (same public endpoint the front page uses)
  const deliveryRef = useRef<"blob" | "native">("blob");
  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((d) => {
        const del = d?.settings?.delivery; // /api/status serves settings (no engine key exists)
        if (del === "native" || del === "blob") deliveryRef.current = del;
        const b = d?.branding ?? d?.settings?.branding;
        if (b?.name) document.title = `${b.name} — Browse YouTube`;
      })
      .catch(() => {});
  }, []);

  useEffect(
    () => () => {
      if (pollRef.current) clearInterval(pollRef.current);
      if (waitFlag.current) waitFlag.current.stop = true;
    },
    []
  );

  /* ---------------- data loading ---------------- */

  const loadFeed = useCallback(async (feed: Feed, q?: string, opts?: { fromPop?: boolean; silent?: boolean; force?: boolean }) => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    selRef.current = null; // leaving the watch view — a stale probe must not patch formats later
    const seq = ++loadSeq.current; // a stale revalidation must not win
    const sk = `tl-browse:${feed}:${(q ?? "").trim().toLowerCase()}`;
    // SPEED: paint the sessionStorage copy instantly on re-entry (zero wait),
    // then revalidate against the server below
    let painted = false;
    if (!opts?.silent && !opts?.force) {
      try {
        const raw = sessionStorage.getItem(sk);
        if (raw) {
          const j = JSON.parse(raw) as { at: number; items: BrowseItem[] };
          if (j.items?.length && Date.now() - j.at < 10 * 60_000) {
            setItems(j.items);
            setLoading(false);
            painted = true; // the instant paint must survive the revalidation setup below
          }
        }
      } catch { /* private mode */ }
    }
    if (!opts?.silent) {
      setLoading(true);
      if (!painted) setItems([]);
      // leaving the watch view — this is what makes the header search work
      // while a video is open (the old bug: results loaded but the video stayed)
      setSelected(null);
      setFormats(null);
    }
    try {
      const res = await fetch("/api/ytbrowse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(feed === "search" ? { q: q ?? query, feed: "search" } : { feed, force: opts?.force === true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new Error(data?.error ?? "Could not load videos (server busy?)");
      if (seq !== loadSeq.current) return; // a newer load superseded this one
      setItems(data.items as BrowseItem[]);
      try { sessionStorage.setItem(sk, JSON.stringify({ at: Date.now(), items: data.items })); } catch { /* noop */ }
      // server served the last-good list (SWR) and is refreshing in the
      // background with the NEXT seed → re-poll once for the fresh list
      if (data.stale && seq === loadSeq.current) {
        setTimeout(() => {
          if (loadSeq.current === seq) void loadFeed(feed, q, { fromPop: true, silent: true });
        }, 3500);
      }
      if (feed === "search" && data.q) setQuery(data.q); // keep the box in sync
      setSearchLabel(feed === "search" ? `Results for “${data.q}”` : feed === "trending" ? "🔥 Trending now" : feed === "music" ? "🎵 Music" : feed === "gaming" ? "🎮 Gaming" : "⭐ All-time classics");
      setActiveFeed(feed);
      window.scrollTo({ top: 0 });
      if (!opts?.fromPop) {
        const u = feed === "search"
          ? `/browse?q=${encodeURIComponent(data.q ?? q ?? "")}`
          : `/browse?feed=${feed}`;
        window.history.pushState({ browse: true }, "", u);
      }
    } catch (e) {
      toast.error((e as Error).message || "Could not load videos");
    } finally {
      setLoading(false);
    }
  }, [query]);

  const onSearch = useCallback((e?: React.FormEvent) => {
    e?.preventDefault();
    const q = query.trim();
    if (!q) return;
    loadFeed("search", q, { force: true }); // Search = always a fresh fetch
    resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [query, loadFeed]);

  /* ---------------- watch view + formats probe ---------------- */

  const openVideo = useCallback((v: BrowseItem, fromPop = false) => {
    if (pollRef.current) clearInterval(pollRef.current);
    selRef.current = v.videoId; // the probe response is checked against this
    setSelected(v);
    setFormats(null);
    setProbing(true);
    setMedia("audio");
    setBitrate(320);
    setVSpec(null);
    setDl((s) => { const n = { ...s }; delete n[v.videoId]; return n; });
    // shareable URL + browser-back returns to the results grid
    if (!fromPop) window.history.pushState({ browse: true }, "", `/browse?v=${v.videoId}`);
    // SPEED: 10-min sessionStorage probe cache — reopening the same video is instant
    const fmtCacheKey = `tl-fmt:${v.videoId}`;
    try {
      const raw = sessionStorage.getItem(fmtCacheKey);
      if (raw) {
        const j = JSON.parse(raw) as { at: number; d: { audioKbps?: number[]; video: { height: number; exts: string[] }[]; containers: string[] } };
        if (j.d && Date.now() - j.at < 10 * 60_000) {
          const info: FormatInfo = { audio: j.d.audioKbps ?? [320, 256, 192, 128], video: j.d.video ?? [], containers: j.d.containers ?? ["mp4"] };
          setFormats(info);
          if (info.audio.length && !info.audio.includes(320)) setBitrate(info.audio[0]);
          const best = info.video[0];
          if (best) {
            const c = (best.exts.includes("mp4") ? "mp4" : (best.exts[0] as "mp4" | "webm" | undefined)) ?? "mp4";
            setVSpec({ height: best.height, container: c });
          }
          setProbing(false);
          window.scrollTo({ top: 0, behavior: "smooth" });
          return;
        }
      }
    } catch { /* private mode */ }
    fetch("/api/formats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId: v.videoId }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d?.ok) throw new Error(d?.error ?? "Format probe failed");
        if (selRef.current !== v.videoId) return; // user moved on — drop the stale probe
        // the API field is audioKbps (same endpoint the front page uses)
        const info: FormatInfo = { audio: d.audioKbps ?? d.audio ?? [320, 256, 192, 128], video: d.video ?? [], containers: d.containers ?? ["mp4"] };
        try { sessionStorage.setItem(fmtCacheKey, JSON.stringify({ at: Date.now(), d: { audioKbps: d.audioKbps, video: info.video, containers: info.containers } })); } catch { /* noop */ }
        setFormats(info);
        // preselect the best audio ladder the source actually offers, else default
        if (info.audio.length && !info.audio.includes(320)) setBitrate(info.audio[0]);
        // preselect the best video option (highest height, mp4 preferred)
        const best = info.video[0];
        if (best) {
          const c = (best.exts.includes("mp4") ? "mp4" : (best.exts[0] as "mp4" | "webm" | undefined)) ?? "mp4";
          setVSpec({ height: best.height, container: c });
        }
      })
      .catch((e) => toast.error((e as Error).message || "Could not list formats — try again"))
      .finally(() => setProbing(false));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  /** deep link / browser-back: rebuild the card from the video id */
  const openById = useCallback(async (videoId: string, fromPop: boolean) => {
    try {
      const res = await fetch("/api/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
      });
      const data = await res.json();
      if (!res.ok || data?.type !== "video") throw new Error(data?.error ?? "Could not open this video");
      openVideo(data.track as BrowseItem, fromPop);
    } catch (e) {
      toast.error((e as Error).message || "Could not open this video");
      window.history.replaceState({}, "", "/browse");
    }
  }, [openVideo]);

  /** render whatever the CURRENT URL says (v= watch · q= search · feed= grid) */
  const applyLocation = useCallback(() => {
    const sp = new URLSearchParams(window.location.search);
    const v = sp.get("v") ?? "";
    const q = sp.get("q");
    const feed = sp.get("feed");
    if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
      openById(v, true);
      return;
    }
    if (q) {
      loadFeed("search", q, { fromPop: true });
      return;
    }
    if (feed === "music" || feed === "gaming" || feed === "trending" || feed === "classics") {
      loadFeed(feed, undefined, { fromPop: true });
      return;
    }
    loadFeed("trending", undefined, { fromPop: true });
  }, [openById, loadFeed]);

  // browser back/forward restores the exact view (grid ↔ search ↔ watch)
  useEffect(() => {
    const onPop = () => applyLocation();
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [applyLocation]);

  useEffect(() => {
    // deferred so the first paint is never blocked and setState doesn't run
    // synchronously inside the effect; the URL decides the first view
    const t = setTimeout(() => applyLocation(), 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** back to the grid: browser history first (restores the last search/feed),
   *  direct deep-links fall back to the default grid */
  const backToResults = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (waitFlag.current) waitFlag.current.stop = true; // the inner 45-min poller must not outlive the view
    selRef.current = null;
    setSelected(null);
    setFormats(null);
    if (window.history.state?.browse) {
      window.history.back(); // popstate → applyLocation restores the list
    } else {
      window.history.replaceState({ browse: true }, "", "/browse");
      applyLocation();
    }
  }, [applyLocation]);

  /* ---------------- the download flow (same engine as the front page) ---------------- */

  const activeSpec: MediaSpec | null = selected
    ? media === "audio"
      ? { mode: "audio", bitrate }
      : vSpec
        ? { mode: "video", height: vSpec.height, container: vSpec.container }
        : null
    : null;

  // a dl row is only visible under the spec it belongs to
  const curTag = activeSpec ? specTag(activeSpec) : "";
  const rowFor = (vid: string): DlState | undefined => {
    const r = dl[vid];
    return r && (!r.spec || !curTag || r.spec === curTag) ? r : undefined;
  };

  const cancel = useCallback(() => {
    if (!selected || !activeSpec) return;
    fetch("/api/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        activeSpec.mode === "video"
          ? { videoId: selected.videoId, mode: "video", height: activeSpec.height, container: activeSpec.container }
          : { videoId: selected.videoId, bitrate: activeSpec.bitrate }
      ),
    }).catch(() => {});
    toast("Cancelling…");
  }, [selected, activeSpec]);

  const startDownload = useCallback(async () => {
    if (!selected || !activeSpec) return;
    const prevRow = rowFor(selected.videoId);
    if (prevRow?.status === "downloading" || prevRow?.status === "queued") return;
    const t0 = performance.now();
    const key = specKey(selected.videoId, activeSpec);
    // global download manager: going back / leaving the site keeps this visible
    dlm.register({
      key,
      videoId: selected.videoId,
      title: selected.title,
      author: selected.author,
      mode: activeSpec.mode,
      bitrate: activeSpec.mode === "audio" ? activeSpec.bitrate : undefined,
      height: activeSpec.mode === "video" ? activeSpec.height : undefined,
      container: activeSpec.mode === "video" ? activeSpec.container : undefined,
    });
    const isVideo = activeSpec.mode === "video";
    const outName = isVideo
      ? `${safeName(selected.title, selected.videoId)} [${activeSpec.height}p].${activeSpec.container}`
      : `${safeName(selected.title, selected.videoId)} [${activeSpec.bitrate}kbps].mp3`;

    const patch = (p: Partial<DlState>) =>
      setDl((s) => ({ ...s, [selected.videoId]: tagRow({ ...s[selected.videoId], ...p, status: "downloading" }, activeSpec) }));

    setDl((s) => ({ ...s, [selected.videoId]: tagRow({ status: "queued" }, activeSpec) }));

    // live progress from the shared engine job
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(() => {
      fetch(`/api/progress?key=${encodeURIComponent(key)}`)
        .then((r) => r.json())
        .then((j) => {
          if (j?.phase === "queued") patch({ queuePos: j.position ?? undefined });
          else if (j?.phase === "downloading" || j?.phase === "encoding" || j?.phase === "starting")
            patch({ enc: j.phase === "encoding", pct: j.pct, speed: j.speed, eta: j.eta, queuePos: undefined });
        })
        .catch(() => {});
    }, 1000);

    try {
      if (deliveryRef.current === "native" && !IS_IOS_DEVICE) {
        // NATIVE delivery — the browser's download manager handles the file.
        // TWO-PHASE (same as the home page): start the job (instant POST),
        // wait until the file is on disk, THEN hand the GET to the download
        // manager — an instant cache-hit stream with no long-held request.
        // The old click-first anchor held one GET through the whole engine
        // run and the tunnel killed it at ~100s TTFB ("Load failed").
        const post = () =>
          fetch("/api/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              isVideo
                ? { videoId: selected.videoId, mode: "video", height: activeSpec.height, container: activeSpec.container, title: selected.title, author: selected.author, start: true }
                : { videoId: selected.videoId, bitrate: activeSpec.bitrate, title: selected.title, author: selected.author, start: true }
            ),
          });
        let res = await post();
        for (let busyTry = 0; res.status === 503 && busyTry < 2; busyTry++) {
          toast.info("Server busy — retrying in 15 seconds…");
          await new Promise((r) => setTimeout(r, 15_000));
          res = await post();
        }
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: "Download failed" }));
          throw new Error(err?.hint || err?.error || "Download failed");
        }
        await new Promise<void>((resolve) => {
          const started = performance.now();
          let idleNative = 0;
          let resumes = 0;
          const flag = { stop: false };
          waitFlag.current = flag;
          const iv = setInterval(() => {
            if (flag.stop) { // user went back — stop the poller, resolve the waiter
              clearInterval(iv);
              if (waitFlag.current === flag) waitFlag.current = null;
              resolve();
              return;
            }
            fetch(`/api/progress?key=${encodeURIComponent(key)}`)
              .then((r) => r.json())
              .then((j) => {
                if (flag.stop) {
                  clearInterval(iv);
                  if (waitFlag.current === flag) waitFlag.current = null;
                  resolve();
                  return;
                }
                if (j?.phase === "done" || j?.delivered) {
                  clearInterval(iv);
                  resolve();
                } else if (j?.phase === "error" || j?.phase === "cancelled") {
                  clearInterval(iv);
                  setDl((s) => ({ ...s, [selected.videoId]: tagRow({ status: "error", hint: "Engine failed — try again" }, activeSpec) }));
                  resolve();
                } else if (j?.phase === "idle") {
                  // engine lost the job (server restart) — resume, don't hang
                  idleNative++;
                  if (idleNative >= 4 && resumes < 2) {
                    resumes++;
                    idleNative = 0;
                    void post();
                  } else if (idleNative >= 10 && resumes >= 2) {
                    clearInterval(iv);
                    setDl((s) => ({ ...s, [selected.videoId]: tagRow({ status: "error", hint: "Server restart — আবার download দিন" }, activeSpec) }));
                    resolve();
                  }
                } else idleNative = 0;
                if (performance.now() - started > 2_700_000) {
                  clearInterval(iv);
                  resolve();
                }
              })
              .catch(() => {});
          }, 1200);
        });
        // the file is on disk now → the GET below is an instant cache-hit
        // stream the download manager takes straight to the device
        const u = new URL("/api/download-file", window.location.origin);
        u.searchParams.set("v", selected.videoId);
        if (isVideo) {
          u.searchParams.set("mode", "video");
          u.searchParams.set("h", String(activeSpec.height));
          u.searchParams.set("c", activeSpec.container);
        } else {
          u.searchParams.set("b", String(activeSpec.bitrate));
        }
        u.searchParams.set("t", selected.title);
        u.searchParams.set("a", selected.author);
        const a = document.createElement("a");
        a.href = u.toString();
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        dlm.markSaved(key); // native delivery = saved by the browser
        setDl((s) => ({ ...s, [selected.videoId]: tagRow({ status: "sent", ms: Math.round(performance.now() - t0) }, activeSpec) }));
        return;
      }

      // BLOB delivery — two-phase: start (instant POST) → poll progress →
      // fetch the finished file from the GET endpoint (cache hit → short
      // stream). No request is held during the engine run, so the tunnel's
      // ~100s TTFB ceiling can never kill it ("Load failed").
      const post = () =>
        fetch("/api/download", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            isVideo
              ? { videoId: selected.videoId, mode: "video", height: activeSpec.height, container: activeSpec.container, title: selected.title, author: selected.author, start: true }
              : { videoId: selected.videoId, bitrate: activeSpec.bitrate, title: selected.title, author: selected.author, start: true }
          ),
        });
      let res = await post();
      for (let busyTry = 0; res.status === 503 && busyTry < 2; busyTry++) {
        toast.info("Server busy — retrying in 15 seconds…");
        await new Promise((r) => setTimeout(r, 15_000));
        res = await post();
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Download failed" }));
        throw new Error(err?.cancelled ? "Cancelled" : err?.hint || err?.error || "Download failed");
      }
      const verdict = await new Promise<string>((resolve) => {
        const t0w = performance.now();
        let idleN = 0;
        let resumes = 0;
        const flag = { stop: false };
        waitFlag.current = flag;
        const iv = setInterval(() => {
          if (flag.stop) {
            clearInterval(iv);
            if (waitFlag.current === flag) waitFlag.current = null;
            resolve("cancelled");
            return;
          }
          fetch(`/api/progress?key=${encodeURIComponent(key)}`)
            .then((r) => r.json())
            .then((j) => {
              if (flag.stop) {
                clearInterval(iv);
                if (waitFlag.current === flag) waitFlag.current = null;
                resolve("cancelled");
                return;
              }
              if (j?.phase === "done" || j?.phase === "error" || j?.phase === "cancelled") {
                clearInterval(iv);
                resolve(j.phase);
              } else if (j?.phase === "idle") {
                // engine lost the job (server restart) — resume, don't hang
                idleN++;
                if (idleN >= 4 && resumes < 2) {
                  resumes++;
                  idleN = 0;
                  void post();
                } else if (idleN >= 10 && resumes >= 2) {
                  clearInterval(iv);
                  resolve("error");
                }
              } else idleN = 0;
              if (performance.now() - t0w > 2_700_000) {
                clearInterval(iv);
                resolve("error");
              }
            })
            .catch(() => {});
        }, 1200);
      });
      if (verdict !== "done") throw new Error(verdict === "cancelled" ? "Cancelled" : "Download failed — try again");
      const fu = new URL("/api/download-file", window.location.origin);
      fu.searchParams.set("v", selected.videoId);
      if (isVideo) {
        fu.searchParams.set("mode", "video");
        fu.searchParams.set("h", String(activeSpec.height));
        fu.searchParams.set("c", activeSpec.container);
      } else {
        fu.searchParams.set("b", String(activeSpec.bitrate));
      }
      fu.searchParams.set("t", selected.title);
      fu.searchParams.set("a", selected.author);
      const fres = await fetch(fu.toString());
      if (!fres.ok) {
        const err = await fres.json().catch(() => ({ error: "Download failed" }));
        throw new Error(err?.hint || err?.error || "Download failed");
      }
      // passthrough delivers the original m4a — save it with an honest name
      const srcM4a = (fres.headers.get("content-type") ?? "").includes("audio/mp4");
      const blob = await fres.blob();
      saveBlob(blob, srcM4a ? `${safeName(selected.title, selected.videoId)} [source m4a].m4a` : outName);
      setDl((s) => ({
        ...s,
        [selected.videoId]: tagRow({ status: "done", ms: Math.round(performance.now() - t0), sizeKB: Math.round(blob.size / 1024) }, activeSpec),
      }));
      dlm.markSaved(key); // page flow saved it — the manager must not double-save
      toast.success("Saved — check your downloads");
    } catch (e) {
      const msg = (e as Error).message;
      setDl((s) => ({ ...s, [selected.videoId]: tagRow({ status: "error", hint: msg, ms: Math.round(performance.now() - t0) }, activeSpec) }));
      toast.error(msg === "Cancelled" ? "Cancelled" : msg || "Download failed");
    } finally {
      if (pollRef.current) clearInterval(pollRef.current);
    }
  }, [selected, activeSpec, dl]);

  /* ---------------- render ---------------- */

  const dlState = selected ? rowFor(selected.videoId) : undefined;

  return (
    <div className="min-h-screen flex flex-col page-bg text-foreground">
      {/* ambient glow */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 -translate-x-1/2 h-[420px] w-[680px] rounded-full brand-tint blur-[120px]" />
        <div className="absolute bottom-0 right-0 h-[300px] w-[400px] rounded-full brand-tint-weak blur-[110px]" />
      </div>

      {/* header */}
      <header className="sticky top-0 z-20 border-b border-border/60 page-glass">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 h-16 flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2.5 shrink-0" aria-label="Back to TuneLoad">
            <div className="h-9 w-9 rounded-xl brand-grad grid place-items-center brand-shadow">
              <Youtube className="h-5 w-5 text-white" />
            </div>
            <div className="leading-tight hidden sm:block">
              <div className="font-bold tracking-tight text-[17px]">Browse YouTube</div>
              <div className="text-[11px] text-muted-foreground/80 font-medium">Search · Watch · Download</div>
            </div>
          </Link>
          <form onSubmit={onSearch} className="flex-1 flex gap-2 max-w-2xl mx-auto">
            <div className="relative flex-1">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/70" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search YouTube — songs, artists, tutorials…"
                className="h-10 pl-10 pr-4 bg-card/80 border-border brand-focus rounded-xl"
              />
            </div>
            <Button type="submit" disabled={!query.trim() || loading} className="h-10 px-4 brand-grad brand-shadow font-semibold">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              <span className="hidden sm:inline ml-1.5">Search</span>
            </Button>
          </form>
          <div className="flex items-center gap-2 shrink-0">
            <DownloadsButton />
            <Link href="/" className="hidden md:inline-flex" aria-label="Back to TuneLoad">
              <Button variant="outline" size="sm" className="border-border bg-card/60 hover:bg-secondary hover:text-foreground gap-1.5">
                <ArrowLeft className="h-4 w-4" /> <span className="hidden lg:inline">TuneLoad</span>
              </Button>
            </Link>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="relative z-10 flex-1 mx-auto w-full max-w-7xl px-4 sm:px-6 pb-24">
        {selected ? (
          <>
            {/* ============ WATCH VIEW ============ */}
            <div className="pt-6">
              <Button variant="ghost" size="sm" onClick={backToResults} className="gap-1.5 text-muted-foreground hover:text-foreground">
                <ChevronLeft className="h-4 w-4" /> Back to results
              </Button>

              <div className="mt-3 grid lg:grid-cols-[minmax(0,1fr)_360px] gap-6 items-start">
                {/* player + info */}
                <div className="min-w-0">
                  <div className="rounded-2xl overflow-hidden border border-border bg-black/80 aspect-video">
                    <iframe
                      key={selected.videoId}
                      src={`https://www.youtube-nocookie.com/embed/${selected.videoId}?autoplay=1&rel=0`}
                      title={selected.title}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                      allowFullScreen
                      className="w-full h-full"
                    />
                  </div>
                  <h1 className="mt-4 text-lg sm:text-xl font-bold tracking-tight leading-snug">{selected.title}</h1>
                  <div className="mt-2 flex items-center gap-3 text-sm text-muted-foreground">
                    <span className="font-medium text-foreground/90">{selected.author}</span>
                    {fmtViews(selected.views) && <span>· {fmtViews(selected.views)}</span>}
                    {fmtDuration(selected.durationSec) && (
                      <span className="inline-flex items-center gap-1"><Clock3 className="h-3.5 w-3.5" /> {fmtDuration(selected.durationSec)}</span>
                    )}
                  </div>
                </div>

                {/* download panel */}
                <aside className="rounded-2xl border border-border bg-card/50 p-5 backdrop-blur lg:sticky lg:top-20">
                  <div className="flex items-center gap-2">
                    <div className="h-8 w-8 rounded-lg brand-grad grid place-items-center brand-shadow">
                      <Download className="h-4 w-4 text-white" />
                    </div>
                    <div className="font-semibold">Download this video</div>
                  </div>

                  {/* mode toggle */}
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <Button
                      variant={media === "audio" ? "default" : "outline"}
                      size="sm"
                      onClick={() => setMedia("audio")}
                      className={media === "audio" ? "brand-grad brand-shadow font-semibold" : "border-border bg-card/60"}
                    >
                      <Music className="h-4 w-4 mr-1.5" /> Music (MP3)
                    </Button>
                    <Button
                      variant={media === "video" ? "default" : "outline"}
                      size="sm"
                      onClick={() => setMedia("video")}
                      className={media === "video" ? "brand-grad brand-shadow font-semibold" : "border-border bg-card/60"}
                    >
                      <Film className="h-4 w-4 mr-1.5" /> Video
                    </Button>
                  </div>

                  {/* options */}
                  <div className="mt-4">
                    {probing ? (
                      <div className="flex items-center gap-2 text-sm text-muted-foreground py-2">
                        <Loader2 className="h-4 w-4 animate-spin" /> Reading the real formats…
                      </div>
                    ) : media === "audio" ? (
                      <>
                        <div className="text-xs font-medium text-muted-foreground mb-2">MP3 quality</div>
                        <div className="flex flex-wrap gap-2">
                          {(formats?.audio?.length ? [...formats.audio].sort((a, b) => b - a) : [320, 256, 192, 128]).map((b) => (
                            <button
                              key={b}
                              onClick={() => setBitrate(b)}
                              className={`px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors ${
                                bitrate === b
                                  ? "brand-grad brand-shadow text-white border-transparent"
                                  : "border-border bg-card/60 hover:bg-secondary text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {b} kbps
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (formats?.video?.length ?? 0) > 0 ? (
                      <>
                        <div className="text-xs font-medium text-muted-foreground mb-2">Resolution (real options from the source)</div>
                        <div className="flex flex-wrap gap-2">
                          {formats!.video.map((v) => (
                            <button
                              key={v.height}
                              onClick={() => setVSpec((s) => ({ height: v.height, container: s?.container && v.exts.includes(s.container) ? s.container : (v.exts.includes("mp4") ? "mp4" : v.exts[0] as "mp4" | "webm") }))}
                              className={`px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors ${
                                vSpec?.height === v.height
                                  ? "brand-grad brand-shadow text-white border-transparent"
                                  : "border-border bg-card/60 hover:bg-secondary text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {v.height}p{v.fps && v.fps > 30 ? ` ${v.fps}` : ""}
                            </button>
                          ))}
                        </div>
                        {(formats!.containers.length > 1) && (
                          <>
                            <div className="text-xs font-medium text-muted-foreground mt-3 mb-2">Container</div>
                            <div className="flex flex-wrap gap-2">
                              {formats!.containers.map((c) => (
                                <button
                                  key={c}
                                  onClick={() => setVSpec((s) => ({ height: s?.height ?? formats!.video[0].height, container: c as "mp4" | "webm" }))}
                                  className={`px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors uppercase ${
                                    vSpec?.container === c
                                      ? "brand-grad brand-shadow text-white border-transparent"
                                      : "border-border bg-card/60 hover:bg-secondary text-muted-foreground hover:text-foreground"
                                  }`}
                                >
                                  {c}
                                </button>
                              ))}
                            </div>
                          </>
                        )}
                        {(() => {
                          const opt = formats!.video.find((x) => x.height === vSpec?.height);
                          const sz = fmtBytes(opt?.sizeBytes);
                          return sz ? <div className="mt-3 text-xs text-muted-foreground">Estimated size at {vSpec?.height}p: <span className="font-semibold text-foreground">{sz}</span></div> : null;
                        })()}
                      </>
                    ) : (
                      <div className="text-sm text-muted-foreground py-2">
                        No video streams available for this video — try Music (MP3) instead.
                      </div>
                    )}
                  </div>

                  {/* action + progress */}
                  <div className="mt-5">
                    {dlState && (dlState.status === "downloading" || dlState.status === "queued") ? (
                      <div className="rounded-xl border border-border bg-card/60 p-3">
                        <div className="flex items-center justify-between text-sm">
                          <span className="font-semibold">
                            {dlState.queuePos ? `⏳ Queue #${dlState.queuePos}` : dlState.enc ? "Encoding…" : "Downloading…"}
                          </span>
                          <button onClick={cancel} className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 hover:underline font-medium">
                            <Ban className="h-3.5 w-3.5" /> Cancel
                          </button>
                        </div>
                        {typeof dlState.pct === "number" && (
                          <div className="mt-2 h-2 rounded-full bg-secondary overflow-hidden">
                            <div className="h-full brand-grad transition-all" style={{ width: `${Math.min(100, Math.max(2, dlState.pct))}%` }} />
                          </div>
                        )}
                        <div className="mt-1.5 text-xs text-muted-foreground flex gap-3">
                          {typeof dlState.pct === "number" && <span>{Math.round(dlState.pct)}%</span>}
                          {dlState.speed && <span>{dlState.speed}</span>}
                          {dlState.eta && <span>ETA {dlState.eta}</span>}
                        </div>
                      </div>
                    ) : (
                      <Button
                        onClick={startDownload}
                        disabled={!activeSpec || (media === "video" && !vSpec)}
                        className="w-full h-11 font-semibold brand-grad brand-shadow"
                      >
                        <Download className="h-4 w-4" />
                        <span className="ml-1.5">
                          {activeSpec
                            ? `Download ${activeSpec.mode === "audio" ? `${activeSpec.bitrate} kbps MP3` : `${activeSpec.height}p ${activeSpec.container.toUpperCase()}`}`
                            : "Pick a quality"}
                        </span>
                      </Button>
                    )}

                    {dlState?.status === "done" && (
                      <div className="mt-3 flex items-center gap-2 text-sm font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-4 w-4" /> Saved to your device{fmtMs(dlState.ms) ? ` in ${fmtMs(dlState.ms)}` : ""}{dlState.sizeKB ? ` · ${dlState.sizeKB > 1024 ? `${(dlState.sizeKB / 1024).toFixed(1)} MB` : `${dlState.sizeKB} KB`}` : ""}
                      </div>
                    )}
                    {dlState?.status === "sent" && (
                      <div className="mt-3 flex items-center gap-2 text-sm font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-4 w-4" /> Handed to your browser's download manager
                      </div>
                    )}
                    {dlState?.status === "error" && (
                      <div className="mt-3 flex items-start gap-2 text-sm font-medium text-red-600 dark:text-red-400">
                        <XCircle className="h-4 w-4 mt-0.5 shrink-0" /> <span>{dlState.hint || "Download failed — try again"}</span>
                      </div>
                    )}
                    <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground/70">
                      MP3 keeps ID3 tags + cover art. Video files are merged with ffmpeg (A/V in sync). Big files may take a minute — progress shows here.
                    </p>
                  </div>
                </aside>
              </div>
            </div>
          </>
        ) : (
          <>
            {/* ============ FEED CHIPS ============ */}
            <div className="pt-6 flex flex-wrap items-center gap-2" ref={resultsRef}>
              {([
                { id: "trending", label: "Trending", icon: Flame },
                { id: "music", label: "Music", icon: Disc3 },
                { id: "gaming", label: "Gaming", icon: Gamepad2 },
                { id: "classics", label: "Classics", icon: Crown },
              ] as const).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => loadFeed(id)}
                  disabled={loading}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-sm font-semibold border transition-colors ${
                    activeFeed === id && !loading
                      ? "brand-grad brand-shadow text-white border-transparent"
                      : "border-border bg-card/60 hover:bg-secondary text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon className="h-4 w-4" /> {label}
                </button>
              ))}
              {searchLabel && (
                <Badge variant="outline" className="ml-1 border-border bg-card/60 text-muted-foreground font-medium">
                  {searchLabel}
                </Badge>
              )}
            </div>

            {/* ============ GRID ============ */}
            <div className="mt-5 grid gap-x-4 gap-y-7 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {loading
                ? Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="animate-pulse">
                      <div className="aspect-video rounded-xl bg-secondary/70" />
                      <div className="mt-3 h-4 rounded bg-secondary/70 w-11/12" />
                      <div className="mt-2 h-3.5 rounded bg-secondary/60 w-2/3" />
                    </div>
                  ))
                : items.map((v) => (
                    <div key={v.videoId} className="group text-left relative rounded-xl">
                      <button
                        onClick={() => openVideo(v)}
                        className="block w-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                      <div className="relative aspect-video rounded-xl overflow-hidden border border-border bg-secondary/40">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={v.thumb}
                          alt={v.title}
                          loading="lazy"
                          className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300"
                        />
                        {fmtDuration(v.durationSec) && (
                          <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/80 text-white text-[11px] font-semibold px-1.5 py-0.5">
                            {fmtDuration(v.durationSec)}
                          </span>
                        )}
                        <span className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity bg-black/25">
                          <span className="h-11 w-11 rounded-full bg-red-600 grid place-items-center shadow-lg">
                            <Youtube className="h-6 w-6 text-white" />
                          </span>
                        </span>
                      </div>
                      <div className="mt-3 font-semibold text-sm leading-snug line-clamp-2 group-hover:underline decoration-1 underline-offset-2">
                        {v.title}
                      </div>
                      <div className="mt-1 text-[13px] text-muted-foreground flex items-center gap-1.5 flex-wrap">
                        <span className="truncate max-w-full">{v.author}</span>
                        {fmtViews(v.views) && <span>· {fmtViews(v.views)}</span>}
                      </div>
                      </button>
                      {/* quick download — opens the download window; the job runs
                          server-side and survives navigation (PWA-friendly) */}
                      <button
                        onClick={(e) => { e.stopPropagation(); setSheetItem({ videoId: v.videoId, title: v.title, author: v.author, thumb: v.thumb }); }}
                        aria-label={`Download ${v.title}`}
                        className="absolute top-2 right-2 z-10 h-9 w-9 rounded-full bg-black/75 text-white grid place-items-center border border-white/25 backdrop-blur-sm opacity-100 transition-all hover:brand-bg hover:border-transparent hover:scale-110 md:opacity-0 md:group-hover:opacity-100 shadow-lg"
                      >
                        <Download className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
            </div>

            {!loading && items.length === 0 && (
              <div className="py-20 text-center text-muted-foreground">
                No videos found — try another search or come back in a minute.
              </div>
            )}
          </>
        )}
      </main>

      {/* download window (video-card ⬇) */}
      <DownloadSheet target={sheetItem} onClose={() => setSheetItem(null)} />

      {/* footer */}
      <footer className="relative z-10 border-t border-border/60 page-glass">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 h-14 flex items-center justify-between text-xs text-muted-foreground/70">
          <Link href="/" className="hover:text-foreground font-medium">← back to TuneLoad</Link>
          <span>Search & watch on YouTube · download music & video through TuneLoad's engine</span>
        </div>
      </footer>
    </div>
  );
}

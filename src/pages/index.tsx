"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Music4,
  Link2,
  ClipboardPaste,
  Loader2,
  Download,
  CheckCircle2,
  XCircle,
  ShieldCheck,
  ListMusic,
  Clock3,
  RotateCcw,
  Settings2,
  FileArchive,
  FolderUp,
  Rows3,
  Ban,
  Send,
  Film,
  Music,
  Youtube,
} from "lucide-react";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { DownloadsButton } from "@/components/dl-manager";
import * as dlm from "@/lib/dlm";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import ThemeToggle from "@/components/theme-toggle";

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

type Track = {
  videoId: string;
  title: string;
  author: string;
  thumbnail: string;
  duration?: string;
  /** Spotify links: the title of the YouTube video the engine actually matched */
  ytTitle?: string;
};

type Info =
  | { type: "video"; track: Track }
  | { type: "playlist"; playlistId: string; title: string; author: string; trackCount: number; tracks: Track[] };

type DlState = {
  status: "queued" | "downloading" | "done" | "error" | "sent";
  /** which spec this row belongs to (`a320` / `v720m`) — a finished AUDIO must
   *  never make the VIDEO button (or another quality's) show "Downloaded" */
  spec?: string;
  ms?: number;
  sizeKB?: number;
  hint?: string;
  /** server is re-encoding the finished download to MP3 (shows "Encoding…") */
  enc?: boolean;
  pct?: number;
  speed?: string;
  eta?: string;
  /** waiting for a free engine slot behind other users' jobs → "Queue #N" */
  queuePos?: number;
  /** server streamed the whole response → "Sent to your browser ✓" */
  delivered?: boolean;
};

type PlaylistDelivery = "zip" | "folder" | "separate";

type BatchView = {
  id: string;
  status: "prepared" | "running" | "complete" | "cancelled" | "abandoned";
  delivered: boolean;
  zipBytes?: number;
  zipFileName?: string;
  items: Array<{
    videoId: string;
    index: number;
    status: "queued" | "running" | "done" | "failed" | "skipped";
    pct?: number;
    speed?: string;
    eta?: string;
    sizeBytes?: number;
    error?: string;
  }>;
};

const BITRATES = [320, 256, 192, 128] as const;

/* ---------------- video mode: dynamic format info ---------------- */

type VideoFormatOption = {
  height: number;
  exts: string[];
  fps?: number;
  sizeBytes?: number;
};

/** what /api/formats returned — every option was SEEN in the source's real
 *  format list (nothing hardcoded; unavailable qualities never appear) */
type FormatInfo = {
  videoId: string;
  title?: string;
  durationSec?: number;
  audioKbps: number[];
  bestAudio?: { kbps?: number; ext: string };
  video: VideoFormatOption[];
  containers: string[];
};

/** one download request shape — the single audio/video difference */
type MediaSpec =
  | { mode: "audio"; bitrate: number }
  | { mode: "video"; height: number; container: "mp4" | "webm" };

function specTag(sp: MediaSpec): string {
  return sp.mode === "video" ? `v${sp.height}${sp.container === "webm" ? "w" : "m"}` : `a${sp.bitrate}`;
}
function tagRow(row: DlState, sp: MediaSpec): DlState {
  return { ...row, spec: specTag(sp) };
}

/* Spotify quality tiers — shown in place of the YT bitrate chips when a
   Spotify link is analyzed. The download itself still runs through the same
   YT engine at the nearest available bitrate (engine: value below). */
const SPOTIFY_TIERS = [
  { kbps: 320, engine: 320, label: "Very High" },
  { kbps: 160, engine: 192, label: "High" },
  { kbps: 96, engine: 96, label: "Normal" },
  { kbps: 24, engine: 64, label: "Low" },
] as const;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function safeName(s: string) {
  const clean = s
    .normalize("NFKD")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean || "audio";
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** guaranteed navigation download — call INSIDE the user's click handler */
function navigateDownload(href: string, fileName?: string) {
  const a = document.createElement("a");
  a.href = href;
  if (fileName) a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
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

export default function Home() {
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState<Info | null>(null);
  const [bitrate, setBitrate] = useState<number>(320);
  // download mode: 🎵 audio (MP3, classic flow) | 🎬 video (merged MP4/WebM)
  const [media, setMedia] = useState<"audio" | "video">("audio");
  const [height, setHeight] = useState<number>(720);
  const [vcontainer, setVcontainer] = useState<"mp4" | "webm">("mp4");
  // dynamic format info for the analyzed source (null until the probe lands) —
  // chips render from this, so only qualities the source actually has show up
  const [fmt, setFmt] = useState<FormatInfo | null>(null);
  const [fmtLoading, setFmtLoading] = useState(false);
  // current analysis came from a Spotify link → quality row shows Spotify tiers
  const [spotifySource, setSpotifySource] = useState(false);
  const [dl, setDl] = useState<Record<string, DlState>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchRunning, setBatchRunning] = useState(false);
  const [batch, setBatch] = useState<{ done: number; total: number; failed: number } | null>(null);
  const [retryTracks, setRetryTracks] = useState<Track[]>([]);
  const [maxConc, setMaxConc] = useState(2);
  const [engine, setEngine] = useState<{
    delivery: "blob" | "native";
    autoPrefetch: boolean;
    playlistDelivery: "zip" | "separate";
  }>({ delivery: "blob", autoPrefetch: false, playlistDelivery: "zip" });

  // playlist delivery: ZIP (default) | Save to folder (desktop Chromium) | separate MP3s
  const [plDelivery, setPlDelivery] = useState<PlaylistDelivery>("zip");
  // hydration-safe: SSR renders false, the real answer lands after mount (a
  // render-time `typeof window` check differs between server and client)
  const [folderPickerAvailable, setFolderPickerAvailable] = useState(false);
  useEffect(() => setFolderPickerAvailable("showDirectoryPicker" in window), []);

  // ZIP batch state
  const [preparedId, setPreparedId] = useState<string | null>(null);
  const [zipRun, setZipRun] = useState<BatchView | null>(null);
  const zipPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const plSeededRef = useRef(false); // server default applied ONCE, not every poll
  const zipIdRef = useRef<string | null>(null);

  // header Telegram bot link (username comes from the bot config via /api/status)
  const [tgUsername, setTgUsername] = useState<string | null>(null);
  // a complete single-video link renders its card instantly — the thumbnail
  // needs no API call, so feedback is 0ms (derived, no state race)
  const urlVideoId = useMemo(() => {
    const m = url.trim().match(/(?:v=|youtu\.be\/|shorts\/|\/live\/|\/embed\/)([\w-]{11})/);
    return m && !/[?&]list=/.test(url.trim()) ? m[1] : null;
  }, [url]);

  const inputRef = useRef<HTMLInputElement>(null);
  const prefetched = useRef<Set<string>>(new Set());
  const pfPlaylistKey = useRef<string | null>(null);
  const autoOpened = useRef(false);
  // request token: only the LATEST analyze() may touch state (a stale
  // /api/info response used to overwrite a newer link's results)
  const analyzeSeq = useRef(0);
  // which selection the prepared ZIP batch belongs to (clicking ZIP within
  // the 600ms prepare debounce used to download the PREVIOUS selection)
  const preparedSig = useRef("");

  // one-tap full-file handoff from the bot: /?url=<link> opens the site with
  // the link already analyzed (the bot sends this for >50MB files that arrive
  // as Telegram parts — the website has no size cap)
  useEffect(() => {
    if (autoOpened.current) return;
    autoOpened.current = true;
    const q = new URLSearchParams(window.location.search).get("url");
    if (q && q.length > 8) {
      setUrl(q);
      lastAutoRef.current = q; // otherwise the 300ms auto-analyze re-runs the same link
      void analyze(q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* client download pool: keeps the browser from hammering the server —
     capped by the ADMIN's engine concurrency (the old code hardcoded 2) */
  const pool = useRef<{ queued: Array<() => void>; running: number }>({ queued: [], running: 0 });

  // server-tuned concurrency + settings
  useEffect(() => {
    const load = () =>
      fetch("/api/status")
        .then((r) => r.json())
        .then((d) => {
          if (d?.maxConcurrency) setMaxConc(Math.max(1, Math.min(8, d.maxConcurrency)));
          if (d?.tgUsername) setTgUsername(String(d.tgUsername));
          if (d?.settings) {
            setEngine({
              delivery: d.settings.delivery === "native" ? "native" : "blob",
              autoPrefetch: !!d.settings.autoPrefetchPlaylist,
              playlistDelivery: d.settings.playlistDelivery === "separate" ? "separate" : "zip",
            });
            // server default ONCE — re-applying it on every 20s poll overwrote
            // a user who had just picked "One ZIP file" (mid-selection flips)
            if (!plSeededRef.current) {
              plSeededRef.current = true;
              if (d.settings.playlistDelivery === "separate") setPlDelivery("separate");
            }
          }
        })
        .catch(() => {});
    load();
    // the admin can raise/lower the engine concurrency any time — the page's
    // client-side pool must follow WITHOUT a reload (a stale value here was
    // why "panel-এ 4 দিলেও ব্রাউজার ৩টাই চালাত")
    const iv = setInterval(load, 20_000);
    return () => clearInterval(iv);
  }, []);

  const tracks: Track[] = useMemo(() => {
    if (!info) return [];
    return info.type === "video" ? [info.track] : info.tracks;
  }, [info]);

  useEffect(() => {
    setSelected(new Set(tracks.map((t) => t.videoId)));
    setRetryTracks([]);
  }, [info]);

  /* ---------------- DYNAMIC FORMATS: probe what the source really has ------- */

  const fmtKeyRef = useRef<string | null>(null);
  const fetchFormats = useCallback((videoId: string) => {
    if (fmtKeyRef.current === videoId) return;
    fmtKeyRef.current = videoId;
    setFmtLoading(true);
    fetch("/api/formats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        setFmt(d?.ok && d.videoId === videoId ? (d as FormatInfo) : null);
      })
      .catch(() => setFmt(null))
      .finally(() => setFmtLoading(false));
  }, []);

  useEffect(() => {
    fmtKeyRef.current = null;
    setFmt(null);
    // single video → its own formats · playlist → the first track's formats as
    // the representative set (per-track heights vary slightly; the engine
    // falls back DOWN the ladder ≤H per track, so a chip never dead-ends)
    if (spotifySource || !info) return;
    if (info.type === "video") fetchFormats(info.track.videoId);
    else if (info.tracks[0]) fetchFormats(info.tracks[0].videoId);
  }, [info, spotifySource, fetchFormats]);

  // SPEED: video warm-up — the moment Video mode is active for a single video
  // (or the user taps a different resolution/container), start one background
  // engine job for that exact spec; the download click then lands on the cache
  // in ~1-2s instead of a fresh 10-60s download. Skipped for long videos (>15
  // min) to avoid pre-downloading giant files nobody asked for.
  const vidPrefetched = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (media !== "video" || spotifySource || info?.type !== "video") return;
    if (fmt?.durationSec != null && fmt.durationSec > 900) return;
    const videoId = info.track.videoId;
    const k = `${videoId}:${height}:${vcontainer}`;
    if (vidPrefetched.current.has(k)) return;
    vidPrefetched.current.add(k);
    fetch("/api/prefetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId, mode: "video", height, container: vcontainer }),
    }).catch(() => {});
  }, [media, info, spotifySource, height, vcontainer, fmt]);

  // keep the picked video resolution/container INSIDE what the source offers —
  // a 4K-only source never leaves 2160p, a 360p-max source never leaves 360p
  useEffect(() => {
    if (media !== "video" || !fmt?.video?.length) return;
    const heights = fmt.video.map((v) => v.height);
    if (!heights.includes(height)) {
      const below = heights.filter((h) => h <= height);
      setHeight(below.length ? Math.max(...below) : Math.min(...heights));
    }
    if (fmt.containers?.length && !fmt.containers.includes(vcontainer)) {
      setVcontainer(fmt.containers[0] === "webm" ? "webm" : "mp4");
    }
  }, [fmt, media]); // eslint-disable-line react-hooks/exhaustive-deps

  // current download spec — the one audio/video difference everywhere below
  const spec: MediaSpec = useMemo(
    () =>
      media === "video"
        ? { mode: "video", height, container: vcontainer }
        : { mode: "audio", bitrate },
    [media, height, vcontainer, bitrate]
  );

  // a dl row is only visible under the spec it was downloaded for
  const curTag = specTag(spec);
  const rowFor = (vid: string): DlState | undefined => {
    const r = dl[vid];
    return r && (!r.spec || r.spec === curTag) ? r : undefined;
  };

  // audio chips: the classic ladder + whatever audio bitrates the format probe
  // actually found in the source (Spotify keeps its fixed tiers, untouched)
  const audioOptions = useMemo(() => {
    if (spotifySource) {
      return SPOTIFY_TIERS.map((t) => ({ key: `sp${t.kbps}`, val: t.engine, text: `${t.kbps} kbps · ${t.label}` }));
    }
    const set = new Set<number>(BITRATES);
    for (const k of fmt?.audioKbps ?? []) set.add(k);
    return [...set].sort((a, b) => b - a).map((b) => ({ key: `yt${b}`, val: b, text: `${b} kbps` }));
  }, [spotifySource, fmt]);

  /* ---------------- ZIP batch preparation (selection changes) ---------------- */

  const selectedList: Track[] = useMemo(
    () => tracks.filter((t) => selected.has(t.videoId)),
    [tracks, selected]
  );

  // prepared batch follows the selection — debounce 600ms, engine NOT started
  // (audio/ZIP only — video playlists download as separate MP4s, a multi-GB
  // ZIP would tie the server up for nothing)
  useEffect(() => {
    if (info?.type !== "playlist" || plDelivery !== "zip" || selectedList.length === 0 || media === "video") {
      setPreparedId(null);
      preparedSig.current = "";
      return;
    }
    // remember WHICH selection this prepared batch belongs to
    const sig = `${bitrate}|${selectedList.map((x) => x.videoId).join(",")}`;
    const t = setTimeout(() => {
      fetch("/api/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: selectedList.map((x) => ({ videoId: x.videoId, title: x.title, author: x.author })),
          bitrate,
          title: info.title,
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          if (d?.id) {
            preparedSig.current = sig;
            setPreparedId(d.id);
          }
        })
        .catch(() => {});
    }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, selected, bitrate, plDelivery]);

  const stopZipPoll = () => {
    if (zipPollRef.current) {
      clearInterval(zipPollRef.current);
      zipPollRef.current = null;
    }
  };

  /** poll the batch while the zip builds; mirror rows into dl[] honestly */
  const pollZip = useCallback((id: string, zipTag: string) => {
    stopZipPoll();
    const started = Date.now();
    let misses = 0;
    zipPollRef.current = setInterval(() => {
      // hard exit — the same 45-min cap single downloads have. Without it a
      // wedged batch kept the Download button locked as "Working…" forever.
      if (Date.now() - started > 45 * 60_000) {
        stopZipPoll();
        setBatchRunning(false);
        toast.error("ZIP build timed out — try again");
        return;
      }
      fetch(`/api/batch?id=${encodeURIComponent(id)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d: BatchView | null) => {
          if (!d) {
            // server restart / batch TTL → stop after 30s of misses instead
            // of polling forever with the button locked
            if (++misses >= 30) {
              stopZipPoll();
              setBatchRunning(false);
              toast.error("ZIP job lost (server restart?) — select the tracks again");
            }
            return;
          }
          misses = 0;
          setZipRun(d);
          // live headline counter — it used to freeze at "ZIP 0/N…" because
          // only the separate-files flow incremented `done`
          setBatch((b) =>
            b
              ? {
                  ...b,
                  done: d.items.filter((x) => ["done", "failed", "skipped"].includes(x.status)).length,
                  failed: d.items.filter((x) => x.status === "failed").length,
                }
              : b
          );
          setDl((s) => {
            const next = { ...s };
            for (const it of d.items) {
              const row: DlState | undefined = next[it.videoId];
              if (it.status === "running" && (it.pct != null || row?.status !== "downloading")) {
                next[it.videoId] = {
                  status: "downloading",
                  spec: zipTag,
                  pct: it.pct,
                  speed: it.speed,
                  eta: it.eta,
                };
              } else if (it.status === "done" && it.sizeBytes != null) {
                next[it.videoId] = {
                  status: d.delivered ? "sent" : "done",
                  sizeKB: Math.round(it.sizeBytes / 1024),
                  delivered: d.delivered,
                };
              } else if (it.status === "failed") {
                next[it.videoId] = { status: "error", hint: it.error ?? "failed", spec: zipTag };
              } else if (it.status === "skipped") {
                next[it.videoId] = { status: "error", hint: it.error ?? "cancelled", spec: zipTag };
              }
            }
            return next;
          });
          if (d.status === "complete" || d.status === "cancelled" || d.status === "abandoned") {
            stopZipPoll();
            setBatchRunning(false);
            if (d.status === "complete") {
              const failedCount = d.items.filter((x) => x.status === "failed").length;
              setBatch((b) => (b ? { ...b, failed: failedCount } : b));
              toast.success(
                `ZIP ready — ${d.items.filter((x) => x.status === "done").length} file(s), ${fmtBytes(d.zipBytes ?? 0)}. Check your browser's download list.`
              );
            } else if (d.status === "cancelled") {
              toast("ZIP cancelled — nothing was saved");
            }
          }
        })
        .catch(() => {});
    }, 1000);
  }, []);

  /** the ONE guaranteed download: click handler navigates synchronously */
  const startZipDownload = useCallback(() => {
    if (!selectedList.length) {
      toast.error("Select at least one track");
      return;
    }
    if (zipRun && (zipRun.status === "running")) return; // already building
    const go = (id: string) => {
      zipIdRef.current = id;
      setBatchRunning(true);
      setBatch({ done: 0, total: selectedList.length, failed: 0 });
      // reset rows to queued
      setDl((s) => {
        const next = { ...s };
        for (const t of selectedList) next[t.videoId] = tagRow({ status: "queued" }, spec);
        return next;
      });
      // single click → single download — always passes Chrome's limiter
      navigateDownload(`/api/download-zip?id=${encodeURIComponent(id)}`, `${safeName(info?.type === "playlist" ? info.title : "Playlist")} [${bitrate}kbps].zip`);
      pollZip(id, specTag(spec));
    };
    const sig = `${bitrate}|${selectedList.map((x) => x.videoId).join(",")}`;
    if (preparedId && preparedSig.current === sig) {
      go(preparedId);
    } else {
      // rare path: selection changed <600ms ago. The fetch is quick — Chrome's
      // transient activation (5s) covers it, so the navigation still counts.
      fetch("/api/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: selectedList.map((x) => ({ videoId: x.videoId, title: x.title, author: x.author })),
          bitrate,
          title: info?.type === "playlist" ? info.title : "Playlist",
        }),
      })
        .then((r) => r.json())
        .then((d) => {
          if (d?.id) {
            preparedSig.current = sig;
            setPreparedId(d.id);
            go(d.id);
          } else toast.error(d?.error ?? "Could not prepare the ZIP");
        })
        .catch(() => toast.error("Could not prepare the ZIP"));
    }
  }, [selectedList, preparedId, bitrate, info, pollZip, zipRun]);

  const cancelZip = useCallback(() => {
    // zipRun is populated by the 1s poll — the id ref covers the first second
    const id = zipRun?.id ?? zipIdRef.current;
    if (!id) return;
    fetch("/api/batch/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => {});
    toast("Cancelling ZIP…");
  }, [zipRun]);

  useEffect(() => stopZipPoll, []);

  /* ---------------- SPEED: prefetch single track (audio mode; video warms
     up through the native-flow prefetch or the download click itself) ------- */

  useEffect(() => {
    if (info?.type === "video" && media === "audio") {
      const key = `${info.track.videoId}:${bitrate}`;
      if (!prefetched.current.has(key)) {
        prefetched.current.add(key);
        fetch("/api/prefetch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: info.track.videoId, bitrate }),
        }).catch(() => {});
      }
    }
  }, [info, bitrate, media]);

  // ADMIN OPT-IN: auto-prefetch whole playlists server-side (first 50 tracks)
  useEffect(() => {
    if (info?.type === "playlist" && media === "audio" && engine.autoPrefetch && info.tracks.length > 0) {
      const k = `${info.playlistId}:${bitrate}`;
      if (pfPlaylistKey.current === k) return;
      pfPlaylistKey.current = k;
      fetch("/api/prefetch-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoIds: info.tracks.slice(0, 50).map((t) => t.videoId),
          bitrate,
        }),
      }).catch(() => {});
    }
  }, [info, bitrate, media, engine.autoPrefetch]);

  // keep the (free-tier) host warm while someone is actually using the site
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        fetch("/api/status").catch(() => {});
      }
    }, 240_000);
    return () => clearInterval(id);
  }, []);

  /* ---------------- analyze link ---------------- */

  const analyze = useCallback(async (raw?: string, quiet?: boolean) => {
    const target = (raw ?? url).trim();
    if (!target) {
      if (!quiet) {
        toast.error("Paste a YouTube or Spotify link first");
        inputRef.current?.focus();
      }
      return;
    }
    const seq = ++analyzeSeq.current; // stale responses must not touch state
    setLoading(true);
    setInfo(null);
    setDl({});
    setZipRun(null);
    setPreparedId(null);
    preparedSig.current = "";
    stopZipPoll();

    // SPOTIFY branch — metadata + YT matching happen in /api/spotify-info and
    // the response reuses the exact Info shapes below, so every downstream
    // flow (selection, ZIP, single download, progress) is untouched.
    if (/open\.spotify\.com|spotify:(track|album|playlist)[:/]/i.test(target)) {
      setMedia("audio"); // Spotify results are audio-only — video-mode UI would mislead
      try {
        const res = await fetch("/api/spotify-info", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: target }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error ?? "Spotify link failed");
        if (seq !== analyzeSeq.current) return; // a newer analyze superseded this one
        // carry the matched YouTube title so rows show WHICH video will download
        const withYt = (tr: Track[]) => tr.map((x) => ({ ...x, ytTitle: (x as Track & { matchedTitle?: string }).matchedTitle }));
        if (data?.type === "playlist") data.tracks = withYt(data.tracks ?? []);
        else if (data?.track) data.track = { ...data.track, ytTitle: (data.track as Track & { matchedTitle?: string }).matchedTitle };
        setSpotifySource(true);
        setInfo(data as Info);
        toast.success(
          data.type === "playlist"
            ? `Spotify ready — ${data.matchedCount ?? data.trackCount}/${data.trackCount} songs matched on YouTube`
            : "Spotify track ready"
        );
      } catch (e) {
        const msg = (e as Error).message || "Could not read this Spotify link";
        if (seq !== analyzeSeq.current) return;
        if (quiet) console.warn("[analyze] spotify auto-run failed:", msg);
        else toast.error(msg);
      } finally {
        if (seq === analyzeSeq.current) setLoading(false);
      }
      return;
    }

    setSpotifySource(false);
    // SPEED: start the dynamic format probe NOW — in parallel with /api/info —
    // using the videoId from the URL itself (the probe is the slowest leg of
    // analyze; running it alongside info instead of after saves seconds and
    // the server's disk cache makes repeat links instant)
    const m = target.match(/(?:v=|youtu\.be\/|shorts\/|\/live\/|\/embed\/)([\w-]{11})/);
    if (m && m[1]) fetchFormats(m[1]);
    try {
      const res = await fetch("/api/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: target }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new Error(data?.error ?? "Failed to read link (server busy?)");
      if (seq !== analyzeSeq.current) return; // a newer analyze superseded this one
      setInfo(data as Info);
      toast.success(
        data.type === "playlist"
          ? `Playlist ready — ${data.trackCount} tracks found`
          : "Track ready"
      );
    } catch (e) {
      const msg = (e as Error).message || "Could not read this link";
      if (seq !== analyzeSeq.current) return;
      if (quiet) console.warn("[analyze] auto-run failed:", msg);
      else toast.error(msg);
    } finally {
      if (seq === analyzeSeq.current) setLoading(false);
    }
  }, [url]);

  // auto-analyze the moment a complete YouTube link lands in the box (paste or
  // type) — by the time "Get tracks" is clicked the result is usually ready,
  // and the server's 30-min playlist cache makes the click itself instant
  const lastAutoRef = useRef<string | null>(null);
  useEffect(() => {
    const t = url.trim();
    if (!t || t === lastAutoRef.current) return;
    if (!/(?:youtube\.com|youtu\.be)\/[^\s]+/i.test(t) && !/open\.spotify\.com|spotify:(track|album|playlist)[:/]/i.test(t)) return;
    const handle = setTimeout(() => {
      lastAutoRef.current = t;
      analyze(t, true);
    }, 300);
    return () => clearTimeout(handle);
  }, [url, analyze]);

  /* ---------------- single download (pooled) ---------------- */

  const downloadOne = useCallback(async (t: Track, dlSpec: MediaSpec): Promise<boolean> => {
    setDl((s) => ({ ...s, [t.videoId]: tagRow({ status: "queued" }, dlSpec) }));
    const t0 = performance.now();
    // progress key must match the engine's job key: audio `id:320`, video `id:v720[w]`
    const key = dlSpec.mode === "video"
      ? `${t.videoId}:v${dlSpec.height}${dlSpec.container === "webm" ? "w" : ""}`
      : `${t.videoId}:${dlSpec.bitrate}`;
    const outName = dlSpec.mode === "video"
      ? `${safeName(t.title)} [${dlSpec.height}p].${dlSpec.container}`
      : `${safeName(t.title)} [${dlSpec.bitrate}kbps].mp3`;
    // global download manager: navigating away keeps it visible (PWA flow)
    dlm.register({
      key,
      videoId: t.videoId,
      title: t.title,
      author: t.author,
      mode: dlSpec.mode,
      bitrate: dlSpec.mode === "audio" ? dlSpec.bitrate : undefined,
      height: dlSpec.mode === "video" ? dlSpec.height : undefined,
      container: dlSpec.mode === "video" ? dlSpec.container : undefined,
    });
    const isVideo = dlSpec.mode === "video";

    // live progress: poll the shared engine job (prefetch + download see the same one)
    const poll = setInterval(() => {
      fetch(`/api/progress?key=${encodeURIComponent(key)}`)
        .then((r) => r.json())
        .then((j) => {
          if (j?.phase === "queued") {
            setDl((s) => ({
              ...s,
              [t.videoId]: tagRow({ status: "downloading", queuePos: j.position ?? undefined }, dlSpec),
            }));
          } else if (j?.phase === "downloading" || j?.phase === "encoding" || j?.phase === "starting") {
            setDl((s) => ({
              ...s,
              [t.videoId]: tagRow({ status: "downloading", enc: j.phase === "encoding", pct: j.pct, speed: j.speed, eta: j.eta }, dlSpec),
            }));
          }
        })
        .catch(() => {});
    }, 1000);

    try {
      if (engine.delivery === "native" && !IS_IOS_DEVICE) {
        // NATIVE delivery: the browser's own download-manager UI handles the
        // file (like any other downloader) — the page doesn't hold a blob.
        const u = new URL("/api/download-file", window.location.origin);
        u.searchParams.set("v", t.videoId);
        if (isVideo) {
          u.searchParams.set("mode", "video");
          u.searchParams.set("h", String(dlSpec.height));
          u.searchParams.set("c", dlSpec.container);
        } else {
          u.searchParams.set("b", String(dlSpec.bitrate));
        }
        u.searchParams.set("t", t.title);
        u.searchParams.set("a", t.author);

        // TWO-PHASE native: start the job now (instant POST), poll progress
        // (the row mirrors live phases), and only when the file is on disk
        // navigate to the GET endpoint — a main-frame navigation to an
        // attachment URL needs no user gesture, and the response is an instant
        // cache-hit stream. The old click-first flow made the browser's
        // download manager hold one request through the whole engine run;
        // through the Cloudflare tunnel that request died at ~100s TTFB
        // ("Load failed" in the download manager).
        let phase = "";
        const postStart = () =>
          fetch("/api/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              isVideo
                ? { videoId: t.videoId, mode: "video", height: dlSpec.height, container: dlSpec.container, title: t.title, author: t.author, start: true }
                : { videoId: t.videoId, bitrate: dlSpec.bitrate, title: t.title, author: t.author, start: true }
            ),
          })
            .then((r) => r.json())
            .catch(() => null);
        try {
          const p = await postStart();
          if (p?.started) {
            let idleN = 0;
            let resumes = 0;
            await new Promise<void>((resolve) => {
              const started = performance.now();
              const iv = setInterval(() => {
                fetch(`/api/progress?key=${encodeURIComponent(key)}`)
                  .then((r) => r.json())
                  .then((j) => {
                    if (j?.phase === "done" || j?.phase === "error" || j?.phase === "cancelled") {
                      clearInterval(iv);
                      phase = j.phase;
                      resolve();
                    } else if (j?.phase === "idle") {
                      // engine lost the job (server restart) — resume, don't hang
                      idleN++;
                      if (idleN >= 4 && resumes < 2) {
                        resumes++;
                        idleN = 0;
                        void postStart();
                      } else if (idleN >= 10 && resumes >= 2) {
                        clearInterval(iv);
                        phase = "error";
                        resolve();
                      }
                    } else idleN = 0;
                    if (performance.now() - started > 2_700_000) {
                      clearInterval(iv);
                      resolve();
                    }
                  })
                  .catch(() => {});
              }, 1200);
            });
          }
        } catch {
          /* engine never started — the GET below retries server-side */
        }

        if (phase === "error") {
          setDl((s) => ({
            ...s,
            [t.videoId]: tagRow({ status: "error", hint: "Engine failed — try again", ms: Math.round(performance.now() - t0) }, dlSpec),
          }));
          return false;
        }
        if (phase === "cancelled") {
          setDl((s) => ({ ...s, [t.videoId]: tagRow({ status: "error", hint: "Cancelled", ms: Math.round(performance.now() - t0) }, dlSpec) }));
          return false;
        }

        // file is cached now → navigation serves it instantly
        window.location.href = u.toString();
        setDl((s) => ({
          ...s,
          [t.videoId]: tagRow({ status: "sent", delivered: true, ms: Math.round(performance.now() - t0) }, dlSpec),
        }));
        return true;
      }

      // TWO-PHASE client: (1) start the job (instant answer), (2) poll
      // /api/progress until done, (3) fetch the finished file from the GET
      // endpoint (cache hit → short streaming response). No request is held
      // during the multi-minute download+encode — that long TTFB is what the
      // Cloudflare tunnel kills with a browser "Load failed".
      const startJob = () =>
        fetch("/api/download", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            isVideo
              ? { videoId: t.videoId, mode: "video", height: dlSpec.height, container: dlSpec.container, title: t.title, author: t.author, start: true }
              : { videoId: t.videoId, bitrate: dlSpec.bitrate, title: t.title, author: t.author, start: true }
          ),
        });
      let res = await startJob();
      for (let busyTry = 0; res.status === 503 && busyTry < 2; busyTry++) {
        toast.info(`${t.title.slice(0, 36)} — সার্ভার ব্যস্ত, ১৫ সেকেন্ডে আবার চেষ্টা করছি…`);
        await new Promise((r) => setTimeout(r, 15_000));
        res = await startJob();
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Download failed" }));
        const cancelled = err?.cancelled;
        const msg = cancelled ? "Cancelled" : err?.hint || err?.error || "Download failed";
        throw new Error(msg);
      }
      // poll the shared engine job until it reaches a terminal phase
      const waitDone = (): Promise<"done" | "error" | "cancelled"> =>
        new Promise((resolve) => {
          const t0w = performance.now();
          const iv = setInterval(() => {
            fetch(`/api/progress?key=${encodeURIComponent(key)}`)
              .then((r) => r.json())
              .then((j) => {
                if (j?.phase === "done") { clearInterval(iv); resolve("done"); }
                else if (j?.phase === "error") { clearInterval(iv); resolve("error"); }
                else if (j?.phase === "cancelled") { clearInterval(iv); resolve("cancelled"); }
                else if (performance.now() - t0w > 2_700_000) { clearInterval(iv); resolve("error"); }
              })
              .catch(() => {});
          }, 1200);
        });
      const verdict = await waitDone();
      if (verdict !== "done") {
        throw new Error(verdict === "cancelled" ? "Cancelled" : "Download failed — try again");
      }
      // file is on disk now → short streaming GET (no long TTFB)
      const fu = new URL("/api/download-file", window.location.origin);
      fu.searchParams.set("v", t.videoId);
      if (isVideo) {
        fu.searchParams.set("mode", "video");
        fu.searchParams.set("h", String(dlSpec.height));
        fu.searchParams.set("c", dlSpec.container);
      } else {
        fu.searchParams.set("b", String(dlSpec.bitrate));
      }
      fu.searchParams.set("t", t.title);
      fu.searchParams.set("a", t.author);
      const fres = await fetch(fu.toString());
      if (!fres.ok) {
        const err = await fres.json().catch(() => ({ error: "Download failed" }));
        throw new Error(err?.hint || err?.error || "Download failed");
      }
      // passthrough delivers the original m4a — name and save it honestly
      const srcM4a = (fres.headers.get("content-type") ?? "").includes("audio/mp4");
      const blob = await fres.blob();
      saveBlob(blob, srcM4a ? `${safeName(t.title)} [source m4a].m4a` : outName);
      dlm.markSaved(key); // page flow saved it — the manager must not double-save
      setDl((s) => ({
        ...s,
        [t.videoId]: tagRow({ status: "done", ms: Math.round(performance.now() - t0), sizeKB: Math.round(blob.size / 1024) }, dlSpec),
      }));
      return true;
    } catch (e) {
      const msg = (e as Error).message;
      setDl((s) => ({
        ...s,
        [t.videoId]: tagRow({ status: "error", hint: msg, ms: Math.round(performance.now() - t0) }, dlSpec),
      }));
      toast.error(`${t.title.slice(0, 40)} — ${msg.slice(0, 120)}`);
      return false;
    } finally {
      clearInterval(poll);
    }
  }, [engine.delivery]);

  /** pooled: never more than maxConc (admin value, 1–8) browser downloads */
  const startDownload = useCallback(
    (t: Track, dlSpec: MediaSpec): Promise<boolean> => {
      const p = pool.current;
      const limit = Math.max(1, Math.min(8, maxConc));
      const run = async (): Promise<boolean> => {
        if (p.running >= limit) {
          await new Promise<void>((resolve) => p.queued.push(resolve));
        }
        p.running++;
        try {
          return await downloadOne(t, dlSpec);
        } finally {
          p.running--;
          const next = p.queued.shift();
          if (next) next();
        }
      };
      return run();
    },
    [downloadOne, maxConc]
  );

  /* ---------------- separate-MP3s batch (with the honest warning) ---------------- */

  const downloadList = useCallback(
    async (list: Track[], dlSpec: MediaSpec) => {
      if (!list.length) return;
      setBatchRunning(true);
      setBatch({ done: 0, total: list.length, failed: 0 });
      if (dlSpec.mode === "video") {
        toast.warning("Videos download one by one — keep this tab open until the batch finishes.");
      } else {
        toast.warning(
          "Chrome will ask “Download multiple files?” — tap ALLOW, or only the first file will arrive."
        );
      }

      // track 1: direct navigation INSIDE this gesture → guaranteed; the rest:
      // fetch→blob saves with a 2.5s gap (Chrome's limiter accepts blobs more
      // reliably once automatic downloads are allowed for the site)
      let ok = 0;
      const failed: Track[] = [];
      let cursor = 0;
      const limit = Math.max(1, Math.min(8, maxConc));

      const first = list[0];
      if (engine.delivery === "native" && !IS_IOS_DEVICE) {
        const u = new URL("/api/download-file", window.location.origin);
        u.searchParams.set("v", first.videoId);
        if (dlSpec.mode === "video") {
          u.searchParams.set("mode", "video");
          u.searchParams.set("h", String(dlSpec.height));
          u.searchParams.set("c", dlSpec.container);
        } else {
          u.searchParams.set("b", String(dlSpec.bitrate));
        }
        u.searchParams.set("t", first.title);
        u.searchParams.set("a", first.author);
        navigateDownload(
          u.toString(),
          dlSpec.mode === "video"
            ? `${safeName(first.title)} [${dlSpec.height}p].${dlSpec.container}`
            : `${safeName(first.title)} [${dlSpec.bitrate}kbps].mp3`
        );
        cursor = 1;
        ok++;
        setBatch((b) => (b ? { ...b, done: 1 } : b));
        setDl((s) => ({ ...s, [first.videoId]: tagRow({ status: "sent", delivered: true }, dlSpec) }));
      }

      const worker = async () => {
        while (cursor < list.length) {
          const t = list[cursor++];
          const success = await startDownload(t, dlSpec);
          if (success) {
            ok++;
            setBatch((b) => (b ? { ...b, done: b.done + 1 } : b));
            await new Promise((r) => setTimeout(r, 2500)); // spacing saves blobs
          } else {
            failed.push(t);
            setBatch((b) => (b ? { ...b, failed: (b.failed ?? 0) + 1 } : b));
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, list.length) }, () => worker()));

      setBatchRunning(false);
      setBatch(null);
      if (failed.length) {
        setRetryTracks(failed);
        toast.error(
          `Batch finished — ${ok}/${list.length} arrived.${dlSpec.mode === "video" ? "" : " Missing files? Chrome blocked them — use ZIP instead."}`
        );
      } else {
        setRetryTracks([]);
        toast.success(`Batch finished — ${ok}/${list.length} sent`);
      }
    },
    [startDownload, maxConc, engine.delivery]
  );

  /* ---------------- save to folder (desktop Chromium) ---------------- */

  const saveToFolder = useCallback(async () => {
    if (!selectedList.length) {
      toast.error("Select at least one track");
      return;
    }
    if (!("showDirectoryPicker" in window)) {
      toast.error("Your browser doesn't support folder saving — use ZIP");
      return;
    }
    try {
      const dir = await (window as unknown as {
        showDirectoryPicker: (o?: { mode?: string }) => Promise<FileSystemDirectoryHandle>;
      }).showDirectoryPicker({ mode: "readwrite" });
      setBatchRunning(true);
      setBatch({ done: 0, total: selectedList.length, failed: 0 });
      const failed: Track[] = [];
      let ok = 0;
      const limit = Math.max(1, Math.min(8, maxConc));
      let cursor = 0;
      const worker = async () => {
        while (cursor < selectedList.length) {
          const t = selectedList[cursor++];
          try {
            setDl((s) => ({ ...s, [t.videoId]: tagRow({ status: "downloading" }, { mode: "audio", bitrate }) }));
            // two-phase: start → poll → instant cache-hit GET (no long-held request)
            const post = () =>
              fetch("/api/download", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ videoId: t.videoId, bitrate, title: t.title, author: t.author, start: true }),
              });
            let res = await post();
            // server busy (queue cap): one patient retry before giving up —
            // the batch worker reports honest failures at the end
            if (res.status === 503) {
              toast.info(`${t.title.slice(0, 36)} — সার্ভার ব্যস্ত, একবার আবার চেষ্টা করছি…`);
              await new Promise((r) => setTimeout(r, 15_000));
              res = await post();
            }
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error(err?.hint || err?.error || `HTTP ${res.status}`);
            }
            const key2 = `${t.videoId}:${bitrate}`;
            const verdict2 = await new Promise<string>((resolve) => {
              const t0w = performance.now();
              let idleN = 0;
              let resumes = 0;
              const iv = setInterval(() => {
                fetch(`/api/progress?key=${encodeURIComponent(key2)}`)
                  .then((r) => r.json())
                  .then((j) => {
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
            if (verdict2 !== "done") throw new Error(verdict2 === "cancelled" ? "Cancelled" : "Download failed — try again");
            const gu = new URL("/api/download-file", window.location.origin);
            gu.searchParams.set("v", t.videoId);
            gu.searchParams.set("b", String(bitrate));
            gu.searchParams.set("t", t.title);
            gu.searchParams.set("a", t.author);
            const fres = await fetch(gu.toString());
            if (!fres.ok) {
              const err = await fres.json().catch(() => ({}));
              throw new Error(err?.hint || err?.error || `HTTP ${fres.status}`);
            }
            const blob = await fres.blob();
            const fh = await (dir as unknown as {
              getFileHandle: (n: string, o?: { create?: boolean }) => Promise<{
                createWritable: () => Promise<{
                  write: (d: Blob) => Promise<void>;
                  close: () => Promise<void>;
                }>;
              }>;
            }).getFileHandle(
              (fres.headers.get("content-type") ?? "").includes("audio/mp4")
                ? `${safeName(t.title)} [source m4a].m4a`
                : `${safeName(t.title)} [${bitrate}kbps].mp3`,
              { create: true }
            );
            const w = await fh.createWritable();
            await w.write(blob);
            await w.close();
            ok++;
            setDl((s) => ({
              ...s,
              [t.videoId]: tagRow({ status: "done", sizeKB: Math.round(blob.size / 1024) }, { mode: "audio", bitrate }),
            }));
            setBatch((b) => (b ? { ...b, done: b.done + 1 } : b));
          } catch (e) {
            failed.push(t);
            setDl((s) => ({ ...s, [t.videoId]: { status: "error", hint: (e as Error).message.slice(0, 120) } }));
            setBatch((b) => (b ? { ...b, failed: (b.failed ?? 0) + 1 } : b));
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, selectedList.length) }, () => worker()));
      setBatchRunning(false);
      setBatch(null);
      if (failed.length) {
        setRetryTracks(failed);
        toast.error(`Saved ${ok}/${selectedList.length} — retry the failed ones below`);
      } else {
        toast.success(`Saved ${ok} MP3 file(s) to the folder — no ZIP needed`);
      }
    } catch (e) {
      const err = e as Error;
      if (err.name === "AbortError") return; // user closed the picker
      setBatchRunning(false);
      setBatch(null);
      toast.error(`Folder save failed: ${err.message.slice(0, 120)}`);
    }
  }, [selectedList, bitrate, maxConc]);

  /* ---------------- dispatch by delivery mode ---------------- */

  const downloadSelected = useCallback(() => {
    if (!selected.size) {
      toast.error("Select at least one track");
      return;
    }
    // VIDEO playlists: separate MP4/WebM files only (ZIP/folder stay audio tools)
    if (media === "video" || plDelivery === "separate") {
      void downloadList(selectedList, spec);
    } else if (plDelivery === "zip") {
      startZipDownload();
    } else {
      void saveToFolder();
    }
  }, [selected, selectedList, media, spec, plDelivery, startZipDownload, saveToFolder, downloadList]);

  const retryFailed = useCallback(() => {
    const list = retryTracks.slice();
    setRetryTracks([]);
    void downloadList(list, spec);
  }, [retryTracks, spec, downloadList]);

  const toggleSel = (id: string) => {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  /* ---------------- paste ---------------- */

  const pasteFromClipboard = async () => {
    // iOS rule: focus() only counts inside the RAW user gesture — any await
    // before it invalidates the gesture and the keyboard/paste callout never
    // appears (that was the "paste is blocked" bug, 2026-12-01). So focus and
    // select FIRST, synchronously, then try the Clipboard API.
    const el = inputRef.current;
    el?.focus();
    el?.select?.();
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrl(text.trim());
        await analyze(text.trim());
      }
    } catch {
      // The programmatic Clipboard API only exists in secure contexts (https /
      // localhost). Plain-HTTP hosts and most mobile browsers block it — the
      // box is now focused + selected, so the OS long-press "Paste" menu takes
      // over from here.
      toast.error("Box-এ আঙুল চেপে ধরুন → Paste চাপুন (HTTP সাইটে browser auto-paste block করে — HTTPS URL-এ এক ট্যাপেই paste হয়)");
    }
  };

  /* ---------------- render ---------------- */

  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  // branding + custom colour grading from /admin (settings.branding). The page
  // renders the original rose/zinc look until the values arrive, so first
  // paint is never blocked and the default look is identical to before.
  const [brand, setBrand] = useState("TuneLoad");
  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((d) => {
        const b = d?.branding ?? d?.settings?.branding;
        if (!b) return;
        if (b.name) setBrand(b.name);
        const el = document.documentElement;
        el.style.setProperty("--brand-acc", b.acc);
        el.style.setProperty("--brand-acc2", b.acc2);
        el.style.setProperty("--brand-bg-dark", b.bgDark);
        el.style.setProperty("--brand-bg-light", b.bgLight);
        if (b.name) document.title = `${b.name} — Save anything from anywhere`;
      })
      .catch(() => {});
  }, []);

  const zipActive = batchRunning && plDelivery === "zip" && zipRun?.status === "running";

  return (
    <div className="min-h-screen flex flex-col page-bg text-foreground">
      {/* ambient glow */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 -translate-x-1/2 h-[420px] w-[680px] rounded-full brand-tint blur-[120px]" />
        <div className="absolute bottom-0 right-0 h-[300px] w-[400px] rounded-full brand-tint-weak blur-[110px]" />
        <div className="absolute top-[38%] left-0 h-[300px] w-[340px] rounded-full brand-tint-weak blur-[110px]" />
      </div>

      {/* header */}
      <header className="sticky top-0 z-20 border-b border-border/60 page-glass">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 h-16 flex items-center justify-between">
          <a href="#dl" className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl brand-grad grid place-items-center brand-shadow">
              <Music4 className="h-5 w-5 text-white" />
            </div>
            <div className="leading-tight">
              <div className="font-bold tracking-tight text-[17px]">{brand}</div>
              <div className="text-[11px] text-muted-foreground/80 font-medium">Save anything. From anywhere.</div>
            </div>
          </a>
          <div className="flex items-center gap-2">
            <Link href="/browse" aria-label="Browse YouTube" className="md:hidden">
              <Button
                variant="outline"
                size="sm"
                className="border-red-500/40 bg-red-500/10 hover:bg-red-500/20 hover:text-red-600 dark:hover:text-red-400 text-red-600 dark:text-red-400"
              >
                <Youtube className="h-4 w-4" />
              </Button>
            </Link>
            <nav className="hidden md:flex items-center gap-1 mr-1">
              <Link href="/browse" className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-red-600 dark:text-red-400 rounded-lg hover:bg-red-500/10 transition-colors">
                <Youtube className="h-4 w-4" /> Browse YouTube
              </Link>
              <a href="#how" className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-lg hover:bg-secondary/60 transition-colors">How it works</a>
              <a href="#faq" className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-lg hover:bg-secondary/60 transition-colors">FAQ</a>
            </nav>
            <DownloadsButton />
            {tgUsername && (
              <a href={`https://t.me/${tgUsername}`} target="_blank" rel="noreferrer" aria-label="Open Telegram bot">
                <Button
                  variant="outline"
                  size="sm"
                  className="border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 hover:text-sky-600 dark:hover:text-sky-400 text-sky-600 dark:text-sky-400 gap-1.5"
                >
                  <Send className="h-4 w-4" />
                  <span className="hidden sm:inline">TG Bot</span>
                </Button>
              </a>
            )}
            <ThemeToggle />
            {/* client-side nav — a full page load would kill a running save */}
            <Link href="/admin" aria-label="Admin">
              <Button variant="outline" size="sm" className="border-border bg-card/60 hover:bg-secondary hover:text-foreground gap-1.5">
                <Settings2 className="h-4 w-4" /> <span className="hidden sm:inline">Admin</span>
              </Button>
            </Link>
          </div>
        </div>
      </header>

      {/* main */}
      <main className="relative z-10 flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 pb-24">
        {/* ============ HERO ============ */}
        <section id="dl" className="pt-12 sm:pt-20 pb-8 sm:pb-10 text-center scroll-mt-20">
          <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card/60 px-3.5 py-1.5 text-xs font-medium text-muted-foreground mb-6">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            YouTube · YouTube Music · Spotify — no ads, no waiting rooms
          </div>
          <h1 className="text-[clamp(2.2rem,8.5vw,4.6rem)] leading-[1.04] font-extrabold tracking-tight text-balance">
            Save anything.
            <br />
            <span className="brand-grad-text">
              From anywhere.
            </span>
          </h1>
          <p className="mt-4 text-muted-foreground text-sm sm:text-base max-w-2xl mx-auto leading-relaxed">
            Paste a YouTube or Spotify link — clean MP3s up to{" "}
            <span className="font-semibold text-foreground">320 kbps</span> or real{" "}
            <span className="font-semibold text-foreground">144p–4K video</span> (MP4/WebM). Playlists arrive as{" "}
            <span className="font-semibold text-foreground">one ZIP</span>.
          </p>

          <div className="mt-8 mx-auto max-w-2xl">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                analyze();
              }}
              className="flex flex-col sm:flex-row gap-2.5"
            >
              <div className="relative flex-1">
                <Link2 className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground/70" />
                <Input
                  ref={inputRef}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://youtube.com/watch?v=… · youtu.be/… · open.spotify.com/…"
                  className="h-13 pl-10 pr-4 text-[15px] bg-card/80 border-border brand-focus placeholder:text-muted-foreground/70 rounded-xl"
                />
              </div>
              <div className="flex gap-2.5">
                <Button
                  type="button"
                  variant="outline"
                  onClick={pasteFromClipboard}
                  className="h-13 px-4 border-border bg-card/80 hover:bg-secondary hover:text-white rounded-xl"
                >
                  <ClipboardPaste className="h-4 w-4 sm:mr-1.5" />
                  <span className="hidden sm:inline">Paste</span>
                </Button>
                <Button
                  type="submit"
                  disabled={loading}
                  className="h-13 px-7 font-semibold brand-grad brand-shadow rounded-xl"
                >
                  {loading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Download className="h-5 w-5" />}
                  <span className="ml-1.5">{loading ? "Reading…" : "Get tracks"}</span>
                </Button>
              </div>
            </form>
            <p className="mt-2.5 text-[11px] text-muted-foreground/70">
              Paste or type a complete link — analysis starts automatically the moment it lands.
            </p>
          </div>

          {/* mode + quality selector — 🎵 Audio / 🎬 Video toggle, then the
              format row. Video chips come from /api/formats (the source's REAL
              formats — nothing shows before the probe lands, so an unavailable
              resolution/container is never offered). Audio keeps the classic
              mp3 ladder, enriched with the source's detected bitrates. */}
          <div className="mt-5 flex flex-col items-center gap-2.5">
            <div className="inline-flex rounded-xl border border-border bg-card/60 p-1 gap-1">
              <button
                onClick={() => setMedia("audio")}
                className={`px-4 sm:px-5 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-1.5 ${
                  media === "audio" ? "brand-bg shadow-sm text-white" : "text-muted-foreground hover:text-foreground"
                }`}
                aria-pressed={media === "audio"}
              >
                <Music className="h-4 w-4" /> Audio
              </button>
              <button
                onClick={() => setMedia("video")}
                disabled={spotifySource}
                title={spotifySource ? "Spotify is audio-only" : "Download as MP4/WebM video"}
                className={`px-4 sm:px-5 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed ${
                  media === "video" ? "brand-bg shadow-sm text-white" : "text-muted-foreground hover:text-foreground"
                }`}
                aria-pressed={media === "video"}
              >
                <Film className="h-4 w-4" /> Video
              </button>
            </div>

            {media === "audio" ? (
              <div className="inline-flex flex-wrap justify-center items-center gap-1 max-w-full rounded-xl border border-border bg-card/60 p-1">
                {spotifySource && (
                  <span className="px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-500">
                    Spotify
                  </span>
                )}
                {audioOptions.map((opt) => (
                  <button
                    key={opt.key}
                    onClick={() => setBitrate(opt.val)}
                    className={`px-3 sm:px-4 py-1.5 rounded-lg text-sm font-semibold transition-all ${
                      bitrate === opt.val
                        ? spotifySource
                          ? "bg-emerald-600 text-white shadow shadow-emerald-900/50"
                          : "brand-bg shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    aria-pressed={bitrate === opt.val}
                  >
                    {opt.text}
                  </button>
                ))}
                {!spotifySource && fmt?.bestAudio?.kbps ? (
                  <span className="px-2 py-1 text-[10px] text-muted-foreground/70 font-medium whitespace-nowrap">
                    source: {fmt.bestAudio.kbps} kbps {fmt.bestAudio.ext}
                  </span>
                ) : null}
              </div>
            ) : fmtLoading && !fmt ? (
              <div className="inline-flex items-center gap-2 rounded-xl border border-border bg-card/60 px-4 py-2.5 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" /> Detecting available video formats…
              </div>
            ) : fmt?.video?.length ? (
              <div className="flex flex-col items-center gap-2">
                <div className="inline-flex flex-wrap justify-center items-center gap-1 max-w-full rounded-xl border border-border bg-card/60 p-1">
                  {fmt.video.map((v) => (
                    <button
                      key={v.height}
                      onClick={() => setHeight(v.height)}
                      className={`px-3 sm:px-4 py-1.5 rounded-lg text-sm font-semibold transition-all tabular-nums ${
                        height === v.height ? "brand-bg shadow-sm" : "text-muted-foreground hover:text-foreground"
                      }`}
                      aria-pressed={height === v.height}
                      title={`${v.height}p${v.fps && v.fps > 30 ? ` · ${v.fps}fps` : ""}${
                        v.sizeBytes ? ` · ~${fmtBytes(v.sizeBytes)}` : ""
                      }${v.exts.length ? ` · ${v.exts.join("/")}` : ""}`}
                    >
                      {v.height}p
                    </button>
                  ))}
                </div>
                {fmt.containers?.length > 1 && (
                  <div className="inline-flex items-center gap-1 rounded-xl border border-border bg-card/60 p-1">
                    {fmt.containers.map((c) => (
                      <button
                        key={c}
                        onClick={() => setVcontainer(c === "webm" ? "webm" : "mp4")}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold uppercase tracking-wide transition-all ${
                          vcontainer === c ? "brand-bg shadow-sm text-white" : "text-muted-foreground hover:text-foreground"
                        }`}
                        aria-pressed={vcontainer === c}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                )}
                {(() => {
                  const v = fmt.video.find((x) => x.height === height);
                  return v?.sizeBytes ? (
                    <span className="text-[11px] text-muted-foreground/70">
                      ~{fmtBytes(v.sizeBytes)} · {height}p {v.exts.join("/")}
                      {v.fps && v.fps > 30 ? ` · ${v.fps}fps` : ""}
                    </span>
                  ) : null;
                })()}
              </div>
            ) : (
              <div className="rounded-xl border border-amber-300/50 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800/50 px-4 py-2.5 text-sm text-amber-700 dark:text-amber-300">
                Couldn't detect this source's video formats — Audio downloads still work. Try again in a moment.
              </div>
            )}
          </div>
        </section>

        {/* ============ RESULTS ============ */}
        {/* loading skeleton */}
        {loading && (
          <section className="mx-auto max-w-3xl">
            <div className="rounded-2xl border border-border bg-card/50 p-4 animate-pulse">
              <div className="flex gap-4">
                <div className="h-20 w-36 rounded-lg bg-secondary" />
                <div className="flex-1 space-y-2.5 py-1">
                  <div className="h-4 w-3/4 rounded bg-secondary" />
                  <div className="h-3 w-1/3 rounded bg-secondary" />
                  <div className="h-3 w-1/4 rounded bg-secondary" />
                </div>
              </div>
            </div>
          </section>
        )}

        {/* instant preview/skeleton for a plain video link — appears the moment
            the link lands in the box (thumbnail = pure CDN, zero API) */}
        {urlVideoId && !info && (
          <section className="mx-auto max-w-3xl">
            <div className="rounded-2xl border border-border bg-card/60 p-3 flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`https://i.ytimg.com/vi/${urlVideoId}/hqdefault.jpg`}
                alt=""
                className="h-14 w-24 shrink-0 rounded-lg object-cover bg-secondary"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
              />
              <div className={`flex-1 min-w-0 ${loading ? "animate-pulse" : ""}`}>
                <div className="h-4 w-3/4 rounded bg-secondary mb-2" />
                <div className="h-3 w-1/3 rounded bg-secondary" />
              </div>
              <Loader2 className={`h-4 w-4 shrink-0 text-muted-foreground ${loading ? "animate-spin" : "opacity-40"}`} />
            </div>
          </section>
        )}

        {/* single video result */}
        {info?.type === "video" && !loading && (
          <section className="mx-auto max-w-3xl">
            <TrackCard track={info.track} big />
            <div className="mt-5 flex items-center justify-center gap-3">
              <DownloadButton
                state={rowFor(info.track.videoId)}
                label={media === "video" ? `${height}p · ${vcontainer.toUpperCase()}` : `${bitrate}kbps MP3`}
                encText={media === "video" ? "Merging streams…" : "Encoding MP3…"}
                onDownload={() => void startDownload(info.track, spec)}
              />
            </div>
            {rowFor(info.track.videoId)?.hint && (
              <p className="mt-3 text-center text-xs text-muted-foreground/80 max-w-lg mx-auto">{rowFor(info.track.videoId)?.hint}</p>
            )}
          </section>
        )}

        {/* playlist result */}
        {info?.type === "playlist" && !loading && (
          <section className="mx-auto max-w-3xl">
            {/* playlist header */}
            <div className="rounded-2xl border border-border bg-gradient-to-b from-card/90 to-card/40 p-5">
              <div className="flex items-start gap-4">
                <div className="h-14 w-14 shrink-0 rounded-xl brand-grad grid place-items-center border border-border/50">
                  <ListMusic className="h-6 w-6 text-white/90" />
                </div>
                <div className="flex-1 min-w-0">
                  <h2 className="text-lg font-bold tracking-tight truncate">{info.title}</h2>
                  <p className="text-sm text-muted-foreground/80 mt-0.5 truncate">
                    {info.author} · {info.trackCount} tracks · {selected.size} selected
                  </p>
                </div>
              </div>

              {/* delivery mode selector — audio/ZIP tools only; video mode
                  downloads tracks as separate MP4/WebM files */}
              {media === "video" ? (
                <div className="mt-4 rounded-xl border border-border bg-card/60 px-3.5 py-2.5 text-xs text-muted-foreground/80">
                  <Film className="h-3.5 w-3.5 inline mr-1.5 -mt-0.5" />
                  Video mode — each selected track downloads as its own {height}p {vcontainer.toUpperCase()} file, one after another.
                </div>
              ) : (
              <div className="mt-4">
                <div className="inline-flex flex-wrap gap-1 rounded-xl border border-border bg-card/70 p-1">
                  {([
                    { k: "zip" as const, icon: FileArchive, label: "One ZIP file", hint: "recommended" },
                    ...(folderPickerAvailable
                      ? [{ k: "folder" as const, icon: FolderUp, label: "Save to folder", hint: "desktop Chrome" }]
                      : []),
                    { k: "separate" as const, icon: Rows3, label: "Separate MP3s", hint: "needs Allow" },
                  ]).map((m) => (
                    <button
                      key={m.k}
                      onClick={() => setPlDelivery(m.k)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                        plDelivery === m.k
                          ? "brand-bg shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                      aria-pressed={plDelivery === m.k}
                      title={m.hint}
                    >
                      <m.icon className="h-3.5 w-3.5" />
                      {m.label}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-[11px] text-muted-foreground/70">
                  {plDelivery === "zip"
                    ? "One click = one ZIP with every selected track inside — works on every browser and phone."
                    : plDelivery === "folder"
                      ? "Each MP3 is written straight into a folder you pick — no browser download prompt at all."
                      : "One file per track. Chrome will ask “Download multiple files?” — tap ALLOW or files get dropped."}
                </p>
              </div>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <Button
                  onClick={downloadSelected}
                  disabled={batchRunning || selected.size === 0}
                  className="font-semibold brand-grad brand-shadow"
                >
                  {batchRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  <span className="ml-1.5">
                    {batchRunning
                      ? batch
                        ? zipActive
                          ? `ZIP ${batch.done}/${batch.total}${batch.failed ? ` · ${batch.failed} failed` : ""}…`
                          : `Sending ${batch.done}/${batch.total}${batch.failed ? ` · ${batch.failed} failed` : ""}…`
                        : "Working…"
                      : media === "video"
                        ? `Download ${selected.size} · ${height}p ${vcontainer.toUpperCase()}`
                        : plDelivery === "zip"
                          ? `Download ZIP · ${selected.size}`
                          : plDelivery === "folder"
                            ? `Save ${selected.size} to folder`
                            : `Download ${selected.size}`}
                  </span>
                </Button>
                {zipActive && (
                  <Button
                    variant="outline"
                    onClick={cancelZip}
                    className="border-red-300 dark:border-red-800/60 bg-red-50 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-700 dark:text-red-300 gap-1.5"
                  >
                    <Ban className="h-4 w-4" /> Cancel
                  </Button>
                )}
                {zipRun?.status === "complete" && (
                  <Button
                    variant="outline"
                    onClick={() => navigateDownload(`/api/download-zip?id=${encodeURIComponent(zipRun.id)}`, zipRun.zipFileName ?? "Playlist.zip")}
                    className="border-border bg-card/60 hover:bg-secondary hover:text-white gap-1.5"
                  >
                    <FileArchive className="h-4 w-4" /> Save ZIP again
                  </Button>
                )}
                <Button
                  variant="outline"
                  onClick={() => setSelected(new Set(tracks.map((t) => t.videoId)))}
                  className="border-border bg-card/60 hover:bg-secondary hover:text-white"
                >
                  Select all
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setSelected(new Set())}
                  className="border-border bg-card/60 hover:bg-secondary hover:text-white"
                >
                  Clear
                </Button>
                {retryTracks.length > 0 && !batchRunning && (
                  <Button
                    onClick={retryFailed}
                    className="font-semibold bg-amber-600 hover:bg-amber-500 text-white gap-1.5"
                  >
                    <RotateCcw className="h-4 w-4" /> Retry {retryTracks.length} failed
                  </Button>
                )}
              </div>

              {zipRun?.status === "complete" && (
                <p className="mt-2 text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                  ZIP sent to your browser — {zipRun.items.filter((x) => x.status === "done").length} file(s),
                  {" "}{fmtBytes(zipRun.zipBytes ?? 0)}{zipRun.items.some((x) => x.status === "failed") ? ` · ${zipRun.items.filter((x) => x.status === "failed").length} failed (see _FAILED.txt inside)` : ""}.
                  Not in your download list? Use “Save ZIP again”.
                </p>
              )}
            </div>

            {/* track list */}
            <div className="mt-4 rounded-2xl border border-border bg-card/40 divide-y divide-zinc-800/70 max-h-[520px] overflow-y-auto scroll-smooth tune-scroll">
              {info.tracks.map((t, i) => (
                <TrackRow
                  key={t.videoId}
                  index={i + 1}
                  track={t}
                  checked={selected.has(t.videoId)}
                  onToggle={() => toggleSel(t.videoId)}
                  state={rowFor(t.videoId)}
                  onDownload={() => void startDownload(t, spec)}
                  onQuickSave={
                    (media === "video" || plDelivery === "separate")
                      ? () => {
                          const u = new URL("/api/download-file", window.location.origin);
                          u.searchParams.set("v", t.videoId);
                          if (media === "video") {
                            u.searchParams.set("mode", "video");
                            u.searchParams.set("h", String(height));
                            u.searchParams.set("c", vcontainer);
                          } else {
                            u.searchParams.set("b", String(bitrate));
                          }
                          u.searchParams.set("t", t.title);
                          u.searchParams.set("a", t.author);
                          navigateDownload(
                            u.toString(),
                            media === "video"
                              ? `${safeName(t.title)} [${height}p].${vcontainer}`
                              : `${safeName(t.title)} [${bitrate}kbps].mp3`
                          );
                          setDl((s) => ({ ...s, [t.videoId]: tagRow({ status: "sent", delivered: true }, spec) }));
                        }
                      : undefined
                  }
                  label={media === "video" ? `${height}p` : `${bitrate}k`}
                  encText={media === "video" ? "merging…" : "encoding…"}
                />
              ))}
            </div>
          </section>
        )}

        {/* ============ LANDING: THREE STEPS ============ */}
        <section id="how" className="pt-20 sm:pt-24 scroll-mt-20">
          <div className="text-center max-w-2xl mx-auto">
            <h2 className="text-[clamp(1.8rem,6vw,2.8rem)] font-extrabold tracking-tight leading-tight">
              How it works
            </h2>
          </div>
          <div className="mt-8 grid gap-4 sm:gap-5 md:grid-cols-3">
            {[
              { n: "01", t: "Copy the link", d: "Tap Share → Copy in YouTube or Spotify.", icon: Link2 },
              { n: "02", t: "Paste it above", d: "The track or playlist appears instantly.", icon: ClipboardPaste },
              { n: "03", t: "Pick Audio or Video", d: "MP3 up to 320 kbps, or video up to the source's best resolution. Playlists arrive as one ZIP.", icon: Download },
            ].map((s) => (
              <div key={s.n} className="rounded-2xl border border-border/80 bg-card/40 p-5 sm:p-7">
                <div className="flex items-center justify-between">
                  <s.icon className="h-5 w-5 brand-text" />
                  <span className="text-[11px] font-mono font-bold text-muted-foreground/60">{s.n}</span>
                </div>
                <div className="mt-4 font-bold tracking-tight text-base sm:text-lg">{s.t}</div>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground/80">{s.d}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ============ LANDING: FAQ ============ */}
        <section id="faq" className="pt-20 sm:pt-24 scroll-mt-20">
          <div className="text-center max-w-2xl mx-auto">
            <h2 className="text-[clamp(1.8rem,6vw,2.8rem)] font-extrabold tracking-tight leading-tight">FAQ</h2>
          </div>
          <div className="mt-8 mx-auto max-w-3xl space-y-2.5">
            {[
              { q: "Which links work?", a: "YouTube videos, Shorts, playlists and Spotify links — Spotify songs are auto-matched on YouTube." },
              { q: "Audio only, or video too?", a: "Both. Audio: MP3 at 64–320 kbps with tags and cover art. Video: MP4/WebM at every resolution the source actually offers (144p up to 4K) — options are detected live per video, so you only ever see real formats." },
              { q: "Where do my downloads go?", a: "Singles land in your browser's downloads; playlists arrive as one ZIP." },
              { q: "Is it free?", a: "Yes — free, no account, no ads." },
            ].map((f) => (
              <details key={f.q} className="group rounded-2xl border border-border/80 bg-card/40 overflow-hidden">
                <summary className="cursor-pointer px-5 py-4 text-sm sm:text-[15px] font-semibold flex items-center justify-between gap-3 list-none">
                  {f.q}
                  <span className="shrink-0 h-6 w-6 rounded-full border border-border bg-secondary/50 grid place-items-center text-muted-foreground/70 text-base leading-none transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="px-5 pb-4 text-sm leading-relaxed text-muted-foreground/85">{f.a}</p>
              </details>
            ))}
          </div>
        </section>

        {/* ============ LANDING: FINAL CTA ============ */}
        <section className="pt-20 sm:pt-28">
          <div className="rounded-3xl border border-border/70 bg-gradient-to-b from-card/90 to-card/40 px-6 py-12 sm:px-10 sm:py-16 text-center">
            <h2 className="text-[clamp(1.9rem,7vw,3.4rem)] font-extrabold tracking-tight leading-tight text-balance">
              <span className="brand-grad-text">Start saving.</span>
            </h2>
            <a href="#dl" className="inline-block mt-7">
              <Button size="lg" className="h-13 px-8 font-semibold brand-grad brand-shadow rounded-xl">
                <Download className="h-5 w-5" />
                <span className="ml-2">Paste a link</span>
              </Button>
            </a>
          </div>
        </section>
      </main>

      {/* footer */}
      <footer className="relative z-10 mt-auto border-t border-border/60 page-glass">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-1.5 text-xs text-muted-foreground/70 text-center">
          <span className="font-medium text-muted-foreground/80">{brand} — Save anything. From anywhere.</span>
          <span className="flex items-center gap-3">
            <a href="#how" className="hover:text-muted-foreground">How it works</a>
            <a href="#faq" className="hover:text-muted-foreground">FAQ</a>
            <Link href="/admin" className="underline hover:text-muted-foreground">Admin</Link>
            <span>Audio falls under YouTube ToS — for personal use only</span>
          </span>
        </div>
      </footer>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* components                                                          */
/* ------------------------------------------------------------------ */

function TrackCard({ track, big }: { track: Track; big?: boolean }) {
  return (
    <div className="rounded-2xl border border-border bg-card/50 overflow-hidden">
      <div className={`flex gap-3 sm:gap-4 ${big ? "p-3 sm:p-4" : "p-3"}`}>
        <img
          src={track.thumbnail}
          alt={track.title}
          className={`rounded-xl object-cover border border-border ${big ? "h-20 w-36 sm:h-24 sm:w-44" : "h-16 w-28"}`}
          loading="lazy"
        />
        <div className="flex-1 min-w-0 flex flex-col justify-center">
          <h3 className={`font-bold tracking-tight leading-snug ${big ? "text-sm sm:text-lg" : "text-sm"} line-clamp-2`}>
            {track.title}
          </h3>
          <p className="text-sm text-muted-foreground/80 mt-1 truncate flex items-center gap-1.5">
            <span className="truncate">{track.author}</span>
            {track.duration && (
              <span className="shrink-0 text-muted-foreground/70 font-mono tabular-nums">· {track.duration}</span>
            )}
          </p>
          {track.ytTitle && track.ytTitle.toLowerCase() !== track.title.toLowerCase() && (
            <p className="text-[11px] text-muted-foreground/60 mt-0.5 truncate" title={track.ytTitle}>
              YouTube: {track.ytTitle}
            </p>
          )}
          <Badge variant="outline" className="mt-2 w-fit hidden sm:inline-flex border-border/60 bg-secondary/40 text-[10px] text-muted-foreground font-mono">
            {track.videoId}
          </Badge>
        </div>
      </div>
    </div>
  );
}

function DownloadButton({
  label,
  encText = "Encoding MP3…",
  state,
  onDownload,
}: {
  label: string;
  /** the in-flight tail text — video merges streams, audio encodes MP3 */
  encText?: string;
  state?: DlState;
  onDownload: () => void;
}) {
  const busy = state?.status === "downloading" || state?.status === "queued";
  return (
    <Button
      size="lg"
      onClick={onDownload}
      disabled={busy}
      className="h-13 px-8 font-semibold brand-grad brand-shadow"
    >
      {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : state?.status === "done" || state?.status === "sent" ? <CheckCircle2 className="h-5 w-5" /> : <Download className="h-5 w-5" />}
      <span className="ml-2">
        {busy
          ? state?.status === "queued"
            ? "Queued…"
            : state?.enc
              ? encText
              : state?.pct != null && state.pct < 100
                ? `Downloading ${Math.round(state.pct)}%`
                : "Downloading…"
          : state?.status === "sent"
            ? "Sent to your browser ✓"
            : state?.status === "done"
              ? "Downloaded"
              : state?.status === "error"
                ? `Retry · ${label}`
                : `Download ${label}`}
      </span>
    </Button>
  );
}

function TrackRow({
  index,
  track,
  checked,
  onToggle,
  state,
  onDownload,
  onQuickSave,
  label,
  encText = "encoding…",
}: {
  index: number;
  track: Track;
  checked: boolean;
  onToggle: () => void;
  state?: DlState;
  onDownload: () => void;
  onQuickSave?: () => void;
  /** the quality chip on the row button — `320k` (audio) or `720p` (video) */
  label: string;
  encText?: string;
}) {
  const queued = state?.status === "queued";
  const busy = state?.status === "downloading" || queued;
  const done = state?.status === "done";
  const sent = state?.status === "sent";
  const err = state?.status === "error";
  return (
    <div className="flex items-center gap-2 sm:gap-3 px-2.5 sm:px-3.5 py-2.5 hover:bg-card/70 transition-colors">
      <Checkbox
        checked={checked}
        onCheckedChange={onToggle}
        className="border-border data-[state=checked]:bg-[var(--brand-acc)] data-[state=checked]:border-[var(--brand-acc)]"
        aria-label={`Select ${track.title}`}
      />
      <span className="hidden sm:block w-6 text-right text-xs text-muted-foreground/70 font-mono tabular-nums">{index}</span>
      <img
        src={track.thumbnail}
        alt={track.title}
        className="h-9 w-14 sm:h-10 sm:w-[70px] rounded-md object-cover border border-border shrink-0"
        loading="lazy"
      />
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium leading-tight truncate">{track.title}</div>
        <div className="text-xs text-muted-foreground/80 truncate mt-0.5 flex items-center gap-1.5">
          <span className="truncate">{track.author}</span>
          {track.duration && (
            <span className="shrink-0 text-muted-foreground/70 font-mono tabular-nums">· {track.duration}</span>
          )}
        </div>
        {track.ytTitle && track.ytTitle.toLowerCase() !== track.title.toLowerCase() && (
          <div className="text-[10px] text-muted-foreground/60 truncate mt-0.5" title={track.ytTitle}>
            YouTube: {track.ytTitle}
          </div>
        )}
        {err && state?.hint && (
          <div className="text-[10px] text-red-600/80 dark:text-red-400/80 truncate mt-0.5" title={state.hint}>
            {state.hint.slice(0, 90)}
          </div>
        )}
      </div>

      {queued && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
          <Clock3 className="h-3.5 w-3.5 animate-pulse" />
          <span className="hidden sm:inline">Queued</span>
        </div>
      )}
      {state?.status === "downloading" && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground shrink-0 tabular-nums">
          {state.queuePos != null ? (
            <span className="animate-pulse">⏳ queue #{state.queuePos}</span>
          ) : state.enc ? (
            <span className="text-muted-foreground/90">🎧 {encText}</span>
          ) : state.pct != null ? (
            <>
              <span className="brand-text font-semibold">{Math.round(state.pct)}%</span>
              {state.speed && <span className="hidden sm:inline text-muted-foreground/80">{state.speed}</span>}
            </>
          ) : (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
        </div>
      )}
      {done && (
        <div className="flex items-center gap-2 text-[11px] text-emerald-600/90 dark:text-emerald-400/90 font-medium shrink-0">
          <CheckCircle2 className="h-3.5 w-3.5" />
          <span className="hidden sm:inline tabular-nums">{state?.sizeKB}KB</span>
          {state?.ms != null && (
            <span className="hidden sm:inline-flex items-center gap-0.5 text-muted-foreground/70 font-normal">
              <Clock3 className="h-3 w-3" /> {(state.ms / 1000).toFixed(1)}s
            </span>
          )}
        </div>
      )}
      {sent && (
        <div className="flex items-center gap-1.5 text-[11px] text-emerald-600/90 dark:text-emerald-400/90 font-medium shrink-0">
          <CheckCircle2 className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Sent ✓</span>
        </div>
      )}
      {err && (
        <div className="flex items-center gap-1.5 text-xs text-red-600 dark:text-red-400 shrink-0" title={state?.hint}>
          <XCircle className="h-4 w-4" />
        </div>
      )}

      {onQuickSave && !busy && !done && !sent ? (
        <Button
          size="sm"
          onClick={onQuickSave}
          className="h-8 px-2.5 sm:px-3 brand-bg"
        >
          <Download className="h-3.5 w-3.5" />
          <span className="ml-1 text-xs font-semibold">{label}</span>
        </Button>
      ) : (
        <Button
          size="sm"
          variant={done || err || sent ? "outline" : "default"}
          onClick={onDownload}
          disabled={busy}
          className={
            done || sent
              ? "h-8 px-2.5 sm:px-3 border-border bg-secondary/40 hover:bg-secondary hover:text-white"
              : err
                ? "h-8 px-2.5 sm:px-3 border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100 dark:hover:bg-amber-900/40 text-amber-700 dark:text-amber-300"
                : "h-8 px-2.5 sm:px-3 brand-bg"
          }
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : done || sent ? <Download className="h-3.5 w-3.5" /> : err ? <RotateCcw className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
          <span className="ml-1 text-xs font-semibold">
            {busy ? "…" : done || sent ? <span className="hidden sm:inline">Again</span> : err ? <span>Retry</span> : <>{label}</>}
          </span>
        </Button>
      )}
    </div>
  );
}

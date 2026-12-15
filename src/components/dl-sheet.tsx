"use client";
/**
 * DownloadSheet — the "download window" opened from the ⬇ button on every
 * Browse-YouTube video card (and the watch view).
 *
 *  - Probes /api/formats once per video (sessionStorage cache, 10 min) so
 *    re-opening the same video is instant.
 *  - Tap a quality → POST /api/download {start:true} → the job joins the
 *    GLOBAL download manager → the user can immediately navigate back or
 *    leave the site; the server keeps downloading and the file auto-saves.
 *
 * Styling = the watch-view download panel, verbatim: brand-grad icon square,
 * Music/Video toggle Buttons (`brand-grad brand-shadow` active vs
 * `border-border bg-card/60`), quality chips (`px-3 py-1.5 rounded-lg
 * text-sm font-semibold border`), rounded-2xl bg-card/50 backdrop-blur card.
 */
import { useRef,  useEffect, useState } from "react";
import { toast } from "sonner";
import { Download, Loader2, Music, Film, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import * as dlm from "@/lib/dlm";

export type SheetTarget = {
  videoId: string;
  title: string;
  author: string;
  thumb?: string;
};

type FormatInfo = {
  audioKbps: number[];
  video: { height: number; exts: string[] }[];
  containers: string[];
};

const AUDIO_DEFAULTS = [320, 192, 128];

function probeCacheGet(videoId: string): FormatInfo | null {
  try {
    const raw = sessionStorage.getItem(`tl-fmt:${videoId}`);
    if (!raw) return null;
    const j = JSON.parse(raw) as { at: number; d: FormatInfo };
    if (Date.now() - j.at > 10 * 60_000) return null;
    return j.d;
  } catch {
    return null;
  }
}

function probeCachePut(videoId: string, d: FormatInfo): void {
  try {
    sessionStorage.setItem(`tl-fmt:${videoId}`, JSON.stringify({ at: Date.now(), d }));
  } catch { /* private mode */ }
}

/** engine job key — must match mediaKey(): audio `id:320`, video `id:v720[w]` */
function jobKey(videoId: string, mode: "audio" | "video", bitrate?: number, height?: number, container?: string): string {
  return mode === "video"
    ? `${videoId}:v${height}${container === "webm" ? "w" : ""}`
    : `${videoId}:${bitrate}`;
}

export default function DownloadSheet({ target, onClose }: { target: SheetTarget | null; onClose: () => void }) {
  const [formats, setFormats] = useState<FormatInfo | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [media, setMedia] = useState<"audio" | "video">("audio");
  const [container, setContainer] = useState<"mp4" | "webm">("mp4");
  const [ready, setReady] = useState<string[]>([]);
  const probeSeq = useRef(0);

  useEffect(() => {
    if (!target) return;
    const seq = ++probeSeq.current;
    setFormats(null);
    setProbeError(null);
    setReady([]);
    setMedia("audio");
    setContainer("mp4");
    const cached = probeCacheGet(target.videoId);
    if (cached) {
      setFormats(cached);
      return;
    }
    setProbing(true);
    fetch("/api/formats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoId: target.videoId }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (seq !== probeSeq.current) return; // a newer target won — discard the stale probe
        if (!d?.ok) throw new Error(d?.error ?? "Format probe failed");
        const info: FormatInfo = {
          audioKbps: Array.isArray(d.audioKbps) ? d.audioKbps : [],
          video: Array.isArray(d.video) ? d.video : [],
          containers: Array.isArray(d.containers) ? d.containers : ["mp4"],
        };
        probeCachePut(target.videoId, info);
        setFormats(info);
      })
      .catch((e) => {
        if (seq === probeSeq.current) setProbeError((e as Error).message);
      })
      .finally(() => {
        if (seq === probeSeq.current) setProbing(false);
      });
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, onClose]);

  if (!target) return null;

  const start = async (mode: "audio" | "video", bitrate?: number, height?: number) => {
    const key = jobKey(target.videoId, mode, bitrate, height, container);
    setBusyKey(key);
    try {
      const body = mode === "video"
        ? { videoId: target.videoId, mode: "video", height, container, start: true }
        : { videoId: target.videoId, bitrate, start: true };
      const res = await fetch("/api/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j?.hint || j?.error || "Could not start the download");
      dlm.register({
        key,
        videoId: target.videoId,
        title: target.title,
        author: target.author || "Unknown",
        mode,
        bitrate,
        height,
        container: mode === "video" ? container : undefined,
      });
      setReady((r) => [...r, key]);
      toast.success("Download শুরু হয়েছে — ব্যাকগ্রাউন্ডে চলবে, ready হলে ব্রাউজার নিজেই ফাইল নামাবে");
      onClose();
    } catch (e) {
      toast.error((e as Error).message || "Download could not start");
    } finally {
      setBusyKey(null);
    }
  };

  const audioList = formats?.audioKbps?.length
    ? formats.audioKbps.filter((b) => b >= 64).slice(0, 4)
    : AUDIO_DEFAULTS;
  const videoList = (formats?.video ?? [])
    .map((v) => v.height)
    .sort((a, b) => b - a)
    .slice(0, 6);

  // same chip vocabulary as the watch view's quality buttons
  const chip = (activeBusy: boolean) =>
    `px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors inline-flex items-center gap-1.5 ${
      activeBusy ? "brand-grad brand-shadow border-transparent text-white" : "border-border bg-card/60 hover:bg-secondary text-foreground"
    }`;

  return (
    <div className="fixed inset-0 z-[80]">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label="Download options" className="absolute bottom-0 left-0 right-0 sm:left-1/2 sm:top-1/2 sm:bottom-auto sm:right-auto sm:-translate-x-1/2 sm:-translate-y-1/2 sm:w-[400px] max-h-[85vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-border bg-card/50 backdrop-blur shadow-2xl">
        {/* header — brand-grad icon square, like the watch panel */}
        <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-border/60 bg-card/95 backdrop-blur px-4 py-3 rounded-t-2xl">
          <div className="flex items-start gap-3 min-w-0">
            {target.thumb && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={target.thumb} alt="" className="h-12 w-20 rounded-lg object-cover border border-border shrink-0" />
            )}
            <div className="min-w-0">
              <div className="text-[13px] font-bold leading-snug line-clamp-2">{target.title}</div>
              <div className="text-[11px] text-muted-foreground truncate">{target.author}</div>
            </div>
          </div>
          <Button variant="ghost" size="sm" className="h-8 w-8 p-0 shrink-0" aria-label="Close" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="p-4 space-y-4">
          {probing && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground py-6 justify-center">
              <Loader2 className="h-4 w-4 animate-spin" /> Reading the real formats…
            </div>
          )}
          {probeError && (
            <div className="rounded-xl border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs text-red-600 dark:text-red-400">
              {probeError}
            </div>
          )}

          {formats && (
            <>
              {/* mode toggle — verbatim from the watch panel */}
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant={media === "audio" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setMedia("audio")}
                  className={media === "audio" ? "brand-grad brand-shadow font-semibold" : "border-border bg-card/60"}
                >
                  <Music className="h-4 w-4 mr-1.5" /> Music (MP3)
                </Button>
                {videoList.length > 0 && (
                  <Button
                    variant={media === "video" ? "default" : "outline"}
                    size="sm"
                    onClick={() => setMedia("video")}
                    className={media === "video" ? "brand-grad brand-shadow font-semibold" : "border-border bg-card/60"}
                  >
                    <Film className="h-4 w-4 mr-1.5" /> Video
                  </Button>
                )}
              </div>

              {media === "audio" ? (
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">MP3 quality — চাপলেই ব্যাকগ্রাউন্ডে শুরু হবে</div>
                  <div className="flex flex-wrap gap-2">
                    {audioList.map((b) => {
                      const k = jobKey(target.videoId, "audio", b);
                      const started = ready.includes(k);
                      return (
                        <button
                          key={b}
                          disabled={busyKey !== null || started}
                          onClick={() => void start("audio", b)}
                          className={chip(busyKey === k || started)}
                        >
                          {busyKey === k ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                          {started ? "started ✓" : `${b} kbps`}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div>
                  <div className="text-xs font-medium text-muted-foreground mb-2">Video quality — চাপলেই ব্যাকগ্রাউন্ডে শুরু হবে</div>
                  <div className="flex flex-wrap gap-2 items-center">
                    {videoList.map((h) => {
                      const k = jobKey(target.videoId, "video", undefined, h, container);
                      const started = ready.includes(k);
                      return (
                        <button
                          key={h}
                          disabled={busyKey !== null || started}
                          onClick={() => void start("video", undefined, h)}
                          className={chip(busyKey === k || started)}
                        >
                          {busyKey === k ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                          {started ? "started ✓" : `${h}p`}
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-2 inline-flex rounded-lg border border-border p-0.5 gap-0.5">
                    {(["mp4", "webm"] as const).map((c) => (
                      <button
                        key={c}
                        onClick={() => setContainer(c)}
                        className={`px-2.5 py-1 rounded text-xs font-semibold transition-colors ${container === c ? "brand-bg text-white" : "text-muted-foreground hover:text-foreground"}`}
                        aria-pressed={container === c}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          <p className="text-[11px] text-muted-foreground leading-relaxed">
            💡 Download চালু হলেই এই window বন্ধ করে যেতে পারেন — ব্যাকগ্রাউন্ডে চলতে থাকবে,
            ready হলে নিজে থেকেই সেভ হয়ে যাবে। বাম-নিচের ⬇ বাটনে (বা header-এর <b>Downloads</b>-এ)
            চলমান অবস্থা দেখা যায়।
          </p>
        </div>
      </div>
    </div>
  );
}

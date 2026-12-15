"use client";
/**
 * Global background-download manager (client-side store).
 *
 * WHY: downloads run SERVER-SIDE (the engine queue) — a page navigation or
 * even leaving the site entirely does NOT stop them. This store survives
 * navigation (localStorage) and reconciles with the server on return.
 *
 * SAVE semantics (v3):
 *   - SEQUENTIAL save queue: every Save (button click or auto-save) joins a
 *     module-level queue processed one at a time — survives page navigation,
 *     never needs the user to "hold" anything, and avoids Chrome's
 *     multiple-automatic-downloads block that silently dropped save #2+.
 *   - REAL progress: the file is streamed with a reader — live %, MB
 *     transferred and MB/s on the row while the transfer runs.
 *   - TUNNEL-SAFE: Save GETs with stream=1; if the cache copy is gone the
 *     server answers 202 and the queue re-prepares (polling /api/progress)
 *     before retrying — no request is ever held >100s, so the Cloudflare
 *     edge can't kill it ("Load failed") and big videos save reliably.
 *   - iOS: the finished blob goes through the Web Share sheet ("Save to
 *     Files/Photos"); gesture-less auto-save shows a Save-button toast.
 *   - done is HONEST: /api/progress returns `ready` (file actually on disk);
 *     auto-save only fires for genuinely ready files.
 */
import { toast } from "sonner";

export type SaveProgress = {
  preparing?: boolean; // cache miss — engine is re-preparing the file
  pct?: number; // undefined when Content-Length is unknown
  mb: number;
  totalMb?: number;
  mbps?: number;
};

export type DlmItem = {
  key: string; // engine job key: audio `id:320` · video `id:v720[w]`
  videoId: string;
  title: string;
  author: string;
  mode: "audio" | "video";
  bitrate?: number; // audio
  height?: number; // video
  container?: "mp4" | "webm"; // video
  startedAt: number;
  status: "active" | "done" | "failed" | "cancelled";
  saved?: boolean; // file already delivered to the user
  native?: boolean; // delivered via the browser's own download manager
  save?: SaveProgress; // live save-transfer progress
  pct?: number;
  speed?: string;
  eta?: string;
  queuePos?: number;
};

const LS_KEY = "tl-dlm-v1";
const MAX_ITEMS = 80;
const POLL_MS = 2000;
/** beyond this, a blob fetch risks OOM on phones (that IS the iOS "Load
 *  failed") — the file streams to OPFS (on-device disk) instead and ships
 *  from there */
const BLOB_LIMIT_MB = 64;
/** max time the save loop waits for a 202 re-prep (engine cap ≈ 6 min/round) */
const REPREP_TIMEOUT_MS = 12 * 60_000;

let items = new Map<string, DlmItem>();
let loaded = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

function isIOS(): boolean {
  if (!hasWindow()) return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    // iPadOS 13+ masquerades as desktop Safari
    || (navigator.platform === "MacIntel" && (navigator as { maxTouchPoints?: number }).maxTouchPoints! > 1);
}

function persist(): void {
  if (!hasWindow()) return;
  try {
    const arr = [...items.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_ITEMS)
      // live save progress is session state — never persisted
      .map(({ save: _save, ...rest }) => rest);
    localStorage.setItem(LS_KEY, JSON.stringify(arr));
  } catch { /* private mode / quota — in-memory still works */ }
}

function load(): void {
  if (loaded || !hasWindow()) return;
  loaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || "[]") as DlmItem[];
    for (const it of raw) if (it?.key) items.set(it.key, it);
  } catch { /* corrupt state — start clean */ }
}

function notify(): void {
  listeners.forEach((l) => l());
}

export function subscribe(fn: () => void): () => void {
  load();
  listeners.add(fn);
  ensurePolling();
  return () => listeners.delete(fn);
}

export function snapshot(): DlmItem[] {
  load();
  return [...items.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function activeCount(): number {
  load();
  let n = 0;
  for (const it of items.values()) if (it.status === "active") n++;
  return n;
}

/** finished files that never reached the user (page died first / iOS popup) */
export function unsavedDone(): DlmItem[] {
  load();
  return [...items.values()].filter((i) => i.status === "done" && !i.saved);
}

function hasActive(): boolean {
  for (const it of items.values()) if (it.status === "active") return true;
  return false;
}

function patch(key: string, p: Partial<DlmItem>): void {
  const it = items.get(key);
  if (!it) return;
  items.set(key, { ...it, ...p });
  persist();
  notify();
}

function setStatus(key: string, status: DlmItem["status"], p: Partial<DlmItem> = {}): void {
  patch(key, { status, ...p });
}

/** register/refresh a job in the manager (idempotent per key) */
export function register(item: Omit<DlmItem, "startedAt" | "status">): void {
  load();
  idleStreak.delete(item.key);
  resumeTries.delete(item.key);
  lastResumeAt.delete(item.key);
  const prev = items.get(item.key);
  items.set(item.key, {
    ...item,
    startedAt: prev?.startedAt ?? Date.now(),
    status: "active",
    saved: undefined,
    save: undefined,
  });
  persist();
  notify();
  ensurePolling();
}

/** the page-held flow saved the file itself — stop the manager from nagging */
export function markSaved(key: string): void {
  load();
  saveRetries.delete(key);
  const it = items.get(key);
  if (!it) return;
  items.set(key, { ...it, saved: true, save: undefined });
  persist();
  notify();
}

export function remove(key: string): void {
  load();
  items.delete(key);
  idleStreak.delete(key);
  resumeTries.delete(key);
  lastResumeAt.delete(key);
  const qi = saveQueue.indexOf(key);
  if (qi >= 0) saveQueue.splice(qi, 1);
  persist();
  notify();
}

export function cancel(key: string): void {
  load();
  const it = items.get(key);
  if (!it) return;
  const body = it.mode === "video"
    ? { videoId: it.videoId, mode: "video", height: it.height ?? 720, container: it.container ?? "mp4" }
    : { videoId: it.videoId, bitrate: it.bitrate ?? 320 };
  fetch("/api/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
  idleStreak.delete(key);
  resumeTries.delete(key);
  setStatus(key, "cancelled");
}

/** exact re-fetch URL for a finished item — stream=1 keeps it tunnel-safe */
export function fileUrl(it: DlmItem): string {
  const u = new URL("/api/download-file", hasWindow() ? window.location.origin : "");
  u.searchParams.set("v", it.videoId);
  u.searchParams.set("stream", "1");
  if (it.mode === "video") {
    u.searchParams.set("mode", "video");
    u.searchParams.set("h", String(it.height ?? 720));
    u.searchParams.set("c", it.container ?? "mp4");
  } else {
    u.searchParams.set("b", String(it.bitrate ?? 320));
  }
  u.searchParams.set("t", it.title || it.videoId);
  u.searchParams.set("a", it.author || "Unknown");
  return u.toString();
}

export function fileName(it: DlmItem): string {
  const safe = (s: string) =>
    s.normalize("NFKD").replace(/[^\p{L}\p{N}\p{M} ()\-'.,&]/gu, "").replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim() || it.videoId;
  return it.mode === "video"
    ? `${safe(it.title)} [${it.height}p].${it.container ?? "mp4"}`
    : `${safe(it.title)} [${it.bitrate}kbps].mp3`;
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function errorText(res: Response): Promise<string> {
  return res.json()
    .then((j: { hint?: string; error?: string }) => j?.hint || j?.error || `সেভ ব্যর্থ (${res.status})`)
    .catch(() => `সেভ ব্যর্থ (${res.status})`);
}

/** wait until the engine has the file on disk again (202 re-prep loop) */
async function waitForReady(key: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < REPREP_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const j = await fetch(`/api/progress?key=${encodeURIComponent(key)}`).then((r) => r.json());
      if (j?.phase === "error") throw new Error(j?.hint || "ফাইল আবার প্রস্তুত করা ব্যর্থ হয়েছে");
      if (j?.phase === "cancelled") throw new Error("Cancelled");
      if (j?.phase === "done" && j.ready === true) return;
    } catch (e) {
      if ((e as Error).message !== "Failed to fetch") throw e; // network blip → keep waiting
    }
  }
  throw new Error("ফাইল প্রস্তুত হতে অনেক দেরি হচ্ছে — পরে আবার চেষ্টা করুন");
}

/** fetch + stream with live progress → Blob (memory-safe sizes only) */
async function fetchWithProgress(
  it: DlmItem,
  url: string
): Promise<{ blob: Blob }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await errorText(res));
  // Next strips Content-Length on stream responses — the server also sends
  // the true size in X-Media-Size, which survives every proxy
  const total = Number(res.headers.get("x-media-size") ?? res.headers.get("content-length") ?? 0);
  const reader = res.body?.getReader();
  const t0 = Date.now();
  let received = 0;
  let lastN = 0;
  if (!reader) {
    const blob = await res.blob();
    return { blob };
  }
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
    }
    const now = Date.now();
    if (now - lastN > 400) {
      lastN = now;
      patch(it.key, {
        save: {
          mb: received / 1_048_576,
          totalMb: total ? total / 1_048_576 : undefined,
          pct: total ? Math.min(100, (received / total) * 100) : undefined,
          mbps: received / 1_048_576 / Math.max(0.5, (now - t0) / 1000),
        },
      });
    }
  }
  const blob = new Blob(chunks as BlobPart[], { type: res.headers.get("content-type") || "application/octet-stream" });
  return { blob };
}

/** bytes already written to OPFS for a partial save (0 if none) — resume
 *  continues from here instead of re-downloading the whole file */
async function opfsPartialSize(name: string): Promise<number> {
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(name, { create: false });
    const f = await fh.getFile();
    return f.size;
  } catch {
    return 0; // nothing partial yet
  }
}

/** saved:true + tell the server the device-side save is 100% done — server
 *  cleanup is gated on this confirm, so files are never deleted before the
 *  user actually has the complete file on the device */
function markSavedAndConfirm(key: string): void {
  patch(key, { saved: true, save: undefined });
  try {
    void fetch("/api/save-confirmed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
      keepalive: true,
    }).catch(() => { /* cleanup hint only */ });
  } catch { /* hint only */ }
}

/** stream a big file straight into on-device storage (OPFS = disk-backed,
 *  survives navigation and app restarts) with live progress + Range resume —
 *  nothing ever sits in the JS heap, so iOS cannot OOM ("Load failed") */
async function opfsSave(it: DlmItem, url: string, name: string, total: number): Promise<void> {
  const existing = await opfsPartialSize(name);
  // a partial file resumes from its end; a fully-written file (delivery
  // failed last time) skips the download entirely and delivers at once
  const wantFrom = existing > 0 && existing < total ? existing : 0;
  const res = await fetch(url, wantFrom > 0 ? { headers: { Range: `bytes=${wantFrom}-` } } : {});
  if (!res.ok && res.status !== 206) throw new Error(await errorText(res));
  if (!res.body) throw new Error("no response stream");
  const usable = wantFrom > 0 && res.status === 206; // server honoured the resume
  const from = usable ? wantFrom : 0;
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(name, { create: true });
  const ws = await fh.createWritable({ keepExistingData: usable });
  if (usable) await ws.write({ type: "seek", position: from });
  const reader = res.body.getReader();
  const t0 = Date.now();
  let received = from;
  let lastN = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      await ws.write(value);
      received += value.byteLength;
      const now = Date.now();
      if (now - lastN > 400) {
        lastN = now;
        patch(it.key, {
          save: {
            mb: received / 1_048_576,
            totalMb: total ? total / 1_048_576 : undefined,
            pct: total ? Math.min(100, (received / total) * 100) : undefined,
            mbps: (received - from) / 1_048_576 / Math.max(0.5, (now - t0) / 1000),
          },
        });
      }
    }
  }
  await ws.close();
  // deliver from disk — the file never lived in the JS heap
  const file = await fh.getFile();
  if (isIOS()) {
    if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: it.title });
        markSavedAndConfirm(it.key);
        return;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") {
          markSavedAndConfirm(it.key); // user closed the sheet
          return;
        }
        // no gesture (NotAllowedError) → fall through to the viewer
      }
    }
    window.open(URL.createObjectURL(file), "_blank");
    markSavedAndConfirm(it.key);
    return;
  }
  const u = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = u;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 120_000);
  markSavedAndConfirm(it.key);
}

/** delivery mode from server settings — native = hand the file to the
 *  browser's own download manager (zero JS memory, native progress/speed/ETA,
 *  HTTP Range resume on the browser's own retries). Cached 5 min; native is
 *  the default whenever the setting can't be read. */
let deliveryCache: { mode: "native" | "blob"; at: number } | null = null;
async function getDelivery(): Promise<"native" | "blob"> {
  if (deliveryCache && Date.now() - deliveryCache.at < 5 * 60_000) return deliveryCache.mode;
  try {
    const r = await fetch("/api/status");
    const d = await r.json();
    const mode = d?.settings?.delivery === "blob" ? "blob" : "native";
    deliveryCache = { mode, at: Date.now() };
    return mode;
  } catch {
    return "native";
  }
}

/** deliver ONE finished item — the whole save ladder, with progress */
async function saveItem(it: DlmItem): Promise<void> {
  if (!hasWindow()) return;
  const name = fileName(it);
  patch(it.key, { save: { mb: 0, preparing: true } });
  try {
    const url = fileUrl(it);
    for (;;) {
      // probe: 202 = re-prep (cache miss) — poll until genuinely ready.
      // Range 0-0 → a 1-byte 206 that still reports the true total; the old
      // full GET probe streamed the ENTIRE file unread in the background and
      // competed with the real fetch for bandwidth (the "0.4 MB/s" complaint)
      const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
      if (probe.status === 202) {
        await waitForReady(it.key);
        continue; // ready now — loop back for the real streaming fetch
      }
      if (!probe.ok) throw new Error(await errorText(probe));
      try { await probe.body?.cancel(); } catch { /* nothing buffered */ }
      // true total: Content-Range from the 206 probe (or X-Media-Size on a
      // 200) — Content-Length itself is stripped by Next for stream bodies
      const total = Number(
        (probe.headers.get("content-range") ?? "").split("/")[1] ||
        probe.headers.get("x-media-size") ||
        0
      );
      // NATIVE PRIMARY — hand off to the browser's download manager: it
      // streams from the server to disk, shows its own progress/speed/ETA,
      // and resumes with HTTP Range on its own retries. Zero bytes ever sit
      // in the JS heap — the same fast path the Telegram bot's direct
      // transfer uses. (blob/OPFS ladder below stays as the fallback mode.)
      if ((await getDelivery()) === "native") {
        patch(it.key, { save: undefined, native: true });
        if (isIOS()) {
          // window.open here was the "save হয় না" bug: it opened a BLANK tab
          // for the attachment — the download ran hidden, and the moment the
          // user closed the white tab Safari CANCELLED it. A same-page
          // attachment navigation instead starts Safari's own download IN
          // PLACE: progress circle in the address bar, file lands in
          // Files → Safari Downloads, and the site never leaves the screen.
          window.location.assign(url);
          toast.success("ডাউনলোড শুরু হয়েছে — Safari-এর download icon-এ progress দেখুন; ফাইল থাকবে Files → Safari Downloads-এ");
        } else {
          const a = document.createElement("a");
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        markSavedAndConfirm(it.key);
        return;
      }
      // big file: NEVER buffer it in the JS heap (that OOM is the iOS "Load
      // failed"). Stream straight to on-device disk (OPFS) with resume, then
      // deliver from there. No OPFS (old browsers) → platform hand-off.
      if (total / 1_048_576 > BLOB_LIMIT_MB) {
        if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
          await opfsSave(it, url, name, total);
          return;
        }
        if (isIOS()) {
          window.open(url, "_blank");
        } else {
          const a = document.createElement("a");
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        markSavedAndConfirm(it.key);
        return;
      }
      const { blob } = await fetchWithProgress(it, url);
      const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
      if (isIOS() && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: it.title });
          markSavedAndConfirm(it.key);
          return;
        } catch (e) {
          const err = e as Error;
          if (err?.name === "AbortError") {
            markSavedAndConfirm(it.key); // user closed the sheet — file IS on the phone
            return;
          }
          // NotAllowedError (no gesture) → fall through to anchor/popup
        }
      }
      saveBlob(blob, name);
      markSavedAndConfirm(it.key);
      return;
    }
  } catch (e) {
    patch(it.key, { save: undefined });
    toast.error(`"${it.title.slice(0, 40)}" — ${(e as Error).message}`);
    // auto-retry 4×, 60s apart — every attempt now RESUMES from the bytes
    // already in OPFS (a restart mid-save no longer costs a full re-download)
    const n = saveRetries.get(it.key) ?? 0;
    if (n < 4) {
      saveRetries.set(it.key, n + 1);
      setTimeout(() => {
        const it2 = items.get(it.key);
        if (it2 && it2.status === "done" && !it2.saved && !it2.save) enqueueSave(it.key);
      }, 60_000);
    }
    throw e;
  }
}

/* ---------------- SEQUENTIAL SAVE QUEUE ---------------- */
/* one transfer at a time, module-level — survives navigation, never needs
 * the button (or the drawer) to stay open, and keeps multi-file saves
 * reliable where browsers block parallel programmatic downloads. */

const saveQueue: string[] = [];
let saveRunning = false;

/** queue a finished item for delivery (Save button + auto-save both use this) */
export function enqueueSave(key: string): void {
  load();
  const it = items.get(key);
  if (!it || it.status !== "done" || it.save) return; // already saving
  if (saveQueue.includes(key)) return;
  saveQueue.push(key);
  void drainSaveQueue();
}

async function drainSaveQueue(): Promise<void> {
  if (saveRunning) return;
  saveRunning = true;
  try {
    while (saveQueue.length) {
      const key = saveQueue.shift()!;
      const it = items.get(key);
      if (!it || it.status !== "done") continue;
      try {
        await saveItem(it);
      } catch { /* toast already shown; item stays unsaved → Save again works */ }
    }
  } finally {
    saveRunning = false;
  }
}

/** compat entry — the drawer's Save button */
export async function save(it: DlmItem): Promise<void> {
  enqueueSave(it.key);
}

/**
 * Auto-save a job that finished while its page was gone — the "আগের মতো
 * popup". iOS refuses downloads without a user gesture, so there we surface
 * a toast with a Save button instead of failing silently.
 */
function autoSave(it: DlmItem): void {
  if (it.saved) return;
  const gestured = typeof navigator !== "undefined"
    && (navigator as { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true;
  if (gestured || !isIOS()) {
    enqueueSave(it.key);
  } else {
    toast("✅ Download শেষ — সেভ করতে চাপুন", {
      description: it.title.slice(0, 60),
      action: {
        label: "Save",
        onClick: () => enqueueSave(it.key),
      },
      duration: 12_000,
    });
  }
}

/** failed-save auto-retry budget per item (cleared on a successful save) */
const saveRetries = new Map<string, number>();

/** jobs the engine "lost" (a server restart wipes in-memory job state):
 *  idle-poll streak per key, how many auto-resumes were tried, last attempt.
 *  HISTORY: pollOnce had NO idle handler — after every service restart every
 *  active row polled phase:"idle" forever and stayed "downloading" (the
 *  "5টা download আটকে" bug). Now: resume honestly, bounded, then fail. */
const idleStreak = new Map<string, number>();
const resumeTries = new Map<string, number>();
const lastResumeAt = new Map<string, number>();

/** re-kick a job the server lost — same spec, same key, same manager row */
async function resumeJob(it: DlmItem): Promise<void> {
  try {
    const body: Record<string, unknown> = {
      videoId: it.videoId,
      mode: it.mode,
      title: it.title,
      author: it.author,
      start: true,
    };
    if (it.mode === "video") {
      body.height = it.height ?? 720;
      body.container = it.container ?? "mp4";
    } else {
      body.bitrate = it.bitrate ?? 320;
    }
    const res = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // only a real HTTP response counts against the bounded-retry budget —
    // a fetch throw (server restarting / unreachable) keeps the row active
    // so the next attempt fires after the 15s guard and the download
    // completes once the server is back
    resumeTries.set(it.key, (resumeTries.get(it.key) ?? 0) + 1);
    // 503 = server busy — pollOnce will keep the row and retry later
    if (!res.ok && res.status !== 503) throw new Error(await errorText(res));
    patch(it.key, { queuePos: undefined, speed: undefined, eta: undefined });
  } catch (e) {
    if ((e as Error).message === "Failed to fetch") return; // server down → keep trying
    items.set(it.key, { ...(items.get(it.key) ?? it), status: "failed" });
    idleStreak.delete(it.key);
    persist();
    notify();
    toast.error(`"${it.title.slice(0, 40)}" — ${(e as Error).message}`);
  }
}

async function pollOnce(): Promise<void> {
  const active = [...items.values()].filter((i) => i.status === "active");
  let changed = false;
  for (const it of active) {
    try {
      const j = await fetch(`/api/progress?key=${encodeURIComponent(it.key)}`).then((r) => r.json());
      if (!j || j.phase === "idle") {
        // engine lost this job (server restart) — resume, bounded; the old
        // code fell through every branch and the row never left "active"
        const streak = (idleStreak.get(it.key) ?? 0) + 1;
        idleStreak.set(it.key, streak);
        const tries = resumeTries.get(it.key) ?? 0;
        if (streak >= 3) {
          if (tries < 2 && Date.now() - (lastResumeAt.get(it.key) ?? 0) > 15_000) {
            lastResumeAt.set(it.key, Date.now());
            idleStreak.set(it.key, 0);
            void resumeJob(it);
          } else if (tries >= 2) {
            items.set(it.key, { ...it, status: "failed" });
            idleStreak.delete(it.key);
            resumeTries.delete(it.key);
            changed = true;
            toast.error(
              `"${it.title.slice(0, 40)}" — সার্ভার রিস্টার্ট হয়েছিল, আবার resume করা গেল না — নতুন করে চেষ্টা করুন`
            );
          }
        }
        continue;
      }
      idleStreak.delete(it.key);
      if (j?.phase === "done" && j.ready !== false) {
        items.set(it.key, { ...it, status: "done", pct: 100, speed: undefined, eta: undefined, queuePos: undefined });
        idleStreak.delete(it.key);
        resumeTries.delete(it.key);
        changed = true;
        autoSave(items.get(it.key)!); // the old behaviour: deliver as soon as ready
      } else if (j?.phase === "done" && j.ready === false) {
        // engine says done but the file is not on disk (evicted mid-flight —
        // rare): keep the row active so the UI never offers a dead Save
        items.set(it.key, { ...it, pct: 100 });
        changed = true;
      } else if (j?.phase === "cancelled") {
        items.set(it.key, { ...it, status: "cancelled" });
        changed = true;
      } else if (j?.phase === "error") {
        items.set(it.key, { ...it, status: "failed" });
        changed = true;
      } else if (j && (j.pct !== undefined || j.phase === "queued")) {
        items.set(it.key, {
          ...it,
          pct: j.pct ?? it.pct,
          speed: j.speed ?? undefined,
          eta: j.eta ?? undefined,
          queuePos: j.phase === "queued" ? (j.position ?? it.queuePos) : undefined,
        });
        changed = true;
      }
    } catch { /* server unreachable — keep the item active, next tick retries */ }
  }
  if (changed) persist();
  notify();
}

/** one poll loop for ALL tracked jobs (single interval, self-stopping) */
export function ensurePolling(): void {
  if (!hasWindow()) return;
  load();
  if (!hasActive()) return;
  void pollOnce(); // reconcile immediately (returning to the site refreshes state)
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!hasActive()) {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    void pollOnce();
  }, POLL_MS);
}

/** header buttons and the floating badge both open the manager drawer */
export function openManager(): void {
  if (!hasWindow()) return;
  window.dispatchEvent(new CustomEvent("tl-dlm-open"));
}

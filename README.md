# TuneLoad — YouTube & Spotify → MP3 Downloader

Fast, clean **YouTube + Spotify → MP3** converter with **full playlist support**,
**Spotify matching engine** (metadata → best YouTube match, cached), **multi-cookie
auto-switch**, **Telegram bot downloads** (button-driven, zero typing), an
**admin control room**, an **inbound HTTPS tunnel** and **server auto-clean** —
built like the popular "ytdown.to"-style server-side downloaders.

## Latest updates (2026-12-01)

- 🎧 **Spotify mode — instant on repeat**: every matched track is cached per
  (videoId+bitrate), so re-analyzing a 50-track playlist takes **0.14s** instead
  of 25s+; single tracks land in ~1.4s on first analysis. The 30s-timeout bug
  ("engine unreachable") is fixed with a long-route fetch + 2 retries + persistent
  cache (`data/match-cache.json`).
- 🔧 **ENOENT copyfile race fixed** (the "90/93 sent — 3 failed" bug): the engine
  cache is shared per videoId+bitrate, so two parallel fetches of the SAME song
  used to fight over one path. The bot now **serializes same-key fetches** and
  **self-heals** a vanished file with one automatic re-fetch; fetch failures land
  in `tgbot.log` (they were invisible before). Verified on-server: race reproduced
  exactly, self-heal proven.
- 📱 **iOS paste fixed**: the site's Paste button used to focus the input *after*
  an awaited clipboard call — iOS invalidates the gesture by then, so the
  keyboard/paste callout never appeared. Focus now runs synchronously first.
  Clipboard API needs a **secure context**, so an inbound HTTPS tunnel ships with
  the deploy (`tunnel-http.service` → `*.trycloudflare.com`) — one-tap paste works
  there; on plain HTTP the box focuses + selects and the OS long-press menu takes
  over (Bangla toast guidance included).
- 🤖 **Telegram bot**: same-key fetch serialization + self-heal (see above),
  500ms send pacer + 2×retry-on-429, botParallel 4, placeholder shows per-track
  live progress.

## Features

- ⚡ **Speed-first engine** (no PO-token server, no third-party mirror proxies):
  yt-dlp with **16 parallel fragment connections**, a **parallel engine gate**
  (4 runs at once, admin-tunable 0=auto–8), a 250 ms anti-rate-limit gap, fast
  retry rounds (3 s / 8 s backoff), and **playlist auto-prefetch ON by default** —
  the server pre-prepares tracks the moment a link is analyzed, so a click lands
  on the on-disk cache and delivers in **~0.1–2 s** (measured: 8.6 MB 320 kbps in
  0.09 s warm, 0.33 s via ZIP).
- 🎵 **Single video & full playlist downloads** (Mixes with 25+ tracks, big
  playlists via pagination — 100-track lists verified)
- 🎧 **Spotify mode**: track/album/playlist links → metadata → best YouTube match
  → the same MP3 engine. Optional `sp_dc` cookie sharpens big-playlist matching
  (web API fallback). Matches are cached forever per quality.
- 🎚 **All qualities**: 320 / 256 / 192 / 128 kbps MP3 (ID3 tags + embedded cover art)
- 🛡 **Reliability engine v4** (playlists survive to the end): cookie-set
  failures are **classified** (real engine rejections rest the set 45s→90s→180s;
  rate-limits rest 30s→60s→120s; **video problems — private / members-only /
  age-gated — never poison a cookie set**), ALL sets cooling → the track **waits
  out the nearest cooldown** (≤90s) instead of failing, **3 fast retry rounds**,
  a **server-wide circuit breaker** (4 consecutive failed tracks → one shared
  15 s pause, then resume), and any download can be **cancelled** mid-flight
  (killed cleanly, no orphans).
- 🍪 **Multi cookie sets with auto-switch**: paste as many cookies.txt sets as you
  want (Admin → Cookie sets). If YouTube rejects one, the engine automatically
  switches to the next working set and remembers the last-good one.
- 📦 **Playlist delivery**: **One ZIP** (default) or separate MP3s —
  Admin → Engine settings.
- ⚡ **Fast UX**: link analyzed → MP3 auto-prefetches → click = ~0.1–2s; live
  progress (% + speed + ETA) streams into every row; failed tracks get one-tap
  Retry.
- 🎛 **Live engine settings** (Admin → Engine settings — no restart): max
  concurrent downloads (0=auto, 1–8), anti-rate-limit gap, **bot parallel sends**
  (1–4), playlist **auto-prefetch** (server pre-prepares the first 50 tracks after
  analysis — ON by default), and delivery: **Blob** (on-page save), **Native**
  (browser download-manager UI) or **ZIP** for playlists.
- 🤖 **Telegram bot (@tgscapper77373_bot)**: everything through BUTTONS — quality
  (320/256/192/128), **Download mode** button (🤖 Auto = asks per link · ✋ Manual
  = any link you send downloads INSTANTLY at the saved quality — no confirmations),
  playlist track picker (paged, tap-to-select ✓, All), **live progress edits**
  (▓▓▓░░ 45% · 1.2MiB/s · ETA 8s), **link queue** (send another link while busy →
  queued automatically), **Cancel anytime** (kills the active download, shows
  exactly what was skipped), failed tracks get a 🔁 Retry button. Mode + quality
  persist per chat across bot restarts (`data/tgbot-state.json`).
  Chunk system: tracks over 50MB arrive as ≤50MB parts (unlimited total size).
- 🔐 **Admin control room** (`/admin`): password login (bootstrap from `.env`
  `ADMIN_PASSWORD`, default `fahad`; changeable in the dashboard — stored hashed in
  `data/admin.json`). Cookie sets, engine settings, Telegram bot — all here,
  safely away from normal visitors. `api/cookies`, `api/settings`,
  `api/spotify-cookie` and `api/telegram` require the admin session. The bot-only
  `/api/fetch-audio` endpoint is protected by a shared **internal key**
  (`data/internal-key.json`, header `x-internal-key`) — it never exposes file
  paths unauthenticated.
- 🧹 **Auto-clean**: every finished download is deleted from the server ~60s after
  it's fully served (bot sends: the engine copy is released right after the bot's
  private snapshot, plus a 20-min sweeper safety net) — nothing piles up.
- 🖥 **Clean premium UI**: dark glassmorphism, no ads, fully responsive
  (iPhone-verified: no horizontal overflow at 390px).

## Tech Stack

- Next.js 16 (Pages Router UI + App Router API routes, standalone output)
- Tailwind CSS 4 + shadcn/ui
- yt-dlp (`--js-runtimes node`) + ffmpeg (MP3 conversion + chunk splitting)
- cloudflared (optional inbound HTTPS tunnel — secure context for the iOS
  clipboard API)

## Setup

```bash
# 1. install deps
npm install

# 2. engine binaries
pip install -U yt-dlp yt-dlp-ejs    # + ffmpeg on PATH + node ≥ 22

# 3. admin password (.env)
echo "ADMIN_PASSWORD=fahad" >> .env

# 4. run
npm run dev                    # dev server on :3000
npm run build && npm start    # production (standalone)
```

No PO-token provider and no proxy/mirror services are needed — the engine talks
to YouTube directly through yt-dlp (with the EJS JS-challenge solver) and falls
back across your cookie sets automatically.

## Admin

Open **/admin**, log in with the `.env` password (default `fahad`), then:

- **Cookie sets** — paste a `cookies.txt` (Netscape format; export with a browser
  extension like *Get cookies.txt LOCALLY* while signed into YouTube). Add as many
  sets as you like — one fails, the next takes over automatically. Verify buttons
  test each set live against YouTube.
- **Spotify cookie (sp_dc)** — optional; sharpens big-playlist Spotify matching.
- **Engine settings (live)** — max concurrent downloads (0 = auto, 1–8), gap
  between engine runs (anti rate-limit pacing), bot parallel sends (1–4),
  playlist auto-prefetch, and delivery (Blob / Native / ZIP). Saved settings live
  in `data/config.json` and apply to the very next run — no restart.
- **Telegram bot** — paste a @BotFather token → Connect. The bot runs detached
  (`scripts/tgbot.mjs`, logs in `data/tgbot.log`) and auto-heals.
- **Change password** — persists a scrypt hash to `data/admin.json` (also synced
  to `.env` when writable).

## Telegram bot quickstart

1. Talk to **@BotFather** → `/newbot` → copy the token.
2. Admin → Telegram bot → paste token → **Connect & replace bot**.
3. DM the bot any YouTube (or Spotify) link. Video → tap a quality button.
   Playlist → tap track numbers (✓ toggles), All, or a quality button first —
   then ⬇ Download. Progress streams live; send more links anytime (they queue);
   ✖ Cancel anywhere. /cancel shows the queue with per-item remove buttons.
4. **Download mode** — tap the `🤖 Download mode` button (or send `/mode`):
   - 🤖 **Auto** (default): every link asks for quality / tracks first.
   - ✋ **Manual**: set the quality once (e.g. 320 kbps) → from then on ANY
     video or playlist link starts downloading INSTANTLY at that quality —
     no confirmations, videos and whole playlists alike.

## How it works

```
YouTube : paste link → /api/info   (oEmbed + RSS + innertube "next" panel → full track list)
                  → /api/prefetch (cache warmer) → /api/download (engine) → MP3 → auto-clean

Spotify : paste link → /api/spotify-info (metadata → best YouTube match, cached per track)
                  → same engine as above
```

| Endpoint | Purpose |
|---|---|
| `POST /api/info` | Video / playlist metadata + full track list |
| `POST /api/spotify-info` | Spotify metadata → YouTube matches (admin-free, cached) |
| `POST /api/download` | Engine → MP3 stream, auto-cleaned after serving |
| `GET /api/download-file` | Same engine, native browser-download delivery |
| `POST /api/batch` + `GET /api/download-zip?id=` | Playlist ZIP delivery |
| `POST /api/prefetch` | Fire-and-forget cache warmer (single videos) |
| `POST /api/prefetch-batch` | Playlist cache warmer (admin opt-in) |
| `POST /api/settings` | Live engine settings (admin) |
| `GET /api/progress` | Live job progress (% + speed + ETA) |
| `POST /api/cancel` | Kill an in-flight engine job |
| `GET /api/status` | Engine health + queue state |
| `POST/GET/DELETE /api/admin/auth` | Admin login / session / password change |
| `GET/POST/DELETE /api/cookies` | Cookie-set management (admin-gated) |
| `GET/POST/DELETE /api/spotify-cookie` | sp_dc cookie (admin-gated) |
| `GET/POST/DELETE /api/telegram` | Bot lifecycle (admin-gated) |
| `POST /api/fetch-audio` | Internal (bot only): MP3 path by videoId — **x-internal-key required** |

## Deployment (AWS EC2 Ubuntu / any VPS)

Plain Node.js app — no platform lock-in, no RAM cap, no forced reverse proxy.

```bash
# on a fresh Ubuntu 22.04/24.04 server:
sudo bash scripts/setup-ubuntu.sh
```

The script installs Node 22 + yt-dlp (+ EJS solver) + ffmpeg, builds the app and
registers `tuneload.service` (systemd: starts on boot, auto-restarts on crash).
Full step-by-step guide (EC2 setup, security group, Telegram bot, port 80/443):
**[DEPLOY.md](DEPLOY.md)**.

Manual route: `npm install` → `npm run build` → `npm start` (uses
`.next/standalone/server.js`, `PORT` env, default 3000).

### HTTPS tunnel (iOS paste + secure context)

`systemd/tunnel-http.service` (see `tunnel/`) runs
`cloudflared tunnel --url http://127.0.0.1:3000 --protocol http2` — an
account-less Cloudflare quick tunnel that exposes the app on an
`https://<random>.trycloudflare.com` URL (no AWS security-group change needed;
outbound only). A quick-tunnel URL changes on service restart; for a permanent
name use a Cloudflare named tunnel with your own domain. Why it matters: iOS
Safari only exposes `navigator.clipboard` on HTTPS, so on the tunnel URL the
site's **Paste** button works with one tap.

### Engine env knobs (`.env`)

| Var | Default | Meaning |
|---|---|---|
| `ADMIN_PASSWORD` | — | /admin login password |
| `MAX_CONCURRENCY` | 4 | parallel yt-dlp runs (1–16) |
| `AUDIO_CACHE_GB` | 8 | MP3 cache hard cap (GB) |
| `AUDIO_CACHE_TTL_MIN` | 180 | cache age limit (minutes) |
| `PORT` | 3000 | listen port |

Secrets live outside the code: `data/cookies/cookies-N.txt`, `data/tgbot.json`,
`data/internal-key.json`, `.env` (all git-ignored).

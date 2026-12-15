# TuneLoder

**YouTube → MP3 / MP4 downloader** with a web app, a Telegram bot, an admin panel, and a shared server-side download engine. Built for a small self-hosted VPS: fast direct delivery, honest statuses, and hard resource caps so many users can download at once without the server falling over.

> Bengali-first UI. All user-facing text is intentionally in Bengali (বাংলা); code and docs are in English.

---

## Features

**Website**
- Paste a YouTube / YouTube Music / Spotify link → analyze → pick quality → download.
- Audio: MP3 up to 320 kbps (or honest "passthrough" m4a when the source already covers the request — no wasted re-encode).
- Video: real 144p–4K in MP4/WebM (yt-dlp format ladder + ffmpeg merge).
- Playlists: pre-prepared tracks, one ZIP (streaming, zero temp copies) or separate files.
- Browse YouTube (trending / music / gaming / search) without leaving the site.
- Native browser delivery (default): the file is handed to the browser's own download manager — zero JS memory, native progress, HTTP Range resume.
- Live progress: engine phase, percent, speed, ETA per job; global Downloads drawer that survives navigation.

**Telegram bot**
- Send any link (or use /search) → quality buttons → file delivered in-chat.
- Per-chat queues (persist across bot restarts), parallel delivery workers, honest progress edits, retry buttons.
- Commands: `/start` `/help` `/mode` `/quality` `/jobs` `/status` `/cancel` `/ip` `/link` `/search <name>`.

**Admin panel** (`/admin`, password-protected, Google sign-in optional)
- Engine settings: concurrency, queue cap, run pacing, delivery mode (native/blob), playlist delivery, auto-prefetch.
- Cookie sets (yt-dlp cookies.txt) + Google sign-in sessions with real YouTube probe verdicts and auto-switch.
- Network/Egress card (WARP ↔ direct, live stats), Telegram bot connect/disconnect, broadcast.
- Server downloads & clean: clean-limit setting (minutes, default 30), one-click full clean, live process history feed.

**Engine** (shared by site + bot)
- One gate: global concurrency, queue cap (honest "busy" instead of pile-ups), stall watchdog (90 s), 600 s hard cap, circuit breaker, cookie-set auto-switch with growing cooldowns, egress flip retry.
- On-disk cache (`data/audio`, 8 GB cap, oldest-out) + TTL sweeper (clean limit, default 30 min) + verified-save cleanup (files are removed ~45 s after a confirmed save).
- File integrity: ffprobe decides passthrough-vs-transcode from the REAL downloaded file; a file is only "done" after finalize (encode/merge) completes and the file exists with size > 0.

---

## Architecture

```
                    ┌──────────────┐        ┌──────────────────┐
  Browser ────────▶ │  Next.js app │◀──────▶│  Telegram bot     │
  (site + /admin)   │  (API routes)│        │  scripts/tgbot.mjs│
                    └──────┬───────┘        └────────┬─────────┘
                           │  shared backend          │ x-internal-key
                           ▼                          ▼
                    ┌─────────────────────────────────────┐
                    │  Engine (src/lib/ytd/providers.ts)   │
                    │  gate → cookie chain → yt-dlp →      │
                    │  ffprobe → ffmpeg (mp3/merge) →      │
                    │  data/audio cache → verify           │
                    └──────────────┬──────────────────────┘
                                   │
                 data/cookies/ · data/config.json · tunnelwatch (egress)
```

- **Delivery lifecycle** (what "ready" means): request → validate → metadata → format select → download → encode/merge → **ffprobe/file verification** → job marked done → only then is Save/stream available. `/api/progress` reports `ready` from the on-disk cache, never from a success message.
- **Native delivery** (`delivery: "native"`, default): the client polls until the file is on disk, then hands a GET to the browser's download manager (attachment headers, `X-Media-Size`, `Accept-Ranges`, 206 resume). iOS uses a same-page attachment navigation (a `window.open` blank tab caused Safari to cancel downloads — fixed in v0.3.10).
- **Blob delivery** (fallback): page-held fetch → blob → save (needed for iOS share-sheet flows).

## Technology stack

- Next.js 15 (App Router) + React 19 + TypeScript + Tailwind CSS 4
- Node ≥ 22 (bot + yt-dlp JS challenge runtime)
- yt-dlp + ffmpeg + ffprobe (system binaries)
- Telegram: long-polling `getUpdates` (no webhook), zero deps
- Zero runtime DB — JSON files under `data/` (config, sessions, queues, registries)

## Directory structure

```
src/app/api/          every backend route (download, download-file, batch, zip,
                      info, formats, progress, cancel, save-confirmed,
                      prefetch*, admin/*, settings, cookies, ytauth,
                      telegram, bot-broadcast, spotify-*, ytbrowse, egress,
                      status, internal-config)
src/lib/ytd/          engine + shared libs: providers (gate/cookies/cache),
                      jobs (live progress registry), meta, formats, verify,
                      zip, batch, cleanup (sweeper + cleanAll), settings,
                      admin (auth), google (OAuth), egress, activity (live
                      history), ratelimit, internalkey, botsupervisor
src/pages/            index (site), browse (YouTube browser), admin (panel)
src/components/       dl-manager (drawer), dl-sheet (quality sheet), ui/
scripts/tgbot.mjs     Telegram bot (single file, zero deps)
scripts/tests/        tgbot_mock_test.mjs (17 checks), api_audit_test.mjs (28 checks)
scripts/setup-ubuntu.sh  one-shot server installer (systemd + build + bot)
data/                 runtime state (config.json, cookies/, audio/, keys) — gitignored
```

## Requirements

- Ubuntu 22.04+ (or any Linux) with **1 GB+ RAM** (2 GB comfortable)
- Node.js ≥ 22, npm
- ffmpeg + ffprobe on PATH
- yt-dlp on PATH (a recent release; the JS challenge solver needs Node ≥ 22)
- (optional) cloudflared for a public tunnel, Cloudflare WARP for egress

## Installation (fresh server)

```bash
# as root or a sudo user
bash scripts/setup-ubuntu.sh
```

The installer: creates `.env` (see below), installs dependencies, builds the app, installs systemd units (`tuneload.service` web+bot, `tunnel-http.service` cloudflared quick tunnel, `tunnelwatch.service` egress watchdog), and starts everything. The admin password is written into `.env` — **it is never printed**; view it with `cat .env` and change it from `/admin` after the first login.

## Local development

```bash
cp .env.example .env      # set ADMIN_PASSWORD
npm install
npm run build && npm start          # production build (matches deploy)
# or: npm run dev                    # dev server
node scripts/tgbot.mjs              # bot (needs a token via /admin or data/tgbot.json)
```

The bot finds the web app at `http://127.0.0.1:3000` and authenticates with the shared key in `data/internal-key.json` (auto-created by the app).

## Environment configuration (.env)

Copy `.env.example` → `.env`. Every variable is documented inline there. The essentials:

| Variable | Meaning |
| --- | --- |
| `ADMIN_PASSWORD` | bootstrap password for `/admin` (random one generated into `data/admin-bootstrap.txt` if empty) |
| `MAX_CONCURRENCY` | parallel yt-dlp jobs (0 = auto: 2 with cookies, 4 without) |
| `AUDIO_CACHE_GB` / `AUDIO_CACHE_TTL_MIN` | cache size cap / fallback TTL (live clean limit is admin-configurable) |
| `TL_APP_DIR` | pins the data dir when the standalone server chdirs (set by systemd) |
| `YTDLP_BIN` / `FFMPEG_BIN` / `YTDLP_JS_RUNTIME` | binary overrides |
| `TG_ALLOWED_IDS` | optional bot user allow-list (unset = open to everyone) |
| `TG_ADMIN_IDS` | optional infra-command gate (`/ip`, `/link`) — proxy URLs are credential-redacted regardless |
| `TRUSTED_ORIGIN` | optional pin (e.g. `https://xxx.trycloudflare.com`) so forwarded headers can't steer OAuth redirects |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_ADMIN_EMAILS` | headless fallback for Google admin sign-in |
| `WARP_PROXY_URL` / `TUNNELWATCH_LOG` | egress tuning |

Runtime-tunable settings (concurrency, delivery, proxy, branding, clean limit…) are managed live from `/admin` and stored in `data/config.json` — they do **not** need `.env` entries.

## FFmpeg

```bash
sudo apt-get update && sudo apt-get install -y ffmpeg
ffmpeg -version          # PATH lookup; override with FFMPEG_BIN if needed
```

## Website startup / Telegram bot startup

Production (systemd, auto-restart on boot and crash):

```bash
systemctl start tuneload          # web app + bot (bot spawns if a token is set)
systemctl status tuneload
journalctl -u tuneload -f         # live logs
```

The bot is started from the admin panel (Telegram card → token → Connect) or automatically on boot when `data/tgbot.json` holds a token. Disconnect/kill: admin panel, or `pkill -f tgbot.mjs`.

## Tunnel setup

The public URL is a **cloudflared quick tunnel** (no account, fresh hostname on every restart):

- `tunnel-http.service` runs `cloudflared tunnel --url http://127.0.0.1:3000 --protocol http2 --no-autoupdate` with `Restart=always` — automatic start, automatic reconnection, no duplicate processes, clean shutdown.
- `tunnel-url.service` watches the journal and writes the **current URL** to `data/tunnel-url.json` within ~15 s of any restart — the bot's `/link` command reads this file first (instant, survives journald rotation).
- The engine never needs the public URL (bot ↔ app talk over localhost + internal key); only browsers use the tunnel.
- To use a custom domain instead, create a named Cloudflare tunnel and point `tunnel-http.service` at it — nothing else changes.

`/admin → Network/Egress` controls the OUTBOUND path (WARP ↔ direct) via `tunnelwatch.service`, which probes YouTube through each path and rotates automatically (WARP identity rotation max once/30 min, direct fallback after 2 fails, auto-heal back to WARP).

## Deployment (updates)

```bash
cd /home/ubuntu/tuneload
sudo systemctl stop tuneload
# replace source files, then:
npm install --no-audit --no-fund
npm run build
sudo systemctl start tuneload
```

`data/` survives redeploys (the systemd unit exports `TL_APP_DIR`; the standalone server chdirs into `.next/standalone` but keeps pointing at the real data dir).

## API documentation

All routes are JSON in/out unless noted. Auth classes: **public**, **admin** (HMAC cookie `tl_admin`), **internal** (`x-internal-key`, bot only).

| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/api/status` | GET | public | engine binaries, settings (proxy redacted pre-auth), queue snapshot |
| `/api/info` | POST | public | analyze a YouTube/Spotify URL (video/playlist/album) |
| `/api/formats` | POST | public | real format probe for one video |
| `/api/download` | POST | public | start/queue an engine job (honest 503 when busy) |
| `/api/download-file` | GET | public | stream a finished file (Range/206 resume, attachment headers, instant 202-reprocess when not ready) |
| `/api/progress` | GET | public | live job phase/pct/speed/eta/ready |
| `/api/cancel` | POST | public | cancel your job (rate-limited) |
| `/api/save-confirmed` | POST | public | device confirms save → server removes the cache copy |
| `/api/batch` | POST/GET | public | create/query a playlist ZIP batch |
| `/api/batch/cancel` | POST | public | cancel a running batch |
| `/api/download-zip` | GET | public | stream the ZIP (per-IP + global concurrency guarded) |
| `/api/prefetch`, `/api/prefetch-batch` | POST | public | pre-prepare tracks (double-capped) |
| `/api/ytbrowse` | GET/POST | public | trending/search feeds via yt-dlp |
| `/api/spotify-info` | POST | public | Spotify link → matched YouTube tracks |
| `/api/spotify-rematch` | POST | public | re-match one Spotify song |
| `/api/fetch-audio` | POST | internal | bot file fetch (returns a disk path) |
| `/api/internal-config` | GET | internal | bot reads botParallel/branding live |
| `/api/settings` | GET/POST | admin | every engine/admin setting (fully validated) |
| `/api/cookies`, `/api/cookies/verify` | GET/POST/DELETE | admin | yt-dlp cookie sets + real probe verdicts |
| `/api/ytauth` | GET/POST/DELETE | admin | Google sign-in sessions |
| `/api/telegram` | GET/POST/DELETE | admin | bot connect/disconnect/status |
| `/api/bot-broadcast` | GET/POST | admin | broadcast to all known chats |
| `/api/admin/clean` | POST | admin | manual full server clean (async, reports files/bytes) |
| `/api/admin/activity` | GET | admin | live process history feed |
| `/api/admin/auth` | GET/POST/DELETE | public/admin | login (rate-limited), change password, logout |
| `/api/admin/google/*` | GET/POST | admin/public-callback | OAuth admin sign-in |
| `/api/egress` | GET/POST | admin | WARP/direct snapshot + stats reset |

Input validation: every videoId matches `^[a-zA-Z0-9_-]{11}$`, bitrates/heights come from whitelists, titles/authors are sliced, JSON bodies are parsed defensively, zip entry names are sanitized (no Zip Slip). Rate limits (per-IP sliding windows) guard login, info, formats, spotify-info, ytbrowse, batch, cancel, save-confirmed, download-zip.

## Admin panel setup

Open `/admin`, log in with the password from `.env` (or `data/admin-bootstrap.txt`), then **Change password**. Optional: connect a Google OAuth client (Admin → Google sign-in) for `admin@example.com`-style allow-listed login. Every card works live — settings apply to the very next download without restarts.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| "Server busy" on download | queue at cap by design — wait or raise `/admin → Queue cap` |
| Download restarts from zero | client lost the connection; native downloads resume via Range automatically |
| iOS: file not in Downloads | check **Files app → Safari Downloads**; progress is the address-bar download icon |
| Bot: "server busy" retries | engine queue full — same cap as the site; it retries with backoff |
| Bot disconnect loop | leftover instance holding the lock — `/admin → Telegram` Disconnect then Connect (kills all old PIDs) |
| Everything fails at once | check `/admin → Network/Egress` (WARP likely flagged — tunnelwatch rotates automatically; flip to direct to force) |
| Tunnel URL changed | that is quick-tunnel behavior; `/link` in the bot always returns the live URL |
| Disk filling | `/admin → Server downloads & clean → এখনই Full Clean`; lower the clean limit; cache cap is `AUDIO_CACHE_GB` |

## Common errors and solutions

- **`yt-dlp: command not found`** → install yt-dlp or set `YTDLP_BIN`.
- **`ffmpeg merge failed`** → install ffmpeg; video ladder falls back across containers automatically.
- **502 from the tunnel** → app down (`systemctl status tuneload`) or still building.
- **`Wrong password` on /admin** → `.env` `ADMIN_PASSWORD`, or reset by deleting `data/admin.json` (falls back to `.env`/bootstrap).
- **YouTube "Sign in to confirm you're not a bot"** → add a cookie set (`/admin → Cookies`) — the engine auto-switches and cools down rejected sets.

## Security recommendations

- Change the admin password; keep `.env` and `data/` out of any repo (already gitignored, keys are 0600).
- Set `TG_ALLOWED_IDS` to make the bot private; set `TG_ADMIN_IDS` to lock `/ip` `/link` to you.
- Set `TRUSTED_ORIGIN` once your tunnel hostname is stable.
- Keep yt-dlp updated (`yt-dlp -U` via cron) — YouTube changes break old versions.
- The server proxies YouTube through WARP by design; the direct IP is only a fallback — check `/ip` (admins) after incidents.

## Automated tests

```bash
node scripts/tests/tgbot_mock_test.mjs      # 17 bot-logic checks (no network)
sudo node scripts/tests/api_audit_test.mjs  # 28 API checks vs a running server
#   auth gates · input validation · rate limits · full download lifecycle ·
#   Range/206 resume proof · 3-way concurrency · ZIP pipeline · ytbrowse
```

## Known limitations

- Telegram upload speed is capped by Telegram itself (bot sends in ≤45 MB parts for big files).
- Quick-tunnel hostnames rotate on restart (by design of trycloudflare).
- Browser download outcomes are not observable from JS — the site shows "handed to browser ✓" and the browser's own manager shows true progress.
- The ZIP builder stores (no compression) — MP3/MP4 are already compressed; CRC pass adds one read per file.

# TuneLoad

A self-hosted media downloader with a responsive web app, a Telegram bot, and an
admin dashboard. It supports YouTube audio/video and Spotify link lookup, with
downloads handled by `yt-dlp` and `ffmpeg`.

Only download or convert media that you own or are authorized to use. You are
responsible for complying with the source service's terms and applicable law.

## Features

- Audio and video choices are probed from each video's available formats.
- Playlist audio downloads can be collected into a ZIP archive.
- Telegram bot supports audio/video downloads, per-chat preferences, queues,
  cancellation, and large-file chunk delivery.
- Admin dashboard manages the Telegram bot, cookie sets, engine settings, and
  site branding.
- A bounded job queue, on-disk cache, progress reporting, and cleanup help keep
  a single VPS responsive under concurrent requests.
- Optional Cloudflare Quick Tunnel support for a temporary public URL.

## Requirements

- Node.js 22 or newer and npm.
- Python 3 and `yt-dlp` with `yt-dlp-ejs`.
- `ffmpeg` (and `ffprobe`) available on `PATH`.
- A Linux server with systemd for the one-command VPS installer.

## Local setup

```bash
npm ci
python3 -m pip install -U yt-dlp yt-dlp-ejs
cp .env.example .env
```

Set a long, unique `ADMIN_PASSWORD` in `.env`, then run:

```bash
npm run dev
```

Open `http://localhost:3000`. If `ADMIN_PASSWORD` is blank, the app generates
a random bootstrap password on first start and logs it once; it is also stored
in `data/admin-bootstrap.txt`. Change it from `/admin` after signing in.

## Production setup (Ubuntu/Debian VPS)

From a fresh Ubuntu 22.04/24.04 or compatible Debian server, run:

```bash
sudo bash scripts/setup-ubuntu.sh
```

The installer installs the runtime and media tools, creates a secure `.env` if
needed, builds the app, and enables the `tuneload` systemd service. The app is
available on port 3000 by default. Configure your firewall and a TLS reverse
proxy before sharing a permanent public deployment.

### Optional automatic Quick Tunnel

Cloudflare Quick Tunnels create a temporary public HTTPS URL without a domain
or Cloudflare account. They are intended for previews and testing; the URL can
change after a restart and is not a production hostname. The tunnel is **off by
default**.

To install and start it, either set this in `.env` before running the main
installer:

```dotenv
ENABLE_QUICK_TUNNEL=true
```

or run it separately after the app is installed:

```bash
sudo bash scripts/setup-tunnel.sh
```

The systemd service starts on boot and restarts automatically. Read the current
URL from:

```bash
journalctl -u tuneload-tunnel -f
```

The tunnel exposes the app to the public internet. Use a strong admin password
and do not add private cookies or credentials to a preview server.

### Service operations

```bash
sudo systemctl status tuneload
sudo systemctl restart tuneload
journalctl -u tuneload -f
```

To stop/remove the optional tunnel:

```bash
sudo systemctl disable --now tuneload-tunnel
```

## Configuration

Copy `.env.example` to `.env`. Important settings:

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_PASSWORD` | generated if empty | Initial admin login password |
| `PORT` | `3000` | HTTP port |
| `HOSTNAME` | `0.0.0.0` | Listen address |
| `MAX_CONCURRENCY` | `4` | Engine concurrency fallback |
| `AUDIO_CACHE_GB` | `8` | Maximum audio cache size |
| `AUDIO_CACHE_TTL_MIN` | `180` | Cache age limit in minutes |
| `ENABLE_QUICK_TUNNEL` | `false` | Install the optional public Quick Tunnel |

Runtime state and secrets are kept under the ignored `data/` directory and in
`.env`; do not commit either. Admin-adjustable settings are stored in
`data/config.json`. A password changed in `/admin` is stored as a scrypt hash
in `data/admin.json`; that hash overrides the bootstrap password in `.env`.

## Telegram bot

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Sign in to `/admin`, open the Telegram section, and connect the bot token.
3. Send a supported media link to the bot and use the inline buttons.

The token is stored locally in `data/tgbot.json`. Keep it private. The bot runs
under the app's supervisor and is restarted with the service.

## Development checks

```bash
npm test
npm run lint
npm run typecheck
npm run build
```

For deployment details and the optional WARP egress watchdog, see
[DEPLOY.md](DEPLOY.md) and [tunnel/README.md](tunnel/README.md).

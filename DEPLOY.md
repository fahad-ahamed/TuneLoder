# VPS deployment

The supported deployment target is a Linux VPS with systemd. The installer
expects a Debian/Ubuntu-compatible distribution and root access.

## Install

```bash
git clone https://github.com/fahad-ahamed/TuneLoder.git
cd TuneLoder
sudo bash scripts/setup-ubuntu.sh
```

The installer installs Node.js, `yt-dlp`/`yt-dlp-ejs`, and `ffmpeg`, creates
`.env` with a random admin password if it does not exist, builds the app, and
enables the `tuneload` systemd service. Save the generated password printed by
the installer. The app listens on port 3000 by default; open that port only if
you intend to access the app directly.

Before deploying, you can configure `.env` (see [.env.example](.env.example)).
Set `PORT` if needed and choose a strong `ADMIN_PASSWORD`. For normal
production, put the app behind a TLS reverse proxy such as Caddy or Nginx and
restrict direct access to the app port.

## Temporary public preview

For testing without a domain, the optional Cloudflare Quick Tunnel can publish
a temporary HTTPS endpoint:

```bash
sudo bash scripts/setup-tunnel.sh
journalctl -u tuneload-tunnel -f
```

Copy the `https://…trycloudflare.com` hostname from the tunnel log. The service
restarts automatically, but Quick Tunnel URLs are temporary and can change.
This exposes the entire app publicly; use a strong admin password and never
load production cookies or Telegram credentials into an untrusted preview.
To disable the tunnel:

```bash
sudo systemctl disable --now tuneload-tunnel
```

To have the main installer set it up automatically, set
`ENABLE_QUICK_TUNNEL=true` in `.env` before running `setup-ubuntu.sh`.

## Operations

```bash
sudo systemctl status tuneload
sudo systemctl restart tuneload
journalctl -u tuneload -f
```

Application data (including admin state, the bot token, cookies, and media
cache) is stored under `data/`. Back up this directory securely; never commit
it to source control.

## Download capacity

Concurrency and queue limits are configurable in `/admin`. The application
uses local disk for its cache and state; a single instance does not share jobs
or cache across multiple VPS nodes. Size RAM, storage, and network capacity for
the workload, and keep a conservative concurrency setting on small machines.

## YouTube egress troubleshooting

Some hosting-provider IPs may be challenged by YouTube. You can configure a
proxy under `/admin → Engine settings`. The optional WARP egress watchdog is
documented in [tunnel/README.md](tunnel/README.md); it is separate from the
public HTTPS Quick Tunnel and requires WARP to be installed and configured.

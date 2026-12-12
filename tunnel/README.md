# Tunnel options

TuneLoad has two separate networking features:

- **Quick Tunnel** publishes the web app over a temporary public HTTPS URL.
  Install it with `sudo bash scripts/setup-tunnel.sh`; see the top-level
  [deployment guide](../DEPLOY.md).
- **TunnelWatch** optionally switches the download engine between a configured
  WARP SOCKS proxy and direct egress. It does not publish the website and is
  not required for normal operation.

## Optional WARP egress watchdog

TunnelWatch assumes Cloudflare WARP is already installed in proxy mode and
listening locally. It probes YouTube through WARP and direct egress, updates
`settings.proxyUrl` in the app's `data/config.json`, and retries periodically.
The app reads settings for each engine run, so a change applies without an app
restart.

Install and connect WARP using Cloudflare's current instructions for your
distribution. Confirm the local proxy is reachable before enabling the
watchdog. The default proxy URL is `socks5://127.0.0.1:40000`; override it with
`WARP_PROXY` if your setup differs.

Configure the service's environment file with the absolute application path:

```bash
sudo install -d -m 0755 /etc/tuneload
printf 'TL_APP_DIR=%s\n' "$(pwd)" | sudo tee /etc/tuneload/tunnelwatch.env
sudo chmod 600 /etc/tuneload/tunnelwatch.env
```

Additional optional values in that file:

```dotenv
WARP_PROXY=socks5://127.0.0.1:40000
YTDLP_BIN=yt-dlp
YTDLP_COOKIE_FILE=/path/to/data/cookies/cookies-1.txt
TUNNELWATCH_LOG=/var/log/tunnelwatch.log
```

If the cookie file is absent, the watchdog probes without cookies. It runs as
root because WARP identity operations require elevated access.

Enable the service:

```bash
sudo cp tunnel/tunnelwatch.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tunnelwatch
sudo systemctl status tunnelwatch
```

View service logs with `journalctl -u tunnelwatch -f`. Probe intervals and
failure thresholds are constants near the top of `tunnelwatch.py`.

## Files

| File | Purpose |
| --- | --- |
| `tunnelwatch.py` | Optional WARP/direct egress watchdog |
| `tunnelwatch.service` | systemd unit for TunnelWatch |
| `tunnel-http.service` | Legacy unit name for existing Quick Tunnel installs |
| `tuneload.service` | Example unit; the main installer generates its own |

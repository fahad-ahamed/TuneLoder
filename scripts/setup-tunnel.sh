#!/usr/bin/env bash
# Install an optional, no-account Cloudflare Quick Tunnel for a self-hosted app.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run with sudo: sudo bash scripts/setup-tunnel.sh" >&2
  exit 1
fi

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_DIR"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "==> Installing cloudflared from Cloudflare's APT repository"
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
    | gpg --dearmor --yes -o /usr/share/keyrings/cloudflare-main.gpg
  printf '%s\n' \
    'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -y
  apt-get install -y --no-install-recommends cloudflared
fi

cat > /etc/systemd/system/tuneload-tunnel.service <<EOF
[Unit]
Description=TuneLoad Cloudflare Quick Tunnel
After=network-online.target tuneload.service
Wants=network-online.target tuneload.service

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=/bin/bash ${APP_DIR}/scripts/start-quick-tunnel.sh
Restart=always
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now tuneload-tunnel.service
echo "Tunnel started. Find its current public URL with:"
echo "  journalctl -u tuneload-tunnel -f"
echo "Quick Tunnel hostnames are temporary and can change after a restart."

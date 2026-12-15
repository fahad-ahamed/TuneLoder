#!/bin/bash
# tunnel-url-watcher — the quick tunnel gets a NEW hostname on every
# cloudflared restart; journald is the only source of truth. This watcher
# notices the change within 15s and writes data/tunnel-url.json so the
# Telegram bot's /link answers instantly (and survives journald rotation).
set -u
TARGET=/home/ubuntu/tuneload/data/tunnel-url.json
LAST=""
while true; do
  URL=$(journalctl -u tunnel-http --no-pager -n 2000 -o cat 2>/dev/null \
        | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1)
  if [ -n "$URL" ] && [ "$URL" != "$LAST" ]; then
    LAST="$URL"
    AT=$(date +%s000)
    printf '{"url":"%s","at":%s}' "$URL" "$AT" > "$TARGET.tmp" && mv "$TARGET.tmp" "$TARGET" || true
  fi
  sleep 15
done

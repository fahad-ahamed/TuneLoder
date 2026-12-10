#!/bin/bash
# yt-dlp wrapper: passthrough unless mirror key exists AND a real download run fails.
REAL=/usr/local/bin/yt-dlp.real
KEYFILE=/etc/tuneload/mirror_api.key
LOG=/var/log/mirror_fallback.log

# no key yet (or no real binary) -> behave exactly like yt-dlp
if [ ! -s "$KEYFILE" ] || [ ! -x "$REAL" ]; then
  exec "$REAL" "$@"
fi

"$REAL" "$@"
rc=$?
[ $rc -eq 0 ] && exit 0

# collect args: only fall back for real download attempts
URL=""; OUTTPL=""; NEXT_IS_O=0; SIM=0
for a in "$@"; do
  if [ "$NEXT_IS_O" = 1 ]; then OUTTPL="$a"; NEXT_IS_O=0; continue; fi
  case "$a" in
    -o|--output) NEXT_IS_O=1 ;;
    --simulate|--dump-json|--dump-single-json|--print*|--flat-playlist) SIM=1 ;;
    https://www.youtube.com/watch?v=*|https://youtu.be/*|https://m.youtube.com/watch?v=*) URL="$a" ;;
  esac
done
[ "$SIM" = 1 ] && exit $rc
[ -z "$URL" ] && exit $rc
printf %s "$OUTTPL" | grep -qF '%(ext)s' || exit $rc

KEY=$(tr -d '[:space:]' < "$KEYFILE")
VID=$(printf %s "$URL" | sed -n 's|.*/watch[?&].*v=\([^&]*\).*|\1|p')
[ -z "$VID" ] && VID=$(printf %s "$URL" | sed -n 's|^https://youtu\.be/\([^?&/]*\).*|\1|p')
TARGET=$(printf %s "$OUTTPL" | sed 's/%(ext)s/mp3/')
ENCURL="https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D${VID}"
echo "[mirror] yt-dlp failed (rc=$rc) -> mirror API job for $VID" | tee -a "$LOG"
RESP=$(timeout 30 curl -s -H "Accept: application/json" "https://p.savenow.to/api/v2/download?apikey=${KEY}&format=mp3&url=${ENCURL}")
PURL=$(printf %s "$RESP" | python3 -c '
import sys,json
try: d=json.load(sys.stdin)
except Exception: d={}
p=d.get("progress_url") or (d.get("data") or {}).get("progress_url") or ""
print(p)' 2>/dev/null)
case "$PURL" in
  "") echo "[mirror] job create failed: $RESP" | tee -a "$LOG"; exit $rc ;;
  http*) : ;;
  /*) PURL="https://p.savenow.to${PURL}" ;;
esac
for i in $(seq 1 60); do
  sleep 3
  J=$(timeout 20 curl -s -H "Accept: application/json" "$PURL")
  DURL=$(printf %s "$J" | python3 -c '
import sys,json
try: d=json.load(sys.stdin)
except Exception: d={}
u=d.get("download_url") or (d.get("data") or {}).get("download_url") or ""
print(u)' 2>/dev/null)
  if [ -n "$DURL" ]; then
    echo "[mirror] file ready -> $TARGET" | tee -a "$LOG"
    if timeout 240 curl -sL -o "$TARGET" "$DURL" && [ -s "$TARGET" ]; then
      echo "[mirror] OK $(stat -c%s "$TARGET") bytes" | tee -a "$LOG"; exit 0
    fi
    echo "[mirror] file download failed" | tee -a "$LOG"; exit $rc
  fi
  DONE=$(printf %s "$J" | python3 -c '
import sys,json
try: d=json.load(sys.stdin)
except Exception: d={}
print(d.get("progress",""))' 2>/dev/null)
  [ "$DONE" = "1000" ] && { echo "[mirror] job finished without url: $J" | tee -a "$LOG"; exit $rc; }
done
echo "[mirror] poll timeout for $VID" | tee -a "$LOG"
exit $rc

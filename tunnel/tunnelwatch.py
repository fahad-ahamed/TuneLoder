#!/usr/bin/env python3
"""TunnelWatch — keeps TuneLoad's YouTube downloads alive by auto-managing the
engine's egress path.

Policy:
  1. PREFERRED path = Cloudflare WARP (socks5://127.0.0.1:40000). Consumer-grade
     Cloudflare egress is dramatically less likely to be bot-flagged than the
     AWS datacenter IP.
  2. FALLBACK path = direct (proxyUrl "" — the server's own IP), used the moment
     WARP stops passing probes while direct still works.
  3. If WARP itself gets flagged: rotate the WARP identity
     (warp-cli registration new → fresh egress IP), max once per 30 min.
  4. Whatever happens, when a healthy path reappears the watcher moves the
     engine back onto WARP automatically.

The engine re-reads data/config.json for every yt-dlp spawn (getSettings() has
no cache), so rewriting proxyUrl here applies to the very next download with no
restart. Runs as a systemd service (tunnelwatch.service).
"""
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

APP_DIR = Path(os.environ.get("TL_APP_DIR", Path(__file__).resolve().parents[1]))
DATA_DIR = Path(os.environ.get("TL_DATA_DIR", APP_DIR / "data"))
CONFIG = Path(os.environ.get("TL_CONFIG_FILE", DATA_DIR / "config.json"))
WARP_PROXY = os.environ.get("WARP_PROXY", "socks5://127.0.0.1:40000")
YTDLP = os.environ.get("YTDLP_BIN", "yt-dlp")
COOKIE = Path(os.environ.get("YTDLP_COOKIE_FILE", DATA_DIR / "cookies" / "cookies-1.txt"))
PROBE_VIDEO = os.environ.get(
    "TUNNELWATCH_PROBE_VIDEO", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
)
LOG = os.environ.get("TUNNELWATCH_LOG", "/var/log/tunnelwatch.log")

INTERVAL = 180            # probe cycle
ROTATE_AFTER_FAILS = 3    # consecutive WARP failures before identity rotation
SWITCH_AFTER_FAILS = 2    # consecutive WARP failures before direct fallback
ROTATE_COOLDOWN = 1800    # max one WARP identity rotation per 30 min
PROBE_TIMEOUT = 75

warp_fails = 0
last_rotate = 0.0


def log(msg: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        with open(LOG, "a") as f:
            f.write(line + "\n")
    except Exception:
        pass


def probe(proxy_url: str) -> bool:
    """yt-dlp extraction-only probe; True = YouTube answered with formats."""
    args = [
        YTDLP,
        "--js-runtimes", "node",
        "--remote-components", "ejs:github",
        "--force-ipv4",
        "--no-warnings",
        "--no-playlist",
        "--simulate",
        "--socket-timeout", "15",
    ]
    if COOKIE.is_file():
        args += ["--cookies", str(COOKIE)]
    if proxy_url:
        args += ["--proxy", proxy_url]
    args.append(PROBE_VIDEO)
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=PROBE_TIMEOUT)
        out = r.stdout + r.stderr
        ok = r.returncode == 0 and "ERROR" not in out and "Requested format is not available" not in out
        return ok
    except subprocess.TimeoutExpired:
        return False


def current_proxy() -> str:
    try:
        with open(CONFIG) as f:
            d = json.load(f)
        return str(d.get("settings", {}).get("proxyUrl", "") or "")
    except Exception as e:
        log(f"WARN cannot read config: {e}")
        return WARP_PROXY  # assume preferred path rather than clobbering


def set_proxy(proxy_url: str) -> bool:
    """Atomic read-modify-write of the engine config; preserves all other keys."""
    try:
        with open(CONFIG) as f:
            d = json.load(f)
        d.setdefault("settings", {})["proxyUrl"] = proxy_url
        fd, tmp = tempfile.mkstemp(dir=CONFIG.parent, prefix=".config-")
        with os.fdopen(fd, "w") as f:
            json.dump(d, f, indent=2)
        os.chmod(tmp, 0o600)
        os.replace(tmp, CONFIG)
        return True
    except Exception as e:
        log(f"ERROR writing config: {e}")
        return False


def warp_rotate() -> bool:
    """Fresh WARP registration → new identity/egress IP. Returns True if connected."""
    global last_rotate
    log("rotating WARP identity (registration new)…")
    cmds = [
        ["warp-cli", "--accept-tos", "registration", "new"],
        ["warp-cli", "--accept-tos", "mode", "proxy"],
        ["warp-cli", "--accept-tos", "connect"],
    ]
    for c in cmds:
        try:
            r = subprocess.run(c, capture_output=True, text=True, timeout=60)
            if r.returncode != 0:
                log(f"ERROR warp-cli {' '.join(c[2:])}: {(r.stdout + r.stderr).strip()[:160]}")
                return False
        except Exception as e:
            log(f"ERROR warp-cli: {e}")
            return False
    time.sleep(15)
    try:
        r = subprocess.run(["warp-cli", "--accept-tos", "status"], capture_output=True, text=True, timeout=30)
        connected = "Connected" in (r.stdout + r.stderr)
    except Exception:
        connected = False
    last_rotate = time.time()
    log(f"WARP rotate done, connected={connected}")
    return connected


def cycle() -> None:
    global warp_fails
    cur = current_proxy()
    warp_ok = probe(WARP_PROXY)
    direct_ok = probe("")

    if warp_ok:
        if warp_fails:
            log(f"WARP healthy again after {warp_fails} fail(s)")
        warp_fails = 0
        if cur != WARP_PROXY:
            if set_proxy(WARP_PROXY):
                log(f"PATH SWITCH: '{cur or 'direct'}' → WARP (engine picks up on next spawn)")
        return

    warp_fails += 1
    log(f"WARP probe FAIL #{warp_fails} (direct={'PASS' if direct_ok else 'FAIL'})")

    # quick rescue: direct still fine → fall back now
    if warp_fails >= SWITCH_AFTER_FAILS and direct_ok and cur == WARP_PROXY:
        if set_proxy(""):
            log("PATH SWITCH: WARP → direct (WARP failing, direct healthy)")
        return

    # WARP itself flagged → try a fresh identity
    if warp_fails >= ROTATE_AFTER_FAILS and time.time() - last_rotate >= ROTATE_COOLDOWN:
        if warp_rotate():
            if probe(WARP_PROXY):
                warp_fails = 0
                log("WARP rotation fixed it — staying on WARP")
                if cur != WARP_PROXY and set_proxy(WARP_PROXY):
                    log("PATH SWITCH: → WARP (rotated identity healthy)")
                return
            log("WARP rotation did not clear the flag")
        return

    # both failing → storm on every path; engine's own backoff rides it out
    if not direct_ok:
        log("both paths failing — YouTube-wide storm; keeping current path, will keep probing")


if __name__ == "__main__":
    log("tunnelwatch started — preferred=WARP, fallback=direct")
    if os.environ.get("TW_ONCE"):
        cycle()
        log("TW_ONCE cycle complete")
    else:
        while True:
            try:
                cycle()
            except Exception as e:
                log(f"ERROR cycle: {e}")
            time.sleep(INTERVAL)

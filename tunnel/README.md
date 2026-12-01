# TuneLoad Tunnel — Cloudflare WARP egress + TunnelWatch

YouTube flags **datacenter IPs** (AWS, GCP, …) as bots and throttles or rejects
extraction. TuneLoad's fix is a two-part tunnel:

1. **Cloudflare WARP in proxy mode** — a local SOCKS5 proxy on
   `socks5://127.0.0.1:40000`. All yt-dlp traffic egresses through a
   consumer-grade Cloudflare IP instead of the server's own IP, which is
   dramatically less likely to be bot-flagged.
2. **TunnelWatch** (`tunnelwatch.py`, runs as `tunnelwatch.service`) — a
   watchdog that probes YouTube through both paths every 3 minutes and
   automatically keeps the engine on whichever path actually works.

```
yt-dlp ──> socks5://127.0.0.1:40000 ──> Cloudflare WARP ──> YouTube
   │                 (preferred path)
   └──> direct (server IP)              (automatic fallback)
```

## How TunnelWatch decides (policy)

| Situation | Action |
|---|---|
| WARP probe passes | engine stays on / returns to WARP |
| WARP fails **2× in a row**, direct works | engine switched to **direct** immediately |
| WARP fails **3× in a row** (flagged identity) | WARP **identity rotation** (`warp-cli registration new` → fresh egress IP), max once / 30 min |
| Rotation fixes it | back on WARP |
| Both paths fail | YouTube-wide storm — keep current path, keep probing |

The engine re-reads `data/config.json` for every yt-dlp spawn, so a path
switch applies to the very next download — no restart needed. Every decision
is logged to `/var/log/tunnelwatch.log`.

## Connect the tunnel (step by step, Ubuntu 22.04/24.04)

### 1. Install Cloudflare WARP

```bash
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflare-client.list
sudo apt update && sudo apt install -y cloudflare-warp
```

### 2. Register + switch to proxy mode + connect

```bash
warp-cli --accept-tos registration new     # one-time: create device identity
warp-cli --accept-tos mode proxy           # proxy mode = local SOCKS5, NOT a full VPN
warp-cli --accept-tos connect
warp-cli status                            # expect: Status: Connected, Mode: Proxy (port 40000)
```

### 3. Verify the proxy actually egresses via WARP

```bash
curl -s --socks5-hostname 127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep -E '^warp|^ip'
# warp=on            ← WARP path active
```

### 4. Point TuneLoad's engine at the tunnel

Admin dashboard → **Engine settings → proxy URL**: `socks5://127.0.0.1:40000`
(or set `settings.proxyUrl` in `data/config.json`; an empty value = direct).

### 5. Install TunnelWatch

```bash
sudo cp tunnel/tunnelwatch.py /root/tunnelwatch.py
sudo cp tunnel/tunnelwatch.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tunnelwatch
```

Tune the policy by editing the constants at the top of `tunnelwatch.py`
(`INTERVAL`, `SWITCH_AFTER_FAILS`, `ROTATE_AFTER_FAILS`, `ROTATE_COOLDOWN`).

### 6. Check it is alive

```bash
systemctl status tunnelwatch
sudo tail -f /var/log/tunnelwatch.log     # probe results + PATH SWITCH lines
TW_ONCE=1 sudo -E python3 /root/tunnelwatch.py   # run a single probe cycle by hand
```

## Files

| File | Purpose |
|---|---|
| `tunnelwatch.py` | The watchdog source (pure Python 3 stdlib, no deps) |
| `tunnelwatch.service` | systemd unit (auto-start on boot, auto-restart on crash) |
| `tuneload.service` | The main app's systemd unit (reference for `scripts/setup-ubuntu.sh`) |

> `warp-cli` and `/root/` need sudo; TunnelWatch therefore runs as root. It
> only ever writes `settings.proxyUrl` inside `data/config.json` — atomically,
> preserving every other key.

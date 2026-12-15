# TuneLoad — Tunnel সিস্টেম গাইড (cloudflared + tunnelwatch + WARP)

এই সার্ভারে TuneLoad-এর পাবলিক HTTPS লিংক এবং ইন্টারনেট-এগ্রেস দুটো আলাদা সিস্টেম
সামলায়। এক নজরে:

```
ইউজারের ব্রাউজার ─HTTPS→ [tunnel-http: cloudflared quick tunnel] ─→ 127.0.0.1:3000 (TuneLoad)
TuneLoad engine (yt-dlp) ─→ [tunnelwatch: WARP ↔ direct egress rotation] ─→ YouTube
```

- **tunnel-http.service** — ইনবাউন্ড: বাইরের ভিজিটর যে URL দিয়ে সাইট খোলে।
- **tunnelwatch.service** — আউটবাউন্ড: YouTube যাতে ব্লক না করে সেজন্য ডাউনলোড
  ট্রাফিকের exit-path (WARP ↔ direct) অটো-রোটেট করে।
- **tunnel-vidpeek.service** — অন্য প্রজেক্টের টানেল (TuneLoad-এর সাথে সম্পর্ক নেই)।

---

## ১. Inbound tunnel — `tunnel-http.service`

Cloudflared **quick tunnel** (`--url`) — কোনো ডোমেইন বা Cloudflare অ্যাকাউন্ট
লাগে না, র‍্যান্ডম `https://<চার-শব্দ>.trycloudflare.com` URL দেয়।

Unit ফাইল: `/etc/systemd/system/tunnel-http.service`

```ini
[Unit]
Description=TuneLoad inbound HTTPS tunnel (cloudflared quick tunnel)
After=network-online.target tuneload.service
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/cloudflared tunnel --url http://127.0.0.1:3000 --protocol http2 --no-autoupdate
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

কমান্ড:

| কাজ | কমান্ড |
|---|---|
| বর্তমান পাবলিক URL | `journalctl -u tunnel-http --since "10 min ago" \| grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' \| tail -1` |
| Restart | `sudo systemctl restart tunnel-http` |
| লগ | `journalctl -u tunnel-http -f` |

**গুরুত্বপূর্ণ:** quick tunnel-এর URL **প্রতিবার restart-এ বদলায়**। সাইট থেকেও
`/admin` খুললে হেডারের লিংক সবসময় লাইভ; Telegram bot-এ `/link` লিখলে এই মুহূর্তের
লিংক পাওয়া যায়।

### ফিক্সড ডোমেইন চাইলে (ঐচ্ছিক)

নিজের ডোমেইন + Cloudflare named tunnel:

```bash
cloudflared tunnel login
cloudflared tunnel create tuneload
cloudflared tunnel route dns tuneload dl.example.com
# /etc/cloudflared/config.yml — ingress: dl.example.com → http://localhost:3000
# তারপর tunnel-http.service এর ExecStart বদলে: cloudflared tunnel run tuneload
```

Named tunnel-এ URL আর বদলায় না। সেই সাথে Google sign-in-এর redirect URI-ও
একবারেই ফিক্স হয়ে যায় (quick tunnel-এ প্রতিবার URL বদলালে Google Cloud Console-এ
register করা URI-ও আপডেট করতে হয়)।

## ২. Egress watchdog — `tunnelwatch.service`

স্ক্রিপ্ট: `/root/tunnelwatch.py` · লগ: `/var/log/tunnelwatch.log`

কী করে:

1. প্রতি নির্দিষ্ট সময়ে YouTube-এ একটা হালকা প্রোব পাঠায় (WARP দিয়ে)।
2. প্রোব ফেল করলে `warp-cli disconnect` → direct egress টেস্ট → কোনটা সুস্থ সেটায়
   PATH SWITCH করে; WARP আবার সুস্থ হলে ফিরে আসে।
3. Engine প্রতিটা yt-dlp spawn-এ বর্তমান path ব্যবহার করে (restart লাগে না)।
4. সব সুস্থ থাকলে চুপচাপ থাকে; সিদ্ধান্তগুলো `/var/log/tunnelwatch.log`-এ পড়া যায়:

```
PATH SWITCH: 'direct' → WARP (engine picks up on next spawn)
WARP healthy again after 9 fail(s)
```

Admin panel → **Engine settings → Proxy URL** ফাঁকা রাখলে engine tunnelwatch-এর
path ফলো করে; নিজে একটা proxy URL বসালে সেটাই `--proxy` হিসেবে যায় (override)।

### WARP নিজে চালু করতে

```bash
curl -fsSL https://pkg.cloudflareclient.com/install.sh | sudo bash
sudo warp-cli registration new          # আগের registration আছে থাকলে:
                                        # sudo warp-cli registration delete আগে চালান
sudo warp-cli mode proxy                # socks5://127.0.0.1:40000 এ লিসেন করে
sudo systemctl enable --now warp-svc
```

Bot-এ `/ip` লিখলে বর্তমান egress IP (WARP + direct), WARP state, tunnel URL আর
tunnelwatch-এর শেষ লগ একসাথে দেখা যায়।

## ৩. সব একসাথে restart করার ধাপ

```bash
sudo systemctl restart tuneload          # ওয়েব + bot supervisor
sudo systemctl restart tunnel-http       # নতুন পাবলিক URL (quick tunnel হলে)
sudo systemctl restart tunnelwatch       # egress watchdog
sudo warp-cli disconnect && sudo warp-cli connect   # WARP ঝামেলা হলে
```

## ৪. নিরাপত্তা নোট

- Quick tunnel-এর URL গোপন নয় — যে লিংকটা জানবে সে-ই সাইট দেখতে পারবে। Admin
  panel তবুও password/Google sign-in ছাড়া ঢোকা যায় না।
- Bot-টা পাবলিক রাখতে চাইলে `.env`-এ `TG_ALLOWED_IDS` দিয়ে শুধু নিজের Telegram
  id গুলো অনুমোদন করে দিন — নইলে যে-কেউ bot ব্যবহার করে `/ip` দিয়ে সার্ভারের
  egress IP/tunnel তথ্য দেখতে পারবে।
- tunnelwatch যেহেতু ডাউনলোড-ট্রাফিকের path বদলায়, ব্রাউজার→সার্ভারের ভিজিটর
  ট্রাফিক কখনো WARP দিয়ে যায় না — শুধু YouTube-bound ট্রাফিক যায়।

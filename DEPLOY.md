# TuneLoad — AWS EC2 Ubuntu ডিপ্লয় গাইড (any VPS-এও একই নিয়ম)

BasicDeploy-এর মতো 250 MB RAM lock, forced reverse proxy, HTML injection — কিছুই নেই
আর। এই version টা plain Node.js app — যেকোনো VPS-এ full performance-এ চলে।

## ১. EC2 instance তৈরি

- **AMI:** Ubuntu 22.04 / 24.04 LTS (64-bit x86)
- **Instance type:** `t3.small` (2 GB RAM) বা `t3.medium` (4 GB) — 250 MB-র মতো কোনো
  limit নেই; যত RAM অর্ডার করবেন ততটাই engine পাবে। `t2.micro`/free-tier-এও চলবে
  (1 GB RAM — একসাথে ২-৩টা download ঠিকঠাক)।
- **Storage:** 16–30 GB gp3 (MP3 cache রাখার জায়গা; চাইলে `.env`-এ `AUDIO_CACHE_GB`
  দিয়ে cap বাড়ান/কমান)।
- **Security group:** inbound খুলুন — `TCP 22` (SSH, শুধু আপনার IP), `TCP 3000`
  (ওয়েবসাইট)। HTTPS নিলে `TCP 80` + `TCP 443`-ও।

## ২. এক কমান্ডে ইনস্টল (recommended)

```bash
# আপনার লোকাল মেশিন থেকে কোড আপলোড করুন (zip হলে):
scp TuneLoder-clean-fast-source.zip ubuntu@<EC2_PUBLIC_IP>:~ 
ssh ubuntu@<EC2_PUBLIC_IP>

# EC2-তে:
cd ~ && unzip TuneLoder-clean-fast-source.zip -d tuneload && cd tuneload
sudo bash scripts/setup-ubuntu.sh
```

`setup-ubuntu.sh` যা যা করে (সব automatic):

1. ffmpeg + python3-pip ইনস্টল
2. Node.js 22 (NodeSource LTS)
3. `yt-dlp` + `yt-dlp-ejs` (JS-challenge solver)
4. `.env` তৈরি — র‍্যান্ডম `ADMIN_PASSWORD` জেনারেট করে দেখায় (নোট করে নিন)
5. `npm install` + production build (standalone)
6. **systemd service** (`tuneload.service`) — boot-এ auto-start, crash হলে auto-restart
7. Status + পরবর্তী নির্দেশনা প্রিন্ট করে

শেষ হলে ওয়েবসাইট: `http://<EC2_PUBLIC_IP>:3000` — অ্যাডমিন: `/admin`।

## ৩. Telegram bot চালু

1. `/admin`-এ login (setup-এ পাওয়া password) → **Telegram bot**
2. @BotFather-এর token পেস্ট → **Connect bot**
3. Bot আলাদা process হিসেবে চলবে, supervisor একা রেখে দিলেও crash-এ auto-restart
   করবে — VPS reboot হলেও systemd + supervisor দুই লেভেলে সব আবার চালু করবে।

## ৪. দরকারি কমান্ড

| কাজ | কমান্ড |
|---|---|
| লাইভ লগ | `journalctl -u tuneload -f` |
| Restart | `sudo systemctl restart tuneload` |
| বট লগ | `tail -f data/tgbot.log` |
| নতুন version ডিপ্লয় | কোড আপলোড → `npm run build` → `sudo systemctl restart tuneload` |
| Engine বন্ধ/চালু | `sudo systemctl stop tuneload` / `start` |

## ৫. পোর্ট 80/443-এ সরাসরি দিতে চাইলে (ঐচ্ছিক)

```bash
# সহজ উপায়: .env-এ PORT=80 দিয়ে restart
echo "PORT=80" | sudo tee -a /home/ubuntu/tuneload/.env
sudo systemctl restart tuneload
```

HTTPS চাইলে Nginx/Caddy reverse proxy + Let's Encrypt (certbot) — সাধারণ VPS
পদ্ধতি; কোনো প্ল্যাটফর্ম-নির্দিষ্ট কিছু লাগে না। Cloudflared quick tunnel +
egress watchdog-এর পূর্ণ গাইড: [TUNNEL.md](TUNNEL.md)।

## ৬. YouTube datacenter-IP নোট

AWS-এর IP থেকে YouTube মাঝে মাঝে "Sign in to confirm you're not a bot" বলে।
সমাধান ৩০ সেকেন্ডের: ব্রাউজারে YouTube-এ login → cookies.txt export →
`/admin → Cookie sets`-এ পেস্ট। Engine auto-switch বাকিটা সামলায়।

## ৭. Google sign-in চালু করা — Client ID/Secret কোথায় পাবেন (সম্পূর্ণ গাইড)

Admin panel-এ password-এর পাশাপাশি নিজের Google account দিয়ে ঢোকার জন্য একটা
**OAuth 2.0 Client ID + Secret** বানাতে হয়। সব ফ্রি, শুধু একটা Google account
লাগে। ধাপে ধাপে (প্রতিটা লিংক সহ):

**ধাপ ১ — Google Cloud project খুলুন** (<https://console.cloud.google.com/welcome>)

- উপরে ড্রপডাউন থেকে কোনো প্রজেক্ট বেছে নিন, না থাকলে নতুন বানান:
  <https://console.cloud.google.com/projectcreate>
- প্রজেক্টের নাম যা খুশি (যেমন `tuneload-admin`) — billing লাগবে না।

**ধাপ ২ — OAuth consent screen সেট করুন** (<https://console.cloud.google.com/auth/audience>)

1. **Get started** → App name: `TuneLoad Admin` → User support email: নিজের
   Gmail → Audience: হাতে **External** থাকলে সেটাই → Create।
2. **Publishing status: Testing** থাকলেই চলবে (শুধু test user-রা ঢুকতে পারবে —
   admin-এর জন্য এটাই দরকার)। নিচে **Test users** → **+ Add users** → আপনার
   Gmail যোগ করুন (TuneLoad নিজেও email allow-list চেক করে — দুই জায়গাতেই
   একই ইমেল রাখুন)।
3. কোনো extra scope লাগে না — TuneLoad শুধু `openid email profile` চায়।

**ধাপ ৩ — OAuth Client ID + Secret বানান** (<https://console.cloud.google.com/apis/credentials>)

1. **+ Create credentials** → **OAuth client ID**।
2. Application type: **Web application**।
3. **Authorized redirect URIs** — হুবহু এই URI বসান (নিজের সাইটের ঠিকানা সহ;
   /admin-এর Google sign-in card-এও এই URI দেখানো থাকে, সেখান থেকে কপি করলেই হয়):

   ```
   https://<আপনার-সাইটের-ঠিকানা>/api/admin/google/callback
   ```

   উদাহরণ: `https://fresh-words-here.trycloudflare.com/api/admin/google/callback`
   ⚠️ Quick tunnel ব্যবহার করলে URL restart-এ বদলায় → Google-এর এই লিস্টেও বদলে
   দিতে হয়। স্থায়ী সমাধান: নিজের ডোমেইন/named tunnel — দেখুন [TUNNEL.md](TUNNEL.md)।
4. **Create** চাপলে popup-এ **Client ID** (`…apps.googleusercontent.com`) আর
   **Client Secret** (`GOCSPX-…`) দেখাবে — দুটোই কপি করুন। পরে যেকোনো সময় পাবেন:
   <https://console.cloud.google.com/apis/credentials> → আপনার client → কপি আইকন।

**ধাপ ৪ — TuneLoad-এ বসান**

1. Password দিয়ে `/admin` unlock → ভিতরের **Google sign-in** card।
2. Client ID, Client Secret, allow-listed ইমেল (কমা দিয়ে একাধিক) বসিয়ে **Save** —
   card-এর নিচের **"Sign in with Google"** বাটন সাথে সাথে চালু হয়।
3. বাটনে ক্লিক → Google consent → ফিরে এসে একই ফুল-অ্যাডমিন session।

**ধাপ ৫ — সমস্যা হলে (common errors)**

| Google-এর এরর | কারণ | সমাধান |
|---|---|---|
| `redirect_uri_mismatch` | redirect URI হুবহু মেলেনি (স্ল্যাশ/http-https পার্থক্য) | Google-এর URI আর /admin card-এ দেখানো URI ক্যারেক্টারে মিলান |
| `access_blocked: app not verified` | Testing mode + আপনার Gmail test user না | ধাপ ২-এর Test users-এ ইমেল যোগ করুন |
| `invalid_client` | Client ID/Secret ভুল বা delete হয়েছে | Credentials পেজ থেকে আবার কপি করে card-এ বসান |
| সাইন-ইন সফল কিন্তু admin ঢুকল না | ইমেল allow-list-এ নেই | /admin card-এ সেই ইমেল যোগ করুন |
| অন্য এরর | — | এররটা login card-এ `?google_error=…` হয়ে দেখায় — সেটা পড়ে উপরের টেবিল মেলান |

রেফারেন্স: Google-এর OpenID Connect ডক
<https://developers.google.com/identity/openid-connect/openid-connect> —
TuneLoad এই standard-ই ফলো করে (id_token, Google-এর public JWKS দিয়ে
signature+iss+aud+exp+email_verified যাচাই)।

Login screen-এ কোনো Google বাটন ইচ্ছাকৃতভাবে নেই (public page password-only) —
সেটআপ/বাটন থাকে ভিতরের card-এ, OAuth সমস্যার এরর দেখা যায় login card-এ।

## ৮. Telegram bot নিরাপদ রাখা (recommended)

Bot পাবলিক থাকলে যে-কেউ খুঁজে নিয়ে ব্যবহার করতে পারে (`/ip`, `/link` দিয়ে
সার্ভারের নেটওয়ার্ক তথ্যও দেখতে পারে)। শুধু নিজের জন্য রাখতে `.env`-এ:

```bash
# @userinfobot থেকে নিজের Telegram user id নিন:
TG_ALLOWED_IDS=123456789
sudo systemctl restart tuneload   # supervisor বটকে নতুন config-এ রিস্টার্ট করবে
```

অনুমোদিত ছাড়া অন্য কেউ কিছু পাঠালে bot "⛔ এই bot টা private" বলে বাদ দেবে।

## ৯. Fresh git history (ঐচ্ছিক)

`.gitignore` অন্তর্ভুক্ত — পুরনো কোনো history নেই। নতুন repo হিসেবে শুরু করতে:

```bash
git init && git add -A && git commit -m "TuneLoad v0.3.0 — VPS edition"
git remote add origin <your-repo-url> && git push -u origin main
```

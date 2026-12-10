# TuneLoder — Cleanup Log

## 2026-12-10 (রাত) — থ্রটল-ওয়ার রেজিলিয়েন্স + অডিও পাসথ্রু + বড়-ফাইল UX

**ব্যবহারকারীর ৩টি প্রশ্ন, মেপে উত্তর:**

১. **"AWS bandwidth অনেক high, download speed slow কেন?"** — ব্যবহারকারীর দোষ না, AWS-ও slow
না। মাপা: direct fetch **7.9 MB/s**, WARP proxy দিয়ে **2 MB/s**। YouTube datacenter IP
(AWS) bot-check করে — cookie দিয়েও ("Sign in to confirm you're not a bot"), তাই সব রান
consumer-গ্রেড WARP টানেল ঘুরে যায়। আরও খারাপ: চেকটা **ভিডিও-নির্দিষ্ট ও সময়-নির্দিষ্ট** —
একই ভিডিও 17:07-এ নামল, এক ঘণ্টা পর সব player client থেকে bot-check খেলো। পুরনো probe ফেল
হলে 45–75s ঝুলত — এটাই "get track হতে সময় লাগে"-র বড় কারণ।

২. **"বড় ফাইল part হয়ে কেন আসে?"** — Telegram Bot API-র hard limit: এক upload request
≤ 50 MB। >45MB ফাইল ffmpeg stream-copy-তে ≤45MB parts-এ ভেঙে পরপর আসে (re-encode নেই,
quality অক্ষত); website-এ এই limit নেই।

৩. **"download+encode+merge অনেক সময় নেয়"** — 10-min ট্র্যাকে মাপা: MP3 re-encode
**15.3s** (প্রতি ভিডিও+bitrate-এ একবার, cache হয়) vs stream-copy remux **0.21s** (70×)।
Video merge আগেই stream-copy (1–3s)। মূল খরচ WARP download; দ্বিতীয় খরচ encode।

**আজকের ফিক্স:**
- **Egress-flip retry (`ytdlp-eflip`)**: retry round 2–3-এ, নরমাল ladder ফেল করলে একটা
  flipped-egress attempt (WARP-এর বদলে direct) + sticky cookie set + android/ios client —
  asymmetric flagging rescue, TunnelWatch-এর মিনিট-স্কেল rotation যা দেখতে পারে না।
  Cookie set না থাকলে flip skip (duplicate attempt এড়াতে)।
- **Probe ladder-এ android/ios rung** (engine-এ ছিল, probe-এ ছিল না — strict/VEMO ভিডিও
  website-এ 502 খেত অথচ engine নামাতো পারত)। ফেল এখন ~10s-এ সৎ error।
- **অডিও পাসথ্রু**: বেছে নেওয়া bitrate ≥ source-এর আসল bitrate হলে (probe cache থেকে)
  আসল m4a স্ট্রিম অক্ষত সার্ভ হয় — `-320s.m4a`, ফাইলনেম `… [source].m4a`, `audio/mp4`।
  ExtractAudio postprocessor বাদ → 15s encode শেষ, "320 on 130 source" fake upscale শেষ।
  Source-এর নিচের bitrate হলে আগের মতো MP3 encode। Cache prefix `-s` আলাদা রাখে।
- **বট: "🌐 একবারে পুরো ফাইল" লিংক**: parts পাঠানোর পর website লিংক (`/?url=…`) — সাইট
  লিংক auto-analyze করে, cache থেকে এক ফাইলে পুরো ডাউনলোড (size cap নেই)। Caption-এ
  সৎ "source m4a" লেবেল।
- **Website `/?url=` auto-open**: লিংক খুললেই analyze (browser-এ verify করা: টাইপিং ছাড়াই
  "Track ready")।
- `tunnel/` ops ফাইল রিফ্রেশ: tunnelwatch.py, systemd units (bgutil-pot সহ), yt-dlp
  wrapper + root config — reproducible setup-এর জন্য।

**Deploy-এর পরে verify:** services সব active, bot নতুন কোডে restart, mock tests **17/17**,
passthrough লাইভ (`dQw4w9WgXcQ` → `-320s.m4a`, header `audio/mp4`, cache hit), video
delivery অপরিবর্তিত (`[480p].mp4`), fresh 320 fetch **11s** (encode বাদ), `?url=` browser
flow OK।



## 2026-12-07 (evening) — সার্ভার-ডাউন আউটেজের রুট-কজ ফিক্স + মাল্টি-ইউজার লোড-শেডিং + Broadcast/Migration feature

**আউটেজ রুট-কজ (সব সমস্যার উৎস)**: বক্সে RAM মাত্র ৯০৮MB, swap নেই। ইঞ্জিনে কিউ-ক্যাপ
ছিল না — অনেক user একসাথে এলে অপেক্ষমাণ জব + খোলা HTTP রিকোয়েস্ট অবর্ণনীয়ভাবে জমত,
প্রতিটা yt-dlp `-N 16` কানেকশন খেত, আর আটকে থাকা ট্রান্সফার ৬০০ সেকেন্ট পর্যন্ত বসে থাকত।
ফলাফল: OOM-thrash → সাইট/বট/SSH/টানেল সব মরে যেত।

**লোড-শেডিং ফিক্স (providers.ts, settings.ts, রাউট)**:
- `queueCap` (default 12, admin-এডিটেবল): ক্যাপ ছাড়ালে N+1-তম জব সঙ্গে সঙ্গে
  honest **503 "সার্ভার ব্যস্ত"** — হ্যাং নয়।
- `/api/download` + `/api/fetch-audio` + `/api/download-file`: 503 busy রেসপন্স
  (`Retry-After` সহ); ওয়েবসাইট ১৫ সেকেন্ড পরপর ২ বার auto-retry করে।
- **স্টল-ওয়াচডগ**: yt-dlp ৯০ সেকেন্ড কোনো প্রগ্রেস না দিলে SIGKILL → retry/হোনেস্ট
  error ("logo-তে আটকে থাকা" শেষ)। পুরনো ৬০০s absolute cap ও আছে।
- `-N 16` → `-N 8`: প্রতি জবে কানেকশন অর্ধেক — মেমরি + WARP-কনটেনশন তীব্র কমে।
- কিউতে অপেক্ষারত জব `/api/progress`-এ `phase:"queued" + position` দেয় — সাইটে
  "⏳ queue #N", বটের স্ট্যাটাসে অবস্থান দেখা যায়।
- বক্সের জন্য সার্ভার config: `maxConcurrency=1`, `queueCap=8` + **১GB swap ফাইল**
  (deploy স্ক্রিপ্ট fstab সহ) — এখন থেকে লোড স্পাইকে বক্স মরবে না, শুধু ধীর হবে।

**বট ফিক্স**: engine 503 busy হলে fetchTrack ২০ সেকেন্ড গ্যাপে ৪ বার রিট্রাই করে
(ট্র্যাক fail নয়, "engine busy" লগ)।

**Broadcast / Migration (নতুন feature)**:
- বট প্রতিটা interaction-এ `data/tgbot-users.json` আপডেট করে — কারা বট ব্যবহার
  করছে তার রেজিস্ট্রি (0o600 PII-safe, ৫ মিনিট throttle)।
- `/admin → Broadcast`: সব user-কে একটা মেসেজ — admin API `POST /api/bot-broadcast`
  → `data/broadcast.json` → বট ১০ সেকেন্ড পরপর পোল করে ৩৫০ms পেসিং + retry_after
  honor করে পাঠায়; sent/failed সংখ্যা admin-এ দেখা যায়; stale "sending" ১৫ মিনিটে
  বন্ধ হয় (ডাবল-পিং নেই)।
- **Auto-migration**: বটের token বদলালে (admin → Telegram bot → connect) নতুন বট
  সেভ হওয়ার **আগে** পুরনো টোকেন দিয়ে সব known user-এর কাছে নতুন বটের লিংক চলে যায়
  ("🔔 নতুন বট চালু — t.me/<newbot>")। নতুন বট চালু হওয়ার পরে এটা পাঠানো যায় না
  (Telegram rule), তাই পুরনোটা থাকতে থাকতেই। রেজাল্ট broadcast.json-এ সেভ হয়।
- নতুন কমান্ড **/link**: ওয়েবসাইটের বর্তমান টানেল URL (quick tunnel বদলালে user
  সর্বশেষ লিংক নিতে পারবে)।
- টেস্ট: নতুন রিপো-বদ্ধ মক স্যুট `scripts/tests/tgbot_mock_test.mjs` — ১৩ অ্যাসারশন
  (registry, broadcast delivery + 429 retry + stale recovery, busy-retry, parsing)।
- lint: theme-toggle.tsx-এর পুরনো setState-in-effect error ঠিক (rAF defer)।

## 2026-12-07 — অডিট, বাগ ফিক্স, branding + colour grading feature, টেক্সট ক্লিনআপ (v0.3.2)

**ফিক্স (বাগ)**:
- tgbot.mjs: `sess.active` (বিদ্যমান নয়) → `sess.actives.size` — busy-অবস্থায় "queued"
  বার্তা এখন আসলেই দেখাবে।
- admin panel: runGapMs-এ 0 লিখলে 900 হয়ে যাওয়া বাগ → 0 থাকে 0 (খালি/NaN → 900)।
- index.tsx: folderPickerAvailable hydration-safe (state + useEffect)।
- cookieparse ডেড টার্নারি বাদ, download route কমেন্ট সংশোধন।

**Branding feature (/admin → Branding)**:
- Project name বদলালে website (header/footer/title) + Telegram bot-এর প্রতিটি
  মেসেজে নতুন নাম দেখায় (bot ৩০ সেকেন্ড পরপর internal-config থেকে নাম নেয়)।
- Custom colour grading: Accent 1/2 + Dark/Light page background — ৪টি colour
  picker + ৬টি preset (Rose/Blue/Green/Purple/Orange/Teal) + Reset। মান hex
  validate করা হয় (settings.branding), সাইট ও বট পরের লোড থেকেই নতুন রঙ দেখায়।
- ডিফল্ট = পুরনো TuneLoad look (rose gradient + zinc bg)।

**টেক্সট/UI ক্লিনআপ**:
- ওয়েবসাইট: hero এক লাইনে, "One engine" ও "Use it from anywhere" মার্কেটিং সেকশন
  বাদ, iPhone Shortcut recipe বাদ, FAQ ৮→৪ শর্ট প্রশ্ন, CTA ছোট।
- Admin panel: প্রতিটি সেটিং-এর বড় বাংলা ব্যাখ্যা এক-দুই লাইনে।
- Telegram bot: /start ও /help সংক্ষিপ্ত, mode বার্তা ছোট, প্রশ্ন/রিপ্লাই এক লাইনে —
  কোনো তথ্য/ফিচার বাদ যায়নি।

**vidpeek সরানো**: bot-এর /ip আর vidpeek tunnel দেখায় না — TuneLoad-এর নিজের
tunnel + TunnelWatch + WARP only। vidpeek নিজের প্রজেক্ট হিসেবে অক্ষত।

**Playlist slow তদন্ত**: বাস্তব মাপা সংখ্যা — একক ট্র্যাক ~১৪.৫ সে (10MB@320), ৩টি
একসাথে = ৮৫ সে (প্রতি ট্র্যাক ~২৮ সে): একই WARP pipe-এ parallel yt-dlp চলায়
throughput আরও খারাপ হয়। botParallel 4 → 2 এবং engine concurrency 2-ই সঠিক
(সেভ করা আছে) — এতে playlist-এর মোট সময় কমে।

**ক্লিনআপ**: scripts/*.bak, src/pages/index.tsx.bak-*, data/config.json.bak-prewarp বাদ।


## 2026-12-07 — Full audit + VidPeek colour grading port (v0.3.1)

**পুরো সোর্স অডিট**: সব API route, lib/ytd/*, tgbot.mjs, UI pages — প্রতিটি ফাইল পড়ে
ফাংশনাল টেস্ট হয়েছে (লাইভ API suite ৪১/৪১ ✓, বট mock suite ৫০/৫০ ✓, multi-user
concurrency, tunnels, WARP egress, real-bot লাইভ ট্রাফিক — সব পাস)।

**ফিক্স (বাগ)**:
- `tgbot.mjs` handleLink: `sess.active` (বিদ্যমান নয়) → `sess.actives.size` — এখন
  ব্যস্ত অবস্থায় "queued" কথাটা আসলেই দেখাবে (আগে queue খালি থাকলে সবসময় "started")।
- admin panel: runGapMs input-এ `0` লিখলে `Number(0)||900` প্রত্যাশাবিরুদ্ধে 900 হয়ে
  যেত — এখন 0 আসলেই 0 সেভ হয় (খালি/NaN → 900 fallback)।
- index.tsx: `folderPickerAvailable` render-time `typeof window` চেক SSR/CSR-এ
  ভিন্ন ছিল → state+effect করে hydration-safe।
- download route কমেন্ট ফিক্স (cache TTL 180 min) + cookieparse ডেড টার্নারি বাদ।

**VidPeek colour grading → TuneLoad** (হুবহু VidPeek প্যালেট):
- dark: bg #0f1115 · card #16181f/#1b1e27 · line #2a2e3a · tx #eef0f4 · mut #9aa1af
  light: bg #f5f6f8 · card #fff · line #e2e5ea · tx #181b21 · mut #5f6673
- এক অ্যাকসেন্ট পরিবার: 135° রোজ গ্রেডিয়েন্ট (dark #fb7185→#f43f5e, light
  #e11d48→#be123c) — `.vp-grad` ইউটিলিটি; সব primary বাটন/active chip/logo টাইল।
- **faster & smoother**: ৩টা বড় blur-গ্লো লেয়ার বাদ (স্ক্রলে প্রতি-ফ্রেম compositing
  ট্যাক্স) → এক সস্তা static CSS radial layer; Google Fonts (Geist) বাদ → VidPeek-র
  system font stack (Noto Sans Bengali সহ) = একটা render-blocking cross-origin
  রিকোয়েস্ট কম; html scroll-smooth; থিম টগলে 180ms fade (theme-anim); hover
  brightness-only; scrollbar অ্যাকসেন্ট-রোজ; manifest/theme-color #0f1115।
- ফাংশনাল কোডে কোনো হাত নেই — সব ফিচার আগের মতোই (বাদ পড়া ফিচার নেই)।

**ক্লিনআপ**: `scripts/tgbot.mjs.bak-*`, `src/pages/index.tsx.bak-20261126`,
`data/config.json.bak-prewarp` মুছে ফেলা হয়েছে।


## 2026-11-25 — YouTube datacenter-IP flag crisis + proxy escape hatch

**সমস্যা**: রাতারাতি YouTube সার্ভারের IP (16.59.194.9) কে hard bot-flag করেছে —
guest client → "Sign in to confirm you're not a bot" (HTTP 403), cookie session →
player response-এ audio/video format খালি (শুধু storyboard), পুরনো জনপ্রিয় ভিডিওতেও
একই। সব strategy (cookies-1/2, android/ios, tv, web_safari) ব্লকড → queue-র সব
fetch-audio 300s পর fail। আমাদের কোডের দোষ না — গতকাল 12:14-এ innertube 403 প্রথম
লক্ষণ, রাতে পূর্ণ ব্লক। বট-পাশের retry-লুপ ঠিকই কাজ করছিল (▶4 running)।

**করা হলো**:
- yt-dlp 2026.10.26 → 2026.11.23 (VPS system-wide, `--break-system-packages`) —
  প্রয়োজনীয় হাইজিন, তবে এই ব্লক version-সমস্যা ছিল না।
- **নতুন: `settings.proxyUrl`** — YouTube IP-flag এর escape hatch:
  - `providers.ts` (ডাউনলোড) + `meta.ts` (playlist/resolve) — প্রতি run-এ fresh
    পড়া হয় → admin-এ সেভ করলেই পরের ডাউনলোডে `--proxy` যোগ হয়, restart লাগে না।
  - `/api/settings` route validation: খালি = বন্ধ; নাহলে http/https/socks4/socks5/h2
    scheme বাধ্যতামূলক (ভুল scheme → 400, সাইলেন্ট ব্রেকেজ আটকাতে)।
  - Admin panel-এ "Download proxy (ঐচ্ছিক)" ইনপুট + বাংলা গাইড (residential/mobile
    proxy সুপারিশ, খারাপ proxy দিলে ডাউনলোড fail করবে, মুছলে আগের অবস্থা)।
- Deploy + verify: build 05:12:54 → restart 05:13:36 ✓; admin session দিয়ে e2e —
  invalid proxy 400 ✓, set 200 + roundtrip ✓, clear 200 ✓; gate রিসেট, বট retry-লুপ
  স্বাভাবিক।

**নোট**: cache খালি দেখানো স্বাভাবিক — `cleanup.ts` sweeper cache copy ৩ ঘণ্টা TTL-এ
মুছে (AUDIO_CACHE_TTL_MIN env, default 180; cap 8GB)। গতকালের 82 track মেয়াদোত্তীর্ণ।
Queue-র failed track গুলো run শেষে [🔁 Retry N failed] বাটনে এক ট্যাপে ফিরবে।

**PO token infra (bgutil) — প্রস্তুত কিন্তু আজকের ব্লক ভাঙেনি**:
- `bgutil-ytdlp-pot-provider` plugin (pip, system-wide) + token server (Brainicism
  repo → `/home/ubuntu/pot-provider/server`, node v22 build) → systemd
  `bgutil-pot.service` (enabled+active, port 4416, reboot-proof)।
- yt-dlp নিজেই plugin লোড করে (engine-এ কোনো কোড-পরিবর্তন ছাড়াই) — token mint
  সফল ("Generated IntegrityToken" → poToken ✓), কিন্তু YouTube এই IP-তে SABR-only /
  empty-formats enforcement চালু রেখেছে: ১২ player client × ২ cookie set × PO token ±
  × পুরনো/নতুন ভিডিও — **সব FAIL (storyboard-only)**। এটা IP-লেভেল enforcement;
  সমাধান proxy / IP বদল / YouTube-এর flag তোলা পড়া। Infra রাখা হয়েছে — যেদিন flag
  তুলবে বা proxy দিলে, PO token সেদিন থেকেই অতিরিক্ত protection হিসেবে স্বয়ংক্রিয়ভাবে
  কাজ করবে।

**শেষ রাউন্ড টেস্ট (সব FAIL — নিষ্পত্তিমূলক)**:
- cookies-1 + PO token (server চালুর পরে প্রথম টেস্ট) → FAIL — cookies-2-র মতো
  cookies-1-এর account-ও এই IP থেকে বার্ন হয়ে গেছে।
- android_vr (guest) + PO token → FAIL।
- অফিসিয়াল লাইভ Invidious instance তালিকা (GitHub instances.md, ১১টা instance,
  `?local=true` সহ) + ৩টা Piped API প্রোব → **সব dead/no-audio** — public mirror
  infra এই crackdown-এ মরে গেছে; বড় ডাউনলোডার সাইট/বটগুলো তাই paid residential
  proxy pool বা নিজস্ব clean-IP infra চালায়। আমাদের admin panel-এর proxy field ঠিক
  সেই পথ — proxy URL দিলেই কাজ শুরু (restart লাগে না)।

## v5 — BasicDeploy liberation + AWS EC2 / any-VPS edition (current)

BasicDeploy-এর 250 MB RAM-lock, forced reverse proxy, HTML-injection workaround —
সব platform-specific baggage তুলে দিয়ে প্রজেক্টকে plain Node.js app বানানো হয়েছে,
যেকোনো VPS (AWS EC2 Ubuntu বিশেষভাবে) এ full performance-এ চলে।

### DELETE করা হয়েছে (BasicDeploy-era legacy)
- `scripts/bd_boot.sh` — BasicDeploy-এর hardcoded `/workspace/tuneload` boot hook
  (RAM-সীমিত container provisioning, pkill hack, POT server spawn)
- `scripts/bd_ssh.py` — BasicDeploy SSH deploy helper
- `scripts/make-deploy-bundle.sh` — BasicDeploy bundle builder
- `scripts/inject-proxy-test.js` — BasicDeploy-এর proxy HTML-injection রিপ্লিকা টেস্ট
- `Caddyfile` — BasicDeploy-এর forced caddy transform config
- সব platform dev/e2e scripts — `browser-e2e.sh`, `engine-e2e.sh`, `cancel-e2e.sh`,
  `test-suite.sh`, `test-chunks.mjs`, `test-tgbot*.mjs`, `test_exotic_hosts.py`,
  `test_gapi.py`, `test_innertube_clients.py`
- `src/components/no-ssr.tsx` — শুধু hosting-proxy hydration bug এড়ানোর বাইপাস (unused)

### Limitation-free (সব ধরনের cap তুলে দেওয়া / VPS-সাইজ করা)
| জায়গা | আগে | এখন |
|---|---|---|
| `export const maxDuration = 300` (৪টা route) | serverless time-limit | **মুছে গেছে** — VPS-এ কোনো execution-time limit নেই |
| yt-dlp run timeout | 240 s | **600 s** (বড় ফাইলও নির্ভয়ে) |
| MP3 cache cap | 1 GB hard-coded | **`AUDIO_CACHE_GB` env, default 8 GB** |
| Cache TTL | 60 min | **180 min** (`AUDIO_CACHE_TTL_MIN` env) |
| Prefetch engine queue | 24 | **64** |
| Prefetch per-client cap | 8 | **24** |
| Playlist prefetch batch | 50 tracks | **150 tracks** |
| ZIP batch items | 200 | **500** (TTL 30→60 min) |
| Admin maxConcurrency slider cap | 8 | **16** |
| runGapMs ন্যূনতম | 200 ms জোর করে | **0** (admin চাইলে gap পুরো তুলতে পারে) |

### Lightweight (dependency prune — 54 → 15 runtime deps)
- ব্যবহার-বিহীন ৪০+ package বাদ: prisma+@prisma/client, next-auth, mdxeditor,
  dnd-kit(৩টা), tanstack query/table, recharts, framer-motion, sharp, zod, zustand,
  uuid, date-fns, react-hook-form, react-markdown, react-syntax-highlighter,
  react-day-picker, embla, cmdk, vaul, input-otp, z-ai-web-dev-sdk, next-intl,
  @reactuses/core এবং ১৮টা অব্যবহৃত @radix-ui package
- মুছে গেছে ৪১টা unused shadcn UI component (৪১টা রেখে মাত্র ৭টা ব্যবহৃত) +
  unused hooks (`use-toast`, `use-mobile`) + `src/lib/db.ts` (prisma stub) +
  hello-world stub route `src/app/api/route.ts`
- `npm start` এখন `bun` নয়, **`node`** দিয়ে চলে — VPS-এ bun আলাদা লাগে না
- `next.config.ts`: `ignoreBuildErrors: false` (honest build), `poweredByHeader: false`,
  telemetry disabled

### Any-VPS deployment kit (নতুন)
- `scripts/setup-ubuntu.sh` — এক কমান্ডে সম্পূর্ণ ইনস্টল: Node 22, yt-dlp+EJS,
  ffmpeg, `.env` (random admin password), build, **systemd service** (boot-এ
  auto-start, crash-এ auto-restart) — idempotent
- `scripts/start.sh` — universal launcher (PORT default 3000, 8080 hard-code বাদ)
- `DEPLOY.md` — AWS EC2 Ubuntu step-by-step গাইড (instance সাইজ, security group,
  bot সেটআপ, কমান্ড চিটশিট)
- `.gitignore` — fresh history শুরু করার জন্য (data/, .env, node_modules ইত্যাদি
  কখনো commit হবে না)

---

## v4 — Speed Cleanup (আগের ধাপ)

এই রিপো থেকে POT provider ও সব third-party proxy/mirror সম্পূর্ণ সরানো হয়েছে এবং
engine একদম fast করা হয়েছে — অনলাইনের "click করার সাথে সাথে download" কনভার্টারদের
মতো। Telegram bot ও Website — দুটোই এই একই fast engine ব্যবহার করে।

---

## কী কী DELETE করা হয়েছে (এবং কেন)

### 1. YT POT provider — সম্পূর্ণ মুছে ফেলা হয়েছে
- পুরো `bgutil-ytdlp-pot-provider/` ফোল্ডার (plugin + PO-token server + build files) মুছে গেছে।
  - **কেন slow ছিল:** প্রতিটি download শুরুর আগে engine একটা port-probe চালাতো
    (`ensurePotServer()` → 127.0.0.1:4416 check), না থাকলে server spawn + 1.5s wait —
    এটা প্রতিটি resolve-এ লাগতো। আবার POT token ছাড়া YouTube অনেক সময় throttle করতো।
- কোড থেকে সব POT reference সরানো হয়েছে:
  - `src/lib/ytd/providers.ts` — `POT_PLUGIN_DIR`, `POT_SERVER_DIR`, `POT_SERVER_PORT`,
    `ensurePotServer()`, `isPortOpen()`, আর yt-dlp-র `PYTHONPATH` plugin injection মুছে গেছে।
  - `src/lib/ytd/verify.ts` — একই PYTHONPATH injection মুছে গেছে।
  - `package.json` — build script থেকে bgutil server-এর build+node_modules কপি বাদ।
  - `scripts/start.sh`, `scripts/bd_boot.sh` — POT server boot/নজরদারির block বাদ।
  - `scripts/make-deploy-bundle.sh` — deploy bundle থেকে POT staging বাদ।
  - `eslint.config.mjs` — bgutil ignore entry বাদ।
  - `README.md` — PO-token setup ধাপ বাদ (আর দরকার নেই)।
- POT-dependent dead dev scripts মুছে গেছে: `scripts/test_innertube_advanced.py`,
  `scripts/test_innertube_headers.py` (দুটোই :4416 PO-token server ছাড়া চলতো না)।

### 2. সব proxy / mirror fallback — সম্পূর্ণ মুছে ফেলা হয়েছে
- **Cobalt mirror chain** (`COBALT_MIRRORS` + `tryCobalt()`) মুছে গেছে — এরা তৃতীয়
  পক্ষের proxy সার্ভার দিয়ে download tunnel করতো।
  - **কেন slow ছিল:** প্রতিটি fail-এ ৩টা mirror × 8s timeout = 24s নষ্ট হতো, আর
    mirror নিজেই প্রায়ই rate-limited/মরা থাকতো। এখন এই নষ্ট সময় নেই।
- সেই সাথে সব mirror-only dead code পরিষ্কার: `ResolvedAudio.streamUrl/container`
  field, `convertToMp3()` remote-stream path, `mirrorToLocal()` — আর চারটি route
  (`/api/download`, `/api/download-file`, `/api/fetch-audio`, `/api/download-zip`)
  থেকে mirror-stream handling বাদ। Engine এখন সবসময় সরাসরি on-disk MP3 দেয়।
- Mirror-scanner dev scripts মুছে গেছে: `scripts/scan_piped.py`, `scripts/scan_invidious.py`।
- নিশ্চিত করা হয়েছে: কোথাও কোনো `--proxy` flag, socks, proxy env ছিলও না — এখন নেই।

## কী কী পরিবর্তন করা হয়েছে (Speed)

| জায়গা | আগে | এখন |
|---|---|---|
| `MAX_CONCURRENCY` (auto) | 1 (সব serialized — সবচেয়ে বড় স্লোনেস) | cookie ছাড়া **4**, cookie দিয়ে **2** (`.env`-এ override করা যায়) |
| Run gap (প্রতি download-এর মাঝে dead wait) | 700ms fallback / 900ms default | **150ms** fallback / **250ms** default |
| Fragment connections (`-N`) | 8 | **16** (এক গানের raw download speed প্রায় ২x) |
| Retry backoff | 6s → 15s | **3s → 8s** |
| Circuit breaker pause | 25s | **15s** |
| Playlist auto-prefetch | OFF (প্রতিটা click স্বচ্ছন্দে নতুন download) | **ON** — link analyze হওয়া মাত্রই server পেছনে tracks রেডি করে রাখে → click = cache hit = ~1-2s |
| `socket-timeout` | 20s | 15s |
| Deploy default (`.env.example`, `start.sh`, bundle) | 1 | 4 |

**ফলাফল:** এক গান click → download শুরু সাথে সাথে (prefetch/cache থাকলে ~1s);
playlist-এ একসাথে ৪টা track parallel চলে; কোনো নকল POT-port probe বা
mirror-timeout নষ্ট হয় না।

## যা অক্ষত আছে (project-এর ক্ষতি হয়নি)

- Cookie sets + auto-switch, verify system, cancel, progress (%, speed, ETA),
  ZIP batch pipeline, auto-clean, admin dashboard, Telegram bot-এর সব feature
  (button, Manual mode, queue, chunk splitting) — সব আগের মতোই কাজ করে।
- yt-dlp এখনও JS-challenge solver (EJS) ব্যবহার করে (`--js-runtimes node` +
  `--remote-components ejs:github`) — এটা PO-token না, সাধারণ challenge solver।
- বড় playlist বাঁচানোর reliability ladder (cookie cooldown 45s→90s→180s,
  video-problem classification) অক্ষত — শুধু দ্রুত।

## চালানোর নিয়ম (এক লাইনে)

```bash
npm install
pip install -U yt-dlp yt-dlp-ejs   # + ffmpeg PATH-এ + node ≥ 22
echo "ADMIN_PASSWORD=yourpass" >> .env
npm run dev                        # অথবা: npm run build && npm start
```

কোনো PO-token server বা proxy setup আর লাগবে না।

---

# v0.3.1 — AWS EC2 লাইভ-ডিপ্লয় ফিক্স (২৩ নভেম্বর ২০২৬)

AWS (ubuntu@16.59.194.9, Ubuntu, 1 GB RAM + 2 GB swap) এ লাইভ ডিপ্লয় ও রিয়েল
টেস্টের সময় ধরা পড়া ও ঠিক করা বাগগুলো:

## ফিক্স ১ — data/ path ভুল জায়গায় যাওয়া (critical)

- Next.js standalone `server.js` নিজেই `process.chdir()` করে `.next/standalone/`
  ফোল্ডারে — ফলে `process.cwd()`-ভিত্তিক সব path (MP3 cache, cookie store,
  tgbot config) build-artifact ফোল্ডারে লিখত; প্রতি rebuild-এ মুছে যেত।
- ফিক্স: `TL_APP_DIR` env (start.sh export করে) — `providers.ts`, `cleanup.ts`,
  `tgbot.mjs` এখন `TL_APP_DIR || cwd` ব্যবহার করে। dev/bare-run fallback অক্ষত।

## ফিক্স ২ — /admin page মাঝে মাঝে ফাঁকা রেন্ডার হতো (critical)

- উপসর্গ: header/footer রেন্ডার হয়, ভেতরে শুধু spinner — কোনো console error নেই।
- কারণ: Next 16 Turbopack-এ pages-router direct-load hydration race — page-এর
  নিজের chunk মাঝে মাঝে HTML-এ inject হতো না (buildManifest-এ ছিল, script
  তালিকায় নেই), hydration নীরবে আটকে যেত। ৩ বারের মধ্যে ২ বার হচ্ছিল।
- ফিক্স: build-এ `next build --webpack` — battle-tested bundler, race শেষ।
  ৩× consecutive reload টেস্ট পাস; login, dashboard-এর সব section কাজ করে।

## ফিক্স ৩ — settings API validation settings.ts clamp-এর সাথে না মিলা

- route-এ `maxConcurrency 0-8` আর `runGapMs min 200` ছিল, clamp 0-16 / 0-10000।
  ফিক্স: route validation এখন 0-16 / 0-10000 (error message-ও sync)।

## ফিক্স ৪ — zip extract-এ script permission হারালে systemd 203/EXEC

- `setup-ubuntu.sh` এখন build-এর আগে `chmod +x scripts/*.sh scripts/*.mjs` চালায়।

## লাইভ টেস্ট ফলাফল (AWS)

- "Top 100 Songs Pakistan 2026" playlist (ঠিক ১০০টা track) — **১০০/১০০
  download complete, ~১৪ মিনিটে** (6 parallel, 320kbps, ~১.১৭ GB cache)।
- Download serve test: HTTP 200, সঠিক MP3 (audio/mpeg, ID3 tag সহ)।
- Engine YouTube-এর datacenter bot-check পেরোনোর জন্য user-এর cookie sets +
  auto-switch (android/ios alt clients) ব্যবহার করে — cookie ছাড়া AWS IP-তে
  YouTube ব্লক করে (yt-dlp সরাসরি টেস্ট করে নিশ্চিত)।

## ব্যবহার-নোট

- 1 GB RAM instance-এ maxConcurrency 6 পর্যন্ত নিরাপদ; এর পরে swap বেশি চাপা
  খাবে। transcode-ই bottleneck — CPU কম হলে parallelism না বাড়িয়ে 128/192kbps
  বেছে নিলে দ্রুত হয়।
- Deploy হয় `scripts/setup-ubuntu.sh` + systemd (`tuneload.service`) — boot-এ
  auto-start, crash-এ auto-restart।

---

# v0.3.2 — playlist ১০টা দেখানোর বাগ + speed fix (২৩ নভেম্বর ২০২৬)

## ফিক্স — playlist মাত্র ১০-১৫টা track দেখাচ্ছিল (critical)

- কারণ: AWS datacenter IP-তে YouTube-এর innertube API মাঝে মাঝে HTTP 403 দেয়;
  তখন code RSS feed fallback-এ পড়ত — আর RSS-এ playlist-এর **শেষ ~১৫টা**
  entry-ই থাকে। web UI আর Telegram bot **দুটোই** একই meta layer ব্যবহার করে
  বলে bot-এও ১০টা দেখাত।
- ফিক্স (meta.ts) — layered fallback chain:
  1. innertube "next" panel (fast path, full list)
  2. **yt-dlp flat-playlist rescue** (EJS challenge solver + প্রয়োজনে নতুন
     cookie set) — panel fail করলেই স্বয়ংক্রিয়ভাবে চলে, full list দেয়
  3. RSS এখন শুধু শেষ ভরসা (warning log সহ)
  - continuation cap 3→12 pages (1000+ track পর্যন্ত)
  - panel fail = yt-dlp rescue নিশ্চিত — RSS-only উত্তর আর কখনো বড় playlist-এ
    যাবে না
- ফলাফল: user-এর exact link (si= param সহ) → **source: yt-dlp, ১০০/১০০
  track**, প্রথম বার 8.3s

## ফিক্স — "Get tracks" দেরি → instant

- **Server-side playlist cache (30 মিনিট):** একই playlist দ্বিতীয়বার খুললে
  0.046s — fully instant
- **Auto-analyze on paste:** link paste করলেই 0.7s debounce-এ পেছনে analysis
  শুরু — "Get tracks" click করার আগেই ফলাফল তৈরি, click মানেই instant
- Chain: paste → auto-analyze → auto-prefetch (background download শুরু) —
  user click করার সময় track গুলো ready/হয়ে আসছে

## মাপা speed (AWS, সত্যিকারের fresh download)

- Single video: 21.7 MiB track → 36s (download+transcode)
- 8 fresh tracks একসাথে (6 parallel): 96s, 61 MiB — ~12s/track গড়ে
- 100-track playlist (fresh): ~১৪ মিনিট (আগের রান)
- Bottleneck: 1 vCPU ffmpeg transcode + YouTube-এর datacenter IP-তে per-IP
  byte throttle — bandwidth নয়। তাই "instant" অনুভূতি আসে background
  prefetch + cache থেকে: একবার playlist খুললে engine নিজে নিজে সব আগে থেকে
  নামাতে থাকে, user-এর click গুলো cache-hit = তৎক্ষণাৎ।

# v0.3.3 — "Not authorized (missing internal key)" ফিক্স (২৩ নভেম্বর ২০২৬)

## বাগ

Bot দিয়ে ১০০ track send করতে গেলে সব 401: `Not authorized (missing internal key)`।

## মূল কারণ (দুটো একসাথে)

1. **Key ফাইল কখনো তৈরিই হয়নি:** `/api/fetch-audio`-তে header না থাকলে
   `hasInternalKey()` প্রথমেই `return false` করত — আর key ফাইল তৈরি করে এমন
   `getInternalKey()` সেই পথে কখনো চলতই না। Bot ফাইলটা পড়তে গিয়ে পায় না →
   header ছাড়া request → 401 → ফাইল আবার তৈরি হয় না (chicken-egg লুপ)।
2. **cwd অমিল:** Next standalone server `.next/standalone`-এ chdir করে; বটও সেখানে
   spawn হয়, কিন্তু কোন মডিউল `process.cwd()`, কোনটা `TL_APP_DIR` — মিশ্রিত ছিল।
   উপরে তা সত্ত্বেও প্রতি rebuild-এর `rm -rf .next` data ফাইল মুছে দিত।

## ফিক্স

- `internalkey.ts` / `botsupervisor.ts` / `admin.ts` / `settings.ts` → সবাই এখন
  `TL_APP_DIR || cwd` ব্যবহার করে (providers/cleanup/tgbot-এর সাথে সমজাতাল)
- `fetch-audio` route প্রতি hit-এ `getInternalKey()` চালায় → key ফাইল সবসময়
  materialized, chicken-egg লুপ ভাঙা
- systemd unit-এ `Environment=TL_APP_DIR=/home/ubuntu/tuneload` → server + bot +
  child সব এক জায়গায় data দেখে; rebuild-এও data মুছে যায় না
- Server-এ key ফাইল তৈরি (0600) + standalone-এর নতুন tgbot.json/admin-secret.json
  approot data/-তে migrate

## যাচাই (server-এ মাপা)

- `fetch-audio` key ছাড়া → 401 (সুরক্ষা বহাল) ✓
- `fetch-audio` key সহ → `ok:true, path:.../K364wKMGwF0-320.mp3, 10.5 MiB, cached` ✓
- Bot reconnect ✓, bot process-এ TL_APP_DIR পৌঁছানো ✓
- Playlist ১০০/১০০ (yt-dlp source, 7.8s fresh) ✓, audio cache 101 ফাইল intact ✓
- Browser: paste → ৩ সেকেন্ডে ১০০ track + "Download ZIP · 100" ✓

# v0.3.4 — admin password + instant reading + log cleanup (২৩ নভেম্বর ২০২৬)

## Admin password সমস্যা (ব্যবহারকারীর রিপোর্ট: wrong password দিলে response নেই, engine slow)

- **মূল কারণ:** `.env`-এ `ADMIN_PASSWORD` হিসেবে একটা random string বসা ছিল
  (আগের session-এর আউটপুট) — "fahad" দিলে সবসময় 401 আসত; UI toast হালকা বলে
  ব্যবহারকারী "response নেই" মনে করেছিল। Engine slow হওয়া ছিল ওই সময়ের
  দুই-user load (আলাদা ঘটনা) — scryptSync মাত্র ~50ms block করে, ক্ষতিকর নয়।
- **ফিক্স:** `data/admin.json`-এ scrypt hash লিখে password **fahad** সেট
  (restart ছাড়াই সক্রিয়) + `.env` ঠিক করা
- **UI:** ভুল password এখন input-এর নিচে **inline red error** দেখায় (toast ছাড়াও)
  — `src/pages/admin.tsx`
- যাচাই: `fahad` → `{"ok":true}` ✓, wrong → 401 ✓ (server-এ curl দিয়ে মাপা)

## Website "Reading" slow কেন

- Cached playlist = **0.00s** (instant) — মাপা ✓
- নতুন playlist = ~৮ সেকেন্য (YouTube থেকে metadata extraction — এটা ন্যায্য
  সময়, nano second সম্ভব না)
- সমস্যা ছিল: server cache শুধু memory-তে ছিল → **প্রতি restart-এ মুছে যেত**,
  ফলে বারবার ৮ সেকেন্য লাগত
- **ফিক্স:** playlist cache এখন `data/playlist-cache.json`-এ **disk persist**
  করে (TTL অপরিবর্তিত) — restart/rebuild-এর পরেও আগে খোলা playlist instant

## অন্যান্য

- Bot log duplication বন্ধ (log() file+console দুইবার লিখত)
- cleanup.ts-এর পুরনো comment ঠিক (60 min → 180 min default)
- `MAX_CONCURRENCY=3` সেট (systemd drop-in) — বহু-user playlist load-এ গতি বাড়বে

## Bot double-instance (root cause) — একই দিনে পাওয়া

- Bot log-এ `Conflict: terminated by other getUpdates request` — দুইটা bot
  instance Telegram নিয়ন্ত্রণের জন্য লড়াই করছিল
- **মূল কারণ:** bot spawn হয় দুই পথে — (১) botsupervisor (service), (২)
  `/api/telegram` admin route (detached)। রুটটিতে `ROOT = process.cwd()` ছিল →
  standalone server-এর cwd (`.next/standalone`) ব্যবহার করত → bot-এর log/lock
  **ভিন্ন ডিরেক্টরিতে** যেত → দুই জায়গার state/lock নিয়ে conflict
- **ফিক্স:** `src/app/api/telegram/route.ts` → `TL_APP_DIR || cwd` (এক লাইন)
- যাচাই: এখন একটাই bot process, fd1 → `data/tgbot.log` (approot) ✓, pid file
  match ✓, দুই user-এর queue state approot-এ `queue: []` (সম্পূর্ণ) ✓

## Multi-session download test (engine-level, server-এ চালানো)

2 concurrent session — একটা single song + একটা playlist (gate=3, bot-এর নিজের
queue-ও সমান্তরালে চলছিল):

| Session | Request | Result |
|---|---|---|
| A | single song (fresh) | ok, 74.3s, 10.18 MB ✓ |
| B | playlist reading | **0.03s** (disk cache) ✓ |
| B | playlist track 1 | ok, 0.0s (cross-session dedupe) ✓ |
| B | playlist track 2 | ok, 73.9s, 8.08 MB ✓ |

`all_ok: true, total 74.3s` — multi-user concurrency প্রমাণিত। বাস্তব
bot-এ দুই user-এর ২০০+ track playlist-ও সম্পূর্ণ হয়েছে (queue=0)।

# v0.3.5 — admin effective-value + single-link instant + mobile paste + TG header button

## ১) Admin panel: "Max concurrent downloads 0 কেন"

- **ব্যাখ্যা:** panel-এ দেখানো ০ মানে "auto mode" (env/cookie অনুযায়ী সার্ভার নিজে ঠিক করে —
  cookie থাকলে ২, না থাকলে ৪)। env MAX_CONCURRENCY=3 তখন কার্যকর ছিল, panel সেটাই
  দেখাত না — এখন label-এর পাশে **"এখন কার্যকর (effective): N"** দেখায়
- Panel থেকে সংখ্যা দিলে সেটা settings.json-এ সেভ হয় → env override → **restart ছাড়াই
  পরের run থেকে কার্যকর** (gate প্রতি run-এ live value পড়ে)
- **মোট 4 সেট করা হয়েছে** (admin API দিয়ে, verified: effective 4) — restart-এও থাকবে
- নিচের ২৫০ = **runGapMs**: এক ডাউনলোড শেষ হয়ে পরেরটা শুরুর মাঝের মিলিসেকেন্ড-বিরতি
  (anti rate-limit pacing) — label-এ বাংলা ব্যাখ্যা যোগ করা হয়েছে

## ২) Single link "Reading" — এখন instant

- মূল পথ: videoExists probe + oEmbed metadata **পরপর** চলত → এখন **সমান্তরাল**
  (Promise.all) → মাপা: **0.05–0.09s** (আগে ~0.5-1s+)
- UI: video link paste করলেই metadata না আসা পর্যন্ত **skeleton card সাথে সাথে
  দেখা যায়** (thumbnail CDN থেকে তৎক্ষণাৎ) — "instant" অনুভূতি

## ৩) Mobile paste button fix

- **মূল কারণ:** Clipboard API শুধু HTTPS (secure context)-এ কাজ করে — সাইট HTTP-তে
  চলে বলে মোবাইল ব্রাউজার `navigator.clipboard` দেয়ই না → button কার্যত নিষ্ক্রিয়
- **ফিক্স:** fail হলে input focus + select → OS-এর long-press Paste মেনু খোলে + toast:
  "Hold the box and tap Paste — the browser blocked auto-paste" (Ctrl+V বার্তা মোবাইলে
  অর্থহীন ছিল)

## ৪) Header-এ Telegram bot button

- TuneLoad logo-র সারিতে (right side) **TG Bot** button — click → `t.me/fahadahamed_bot`
- Bot username hardcode না করে `/api/status` থেকে আসে (bot বদলালে একাই বদলাবে);
  bot না থাকলে button লুকায়
- মোবাইলে icon-only (375px-এ যাচাই: button দেখা যাচ্ছে ✓, horizontal scroll নেই ✓)

# v0.3.6 — running/max ব্যাখ্যা + pool live-sync + Native click fix + আরও দ্রুত Reading

## ১) "3 running / max 4" — পার্থক্য + আসল বাগ ধরা

- **running** = এই মুহূর্তে যতগুলো ডাউনলোড সত্যিই চলছে; **max** = একসাথে সর্বোচ্চ
  যতটা চলতে পারবে (সীমা)। 3 running দেখানোর মানে সীমা ৩ না — ওই সময় ঠিক ৩টা কাজই
  ছিল। ৬টা ট্র্যাক দিলে ৪টা চলবে, বাকি ২টা waiting-এ বসবে
- **প্রমাণ (সার্ভারে লাইভ টেস্ট):** ৬টা ট্র্যাক একসাথে ইঞ্জিনে দেওয়া হলো →
  **max running = 4** পর্যবেক্ষিত ✓ (আগের ৩-সীমা আর নেই) → admin panel-এর
  change সত্যিই কাজ করছে
- **আসল বাগ যেটা "৪ দিলেও ৩টাই চলত":** ওয়েবসাইটের ব্রাউজার-পাশের pool শুধু
  page-load-এ /api/status থেকে সীমা নিত — panel বদলালেও খোলা পেজ পুরনো মান (3)
  মনে রাখত। ফিক্স: পেজ এখন **প্রতি ২০ সেকেন্ডে** তাজা মান নেয় — reload ছাড়াই
  panel-এর change ব্রাউজারে পৌঁছায়
- systemd-এর env-ও 3→4 sync করা হয়েছে (settings.json-এর 4 এখন env-এর সাথে মিলে)

## ২) Get tracks "Reading" — আরও দ্রুত

- মেপে দেখা গেছে সার্ভার 0.05–0.09s-এ উত্তর দেয় — দেরিটা ছিল client-পাশের
  **700ms debounce** + নেটওয়ার্ক RTT। Debounce এখন **300ms**
- আরও বড় বদল: link বক্সে পড়ামাত্রই (complete link হলেই) **preview card 0ms-এ
  দেখা যায়** — thumbnail CDN থেকে তৎক্ষণাৎ, কোনো API/debounce অপেক্ষা নেই
  (browser যাচাই: 150ms-এ card দৃশ্যমান ✓, এরপর আসল card এসে বদলায় ✓)

## ৩) Native (browser UI) download ফিক্স

- **মূল কারণ:** আগের code আগে ৩০–৩০০ সেকেন্ড ইঞ্জিন-অপেক্ষা করত, তারপর
  programmatic click — ততক্ষণে browser-এর user-gesture মেয়াদ ফুরিয়ে যায় এবং
  Android Chrome ডাউনলোডটা নিঃশব্দে বাদ দেয় ("Native এ download করতে সমস্যা হয়")
- **ফিক্স:** click এখন button-চাপার সাথে সাথেই (gesture-এর ভেতরে) হয় → download
  manager তৎক্ষণাৎ entry দেখায়, ইঞ্জিন প্রস্তুত হলে একই request থেকে stream হয়
  (raw VPS — proxy-নেই, তাই দীর্ঘ অপেক্ষাও কাটে না)। `download` attribute +
  Content-Disposition দুটোই আছে — iOS Safari-তেও ফাইল নামবে

# v0.3.7 — playlist 125→100 bug + নিরাপদ deploy + zip/native টেস্ট + full audit

## ১) Playlist ১২৫টা ছিল, TG-তে ১০০ দেখালো কেন

- **মূল কারণ (code বাগ):** playlist-এর ভেতরের page-2 continuation token পড়া হতো
  YouTube-এর **পুরনো format** (`continuations[].nextContinuationData`) থেকে — আধুনিক
  response-এ token থাকে **শেষ item-এর `continuationItemRenderer`**-এর ভেতরে। তাই
  innertube পথ চললে ঠিক প্রথম পেজ (~১০০টা) থেমে যেত, আর ১০০টা "thin" ধরা হতো না বলে
  yt-dlp rescue-ও চলত না
- **ফিক্স:** দুই format-ই পড়া হয় + **~100-band guard** — যদি list ঠিক ৯৫–১০৫টার
  মধ্যে থামে, সাইলেন্টলি yt-dlp দিয়ে যাচাই করে বড়টা রাখে (ভবিষ্যতে format বদলালেও
  আটকে যাবে না)
- **Website-ও একই endpoint ব্যবহার করে** — মানে ওখানেও একই বাগ ছিল, এখন দুই জায়গাতেই
  ঠিক। ফিক্সের পরে একই playlist দিয়ে fresh analysis: **trackCount: 125 ✓**
- Bot-এর picker আগে থেকেই paged (১০/পেজ + All N) — সেখানে কোনো cap ছিল না

## ২) Bot "হঠাৎ বন্ধ" — কারণ ও সমাধান

- কারণ: 19:33-এ আমার deploy-এ build-log-এর permission error-এ ~২ মিনিট crash-loop
  (`.next` মুছে ফেলা হয়েছিল) — bot ওই সময় বন্ধ ছিল। **দুঃখিত**
- ভালো দিক: আপনার ৮০-ট্র্যাকের queue **state থেকে resume হয়ে সব সেন্ড হয়ে গেছে**
  (log: queue 80→0), কিছু হারায়নি
- **স্থায়ী সমাধান:** deploy পদ্ধতি বদলেছে — এখন **আগে build (চলমান সার্ভার চলতে থাকে),
  তারপর মাত্র ~৫ সেকেন্ডের restart**; এবার তাই করা হয়েছে (bot প্রায় বাঁধা খায়নি)

## ৩) Website ZIP test — Blob ও Native দুই মোডেই (আসল ফাইল দিয়ে)

- Blob mode zip: HTTP 200 · 6.57 MB · ৩টা mp3 entry · integrity OK ✓
- Native mode zip: HTTP 200 · 7.08 MB · ৩টা entry · integrity OK ✓
  (delivery setting zip-flow বদলায় না — দুই মোডেই একই zip endpoint, দুটোই যাচাই)
- Native single track: HTTP 200 · audio/mpeg · ID3 magic OK ✓ (আপনার সেট করা
  native mode অপরিবর্তিত রাখা হয়েছে)

## ৪) Full audit (সব সবুজ)

| আইটেম | অবস্থা |
|---|---|
| Service (tuneload) | active ✓ |
| Telegram bot | running, getUpdates live, 0 conflict, 0 error ✓ |
| Engine yt-dlp / ffmpeg | OK / OK ✓ |
| Cookie sets | 2 (auto-switch on) ✓ |
| Engine concurrency | max 4, live ✓ |
| Queue | খালি, idle ✓ |
| Disk | 477 GB খালি ✓ |
| RAM | 550 MB available ✓ |
| Audio cache | 589 MB (sweeper-own করা, স্বয়ংক্রিয় পরিষ্কার) ✓ |
| /api/status tg link | fahadahamed_bot ✓ |

# v0.4.0 — Spotify song downloading feature (YouTube path সম্পূর্ণ অস্পৃশ্য)

## নতুন: Spotify link → MP3

- **কীভাবে কাজ করে:** Spotify-র নিজের অডিও DRM-এনক্রিপ্টেড (Widevine) — সরাসরি
  নামানো সম্ভব না, এই প্রজেক্ট সেটা চেষ্টাও করে না। বদলে এটা Spotify-র **পাবলিক
  metadata** (গানের নাম, শিল্পী, কভার, দৈর্ঘ্য) পড়ে সেই গানের **সেরা মিল YouTube-এ
  খুঁজে** বের করে আর আপনার বিদ্যমান YT ইঞ্জিনে ডাউনলোড করে — সাধারণ YT job হিসেবে
- **link ধরা:** track / album / playlist (open.spotify.com ও spotify: URI)
  — auto-analyze সহ (link পেস্ট করলেই শুরু)
- **Metadata উৎস:** track + playlist → embed page (cookie ছাড়াই, no-auth);
  album ও বড় playlist → admin-এর sp_dc cookie দিয়ে web API (paginated, ২০০ পর্যন্ত)
- **Quality display (আপনার চাওয়ামতো):** Spotify link দিলে সেই একই জায়গায় YT-র
  320/256/192/128 chips-এর বদলে **Spotify tiers** দেখায় — `320 · Very High`,
  `160 · High`, `96 · Normal`, `24 · Low` (সবুজ, "Spotify" label সহ); ইঞ্জিন নিকটতম
  bitrate-এ নামায় (320/192/96/64)। YT link দিলে আগের chips-ই ফেরে
- **ফাইলের নাম:** Spotify-র গানের নাম/শিল্পী ব্যবহার হয় (YouTube-এর টাইটেল না)

## Admin panel

- নতুন card: **"Spotify cookie (sp_dc) · ঐচ্ছিক"** — save/clear, preview badge সহ
  (cookie কখনো ফেরত দেখায় না, শুধু preview); `data/spotify-cookie.json`-এ আলাদা
  সেভ — YouTube cookie-র সেট বা settings.json কোনোটাই অস্পৃশ্য
- নতুন API: `/api/spotify-info`, `/api/spotify-cookie` (admin-gated)

## সতর্কতা-নকশা (zero-touch on YT)

- Spotify সব কোড নতুন ফাইলে (`src/lib/spotify.ts` + ২টা route); index.tsx-এ শুধু
  additive branch + chips swap — কোনো YT ফাংশন বদলায়নি
- `/api/info` (YT route) প্রমাণিত untouched — spotify link দিলে আগের মতোই সৎ error

## টেস্ট প্রমাণ (আসল ব্রাউজার + সার্ভার)

- Track: "Blinding Lights — The Weeknd" → matched `fHI8X4OXluQ` → engine job
  `done · 100% · delivered:true` ✓
- Playlist: "Today's Top Hits" → **50/50 matched** (নাম+শিল্পী সহ) ✓
- Album cookie ছাড়া → সৎ বাংলা error (sp_dc দিলে full list) ✓
- Browser: Spotify tiers + card ✓; Download → mp3 delivered ✓
- **YT regression:** YT link → আগের chips/card ✓ → download done 100% ✓; bot alive ✓

# v0.4.1 — Telegram bot-এও Spotify (website এর সাথে parity)

## নতুন

- **Bot-এ Spotify link support:** track / album / playlist (open.spotify.com ও spotify: URI,
  si/utm-সহ পুরো link সহ) — metadata পড়ে গানগুলো YouTube-এ match করে একই ইঞ্জিনে নামায়
  - 🤖 Auto mode → track: quality keyboard; album/playlist: আগের মতো picker (ট্র্যাক নাম্বার
    টিপে select → Download) — সব বাটন আগের মতোই কাজ করে
  - ✋ Manual mode → link পাঠালেই instant queue (saved quality-তে)
  - Spotify মেসেজগুলোতে "🟢 Spotify · matched on YouTube (45/45 songs)" ট্যাগ
- HELP-এ Spotify লাইন + fallback মেসেজ আপডেট

## Zero-touch (YT অক্ষত)

- `handleLink`-এ শুধু endpoint পছন্দ (`/api/info` ↔ `/api/spotify-info`) + বার্তায় ট্যাগ —
  কোনো YT branch বদলায়নি; YT link detection আগের মতোই (spotify link YT finder-এ ধরা পড়ে না)
- Bot daemon: restart → "connected as @fahadahamed_bot" ✓

## টেস্ট প্রমাণ (আসল bot logic + আসল engine, Telegram স্টাব করে)

- **Playlist** (আপনার হুবহু link): "Best of: Coke Studio Pakistan" → **45/45 matched** →
  picker → ২টা select → আসল ডাউনলোড: Blockbuster 11.0MB · Jhol 10.7MB ✓
- **Track** (আপনার হুবহু link): manual mode → instant → Blockbuster 11.0MB ✓
- **YT regression (একই bot instance-এ):** Despacito → আগের মতো flow → 10.8MB ✓
- **Website সাইড:** playlist → ZIP pipeline সরাসরি যাচাই — 22.8MB zip-এর ভেতরে ২টা আসল
  mp3 ✓; track link → কার্ড + Spotify tiers + download **delivered:true** ✓

# v0.4.2 — TG bot disconnect → connect ঠিক করা (৩টা আসল বাগ)

## লক্ষণ

Admin panel থেকে bot disconnect করে আবার connect দিলে নতুন bot চালু হত না;
মাঝে মাঝে panel "running" দেখাত অথচ bot আসলে মৃত — অথবা উল্টোটা।

## মূল কারণ (৩টা, সব প্রমাণসহ ধরা হয়েছে)

1. **Orphan bot + lock:** disconnect শুধু `tgbot.pid`-এর pid মারত — pidfile missing/stale
   হলে পুরনো bot প্রক্রিয়া বেঁচে থাকত (প্রমাণ: একসাথে ২টা bot process, pidfile: none)।
   সে অ্যাক্সেস লক ধরে রাখত → নতুন bot spawn হয়েই "another tgbot instance is already
   running (lock held) — exiting" দিয়ে মরত → connect কখনোই সফল হত না।
2. **Zombie প্রক্রিয়া:** detached bot মরলে parent (Next server) তাকে reap করত না —
   zombie হয়ে ঝুলত; `process.kill(pid,0)` zombie-কেও "জীবিত" বলত (প্রমাণ: bot GET শুরুর
   0.7s-এ মরেছে, অথচ ৯.৪s পর্যন্ত kill-0 alive বলেছে) → প্যানেল ভুল state + stale pid।
3. **Race:** disconnect-এর পর exit-এর অপেক্ষা না করেই নতুন bot spawn → dying instance-এর
   lock-এ ধাক্কা → instant exit। (সাথে: exit handler যেকোনো instance-এর lock-ই মুছত।)

## ফিক্স (route.ts + tgbot.mjs)

- `stopBot()`: pidfile + **/proc স্ক্যানে সব tgbot.mjs process** মারে (orphan sweep), সত্যিকারের
  exit পর্যন্ত অপেক্ষা (≤4s) → SIGKILL fallback → pid + lock ফাইল পরিষ্কার
- `isAlive()`: **/proc/<pid>/stat state** পড়ে — zombie-কে মৃত গণ্য (kill-0 আর মিথ্যা বলে না)
- `startBot()`: spawn-এর পর **verdict-based verify** — নতুন log-এ "connected as @…" দেখলে
  সফল, প্রক্রিয়া মরলে সৎ `running:false` (আর কখনো মিথ্যা pid লেখে না); exit listener রেখে
  zombie ঠেকানো
- tgbot.mjs: getMe-তে 8s timeout (ঝুলে থাকা বন্ধ) + exit handler এখন **শুধু নিজের lock**
  মুছে (নতুন instance-এর lock আর নষ্ট হয় না)

## টেস্ট প্রমাণ (deploy-এর পরে, আসল endpoint দিয়ে)

- Fake orphan (lock ধরা) → DELETE → **orphan killed, lock+pidfile পরিষ্কার** ✓
- Invalid token দিয়ে connect → bot মরে 0.78s-এ → GET **0.82s-এ সৎ `running:false`**,
  pidfile নেই ✓ (আগে ছিল 9.4s + মিথ্যা running:true)
- ক্লিন শেষ অবস্থা: connected:false, running:false, process 0 ✓

> নোট: আগের bot-এর token config-মুছে-যাওয়ায় হারায়নি — BotFather থেকে একই token
> পেস্ট করলেই একই bot (@fahadahamed_bot) ফেরত চলে আসবে।

## v0.4.2 বোনাস — ইচ্ছেমতো bot swap (UI)

- Admin panel-এর Telegram সেকশনে token ফর্ম এখন **সবসময় দেখায়** — আগে connected অবস্থায়
  ফর্ম লুকানো থাকত, তাই bot বদলাতে আগে disconnect করতে হত (আর ওই মাঝেই connect-bug কামড়াত)
- এখন: নতুন token পেস্ট → **Connect & replace bot** → পুরনো bot সঙ্গে সঙ্গে replace
  (disconnect দরকার নেই)। নতুন token ভুল হলে পুরনো bot অক্ষত থাকে — validation
  spawn-এর **আগে** হয়
- Disconnect button এখনো আছে (Connect-এর পাশেই)

## v0.4.2 বোনাস ২ — "Telegram rejected" বার্তা এখন কারণ বলে দেয়

- Connect-এ Telegram 401 দিলে error-এ এখন token-এর **আকৃতি দেখায়** (`1234567890:… · 38 chars`)
  — ৪২-অক্ষরের নিচে হলে সরাসরি বলে "অসম্পূর্ণ কপি" (notification preview থেকে কপি করলে
  token কাটা পড়ে), আর পুরো দৈর্ঘ্য হলে deleted/revoked bot-এর নির্দেশনা দেয়
- Token ইনপুটে **eye toggle** — পেস্ট করা টোকেন BotFather-এর সাথে চোখে মিলিয়ে নেওয়া যায়
  (password-mask এ ম্যানুয়াল টাইপো ধরা পড়ত না)

## v0.4.2 বোনাস ৩ — অন্য platform-এর webhook থাকলে bot এখন নিজেই সারতে হয়

- **লক্ষণ:** নতুন bot connect হয় (getMe OK) কিন্তু কোনো message পায় না — লগে
  `Conflict: can't use getUpdates method while webhook is active`
- **কারণ:** token-টা আগে অন্য bot-hosting service-এ (basicdeploy.com) ব্যবহার হলে
  ওরা Telegram-এ webhook বসিয়ে যায় — webhook খোলা থাকলে Telegram getUpdates বন্ধ রাখে
- **আগের আচরণ:** webhook conflict-ও 409 → bot `exit(1)` → panel auto-heal আবার spawn →
  আবার exit — অসীম respawn/মৃত্যু লুপ
- **ফিক্স:** tgbot.mjs এখন webhook-conflict চিনে **নিজেই deleteWebhook** করে polling
  চালু রাখে; সত্যিকারের duplicate-poller 409 হলেই শুধু exit
- **টেস্ট প্রমাণ (আসল API দিয়ে):** setWebhook করে হুবহু ওই অবস্থা বানানো → connect →
  লগে `webhook is active → deleteWebhook: ok → polling` — webhook পরে url="" ✓
  প্রক্রিয়া জীবিত ✓ (১৪টা আটকে-থাকা পুরনো message-ও সঙ্গে সঙ্গে deliver হয়েছে)

## v0.4.2 বোনাস ৫ — "engine unreachable: timeout" এর আসল কারণ: queue stampede

- **লক্ষণ:** bot-এ ⚠️ "engine unreachable: The operation was aborted due to
  timeout" — engine আসলে মরেনি, পুরো VPS দাবানলের মতো ভারী ছিল (load 29 একটা
  1 vCPU/908MB বক্সে; sshd পর্যন্ত আটকে যাচ্ছিল)
- **কারণ:** bot-এর queue worker-এর সংখ্যা engine-এর "downloads at once" সেটিং
  অনুসরণ করত — প্রতিটা worker নিজের yt-dlp search + download + ffmpeg encode +
  send চালায়। বিশাল playlist (২০০ track) দিলে ৪টা সমান্তরাল পাইপলাইন → রাম শেষ →
  swap-thrash → সব টাইমআউট। ছোট VPS-এ এটা ডুবনের প্রকিপাক্ক রেসিপি
- **ফিক্স:** bot এখন **সবসময় এক track একবারে** (conc=1) — search, download,
  encode, send সব সিরিয়াল। ধীর কিন্তু অসীম স্থিতিশীল; progress-প্যানেল আগের মতোই
  (এক লাইনে চলমান track, বাকিরা waiting)
- **সাথে:** VPS-এ swap আছে কি না যাচাই করা হলো (2G swapfile সক্রিয়), আটকে-থাকা
  yt-dlp পাইল মৃত্যুদণ্ড, engine restart — যাচাই: yt-dlp একবারে ১টা, load 29→3,
  engine 200 in 0.02s, মেমরি ৪৯০MB ফ্রি, queue 197→196 করে স্থিতিশীলভাবে নামছে

## v0.4.2 বোনাস ৬ — পূর্ণাঙ্গ অডিট ও speed pass

সম্পূর্ণ সোর্স-রিডিং (৭৬ ফাইল) + রিয়েল-ব্রাউজার টেস্ট + সার্ভার-টাইমিং অডিটের ফল:

- **/api/status cache**: প্রতি কলে ffmpeg/yt-dlp ভার্সন-চেক (~300ms; সাইট 20s করে poll
  করে) → ৬০-সেকেন্ড মেমোরি ক্যাশ → **300ms → 7ms** (৪২ গুণ)
- **Encoding phase UI**: ডাউনলোডের শেষ ধাপে (yt-dlp শেষে ffmpeg MP3 encode) UI "Downloading
  100%" আটকে দেখাত — এখন "Encoding MP3…" (বড় বাটন) ও "🎧 encoding…" (track row)
- **অডিট ফলাফল**: সব ফিচার ব্রাউজারে পাস (analyze/download/playlist ZIP/quality/admin/mobile
  375px) — zero console error, zero horizontal overflow
- **প্রতিযোগী টেস্ট**: cobalt.tools/notube.net/ytmp3.gl — তিনটাই অটোমেশন/ডেটাসেন্টার ট্রাফিক
  ব্লক করে; TuneLoad পুরো flow ব্লক-ছাড়া পাস (নিজেই একটা প্রতিযোগীতা-সুবিধা)
- বিস্তারিত: download/TuneLoad-Audit-Report.docx (বাংলা, ৮ পৃষ্ঠা)

## v0.4.3 — গভীর-ভেরিফিকেশন রাউন্ড (ffprobe + স্টোরেজ + সিকিউরিটি + restart)

- **CRITICAL speed fix — cache self-destruct**: /api/download-file ক্যাশ-কপি শনাক্তে
  process.cwd() ব্যবহার করত (standalone-এ TL_APP_DIR-এর সাথে মেলে না) → প্রতি native
  ডাউনলোডের পর ক্যাশ কপি ৬০s-এ মুছে যেত → রিপিট ডাউনলোড কখনো ক্যাশ-হিট হতো না।
  AUDIO_CACHE_DIR দিয়ে মিলানো হয়েছে। **প্রমাণিত: রিপিট ডাউনলোড এখন X-Cache: hit
  0.008s (আগে ~২০-৩০s প্রতিবার)**
- **cleanup.ts**: fs.rmSync-এ recursive:true — ডিরেক্টরি (bot-এর job-* কাজ-ফোল্ডার)
  আগে কখনো sweep হতো না (EISDIR silently swallowed)
- **botsupervisor.ts**: tgbot.log 5MB-এ rotate (tgbot.log.1) — আনবাউন্ডেড লগ-গ্রোথ বন্ধ
- **orphan kill**: ৬.৪ ঘণ্টা ধরে idle পুরনো lock-holder প্রসেস (পুরনো ভার্সনের অবশেষ) —
  বর্তমান সোর্সে এই spawn কোডই নেই; RAM এখন 425MB used / 483 free
- **ভেরিফিকেশন**: ffprobe decode CLEAN (fresh + cached delivery) · সব admin endpoint
  auth ছাড়া 401 · restart ×2 (engine+bot ≤20s respawn, queue persist→revive 197→125
  drain) · bot = ঠিক ১ instance (PID-lock) · ব্রাউজার স্মোক পাস
- বিস্তারিত + PASS/PARTIAL/NOT TESTED ম্যাট্রিক্স: download/TuneLoad-Audit-Report.docx

## v0.4.4 — bot-parallel ফিক্স + admin panel সম্পূর্ণ টেস্ট + Spotify যাচাই

- **CRITICAL UX/perf fix — Bot queue parallel**: tgbot.mjs-এ `const conc = 1` hardcoded ছিল
  (পুরনো swap-thrash ঘটনার পর) — admin-এর maxConcurrency শুধু engine gate, bot-এ পৌঁছাত না;
  admin UI-এর লেখাও ভুল প্রতিশ্রুতি দিচ্ছিল ("৩ দিলে bot-ও ৩টা নামাবে")। এখন নতুন সেটিং
  **Engine settings → Bot queue parallel (1-4, default 2)** — bot প্রতি queue-run-এ
  /api/internal-config (x-internal-key) থেকে তাজা মান পড়ে, restart লাগে না; আপলোড সিরিয়াল
  থেকেই (Telegram ordering/rate-limit) কিন্তু ডাউনলোড parallel → upload সময় পরের download-এর
  আড়ালে লুকিয়ে যায়। ভুল মান (9) → 400 বাউন্স, পার্সিস্ট হয় না।
- **Spotify ১০০% লাইভ-ভেরিফাইড (cookie ছাড়াই)**: track (Rick Astley) resolve+match ✓;
  playlist "Today's Top Hits" 50/50 match ✓; album (Emotion Deluxe) cookie ছাড়াই resolve ✓
  (Spotify embed এখন album-ও দেয় — কোডের পুরনো নোট বাসি); সম্পূর্ণ e2e: matched videoId →
  engine → 8.58MB MP3 (3:33 হুবহু, 321kbps) → ffprobe decode CLEAN ✓। sp_dc cookie
  save/clear UI ✓ (মাস্কড প্রিভিউ — লিক নেই); সত্যিকারের sp_dc ছাড়া web-API পাথ টেস্ট
  করা যায় না (একমাত্র অবশিষ্ট)।
- **Admin panel প্রতিটা control লাইভ-টেস্টেড**: maxConcurrency/botParallel/runGapMs save
  + persist + restore ✓; delivery blob↔native ✓; playlistDelivery zip↔separate ✓;
  autoPrefetch on↔off ✓; invalid inputs বাউন্স ✓; cookie set #1+#2 আসল YouTube যাচাই ✓✓;
  YouTube sign-in garbage প্রত্যাখৃত (কিছু সেভ হয় না) ✓; password পূর্ণ cycle (বদল→পুরনো
  বাতিল→নতুন কাজ→ফিরিয়ে দেওয়া) ✓; Telegram connected display ✓ (disconnect ইচ্ছাকৃতভাবে
  টাচ করা হয়নি — লাইভ bot)।
- **1GB RAM-এ 4-concurrent stress PASS**: ৪টা ৩-৬ মিনিটের ট্র্যাক একসাথে — 51.8/59.0/60.2/
  61.1s (serial ~95s হতো), সব ফাইল সঠিক duration, no OOM, swap peak 44MB, RAM peak 535MB
  (free 239MB) → ব্যবহারকারীর botParallel=4 নিরাপদ; 2GB+ RAM-এ 4+ আরও ভালো।

## 2026-11-26 — Landing redesign (allmediadownloader.com style)

- index.tsx rebuilt as a landing page: sticky nav (How it works / iPhone / FAQ),
  hero "Save anything. From anywhere.", working downloader in the hero, capability
  grid, three-steps, three-doors (web / TG bot / iPhone Shortcut recipe using
  /api/info + /api/download-file), 8-question FAQ, final CTA band.
- ALL download logic preserved unchanged (states, ZIP batch, pool, native/blob).
- _document.tsx retitled: TuneLoad — Save anything from anywhere.
- Backup: src/pages/index.tsx.bak-20261126. Build OK, verified live (HTTP 200,
  real-link analysis renders track card + quality chips).

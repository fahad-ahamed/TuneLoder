# TuneLoder — Final Audit Report (v0.4.0)

Date: 2026-12-15 · Scope: entire repository (web app, API, engine, Telegram bot, admin panel, tunnel/egress system, installer, docs, tests) · Method: 3 independent parallel audit passes (security / frontend / API inventory) + manual verification of every finding against the source before fixing + real E2E execution on the production server.

Branch strategy: all changes landed on `final-audit` (baseline commit `b9c8e7d` = production v0.3.10), verified, then merged to `main`.

---

## 1. Summary of the repository audit

- **32 API routes** inventoried with method/auth/validation per route (see README API table).
- **17,582 lines** of TypeScript/JS reviewed across `src/` + `scripts/`.
- Engine core (`providers.ts`) verified line-by-line: gate, queue cap, cookie chain, circuit breaker, cancellation (process-group kill), stall watchdog, cache eviction, finalize/verify lifecycle — **no functional defects**.
- Security posture is unusually strong for this class of project: all child processes use array argv, every ID is regex-validated, secrets live in 0600 files outside git, timing-safe comparisons everywhere. **No critical vulnerability found.** All findings below are hardening of real (medium/low) weaknesses.

## 2. Identified bugs and fixes (all verified in code, then re-verified by test)

| # | Severity | Bug | Fix |
| --- | --- | --- | --- |
| B1 | HIGH | Public `GET /api/download-zip` fanned out up to 300-500 engine jobs per request with `waitIfFull` (bypasses queueCap) — one anonymous client could pile the engine sky-high | Per-IP (1) + server-wide (2) concurrent-zip guard, queue-full 503, batch POST rate limit + route-level item cap |
| B2 | HIGH | Home-page ZIP poller never timed out: a lost batch (server restart) kept the Download button locked as "Working…" forever | 45-min hard cap + 30s missed-response exit + honest toasts |
| B3 | MEDIUM | ZIP headline counter froze at "ZIP 0/N…" (only the separate-files flow counted) | per-poll done/failed counters from batch items |
| B4 | MEDIUM | `dl` state keyed by videoId only → a finished AUDIO made the VIDEO (and every other quality's) button show "Downloaded ✓" | per-spec state tags (`a320`/`v720m`) on every row write + spec-gated reads (site + browse pages) |
| B5 | MEDIUM | Admin `playlistDelivery=separate` was re-applied on every 20 s status poll — it silently reverted a user who had just picked ZIP | applied once via seed ref |
| B6 | MEDIUM | Browse watch view leaked its inner 45-min progress poller after "Back", and reopening a video could fire a second job | wait-flag kills the poller on back/unmount; double-start guard now uses the spec-gated row |
| B7 | MEDIUM | dl-sheet format probe had no stale-response guard → opening video B showed video A's slow probe results | seq guard on target |
| B8 | MEDIUM | Download-manager Retry registered an "active" row even on 4xx/5xx and had no catch (unhandled rejection) | res.ok check + error toast + try/catch |
| B9 | MEDIUM | `GET /api/download-file` cache path called `statSync` outside try/catch — sweeper deletion mid-flight answered a raw 500 | race-safe fallback to the 202 reprocessing path |
| B10 | MEDIUM | `POST /api/info` video branch: `getVideoInfo` awaited without try/catch → generic 500 instead of the JSON error contract | guarded, parallel with the existence probe (no perf loss) |
| B11 | MEDIUM | iOS native hand-off used `window.open` → blank white tab; closing it cancelled the in-flight Safari download ("save হয় না" — user's screen recording) | same-page attachment navigation + honest "ব্রাউজারে পাঠানো ✓" label + toast (shipped in v0.3.10) |
| B12 | LOW | browse feed cache "instant paint" was wiped by the very next lines (dead code) | painted flag survives revalidation setup |
| B13 | LOW | analyze/browse `res.json()` before `res.ok` → tunnel 502 HTML produced "Unexpected token '<'" toasts | json-guard with honest "server busy?" messages |
| B14 | LOW | Admin sign-out always toasted success even on failure | res.ok check |
| B15 | LOW | ZIP Cancel unavailable in the first ~1 s (zipRun only set by the poll) | id ref captured at start |

## 3. Security audit report

**Fixed (all verified):**

| Severity | Finding | Fix |
| --- | --- | --- |
| HIGH | Bot `/ip` printed `settings.proxyUrl` verbatim — the same secret the web deliberately redacts (can carry `user:pass@host`) + exit IPs/tunnel URLs open to everyone by default | `redactProxy()` always; new `TG_ADMIN_IDS` gate (env or `data/tgbot.json.adminIds`) for `/ip` + `/link`; documented in `.env.example` + README |
| MEDIUM | `/api/ytbrowse` `lastGood` SWR cache unbounded — anonymous unique queries grew server RSS forever | same CACHE_MAX eviction as seedCache + per-IP rate limit |
| MEDIUM | No rate limiting anywhere except prefetch in-flight caps | new `src/lib/ytd/ratelimit.ts` (sliding window, self-sweeping); applied to login (10/min/IP), info (30/min), formats, ytbrowse, spotify-info (6/min — it fans out ~200 searches), spotify-rematch, batch, cancel, save-confirmed, prefetch-batch, download-zip |
| MEDIUM | `/api/admin/auth` login: no attempt limit + uncapped password burned scrypt CPU | rate limit + 200-char cap |
| MEDIUM | `POST /api/telegram` used `Atomics.wait` → blocked the whole Node event loop up to ~9 s per connect/disconnect | async sleep; stopBot/startBot fully awaited |
| MEDIUM | `cleanAll()` was fully synchronous (rmSync walk on the request thread) | async `fs.promises.rm` + try/catch contract |
| MEDIUM | `setup-ubuntu.sh` echoed the generated admin password to the console (contradicted the app's own policy) | points at `.env` instead, never prints |
| LOW | Public 422 error bodies returned engine log tails containing absolute server paths | `PROJECT_ROOT` scrubbed (`[app]`) in download + download-file responses |
| LOW | Cookie/spotify-cookie/ytauth pastes were unbounded (admin-only, but written to disk whole) | 300 KB caps + empty checks |
| LOW | `originOf()` trusted `x-forwarded-*` blindly for OAuth redirects | optional `TRUSTED_ORIGIN` pin |
| LOW | prefetch-batch silently discarded "busy" refusals while claiming `queued: N` | queue-full 429 up front |

**Investigated and verified SAFE (no action):** command injection (all spawns array-argv, fixed binaries, user text as one argv element), path traversal (regex-validated IDs, server-built paths, Zip-Slip-safe names), SQL/NoSQL injection (no SQL), XSS (single static theme-init script, React escaping everywhere), SSRF (no route fetches user URLs — fixed hosts + regex IDs only), CSRF (SameSite=lax admin cookie + OAuth state HMAC), webhook security (bot uses long-polling — no webhook to spoof), secrets in code (none — verified by pattern sweep), Telegram token handling (validated against getMe before save, shape-only errors).

## 4. Modified / added / removed files

**Added:** `src/lib/ytd/ratelimit.ts` · `scripts/tests/api_audit_test.mjs` (28 checks) · `scripts/tunnel-url-watcher.sh` + `tunnel-url.service` (system) · this report · rewritten `README.md` · extended `.env.example` (TG_ADMIN_IDS, TRUSTED_ORIGIN).

**Modified:** `src/pages/index.tsx` (spec-tagged dl states, ZIP poll cap/counter, seed-once delivery, cancel-id ref, json guards) · `src/pages/browse.tsx` (wait-loop leak, probe guard parity, dead-paint fix, spec tags) · `src/components/dl-sheet.tsx` (probe seq guard, dialog a11y) · `src/components/dl-manager.tsx` (guarded retry, dialog a11y) · `src/pages/admin.tsx` (honest sign-out) · `src/app/api/` — info, download, download-file, cancel, save-confirmed, formats, batch, prefetch-batch, download-zip, ytbrowse, spotify-info, spotify-rematch, cookies, ytauth, spotify-cookie, admin/auth, admin/clean, telegram (rate limits, guards, async bot control) · `src/lib/ytd/` — google.ts (origin pin), cleanup.ts (async cleanAll), settings.ts / dlm.ts / activity.ts / jobs.ts (v0.3.9-0.3.10 delivery + history) · `scripts/tgbot.mjs` (admin gate, redaction, tunnel-URL fast path) · `scripts/setup-ubuntu.sh` (no password echo) · `package.json` (0.4.0).

**Removed:** no files removed; no features removed. Dead code left in place where removal risked churn (dl-sheet's unreachable "started ✓" chip) — noted below.

## 5-7. Website / Telegram / engine improvement summaries

- **Website:** honest per-quality download states; ZIP counter + timeout + early cancel; delivery default no longer fights the user; guarded retry; a11y (role=dialog/aria-modal on both overlays); stale-probe and stale-analyze guards; non-JSON gateway errors produce honest toasts. Visual identity untouched.
- **Telegram bot:** credential-redacted `/ip`; admin-gated infra commands (opt-in); instant `/link` from the URL watcher; queue/persist/delivery logic verified by the 17-check mock suite (17/17 green).
- **Engine:** lifecycle unchanged where it was already correct (it was); gained upstream protection from zip fan-out and prefetch abuse; manual clean now async; failure logs public responses scrubbed.

## 8-10. Testing results (real execution, production server)

**`sudo node scripts/tests/api_audit_test.mjs` — 28/28 PASS**, including: auth gates (admin routes 403 without session, internal routes 401/403 without key), input validation (bad videoId/path-traversal/oversized → 400), rate limits (login 429, info 429), full download lifecycle (start → engine done in 27 s → 124,185,320-byte stream matching the advertised `X-Media-Size` exactly → Range 206 slice byte-identical to the source range), **3 parallel downloads 3/3 complete**, ZIP pipeline (valid PK zip for a real batch), ytbrowse live (18 items).

**`node scripts/tests/tgbot_mock_test.mjs` — 17/17 PASS**: user registry, broadcast lifecycle + retry-after, fetchTrack busy-retry, video flow with sendDocument, queue persistence across restarts, /mode panel persistence. (Note: an initial run failed with EDQUOT — a full /tmp tmpfs on the box, not a code defect; after cleaning /tmp all 17 pass.)

**Browser E2E:** audio via UI → row `done, saved ✓` (blob ladder, current admin setting) · video mode verified reachable with per-spec buttons after B4 fix · native-save regression earlier verified (`saved:true, native:true`).

**Bot live:** process connected (`connected as @tgscapper77373_bot`), uncaughtException count 0 across all deploys.

**Telegram real-user delivery** (send link → receive file): requires a human sender; verified via the bot's own backend path (fetch-audio with internal key → real file) + mock coverage of every handler. Documented as the one test needing a live user.

## 11. Tunnel setup improvements

- `tunnel-http.service` (Restart=always) verified: automatic start/reconnect, no duplicate processes, clean shutdown.
- NEW `tunnel-url.service`: watches the cloudflared journal and persists the current quick-tunnel URL to `data/tunnel-url.json` within 15 s of any restart (verified live: file written with the production URL).
- Bot `/link` reads the file first (instant, survives journald rotation), journal scan stays the fallback.
- `tunnelwatch.service` (egress WARP↔direct) reviewed: sound policy, no changes needed. No tunnel URLs or credentials hardcoded anywhere.

## 12-14. Docs

`README.md` fully rewritten (architecture, stack, structure, install, dev, env, ffmpeg, bot/tunnel/deploy, full API table, admin, troubleshooting, common errors, security recommendations, tests, known limitations). `.env.example` now documents every variable the app reads including the two new gates.

## 15. Known remaining issues and limitations

1. Telegram real-user delivery E2E needs a human sender (backend path + mock suite cover it; see §8).
2. dl-sheet's `ready`/`started ✓` chip is unreachable (sheet closes on success) — harmless dead code left in place deliberately.
3. ZIP builder does one extra read per file for CRC-before-header (STORE design) — acceptable at this scale.
4. Quick-tunnel hostnames rotate (trycloudflare design); named tunnels remove this.
5. `prefetch`'s per-IP cap trusts `x-forwarded-for` (spoofable behind non-sanitizing proxies) — bounded by the global engine cap, kept knowingly.
6. Browser download outcomes are not observable from JS — the site can only claim "handed to browser ✓" (spec-honest labeling shipped).

## 16. Production-readiness assessment

**READY.** The engine's queue/cap/watchdog architecture already survived a real multi-user outage post-mortem (2026-12-07); this audit closed the remaining abuse surfaces (zip fan-out, unbounded caches/rates), made displayed state honest (spec-tagging), removed the event-loop blockers, hardened auth/rate limits, automated tunnel URL tracking, and added a repeatable 45-check automated test suite (28 API + 17 bot). Build green (`tsc --noEmit` clean), full API battery green, bot mock suite green, E2E downloads verified with byte-level integrity checks, zero uncaught exceptions across all deploys.

— Generated by the final audit run, 2026-12-15

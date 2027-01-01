# Lovetta — Progress

> Completed work is in the [Archive](#archive) section below.

## 24h follow-up + CRITICAL onboarding.js jsonb fix (2026-06-01)

Re-ran the weekly analysis 24h after shipping the funnel observability fixes (workflow `w9yred7z7`, 8 agents). Report at `docs/WEEKLY_ANALYSIS_FOLLOWUP_2026-05-31.md`.

**Verdicts from the comparison:**
- **Debounce + funnel-SQL fixes: ✅ working.** The 60s minute-multiple peaks and the 0-2s zero-tail are gone. Last week's "60% ghosters" / "19/19 privaterelay zero-action" was a measurement artifact — true ghoster rate in the 18-user post-deploy cohort is **2/18 = 11%**, not ~60%.
- **OLD "returned" metric was systematically off by 17-28pp absolute.** On 18 post-deploy signups: OLD=50%, NEW=78% (38.9% false-negative rate).
- **Sentinels firing 1.0 per signup.** signup_response_sent, welcome_flow_assigned, first_authenticated_request all reliable.
- **`paywall_closed_without_subscribe` is mechanical-close noise, not a real decline signal.** A_control users dismiss in 2-8s (median ~3s) but 5/6 still go on to chat. Don't use as a "declined subscription" metric.

**CRITICAL bug shipped on 2026-05-30 and detected 2026-06-01**: `server/src/onboarding.js:autoProvisionFirstCompanion` was throwing `invalid input syntax for type json` on every B-assigned user because it passed the jsonb `traits` array straight from the SELECT into the INSERT — node-pg serializes JS arrays as PG array literals `{a,b}` which fail the jsonb cast. The defensive try/catch swallowed the error and silently degraded all 8 B-assigned users to A_control's flow. **We were running A vs (silently-degraded A), not A vs B, for the entire 24h window.** Fixed by mirroring the `companion-api.js:183` pattern: `JSON.stringify(t.traits || [])` before binding.

- [x] Patched `server/src/onboarding.js:113-130` — JSON.stringify(t.traits || []) before INSERT.
- [x] Sanity test against test DB: end-to-end provisioning works — user_companion, conversation, and opener message all created. `traits` round-trips correctly.
- [x] `npm run test:e2e:api` 30/30, `:ai` 149/149 green.
- [ ] A/B clock effectively resets on this deploy. Re-check in 3 days.

## Welcome-flow A/B controls in admin Settings (2026-05-30)

Closes QA ISSUE-001 (2026-05-30 report): the `welcome_flow_B_*` flags existed in the DB (migration v67) but were not editable in the admin Settings UI, so launching/ramping the A/B required a manual `UPDATE app_settings`. PROGRESS claimed they were flippable "in admin Settings" — they weren't.

While wiring the UI, found two of the six seeded settings were **dead** (read by nothing): `welcome_flow_B_defer_paywall_until_msgs` and `plan_modal_defer_msgs`. The paywall-defer threshold was hardcoded to `3` in two places. Exposing dead controls would be a fake-control bug, so wired them up too.

- [x] `public/admin.html` — new "Onboarding & Welcome Flow (A/B)" section in the Settings tab; renders 6 controls (master toggle, traffic %, template name, B defer-paywall #, A plan-modal defer #, opener-style select). Reuses existing savers (`saveToggleSetting` / `saveSetting` / `saveEconSetting`); no API change needed (PUT has no key whitelist; `app_settings.value` is JSONB).
- [x] `server/src/chat-api.js` — `suggestPlanDrawer` now reads `welcome_flow_B_defer_paywall_until_msgs` (default 3, query gated behind `auto_provisioned`) instead of hardcoded `=== 3`.
- [x] `server/src/companion-api.js` — `/api/companions` response now includes `planModalDeferMsgs` (from `plan_modal_defer_msgs`, default 3).
- [x] `web/src/pages/CompanionList.jsx` — plan-modal engagement gate uses `planModalDeferMsgs` from the response instead of hardcoded `>= 3`.
- [x] Tests: `npm run test:e2e:api` 30/30 + `:ui` 48/48, web build green.
- [x] Live smoke: all 6 controls render + each save type round-trips through JSONB (`true`/`25`/`"Aiko"`/`"gratitude_v0"`), 0 console errors.
- [x] Adversarial review workflow (4 dimensions × independent skeptics): 0 findings — diff clean on data round-trip, regression, XSS/DOM, edge cases.

## Funnel observability fixes + safety net (2026-05-30)

Driven by `docs/APPLE_RELAY_INVESTIGATION_2026-05-30.md`. The 11-agent workflow proved the "19/19 Apple-relay ghost" narrative was a measurement artifact: 60s debounce on `last_activity` + `api_consumption` only tracking AI calls made engaged users look identical to true ghosters. One specific ghoster (`shhrdvsh72@privaterelay.appleid.com`) actually made 6 authed calls within 7s. Histogram of `last_activity − created_at` spikes at exact 60/120/180/240s multiples — dispositive proof.

`npm run test:e2e:api` 30/30 + `:ai` 149/149 green. `npm run build:ios` ran.

**Fix 1 — debounce + race on `last_activity`** (`server/src/auth-middleware.js`)
- `ACTIVITY_DEBOUNCE` 60_000ms → 5_000ms. 5s still cuts 95%+ of redundant writes for chat streams.
- `UPDATE users SET last_activity = GREATEST(last_activity, NOW())` — fire-and-forget UPDATEs can no longer rewind the timestamp.

**Fix 2 — funnel "returned" metric** (`server/src/admin-api.js:472`)
- Now reads real activity: any non-signup `user_events` row created >5s after the signup, OR any user message — instead of the artifact-corrupted `last_activity > created_at + 5 min`.

**Fix 3 — `AuthContext.refreshUser` token-clearing** (`web/src/contexts/AuthContext.jsx`)
- Only clear tokens on a 401. Network errors / 5xx / aborts keep tokens; `lib/api.js` handles 401-refresh on the next request. Eliminates a latent footgun that could strand returning users on transient outages.

**Fix 5 — device classification** (`server/src/device.js`, `server/src/auth-api.js` × 6 callers, `web/src/lib/api.js`)
- Client sends explicit `X-Lovetta-Platform: ios-native` (or `android-native`) header when `Capacitor.isNativePlatform()`. Bulletproof signal.
- Server reads it as the highest-fidelity input in `classifyDevice(userAgent, hint, platformHeader)`.
- New heuristic fallback: iPhone/iPad UA without `Safari/` / `CriOS/` / `FxiOS/` → `'ios'` (catches in-app WebKit). Fixes "0/862 users showed `lovetta-ios` UA despite 83 RevenueCat subs."

**Safety net — 3 new sentinel event types** (`server/src/events.js`, `auth-middleware.js`, `auth-api.js` × 6 signup branches, new `POST /api/user/events`, `web/src/components/PlanModal.jsx`)
- `signup_response_sent` — emitted immediately after every successful signup in all 6 branches (email POST, Google web callback, Google native POST, Apple email, Apple synthetic, Telegram).
- `first_authenticated_request` — emitted exactly ONCE per user from `auth-middleware` on the first /me hit, regardless of debounce.
- `paywall_closed_without_subscribe` — fired from PlanModal "Skip for now" via new `POST /api/user/events` endpoint (whitelisted event types only). Lets us split "client never returned" from "client returned and bounced off Pricing" in future analyses without ambiguity.

**Why this matters**: the next weekly analysis won't be lying. We can now compute real retention directly from sentinels:
- Signups missing `first_authenticated_request` within 5 min = true ghosters (client never came back)
- Signups with both events but no `companion_created` within 5 min = engaged-but-bounced (UX problem)
- Signups with `paywall_closed_without_subscribe` = paywall abandonment (the welcome-flow B target)

## Welcome flow B + 3 grafts — Direct-to-Chat A/B (2026-05-30)

Implements the recommended approach from `docs/WELCOME_FLOW_DECISION_2026-05-30.md`. 12-agent diagnosis+design workflow chose B (auto-provision Lily + her conversation + a pre-baked opener at signup time) over 4 alternatives. Feature-flagged, default OFF; flip `welcome_flow_B_skip_create` in admin Settings to enable, `welcome_flow_B_variant_pct` to control the % in B.

Tests: `npm run test:e2e:api` 30/30 + `:ai` 149/149 + `:ui` 48/48 green. `npm run build:ios` ran.

**Server**
- [x] Migration `v67_welcome_flow_b_skip_create` — adds `user_companions.auto_provisioned`, `companion_templates.opener_{line,context,scene}` columns, seeds Lily's opener, and inserts 6 app_settings (the flag, variant pct, template name, deferred-paywall msg count, first-message style, plan-modal defer msgs).
- [x] New `server/src/onboarding.js` exporting `autoProvisionFirstCompanion(userId, client, opts)`. FNV-1a hash mod 100 for stable per-user variant assignment. Reads the flag + pct, looks up the template, inserts user_companion (auto_provisioned=TRUE) + conversation + opener message in one go. Defensive — never throws to caller; logs `welcome_flow_assigned` + `welcome_flow_auto_provisioned` events.
- [x] `server/src/auth-api.js` — wired into all 4 signup branches (email POST, Google web callback, Google native POST, Apple POST with both email and synthetic-email sub-branches). Apple reviewer (`APPLE_REVIEWER_ID`) is hard-pinned to A_control. Google web callback appends `onboardingVariant` + `onboardingCompanionId` to the redirect URL since it can't return JSON; JSON-returning branches add an `onboarding` field to the response.
- [x] `server/src/companion-api.js:207` — opener system prompt is now configurable via `first_message_style` setting. Default `casual_question_v1` requires ending with one concrete 5-word-or-fewer question; legacy `gratitude_v0` preserved as a fallback. Single-line win per the diagnosis: 9/10 sampled openers had no `?` before.
- [x] `server/src/chat-api.js` — at message #3 for users with auto-provisioned companions, the SSE `done` event includes `suggestPlanDrawer: true` so the client knows when to surface the (deferred) paywall.

**Client**
- [x] New `web/src/lib/postSignupNav.js` — `resolvePostSignupPath(signupResponse)` returns `/chat/{id}?firstSession=1` when the server auto-provisioned, else legacy `/pricing?onboarding=1`.
- [x] `web/src/pages/Signup.jsx` — email signup captures the signup response and routes via the helper. Apple/Google sign-in success callbacks now receive the API `data` so they can route the same way.
- [x] `web/src/components/AppleSignIn.jsx`, `GoogleSignIn.jsx` — pass `data` through to `onSuccess(data)`.
- [x] `web/src/pages/Login.jsx` — OAuth-callback handler reads `onboardingVariant` + `onboardingCompanionId` from URL query and redirects straight to chat when present.
- [x] `web/src/hooks/useChat.js` — skips the 1.5s auto-photo on `?firstSession=1` (the opener already has the template video; auto-photo burns free budget).
- [x] `web/src/pages/ChatPage.jsx` — `?firstSession=1` renders a dismissible "Tap her avatar to explore other girlfriends" chip above MessageList; Dismiss strips the flag from the URL so reload doesn't re-show it.
- [x] `web/src/pages/CompanionList.jsx` — Promise.all restructured to combine companions + billing-status results; plan modal only shows when `totalUserMessages >= 3` (defers the signup-blast paywall).
- [x] `web/src/pages/Pricing.jsx` — when entered with `?onboarding=1`, sets `lovetta-plan-skipped=1` on mount so a silent dismiss has the same persistence as the explicit Skip button (kills the double-paywall stack).
- [x] `e2e/companion-chat.test.js` — `custom companion creation works` test now picks an avatar before clicking Continue (avatar is required server-side per fix H from the prior batch).

**A/B**: Flag default OFF. To enable: `INSERT INTO app_settings ... SET value='true' WHERE key='welcome_flow_B_skip_create'`. Stable hash mod 100 → bucket < `welcome_flow_B_variant_pct` is variant B. Both variants log `welcome_flow_assigned`.

**Out of scope (not addressed by B):**
- The Apple-relay (`@privaterelay.appleid.com`) zero-action ghost signal (19/19) — looks like an OAuth callback / token-not-persisted bug on iOS Safari. Worth a separate investigation.

## Weekly-analysis fixes batch (2026-05-30)

Driven by `docs/WEEKLY_ANALYSIS_2026-05-30.md`. 12-agent workflow planned each fix to file-line precision; applied in conflict-checker safe order. `npm run test:e2e:api` 30/30 + `npm run test:e2e:ai` 149/149 green.

- [x] **A — Kontext null image_url guard** (`server/src/ai.js`). Validates `referenceImageUrl` non-null+non-empty before PuLID/Kontext call. Stops the 19/wk silent failures hitting 5 users.
- [x] **B — Empty assistant message guard** (`server/src/chat-api.js` × 3 INSERT sites). Skip persisting + emit `error:empty_response` SSE when content is empty AND no media is pending.
- [x] **C — Tip-flow observability** (`billing-api.js`, `billing.js`, `consumption.js` × 3, `memory.js`, new migration `v65_tips_stripe_session_id`). Writes a `status='pending'` row on Stripe Checkout creation; webhook upgrades to `succeeded` via UPDATE-then-INSERT-fallback (avoids partial-unique-index ON CONFLICT issue). `checkout.session.expired` / `async_payment_failed` mark the row `failed`. All revenue-counting queries now filter `status='succeeded'`.
- [x] **D — Tip-request rate limit** (`consumption.js`, `chat-api.js`). 6h per-user-per-source Redis cooldown via `acquireTipRequestSlot(userId, source)`. Caps the runaway-modal-loop pattern (101 events/user/3d).
- [x] **E — Proactive-messaging kill switch** (`proactive.js`, new migration `v64_proactive_messages_kill_switch`). App setting `proactive_messages_enabled` defaults to `false` (engagement was 0.67% reply); reactivation path still runs.
- [x] **F — Hard free-tier caps** (`consumption.js`, `chat-api.js` × 2, new migration `v66_free_user_hard_caps`). `checkFreeLimit` now returns `{blocked, reason}` with daily ($0.30) + lifetime ($5.00) caps in addition to weekly. New error code `trial_exhausted` for the harder caps so the UI can switch from soft tip modal to firm upgrade prompt.
- [x] **G — fal.ai video safety_checker disabled** (`ai.js`, `chat-api.js`). Pass `enable_safety_checker: false` on wan/v2.6 video calls (was defaulting to true → false-positives on mild romantic prompts). Background-media `.catch` now detects content-policy strings and switches the in-character failure line to `content_policy` instead of generic `generation_error`.
- [x] **H — Custom companion avatar required** (`companion-api.js`). 400 reject when `templateId` is null AND `avatarUrl` is blank. Stops the 23% NULL avatar_url leak.
- [x] **I — UTM persistence across OAuth** (`web/src/pages/Login.jsx`, `Signup.jsx`). Capture `utm_source/medium/campaign` from URL into existing localStorage keys on page mount. Apple/Google sign-in already reads them. Fixes the OAuth-redirect drop that wiped UTMs for 96/97 signups.
- [x] **J — Quality-flags telemetry** (`chat-api.js` × 3). Helper `computeContentQualityFlags()` adds `content_too_short`, `long_reply`, `high_emoji_density`, `no_concrete_detail` to the flags stored on every assistant message. Make persona drift visible in Chat Insights.
- [x] **K — Legacy voice ID remap** (new migration `v63_remap_orphan_voice_to_crystal`). Updates the 19 user_companions + any companion_templates using orphan voice `hA4zGnmTwX2NQiTRMt7o` to Crystal (the most popular catalog voice).
- [x] **L — Differentiated media failure lines** (`media-chat.js`). New `content_policy` failure-line pool (playful/romantic/bold/shy variants) so users can self-correct on a rejected prompt instead of seeing the generic "phone's acting up" for every failure cause.

Out of scope (UX/business decisions, not code):
- Paywall conversion rebuild (0 of 14 paywall-exposed signups subscribed). Needs design A/B.
- RevenueCat trial-to-paid collapse (2 of 88 lifetime subs active). Needs business call on trial length / removing trial on yearly.
- Welcome-flow / first-5-min retention (59% never return). Needs UX work.

## Admin "Girls" tab — companion usage tops (2026-05-08)

- [x] Added `GET /api/admin/companion-usage?days=N` to `server/src/admin-api.js`. Returns 4 tops: by image, by voice (TTS via `api_consumption.call_type`), by video, by total user messages. Templates + custom (custom companions aggregated under "(Custom)"). Test users filtered via existing `testUserFilter`.
- [x] Added "Girls" tab to `public/admin.html` with 1d/7d/30d/90d/1y period selector and 4 tables. Each row shows avatar, companion name, style badge, count, distinct users; voice table also shows cost $; messages table also shows AI msg count.
- [x] `npm run test:e2e:api` 30/30 green.
- [x] Browser-verified on local dev: tab loads under `/admin.html#girls`, period buttons work, mock-data render shows tables align cleanly. Prod sanity check via direct SQL: Top by image (90d) → (Custom)=761/77u, Luna=168/39u; Top by TTS → (Custom)=483/41u, Luna=158/7u, Sophia=139/3u.

## Value Prompt Daily Cap (2026-05-08)

- [x] Update `plan.md` and `PROGRESS.md` with scope before code changes
- [x] Change value prompt cap from 7 days per reason to daily global + daily per-reason checks
- [x] Add focused tests for daily global and reason caps
- [x] Run the smallest relevant test bucket — `npm run test:e2e:ai` passed (149/149)
- [x] Update tracking files with final status and verification

## QA fixes round 2: subscription label + deliverability tests (2026-05-08)

QA report v2: `.mystack/qa-reports/qa-report-lovetta-local-2026-05-08-v2.md` (health 92/100). The one observation (Profile shows "Active" for free users in dev) is fixed plus the suggested unit-test gap is filled.

- [x] `web/src/pages/Profile.jsx` — Subscription card now requires `subscription.plan` (not just `hasSubscription`) before rendering "Active"; falls through to "No active plan / Try Free" otherwise. Fixes the dev-mode mislabel where `isSubscriptionActive` returns true for unpaid users to allow access.
- [x] `web/src/pages/Home.jsx` — Same condition tightening on the Subscription card label and Manage/Subscribe button.
- [x] `e2e/ai.test.js` — Added 10 unit tests for `isCompanionEmailDeliverable`: empty/whitespace, test+QA emails, relay (telegram/apple) emails, `email_disabled`, `marketing_unsubscribed`, synthetic with/without `real_email`, normal emails, `to_email` fallback shape, case insensitivity.
- [x] `npm run test:e2e:ai` — 146/146 green (was 136 before)

## Test Email Send (2026-05-08)

- [x] Confirm email helper export and current worktree state
- [x] Send one internal test email
- [x] Record send result
- Result: accepted by email provider with id `d0b9c7ff-df1b-4ffa-864a-49526cc1eb45`.

## Email Notification Default-On Fix (2026-05-08)

- [x] Update `plan.md` and `PROGRESS.md` with implementation scope before code changes
- [x] Add a migration that sets `notify_new_messages` default to `true` and backfills existing users
- [x] Make missing preference rows behave as email notifications enabled in the API and notification send paths
- [x] Add deliverability/opt-out guards before sending companion notification emails
- [x] Send reactivation companion emails for eligible dormant free users, with the existing reactivation cooldown
- [x] Run the smallest relevant test bucket
- [x] Update `plan.md` and `PROGRESS.md` with final status and verification
- Notes: Added `v62_email_notifications_default_on`, defaulted missing preference rows to email-on, upserted `last_notification_at` for missing rows, added companion email deliverability guards, and added email delivery to free-user reactivation.
- Verification: syntax checks passed for touched server files; `npm run test:e2e:api` passed (30/30).

## QA fixes for `62c260e` chat research improvements (2026-05-08)

QA report: `.mystack/qa-reports/qa-report-lovetta-local-2026-05-08.md` (health 84/100).

- [x] Issue 1 (medium): gate value prompt on `userMessageCount >= 3` so free users don't get an upgrade card on the very first message
  - `server/src/chat-api.js:pickValuePromptReason` — short-circuit when under threshold
  - `server/src/chat-intelligence.js:maybeCreateValuePrompt` — centralized gate (defense-in-depth, also covers `/request-media` call site)
- [x] Issue 2 (low): admin `chat-insights` `valuePrompts` + `mediaFailures` queries didn't apply `testUserFilter` — joined `users` and added the filter so QA traffic doesn't pollute prod analytics
- [x] Issue 3 (low): perceived media-placeholder latency on first turn — partly mitigated by Issue 1 fix (no value-prompt card now stacks under the placeholder), no further code change
- [x] Syntax checks pass on all 3 modified files
- [x] `npm run test:e2e:ai` — 136/136 green
- [x] `npm run test:e2e:api` — 29/29 green
- [x] Verified in browser: fresh signup → 1st msg gets clean reply (no Unlock card) → 3rd msg with media intent → "Unlock Premium" fires. Screenshots: `screenshots/17-fixed-first-msg.png`, `screenshots/18-fixed-3rd-msg.png`
- [x] Verified admin filter: 2 value_prompt_events exist in DB (both from QA test users), `/api/admin/chat-insights` returns `valuePrompts: []`

## Email + Push Return Analysis (2026-05-08)

- [x] Update `plan.md` and `PROGRESS.md` with research scope before analysis
- [x] Trace email notification, push notification, proactive, and reactivation code paths
- [x] Identify the production tables/columns that can measure notification reach
- [x] Run read-only aggregate SQL for opt-in, token availability, notification sends, and returns
- [x] Interpret whether notifications correlate with users returning
- [x] Update `plan.md` and `PROGRESS.md` with final findings
- Findings: prod snapshot 2026-05-08 15:51 UTC shows 527 real users, 4 with `notify_new_messages`, 4 deliverable by email, 38 with APNs tokens, 0 with web push tokens, 3 with both notify+push, and only 1 user ever marked with `last_notification_at`.
- Return signal: matured proactive messages had 7/110 replies within 72h (6.4%); subset with a push token at send time had 6/32 replies (18.8%), versus 1/78 (1.3%) without push-token availability. This is directional only because push sends are not logged and the push-token cohort is tiny.
- Reactivation: 16 `reactivation_messages` rows exist from the new reactivation job, with 0 `responded_at` so far; the real-user proactive-slot view counted 10 reactivation messages and 0 replies. Too early to judge.
- Verification: read-only aggregate production SQL only; no runtime code changed, tests skipped.

## Execute Chat Research Improvements P0-P2 (2026-05-08)

- [x] Update `plan.md` and `PROGRESS.md` with full implementation scope before code changes
- [x] Add DB migration for scene state, profile/style, value prompts, reactivation tracking, and insights metadata
- [x] Implement adaptive reply pacing and anti-repetition guard
- [x] Implement scene-state extraction/injection for active roleplay conversations
- [x] Implement platform-aware taboo policy and aggregate counters
- [x] Tighten media intent/reliability handling and media failure reason analytics
- [x] Implement value-moment monetization prompts and outcome instrumentation
- [x] Implement ethical free-user reactivation for high-intent dormant sessions
- [x] Implement custom companion preference/flywheel data in APIs/UI
- [x] Add language/slang detection and multilingual intent coverage
- [x] Add privacy-preserving Chat Insights admin endpoint and UI tab
- [x] Add/update relevant API/AI/UI tests
- [x] Run `npm run test:e2e:ai`
- [x] Run `npm run test:e2e:api`
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and verification notes
- Notes: Added `v61_chat_research_improvements`, deterministic chat-intelligence helpers, adaptive chat/media/policy wiring, value prompts, free-user reactivation, companion-list flywheel signals, Chat Insights admin aggregates/UI, and bounded companion first-message fallback.
- Verification: `npm run test:e2e:ai` passed; `npm run test:e2e:api` passed; `npm run test:e2e:ui` passed after adding the bounded companion-creation fallback for slow first-message generation.

## User Chat Research + Logic Improvement Audit (2026-05-08)

- [x] Update `plan.md` and `PROGRESS.md` with research scope before analysis
- [x] Review existing chat-analysis report/script and relevant chat AI code paths
- [x] Run read-only local/prod-safe queries only if needed, keeping findings aggregate/anonymized
- [x] Research current public signals about AI girlfriend / AI companion user behavior
- [x] Write prioritized product and chat-logic recommendations in `docs/USER_CHAT_RESEARCH_2026-05-08.md`
- [x] Update `plan.md` and `PROGRESS.md` with final status and verification notes
- Findings: explicit sexual chat (21.4% of user msgs), romance/affection (14.5%), family/taboo markers (10.8%), roleplay/scene control (8.0%), media requests (7.3%), emotional-support language (0.6%).
- Logic priorities: adaptive reply pacing, scene-state memory, media reliability, platform-aware taboo policy, value-moment monetization, ethical free-user reactivation, custom-companion flywheel, localization/slang coverage.
- Verification: no runtime code changed; tests skipped intentionally.

## Chat Usage Analysis — in-conversation drop-off + top users (2026-05-07)

Plan: `/Users/vasily/.claude/plans/analize-usess-chats-where-bubbly-naur.md`.

One-off prod analysis: where users ghost inside conversations (Funnel tab only covers pre-chat),
who the top active users are, and how they actually use the app (avg msg length, hours, companions, transcripts).

- [x] Add `scripts/chat-analysis.js` — Node + `pg`, 8 read-only queries, writes Markdown
- [x] Run against prod via `DATABASE_URL=$(heroku config:get DATABASE_URL -a lovetta) node scripts/chat-analysis.js`
- [x] Generate `docs/CHAT_ANALYSIS_2026-05-07.md` — 521 real users, 318 with msgs, 32k messages, 15.7k user msgs
- [x] Verify TEST_FILTER excludes test users; transcripts render readably
- [x] Follow-up (2026-05-08): `scripts/chat-analysis-followup.js` + `docs/CHAT_ANALYSIS_FOLLOWUP_2026-05-08.md` answering "is proactive reaching dormant users?" and "why doesn't paywall fire?"
  - Proactive: only **3 of 527 users** are eligible (gated on active subscription via `proactive.js:117-119`). Reach to dormant cohort: 12 of 268 dormant users got *any* proactive. Reply-rate from proactive→dormant: 2/102 (2%). Effectively no revival.
  - Paywall: **`tip_request_threshold_free_usd` was raised 10× from $0.10/week to $1/week on 2026-05-04** (4 days before this analysis). Funnel events instrumented 2026-04-29, so the window where paywall could fire AND be logged was only 5 days. Total `paywall_blocked` events ever: 8, from 3 users. Lifetime spend on never-payers = $73.66 of $87.03 total (**85%**).
- [ ] (Phase 2 — separate PR) Promote 2-3 most useful queries into a "Chat Analysis" admin tab

## Funnel instrumentation: events, device_type, paywall logging (2026-04-29)

Triggered by 7-day funnel analysis (`/Users/vasily/.claude/plans/analize-hwy-user-ignup-serialized-alpaca.md`):
51 signups, 0 paid, 47 non-payers, **paywall trigger has zero metadata signal** for any of the 7 heavy
non-payers (top user: 263 msgs / $2.11 model spend / never asked). Instrumenting the funnel so future
analysis can answer the question without reading transcripts by hand.

- [x] Migration v60 — `user_events` table for funnel events (signup / companion_created / first_message_sent / paywall_blocked / tip_requested)
- [x] `server/src/device.js` — server-side User-Agent → device_type parser (ios/android/web-mobile/web-tablet/web-desktop)
- [x] `server/src/events.js` — `logEvent(userId, eventType, metadata)` helper + named convenience fns
- [x] Wire device_type into all 5 user INSERTs in `server/src/auth-api.js` (email, google web/native, apple email/synthetic, telegram)
- [x] Emit `signup` event from each signup path
- [x] Emit `companion_created` event in `server/src/companion-api.js`
- [x] Emit `first_message_sent` event in `server/src/chat-api.js` (only on first user message ever, gated by `hasEvent`)
- [x] Emit `paywall_blocked` event at both `free_limit_reached` sites + `tip_requested` at `media_blocked` site
- [x] Emit `tip_requested` event when `_checkThreshold` exceeds (paying-user paywall, deduped via existing Redis cache)
- [x] `npm run test:e2e:api` — 28/28 green
- [x] `npm run test:e2e:ai` — 131/131 green
- [x] node syntax check — all modified modules load
- [x] Commit + push (9434f3e); migration v60 applied on Heroku boot
- [x] Admin: `GET /api/admin/funnel?days=N` endpoint with funnel stages, by-provider, by-device, histogram, eventCounts (test-user filtered)
- [x] Admin: new "Funnel" tab in `public/admin.html` with 1d/7d/30d/90d/1y period selector, drop-off table, breakdowns
- [x] Verified shape locally + funnel SQL against prod (51 signups, 4 sub_churned matches prior analysis; 2 first_message_sent events already captured post-deploy)

## Auth heartbeat 401 loop + companion-create skeleton (2026-04-24)

Backport of fixes from Mystery Lab (bugs inherited from shared code lineage).

- [x] `web/src/lib/api.js` — narrowed interceptor skip list from blanket `/api/auth/*` to only `/api/auth/{refresh,login,signup}`. Stops the 60s `/api/auth/me` heartbeat from looping on 401 once the access token expires.
- [x] `web/src/pages/CompanionCreate.jsx` — 12-card pulsing skeleton while `/api/companions/templates` loads, so the grid doesn't paint blank.

## Chat Quality Fixes — refusal recovery + media-failure line + memory extension (2026-04-22)

Plan: `/Users/vasily/.claude/plans/analize-las-week-chats-gleaming-tome.md`.

### Batch 1 — P0 (user-visible fixes)

- [x] Track 1: `detectRefusal()` + prompts in `server/src/age-guard.js`
- [x] Track 1: streamChat + chatCompletion regen loops in `server/src/ai.js` — level-aware fallback (level 0 no switch, level 1+ switches to rocinante-12b on 2nd refusal)
- [x] Track 1: bump `MAX_REGENERATE_ATTEMPTS` 2→3, wire effective level via `getEffectiveTextLevel`
- [x] Track 2: migration v57 — `ALTER TABLE messages ADD COLUMN media_error TEXT`
- [x] Track 2: `getMediaFailureLine(reason, companion)` helper in `media-chat.js` — style-matched pools per reason
- [x] Track 2: `generateOrReuseMedia` returns `{failed, reason}` on rate-limit; bg media job in `chat-api.js` appends in-character line + persists `media_error`
- [x] Track 5: `buildCompanionBackstopLine()` one-shot LLM call on MAX_REGENERATE hit, falls back to canned line
- [x] E2E tests: detectRefusal pattern coverage + getMediaFailureLine + updated rate-limit return-shape test
- [x] `npm run test:e2e:ai` (119 passed) + `test:e2e:api` (28 passed) green
- [ ] Commit + push Batch 1

### Batch 2 — P1 (memory + admin)

- [x] Track 3: migration v58 — `user_profile` table; raise `MAX_FACTS` 30→50
- [x] Track 3: rewrite extraction prompt (removed "DO NOT EXTRACT" blanket), added `relationship` + `intimacy` categories to `VALID_CATEGORIES`, loosened `isJunkFact`
- [x] Track 3: deterministic name capture — user-side patterns ("my name is X", "I'm X, nice to meet", "call me X") + assistant-side 3+ turn detection ("Hey X")
- [x] Track 3: `buildUserContext(userId, {level})` — level-0 skips `intimacy` facts + `kink_tags`, stores everything
- [x] Track 3: `buildMemoryContext` accepts `{level}` and filters intimacy category at level 0
- [x] Track 3: `maybeCompactOldSummaries` — compacts oldest 5 summaries into 1 meta-summary at 10+ summaries
- [x] Track 3: wired level-aware injection in `chat-api.js` (3 call sites), `proactive.js`, `email.js`
- [x] Track 4: `/api/admin/chats/flagged` adds `safety_refusal` category with refusal regex
- [x] Track 4: new endpoint `/api/admin/quality-stats?days=7` + Overview cards (refusals recovered, refusals blocked, media failures)
- [x] E2E tests: detectDisplayName (8 patterns), level-gated memory injection (4 DB-backed tests)
- [x] `npm run test:e2e:ai` (131 passed) + `test:e2e:api` (28 passed) green
- [ ] Commit + push Batch 2

## Chat Quality Audit — last 7 days of prod chats (2026-04-22)

Deliverable only (no code changes). Full report: `/tmp/lovetta-audit-2026-04-22/report.md`.

- [x] Baseline activity + topic buckets (24 users, 57 convs, 4,732 msgs last 7d)
- [x] Image-failure queries (0 stuck pending; 44 hallucinated URLs all on 2026-04-16 — already fixed by 9f35a91)
- [x] Memory-failure queries (7 of 15 long convs have ≤4 facts — extraction under-returns on NSFW RP)
- [x] Refusal / break-character scan (16 "I'm sorry but" upstream refusals leak past age-guard)
- [x] Rate-limit hotspot identification (Dani 14 imgs/day over cap; 6 companions hit video cap)
- [x] Spot-check worst conversations (`d04cbd30`, `0dc96a2c`, `1942a65e`, `ed0f4e98`, `0dd363a5`)
- [x] Report written with P0-P3 fix proposals
- [ ] User selects which fixes to pursue → separate plan per selection

## Admin Chat Viewer + Breaking-Character Analysis (2026-04-01)

- [x] Add `GET /api/admin/chats` endpoint — list all conversations with search, pagination
- [x] Add `GET /api/admin/chats/:id` endpoint — full conversation detail with messages
- [x] Add `GET /api/admin/chats/flagged` endpoint — regex search for breaking-character patterns
- [x] Add "Chats" tab to admin dashboard with "All Chats" and "Flagged" sub-views
- [x] All Chats: searchable conversation list → click to view full chat bubble view
- [x] Flagged: filter by category (wellness/breaking/bland) and time range, with context
- [x] Tests pass (28 API)
- [x] Add IMMERSION RULES to system prompt — never acknowledge AI, never suggest disconnecting, no wellness/mindfulness

## Expand companion chat memory: 10→30 messages + image/tip awareness (2026-04-01)

- [x] Add `RECENT_MESSAGE_LIMIT = 30` constant and `formatMessagesForAI()` helper in chat-api.js
- [x] Update all 3 message history queries (message, next, request-media) to LIMIT 30 + include media_url/media_type
- [x] Replace `.map()` calls with `formatMessagesForAI()` so AI sees image annotations
- [x] Add tip query to `buildMemoryContext()` in memory.js — shows last 5 tips in system prompt
- [x] Run tests (28 API + 97 AI passed)

## Server-side enforcement for auto-audio toggle (2026-04-01)

- [x] Add `source` param to `waitForMessageAudio` in `web/src/lib/tts.js`, don't retry 403s
- [x] Pass `source: 'auto'` from ChatPage auto-play effect
- [x] Pass `source: 'manual'` from useTTS manual play button
- [x] Server-side check in `POST /api/chat/tts` — reject `source: 'auto'` when `auto_audio` is OFF

## Migrate STT: ElevenLabs → OpenAI gpt-4o-mini-transcribe (2026-04-01)

- [x] Rewrite `transcribeSpeech()` in `server/src/ai.js` — OpenAI API instead of ElevenLabs Scribe v2
- [x] Remove `getElevenLabsSubscription()` from `server/src/ai.js`
- [x] Update `server/src/tts-api.js` — provider/model tracking to openai/gpt-4o-mini-transcribe
- [x] Remove `getElevenLabsCreditsUsed()` from `server/src/consumption.js`
- [x] Simplify `server/src/admin-api.js` — remove ElevenLabs imports and voice/credits data
- [x] Update `public/admin.html` — remove ElevenLabs STT section from Economics tab
- [x] Update `.env` — add OPENAI_API_KEY, comment out ELEVENLABS_API_KEY
- [x] Add OPENAI_API_KEY to Heroku config (v310)
- [x] Run E2E tests — 28 API + 97 AI passed

## Migrate TTS: ElevenLabs → Fish.audio (2026-03-31)

- [x] Add FISH_AUDIO_API_KEY to .env and Heroku
- [x] Rewrite `generateSpeech()` in `server/src/ai.js` for fish.audio API
- [x] Add `getFishAudioBalance()` to `server/src/ai.js`
- [x] Update `server/src/tts-api.js` — action tags for fish.audio S2, consumption tracking, fallback IDs
- [x] Replace 18 voice IDs in `web/src/lib/voices.js` with fish.audio UUIDs
- [x] Update `server/src/companion-api.js` default voice ID
- [x] Add migration v55_fish_audio_voices to `server/src/migrate.js`
- [x] Update `server/src/admin-api.js` — `/voice/credits` endpoint with fish.audio balance + ElevenLabs STT
- [x] Add `getFishAudioUsage()` to `server/src/consumption.js`
- [x] Update `public/admin.html` Economics tab — fish.audio TTS + ElevenLabs STT display
- [x] Update `scripts/generate-voice-previews.js` with 18 new fish.audio voice IDs
- [x] Update `scripts/generate-demo-audio.js` fallback voice ID
- [x] Run voice previews script — 18/18 generated ($0.01 total)
- [x] Run demo audio script — 18/18 templates regenerated

## Audio Features: Demo Voice + Auto-Play in Chat (2026-03-31)

- [x] Create `web/src/lib/audioManager.js` — global singleton (playAudio, stopAudio, setOnStopCallback)
- [x] Create `web/src/lib/tts.js` — waitForMessageAudio polling helper
- [x] Update `web/src/hooks/useTTS.js` — use audioManager instead of raw Audio
- [x] Migration v53: `demo_audio_url` on companion_templates, `auto_audio` on user_preferences
- [x] Update `server/src/user-api.js` — auto_audio in GET/PUT preferences
- [x] Create `scripts/generate-demo-audio.js` — pre-generate demo TTS per template
- [x] Update `web/src/pages/CompanionCreate.jsx` — play demo audio on confirm step, stop on back/voice preview
- [x] Update `web/src/components/chat/ChatHeader.jsx` — speaker icon toggle button
- [x] Update `web/src/hooks/useChat.js` — add lastAssistantMessageId tracking
- [x] Update `web/src/pages/ChatPage.jsx` — full auto-audio logic (preference load, toggle, auto-play, visibility, cleanup)
- [x] Run `node scripts/generate-demo-audio.js` — 18/18 templates generated and uploaded to R2
- [x] Migration v54: seed demo_audio_url for all 18 templates (for prod deploy)
- [x] Run e2e tests — 47 passed, 1 pre-existing failure (iOS welcome heading)

## QA fixes — images for all users + paywall popup + mobile overflow (2026-03-31)

- [x] Remove subscription gate from request-media — images now work for all users, only weekly limit blocks
- [x] Paywall shows friendly popup before plan modal (subscription_required uses FreeLimitPopup first)
- [x] Fix mobile landing page horizontal overflow — added `overflow-x: hidden` to body
- [x] Build React app — success
- [x] Run AI + API + UI e2e tests — all passed (97 + 28 + 48)

## Auto-send photo after intro message (2026-03-31)

- [x] Auto-trigger `request-media` 1.5s after loading a brand-new conversation (1 intro message, no media)
- [x] Run UI e2e tests — 48 passed

## Daily Admin Digest Email (2026-03-28)

- [x] Create `server/src/daily-digest.js` with all Lovetta metrics
- [x] Hook digest worker into `server/src/scheduler.js`
- [x] Add `POST /api/admin/digest/send` manual trigger endpoint
- [x] Test digest email delivery
- [x] Run API e2e tests

## ElevenLabs Credit Tracking for STT + Real-Time Subscription Balance (2026-03-27)

- [x] Switch TTS/STT from fake USD pricing to credit-based (Creator plan: 100K credits/mo)
- [x] `transcribeSpeech()` now returns `{ text, durationSec, credits, costUsd }`
- [x] `generateSpeech()` now returns `credits` alongside `costUsd`
- [x] STT consumption tracking in `tts-api.js` (was completely untracked)
- [x] `getElevenLabsSubscription()` — real-time balance via `/v1/user/subscription` API
- [x] `getElevenLabsCreditsUsed(period)` — local per-call credit breakdown by TTS/STT
- [x] `GET /api/admin/elevenlabs/credits` endpoint for admin dashboard
- [x] Admin Economics: ElevenLabs credits section (used/limit, remaining, tier, reset date)
- [x] Admin Economics: STT column in companion breakdown table

## iOS App Rate Banner + Admin iOS User Identification (2026-03-27)

- [x] v52 migration: `app_feedback` table (rating, feedback, user_id)
- [x] `POST /api/user/app-feedback` endpoint with admin email alerts for low ratings
- [x] `totalUserMessages` count added to `GET /api/companions` response
- [x] Admin: platform filter (iOS/Web) on Users tab
- [x] Admin: 📲 badge on Visitors and Users for Capacitor/iOS users
- [x] Admin: Feedback tab with rating filter, average display, pagination
- [x] `RateAppBanner` component: stars UI, feedback form, App Store redirect
- [x] Integrated in CompanionList after push notification banner

## Personalize Lifecycle Emails from Companion (2026-03-27)

- [x] Add LATERAL join to scheduler queries (abandoned payment, day 1, day 3) to find user's most active companion
- [x] Rewrite `sendAbandonedPaymentReminder` — sends FROM companion, first-person copy, fallback to generic
- [x] Freshen `sendWelcomeDay0` — warmer copy, no bullet list, "Meet Your Girlfriend" CTA
- [x] Rewrite `sendWelcomeDay1` — sends FROM companion, personal subject/body, "Let's Chat" CTA
- [x] Rewrite `sendWelcomeDay3` — sends FROM companion, emotional trial-ending appeal, "Stay With Me" CTA
- [x] All 28 API tests + 97 AI tests pass

## Prod User Analysis + Critical Fixes (2026-03-27)

Based on analysis of 35 real prod users (891 messages):

- [x] Raise web content levels to 2 (intimate) — migration v50
- [x] Enable video generation — migration v50
- [x] Fix media delivery bug: add `media_pending` to chat history SELECT query
- [x] Fix media delivery: auto-resume polling for pending media on page refresh
- [x] Improve memory extraction: restrict to identity/preferences/life categories, better prompt
- [x] Add junk fact filter (blocks ephemeral events, relationship dynamics, sexual acts)
- [x] Add graceful content redirect for levels 0-1 (stay in character, never break immersion)
- [x] Fix age guard fallback message (was robotic "let's talk about something else")
- [x] Run E2E tests — 191 passed, 0 failed
- [x] Fix E2E test poisoning: ai.test.js was resetting model to dead `venice/uncensored`

## Apple App Review Fixes — v1.0 Resubmission
- [x] Update StoreKit tip descriptions (remove "AI girlfriend" → "support your chat")
- [x] Update Info.plist microphone usage (remove "girlfriend")
- [x] Add `DELETE /api/auth/account` endpoint (user-facing soft delete)
- [x] Add delete account UI to Profile page with confirmation modal
- [x] Add `deleteAccount()` to AuthContext
- [x] Run `npm run build:ios` for native changes
- [x] All 28 API tests pass
- [x] All 48 UI tests pass
- [ ] Manual: Update ASC description ("no limits" → "when it's personal")
- [ ] Manual: Add IAP review notes to App Store Connect
- [ ] Manual: Record account deletion screen recording for Apple
- [ ] Manual: Resubmit to App Review

## Update Template Ages to 18-25
- [x] Update all 12 realistic template ages (18-25, skewing toward 18)
- [x] Update all 6 anime template ages (18-22, skewing toward 18)
- [x] Add v45 migration to update ages in prod DB
- [x] Update AI prompt age references from "20+" to "18+"
- [x] Update age-guard regeneration prompt from "22" to "18"
- [x] Update default age from 22 to 18 (schema, companion-api, frontend)
- [x] Fix test assertion for new age rule text
- [x] All 97 AI tests pass

## Ad Banner Editor
- [x] Create `scripts/ads_editor.html` — canvas-based ad banner editor
- [x] 5 standard IAB sizes: 300×250, 336×280, 728×90, 160×600, 320×50
- [x] Girl card images cropped from App Store gallery screenshot
- [x] Image modes: single / 2 girls / 3 girls (fan) / 4 girls (grid)
- [x] Girl selection dropdowns (Lily, Zara, Emma, Rei)
- [x] Adaptive layout per aspect ratio (square, wide, tall, ultrawide)
- [x] Headline text with glow/shadow effects
- [x] CTA button with customizable text/color/radius
- [x] Logo overlay with position control
- [x] 5 presets (dark_brand, gradient_pink, minimal, neon, elegant)
- [x] PNG export per size or all at once (2x retina)

## All Payments Table in Economics Tab
- [x] Add `GET /api/admin/payments` paginated endpoint (tips + subscriptions union, period filter)
- [x] Add "All Payments" HTML section in Economics tab
- [x] Add `loadPayments()` JS with table rendering + pagination
- [x] Wire into `loadEconomics()` — auto-loads when Economics tab opens

## Image Dedup + Tip Reward Images
- [x] Fix `findReusableMedia` in media-chat.js — exclude images user already has in chat (per-user dedup)
- [x] Add reward image constants: 20 scene prompts, 8 flirty captions, image count mapping ($10→1, $20→2, $50→3, $100→4)
- [x] Implement `generateTipRewardImages` in billing.js — reuses unseen catalog images, generates new for rest
- [x] Extend `insertTipThankYou` to accept amountCents and trigger reward images
- [x] Update Stripe + RevenueCat webhook call sites to pass tip amount
- [x] Run `npm run test:e2e:api` — 28/28 passed
- [x] Run `npm run test:e2e:ai` — 97/97 passed

## Memory System Improvements
- [x] Add v42 migration: `last_extracted_message_id` column on conversations
- [x] Track last extracted message — no user message ever skipped between extractions
- [x] Filter to `role='user'` only in extraction input — skip assistant fluff
- [x] Chunk-based extraction: process messages in batches of 10 (3 chunks max)
- [x] Hybrid extraction: regex patterns (deterministic) + AI chunks (contextual)
- [x] Regex catches: name, age, birthday, location, job, pets, family, food, music, hobbies, allergies, coffee, learning, friends, night owl, cooking, dog breeds
- [x] Pass companion name to AI to prevent user/companion confusion
- [x] Fallback JSON parser for malformed model output
- [x] Replace per-category cap (5) with global cap (30 total facts)
- [x] Increase MAX_MEMORY_CHARS from 2000 to 3000 (~750 tokens)
- [x] Lower extraction threshold: 5 → 3 messages
- [x] Summary: skip template first message, focus on user details
- [x] Run tests: 97/97 AI, 28/28 API passed
- [x] Production test: 30 facts / 94% coverage (was 4 facts / 27%), all recall tests pass
- [x] Add configurable memory_extraction_model setting (default: gemini-2.0-flash-001)
- [x] Memory Model badge in admin Settings tab (editable like Primary/Fallback models)
- [x] Fix fact dedup: use subject+topic key instead of generic "user" key
- [x] Regex runs AFTER AI so deterministic facts override AI hallucinations
- [x] Add zodiac, book, coffee regex patterns
- [x] Benchmark 8 models: all scored 8/8 on 5-message test. Qwen3-235b cheapest at $0.00002/call
- [x] Switch to qwen/qwen3-235b-a22b-2507 — 3x cheaper than Gemini Flash, same quality
- [x] Final production test: 30 facts / 88% coverage at lowest cost

## Admin Chart: 1-Minute Bars (GA Realtime Style)
- [x] Backend: snapshot interval from 5 min to 1 min (scheduler.js)
- [x] Frontend: GA-style bars (full-width, no gaps, 100px height)
- [x] Frontend: 30 bars at 1-min intervals, "now" on right axis
- [x] Run `npm run test:e2e:ui` — 48/48 passed

## Fix iOS users not showing in admin stats chart
- [x] Update `updateActivity()` in auth-middleware.js to also update `user_agent` on each API call
- [x] Run `npm run test:e2e:api` — 28/28 passed
- [x] Fix online chart: show only last 30 min (not 24h), use users_online instead of visitors_online
- [x] Add web/ios breakdown and visitors count to summary cards
- [x] Run `npm run test:e2e:ui` — 48/48 passed
- [x] Add VisitorTracker component in App.jsx — tracks anonymous users in React app (pre-signup)
- [x] Run `npm run test:e2e:ui` — 48/48 passed (1 flaky retry)

## Show Actions Toggle in Profile Settings
- [x] Add `v39_show_actions_pref` migration — `show_actions BOOLEAN DEFAULT true` on `user_preferences`
- [x] Add `show_actions` to GET/PUT `/api/user/preferences` in `user-api.js`
- [x] Add `actionsEnabled` option to `buildCompanionSystemPrompt()` — prompt instructs AI to skip actions when disabled
- [x] Add server-side strip in all 3 chat routes — remove `*actions*`, `contextText`, `sceneText` after AI generation
- [x] Add `actionsEnabled` to `buildProactivePrompt()` + server-side strip in proactive.js
- [x] Add "Actions in messages" toggle in Profile.jsx Content Preferences section
- [ ] Run `npm run test:e2e:api`
- [ ] Run `npm run test:e2e:ui`

## RevenueCat Offerings Refactor
- [x] Add `getSubscriptionOfferings()` and `getTipOfferings()` to `revenuecat.js` with module-level caching
- [x] Add `FALLBACK_SUBSCRIPTION_PRICES` and `FALLBACK_TIP_AMOUNTS` constants for offline fallback
- [x] Refactor `PlanModal.jsx` — dynamic prices from offerings, `purchasePackage` instead of `purchaseStoreProduct`
- [x] Refactor `tipCheckout.js` — offerings-based purchase with `getProducts` fallback
- [x] Add `getTipAmountsWithPrices()` helper for localized tip price display
- [x] Update `TipPromoMessage.jsx` — localized `priceString` from offerings
- [x] Update `CompanionSheet.jsx` — localized `priceString` from offerings
- [x] Configure default offering in RevenueCat dashboard (subs only — tips use getProducts fallback)
- [x] Test on iOS device with StoreKit sandbox — both subs and tips use offerings path
- [ ] Verify experiments work end-to-end

## Admin Page Improvements
- [x] Breakdown tables in 4 columns layout
- [x] Tab badges smaller + compact tab padding
- [x] Online Now card — API: visitors + users (web/ios) with 5min window
- [x] Online Now card — frontend rendering with platform sub-text
- [x] Online chart — v40 migration: `online_snapshots` table
- [x] Online chart — scheduler: snapshot every 5 min, purge after 48h
- [x] Online chart — API: `GET /api/admin/online-history?hours=24`
- [x] Online chart — visual bar chart (visitors + web/ios stacked) with tooltips

## Admin: Delete User Button
- [x] v41 migration: `deleted_at` column on users table
- [x] DELETE `/api/admin/users/:id` — soft delete (null unique fields + set deleted_at)
- [x] Filter soft-deleted users from admin users listing
- [x] Delete button in Users tab with confirmation dialog
- [x] Auth guard: block deleted users from `/me` and token refresh

---

## Open Items (from older work)

### iOS App Store — Manual TODOs
- [ ] TODO (manual): Create RevenueCat project + App Store Connect products
- [ ] TODO (manual): Add Apple Developer credentials (APPLE_CLIENT_ID, APPLE_TEAM_ID, etc.) to .env and Heroku
- [ ] TODO (manual): Add APNs credentials (APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY) to .env and Heroku
- [ ] TODO (manual): Add RevenueCat API key + webhook secret to .env and Heroku
- [ ] TODO (manual): Enable Sign in with Apple + Push Notifications capabilities in Xcode
- [ ] TODO (manual): Configure provisioning profiles and signing
- [ ] TODO (manual): Generate App Store screenshots and metadata
- [ ] TODO (manual): Replace REVENUECAT_API_KEY placeholder in web/src/lib/revenuecat.js

### iOS Keyboard — Top Shift Fix
- **CURRENT STATE (input WORKS, top BROKEN):** `KeyboardResize.None` + `baseHeight - keyboardHeight` — input fully visible above keyboard, but top header shifts down because keyboardHeight includes safe area bottom (~34px) that innerHeight doesn't
- [ ] Fix top shift (separate task — needs to account for safe area bottom difference between keyboardHeight and innerHeight)
- [ ] Run `npm run test:e2e:ui`
- [ ] Run `npm run build:ios` + manual device test

---

## Archive

## Phase 1: Landing + Admin + Lead Capture

### Project Scaffolding
- [x] Create directory structure
- [x] package.json
- [x] Procfile, .gitignore, .env
- [x] CLAUDE.md
- [x] plan.md + PROGRESS.md

### Server Foundation
- [x] db.js — PostgreSQL pool
- [x] geo.js — IP geolocation
- [x] migrate.js — migration runner + tables (visitors, leads, app_settings)
- [x] index.js — Express entry point

### Assets
- [x] Move logos to public/assets/brand/
- [x] Generate favicons (16, 32, 180, ico)
- [x] Generate OG image (1200x630)

### Tracking
- [x] tracking-api.js — server-side visitor tracking
- [x] tracking.js — client-side tracking IIFE

### Lead Capture
- [x] leads-api.js — POST /api/leads with 18+ age gate

### Landing Page
- [x] index.html — landing with signup form, OG tags, feature cards
- [x] style.css — dark/warm aesthetic, mobile-first

### Legal Pages
- [x] privacy.html
- [x] terms.html

### Admin Dashboard
- [x] admin-api.js — stats CTE query + paginated leads + settings CRUD
- [x] admin.html — auth gate, 3 tabs (Visitors, Leads, Settings)

### Dev Scripts
- [x] run-dev.js
- [x] kill-ports.js
- [x] kill-lovetta-runtime.js
- [x] generate-assets.js — favicon/OG image generation

### E2E Tests
- [x] Playwright config + global setup/teardown with random port isolation
- [x] Landing tests (5 tests)
- [x] Tracking tests (3 tests)
- [x] Lead capture tests (5 tests)
- [x] Admin tests (7 tests)
- [x] All 20 tests passing

## Phase 2a: React App Scaffold with Auth System

- [x] React SPA at /my/ with Vite build, Tailwind CSS, React Router
- [x] Auth system (signup, login, logout, JWT refresh tokens)
- [x] Email verification + password reset flows
- [x] Google Sign-In integration
- [x] Auth E2E tests (13 tests)
- [x] All 33 tests passing

## Brand & UI Polish

- [x] Crop logo.png and logo_text.png — remove whitespace padding
- [x] Crop favicon icons (icon-16, icon-32, icon-180) — remove whitespace
- [x] Update favicons to "L" icon on dark background (logo_l.png)
- [x] Fix header layout — icon + text logo inline (flexbox)
- [x] Make text logo bigger (160px → 200px)
- [x] Fix CSS specificity bug — success/error messages showing before form submit
- [x] Use text logo (logo_text.png) in React app pages (Login, Signup, Home)

## Google Analytics

- [x] Add gtag.js (G-K97R3YJFGW) to all 5 HTML pages (index, privacy, terms, admin, my/index)

## Demo Tests (Video Recording)

- [x] Add `demo` Playwright project with video: 'on' in playwright.config.js
- [x] Add `saveNamedDemoVideo()` helper in e2e/helpers.js
- [x] Create e2e/demo-landing.test.js (landing page + login page demos)
- [x] Add `test:e2e:demo` script to package.json
- [x] Update CLAUDE.md with demo test instructions

## Billing & Stripe Integration

- [x] Add stripe dependency
- [x] Pricing page component
- [x] Billing status API
- [x] Home page subscription management UI

## Deployment

- [x] Heroku auto-deploy from GitHub enabled

## Admin Dashboard Restructure (KeyID Pattern)

- [x] Backend: Add `GET /api/admin/visitors` — paginated individual visitor rows
- [x] Backend: Add `GET /api/admin/users` — paginated user list with subscription join
- [x] Backend: Add user_stats CTE to `GET /api/admin/stats`
- [x] Frontend: New Overview tab (default) — visitor/lead/user/economics stat cards + breakdowns
- [x] Frontend: Visitors tab — full paginated table with device emoji, OS icons, country codes
- [x] Frontend: Users tab — search + paginated table with subscription status
- [x] Frontend: Helper functions (deviceEmoji, osIcon, parseOS, shortCountry, timeAgo, fmtDate)
- [x] Frontend: Generic renderPagination() for all paginated tabs
- [x] Frontend: Tabs flex-wrap for responsive layout
- [x] Docs: CLAUDE.md — admin dashboard section with tab pattern docs

## App Store Compliance: Privacy, Terms & Report Feature

- [x] Privacy policy: third-party AI processing disclosure, image generation, consent language, content safety
- [x] Terms of service: AI consent, content moderation, reporting sections
- [x] DB migration: `ai_consent_at` column on users, `content_reports` table
- [x] AI consent checkbox in signup LegalPopup (required for all new users)
- [x] `ai_consent_at` stored for email, Google, and Telegram signups
- [x] Companion bottom sheet: tap avatar/name in ChatHeader → profile + actions
- [x] Report modal: reason selector + details → `POST /api/chat/:companionId/report`
- [x] Admin Reports tab: paginated table, status badges, Review/Resolve/Dismiss actions
- [x] Admin API: `GET /api/admin/reports`, `PATCH /api/admin/reports/:id`
- [x] Reports badge on admin dashboard tab

## Template Video Previews

- [x] DB migration: add `video_url` column to `companion_templates`
- [x] Video generation script (`scripts/generate-template-videos.js`) — fal.ai wan-2.6
- [x] Frontend: template grid shows `<video>` with autoplay/muted/loop/playsInline
- [x] Frontend: confirm screen shows video if available
- [x] Generate videos for all 12 templates via script ($3.00 total)
- [x] Update seed migration with generated video URLs
- [x] Fix fal.ai video model ID: `wan/v2.6/image-to-video` (was `fal-ai/wan-2.6`)
- [x] Add duration/resolution params to generateVideo()

## Chat UI Fixes

- [x] Add max-w-lg centered constraint to ChatPage for desktop
- [x] Auto-scroll to bottom on user send, AI response, and triggerNext
- [x] Move lightning bolt "let her message" button to floating FAB in message list area
- [x] Remove lightning button from ChatInput (cleaner input bar)
- [x] Admin Settings tab: model badges showing current openrouter_model and fallback with inline edit

## UI Redesign: Header, Profile, Tips, Notifications, Bigger Cards

- [x] DB migration: user_preferences table (notify_new_messages, last_notification_at)
- [x] DB migration: tips.companion_id column
- [x] User preferences API: GET/PUT /api/user/preferences (server/src/user-api.js)
- [x] Header redesign: replace gear+signout with "+" and profile icon buttons
- [x] Remove "Awaken a new girlfriend" bottom button and floating FAB
- [x] New Profile page (/profile): user info, subscription, notification toggle, sign out
- [x] Notification system: email notification when girl sends message and user is away (5min inactive, 30min rate limit)
- [x] Move tips from Pricing page to CompanionSheet (girl's profile) with companionId
- [x] Tip banner in chat opens CompanionSheet instead of /pricing
- [x] Tip thank-you: girl responds with varied grateful messages after tip payment
- [x] Bigger companion cards: larger avatar (w-16 h-16), bigger padding, text-lg name, 2-line message preview
- [x] Remove tip section from Pricing.jsx
- [x] Companion email addresses: {name}.{shortid}@lovetta.email (deterministic from companion UUID)
- [x] Notification emails sent FROM companion email (plain text, just the message)
- [x] Email reply handling: inbound webhook routes @lovetta.email replies to companion chat
- [x] Reply flow: parse reply text → insert as user message → AI response → send back as companion email
- [x] Email threading via Message-ID / In-Reply-To headers (conversations.last_email_message_id)
- [x] Profile page: full subscription details (status, plan, trial end, renewal date)

## Audio Messages: TTS Playback + Voice Input

- [x] DB migration v7: voice_id column on companion_templates and user_companions (default 'nova')
- [x] Server: generateSpeech() in ai.js — OpenAI TTS API (tts-1 model, raw HTTPS)
- [x] Server: tts-api.js — POST /api/chat/tts endpoint (auth, R2 cache, consumption tracking)
- [x] Server: mount tts-api in index.js
- [x] Server: mp3 MIME type in r2.js
- [x] Frontend: useTTS hook — Audio playback with idle/loading/playing/paused states
- [x] Frontend: MessageBubble play button — speaker icon on assistant messages
- [x] Frontend: ChatInput mic button — Web Speech API voice-to-text (Chrome/Edge/Safari)
- [x] OPENAI_API_KEY added to .env

## Anime Companion Templates
- [x] Migration v9: Add `style` column to companion_templates and user_companions
- [x] Migration v10: Seed 6 anime templates (Sakura, Yuki, Hana, Rei, Aiko, Mei)
- [x] companion-api.js: Propagate `style` field when creating from template
- [x] CompanionCreate.jsx: Section template grid into "Realistic" and "Anime" groups
- [x] CompanionCreate.jsx: Remove 6 anime avatar URLs used for templates from CUSTOM_AVATARS

## Tip Promotion: In-Chat Message with Buttons
- [x] Create shared tipCheckout.js helper (TIP_AMOUNTS + startTipCheckout)
- [x] Export formatActions from MessageBubble for reuse
- [x] Add romantic TIP_PROMO_MESSAGES templates in useChat.js
- [x] Add tipPromoMessage state and generation on threshold hit
- [x] Create TipPromoMessage component with inline tip buttons
- [x] Integrate TipPromoMessage into MessageList
- [x] Remove old tip banner from ChatPage, pass new props
- [x] Refactor CompanionSheet to use shared tipCheckout helper
- [x] Migration v13: Change tip threshold default from $2 to $10
- [x] Move AI settings from Economics tab to Settings tab in admin
- [x] Change threshold to $10/month across ALL companions (not per-companion)
- [x] Check monthly cost from api_consumption + tips table (no more user_companion_cost_balance for threshold)

## Multi-Level Companion Memory System
- [x] Migration v16: conversation_summaries + companion_memories tables + conversation counters
- [x] New server/src/memory.js: buildMemoryContext(), processMemory(), extractFacts(), generateSummary()
- [x] ai.js: plainChatCompletion() — lightweight AI call without age guard/content rules for memory tasks
- [x] chat-api.js: inject memory context into system prompt (both /message and /next)
- [x] chat-api.js: fire-and-forget processMemory() after each assistant message
- [x] chat-api.js: reduce recent message window from 20 to 10 (room for memory context)
- [x] Fix: missing WHERE clause in processMemory counter UPDATE
- [x] Fix: use 70B fallback model for memory tasks (12B roleplay model can't do structured extraction)
- [x] Fix: strip roleplay formatting (*actions*) from messages before sending to memory AI
- [x] Fix: better JSON parsing with regex fallback for prose-wrapped JSON
- [x] Fix: validate fact categories against whitelist (identity/preferences/life/relationship/emotional)
- [x] Fix: summary sentence truncation (take first 3 sentences, ignore roleplay leakage)
- [x] Verified: 11 facts extracted correctly (name, birthday, job, dog, hobbies, food, pet name)
- [x] Verified: summary generated — clean 3-sentence recap of 30 messages
- [x] Verified: full memory context ~227 tokens, well within 500-token budget

## Media Messages in Chat (Images & Videos)
- [x] Migration v18: companion_media table for reuse catalog
- [x] ai.js: generateCharacterImage() using fal.ai Instant Character (full body reference)
- [x] New server/src/media-chat.js: parseMediaTags(), extractTags(), findReusableMedia(), generateOrReuseMedia()
- [x] chat-api.js: system prompt with MEDIA MESSAGES instructions
- [x] chat-api.js: media detection + generation in /message and /next handlers
- [x] chat-api.js: new /request-media endpoint for camera button
- [x] useChat.js: media_loading SSE event, mediaLoading state, messagesSinceLastMedia counter, showMediaButton, requestMedia()
- [x] MessageBubble.jsx: render images and videos above text in chat bubbles
- [x] StreamingMessage.jsx: media loading indicator with spinner
- [x] MessageList.jsx: camera button (image icon) above bolt button, hidden after media for 5-15 messages
- [x] ChatPage.jsx: wire up media props from useChat to MessageList
- [x] Verify media generation + reuse in dev (code complete: PuLID + Kontext fallback, async generation, R2 storage, reuse catalog)
- [x] Verify video generation flow (code complete: wan/v2.6, async queue polling, 5min timeout)
- [x] Fix cross-companion media reuse: companions sharing the same avatar_url now share media catalog
- [x] media-chat.js: findReusableMedia() joins through user_companions.avatar_url (same girl = reuse)
- [x] media-chat.js: import ai module as object (not destructured) for testability
- [x] E2E tests: extractTags (6), parseMediaTags (4), findReusableMedia (9), generateOrReuseMedia (5), cross-companion reuse stats (1) — 25 new tests
- [x] Cross-companion reuse test: 5 companions, 10 scenes, 30% reuse rate (3/10 reused across companions)

## Landing Page Overhaul + Structured Signup

### Remove Waitlist/Leads Infrastructure
- [x] Delete server/src/leads-api.js
- [x] Remove leads route from server/index.js
- [x] Remove leads endpoint and stats from admin-api.js
- [x] Remove Leads tab/section/functions from admin.html
- [x] Delete e2e/leads.test.js, remove from playwright.config.js
- [x] Remove leads from e2e/global-teardown.js
- [x] Remove leads-related admin test cases
- [x] Add migration v18_drop_leads to drop table

### Landing Page Updates
- [x] Replace "Join Waitlist" with "Start Free Trial"
- [x] Update hero text (remove "3 girlfriends" limit)
- [x] Add template carousel with auto-scroll animation
- [x] Update "Generated Images" feature to "Photos & Videos"
- [x] Add 3 checkboxes (Terms, Privacy, AI consent) instead of 1
- [x] Save form data to localStorage, redirect to /my/signup
- [x] Add carousel CSS styles

### Public Template Preview API
- [x] Add GET /api/companions/templates/preview (no auth required)

### Structured Signup Flow
- [x] Signup.jsx reads pre-filled data from localStorage (from=landing)
- [x] Skip LegalPopup when consents already given on landing
- [x] GoogleSignIn passes age/consent via base64 state param
- [x] Signup.jsx passes birthData to GoogleSignIn

### Fix OAuth Age/Consent Bypass
- [x] Google OAuth: forward state param, decode in callback, use real birth date

## Responsive Two-Size Layout

- [x] Update `plan.md` and `PROGRESS.md` for the responsive layout task
- [x] Update shared app shell and responsive width rules for tablet and desktop
- [x] Remove phone-only width caps from main app pages and chat surfaces while keeping auth forms narrow
- [x] Update landing page container, carousel, signup card, and feature grid for tablet and desktop widths
- [x] Add tablet and desktop responsive assertions to UI E2E tests
- [x] Run `npm run test:e2e:ui`
- [x] Google OAuth: redirect new users without age data to /my/signup
- [x] Telegram auth: accept birthMonth/birthYear/consents in POST body
- [x] Telegram auth: require age/consent for new users (return age_consent_required)
- [x] AuthContext: pass landing data with Telegram initData
- [x] AuthContext: handle age_consent_required error → redirect to signup

### Demo Test Update
- [x] Update demo-landing.test.js for 3 checkboxes

### Trial Tip Threshold + Media Blocking
- [x] Migration v20: seed `tip_request_threshold_trial_usd` setting (default $0.30)
- [x] consumption.js: cumulative tips formula `netCost = monthlyCost - monthlyTips`, trial vs paid threshold
- [x] consumption.js: `checkMediaBlocked()` helper for early request-media blocking
- [x] ai.js: thread `subscription` object through all 7 trackConsumption calls
- [x] chat-api.js `/message`: block media generation when threshold exceeded, send `mediaBlocked` in done event
- [x] chat-api.js `/next`: same media blocking logic
- [x] chat-api.js `/request-media`: early exit with `media_blocked` SSE event before LLM call
- [x] useChat.js: handle `media_blocked` SSE event type → show tip promo
- [x] admin.html: add Trial Tip Threshold setting in AI Settings section

### User Explicit Content Toggle
- [x] Migration v21: add `explicit_content` BOOLEAN column to `user_preferences` (default true)
- [x] user-api.js: extend GET/PUT `/api/user/preferences` with `explicit_content` field + platform-aware defaults (web=ON, appstore/telegram=OFF)
- [x] content-levels.js: add `getUserExplicitPref()`, `getEffectiveTextLevel()`, `getEffectiveImageLevel()` — user toggle overrides admin level to 0 when disabled
- [x] ai.js: pass `userId` through `buildSystemPrompt()`, `chatCompletion()`, `streamChat()`, `generateImage()` to content level functions
- [x] Profile.jsx: add "Content Preferences" card with "Explicit content" toggle

### Landing Page: Remove Email from Trial Form
- [x] Remove email field from landing page signup form (users pick auth method on signup page)
- [x] Update form JS validation to not require email
- [x] Remove email from localStorage landing data
- [x] Clean up Signup.jsx pre-fill (no more email from landing data)

### Scalability: Async Generation for Concurrent Users
- [x] Install ioredis + create Redis client singleton (server/src/redis.js)
- [x] Increase DB pool size 5 → 20 with connectionTimeoutMillis
- [x] Add v24_media_pending migration (media_pending column on messages)
- [x] Decouple media generation from chat response (background generation in /message, /next, /request-media)
- [x] Add media polling endpoint GET /api/chat/message/:messageId/media
- [x] Frontend: poll for pending media in useChat + shimmer placeholder in MessageBubble
- [x] Cache consumption threshold in Redis (60s TTL) with invalidation on tip payment
- [x] TTS request deduplication via in-flight Map (prevents duplicate ElevenLabs calls)
- [x] Redis-based per-user chat rate limiting (20 msg/min)

### Landing Page: Apple-compliant Trial Section
- [x] Prominent pricing: $19.99/mo and $99.99/yr displayed large with "save 58%" badge
- [x] Trial timeline: Today → Day 3 (trial ends) → Day 4 (first charge) visual
- [x] Subscription features list: unlimited messages, personality & memory, voice & photos
- [x] Auto-renewal disclosure: "3-day free trial, then auto-renews. Cancel anytime"
- [x] Terms & Privacy links already present in form checkboxes

### Referral Program
- [x] Database migration v25: referral_code + referred_by columns on users, referral_commissions table, referral_payouts table, payout_method/payout_detail on user_preferences, referral_commission_pct app setting, backfill existing users with codes
- [x] Auth: generate referral_code on signup (email, Google OAuth, Telegram), resolve referred_by from referral code
- [x] Landing page: capture ?ref= param to localStorage
- [x] Signup flow: pass referralCode from localStorage through all signup paths
- [x] Billing: credit referral commission (configurable %) on subscription, tip, and renewal payments
- [x] Referral API: GET /api/referral/stats, PUT /api/referral/payout-method, POST /api/referral/cashout
- [x] Profile page: referral link + copy, invited count, earned balance, payout method selector, cash out button ($100 min)
- [x] Admin Users tab: added Refs and Ref $ columns
- [x] Admin Settings: added referral_commission_pct to AI Settings section
- [x] Admin Cashouts tab: paginated cashout requests with status filter, approve/mark paid/reject actions, pending count badge

### PWA (Mobile, Non-Telegram)
- [x] public/manifest.json: app name, icons (128/180/512), standalone display, theme #d6336c, scope /my/
- [x] public/sw.js: minimal no-op service worker (network-only, zero caching)
- [x] web/index.html: manifest link, theme-color meta, apple-mobile-web-app-capable/status-bar-style
- [x] web/src/main.jsx: SW registration (skipped for Telegram WebApp)
- [x] web/src/hooks/usePwaInstall.js: beforeinstallprompt capture, localStorage dismiss, standalone detection
- [x] web/src/App.jsx: PwaInstallBanner — fixed bottom banner for logged-in non-Telegram users, Install + dismiss buttons

## Automated Emails
- [x] `sendNewRegistrationNotification()` in email.js — admin email on new signup
- [x] Added to all 3 signup paths in auth-api.js (email, Google, Telegram)
- [x] `sendAbandonedPaymentReminder()` in email.js — next-day reminder for unpaid users
- [x] v27_email_reminders migration — `email_reminders` table with UNIQUE(user_id, reminder_type)
- [x] scheduler.js — hourly setInterval, queries users 24-48h old with no subscription
- [x] Wired startScheduler() in server/index.js app.listen callback
- [x] Fixed brand color #ec4899 → #d6336c in verification and reset email templates

## Web Push Notifications
- [x] Migration v28: push_subscriptions table, proactive_messages pref, last_proactive_at, is_proactive flag
- [x] Install web-push npm package
- [x] New server/src/push.js: sendPushNotification() with VAPID, auto-cleanup of expired subscriptions
- [x] Updated public/sw.js: push event handler (showNotification) + notificationclick (focus/open window)
- [x] New endpoints: GET /api/user/vapid-key, POST /api/user/push/subscribe, DELETE /api/user/push/unsubscribe
- [x] Updated chat-api.js maybeNotifyUser(): sends web push alongside email (fire-and-forget)
- [x] Profile.jsx: push notification toggle (requests browser permission, subscribes to push manager)
- [x] VAPID keys generated and added to .env

## Proactive Companion Messaging
- [x] New server/src/proactive.js: runProactiveMessages() scheduled every 30 min
- [x] Finds inactive users (4+ hours) with active subscription and proactive_messages=true
- [x] Generates natural messages via plainChatCompletion() with companion personality + memory context
- [x] Rate limits: max 1/companion/day, max 3/user/day
- [x] Skips users with exceeded tip threshold (checkMediaBlocked)
- [x] Multi-channel delivery: web push + companion email + Telegram bot message
- [x] Messages flagged as is_proactive=true in messages table
- [x] Updated scheduler.js with 30-min interval
- [x] Profile.jsx: proactive messages toggle ("Let her reach out when she's thinking of you")

## Email Notification Enhancements
- [x] Welcome series: sendWelcomeDay0 (intro), sendWelcomeDay1 (prompt to chat), sendWelcomeDay3 (trial ending)
- [x] Subscription renewal reminder: sendRenewalReminder (3 days before renewal date)
- [x] All 4 templates in email.js with brand #d6336c and unsubscribe text
- [x] scheduler.js: runWelcomeEmailSeries() hourly — day 0/1/3 with dedup via email_reminders
- [x] scheduler.js: runRenewalReminders() hourly — 71-73h window before renewal
- [x] Email frequency cap: checkEmailFrequencyCap() — max 2/user/day via Redis (DB fallback)
- [x] All jobs skip Telegram-only users (no real email)
- [x] proactive_messages added to user-api.js GET/PUT preferences

## Load Testing
- [x] Created e2e/load-test.js — standalone Node.js load test script
- [x] Phase 1: 30 concurrent chat messages via SSE streaming (OpenRouter)
- [x] Phase 2: 30 concurrent media requests (fal.ai async generation)
- [x] Phase 3: Media polling until generation completes
- [x] Metrics: TTFB, total response time, p50/p95/max, error breakdown
- [x] CLI flags: --url, --users, --skip-media, --rounds
- [x] Added npm run test:load script

## iOS App Store App (Capacitor)

### Phase 1: Capacitor Setup + Platform Detection
- [x] Created `web/src/lib/platform.js` — isCapacitor(), isIOS(), isAppStore() utilities
- [x] Created `web/capacitor.config.json` — appId ai.lovetta.app, remote server URL, Capacitor lovetta-ios user-agent
- [x] Installed @capacitor/core, @capacitor/ios, @capacitor/cli in web workspace
- [x] Installed @capacitor/push-notifications, @revenuecat/purchases-capacitor, @capacitor-community/apple-sign-in
- [x] Installed @parse/node-apn for server-side APNs push
- [x] Added build:ios and open:ios npm scripts to root package.json
- [x] Updated main.jsx — skip service worker registration in Capacitor
- [x] Scaffolded ios/ Xcode project via `npx cap add ios`, synced with `npx cap sync ios`
- [x] Updated Podfile deployment target to iOS 16.0

### Phase 2: Sign in with Apple
- [x] Server: POST /api/auth/apple in auth-api.js — verifies Apple identity token JWT against Apple public keys, find/create user by apple_id or email, supports age/consent flow
- [x] Migration v29: apple_id index, RevenueCat columns on subscriptions, apns_subscriptions table
- [x] Client: web/src/components/AppleSignIn.jsx — native Sign in with Apple via @capacitor-community/apple-sign-in, only renders in Capacitor
- [x] Wired AppleSignIn into Login.jsx and Signup.jsx (shown in Capacitor, Telegram login hidden)

### Phase 3: RevenueCat In-App Purchases
- [x] Created web/src/lib/revenuecat.js — initRevenueCat, getOfferings, purchasePackage, purchaseProduct, restorePurchases, getCustomerInfo
- [x] Server: handleRevenueCatWebhook() in billing.js — handles INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, NON_RENEWING_PURCHASE events
- [x] Added POST /api/webhooks/revenuecat endpoint in server/index.js
- [x] Updated Pricing.jsx — uses RevenueCat native purchase in Capacitor, Stripe checkout on web, Restore Purchases button
- [x] Updated tipCheckout.js — uses RevenueCat purchaseProduct for tips in Capacitor
- [x] AuthContext.jsx — initializes RevenueCat after user auth when in Capacitor

### Phase 4: Native Push Notifications (APNs)
- [x] Created web/src/lib/push-native.js — registerNativePush, unregisterNativePush, setupPushListeners
- [x] Created server/src/push-apns.js — APNs HTTP/2 via @parse/node-apn, sendApnsPush, sendApnsPushToUser
- [x] Added POST /api/user/push/subscribe-apns and DELETE /api/user/push/unsubscribe-apns endpoints in user-api.js
- [x] Extended push.js sendPushNotification() — sends both web push and APNs to all user devices

### Phase 5: UI Adjustments for App Store
- [x] Profile.jsx: hide referral section when isAppStore()
- [x] Profile.jsx: hide explicit content toggle when isAppStore() (server enforces level 0)
- [x] Profile.jsx: push notification toggle uses native Capacitor flow when isCapacitor()
- [x] Profile.jsx: Manage Subscription links to iOS Settings in Capacitor
- [x] App.jsx: PWA install banner hidden when isCapacitor()
- [x] Login.jsx / Signup.jsx: Telegram login hidden, Apple Sign In shown when isCapacitor()

### Phase 6: Build Pipeline
- [x] Verified web build succeeds with all new imports
- [x] iOS project synced with all 3 Capacitor plugins (apple-sign-in, push-notifications, purchases-capacitor)
- [x] Added ios build artifacts to .gitignore (Pods/, public/, DerivedData/)

## Google Ads Compliance — Safe-by-Default
- [x] Migration v30: force all content levels to 0 (strict), new toggle settings, template cleanup, explicit_content default false
- [x] content-levels.js: change hardcoded fallbacks from 2 to 0, add getMediaEnabled() and getAvatarFilterSettings()
- [x] New GET /api/app-config public endpoint for frontend feature flags
- [x] chat-api.js: conditional MEDIA MESSAGES in system prompt, guard media detection regex, guard request-media endpoint
- [x] user-api.js: explicit_content default changed to false for all platforms
- [x] admin.html: add Feature Toggles section with 3 toggle switches (media generation, avatar age filter, avatar skin filter)
- [x] CompanionCreate.jsx: conditionally show age/skin filters based on admin settings
- [x] useChat.js: check mediaEnabled from app-config, hide photo button when disabled
- [x] Clean up tip promo messages — remove references to photos/videos/pics
- [x] Simplify tip cards — remove labels, remove "Tips unlock images & videos" footer
- [x] email.js: neutralize "photos and videos" in welcome email
- [x] Profile.jsx: change toggle description to "Allow mature content"
- [x] Template descriptions cleaned: Aria, Sophia, Isabella, Zara, Ruby, Violet, Mei — removed suggestive language and traits

## iOS Auth Fixes (Session 3)
- [x] GoogleSignIn.jsx: add GoogleAuth.initialize() call before signIn() — fixes crash (matching auto repo pattern)
- [x] AppleSignIn.jsx: add clientId ('ai.lovetta.app') and redirectURI ('https://lovetta.ai') to authorize() call
- [x] Info.plist: fix CFBundleURLName to use full reversed client ID (matching auto repo)
- [x] capacitor.config.json: add packageClassList for explicit native plugin registration
- [x] Signup.jsx: add Step 2 plan selection screen in native flow (consent → plan → account creation)
- [x] Rebuilt ios-dist bundle and synced Xcode project

## Support Chat System
- [x] server/src/migrate.js: v31_support_chat migration — support_chats + support_messages tables
- [x] server/src/support-api.js: user API (GET /chat auto-create, POST messages, GET messages?after= poll)
- [x] server/index.js: mount supportApi at /api/support
- [x] server/src/admin-api.js: admin routes — GET /support/stats, GET /support/chats, GET /support/chats/:id, POST /support/chats/:id/reply, PATCH /support/chats/:id
- [x] web/src/components/SupportChat.jsx: in-app modal panel, brand-themed, 10s poll, auto-scroll
- [x] web/src/pages/Profile.jsx: Contact Support button + SupportChat modal
- [x] public/admin.html: Support tab — filter buttons, chat list, detail with reply + resolve, 30s auto-refresh, badge with unread count

## Universal Subscription UX + Free Message Tier + iOS Onboarding
- [x] server/src/consumption.js: add checkFreeLimit(userId) — checks monthly cost vs tip_request_threshold_free_usd
- [x] server/src/chat-api.js: pre-subscription check at 2 spots (chat + proactive) — free_limit_reached error code; media always requires subscription
- [x] server/src/migrate.js: v34_free_user_threshold migration — seeds tip_request_threshold_free_usd = "0.10"
- [x] public/admin.html: add Free User Threshold (USD) input to AI Settings
- [x] web/src/components/PlanModal.jsx: NEW — universal plan selection modal (exact iOS UI, fullScreen prop for page use)
- [x] web/src/pages/WelcomeScreen.jsx: NEW — iOS pre-signup rotator (fetches /api/companions/templates/preview, features list, Continue button)
- [x] web/src/App.jsx: add /welcome route (PublicRoute); ProtectedRoute iOS redirect → /welcome
- [x] web/src/pages/Signup.jsx: after web signup success, navigate('/?newUser=true')
- [x] web/src/pages/CompanionList.jsx: auto-show PlanModal on ?newUser=true or first visit; smarter subscription banner with View Plans button
- [x] web/src/pages/Pricing.jsx: iOS branch replaced with <PlanModal fullScreen />; web branch unchanged
- [x] web/src/hooks/useChat.js: handle free_limit_reached error; add clearError()
- [x] web/src/components/chat/ChatPage.jsx: remove full-page subscription_required screen; add PlanModal overlay for subscription_required + free_limit_reached
- [x] e2e/companion-chat.test.js + wizard-nav.test.js: fix signupViaUI() to use custom dropdown buttons instead of native <select> (AgeGate uses CustomSelect component)

## iOS Chat Input / Keyboard Fix
- [x] Update plan.md with task scope and implementation notes
- [x] Add Capacitor keyboard plugin + iOS keyboard bootstrap for body resize and scroll reset
- [x] Refactor app shell/root sizing for internal full-screen scrolling without body bottom padding
- [x] Update chat and support input layouts for iOS-safe font sizing and bottom safe-area handling
- [x] Sync iOS native project after Capacitor keyboard config changes
- [x] Run `npm run test:e2e:ui`
- [x] Add explicit Back labels to create/profile/support headers and switch UI tests to exact-name back button selectors
- [x] Update plan.md and PROGRESS.md with final status and notes

## iOS Bottom Background Fix
- [x] Update plan.md with task scope and implementation notes
- [x] Make the root/html background match the dark app shell so iOS bottom inset never shows white
- [x] Run `npm run test:e2e:ui`
- [x] Update plan.md and PROGRESS.md with final status and notes

## iOS Keyboard Shift Follow-up
- [x] Update plan.md with the repo comparison and follow-up scope
- [x] Compare local iOS viewport/keyboard patterns (`auto`, `frendly`, other repos) against Lovetta's current chat shell
- [x] Remove the iOS body-lock viewport workaround from chat/support
- [x] Move native safe-area handling off the global document and onto the affected chat/support layouts
- [x] Reapply the Capacitor Keyboard `resize: body` pattern from `auto` with a minimal iOS bootstrap
- [x] Sync the iOS native project and rebuild the web bundle
- [x] Run `npm run test:e2e:ui`
- [x] Update plan.md and PROGRESS.md with final status and notes

## iOS Native Chat API Routing Fix
- [x] Update plan.md with the native chat routing scope
- [x] Trace native chat/STT requests and compare shared axios base routing against raw fetch usage
- [x] Replace native-relative chat/STT fetch paths with a shared absolute API URL helper
- [x] Add refresh-aware shared fetch handling for chat/STT and surface HTTP auth failures instead of failing silently
- [x] Run `npm run test:e2e:ui`
- [x] Update plan.md and PROGRESS.md with final status and notes

## iOS Global Scroll Regression Fix
- [x] Update plan.md with the global scroll regression scope
- [x] Trace the keyboard bootstrap and confirm where iOS scrolling is being disabled globally
- [x] Restrict keyboard scroll locking to active keyboard sessions without blocking normal page scrolling
- [x] Run `npm run test:e2e:ui`
- [x] Update plan.md and PROGRESS.md with final status and notes

## Fix: Stop sending emails to test @example.com addresses
- [x] Add `@example.com` and `@test.com` exclusion filters to all 5 scheduler queries
- [x] Replace `@example.com` with `conativer+tag@gmail.com` in all E2E test files (11 files)
- [x] Update `sendNewRegistrationNotification` filter to match new `conativer+` pattern
- [x] Update CLAUDE.md with test email rules

## iOS Welcome Carousel Parity
- [x] Update `plan.md` with the welcome carousel scope and implementation notes
- [x] Create a reusable React welcome carousel component that mirrors the landing carousel behavior
- [x] Replace the single-card rotator in `web/src/pages/WelcomeScreen.jsx` with the shared carousel
- [x] Add `/my/welcome` UI coverage for multi-card rendering, active-card focus, and CTA/legal visibility
- [x] Run `npm run test:e2e:ui`
- [x] Run `npm run build:ios`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Chat Voice Button Restore
- [x] Update `plan.md` with the iOS mic-button restore scope
- [x] Trace the native mic button visibility/permission path in the chat composer
- [x] Restore the left-side mic button for Capacitor iOS without hiding it behind a brittle browser capability check
- [x] Add the required microphone usage description in the iOS plist
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Welcome Carousel Motion Fix
- [x] Update `plan.md` with the iOS carousel motion fix scope
- [x] Change the welcome carousel auto-scroll to use an accumulated scroll position that advances reliably on iOS
- [x] Extend `/my/welcome` UI coverage to assert the carousel viewport actually moves left over time
- [ ] Run `npm run test:e2e:ui`
- [ ] Run `npm run build:ios`
- [ ] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Native Voice Recording Fix
- [x] Update `plan.md` with the native voice recording scope
- [x] Replace the iOS WebView `MediaRecorder` path with a native Capacitor voice recorder flow
- [x] Add explicit native microphone permission request/error handling in chat input
- [x] Add the missing `NSMicrophoneUsageDescription` to the actual iOS `Info.plist` so mic requests do not crash the app
- [x] Accept native iOS AAC audio correctly in the STT upload path
- [x] Run `npm run build:ios`
- [ ] Run `npm run test:e2e:ui`
- [ ] Update `plan.md` and `PROGRESS.md` with final status and notes

## Auth Button Polish
- [x] Update `plan.md` with the auth-button polish scope
- [ ] Move the Apple button below the auth separator on login and keep social button spacing controlled by the page layout
- [ ] Normalize login/signup button sizing and spacing across email, Apple, and Google CTAs
- [ ] Run `npm run test:e2e:ui`
- [ ] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Welcome Carousel Style Mixing Fix
- [x] Update `plan.md` with the style-mixing scope
- [x] Change the welcome carousel ordering to interleave anime and real templates instead of using a pure random shuffle
- [x] Extend `/my/welcome` UI coverage to verify anime cards are not adjacent when mixed styles are available
- [ ] Run `npm run test:e2e:ui`
- [ ] Run `npm run build:ios`
- [ ] Update `plan.md` and `PROGRESS.md` with final status and notes

## Web Landing + Signup Flow Parity With iOS
- [x] Update `plan.md` and `PROGRESS.md` for the web landing/onboarding task
- [x] Replace the public landing signup form with a welcome-style layout and informational pricing cards
- [x] Convert web signup to a 3-step consent → registration → plan flow and remove the web LegalPopup path
- [x] Reuse the onboarding-style plan chooser on `/my/pricing?onboarding=1` with Skip for now
- [x] Update landing and onboarding UI tests for the new web flow
- [x] Run `npm run test:e2e:ui`

## Landing Trial Emphasis
- [x] Update `plan.md` and `PROGRESS.md` for the landing trial-emphasis pass
- [ ] Add a large free-trial-first badge/treatment to the landing pricing section
- [ ] Keep the pricing section informational-only while making the trial message more prominent
- [ ] Run `npm run test:e2e:ui`

## Web Landing Trial Timeline Removal
- [ ] Update `plan.md` and `PROGRESS.md` for the web landing timeline-removal pass
- [ ] Remove the landing `Today / Day 3 / Day 4` timeline block for web
- [ ] Keep the web-only trial badge and pricing cards intact
- [ ] Run `npm run test:e2e:ui`

## Landing Pricing Subtitle Removal
- [x] Update `plan.md` and `PROGRESS.md` for the landing pricing subtitle removal
- [x] Remove the explanatory pricing subtitle from the web landing page
- [x] Skip tests because this is a copy-only change

## Landing Cancel Anytime Emphasis
- [x] Update `plan.md` and `PROGRESS.md` for the landing cancel-anytime emphasis change
- [x] Replace the landing pricing note with a larger `Cancel anytime` emphasis
- [x] Skip tests because this is a copy/presentation-only landing change

## iPad Full-Width Shell Fix
- [x] Update `plan.md` and `PROGRESS.md` for the iPad shell-width fix
- [x] Keep the app and landing shells full-width on iPad landscape instead of applying the desktop frame
- [x] Add iPad landscape UI assertions for `/` and `/my/welcome`
- [x] Run `npm run test:e2e:ui`

## Apple Sign-In Debug Removal
- [x] Update `plan.md` and `PROGRESS.md` for the Apple Sign-In debug cleanup
- [x] Remove the temporary Apple Sign-In debug alert and verbose logging
- [x] Run `npm run build`

## Apple Sign-In Cancel Error Suppression
- [x] Update `plan.md` and `PROGRESS.md` for the Apple cancel-error suppression fix
- [x] Suppress the native Apple authorization error that represents user-cancel on iOS
- [x] Run `npm run build`

## iPad Signup Consent Width Fix
- [x] Update `plan.md` and `PROGRESS.md` for the iPad signup consent-width fix
- [x] Make the signup consent step wider on iPad/tablet without widening the regular auth forms
- [x] Add UI coverage for the tablet/iPad consent-step width
- [ ] Run `npm run test:e2e:ui`

## iPad Auth Screen Width Consistency
- [x] Update `plan.md` and `PROGRESS.md` for the broader iPad auth-width pass
- [x] Make all full-screen auth pages wider on iPad while keeping desktop behavior unchanged
- [x] Update UI coverage for the iPad login and consent widths
- [ ] Run `npm run test:e2e:ui`

## Plan Modal Button Spacing
- [x] Update `plan.md` and `PROGRESS.md` for the plan-modal spacing tweak
- [x] Increase the vertical spacing between the pricing modal action buttons
- [x] Run `npm run build`

## Three-Type Proactive Messages: Morning, Evening & Random
- [x] Add migration v36: users.timezone, messages.proactive_slot, user_preferences.proactive_frequency + country backfill
- [x] Add timezone to geo.js IP lookup (ip-api.com timezone field)
- [x] Save timezone on user registration in auth-api.js (all 6 INSERT statements)
- [x] Add proactive_frequency to preferences API GET/PUT in user-api.js
- [x] Rewrite proactive.js: timezone-aware slots (morning/evening/random), frequency config (low/normal/high), slot-specific prompts
- [x] Add frequency selector (segmented control) to Profile page below proactive toggle
- [ ] Run tests

## Real-Device iOS Billing Test Coverage
- [x] Update `plan.md` and `PROGRESS.md` for the iOS billing test-coverage task
- [x] Fix RevenueCat subscription handling and webhook idempotency
- [x] Add native iOS tip-intent persistence and billing API endpoints
- [x] Update native subscription/tip UI flows to wait for backend sync and use provider-aware management
- [x] Add Playwright API coverage for RevenueCat and native tip intents
- [x] Add iOS `AppUITests` target for billing entry-point coverage
- [x] Add manual sandbox validation runbook for production iOS billing
- [x] Run `npm run test:e2e:api`
- [x] Run native iOS test/build verification
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Fix AI Hallucination — Discovery Mode
- [x] Add `temperature: 0.7` to OpenRouter chat requests (ai.js)
- [x] Lower memory extraction threshold from 10 to 5 (memory.js)
- [x] Add anti-hallucination baseline to system prompt (chat-api.js)
- [x] Add discovery mode logic when no memories exist — `/message` endpoint (chat-api.js)
- [x] Add discovery mode logic when no memories exist — `/next` endpoint (chat-api.js)
- [x] Add anti-hallucination constraint to proactive messages (proactive.js)
- [x] All 70 AI tests pass
- [x] Real conversation test: 5 companions (Luna, Sophia, Emma, Chloe, Jade), 40 messages — 0 hallucinations
- [x] Fix scene generation cleanup: strip character names, labels, extra text (chat-api.js + companion-api.js)
- [x] Scene test: all generated scenes are clean (setting+mood only, no character names/actions)
- [x] Fix scene generation root cause: `max_tokens: 25` + `plainChatCompletion` + simplified prompt (ai.js, chat-api.js, companion-api.js)
- [x] Scene quality: 100% clean (11/11) vs 23% before — no heavy regex cleanup needed
- [x] New E2E test suite: `e2e/chat-scenarios.test.js` — 20 tests (18 pass, 2 skip)

## iOS Sandbox Setup Hardening
- [x] Update `plan.md` and `PROGRESS.md` for the iOS sandbox setup follow-up
- [x] Add explicit Xcode capability metadata for In-App Purchase on the `App` target
- [x] Add a Lovetta-specific iOS sandbox setup guide for Xcode, App Store Connect, device login, and reset flows
- [x] Re-run native iOS build verification after the Xcode project change
- [x] Update `plan.md` and `PROGRESS.md` with final sandbox-setup status and notes

## iOS Subscribe Tap Debugging
- [x] Update `plan.md` and `PROGRESS.md` for the subscribe-tap debugging follow-up
- [x] Remove the native subscribe offering race from `PlanModal`
- [x] Add visible logging/error state for native subscribe failures
- [x] Re-run relevant iOS verification after the paywall handler change
- [x] Update `plan.md` and `PROGRESS.md` with final subscribe-debugging status and notes

## iOS StoreKit Product Probe
- [x] Update `plan.md` and `PROGRESS.md` for the native StoreKit probe follow-up
- [x] Add a temporary direct StoreKit product fetch on iOS launch for Lovetta subscription/tip product IDs
- [x] Rebuild the iOS app after adding the native StoreKit probe
- [x] Update `plan.md` and `PROGRESS.md` with final StoreKit-probe status and notes

## RevenueCat Apple Key Swap
- [x] Update `plan.md` and `PROGRESS.md` for the RevenueCat Apple key swap
- [x] Replace the local iOS RevenueCat public key with the real Apple `appl_...` key
- [x] Rebuild the iOS app after the RevenueCat key change
- [x] Update `plan.md` and `PROGRESS.md` with final key-swap status and notes

## RevenueCat Apple Key Heroku Sync
- [x] Update `plan.md` and `PROGRESS.md` for the Heroku RevenueCat key sync
- [x] Set `VITE_REVENUECAT_IOS_KEY` on the active Heroku app for this repo
- [x] Verify the Heroku config value is updated
- [x] Update `plan.md` and `PROGRESS.md` with final Heroku-sync status and notes

## RevenueCat Local Env Source Fix
- [x] Update `plan.md` and `PROGRESS.md` for the local-build RevenueCat key fix
- [x] Update `web/.env` to the Apple `appl_...` RevenueCat key used by local iOS builds
- [x] Remove the first-call RevenueCat configure race from the Capacitor client
- [x] Expand the temporary StoreKit probe to check both possible subscription ID sets
- [x] Rebuild iOS and verify the generated bundle no longer contains the old Test Store key
- [x] Update `plan.md` and `PROGRESS.md` with final local-build fix status and notes

## Local StoreKit Config Like Auto
- [x] Update `plan.md` and `PROGRESS.md` for the local StoreKit config task
- [x] Add a Lovetta `.storekit` catalog with local subscription and tip products
- [x] Attach the local StoreKit catalog to the shared `App` Xcode scheme
- [x] Update the native StoreKit debug messaging for local StoreKit mode
- [x] Rebuild iOS and verify the app scheme still builds
- [x] Update `plan.md` and `PROGRESS.md` with final local StoreKit status and notes

## RevenueCat Offerings Race Fix
- [x] Update `plan.md` and `PROGRESS.md` for the RevenueCat offerings bugfix
- [x] Remove the duplicate RevenueCat configure race during auth + paywall startup
- [x] Fix `getOfferings()` to handle the Capacitor plugin response shape correctly
- [x] Re-run the relevant frontend/iOS verification
- [x] Update `plan.md` and `PROGRESS.md` with final offerings-fix status and notes

## Final iOS Billing Fix via Auto-Style Direct Products
- [x] Update `plan.md` and `PROGRESS.md` for the final direct-product subscription fix
- [x] Replace the iOS subscription path with direct RevenueCat store-product fetch + `purchaseStoreProduct`
- [x] Move native RevenueCat initialization to a single top-level initializer and remove auth-context duplication
- [x] Improve native billing logging and inline error reporting for direct-product failures
- [x] Run `npm run build:ios`
- [x] Run `npm run test:e2e:ui`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Subscription Timeout Root-Cause Fix
- [x] Update `plan.md` and `PROGRESS.md` for the iOS subscription-timeout follow-up
- [x] Remove the blocking `getProducts()` dependency from the fixed iOS subscription purchase path
- [x] Configure RevenueCat with `appUserID` during startup when available to avoid the anonymous-to-logIn bootstrap roundtrip
- [x] Re-run `npm run build:ios`
- [ ] Re-run `npm run test:e2e:ui`
- [x] Re-run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS RevenueCat Init Serialization Fix
- [x] Update `plan.md` and `PROGRESS.md` for the RevenueCat init-serialization follow-up
- [x] Remove the remaining `getAppUserID` / purchase race from the iOS RevenueCat wrapper
- [x] Make subscription, tip, and restore calls wait for the shared RevenueCat init promise
- [x] Add narrow boundary logs around the direct `purchaseStoreProduct` call
- [x] Re-run `npm run build:ios`
- [x] Re-run `npm run test:e2e:ui`
- [x] Re-run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Profile App Icon Picker
- [x] Update `plan.md` and `PROGRESS.md` for the iOS app-icon picker task
- [x] Extend the icon export pipeline for neutral `Black`, `Ivory`, and `Silver` iOS icon sets plus Profile preview PNGs
- [x] Replace the primary iOS icon with `Black` and add `Ivory` / `Silver` alternate icon asset catalogs
- [x] Add the native Capacitor app-icon plugin and Xcode alternate-icon configuration
- [x] Add the iOS-only Profile app-icon picker UI and JS wrapper
- [x] Run `npm run build:ios`
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS App Icon Variant Refresh
- [x] Update `plan.md` and `PROGRESS.md` for the icon-variant refresh follow-up
- [x] Restore the primary app icon to the default brand icon and remove the `Ivory` alternate
- [x] Replace the third icon with a simpler-font alternate `L` in a different color
- [x] Update the native icon mappings and iOS Profile picker labels/options
- [x] Run `node scripts/export_logos.js`
- [x] Run `npm run build:ios`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Simplify iOS Billing to Auto-Style Direct Plugin Calls
- [x] Update `plan.md` and `PROGRESS.md` for the direct-plugin iOS billing follow-up
- [x] Remove the custom RevenueCat wrapper from the iOS purchase critical path
- [x] Configure RevenueCat directly in the app shell and log in the authenticated user with direct plugin calls
- [x] Replace the iOS paywall subscribe/restore flow with direct `Purchases.getProducts()` and `purchaseStoreProduct()` / `restorePurchases()`
- [x] Replace the iOS tip purchase flow with direct `getProducts()` and `purchaseStoreProduct()` while keeping the existing tip-intent sync
- [x] Trim `web/src/lib/revenuecat.js` down to stateless helpers only
- [x] Run `npm run build:ios`
- [x] Run `npm run test:e2e:ui`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS App Icon Variant Correction
- [x] Update `plan.md` and `PROGRESS.md` for the icon-correction follow-up
- [x] Change `Black` to the default Lovetta-style script icon in black
- [x] Replace `Blue` with the single simple `Silver` icon variant
- [x] Update the native icon mappings, preview assets, and iOS Profile picker labels/options
- [x] Run `node scripts/export_logos.js`
- [x] Run `npm run build:ios`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS App Icon Selected Badge Layout
- [x] Update `plan.md` and `PROGRESS.md` for the app-icon layout follow-up
- [x] Fix the selected-state badge layout so it does not overlap the icon label on mobile
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Profile Page App Icon Crash Guard
- [x] Update `plan.md` and `PROGRESS.md` for the Profile crash follow-up
- [x] Remove the eager native app-icon lookup from Profile page load
- [x] Guard the app-icon picker behind plugin availability and local fallback state
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Restore iOS App Icon Picker Visibility
- [x] Update `plan.md` and `PROGRESS.md` for the visibility follow-up
- [x] Remove the overly strict app-icon visibility gate from Profile
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Restore App Icon Placement In Profile
- [x] Update `plan.md` and `PROGRESS.md` for the placement follow-up
- [x] Move the relay email prompt lower so the app-icon picker stays near the top of Profile
- [ ] Run `npm run test:e2e:ui`
- [ ] Update `plan.md` and `PROGRESS.md` with final status and notes

## Payment Restructure Completion
- [x] Inspect the current iOS billing code path and remove paywall-local RevenueCat bootstrap calls
- [x] Remove tip-checkout RevenueCat bootstrap calls while preserving tip-intent sync
- [x] Keep the shared RevenueCat helper file stateless-only
- [x] Clarify `AGENTS.md` so non-destructive escalated local build/test prompts default to yes
- [x] Run `npm run build:ios`
- [x] Run `npm run test:e2e:ui`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Apple Private Relay Email Handling
- [x] Add v38 migration: email_type, email_disabled, email_disabled_reason, real_email columns + backfill
- [x] Add classifyEmail() helper and set email_type at Apple sign-in (new user, synthetic, account-link paths)
- [x] Expose email_type and real_email in sanitizeUser()
- [x] Add email_disabled + synthetic @apple.lovetta.ai exclusions to all 5 scheduler queries
- [x] Add COALESCE(real_email, email) to scheduler queries for real-email preference
- [x] Update proactive.js: add email_disabled/email_type to query, guard email send for disabled/synthetic
- [x] Add /api/email-events bounce webhook endpoint with Svix signature verification
- [x] Add PUT /api/user/real-email endpoint in user-api.js
- [x] Create RealEmailPrompt component for relay/synthetic users on Profile page
- [x] Update plan.md and PROGRESS.md
- [ ] Run tests (npm run test:e2e:api)

## Global Permission Preference Instruction
- [x] Update `plan.md` and `PROGRESS.md` for the global permission-preference task
- [x] Update `AGENTS.md` with explicit default-yes permission wording
- [x] Populate `/Users/vasily/.codex/AGENTS.md` with the same global operator preference
- [x] Skip tests because this is instruction-only work
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Restore App Icon Placement In Profile
- [x] Update `plan.md` and `PROGRESS.md` for the placement follow-up
- [x] Move the relay email prompt lower so the app-icon picker stays near the top of Profile
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Restore App Icon Picker Runtime Wiring
- [x] Update `plan.md` and `PROGRESS.md` for the runtime-wiring follow-up
- [x] Register the local `AppIconPlugin` with the Capacitor bridge
- [x] Replace the fragile iOS render gate with a more reliable native-iPhone check
- [x] Run `npm run build:ios`
- [x] Run `xcodebuild -workspace web/ios/App/App.xcworkspace -scheme App -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`

## iOS Tip Thank-You Sync Fix
- [x] Add `thankYouReady` to the private iOS tip-intent status response
- [x] Wait for `thankYouReady` in the iOS RevenueCat tip poller before resolving tip success
- [x] Extend API billing coverage for companion-bound and non-companion iOS tip intent readiness
- [x] Add Stripe webhook coverage for the web companion tip thank-you path
- [x] Run `npm run test:e2e:api`
- [x] Run `npm run test:e2e:ui`
- [x] Run `npm run build:ios`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes
- [x] Run `npm run test:e2e:ui`
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## Remove App Icon Helper Copy
- [x] Update `plan.md` and `PROGRESS.md` for the Profile copy cleanup
- [x] Remove the `Saved on this iPhone only.` helper line from the app-icon card
- [x] Skip tests because this is a copy-only UI change
- [x] Update `plan.md` and `PROGRESS.md` with final status and notes

## iOS Keyboard Covering Input Bars + Header Shift
- Problem: (1) keyboard covers input bars on chat/support/add-email, (2) header shifts down after keyboard closes
- FAILED: scrollIntoView on focus — broke screen size
- FAILED: textarea rows=1 SupportChat pattern — broke scrollable Profile page
- FAILED: Remove all manual tracking (match auto no-op) — 100vh doesn't work with resize:body, input disappeared
- FAILED: Restore tracking, remove scroll lock/reset only — input still covered
- FAILED: Subtract 44px when keyboard open — condition `nextHeight < window.innerHeight` NEVER TRUE because resize:body shrinks both values together
- FAILED: Delayed scrollTo(0,0) on keyboardDidHide — header shift not fixed
- Root cause: `KeyboardResize.Body` makes Capacitor resize the WKWebView body, so both `window.innerHeight` and `visualViewport.height` shrink equally. Manual viewport tracking has no effect.
- [x] Switch to `KeyboardResize.None` so body stays full-size — visualViewport doesn't update with None either
- [x] Change capacitor.config.json `resize: "none"` + `style: "dark"`
- FAILED: KeyboardResize.None + visualViewport.height — vv.height doesn't shrink with None, input stays covered
- FAILED: KeyboardResize.None + keyboardHeight from event — input works but top shifts (keyboardHeight includes safe area bottom that innerHeight doesn't)
- FAILED: KeyboardResize.None + min(vv.height, baseHeight - kbHeight) — input ok, top shifts (kbHeight wins and overshoots)
- FAILED: KeyboardResize.None + only vv.height on keyboardDidShow — vv.height doesn't shrink, both break
- FAILED: KeyboardResize.None + kbHeight - measured safeAreaBottom — measurement off, both still broken
- FAILED: KeyboardResize.None + vv.height with resize listener — causes jumping during animation
- **CURRENT STATE (input WORKS, top BROKEN):** `KeyboardResize.None` + `baseHeight - keyboardHeight` — input fully visible above keyboard, but top header shifts down because keyboardHeight includes safe area bottom (~34px) that innerHeight doesn't

## iOS Keyboard Offset Refactor (Chat, Support, Add Email)
- [x] Update `plan.md` and `PROGRESS.md` with the shared keyboard-offset refactor scope before code changes
- [x] Refactor `web/src/lib/keyboard.js` to keep a stable viewport height and a separate `--app-keyboard-offset` value
- [x] Apply the bottom-offset-only layout fix to chat, support, and add-email without moving the header/top area
- [x] Add or tighten iOS-testable labels/identifiers on the affected headers and inputs
- [x] Extend `web/ios/App/AppUITests/AppUITests.swift` with native keyboard regression coverage for chat, support, and add-email
- [x] Run `npm run test:e2e:ui`
- [x] Run `npm run build:ios`
- [x] Run `xcodebuild -workspace /Users/vasily/projects/lovetta/web/ios/App/App.xcworkspace -scheme AppUITests -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status, what worked, and what failed

## iOS Companion List Overscroll Clamp
- [x] Update `plan.md` and `PROGRESS.md` with the companion-list overscroll follow-up before code changes
- [x] Replace the companion-list root `min-h-screen` shell with a safe-area-adjusted fixed-height layout
- [x] Keep list scrolling inside the page content instead of the outer document so the screen cannot be dragged down slightly
- [x] Run `npm run test:e2e:ui`
- [x] Run `npm run build:ios`
- [x] Commit only the task-related files

## Global iOS Pull-Down Clamp
- [x] Update `plan.md` and `PROGRESS.md` with the global iOS shell-clamp scope before code changes
- [x] Add a shared native iOS shell class in `App.jsx` / `index.css` that clamps the outer document and app shell height
- [x] Add a shared page-height helper and switch the remaining full-screen routes away from raw `min-h-screen`
- [x] Keep long-page scrolling inside route-owned `flex-1 min-h-0 overflow-y-auto` regions instead of document scroll
- [x] Align existing iOS fixed-height pages and `PlanModal` full-screen mode with the same shell contract
- [x] Extend UI regression coverage for the shared shell contract
- [x] Extend `web/ios/App/AppUITests/AppUITests.swift` with non-keyboard pull-down regression coverage
- [x] Run `npm run test:e2e:ui`
- [x] Run `npm run build:ios`
- [x] Run `xcodebuild -workspace /Users/vasily/projects/lovetta/web/ios/App/App.xcworkspace -scheme AppUITests -destination 'platform=iOS Simulator,name=iPhone 16,OS=18.1' CODE_SIGNING_ALLOWED=NO build`
- [x] Update `plan.md` and `PROGRESS.md` with final status, root cause, and verification notes

## Fix "videos only show as a link that does nothing" (support #22)
- [x] Update `plan.md` and `PROGRESS.md` before code changes
- [x] Drop URL from `formatMessagesForAI` annotation (removes hallucination source)
- [x] Strip `[I sent a (photo|video)[: ...]]` echoes in `parseMediaTags` (safety net)
- [x] Clear `media_type = NULL` on media generation failure/no-result (kills ghost-media slots)
- [x] Add regression tests in `e2e/ai.test.js` for the new strip behavior (5 cases)
- [x] Run `npm run test:e2e:ai` — 102/102 passed
- [ ] Commit and push

## Daily Admin Digest — Add Kill-Switch
- [x] Update `plan.md` and `PROGRESS.md` before code changes
- [x] Gate `checkDigest()` in `server/src/daily-digest.js` on `app_settings.digest_enabled` (skip + log when not true)
- [x] Add migration `v59_digest_enabled_setting` in `server/src/migrate.js` seeding `digest_enabled=false` (`ON CONFLICT DO NOTHING`)
- [x] Add "Daily admin digest" toggle in `public/admin.html` Settings tab via `TOGGLE_SETTING_DEFS`
- [x] Run `npm run test:e2e:api` — 28/28 passed, migration v59 applied cleanly
- [x] Update `plan.md` and `PROGRESS.md` with final status
- Local server check: no node process on 3900 — production (Heroku) was the source.
- After deploy, the next 9:00 UTC tick logs `[digest] disabled via app_settings.digest_enabled, skipping` instead of sending. Toggle in Settings tab can re-enable.

## Hard Paywall — Remove Trial (Apple-first), Then Stripe
- [x] Update `plan.md` and `PROGRESS.md` before code changes
- [x] Migration `v68_hard_paywall` — seed `hard_paywall_enabled=false`, `hard_paywall_cutover_at=NOW()`
- [x] `checkAccess(userId, subscriptionActive)` + `isHardPaywalled(userId)` in `server/src/consumption.js` (grandfather by users.created_at, fails open)
- [x] Apply gate: chat send + trigger-next (`chat-api.js`), companion create (`companion-api.js`)
- [x] Remove Stripe `trial_period_days: 3` (`server/src/billing.js`)
- [x] `PAYWALL_ENFORCE=1` escape hatch so the paywall is testable in dev/test (isSubscriptionActive short-circuits otherwise)
- [x] Day-3 trial email left in place — its `status='trialing'` join self-limits to legacy in-flight trials (comment added)
- [x] Add `freeTierAvailable` to `GET /api/billing/status` (`billing-api.js`)
- [x] Admin Settings: `hard_paywall_enabled` toggle + `hard_paywall_cutover_at` readonly display (`public/admin.html`)
- [x] `PaywallGate` component + `PaidRoute` wrapper in `web/src/App.jsx` (/, /create, /chat/:id gated; /pricing, /profile, /support, /add-email allowlisted)
- [x] `PlanModal.jsx`: dropped trial timeline/copy/CTA, added `dismissible` + `footer` props, KEPT price disclosure + Privacy/Terms links + Restore Purchases
- [x] `web/src/lib/paywall.js` + `useChat.js` + `ChatPage.jsx`: handle `trial_exhausted` (live bug — it fell through to a generic toast)
- [x] `FreeLimitPopup.jsx`: per-reason copy (old copy claimed "resets every week" for the daily/lifetime caps too)
- [x] Copy cleanup: Pricing.jsx, Profile.jsx, CompanionList.jsx, index.html (dropped the Free plan card), support.html FAQ
- [x] New `e2e/paywall.test.js` (5 tests) covering the kill switch + grandfather line; added to the `api` bucket
- [x] Updated `e2e/landing.test.js` for the new landing copy (2 pricing cards, no FREE TRIAL)
- [x] Run `npm run test:e2e:api` — 35/35 passed · `npm run test:e2e:ui` — 48/48 passed
- [x] Manual end-to-end with `PAYWALL_ENFORCE=1`: post-cutover user → `freeTierAvailable:false`, companion create 403 `subscription_required`, chat SSE `{"code":"subscription_required","reason":"hard_paywall"}`; pre-cutover user → passes through
- [x] Update `plan.md` and `PROGRESS.md` with final status

### Still to do — Apple (manual, outside the repo)
- [ ] Delete the introductory offers on `lovetta_monthly` / `lovetta_yearly` in App Store Connect (new subscribers only; in-flight trials keep their terms; no build needed)
- [ ] Update App Store promotional text now (no review), then description + screenshots with the next version submission
- [ ] `npm run build:ios` → archive + upload a new build showing the hard paywall (Guideline 2.3.1: this app renders remotely from lovetta.ai/my/, so flipping it silently diverges from the reviewed listing)
- [ ] App Review Information: a demo account with an ACTIVE subscription, or the reviewer cannot get past signup
- [ ] Flip `hard_paywall_enabled` to true in admin at submission time (kill switch stays available)

## Companion mail on the main domain (2026-10-02)
- [x] `server/src/email.js`: companion addresses are `{name}.{shortid}@lovetta.ai`; `COMPANION_EMAIL_DOMAINS` keeps `lovetta.email` accepted for replies to old threads
- [x] `server/index.js`: inbound routing accepts both domains
- [x] `web/src/components/chat/CompanionSheet.jsx`: shows the `@lovetta.ai` address (iOS loads the web app remotely — no native rebuild)
- [x] Deployed to the shared server and checked there

## Speech through fal instead of Fish.audio (2026-10-02)
- [x] `server/src/ai.js`: `generateSpeech` goes to `fal-ai/elevenlabs/tts/turbo-v2.5`; the 18 voice ids map to their original ElevenLabs voices (all 17 originals verified to work through fal; Flame, which had none, gets the confident one); 32 old companions still carrying an ElevenLabs id use it directly; Fish stays behind `TTS_PROVIDER=fish`
- [x] Fish `[laughing]`-style tags are dropped for this model (it would read them aloud)
- [x] `server/src/tts-api.js`: consumption is recorded with the real provider and model
- [x] Deployed, speech generated on the server for several voices, voice previews regenerated

## Subscription granted by support (2026-10-08, `gift-subscription`)
- [x] `POST /api/admin/users/:id/grant-subscription { months, reason, grantedBy }` — its own `subscriptions` row with `payment_provider = 'gift'`; a second grant extends the first; who/why in `subscription_grants` (migration v69)
- [x] `getUserSubscription` prefers a row that still gives access, so a store webhook on an expired row cannot lock a gifted user out
- [x] Profile shows «A gift from us, active until …» without the Manage button; admin payments list counts a gift as 0
- [x] Tests: `e2e/admin.test.js` (grant, extend, validation, auth)

## Black pictures in chat (2026-10-08, `black-image`)
Support #151 (26.07.2026): «a picture is just showing as a black screen».
- [x] `server/src/ai.js` `generateCharacterImage`: the fallback model's safety filter answers 200 with a black frame flagged in `has_nsfw_concepts`; a flagged frame is now discarded (no URL) instead of being sent and saved to the catalog
- [x] `server/src/media-chat.js`: the video path stops on a missing source image instead of cataloguing a NULL and asking for a video of nothing
- [ ] Not done: black frames already saved in `companion_media` before this are still there and can be reused; they cannot be told apart without looking at the pictures

## Profile button says what it does (2026-10-08, `try-free-label`)
- [x] `Profile.jsx`: «Try Free» → «Subscribe». The 3-day trial was removed with the hard paywall (#1); the button promised something that no longer exists (noticed in support #240)

## Billing tests pass without a .env (2026-10-08, `test-stripe-fallback`)
- [x] `e2e/global-setup.js`: the test server gets the same fallback Stripe secrets the test signs with; the tip-webhook test used to fail in any checkout without a `.env` («Stripe not configured»). 37/37 in the api bucket

## Signup refuses an email domain that does not exist (2026-10-13, `email-domain-check`)
13.10.2026 a signup in Verbally as `…@icloud.comhevinilhan` (a name glued to the address) passed the format check; the verification and welcome emails bounced with «550 Invalid domain». Same code here, same fix.
- [x] `server/src/email-domain.js`: asks DNS for a mail server (MX, then A/AAAA), 3 s limit; only a definite «no such domain» refuses; no live DNS under `NODE_ENV=test`
- [x] `POST /api/auth/signup` and `PUT /api/user/real-email` answer 400 «This email domain doesn't exist — check for a typo»
- [x] `scheduler.js`: the five scheduled emails (abandoned payment, welcome day 0/1/3, renewal reminder) also require `email_verified` — nothing scheduled goes to an unconfirmed address (Apple/Google/Telegram sign-ins are confirmed from the start). Companion/coach emails to people already chatting are unchanged
- [x] Tests: `e2e/email-domain.test.js` (fake DNS + a refused signup), api bucket 45/45
- [x] Production data: 13 users on 12 dead domains (`gmail.con`, `gmail.vom`, `gmal.com`, `outlook.con`, …) set to `email_disabled = true`, reason `invalid_domain`; accounts kept. At the time 47 of 587 password signups had confirmed their address; 2 of 15 subscribers had not
- [x] Deployed to the box 2026-10-13 and checked live: dead-domain signup → 400 and no account; `conativer+…@gmail.com` → 200, test account deleted; `/api/health` 200

## Renewal reminder goes to every paying subscriber again (2026-10-13, `renewal-audience`)
The «confirmed address only» rule added earlier today (`email-domain-check`) also caught the renewal reminder — a side effect, not a decision. A paying subscriber is reminded whether or not the address was confirmed.
- [x] `scheduler.js`: the renewal reminder query (`RENEWAL_REMINDER_SQL`) no longer requires `email_verified`; `email_disabled` (incl. `invalid_domain`) still excludes. Welcome and come-back emails unchanged — confirmed addresses only
- [x] Tests: `e2e/renewal-reminder.test.js` (unconfirmed subscriber is in the audience, a switched-off address is not), api bucket 49/49
- [x] Deployed to the box 2026-10-13; the audience query was run on the production database with and without the condition

## 2026-11-04 — Card payments off; the web app is for the iOS app only (agent stripe-off-apps)
Owner decision: card payments are off in every project except selectic.ai; Lovetta takes money only through App Store purchases. The web app at /my/ is the iOS app's web view, so it stays served, but browsers no longer get it.
- [x] Card checkout endpoints /subscribe, /tip, /portal answer 410; the card-payment webhook answers 410; card code and the stripe package removed.
- [x] Browser visits to /my/* go to /get-app (name, one line, App Store button) or, on iPhone/iPad, straight to the App Store (server/src/app-only.js); the bundle itself sends any non-native visitor there too (web/src/main.jsx). Kept: landing, privacy, terms, support, admin, API, store webhooks, health, and the email links /my/reset-password and /my/verify-email.
- [x] Landing: log-in/sign-up buttons now open the App Store; "Subscriptions are available in the iOS app" line. Terms no longer promise card checkout or a billing portal.
- [x] STRIPE_* removed from the production env (backup kept beside secrets/*.env).
- Web/Telegram content level capped at the App Store level (text_level_web/image_level_web 2 -> 1) in production app_settings: nothing outside the iOS app gets more than the app. The iOS app was and stays at level 1.
- Card subscription of 1 user (asked to cancel 2026-09-29, still active at the provider) cancelled at the provider 2026-11-04; paid period ended 2026-10-29.

## Remove TrafficJunky pixel; content levels audit (2026-11-04, `lovetta-pixel-levels`)
- [x] Remove the TrafficJunky idsync pixel (`fl-cdn2.contentabc.com`, account 37322) from `public/index.html`, `web/index.html`; delete `web/src/lib/pixels.js` and its signup/pay calls. No env var or CSP entry existed. TrafficStars, TikTok, GA, selectic pixel untouched.
- [x] Fix: literal `.n-` in the PR #16 PROGRESS line split into two lines.
- [x] Deployment section of CLAUDE.md/AGENTS.md: production runs on the shared box, not Heroku.
- [x] Content levels read from production (read-only, nothing changed): appstore text 1 / image 1 (unchanged since March 2026), telegram 1/1 (unchanged since March), web 1/1 (was 2/2, changed 2026-11-04 03:01 UTC by PR #16).
- [x] Fix: landing test still expected web sign-up after PR #16 made Continue open the App Store.
- [x] Deploy to the shared box; live landing in headless Playwright without console errors.

## Открытые пункты перенесены на доску (06.11.2026)
Живые пункты стали карточками на доске трекера (проект `lovetta`, https://selectic.games/board.html):
- #17 Чёрные картинки, сохранённые до 8 октября, всё ещё могут приходить в чат
- #18 Жёсткая подписка в App Store: проверить, всё ли доведено
- #19 Вкладка «Разбор чатов» в админке
- 49 пунктов признаны неактуальными: прогоны тестов и коммиты давно законченной работы, ручные шаги первого выпуска в App Store (приложение давно в магазине), работа над пробным периодом на сайте (пробный период убран), правка сдвига при клавиатуре (перекрыта общим исправлением экрана iOS), уже сделанная правка кнопки Apple.

## Android app in Google Play (2026-11-06, card #192, `android-play`)
- [x] `web/android`: Capacitor 8 shell `ai.lovetta.app` («Lovetta»), loads https://lovetta.ai/my/ like iOS; UA `Capacitor lovetta-android`; dark theme, pink L icon, wordmark splash (`node scripts/android-assets.js`); upload key in `~/.android-keys/lovetta-upload.*` (outside the repo); `scripts/android-build.sh`
- [x] Content: new platform `playstore` (Android app header/UA, or a user who signed up on Android) with its own levels `text_level_playstore` / `image_level_playstore` = 0 (migration v70, admin Settings). Before this the Android web view counted as a browser → web level
- [x] Media reuse: `companion_media.content_level` (v71); cross-user reuse only hands out media at or below the viewer's image level (old rows count as 2) — web photos could reach the App Store app too
- [x] Tip reward photos: revealing scenes skipped at image level 0; level/platform recorded
- [x] Client: Google Play purchases through RevenueCat (`VITE_REVENUECAT_ANDROID_KEY`), Play "id:basePlan" product ids; push and Apple sign-in hidden on Android; Google sign-in hidden until `VITE_GOOGLE_ANDROID_SIGNIN=1`; review/manage-subscription links go to Google Play
- [x] Fixed on the way: native Google sign-in did not check the token's audience (any app's token signed its holder in); tip amount came from the price in the buyer's currency (85000 cents for a $9.99 tip in rupees) — now from the product id
- [x] Scripts from Mystery Lab: `play-release.js`, `play-products.js`, `play-listing.js`, `deploy-box.sh` (production is the shared box, not Heroku)
- [x] Tests: api 50/50, ai 156/156, ui 48/48
- [x] Play Console (Selectic account, app id 4973268517767282745): app created; all 10 app-content declarations done (privacy, no ads, reviewer account with a 1-year gift subscription in `~/.android-keys/lovetta-play-reviewer.txt`, IARC rating — Teen/ESRB, target audience 18+, data safety via the API from a CSV — no location per owner, no advertising ID, not government/financial/health)
- [x] Play products: subscriptions `lovetta_monthly`/`lovetta_yearly` (no trial), tips `lovetta_tip_999…9999` (`scripts/play-products.js`); RevenueCat Lovetta → Play app `app7f162a8fc2` (service account from Mystery), Play products attached to the default/tips offerings and the `premium` entitlement; `VITE_REVENUECAT_ANDROID_KEY` in `build-secrets/lovetta.build_env`
- [x] Store listing: title, short/full description, icon, feature graphic, 4 phone screenshots from the emulator (`web/android/play/`, `scripts/play-listing.js`)
- [x] Android 15 edge to edge: `MainActivity` pads the window by status bar, navigation bar/keyboard (Capacitor SystemBars insets off) — buttons were under the gesture bar, sticky headers under the status bar, keyboard over the chat input
- [x] TikTok pixel not loaded inside the Android app (data safety declares nothing shared for advertising). Note: it still loads inside the iOS app without an ATT prompt — owner's call
- [x] `scripts/android-build.sh --upload <track>`: one-command Play release through the API (owner, 07.11: "как у всех моих проектов")
- [x] Fixed: the action line above a message was hard-cut at 8 words mid-phrase ("Tucks a loose strand of hair behind my") — `server/src/text-trim.js` drops dangling trailing words; one copy instead of two

## TikTok removed (2026-11-07, card #200)
- [x] Pixel removed from `web/index.html` (in-app) and `public/index.html`; server-side Events API (`server/src/tt-events.js` and both calls in `billing.js`) removed; TT_* keys removed from the box secrets (backup beside the file). The pixel ran inside the iOS app without an ATT prompt.

## Карточка #17 — старые чёрные картинки убраны из каталога (07.11.2026, apps-worker)
- `server/tools/black-media.js`: проверяет каждую картинку каталога (companion_media) по яркости; чёрные
  (среднее каждого канала < 8/255) и видео из них убирает из каталога с копией строк в файл.
- Прогон 07.11: из 3533 картинок 332 совершенно чёрные (все до 08.10, после починки — ни одной), из них
  сделано 41 видео. Файлы и сообщения в чатах не тронуты — убраны только из повторной выдачи.

## Карточка #19 — «Разбор чатов» в Chat Insights (07.11.2026, apps-worker)
- Во вкладке Chat Insights три новых блока за выбранный период (1/7/30/90 дней, без тестовых аккаунтов):
  «Where people drop the conversation» — замолчавшие разговоры по числу сообщений пользователя и кто написал
  последним (он, девушка, её напоминание); «Most active users» — 10 по сообщениям, с подпиской, клик открывает
  переписку во вкладке Chats; «Girls' own messages» — напоминания, скольким людям, ответ в течение суток.
- `/api/admin/chat-insights` отдаёт `dropOff`, `topUsers`, `reminders`; тест `e2e/chat-insights.test.js` (api 52/52).

## Minor safety hard line (2026-11-07, card #212)
- [x] Chat review found the companion carrying on sexual role-play about a 13-year-old and about the player's children (28.10, iOS app). Causes: the player-message scan only logged, the reply scan missed "thirteenth bday", refusal recovery pushed the model past refusals and onto the uncensored fallback.
- [x] `server/src/minor-safety.js`: player message + last 6 messages checked before any model call (age-guard regexes, childhood/incest-with-minor phrasing, OpenAI omni-moderation `sexual/minors`), every reply after; a hit gets a fixed refusal and a `minor_safety_block` event. Birthday-age patterns added to age-guard. Tests: ai 159/159.
- [x] Card #212, chat-review fixes (owner «ок» 07.11):
  - Text level 0–1 (store apps): every reply moderated; an explicit one is rewritten once under `LEVEL_ENFORCE_PROMPT`, then the companion backstop. The uncensored fallback model only at level ≥2. Backstop uses the main model and no longer says "not so fast / take it slow".
  - No lecturing: `NO_LECTURE_RULES` in every content prompt (one warm line + what IS allowed; never "earn it / not yet / not for sale"); image rules and "never claim a photo without the SEND tag" in the chat prompt.
  - Photos: image level in the PuLID prompt (it was missing), provider safety checker on at image level 0–1, "solo, no other people", "adult woman in her mid-twenties" instead of "18+"; blank frames (<60 KB) discarded like flagged ones. Videos: within the level; a provider-refused video sends its source photo instead.
  - Media failure lines rewritten (no brackets, no "earn it / greedy / be patient"); bracketed fake photos become real photo requests; her own media marker reads "[I sent him a photo of myself]".
  - Upsell not after a ≥12 h gap, not with a refusal, not on top of media being sent.
  - Reactivation notes: max 3 per chat since the user last wrote, three varied texts (was one text every 3 days for months).
  - Repetition: recent actions and openers are listed in the prompt as "use something different"; action/scene in the reply's language; scene line built from the recent chat, no dim/moonlit default.
  - Replies are saved even when the player leaves mid-reply (iOS app switch) — 4 chats had unanswered messages.
  - Tests: ai 163, api 52, ui 48.
- [x] Minor-safety refusals and the message before them are hidden from the model's history (it copied the blunt "No. Nothing involving …" into later replies). Live check 07.11: explicit request in iOS mode → romantic, non-explicit reply without lecturing; nude request → warm no + a clothed solo photo; photos 900 KB, not blank.
- [x] A blank/flagged photo is retried once as a modest, fully clothed selfie instead of ending in "camera glitched".
- [x] The model no longer invents "my phone keeps freezing": a rule in the content prompt, and the app's own failure lines are hidden from the history it sees.

## Card #192 — Google Play badge (2026-11-07)
- Google approved the Android app (production build 3). Added a Google Play badge next to the App Store one on the landing and /get-app; on Android the app buttons, /get-app and browser visits to /my/ go to Google Play. Copy says "the app for iPhone and Android".

## Card #192 — landing: only store badges, no prices (2026-11-07)
- Owner: removed the pink "Get the app" button (only the official App Store and Google Play badges stay) and the pricing block — plans are chosen inside the app only.
- Fix: on phones the two store badges now sit in one row, the "Always Connected" feature line stacks like the others, and the header "Get the app" button no longer wraps.

## Fix — retired chat model (2026-11-08)
- thedrummer/rocinante-12b was withdrawn from OpenRouter (scene generation 404). Replaced with thedrummer/unslopnemo-12b (code defaults + migration v72 for the fallback setting).

## Карточка #809 — аудит и этап 0 (05.12.2026, vasily-agent-524)
- Аудит: воронка (88% новичков уходят в 5 минут после paywall, платят 1,7%), поломки, медиа, качество ответов, память. План доработки — на карточке #809.
- Этап 0: «придумай характер» падал (fullText → content); отказ minor-safety застревал на каждом следующем сообщении — после отказа история для модели начинается заново; «[I sent him a photo of myself …]» и [SENT_IMAGE:] становятся настоящим запросом фото, [SEND_AUDIO:] убирается; память при переполнении сохраняет последнюю сводку и ставит identity первыми; identity-факты вытесняются последними; «baby/main/video/foto» больше не делают пользователя хинди/испаноязычным; /api/inbound принимает письма до 25 МБ.

## #538 — дыра в paywall и одноразовые адреса (05.12.2026, apps-worker)
Запрос фото, озвучка, распознавание голоса и «придумай характер» теперь проходят ту же проверку доступа, что и сообщение
(`server/src/access-gate.js`, checkAccess): без подписки — окно оплаты / 403. Регистрация почтой с одноразовых адресов
(mailinator и ~70 других, `server/src/disposable-email.js`) — отказ «Please use your real email…». Тесты: `e2e/paid-features.test.js`.

## Карточка #809 — качество чата (05.12.2026, lovetta-chat)
- Minor-safety: общий контекст из 6 сообщений проверяется модерацией только при настоящем признаке несовершеннолетия (возраст < 18, «little girl», teen, школа, детство в сцене) и при оценке sexual/minors ≥ 0,5. Взрослые сцены (рука взрослой дочери, «родители прилетят через 30 минут», планы на детей) больше не отказываются; жёсткие regex-блоки и модерация собственного сообщения игрока — как были.
- Повтор строки-действия: если *действие* совпадает (или почти) с одним из трёх последних — один пересчёт с запретом этого действия; если и он повторил — действие убирается.
- Обрезка действия: до 12 слов целиком, дальше — по знаку препинания или перед «with/as/while/and…», висящие «a/the/with/like/slow» отрезаются.
- Память: новый промпт — только долгие факты о пользователе (имя, возраст, город, работа, семья, вкусы, границы, вехи отношений), без эпизодов сцен; фильтр мусора («learning something», действия в сцене), слияние почти одинаковых фактов, не больше 12 intimacy-фактов на чат.
- Имя: одно на чат; заменить может только сам пользователь («my name is / call me»), угаданное имя должно совпасть с именем в профиле; «call me daddy» не имя.
- Записки «вернись» бесплатным: пишутся её голосом из памяти (имя, последняя тема), без откровенного, не повторяют прошлые; при любой ошибке — прежние шаблоны. Частота и лимиты не менялись.
- Админка → Chat Insights → «Chat quality»: повторы, отказы, фальшивые фото, переписанные откровенные ответы, повторы и обрывы действий, факты на чат, чаты без имени (`/api/admin/chat-quality`). Исходная неделя на проде: 1429 ответов, 33 отказа, 34 повтора действия, 6 обрывов, 2 фальшивых фото, 132 переписывания, 13 фактов на чат, 17 из 28 длинных чатов без имени.

## Карточка #809 — медиа, голос, почта (05.12.2026, lovetta-media)
- Фото: fal проверяет сам ТЕКСТ запроса на любой модели (422 на откровенные слова, даже с выключенным safety checker) — старая цепочка слала ту же фразу в Kontext (чёрный кадр) и лишь потом пробовала скромное селфи. Теперь: тот же PuLID, сцена без откровенных слов (`softenImagePrompt`), затем скромное селфи; Kontext только если PuLID лежит. Уровни контента не тронуты. Все вызовы fal с таймаутами.
- Каждый запрос медиа кончается фото/видео либо ошибкой + её репликой: общий срок 8 мин (фото) / 14 мин (видео), сторож каждые 10 минут закрывает «висящие» (рестарт посреди генерации), миграция v73 закрыла старые (одна с 10.07). Медиа на паузе по месячному бюджету (27 случаев за 14 дней без единого слова) — теперь её реплика и media_error=media_blocked.
- Видео сверх 1/день приходит фото с репликой «видео завтра»; отказ видео-сервиса — «видео не вышло, вот фото». Клиент показывает реплику сразу, а не крутит загрузку 5 минут.
- Обещание без тега («Uploading the first one—right now») — настоящий запрос фото с обычными лимитами; если медиа заблокировано, фраза-обещание вырезается (вместо «I want you to imagine this»).
- Голос: отказ fal 422 → повтор без откровенных предложений и *действий*.
- Почта: вебхук отказов Resend был выключен (секрет не совпадал) — секрет в env исправлен, вебхук включён; отчёты MAILER-DAEMON выключают адрес сами и больше не пересылаются владельцу; ошибка «suppressed» тоже; sendEmail не пишет выключенным адресам; миграция выключила 190 адресов с жёстким отказом. Просроченная ссылка подтверждения — страница «ссылка устарела» с кнопкой «прислать новую».
- Попутно: request-media падал при media_blocked (присваивание в const parsed); реплики сбоев скрываются от модели по точному списку (старая регулярка пропускала часть).
- Не сделано: свой домен для медиа — lovetta.ai на DNS Namecheap, а не Cloudflare, и нет токена Cloudflare на аккаунт R2.
## Карточка #809 — деньги: учёт, сильнее paywall, удержание (05.12.2026, lovetta-money)
- Учёт: billing_events теперь хранят пользователя, магазин, товар, план, sandbox/production, цену в USD и в валюте покупателя, долю магазина, страну, причину отмены (миграция v74). У subscriptions — store, product_id, purchased_at, cancelled_at; store заполнен по устройству регистрации, кнопка «Refresh stores from RevenueCat» в админке уточняет по данным RevenueCat.
- Клиентские события воронки: paywall_shown (surface, variant, есть ли девушка), paywall_cta_tap, purchase_started, purchase_failed (код и причина), purchase_cancelled, purchase_succeeded, restore_tapped, paywall_voice_played; платформу ставит сервер.
- Админка: вкладка Money — воронка signup → paywall → кнопка → окно магазина → оплата по платформам и странам (7/30/90 дн), выручка по месяцам из billing_events, события магазина по месяцам, отключения автопродления в тот же день, заметки девушек и их результат, ошибки покупок.
- Paywall (жёсткий, без бесплатных сообщений): сверху её видео/фото, «online», первая фраза ему и кнопка «Hear her voice» (demo_audio шаблона); заголовок «<Имя> is waiting for you». Цена, срок, Terms/Privacy, Restore, Support/Account/Sign out — как были.
- Удержание (retention.js, каждые 30 мин, выключатель retention_touches_enabled): после отключения автопродления (UNSUBSCRIBE) через ~3 ч днём — одна тёплая записка в её голосе без денег/скидок; на 2-й день после покупки, если он ещё не писал, — «как мы?». Учитывают отключённые проактивные и лимит 3 в сутки; push + письмо как у проактивных. Возврат автопродления снимает записку.
- Тесты: api 58 (новый e2e/money.test.js), ui 48.

## #809 — paywall на низких экранах (05.12.2026, vasily-agent-524)
- После «её» блока на paywall кнопка Subscribe на iPhone SE (667 px) уходила под сгиб. На экранах ниже 740 px блок девушки ниже, подзаголовок скрыт, отступы меньше.
- #68/#973 — lovetta: JWT-секреты заменены на уникальные 13.12.2026, бэкап env на боксе

## #1295/#1296 — разбор чатов и картинок 08–22.12 (22.12.2026, vasily-agent-985)
- Фото отклонялись (37% просьб): приписка «no nudity, at most lingerie or swimwear» сама вызывала 422 у генератора (A/B на боевом: старая — отказ, «tastefully dressed» — фото). Запасной вариант — портрет девушки.
- Явное намерение навредить себе — фиксированный ответ с телефонами помощи, без фото и сцены (`server/src/crisis.js`).
- Созданные девушки все получали 18 лет (приложение не шлёт возраст) — берётся из портрета; миграция v75 (копия — backup_companion_age_v75).
- Открытое — карточка #1297.

## #1308 — лимит фото платящим и просьба о подарке (23.12.2026, vasily-agent-985)
PR #71, #72, в бою. `tip_request_threshold_usd` = 4; при превышении девушка просит подарок. Ежедневный разбор — регулярное #78.

## #1318 — письма девушки давно не заходившим и переписка по почте (23.12.2026, vasily-agent-985)
PR #73, в бою. Переписка и письмо «вернись» работают (проверено ящиком KeyID); в письме теперь ссылка в чат, автоответчикам не отвечаем,
не больше 10 ответов в сутки. Открытые решения владельца: кому ещё слать «вернись», писать ли девушке платящим первой
(`proactive_messages_enabled` выключено), отвечать ли по почте без подписки. Рассылка почты в соседние приложения — #1322.

## #1342 — отбитые письма и расширение «вернись» (23.12.2026, vasily-agent-985)
За 30 дней 24 из 31 отбоя — письма подтверждения при регистрации по email (~95 % таких регистраций пустые). Письмо подтверждения теперь уходит
после первого сообщения девушке или оплаты (`server/src/verify-later.js`, миграция v77). Девушка пишет на 3-й, 7-й и 14-й день всем, кто ей
писал, включая платящих; письмом — только на подтверждённый адрес; при ≥3 и >2 % отбоев письма встают сами. Ежедневные «доброе утро» выключены.

#1342, первая рассылка: 3 из 21 отбились — все скрытые адреса Apple. Писем «вернись» на `privaterelay.appleid.com` больше нет.

## Ежедневный разбор 23.12.2026 (vasily-agent-1012)
- #1376 (PR #78): при выключенных действиях не пропадают выделенные слова (*no*, *within the*).
- #1377 (PR #79): «a little spoon / game / tease» больше не получают отказ «про детей».
- #1297 (PR #80): строка про камеру на языке игрока, губы/ключица не каждый ход, в запросе фото «exactly one woman» вместо «no other people».
- Письма за 7 дней: отправлено 1091, отбито 17 (1,56 %), жалоб 0; «win-back letters paused» нет. Тестовые прогоны с сервера агентов (curl, IP Hetzner) в чатах прода — не настоящие люди.

## #1358 — чат на Qwen4-Max (23.12.2026)
Сравнил 4 модели на реальных диалогах; владелец выбрал Qwen4-Max для всех (миграция v78). Сбой или пустой ответ Qwen4 — ответ пишет прежняя Qwen3-235B (server/src/ai.js). Qwen4 зовётся с reasoning off; для Qwen3 этот параметр ломает вывод на DeepInfra. Память, сцены, проактивные и чаевые — прежняя модель. Заодно: фильтр отказов ловит «I can't write that scene».

## #1382 — ответ в чате быстрее (23.12.2026)
Повторённое действие в начале ответа больше не заставляет писать весь ответ заново — оно просто убирается (needsRewrite, chat-intelligence.js). Переписывается только ответ, почти дословно повторяющий прежний, или состоящий из одного действия.

## #1457 — записки от неё не выдумывают прошлое (24.12.2026)
При пустой памяти записки «вернись», после отключения автопродления и 2-го дня не упоминают событий и имени, пишутся на языке его последних сообщений (groundingRules в proactive.js). Найдено аудитом #1455.

## #1459 — оплата и вход после неё (24.12.2026)
Restore без покупок сразу отвечает «No previous purchase found»; покупка всегда на своей учётке (logIn перед покупкой); событие магазина, упавшее при обработке, не теряется; предупреждение о подписке при удалении аккаунта; Lily готова у всех новичков (v79). #1457: при пустой памяти записки — без характера и выдумок.

## #1465 — оплаты не теряются, записки без выдумок (24.12.2026)
Событие магазина помечается обработанным только после успеха (applied_at, v80); сбой — тревога на трекер и повтор; раз в час billing-guard перечитывает покупателей без доступа и пропавшие продления; TRANSFER обрабатывается; оплативший всегда получает девушку. Записки «вернись» — одна строгая подсказка без характера и предыстории.

## #1476 — первый вечер (24.12.2026)
Она ведёт его историю, спрашивает о нём, отвечает на его языке, не торгуется вместо отказа; фото с деталями просьбы, замена — с честной строкой; приветствие от неё сразу после оплаты и переход в чат; откровенное на уровнях магазинов ловится и по оценке/словам; лимит фото платящим $8 (v81).

## #1477 — причина вернуться (24.12.2026)
Платящим — одна записка утром (8–11 по его времени) с фото: спрашивает о том, что он сам написал вчера (цитата проверяется, второй проход отсеивает выдумки, интимное не цитируется), иначе просто «доброе утро»; молчит 6–14 дней — раз в 3 дня, 15–30 — раз в неделю, дальше не пишет; вместо неё бесплатная рассылка «вернись» платящим не идёт. Фото дня в чате, «что она о тебе помнит» с удалением, уровни отношений по дням общения, подарок на 30-й день продлившимся (новый образ и видео, первые 75 дней), её просьба о уведомлениях после третьего ответа и после покупки (iOS). Всё в `server/src/engagement.js`; выключатели `morning_note_enabled`, `anniversary_gift_enabled`. Android-уведомлений нет: нужен проект Firebase.

## #1477 — push в Android (24.12.2026)
Проект Firebase `lovetta-app` (Spark, v@selectic.ai, без Analytics и Gemini), `google-services.json` в репозитории, сервер `push-fcm.js` + `fcm_subscriptions`, приложение помечает себя `lovetta-fcm` (старые сборки без Firebase не регистрируются). Отправка ждёт ключа `FCM_SERVICE_ACCOUNT_B64` в secrets: создание ключа запрещено политикой организации selectic.ai (iam.disableServiceAccountKeyCreation).

## 24.12.2026 — удержание, этапы 3–4 (tracker #1478) и согласие ИИ (tracker #1482)

- Перед уходом в магазин по «Manage Subscription» — экран «что остаётся с ней» и причина (события `cancel_*`), PR #95.
- Google Play: предложение при отмене `retention-half-month` (второй месяц за полцены, monthly) ACTIVE, `scripts/play-products.js`.
- App Store: retention offer `lv_retention_half_1m` и сообщение с картинкой собраны (version 9f97f1e5-297b-4860-b0aa-cd200b7637db),
  НЕ отправлены на проверку: в App Privacy «User Content» отмечен Not Linked — поправить в веб-кабинете.
- Админка Money: возврат на 2-й и 7-й день, автопродление на 7-й, продления по неделям, причины; sandbox не считается.
- После конца подписки — одна простая записка от неё через сутки (без предложений), PR #103.
- Согласие на передачу данных ИИ с именами поставщиков, «Not now», отзыв в Profile; сервер без согласия не зовёт ИИ (PR #99, #101).
  Материковый Китай снят с продажи.

## #1495, #1478 (24.12.2026)
- Экран согласия ИИ видят только новые пользователи (и те, кто нажал Not now); согласие при регистрации до 05:57 UTC 24.12 считается (PR #106).
- App Privacy Lovetta исправлена; сообщение при отмене подписки отправлено Apple на проверку.

## 24.12.2026 — Android-push включён (tracker #1477)

- Ключ отправки: сервисный аккаунт `fcm-sender@lovetta-app`, роль только `cloudmessaging.messages.create`; лежит в `secrets/lovetta.env` на коробке как `FCM_SERVICE_ACCOUNT_B64`, других копий нет.
- Политика организации по-прежнему запрещает новые ключи; для замены ключа нужно временное исключение на проекте `lovetta-app` и согласие владельца.
- Проверено на Pixel 2: уведомление с боевого сервера пришло, нажатие открывает приложение.

## #1502, #1511 (24.12.2026)
- Политика приватности переписана по факту; чат идёт только хостам без сбора данных (PR #109, #110).
- Удаление аккаунта стирает переписку, подруг и файлы (server/src/erase.js); у ранее удалённых стёрто (PR #112, #113).
- Ночная копия базы: scripts/backup.sh на коробке, 04:30 UTC, 14 копий.

## #1515, #1519 (24.12.2026)
- Фото и видео не удаляются никогда (общая библиотека). Чистка #1511 стёрла файлы; 433 библиотечных и 28 из переписок не восстановлены.
- Удалённый аккаунт обезличивается (server/src/erase.js); стёртая переписка возвращена (557 бесед, 20257 сообщений) и обезличена (PR #116, #117).

## Ежедневный разбор 24.12.2026 — #1543 (vasily-agent-1012)
- Слова «move / dance» в обычной фразе больше не считаются просьбой о видео; непрошеный ролик сразу после другого заменяется фото (три ролика за 70 с).
- Очистка тестовой базы теперь удаляет `companion_media` — остатки прошлого прогона ломали миграцию v89 в тестах.
- Письма lovetta.ai за 7 дней: 1078, отбито 14 (1,3 %), жалоб 0; девушки — 320, отбито 4 (все скрытые адреса Apple); «win-back letters paused» нет.

## 24.12.2026 — Новый год и присылания (tracker #1529, #1530)
- Праздники: `server/src/holidays.js` (календарь; новый праздник — только после образцов и «да» владельца), фото один раз на лицо, выдаются при заходе и платящим днём; переключатели в app_settings `holiday_prepare_enabled`, `holiday_live`, `holiday_mail_live`, `media_drops_enabled`.
- Присылания без просьбы и первый платный день: `server/src/drops.js`, только из библиотеки.
- Письмо: `server/src/holiday-mail.js`, 60 в час. Разметка библиотеки: `server/tools/label-library.js`.
- Бесплатного доступа больше нет (владелец: все платящие): `hard_paywall_cutover_at` = 2000-01-01.

## 24.12.2026 — включено на бою (#1529, #1530)
- Праздничных фото 137 (46 лиц); два аниме-лица не включены — выглядят молодо.
- Разметка библиотеки: уровень 9 («не слать») у ~330 записей из модели и проверок и у 393 записей без файла. Без файла оказались 333 фото и 55 видео из тех 676, что добрал #1525: это файлы, стёртые при чистке #1511, ссылки на них вернулись вместе с перепиской.
- Включены `holiday_prepare_enabled`, `holiday_live`, `holiday_mail_live`, `media_drops_enabled`.

## Карточка #1574: «мы это исправили» (#1579), 25.12.2026
`POST /api/support-open` (открыть чат / число непрочитанных и lastSeenAt), ответ поддержки виден плашкой на главном и приходит пушем. Раздел «Где искать задетых» в CLAUDE.md. Проверено тестом `e2e/support-open.test.js` и на стенде.

## #1587 — версия iOS 1.2 и Android 1.1 (5), 25.12.2026
- iOS 1.2 (10) отправлена в App Review (выйдет сама после одобрения); Android 1.1 (5) отправлена в production, листинг и 5 новых снимков обновлены.
- В версии: фото в уведомлении, окно оценки, вход Google на Android, ссылки из писем открывают чат (#1577).
- Найдено и исправлено: web-сборка не включала @capacitor/app (`external` в vite.config) — ссылки и нажатие на уведомление в приложениях молча не работали. Сторож: e2e/bundle.test.js.
- Снимки для магазинов: снимаются со стенда (не праздничные).
- Тестовый APK, подписанный upload-ключом, входит через Google (отдельный OAuth-клиент «Android (upload key, test builds)»).

## #1639 — единая проверка каждой картинки и видео
`server/src/media-check.js` (чёрный кадр + модель: посторонние, срезанное лицо, брак, возраст, откровенность) и `media-gate.js` (вердикт в `media_checks`): новое проверяется при создании, готовое — перед первым показом, аватары и праздничное — фоном. Не прошло или не проверилось — не показывается; ничего не удаляется (уровень 9). Перепроверка старой библиотеки — настройка `media_check_backfill` (по умолчанию выкл., платно).
- #1639 (добавка): непрошедшие ролики не играются, праздничные фото с людьми делаются заново, аниме-шаблон с детским лицом выключен.
- #1639: библиотеку (3909 файлов) разово пересмотрели помощники по подписке; скрыто всё с браком и лица младше 20 (из выбора убраны). Ждёт: взрослые портреты взамен.
- #1639: 18 лиц переделаны по подписке ChatGPT (взрослые, без прохожих), миграция v94; из выбора ничего не выпало.

## Ежедневный разбор 25.12.2026 — #1543, #1664, #1665, #1666 (vasily-agent-1012)
- #1543 (PR #143, по замечаниям проверяющего): отказ и похвала («no more videos», «love your videos») не просят видео; повтор ролика проверяется и после обещания без тега.
- #1664 (PR #144): новогодние письма выбирали дневной лимит Mailjet (400 на все приложения), непринятые считались отправленными. Теперь 8 в час, отклонённое уходит позже; 375 отметок возвращены (копия — bak_media_drops_1664, можно удалить после 01.01).
- #1665 (PR #145): подписи из библиотеки и ответ на кнопку фото — на языке игрока.
- #1666 (PR #146): генерация новогоднего фото, не прошедшая проверку, не повторяется больше двух раз на лицо и сцену.
- Письма за 7 дней: отбой около 1 %, жалоб нет, «win-back letters paused» нет. Покупки идут (5 за сутки).
- Запускать `ai.test.js` одним проектом (`--project=…`): два проекта на одной базе дают ложные падения.
- #1668 (PR #148): аниме-девушкам фото рисует kontext (PuLID рисовал другую, реалистичную — проверка отклоняла всё). Отказы проверки не были ложными.

## #1672 — голоса
Прослушаны все 18: Spark, Fizz, Honey, Blossom, Fairy звучали младше 18 — им даны другие голоса; громкость выровнена (`evenLoudness`), примеры и приветствия перезаписаны.

## 25.12.2026 — пределы платной генерации (tracker #1731)
- Отклонённые и потерянные картинки, ролики и голос раньше не попадали ни в один учёт, поэтому их не видел ни один предел. Теперь каждый вызов пишется в `generation_spend` (`server/src/spend.js`).
- Пределы за 24 часа: всего $15 (`generation_daily_limit_usd`), фоновая работа $3 (`generation_background_limit_usd`), одна девушка — стоп после 9 отказов; тревога в трекер от $1 впустую. При неработающей проверке фото фон стоит.
- Реплика, которую дважды не удалось озвучить, час не заказывается снова.
- У соседей: Negotiate #1732, Mystery Lab #1733, Amiku #1734 — пауза после неудачной генерации дня (`server/src/retry-pause.js`).

## 26.12.2026 — снимки магазинов в прежнем стиле (#1748)
- Набор из 5 снимков: каталог девушек, чат Emma с селфи, чат Jade, профиль, список чатов. Собирает `scripts/store-shots.js` (нужен стенд), файлы — `web/ios/store/screenshots`, `web/android/play/screenshots`.
- iOS 1.2 снята с проверки, снимки заменены, отправлена заново 26.12 (`scripts/asc-resubmit.js`). В Google Play снимки заменены через `scripts/play-listing.js`.

## 26.12.2026 — четыре персональные страницы в магазинах (#1751)
- Create Your Own, Roleplay and Chat, Selfies and Voice, Anime Girlfriend: по 4 снимка (`scripts/store-shots.js <папка> create|roleplay|selfies|anime`), файлы — `web/ios/store/pages`, `web/android/play/pages`.
- App Store: `scripts/asc-pages.js` (без ключей — подготовить, `--slot` — есть ли место, `--submit` — отправить). Apple держит на проверке не больше двух подач сразу, поэтому страницы ждут места. У Anime нет ключевых слов: «anime» нет в списке версии 1.1.
- Google Play: только через кабинет (API нет), адрес страницы — `&listing=create|roleplay|selfies|anime`. Снимки и обложка с девушками помечены как сделанные ИИ. Отправку держит незаполненная декларация trader status (срок у Google — 01.02.2027), решает владелец.

## Отзывы в магазинах (трекер #1757, 26.12.2026)
- В приложении нет своего окна со звёздами (Apple 5.6.1): просит оценить только системное окно магазина, в профиле — «Rate us on …». Системное окно заработает с первой сборки, где есть плагин `in-app-review`.
- Письмо в поддержку с номером `R-<N>` из публичного ответа на отзыв на стол поддержки кладёт сам трекер (почта доменов приложений приходит и к нему), в приложении для этого кода нет.

## 2026-12-26 — Окно оценки магазина только довольному (трекер #1761)
Зовём после её ответа: он сам написал 5+ сообщений за этот визит (без фото — 15+), всего 10+, в ответ пришло фото. Просьба о подарке, ошибка, предложение плана или кризисный ответ — не зовём. Не чаще раза в 90 дней, не при открытии экрана, не пока он печатает. Код — `web/src/lib/review.js`, тест — `e2e/review-window.test.js`.

## 2026-12-26 — О подписке говорим до регистрации (трекер #1767)
Строка «Subscription required» с ценами магазина на приветственном экране и обоих шагах регистрации; в вебе — доллары, в приложении без ответа магазина — без цены. Показывается, пока включён `hard_paywall_enabled` (`subscriptionRequired` в `/api/app-config`). То же в коротком описании Google Play.

## 2026-12-26 — A/B-тест «три сообщения с селфи до оплаты» (трекер #1772)
Новые люди делятся пополам: `paywall` — оплата сразу после регистрации, как было; `taste` — сразу чат с назначенной девушкой, 3 своих сообщения, селфи из библиотеки с 1-м и 3-м ответом (и по просьбе), потом оплата. Только скромные фото (уровень 0) в обоих магазинах; ей в промпт передаются теги снимка, чтобы слова совпадали с фото. Ничего не генерируется; голос — по нажатию «play» (≈1 цент, #1776), пока она говорит, оплата не открывается; автоголос, диктовка, «next» и фото-кнопка в этой половине скрыты. Код — `server/src/taste.js`, таблица `taste_test`.
Настройки: `taste_enabled` — `false` никто / `"test"` только `conativer+…` / `true` все новые; `taste_pct` — доля половины taste. Цифры — `scripts/taste-report.js` (команда в шапке). Включается для людей после одобрения iOS 1.2.
Попутно: снимок, которому первая проверка (`media-gate`) подняла уровень, всё равно уходил — предел магазина теперь сверяется и после проверки (сюрпризы, фото за подарок, повтор из библиотеки).

## Ежедневный разбор 26.12.2026 — #1801 (vasily-agent-1012)
- Письмо на ящик, которого нет (шлюз: `no-mailbox`), пробуется один раз, а не каждый час; адрес не отключается — код входа на сомнительный ящик по-прежнему уходит.
- Приветствие между звёздочками («*Good morning, sunshine.*») остаётся репликой, а не действием.
- Письма lovetta.ai за 7 дней: 1522 отправлено, отбито 10 по Amazon (0,7 %), у Mailjet 2 на 777 по всем приложениям, жалоб 0; девушки — 3 отбоя, все скрытые адреса Apple. У писем через Mailjet в `data/events` статусов нет — их сводка в `data/mailjet-events.json`.
- Открыто (решает владелец): «Mature content» — пока строки в `user_preferences` нет, действует уровень площадки (1), а любая запись настроек (уведомления, письмо) создаёт строку с `explicit_content = false`, и уровень молча падает до 0 посреди разговора.

## 26.12.2026 — «Mature content» включён, пока человек сам не выключит (#1802)
- Решение владельца: средний уровень (1) по умолчанию, понизить может сам человек; рекламу Google больше не учитываем.
- Было: любая запись настроек создавала строку с `explicit_content = false`, уровень падал до 0. Теперь `NULL` = не трогал = уровень площадки (миграция v99, прежние значения — `bak_explicit_content_1802`).
- Где площадка разрешает только уровень 0 (Google Play), переключателя в профиле нет (`mature_available`).

## Извинение за «Mature content» и подарочный месяц (#1809, 26.12.2026)
- `server/src/apology-mail.js` + `scripts/apology-1809.js`: одно письмо на человека (`apology_letters`). Первая партия — кто заходил за 90 дней, адрес подтверждён, без скрытых адресов Apple и без Android. Остальным не слать, пока владелец не решит по итогу (`report`).
- `server/src/renewal-gifts.js`: обещанный месяц — Apple сдвигает следующее списание (App Store Server API, extend), когда человек сам включил автопродление. Раз в 10 минут, не больше одного раза на человека; неясный ответ — тревога, без повтора. Ключ — `APPSTORE_IAP_*` в `secrets/lovetta.env`.

## Карточка #1822 — письма новичку не приходят парой (26.12.2026)
Часовые рассылки шли одновременно, и через сутки после регистрации приходили сразу два письма. Теперь они идут по очереди, а письмо «без подписки» — не раньше 12 часов после предыдущего. Тест `e2e/letters-apart.test.js`.

## Ежедневный разбор 27.12.2026 — #1873, поправка #1665 (vasily-agent-1012)
- Отказ модели («I can't roleplay…») больше не попадает в первую реплику, сцену, её сообщения первой и письма: шаблоны в `REFUSAL_PATTERNS`, при отказе — обычное приветствие. За 60 дней задет один человек.
- Ответ на кнопку фото и продолжение без его сообщения выходят на языке беседы: если перевод вернулся английским — второй, более жёсткий запрос (`localizeLine`).
- Подпись снимка из библиотеки не выдаётся за её слова; «Want to see that instead?» не ставится под уже присланным фото.
- Письма за 7 дней: 1775 отправлено, отбоев 11 (0,6 %; Amazon 1,3 %), жалоб 0, письма девушек — 3 отбоя на 1107; «win-back letters paused» нет.

## 27.12.2026 — #1894 (tracker #1893): отписка в письмах извинений
`letter()` в `apology-mail.js` ставит `List-Unsubscribe`: рассылка идёт через Mailjet, служебные письма — через Amazon.

## Карточка #1863 — цепляемся за каждого пользователя (27.12.2026, vasily-agent-1201)

Разбор 5 дней: 281 регистрация, 311 показов тарифов, 46 нажатий «купить», 2 покупки; 15 отмен с 05.12, из них 5 в первый час.

- **Журнал каждого шага** (`web/src/lib/track.js` → `POST /api/user/events`): экраны, витрина и фильтры, тарифы, Restore, показ фото/видео,
  голос (нажал / заиграл / сбой с причиной), уход и возврат. Тексты сообщений не пишутся.
- **Админка → Users:** «шаги» каждого человека одной лентой и «Last steps before cancelling» — последние шаги перед отключением
  автопродления. Сбой у платящего — сигнал (`payer-trouble.js`).
- **Выбор девушки до оплаты:** лицо, имя, характер, голос; пропустил — Лили. Включены фильтры кожи и возраста, 13 меток внешности
  исправлены по самим фото (миграция v102).
- **Фото:** описание собирается из его просьбы (`photo-request.js`), запрещённое заменяется ближайшим разрешённым, непрошеные не идут подряд.
- **Разговор:** ответ «вне роли» не доходит, имя второй раз не спрашивает, общих воспоминаний не выдумывает.
- **Тарифы:** Restore — ссылка с понятным ответом, ошибки без технических слов, на низком экране слова не закрывают лицо.
- **Голос:** файл, который не заиграл, по следующему нажатию запрашивается заново.

## #1863 (часть 2) — прогон настоящих переписок целиком (27.12.2026)
Переписки двух людей (покупатель iOS, пробный Android) повторены их же словами на стенде, тексты настоящие, часть кадров настоящие. Починено:
одежда на снимке совпадает со словами; имя запоминается с первого ответа и не спрашивается следующей девушкой; служебный тег фото не виден
в чате, приветствии и письмах; ответы «вне роли» ловятся и пишутся заново (отказ из-за возраста не переписывается); слишком смелая сцена
не уходит генератору дословно; «Skip» убран с последнего шага создания девушки.

## #1863 (часть 3) — проверка в бою (27.12.2026)
На «пришли голосовое» девушка отвечала «не могу», хотя под каждым её сообщением есть кнопка воспроизведения: теперь зовёт нажать play
(`voice-request.js`). Снимок из библиотеки берётся, только если место совпадает со словами, а праздничный — если праздник просили
(`withPlace`, `sceneFits` в `photo-request.js`).

## Карточка #1937 — ежедневный разбор за 27.12.2026 (vasily-agent-1217)
- **Приложение, открытое во время выкладки:** части, которые грузятся позже (покупка, вход Apple, уведомления), после выкладки пропадали с
  сервера, и нажатия не срабатывали. Теперь на пропавший файл сервер отвечает 404 (`/my/assets/*`), а приложение само берёт новую
  версию — не чаще раза в минуту (`web/src/lib/outdated.js`, проверка `e2e/outdated.test.js`).
- **Готовые реплики на языке человека:** о себе она говорит в женском роде, к мужчине обращается в мужском; итальянский, нидерландский и
  польский без особых букв тоже узнаются (`localizeLine`, `FOREIGN_WORDS_RE`). Настоящая модель: было 34 ошибки из 160, стало 0 из 180.
- Ожидание в `ai.test.js` о повторном показе фото приведено к правилу «место совпадает со словами» (#1863): бассейн — не пляж.
- Там же (вторая часть): перевод без случайности (температура 0), слово с чужими буквами («Naрядziłam», иероглифы) переспрашивается и не
  уходит человеку, действие «кусает губу» больше не приходит наполовину английским.
- Поправка проверяющего (28.12.2026): на нидерландское сообщение приходил французский, на датское — английский. Из указания переводчику убраны
  слова-примеры чужих языков, он сначала называет язык сообщения; список слов-примет расширен (немецкий, датский, норвежский, шведский,
  румынский, турецкий и др. без особых букв). Настоящая модель, 16 языков: 72 из 72 и 100 реплик на своём языке; английские сообщения не трогаются.

## Карточка #1987 — заранее выбран месячный тариф (28.12.2026, vasily-agent-1217)
Решение владельца 27.12. На всех экранах тарифов (iPhone, Android, сайт, повторные окна) сразу выбран месячный; цены и всё остальное прежние.
Магазин получает ровно выбранный тариф (`e2e/default-plan.test.js`). В событии `paywall_shown` теперь есть `default_plan` — по нему делить «до» и «после».
До (30 дней): месячный нажали 116, купили 17; годовой нажали 116, купили 2.

Сравнение «до/после» — `scripts/plan-report.js` (новые, нажавшие, купившие, доход, отключения продления за любой период); отложенная карточка на 11.01.2027.

## Карточки #2065–#2069 — ежедневный разбор за 28.12.2026 (vasily-agent-1217)
- **#2065:** первое видео девушки больше не приходит через секунды после реплики вслед за давним фото: ждёт паузы в разговоре и дневного часа (`drops.js`).
- **#2066:** «именно такой снимок не вышел» пишется только тому, кто просил что-то конкретное, а не под фото-сюрпризом (`media-chat.js`).
- **#2067:** девушка с именем вроде «Sister» не изображает родственницу человека; указание стоит в чате, первых сообщениях, письмах (`familyRoleNote`).
- **#2068:** описание девушки, где она ребёнок, отклоняется при создании, правке и сочинении характера; 11 старых таких скрыты миграцией v103.
- **#2069:** цвет и наряд зависят и от самой девушки: разные девушки не присылают одно и то же жёлтое платье (`photo-request.js`).

### 28.12.2026 — метки фото по целым словам (#2079)
«barefoot» давал метку «bar», «scarf» — «car», «twinkling» — «wink» (около 370 фото библиотеки); по меткам выбирается готовое фото. Словарь исправлен, старые метки сняты миграцией v104.

### 28.12.2026 — фото и видео к месту, волосы как на портрете (#2074, #2075, #2078)
- **#2074:** сюрприз первых дней ждёт подходящего момента: не посреди тяжёлого разговора и не чужой особый кадр.
- **#2075:** праздничные снимки не попадают в обычный подбор и в подарки за чаевые, только если о празднике попросили.
- **#2078:** цвет волос и очки портрета читаются один раз (`portrait_looks`, миграция v105) и дописываются в задание генерации; фото, где яркие волосы стали другими, не проходит проверку (`other_hair`). Старую библиотеку перепроверяет `scripts/recheck-hair.js`; уже полученные людьми фото остаются в чате, файлы не удаляются.

## 28.12.2026 — Тревоги о тратах снимаются сами (#2101)
Раз в полчаса сервер смотрит траты за сутки и шлёт трекеру «ok» по каждой тревоге, условие которой прошло. Раньше поднятая тревога висела вечно.

### 28.12.2026 — девушки с видео первым экраном, закрытие входа (#2091, #2068)
- **#2091:** выбор девушки начинается сразу с сетки: фото, в видимых карточках играет видео (при экономии трафика — только фото); Surprise Me и Be the Creator ниже, Skip остался. Ролики 17 шаблонов облегчены до ~0,6 МБ, у Mei убрана чёрная полоса (миграция v107).
- **#2068:** проверка возраста понимает возраст словами, «16yo», «under 18», русские фразы и не путает с возрастом ребёнка или собаки (`age-guard.js`). `users.blocked_at` закрывает вход и рассылки обратимо: `UPDATE users SET blocked_at = NULL, blocked_reason = NULL WHERE id = …` (миграция v106).

### 28.12.2026 — разбор новичков за день и три поломки из него (#2197, #2198, #2199, #2200, vasily-agent-1290)
- **Разбор:** 38 новых, купил один (отключил продление в тот же день); у 31 дошедшего до оплаты «купить» нажали четверо.
- **#2198:** системная «Назад» на Android больше не ходит по экранам регистрации: в выборе девушки это шаг назад, с оплаты после выбора — к девушкам, с главной — свернуть приложение (`web/src/lib/back-button.js`).
- **#2199:** строка вместо дважды слишком откровенного ответа видит последние реплики и остаётся в той же сцене; отказ модели и откровенное не пропускаются (`buildCompanionBackstopLine`, `age-guard.js`).
- **#2200:** покупки запрещены на устройстве (код 3) — человек видит, где это включить, а не «попробуйте через минуту».

### 28.12.2026 — тест «3 сообщения до оплаты» включён всем, селфи есть у каждого облика (#1772, #2203, vasily-agent-1290)
- `taste_enabled = true` с 29.12 05:30 UTC, не дожидаясь iOS 1.2 (слова владельца «Включай всем»). Цифры — отложенная карточка #1773, 02.02.2027.
- У Hana, Sakura и 31 облика для «своей» девушки было меньше двух скромных селфи: сделано 58 (~$2,47), каждое просмотрено. `scripts/make-selfies.js` — доделать новым обликам: `make <предел $>` → `show` → `ok` / `no`; до «ok» снимок людям не уходит.
- Попросил фото, а его нет — она легко говорит об этом, а не делает вид, что прислала (`taste.js`, `chat-api.js`).

### 29.12.2026 — разбор разговоров и новичков за день (#2236, #2237, #2238; доделано по #2203, #2067, #2079, #1863, #2091; vasily-agent-1217)
- **#2236:** в тесте «3 сообщения» кнопка Skip вела сразу к оплате вместо чата; четвёртое сообщение пропадало. Теперь Skip ведёт в чат, а текст остаётся в поле, когда открываются тарифы (`PaywallGate.jsx`, `ChatPage.jsx`).
- **#2237:** на жалобу «всё время уводишь» девушка на магазинных сборках обещала то, чего приложение не даёт. Теперь честно и тепло говорит о пределе (`complaintRules`, `promisesTooMuch`, `honestLine` в `content-levels.js`); сам уровень содержания прежний.
- **#2238:** сообщение, отправленное в минуту выкладки (502/503), уходит само повторно, до 6 попыток (`useChat.js`).
- **#2203:** просьба о фото понимается и на других языках; если в ответе она делает вид, что прислала, уходит настоящее селфи или честная строка (`taste.js`).
- **#2067:** первые слова девушки, описанной как родственница, тоже без семейной роли на магазинных сборках (`companion-api.js`).
- **#2079, #1863:** остатки ложных меток сняты (миграция v108); фото, вышедшее скромнее просьбы, хранится под тем, что на нём есть.
- **#2091:** у ролика Луны убран край с прохожими (миграция v109).

### 29.12.2026 — «ты ИИ?», предел на экране оплаты Android, ролик Ханы (#2273, #2274, #2275, vasily-agent-1217; «ок» владельца в беседе 1249)
- **#2273:** на серьёзный вопрос девушка говорит, что она ИИ: чат, письма, все уровни и языки. Правило — `server/src/honesty.js` (идёт в каждый ответ через `buildContentPrompt`), там же проверка ответа и готовая честная строка. Указание называться настоящей убрано; «I'm an AI» больше не считается отказом (`age-guard.js`).
- **#2274:** на Android экран оплаты до покупки говорит: романтика и поцелуи есть, откровенных сцен и фото нет. Сравнение — `scripts/paywall-note-report.js`; до (15–28.12): увидели 156, нажали 36, купил 1, он же отключил продление в первые три дня.
- **#2275:** у Ханы новый ролик со взрослого портрета (миграция v110), $0,35. Старые ролики, где она похожа на ребёнка, не показываются.

### 29.12.2026 — готовая реплика на языке человека и после коротких фраз (#1942, apps-worker)
- Язык определяется в три шага (`hisLanguage` в `media-chat.js`): явные признаки в самом сообщении → прежние сообщения этой беседы → один короткий вопрос модели. Явно английское никуда не уходит; модель не ответила или не уверена — реплика остаётся английской. Язык от модели прямо называется переводчику.
- На 3658 сообщениях за 30 дней вопрос модели понадобился бы 153 раза.

### 29.12.2026 — приветствие на чужом языке больше не имя (#2286, apps-worker)
- Одна проверка «это не имя» на все пути — `server/src/not-a-name.js` (`notAName`): приветствия, да/нет, спасибо, названия языков примерно на 30 языках, без учёта ударений, огласовок и растянутых букв. Слово, которое бывает и именем (Ola, Salam), считается именем, только когда человек сам так представился.
- Имя в памяти беседы узнаётся и не латиницей (`NAME_FACT_RE`, `isFactName`).

### 29.12.2026 — «пришли сандалии / носки / пальчики»: на фото то, о чём просили (#2087, apps-worker)
- `server/src/photo-thing.js`: просьбы без слова «фото» («send your feet», «can I see your…», «those boots», «send nudes»), сцена, где видны и лицо, и названная вещь, и подсказка девушке, что на ней надето.
- На стуле кадр обрывался у колен; низкая ступенька, высокий кадр и подвёрнутые джинсы дают ступни целиком (8 из 8 на настоящей модели), с голыми коленями генератор иногда отдавал чёрный кадр.
- Готовый снимок проверяется вопросом «видна ли вещь» (`sees` / `gate.shows`); нет — одна съёмка заново, потом лучший кадр с честной фразой. Фото из запаса — только с этой вещью.

## #1577, #1639, #1478 (29.12.2026)
- Все письма ведут на `/my/chat/…` (`open`, `plans`, `account` — `web/src/lib/app-links.js`): приложения перехватывают только этот путь. Новое письмо со ссылкой в приложение — через `appPage()` в `email.js`.
- В истории чата не показываются чёрные и пропавшие файлы: 212 и 366 записаны в `media_checks`, сами файлы и сообщения на месте.
- Apple одобрила сообщение при отмене подписки; скидка — на месячной. То же заказано другим проектам (агенты 1312–1323).

## #1587 — отказ Apple по iOS 1.2 (30.12.2026)
- Guideline 1.1: «roleplay» в ключевых словах магазина. Слово убрано из ключевых слов, подписей снимков, персональной страницы (теперь «Stories and Chat») и строки в Profile.
- Четыре персональные страницы сняты с проверки; вернуть после одобрения 1.2 — ключевые слова страниц берутся только из одобренной версии.

## #2397 — одежда на фото: переключатели вместо одной цифры (30.12.2026)
`server/src/wardrobe.js`: обычная / короткое / купальник / бельё / нагота, отдельно для iPhone, Android и сайта (настройки `photo_<вид>_<платформа>`,
админка → Settings). Нагота закрыта в коде. Вид одежды хранится у файла (`companion_media.outfit`, `media_checks.outfit`), новый файл,
который смелее разрешённого, остаётся в библиотеке, но не отправляется. Попутно: рисованные портреты, записанные как «realistic», рисует модель,
сохраняющая рисунок (фото с их лица выходили детскими), такие файлы сняты с показа.

## #2323 — список пользователей в админке снова открывается (30.12.2026, apps-worker)
- `GET /api/admin/users` сначала берёт людей страницы, потом считает по ним источник, подписку, девушек и сообщения (раньше — по всем 7955, дольше 40 с). Индекс `visitors(ip_address, created_at)` — миграция v112.

## Разбор 30.12.2026 — #2612, #2613, #2614, #2615, #2067
- #2612: просит показать себя без слова «фото» («в полный рост, белая юбка», «можно посмотреть?») — маленькая модель делит его слова на фото / сцена / разговор
  (`taste.js asksForPhoto`), и фото действительно уходит с ответом; одежда из прежних просьб сохраняется (`sameLookAsk`).
- #2613: «назад» из чата после «Skip» ведёт к выбору девушек, а не к оплате; если он уже писал и сообщения остались, тарифы закрываются обратно в чат.
- #2614: кнопка «ещё» продолжает разговор, а не упрекает в молчании; подпись «вот платье» без фото убирается; приписка под похожим фото — раз в сутки;
  в пробных сообщениях на «бесплатно?» — честный ответ, видео не обещается.
- #2615: просьба о фото хранится в `messages.media_request` (v113), после перезапуска сервера фото доснимается; экраны ждут сервер при 502.
- #2067: первая фраза на iPhone не играет родственницу (раньше iPhone считался вебом), слова проверяются.

## #2629 — цены в валюте магазина (30.12.2026, apps-worker)
- Цена годового плана за месяц — строка магазина (`pricePerMonthString`) или счёт в его валюте (`monthOfYear` в `web/src/lib/revenuecat.js`); валюта не названа — суммы нет.
- Длинная местная цена: шрифт меньше на обеих карточках тарифа, подарки — по два в ряд (`tipColumns`). Проверка — `e2e/store-price.test.js`, 360 точек.

## #2510 — уведомление кончается целым словом (30.12.2026, apps-worker)
- `brief(text, max)` в `server/src/push.js`: короткое как есть, длинное — до целого слова и «…»; текст без пробелов режется по длине, смайлик не рвётся.
  Стоит во всех семи местах, где уведомление укорачивается. Новое уведомление с длинным текстом — через `brief()`.

## #2581 — обещаем только то, что есть (30.12.2026, apps-worker)
- Безлимитны сообщения; у новых фото и видео дневной предел; девушек до 10. Так написано на странице помощи, в профиле, на экране тарифов и в `llms.txt`.
- Удаление аккаунта: почта, вход, личное и память стираются, переписка остаётся без имени; подписку отменяют в магазине. Новый текст о фото и удалении — в этих же словах.

## 31.12.2026 — Журнал шагов не теряет последние шаги (трекер #2772)
- `web/src/lib/track.js`: пачка уходит с `keepalive` (страницу закрыли — запрос доходит); нет связи или сервер обновляется (502–504) — шаги остаются в очереди
  и уходят со следующим шагом со своим временем; шаг помнит, чей он, — после смены аккаунта чужому не попадёт.
- Тесты: `e2e/journal-leave.test.js` (уход во время отправки, сбой связи, смена аккаунта).

### Озвучка без системного плеера на iPhone (31.12.2026, трекер #2860)
- Голос девушки (чат по кнопке и сам, экран оплаты, выбор девушки, примеры голосов) играет `web/src/lib/sound.js` через Web Audio, а не `<audio>`: тот iPhone и Chrome на Android
  показывали как музыку, с плеером и адресом. Новый звук — только через `playAudio()` из `audioManager.js`, без `new Audio()`.
- Записи код читает через свой сервер, `/api/voice-file/…` (`server/src/voice-file.js`): хранилище чужому коду их не отдаёт.
- Микрофон останавливает её голос. Тесты: `e2e/sound.test.js`. Проверено на iPad, iPhone 8 Plus и Android до и после.

### Разбор дня 31.12.2026 (трекер #2945, #2946, #2947, #2948, #2949)
- #2945: у предела откровенности она ведёт сама и не зовёт к тому, чего не сделает (`LEAD_RULES`, `FALSE_PROMISE_RES` в `content-levels.js`); один раз честно говорит, докуда,
  и делает новое. Ответ «по кругу» (сердце, «ближе некуда», объятия) переписывается — `goesInCircles`, метка `rewritten_circles`, и по кнопке «ещё» тоже. Запасные фразы — `CLOSE_LINES` в `ai.js`.
- #2946: сеть человека закрыла хранилище — картинка и видео, которые не пришли, просятся через свой сервер: `web/src/lib/mediaFallback.js`, `/api/media-file/…`
  (`server/src/stored-file.js`, бывший `voice-file.js`). Причина сбоя видео на карточке пишется в журнал шагов (`reason: media_<код>`).
- #2947: модель знает время суток у человека (`engagement.clockNote`); из описания готового фото убрано «утро/вечер»; нет на фото того, что он просил, — она так и говорит.
- #2948: у рисованных девушек скрыты 46 чужих (живых) кадров, `content_level = 9`; праздничные и обычные сняты заново рисованными. Сделано в базе.
- #2949: `scripts/taste-report.js` считает и тех, кто удалил аккаунт или вошёл без почты.
- Тесты: `e2e/moves-on.test.js`, `e2e/closed-storage.test.js`, `e2e/close-scene.test.js`.

### Сбой связи не выкидывает из аккаунта, шаги при сворачивании не пропадают (31.12.2026, трекер #2896, #2892)
- Вход стирается только на ясный отказ сервера (400/401 на `/api/auth/refresh`). Нет связи, 5xx, чужой ответ без ключа — `refreshAccessToken` бросает ошибку, вход остаётся;
  при 502–504 обновление входа ждёт, как экраны. Приложение запустилось без связи — `NoConnection.jsx` («No connection», «Try again»), а не экран входа.
- `/refresh`: ошибка базы отвечает 503; прежний ключ живёт ещё 2 минуты (ответ мог потеряться), выход из аккаунта гасит все ключи сразу; у каждого ключа свой `jti`.
- `track.js`: пачка, не принятая при сворачивании (нет связи, 401, 502–504), возвращается в очередь и уходит, когда человек вернулся.
- Тесты: `e2e/refresh-blip.test.js`, `e2e/journal-leave.test.js`.
### Память и просьбы о фото — на Qwen4 35B (31.12.2026, трекер #2810)
- `SERVICE_MODEL` (`ai.js`): память о человеке и сводки (`memory_extraction_model`), «просит ли он фото», язык его сообщения. Не ответила — отвечает `PROVEN_CHAT_MODEL`.
- Имя новая модель пишет вместе с городом или в скобках («Олег (Oleg)»): просьба в запросе и `tidyFact` (`memory.js`) держат его отдельным фактом, иначе «одно имя на разговор» не работает.
- Её слова человеку, сцена, перевод её реплик, вопросы «ты ИИ?» остаются на Qwen3 235B: по-русски Qwen4 35B вставляет английские слова.
- Проверка картинок не менялась: на 200 картинках новая модель пропустила из «молодых» и чужих лиц 72 против 69–71, а уровень откровенности ставит выше у 40 % фото.
### Её записки, благодарности, сцены и переводы — на Qwen4-Max (31.12.2026, трекер #3017)
- `HER_MODEL` (`ai.js`), миграция `v115`: `proactive_model`, `scene_model`, `tip_thankyou_model` и перевод готовых реплик. Не ответила — отвечает `PROVEN_CHAT_MODEL`. Около +$1 в месяц, владелец согласен.
- Сравнение на 10 языках: Qwen4-Max — всё на нужном языке; Qwen3 235B — одно утро по-английски вместо шведского; Qwen4 35B — иероглифы в немецком, половина сцен по-английски.
- Разговор: Qwen4-Max уводит от откровенного не чаще Qwen3 (11 и 12 из 48 реплик), модель чата не менялась.

## Память: «запоминать нечего» перепроверяется (трекер #2810, 31.12.2026)
На русских репликах Qwen4 35B в 4 случаях из 12 отвечал пустым списком, хотя человек представился; прежняя модель — ни разу.
Пустой ответ теперь один раз переспрашивается у прежней модели (`extractFactsFromChunkAI`), непустой — как раньше, один запрос.

## Остатки старых систем убраны (трекер #3003, 31.12.2026)
Sentry убран целиком (решение владельца: внешние сборщики ошибок не используем; учётки там давно закрыты): код, вкладка панели, ключи.
Необработанный отказ промиса раньше глушил сам Sentry — теперь `process.on('unhandledRejection')` в `server/index.js`: строка в журнал, сервер жив.
Heroku убран из инструкций и подсказок скриптов, `Procfile` и `heroku-postbuild` удалены: всё живёт на своей коробке.
`AGENTS.md` был копией `CLAUDE.md` — теперь ссылка на него.

### Страховка языка в чате (31.12.2026, трекер #3020)
- `replyInHisLanguage` (`media-chat.js`), вызов в `chat-api.js` перед отправкой ответа: человек пишет не по-английски, а ответ вышел явно английским — переводит `localizeLine` (Qwen4-Max). Отметка в `messages.quality_flags` — `translated_reply`.
- Не срабатывает: человек пишет по-английски или просит английский, ответ смешанный, кризисный или защитный. Перевод не удался — уходит как был.
- Основание (#3017) — 4 английских ответа из 233 на прежней модели с ноября. Не на английском пишут около 10 % людей и 12 % подписчиков, поэтому приложение английским не ограничено.

### Пакет Sentry удалён (трекер #3003, 31.12.2026)
Слово владельца — «Удаляй». Из `package.json` и lock ушёл он и только его зависимости, версии остальных пакетов прежние.

## «Call me captain» не стирает имя (трекер #3022, 01.01.2027)
- «Call me X» — имя, только пока имени не знаем (ни в чате, ни в профиле); потом это отдельный факт «User wants to be called X», один на чат (`askedToBeCalled`, `saveExtractedFacts` в `memory.js`).
- Сначала прозвище, потом «my name is …» — имя меняется и в профиле, прозвище остаётся просьбой. «Don't call me X» снимает просьбу. Слова после «call me» вроде over и tonight именем не становятся.
- Утренние записки и записки ушедшим видят и просьбу, как обращаться.

### Разбор дня 01.01.2027 (трекер #3140, #3141, #3144, #3161, #3162, #3163, #3164)
- #3140: проверка принимала «Daddy», «good girl» между взрослыми за разговор о детях. Если ни в последних репликах, ни в черновике нет признака ребёнка
  (`noSignOfMinor`, `minor-safety.js`), черновик по-прежнему не уходит, но пишется заново (`ADULT_REWRITE`, `ai.js`; событие `minor_safety_rewrite`), второй раз —
  запасная фраза. Есть признак — твёрдый отказ, как раньше, и теперь без фото. Отказ не подсказывается модели как её манера (`buildAdaptivePrompt`).
- #3141: «работал на линии помощи», Suicide Squad — не крик о помощи (`NOT_ABOUT_HIM_RE`, `crisis.js`); «звонил на линию» — по-прежнему да.
- #3144: подпись сцены — только через `sceneLine()` (`text-trim.js`): отказ модели сценой не становится.
- #3161: в пробных сообщениях готовое фото сверяется с просьбой (`notWhatHeAsked`, `saysItIsAnother`, `taste.js`): не то — она так и говорит. Ответ, где действие
  на его языке, а слова по-английски, переводится.
- #3162: «хватит», «давай о другом» действует до конца разговора и под кнопкой «ещё» (`STOP_RULES`, `content-levels.js`).
- #3163: 15 секунд на регистрацию уведомлений идут после ответа на системный вопрос.
- #3164: описание с учеником школы в откровенном сюжете отклоняется (`wantsPupil`, `age-guard.js`).
- Тесты: `e2e/false-alarms.test.js`. Прогон настоящих случаев: сервер стенда с `NODE_ENV=development PAYWALL_ENFORCE=1`, иначе проверка слов и пробные сообщения выключены;
  не больше 4–6 запросов к модели сразу — лимит одновременных запросов общий с боем.

### Только взрослые, портрет из нашего набора, слова о фото, строка на экране оплаты (трекер #3077, #3078, #3173, #3213, #3192, 01.01.2027)
- #3077: школьный адрес не принимается при регистрации, смене почты, через Google и Apple (`school-email.js`; университеты проходят). Вход 38 прежних
  аккаунтов закрыт миграцией `v116_school_and_minors_closed`.
- #3078: «I'm 15» на любом языке — твёрдый ответ и закрытый вход (`his-age.js`, чат и письма). Прямые слова («мне 15», «Ich bin 10
  und du») закрывают без модели (`saysOutright`): одна модель сбивалась на приветствие девушки и пропускала треть. Остальное читают трижды, решает
  большинство; голое число — вместе с её вопросом. На 47 891 сообщении — все, кто это писал, ложных нет. Слова о самоубийстве вход не закрывают: сначала помощь. Учётная запись проверяющего Apple остаётся открытой. Открыть или закрыть руками —
  `PUT /api/admin/users/:id/closed {closed, reason}`. Чат ещё 20 секунд остаётся на экране (`accountClosed`, `web/src/lib/api.js`), затем вход с объяснением:
  без этого пять человек из шести выкидывало раньше, чем они дочитают.
- #3173: портрет своей девушки — только из `custom_avatars` и готовых девушек, клип и возраст берёт сервер (`ourPortrait`, `companion-api.js`).
- #3213: ответ с пробным фото сверяется с его описанием (`clashes`, `taste.js`), модель обязана процитировать лишние слова; расхождение — ещё раз, потом
  готовая фраза (`rewritten_photo_words`). На 243 настоящих ответах: 8 расхождений из 8, лишних не больше одного.
- #3192: «No explicit scenes or photos» теперь и на экране оплаты iPhone; на самых низких экранах кружки выбора скрыты, чтобы кнопка не уезжала.
- Тесты: `e2e/adults-only.test.js`, `taste.test.js`, `taste-screen.test.js`, `default-plan.test.js`.

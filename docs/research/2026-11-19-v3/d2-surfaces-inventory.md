# D2: Neo surfaces and measures inventory (read-only audit, 19 Nov 2026 ~23:00 UTC)

`/home/neo` `dev`, cites at HEAD `2129c6a` (HEAD moved during the audit). Ledger read-only; config via `loadConfig`; scripts in `scratchpad/v3/d2/`. V = verified, NV = not verified.

## 1. Telegram frontend

| Item | Finding | Evidence |
|---|---|---|
| Handlers | Only 4: `message:text`, `message:document`, `message:photo` (largest size), `callback_query:data` | V `src/frontends/telegram.ts:768,879,886,891` |
| Voice, audio, video, video note, sticker, location | No handler. The update is dropped with no reply and no record | V (no other `on.on`); "dropped silently" is grammY default behaviour, NV from docs |
| Attachments | `intakeFile` (operator only) routes by reply/focus, downloads, saves to `<project>/inbox/<safe name>` (dedup `-2`), then sends caption + path as one message into the normal pipeline | V `telegram.ts:659-688`, `src/engine/files.ts:8-20` |
| Cards/buttons | Inline keyboards: decisions (`dec:`), plans (`plan:`), approvals Allow/Deny (`esc:a/d`), tool Stop/Background (`tc:`), deploy (`dep:`), attention (`att:`), inbox (`inbox:`, `inbox-draft:`), project use/kill, loops (`runloop:`), memory forget (`hf:`/`mf:`) | V `telegram.ts:891-1104,1222-1310,1471` |
| Mini App (`web_app`) | None. No `web_app`/`initData` anywhere in `src` | V grep |
| `telegram-auth.ts` | Verifies a Telegram **Login Widget** payload (HMAC-SHA256 with SHA256(bot token), fresh `auth_date`) for the web console login. Not the WebApp initData variant | V `src/engine/telegram-auth.ts:1-10`; used at `src/frontends/web.ts:275-288` |

## 2. Web console

- Routes (V `src/frontends/web.ts:194-770`): public `GET /`, `/auth/telegram`, PWA files; machine-to-machine
  `POST /agent/ingress` (bearer, runs a company brief, approvals auto-deny, `:329`), `POST /inbox` (bearer, stores a
  customer mail as data, `:353`), `/hooks/<name>` (ADR-0118, `:377`). Session-only: `/api/state`, `/stream`, `/msg`,
  `/upload`, `/file`, `/md-file`, `/api/{threads,search,projects,needs-you,pin,item,card-action,todo,trace,history,
  memory,loop*,sdk,open,deploys,hosts,changesets,catalog,compat}`.
- Auth (V `web.ts:1-5,275-288,379-395`): Telegram Login Widget, trust-on-first-use admin, HttpOnly Secure SameSite=Lax
  cookie (7 days); every state change needs same-origin `sec-fetch-site`, an `x-neo-csrf` token and the right content type.
- Live updates: SSE `GET /stream` with `Last-Event-ID` resume and a 15 s keepalive (V `web.ts:686-700`); the dashboard
  polls `/api/state` every 15 s (V `src/frontends/web/app.ts:54,224,2756`). No WebSocket (V grep).
- "What every session does now": **partly exists.** The project list carries per-session `state` (working, quiet,
  idle, starting, awaiting-operator, wedged), activity label, age, queue and context % (V `src/engine/dashboard.ts:33-55`),
  polled every 15 s; the "Running now" strip lists every session's running tool calls with Stop/Background (V
  `dashboard.ts:786-799`, `app.ts:418-455`). No per-session live grid with a delta stream (parity plan Phase A/B not built).

## 3. Neo MCP server for workers, and outside interfaces

Main `neo` server (V `src/engine/dispatch.ts:3504-4133`; Codex gets the same names via `registerCodexMcpTools`, `:4111`).
Customer chat and consult get `[]` (`:3504`).

| Tool | Purpose |
|---|---|
| `send_file` | send a project file to the operator |
| `ask_operator` | raise a decision card (fixed reply in runs with no operator) |
| `report`, `acceptance`, `cause`, `what_changed` | the worker's claim; acceptance items; cause record; recent-change digest |
| `project_notes` | send/list/ack/resolve project notes and questions |
| `tool_api`, `tools_for` | call a shared API tool (engine adds the key); find a tool/CLI/skill for a task |
| `history_search`, `remember` | search Neo's history index; save a fact |
| `sessions`, `project_message` | live sessions with state and ages; type into a project's open session |
| `dispatch`, `todo`, `plan`, `decision` | run a task in a project; manage todo queues; record a plan or decision answer from chat |
| `tool_control` | stop or background a worker's running command |
| `telemetry_count/logs/trace` | read telemetry (when wired, `:3687-3691`) |
| `change_set`, `deploy_status/health/logs/propose` | change-set and deploy tools when wired (`changeset-tool.ts:21`, `deploy-tools.ts:54-219`) |

Other servers: loop workers get only `ask_operator` (V `loops.ts:841-859`); proposer loops add `propose_rule` or
`propose_memory_edit` (V `loops.ts:759`); the reviewer gets `review` (V `review.ts:78-90`); W8 `neo_workspace` server has
`workspace_read/search/edit/check/commit/consult/fetch/handoff` + `acceptance` (V `main-workspace-tools.ts:452-460`).
Outside clients: **no HTTP MCP endpoint**. The only HTTP MCP is the per-run Codex bridge on `127.0.0.1:0` with a
random bearer in env (V `codex-mcp-bridge.ts:19-34`). Outside HTTP: `/agent/ingress` and `/inbox` (shared bearer
secrets), `/hooks/<name>` (GitHub HMAC or hashed bearer, rate limit, body cap, fixed brief templates; V
`src/engine/triggers.ts:1-16`) with `triggers.enabled` **off** live and 0 trigger events in 7 days. No API-token system.

## 4. Providers

- Codex adapter (`@openai/codex-sdk` 0.166.0, V `package.json:41`): **built, not exercised** (0 Codex spend in 7 days; last smoke 1 Nov on SDK 0.145.0 per `docs/sdk-notes.md:286-290`; NV on the pinned version). Built: sequential turns on one thread, resume,
  model/effort mapping from Claude tiers (V `model-resolver.ts:173-196`), generated filesystem/network profile, Neo
  tools bridged over loopback MCP, native planner role, ADR-0082 writer-conflict hold. **Missing**: `canUseTool`/governor
  hooks; `query`, `skills`, `maxTurns`, `agents`, `tools`, `plugins`, `strictMcpConfig`, `forkSession`, non-read-only
  `disallowedTools`, `taskBudgetTokens` (warned and dropped, V `model-resolver.ts:197-210`, `session-runner.ts:1561-1570`);
  external MCP servers unavailable (`:1572-1580`); no per-command stop/background (`:2419-2425`); env `CLAUDE_*`/`ANTHROPIC_*`
  dropped. Live: `providers.ownWork = "subscription"`; spend by provider in 7 days = 100% `claude` (V query).
- Reviewer: `reviewChange` → `runFreshHelper`, path `review`, model Opus at `high` unless `workers.review` sets one;
  provider = `providers.ownWork` (V `review.ts:198-240`, `worker-profile.ts:84,96-97`). Tester: `verify.tester.provider`
  `ownWork|claude` (V `verify-cfg.ts:193,249`). Review vote: path `review-vote`, Sonnet `high`. Judges: path `judge`,
  `unknownToolJudge.model`. **No judge-provider key** (no Jev/ScaleDown/Gemini judge in `src`, V grep;
  `engineDecisions` at `daemon.ts:813-819` only raises cards).
- **Second model family for review: no.** With `ownWork: "codex"`, a reviewer denies Write/Edit/NotebookEdit/Bash, so it
  is read-only, and with public network `effectiveWorkerProvider` routes it back to Claude (V `worker-network.ts:68-77`,
  `model-resolver.ts:84,125-129`, `worker-profile.ts:20-23,107-112`). A cross-family reviewer needs new code.

## 5. Incidents and self-repair

- Model (V `src/engine/incidents.ts:1-12`): `incidents` rows per fingerprint, states open → fix_verified → deployed →
  observed → resolved, reopen on regression. Sources: `engine-faults` (ledger `engine_fault` events), `command`, `tracker`
  (GlitchTip) (V `incident-sources.ts:15-19,129`). The hourly tick reads sources (V `incident-tick.ts:1-5`).
  `incident-sweep` gate queues one bug todo per worst open incident, max 3/day (V `incident-sweep.ts:1-5`, `docs/CONFIG.md:198`).
- Live: `incidents.enabled = false`, `sources = []`; `incidents` table has 0 rows. `error-sweep` is enabled in
  `loop_state` and fired 7 times in 7 days, each skipped with `gate_detail` "incidents are off", 0 tokens (V query).
- What creates an engine fault: an unhandled throw in a guarded unit, an unawaited promise, an uncaught exception
  (V `src/engine/fault.ts:1-8`). The reporter logs, records `engine_fault`, alerts the operator (deduped, capped) and
  queues a dispatcher-inbox report for the company session (V `daemon.ts:721-731`). 10 `engine_fault` events all time,
  last 11 Nov 13:53 (V query).
- **Engine fault → todo in neo: no automatic path today.** The path exists in code (engine-faults source + incident-sweep)
  but is off. Stuck queues (`todo_wait`), stalls (`session_stuck`) and failed invariants are events, not faults, so even
  with incidents on they do not become incidents (NV beyond the source code read above).

## 6. Loops (live ledger, rolling 7 days)

| Loop | Kind | Live state | Last run (UTC) | Runs 7d | Outcome | Tokens / USD 7d |
|---|---|---|---|---|---|---|
| waselni-store-readiness | defined, cron 06:00 | on (default) | 19 Nov 06:00 | 7 | 4 over-budget, 2 stopped | 121.8M / $82.08 |
| docs-sweep | built-in, 03:45 | on (`loop_state`) | 18 Nov 03:45 | 6 | 4 max-iterations, 2 gated | 10.8M / $10.99 |
| secretary | built-in, cron from config | on | 19 Nov 22:00 | 29 | 28 max-iterations | 1.4M / $10.05 |
| security-sweep | defined, 03:00 | on (default) | 18 Nov 03:00 | 5 | goal-met | 19.6M / $8.50 |
| waiting-sweep | defined, hourly | on (default) | 19 Nov 22:00 | 98 | goal-met | 5.2M / $6.64 |
| disk-cleanup | defined script, hourly | on (default) | 19 Nov 22:43 | 167 | 51 fired, 116 skipped | 0 |
| error-sweep | built-in, 03:30 | on, gate skips | 19 Nov 03:30 | 7 | skipped ("incidents are off") | 0 |
| green (manual), incident-actions, pr-reactions, pr-review, dep-updates, docs-audit, compat-matrix, mywellbeing-checkin, memory-tidy, corrections-review, golden-replay, hermes-race | built-in | off (no `loop_state` row, `enabledByDefault: false`) | never in 7d | 0 | - | 0 |

All runs live (`observe = 0`). `tools-enrich`, `usage-meter` are in `docs/loops/` but not in live `loop_defs`. `replay.golden.enabled` is true, but `golden-replay` has no state row and `replay_runs` = 0 ever (V `loops.ts:461-499`). Loop total 7d ≈ 158.8M / $118 incl. loop judges; `source = loop` alone is $83 (V `d2/loops.ts`).

## 7. Feature switches (default OFF and gating a built feature)

Config is read once at boot (`const cfg = loadConfig()`, V `daemon.ts:169`), so every switch is **restart-gated** for
the daemon (CONFIG.md says "Restart-gated" on most rows). Live values: `loadConfig("/home/neo")` vs `loadConfig(<empty
dir>)`, booleans and enums only (V `d2/flat.ts`). "Worker behaviour" = flipping it changes what workers are told, given
or run with; such a change belongs in the ADR-0114 change gate (`tools/change-gate/surfaces.json`), which watches commits
to `standing-rules.ts`, `worker-profile.ts`, `model-resolver.ts`, skill sets, tool lists, `context-policy.ts`,
`workerContext` and SDK version. A config flip is not a commit, so the gate does not see it (V `docs/adr/0114...md:82-86`).

**ON in live config (differ from default):** `replay.enabled`, `replay.golden.enabled`, `noProgress.enabled`,
`verbatimOrder.enabled`, `loops.askOperator`, `bisect.guard`, `policy.prodReach.sshIdentities`, `spend.windowGuard =
observe`, `verify.projects.neo.mode = observe` (global `verify.mode` stays `off`; `verifyModeFor` uses the project
entry, V `verify-cfg.ts:448-450`).

Limit: unset/empty/0 "off" values are not in the diff (e.g. `usage.statusLine.path`, `review.prProjects`, `subagents.<n>.denyAgent/noSkills`, `workers.company.alwaysLoadNeoTools`, `briefs.waitRule`); sub-options omitted. The last column is my classification, NV per knob.

| Switch (default off) | Feature | Worker behaviour? |
|---|---|---|
| `verify.mode` (+ `stopHook`, `failFast`, `bug.enabled`, `observeUnreportedLine`, `scorecard`) | verified done (ADR-0115) | yes (checks, resumes) |
| `verify.tester.enabled`, `verify.reviewVote.enabled`, `verify.acceptance.*` | tester, review vote, acceptance | yes |
| `bestOfN.enabled`, `dispatchMany.enabled` | best-of-N (ADR-0120); dispatch batch (engine unwired, see 9) | yes |
| `leads.longContext/contextPack/advisor.enabled` | ADR-0122 lead limits, context pack, advisor | yes |
| `subagents.searcher.enabled`, `subagents.denyForks` | cheap searchers; fork refusal | yes |
| `context.live`, `context.compactFacts`, `transcripts.archive.enabled`, `transcripts.localGc` | ADR-0090 context | yes (compactFacts), others no |
| `kinds.enabled`, `whatChanged.enabled` | non-code kinds (ADR-0121); what-changed tool | yes |
| `sandbox.autonomous` | OS sandbox for autonomous runs (ADR-0117) | yes |
| `unknownToolJudge.enabled` | judge for loop unknown-tool denies | yes |
| `learn.skills.propose`, `learn.skills.gate`, `learn.traceReview.enabled`, `corrections.goldenCheck` | skill drafts, trace review | yes (skills) |
| `replay.hermes.enabled` | weekly Hermes race (ADR-0123) | no |
| `incidents.enabled`, `observability.enabled` | incidents, telemetry adapter | no (todos only) |
| `triggers.enabled`, `brief.enabled`, `quietHours.enabled`, `tools.relayEnabled`, `telegramToolSteps`, `loops.reportDenials` | hooks, daily brief, quiet hours, tool relay, Telegram tool lines | no |
| `pr.links.enabled`, `pr.deps.enabled`, `pr.reactions.forkOwner` | PR links/reactions/deps (ADR-0097) | no |
| `spend.paceGuard`, `usage.plan.read`, `usage.alerts.enabled`, `usage.directGuard.enabled` | P0 meter and guards | no (admission only) |
| `deploy.enabled`, `policy.prodRules`, `neoEnv.enabled`, `catalog.enabled`, `changesets.enabled` | W5/W6 deploy, prod rules, catalogue, change-sets | yes (prodRules governs tools) |

## 8. Targets re-measured (ledger, `d2/m.ts`, `d2/m3.ts`)

Calibration: the audit window 12 Nov 00:00 - 19 Nov 07:57 reproduces the audit (116 created, p90 454 vs 453 min,
41 handoff failures, 1,842M / $849, 44 of 909 rows >200k carrying 36.4% of context-row tokens). So the method matches.

| Measure | Rolling 7d (from 12 Nov 22:53) | Since 19 Nov 08:00 |
|---|---|---|
| Queued → started p90 (todos created in window) | 454 min (n 71); big 1,422 min | 28 min (n 2, too small) |
| Same, by `started_at` in window | 714 min (n 73); artifact: `started_at` is re-stamped on retry (#1437: created 04:44, started_at 20:02, attempts 2) | n 4, same artifact |
| Started todos that waited > 1 h | 12 of 71 (10 > 6 h) | 0 of 2 |
| Stuck now with no session | #1438, #1439 (18 h), #1444 (6 h) queue behind #1437 (eticket-v3, `running`; last spend 20:12, last event 21:23, no `open_sessions` row). Session alive: NV | same |
| Interventions | 19 retried + 1 retry, 28 cancelled, 8 boots | 2 + 1 retried, 1 cancelled, 4 boots |
| Boot causes (`boot_reason`, 3 rows) | 09:30 unclean stop, 16:38 /reload, 20:01 SIGTERM (others have no reason row) | same |
| Handoff failures (`handoff-failed*`) | 44 | 3 |
| Done orders with an engine verdict | 7 of 98 (all neo, all `failed`); 5 busiest real projects 7 of 74: waselni 0/46, eticket-v3 0/14, neo 7/7, prod-ops 0/4, dentlink 0/3; no-todo orders 0/21 | 1 of 8 |
| Golden set vs Claude Code; tokens per verified order | not measurable: `replay_runs` = 0 ever; 11 golden entries | same |
| Meter `utilization` | null in 159 of 170 samples. It is set only on `allowed_warning` samples (all 82 ever; 11 today, 0.75 → 0.84, `resetsAt` 19 Nov 23:00 UTC); `usage.statusLine.path` empty live. Not fixed | null 23 of 34 |
| Skills proposed, proven, kept | 0 (`learn.skills.*` off) | 0 |
| Work started by outside event | 0 (all 97 todos `created_by = operator`, no trigger events) | 0 |
| Tokens / USD proxy | 1,897.6M / $1,012, cache read 95% | 541.3M / $344, 94% |
| By source | dispatch 1,448.7M $732; handoff 221.0M $115; loop 142.8M $83; company 62.8M $41; judge 14.5M $25; project 3.6M; review 1.5M; secretary 1.4M $10; summary 1.2M | dispatch 531.3M $337; company 8.0M; handoff 1.7M |
| By model | Opus 5.5 1,490.2M $858 (79%); Sonnet 5.5 229.0M $71; none 177.2M $82; Haiku 4.5 1.2M | Opus 538.0M (99%) |
| Tokens in rows with context > 200k | 33 of 828 rows; 16.1% of all, 17.8% of context rows; max 949k | 5 of 82; 3.5%; max 233k |

Top 5 orders, rolling 7d (subscription, Opus 5.5; `worker_context_launch` says `contextTokens: 1000000`, meaning NV vs ADR-0122):

| Order | Project | Todo | Size | Max context | Tokens | USD proxy |
|---|---|---|---|---|---|---|
| 897f5f54 | eticket-v3 | #1437 | big | 179k | 325.9M | $219.6 |
| df5eba15 | eticket-v3 | #1437 | big | 141k | 181.9M | $105.5 |
| 281702c9 | eticket-v3 | #1347 | big | 91k | 146.7M | $69.7 |
| aaae4ff6 | eticket-v3 | #1422 | big | 96k | 95.3M | $46.6 |
| 4328ba8b | eticket-v3 | #1425 | big | 341k | 86.2M | $36.3 |

Since 08:00, todo #1437 is 526.8M of 541.3M tokens (97%), all under 233k context (turns and cache reads, not long context). The 7d >200k share fell 36% → 18% mainly because 12 Nov left the window.

## 9. Open items of older plans

HISTORY records the decision: the research plan is **closed** (replaced by the world-class plan; backlog kept: P0.1
approval board, P2 morning brief, P5.1, P5.2) and the parity plan is **cut**, "Agent View" an idea only (V `docs/HISTORY.md:1509-1512`).

| Item | State | Evidence |
|---|---|---|
| MVP Phase 3b Gemini customer path | open; router refuses customer work | V `provider-router.ts:3,12-15`, `MVP-PLAN.md:188-191` |
| MVP Phase 4 finance/reminders, multi-project board | dashboard built; finance and board open | V no finance module in `src/engine` |
| Parity A/B Agent View snapshot, `/agents`, live grid, `session_update` | other name, partial: project states + Running now + `/list` + `sessions` tool; no grid, no delta stream | V §2; grep `agent-view` empty |
| Parity C live one-session window, Dispatch affordance | open (feed per thread exists) | NV in depth |
| Parity D diff pane; PR monitoring loop | diff pane open; PR loop built as `pr-reactions`/`pr-review` (off) | V `loops.ts:222-270`, `pr-render.ts` |
| Research P0.1 approval board, 0.2 typed yes/no | open (cards per surface via `cards.apply`; no typed answer found) | V grep |
| P0.3 `/now` steer | other name: `project_message` tool and operator follow-ups | V `dispatch.ts:3861` |
| P0.4 Codex fail-closed | other form: ADR-0106 read-only routing, ADR-0074 grants | V `worker-network.ts:68-77` |
| P1.1-1.6 loop gates, script loops, silence token, budget caps, denials | built | V `HISTORY.md:1491-1493`, `loop-cfg.ts` |
| P1.4 one-shot `at` trigger | likely built | NV (only a grep hit in `src/engine/trigger.ts`) |
| P2 morning brief / `/memory` | brief built, off (`brief.enabled`); `/memory` built | V `daily-brief.ts`, `commands.ts:399` |
| P3 verified done | replaced by ADR-0115 verify; built, off except neo observe | V §7 |
| P4 rules, `/rules`, `/audit` | built (prod rules W5); scoped grants NV (`auto_approvals` is a log, 48,982 rows), offers and outbound scan open | V `policy.ts:1-6`, `commands.ts:488,494`, `HISTORY.md:1643` |
| P5.1 signed fire, P5.3-5.4 PR links/reactions | built as `/hooks` (ADR-0118) and `pr_links` + `pr-reactions`, all off | V `triggers.ts`, `HISTORY.md:1606` |
| P5.2 `propose_loop` from chat | open | V grep empty |
| P6 parallel slots, `dispatch_many` | lanes built (ADR-0057); `parallelSlots`/W8 built; `dispatch-batch.ts` engine built but **no runtime importer, no tool** | V `HISTORY.md:1240`, grep importers |
| P7 corrections, skill proposals | built (`corrections-review`, `skill-gate.ts`), off | V `HISTORY.md:1617`, `skill-gate.ts:1-4` |
| P8 company layer (goals, departments) | open (`project_todos.goal` column exists) | V schema |

## 10. Test suite

- 626 `*.test.ts` files on disk (V `find tests`); `bunfig.toml` scopes to `tests/`.
- Wall time of full runs (parent-session logs in the scratchpad, not CI): 18 Nov 21:22 550 files 963 s, 3 fail
  (`full3.txt`); 19 Nov 12:51 568 files 2,495 s, 55 fail (`full-t2.txt`); 19 Nov 14:06 578 files 2,857 s, 46+5 fail
  (`baseline.txt`). Older `/var/log/neo.log` runs: 144 files 53-98 s. So run time grew about 3x in one day while
  failures rose: a loaded host, NV which.
- Quarantine or retry: **none** (no `retry:`, no quarantine list; 16 files `skipIf` on missing tools) (V grep).

| Test | Timing-sensitive by design? | Evidence |
|---|---|---|
| "a stall inside the follow-up keeps the finished task good" | yes: real timers, stall 40 ms, grace 20 ms, polls up to ~3 s | V `tests/dispatch-commit-finish.test.ts:193-210`; failed in `full-t2` (1,305 ms), `full2` |
| "the weekly check archives what the full list no longer reaches" | not by design: injected clock (+10 min per tick, 12 ticks), but real git and a 30 s test timeout; the indexer pass adds wall time to its clock | V `tests/history-repo-feed.test.ts:85-99,282-295`, `indexer.ts:882-884`; failed at 30.0-30.1 s in `full-t2`, `baseline` |
| "continuously readable post-exit pipes cannot starve the stop deadline" | yes: kill grace 25 ms, asserts `durationMs < 1500` | V `tests/run-command.test.ts:217-245`; failed once (`full-suite.txt`, 45 ms) |
| "console panels in an isolated browser process" | yes: real Chromium child run, 90 s cap, waits past the 15 s poll; already isolated | V `tests/console-panels.e2e.test.ts:11-31`; failed in 4 runs (15-100 s) |
| Stall tests in `tests/dispatch.test.ts` | yes: stall 10-20 ms with an 80 ms sleep; NOT-aborted cases 200 ms window vs 700 ms sleep with 20 ms drips | V `dispatch.test.ts:643-672,692-742,772`; 2 failed in `full1`/`full2`; "criterion 6 ... blockedOn" also failed twice |

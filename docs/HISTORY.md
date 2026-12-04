# History

Phase-by-phase build narrative, moved out of `CLAUDE.md` to keep that file under the ~200-line
guidance (it auto-loads into every worker). Verbatim history — read newest-last, oldest-first below.

**Phase 2 complete — live, concurrent, governed sessions** (verified with a real SDK run): on top of
the Phase 1 skeleton, the engine now holds **live SDK sessions** you can talk to. Plain-text messages
stream as **follow-ups into the running worker**; quiet sessions **idle-close** and persist their SDK
id so a later `/open` **resumes** them; a rolling **budget meter** reserves interactive headroom and
throttles background work; multiple projects run **concurrently** in a registry; and `/status` + `/kill`
give visibility and control. All TDD (`bun test` green — 58 tests, `tsc` clean). The real-SDK
build-then-verify run confirmed streaming input, mid-run follow-ups, interrupt, and resume, and fixed
two shaping bugs (see `docs/sdk-notes.md` → Phase 2). The Telegram frontend needs a `TELEGRAM_TOKEN`
to run live.

**Phase 3 complete — the operator web console** (reprioritized from the Gemini customer path): a
second operator frontend at your `PUBLIC_URL` (e.g. `neo.example.com`) with Telegram-Login auth →
trust-on-first-use admin → signed session cookie, where Neo talks to the engine over the web exactly
like Telegram — same `source:"neo"` SDK pipeline, sharing the registry/meter/ledger/admin. The
console binds `WEB_HOST:WEB_PORT` (default `127.0.0.1:3003`) and is meant to sit behind your own TLS
reverse proxy (e.g. Traefik); live-verified HTTPS + valid cert. `bun test` green (82 tests), `tsc` clean.

**Loop runtime — live** (the autonomy model is now engine-native): a `trigger → action → goal` loop
runtime drives autonomous work through the same governed worker. `Goal` union (verifiable command +
LLM-judge worker), `Trigger` union (manual/interval/cron, dependency-free matcher), per-loop `Bounds`
(maxIterations + budgetUsd) wired to the meter, a deterministic `scheduler` fired from the daemon
every 60s (`NEO_LOOP_SCHEDULER`, default on), and a `/loop` command (list · run · on/off) over a
code-defined loop library (`src/engine/loops.ts`). Loop enable/last-run persist in the ledger; every
iteration stays firewalled + escalation-auto-denied (loops never push/deploy). A **scheduled** fire
streams **only** the worker's text to the operator's Telegram chat (the admin, resolved at fire time),
tagged with the loop's `#project` — the same style as dispatch — with no start/iteration/outcome
chrome, so a loop that emits nothing stays silent (a reminder loop is quiet when there's nothing to
report); it falls back to daemon stdout when there's no admin/token yet. The interactive `/loop` path
keeps its start/progress/outcome chrome (`startScheduledLoop` + `sendOperatorLine` vs `startLoop`).
Specs: `docs/superpowers/specs/2026-06-26-loop-runtime-design.md`, `docs/loops.md`.

**Customer inbox — live:** inbound customer mail queues in a bun:sqlite store for operator review (no
auto-reply); reachable from both Telegram `/inbox` and the web console (view · send-to-agent draft ·
edit · approval-gated send · **delete**).

**Governor hardening — live:** default-escalate tool policy + project-folder path fence +
zero-tool tainted drafting (spec: `docs/superpowers/specs/2026-07-07-governor-hardening-design.md`).

**Context policy + session liveness — live:** sessions are measured (transcript-derived ctx%) and
handoff-cleared at safe boundaries before they rot or hit the wall (`context-policy.ts`, HANDOFF.md
notes); dispatch is non-blocking (the company is always free; sub-runs report back) and bounded by
a **liveness monitor**, not a fixed wall clock: abort on stall (`dispatchStallMs`, 5m of **true
silence** — the stall clock resets on *any* streamed SDK event via an `onHeartbeat` pulse +
`includePartialMessages`, so a worker mid-generation, even one long turn writing a huge file, is
never mistaken for silence) or on a per-dispatch ceiling (the dispatch tool's `timeoutMinutes`,
default `dispatchTimeoutMs` 15m, clamped to `dispatchTimeoutMaxMs` 2h), with a graceful wrap-up
window (`dispatchGraceMs`, 75s: commit green work + WIP note) before the hard abort; a
stuck-watchdog alerts the admin when a running session goes silent. Every dispatched brief is
auto-prefixed (`briefWithProjectDocs`) with a preamble telling the worker to read its own rule/doc
`.md` files, use the `codebase-memory` MCP FIRST for a structural map (**REQUIRED**, not "if
indexed" — call `list_projects` first and pass the exact project name it returns for the working
directory, never a guessed one, because a repo can be indexed under a path-derived name or in a
subfolder as its own project; then read source files only for what the map misses), and use the
superpowers skills — the
engine appends it so the operator never has to and it can't be omitted. The "must use
codebase-memory" instruction is made satisfiable in code: before a worker starts, the engine
(`ensureIndexed` in `src/engine/codebase-memory.ts`) checks the target folder against
codebase-memory and **indexes it if missing** — the worker can't self-index because the governor
denies subagents the index tools. Best-effort (a failed/absent index never blocks a dispatch; the
worker falls back to file reads); already-indexed folders cost one cached/`list_projects` call
(process-lifetime cache), and a first-time index emits an operator "indexing…" line
(`codebaseMemoryIndexTimeoutMs`, default 5m). `bun test` is scoped to `tests/` via
`bunfig.toml` (no more `agent/desks/**` sweep). Specs:
`docs/superpowers/specs/2026-07-08-context-policy-design.md`,
`docs/superpowers/specs/2026-07-08-session-liveness-design.md`,
`docs/superpowers/specs/2026-07-21-dispatch-mandatory-codebase-memory-design.md`.

**Graceful daemon reload — live:** engine code deploys without losing open project sessions.
`SIGTERM` (e.g. `systemctl restart neo`) or the operator `/reload` command (Telegram + web) drains:
the lifecycle gate refuses new orders/dispatches, every RUNNING worker gets a wrap-up follow-up
(commit green work + WIP note — the dispatch grace-window pattern), the engine waits a bounded
`drainWindowMs` (default 90 s, config) then hard-interrupts stragglers, snapshots every open
session (folder + SDK resume id) into the ledger (`open_sessions`), and exits 0 so systemd
(`Restart=always`) starts the new code. On boot `restoreSessions()` consumes the snapshot and
re-registers each session as idle+resumable — the next follow-up/dispatch resumes it. Operator
flow: pull/edit code → `/reload` (or `systemctl restart neo`) → sessions reappear in `/list` as
idle. NOTE: if `drainWindowMs` is raised past ~90 s, also raise `TimeoutStopSec` in
`/etc/systemd/system/neo.service` (systemd's default stop timeout is 90 s and would SIGKILL
mid-drain). Module: `src/engine/reload.ts`.

**API rate-limit recovery — live:** Anthropic throttles the subscription server-side ("API Error:
Server is temporarily limiting requests · Rate limited") and the SDK reports the dead turn as
`subtype:"success"` **with `is_error:true`** — the engine used to read only the subtype, so a
throttled turn was booked as *done* and the brief vanished silently (2026-07-22: four sessions at
once). Now `session-runner` reads `is_error` and resolves `RunResult.apiError` from the assistant
`error` kind, the result's `api_error_status`, or (last resort) the result text — covering the
text-only Claude throttle failures that arrive with no status/error field. It also surfaces the
SDK's own `system/api_retry` events as activity, and `api-retry.ts` owns the policy: retryable kinds
(`rate_limit`/`overloaded`/`server_error`) get a bounded second-tier backoff — 30s → 2m → 8m, ±20%
jitter so co-throttled sessions don't sync up — re-sending the SAME brief into the SAME live
session, prefixed with a warning that the cut-off attempt may be half-done.
Retries never fight the operator (interrupt/kill), a reload drain, or the budget meter, and after
`MAX_API_RETRIES` the operator is told plainly the work is **not** done. A zero-retry give-up now
only says "still throttled" for held server-side retryable kinds; unknown/auth/billing/invalid
failures report "without retrying" without pretending the engine is still rate-limited. One shared
`ApiCooldown` gate (armed by any throttled worker, 60s) holds **new background work** — dispatches
and loop fires — while the storm lasts; interactive operator messages are never held (that's the
reserved headroom). A dispatch's backoff wait pauses the stall clock and doesn't count against the
dispatch ceiling.

**Data-driven loop CRUD — live:** loop *definitions* are now data (ledger `loop_defs`), merged with
the built-in library by `effectiveLoops()` and re-read each scheduler tick, so an operator can
author/edit/delete loops from the admin web console (`/api/loop/{create,update,delete,enable}` +
the Loops tab) with **no restart**. Validated input (`loop-validate.ts`, `/home` folder fence),
admin-gated, built-ins are run/toggle-only. Spec/plan:
`docs/superpowers/specs/2026-06-27-loop-crud-design.md`, `docs/superpowers/plans/2026-06-28-loop-crud.md`.

**One-shot session focus + real status + company awareness — live:** the default follow-up target is
always the company; a project is addressed **explicitly and one-shot** (per-chat focus with a mode in
`registry.ts`: `setFocus`/`clearFocus`/`getFocus`; `findByChat` returns only the focused session — no
more sticky most-recent fallback), so a stray next message reverts to the company instead of hitting a
project. `/use <name>` (and tapping a project, or replying to its streamed message) focuses **once**;
`/pin <name>` holds it; `/unpin` (`/company`, `/main`) returns. Blocked messages/dispatches report the
**real status** (which project, what it's doing, how long, queue depth) via `session-status.ts`
(`describeSessionStatus`/`sessionStatuses`/`sessionsReport`) instead of an opaque "busy", and the
company gets a `sessions` MCP tool (same gate as `dispatch`) for live awareness of every project's
state. Spec: `docs/superpowers/specs/2026-07-16-session-focus-status-design.md`.

**Context-efficiency Phase 1 — live:** per-path worker profiles (`workers` in config:
company/project/dispatch/loop/judge/ingress/handoff, each `{model?, effort?, skills?, maxTurns?}`,
defaults = inherit except company/ingress `effort:"low"`) + a `workerEnv` map for extra env vars on
every spawned worker; loop `freshSession` flag + context-gated loop resume; a learned prompt-cache
TTL (`contextPolicy` gains `staleResumePct` 0.35 ratio, `cacheTtlFallbackMs` 3.6e6 provider-fact
fallback, `cacheTtlMinObservations` 5 operator choice; ledger `cache_observations`); a derived daemon
heartbeat (from enabled loops' triggers; `CRON_RESOLUTION_MS` fact) replacing the fixed 60s tick
constants; and a per-model context window (`contextPolicy.windowTokensByModel` optional override
map, applied at all 5 gate sites). See `docs/CONFIG.md` for the `workers`/`workerEnv`/`contextPolicy`
field reference and `docs/superpowers/plans/2026-07-23-context-efficiency-phase1.md` for the plan.

**Memory Phase 2 — live (default off):** the store/inject/recall memory system per
`docs/superpowers/specs/2026-07-23-hermes-openclaw-upgrades-design.md` §2: capped `§ `-delimited
memory files (MEMORY.md + USER.md, ratio caps of the model window) with a 3-op apply where an
over-cap write errors (curation by capacity); deterministic write scan + drift backups
(anti-poisoning); a frozen ground-truth snapshot injected at worker start (scanned + cap-truncated
at compose; scope-gated via one shared `memoryEnabledFor`, `memory.scopes: []` default = total
no-op); daily logs + FTS5 recall with file/day citations; `memory`/`memory_log`/`memory_search`
MCP tools with engine-enforced dream budgets (backups, DREAMS.md audit diary, honest
revert-failure accounting); pre-handoff flush + deterministic idle-close capture; the nightly
`memory-dream` consolidation loop (disabled by default, fire-once, status-aware company busy
guard); sentinel-guarded deterministic bootstrap from ledger + HANDOFF notes; the spec's three
acceptance proofs (inject / store-frozen / recall-cited) as end-to-end tests. Opt in with
`"memory": { "scopes": ["company"] }` in config.json. See `docs/CONFIG.md` → Memory.

**Loop-failure isolation — live:** one crashing loop can no longer take down the whole daemon
(2026-07-24: a scheduled loop whose project folder had been deleted → `Bun.spawn` ENOENT → uncaught
rejection → daemon exit 1 → every in-memory session dropped). Three layers: (1) `tickScheduler`
(`src/engine/scheduler.ts`) now treats each loop's `start` as fallible — `start(def)` may throw
synchronously **or** return a rejecting promise (the daemon returns the real run promise instead of
discarding it with `void`), and both are caught and routed to an `onError(def, err)` sink, so one bad
loop never propagates and never aborts the rest of the tick; (2) the daemon's `onError` logs `[loop]
"<name>" failed` and alerts the admin over Telegram (`⚠️ loop "<name>" failed and was skipped`), so a
failure is visible instead of silent; (3) `commandGoal` (`src/engine/goal.ts`) wraps `Bun.spawn` in
try/catch and reports a missing binary/cwd (a deleted project folder is reported as ENOENT on the
executable) as **not-met** rather than throwing — a goal-check should never throw in the first place.
Tests: `tests/scheduler.test.ts` (sync-throw + async-reject isolation), `tests/goal.test.ts` (missing cwd).

**Engine event log — implemented (branch `feat/engine-event-log`, pending reload):** a durable,
structured diagnostic trail so instability leaves something to diagnose from (the 7 issues in the
2026-07-25 handoff had no persistent trace). A new ledger `events` table + `recordEvent`/`listEvents`
(`src/engine/ledger.ts`), following the `context_events`/`cache_observations` audit-table precedent —
single INSERT on the hot path, amortised retention (prune every 1000 inserts, keep newest 50k),
indexed on `(kind,at)`, `(order_id,at)`, `(at)`; stores kinds + small structured metadata only, never
message bodies (those stay in `messages`). Instrumented at the points that correlate with the known
instability: `session-runner.ts` emits `session_start`/`sdk_api_retry`/`session_interrupted` via a
thin optional `onEvent` handler (the pure SDK core stays ledger-free); `pipeline.ts` + `dispatch.ts`
record `api_retry`/`api_giveup` (with the resolved reset-vs-ladder delay — handoff issue 6) plus the
full dispatch lifecycle `dispatch_refused`/`dispatch_queued`/`dispatch_start`/`dispatch_abort`/
`dispatch_end` (the wedge/queue asymmetries — issue 7). Queryable via a new `/events [<kind>]`
operator command (`commands.ts`, mirrors `/recent`), surfaced on Telegram + web with zero frontend
changes. See `docs/superpowers/specs/2026-07-26-engine-event-log-design.md` +
`docs/superpowers/plans/2026-07-26-engine-event-log.md`. TDD throughout; full suite green (591).

**Worker SDK wrapper — live:** `session-runner.ts` now exposes one internal worker boundary
(`runOrder` / `startOrder`) with provider adapters behind it. The default `"subscription"` path is
the existing Claude Agent SDK adapter, unchanged: `query()`, streaming input, resume, interrupt,
`canUseTool`, in-process MCP servers, partial-message heartbeats, and API retry/cost handling. A new
`"codex"` own-work provider selects the OpenAI Codex SDK adapter (`@openai/codex-sdk`): starts or
resumes Codex threads in the target folder, streams Codex JSON events into Neo's message/activity
hooks, queues follow-ups as sequential turns on the same thread, and aborts with `AbortSignal`.
`profileDeps()` threads `providers.ownWork` through every launch path, so choosing Codex is a
`config.json` flip (`{ "providers": { "ownWork": "codex", "customerWork": "gemini" } }`). Boundary
kept explicit: Codex SDK does not expose Claude's `canUseTool` hook or Anthropic in-process MCP
shape, so Codex runs use Codex sandbox/approval policy and emit `worker_compat_warning` for
Claude-only run options; read-only judge runs translate to Codex `sandboxMode:"read-only"`.

**Trust command explicit targets — live:** `/trust` still defaults to the focused project, then the
always-on company, but it can now pre-trust an explicit open session name, existing absolute folder,
or bare project name under `/home`: `/trust [<project-or-folder>] [on|off]`. Unknown explicit targets
return a not-found message instead of silently toggling the focused project.

**Cross-SDK resume — fixed:** switching the worker SDK (`/sdk claude` after two days on Codex) left
every message failing with "✗ agent: the API failed (unknown) — the work is NOT done". The persisted
`sdk_session_id` for the company was a **Codex thread id**; the Claude SDK answered a resume on it
in ~1s with `result{ is_error:true, num_turns:0, errors:["No conversation found with session ID: …"] }`
and then threw. Neo read no HTTP status and no `result` text, classified it as an API error of kind
`unknown`, and gave up — and because the run died before it could mint a Claude id, the next message
resumed the same dead id: permanently stuck, on a healthy API. Two layers now:
*prevention* — session ids carry the SDK that minted them (`orders.sdk_provider`,
`open_sessions.sdk_provider`, `SessionInfo.sdkProvider`), and `canResumeWith()` refuses a proven
cross-SDK resume everywhere a resume is chosen (pipeline, dispatch, ingress, reply-routing, reload);
*recovery* — the runner reads the result's `errors[]`, treats "No conversation found" as a rejected
precondition rather than an API failure (never reported as one, never retried by the throttle
ladder), and restarts cold ONCE, replaying the brief plus anything queued so no work is dropped.
Ids with no recorded owner (written before this) are still tried — continuity is worth a round-trip,
and recovery re-mints a tagged id — so the stuck company self-heals on its first message after
reload. Verified against the real SDK end-to-end, not just fakes. TDD; full suite green (630).

**Operational limits config-ified — live:** the last hardcoded operational bounds moved into `config`
behind the usual env→file→default precedence, so tuning them is a `config.json` edit, not a code
change (every default preserves today's behavior). API-throttle recovery is now data-driven:
`apiRetryLadderMs` is the second-tier backoff ladder whose *length* also sets how many automatic
retries run (no separate count knob), `apiRetryJitterFrac` adds per-wait jitter so co-throttled
workers don't resync, and `apiCooldownMs` is an engine-wide hold on **new** background work after a
throttle report so retries + the scheduler can't amplify a rate-limit storm. Ledger retention is
capped by `routeKeep` (message→project routes) + `eventsKeep` (the `events` table), oldest rows
pruned in amortised batches with the ledger still the source of truth. The remaining assumed bounds
became knobs too — `codebaseMemoryListTimeoutMs`, `inboxListDefault`, `messageRoutesCacheCap`, and
`contextPolicy.cacheObsWindow` (the learned-cache-TTL rolling sample size). Full reference in
`docs/CONFIG.md`.

**Telegram delivery robustness — fixed:** three gaps in how worker progress reached the operator.
*(1) Long reports were silently dropped* — Telegram's `sendMessage` rejects any text over 4096 chars
(verified empirically), and the single-shot send fell through to a silent catch, so long/table-heavy
reports delivered only the short narration lines. `chunkText` + `deliverChunked` (`format.ts`) now
split on line boundaries under the 4096 cap, send each chunk as rich HTML, and hard-split to plain
text if the markup is rejected — never drop, only the first chunk is tagged. *(2) Tables broke across
chunks* — a plain line-boundary split orphaned a table's body rows from the header+separator that
`mdToHtml` needs to detect a table, so continuation chunks leaked raw `| … |` pipes. `chunkMarkdown`
is table-aware: it keeps a table whole where it fits, or splits on row boundaries and re-emits the
header+separator at the top of each piece, so every chunk is independently detectable and renders as
an aligned `<pre>` (the web-console `tables:"html"` path is unchanged). *(3) Tool results were
invisible* — the stream showed the `🔧 Bash: …` milestone but never the command's output.
`session-runner.ts` now surfaces a concise `↳ <output>` preview (`⚠️ ↳` on error, truncated to 600
chars) for the meaningful tools (Bash/web/MCP/Task), gated by a `tool_use` id→name map; navigation
(Read/Glob/Grep) and boring writers (Write/Edit) stay result-silent so the stream isn't a firehose.
Requires a daemon restart to activate. TDD; full suite green (655).

**Dispatch false-busy → deliver to an idle session — fixed:** a company dispatch to a live project
could report it "busy" and queue behind it even when the session sat idle between turns, because the
guard decided on the registry `status`. But `status` stays `"running"` for a live session's whole
lifetime — it flips to `"idle"` only when the entire run ends — so it can't tell a worker mid-turn
from one waiting for the next brief. A new turn-in-flight signal, `SessionControl.active()`, reports
the real state. The Claude runner counts turn boundaries: a message `delivered` to the SDK against
its `result` `completed`, with monotonic counters in the run scope so they survive a resume-missing
restart (which recreates the input channel). The Codex runner flips a flag around each
`consumeCodexTurn` — the same contract, so the busy/idle decision is provider-neutral. `dispatch.ts`
now branches on `active()`, not on `status`. An **idle** live session takes the brief **now** (its
input channel pulls it immediately, exactly like a fresh dispatch, so a free project is never parked
behind a false "busy"). A **mid-turn** session **queues** behind the in-flight turn, like an operator
reply, and the channel flushes it the moment that turn yields. A session marked `"running"` with
**no live control** — a stale mark, for example after control is lost on a reload — is **refused**
rather than enqueued into the void or started as a second concurrent run. The three outcomes record
distinct ledger events (`dispatch_delivered`, `dispatch_queued`, `dispatch_refused`). Requires a
daemon restart to activate. TDD; full suite green (657).

**Playwright browser MCP on every operator project worker:** operator project workers now get a
headless-Chromium **Playwright MCP** (`playwright-mcp --headless --isolated`) so a project can drive a
real browser for web and UI testing. `neoMcpServers` gained a `playwright` opt-in flag, and both
operator call sites in `pipeline.ts` pass it. The customer/ingress path (`ingress.ts`) passes no flag,
so browser automation never reaches customer-tainted work. The MCP is lazy — the browser launches only
on first tool use, so the idle cost per worker is one light stdio process. This needs the
`playwright-mcp` binary (`@playwright/mcp`) and a Chromium browser. The governor is unchanged:
Playwright tools are foreign MCP tools, so they still default-escalate — an interactive operator
dispatch asks for approval, and an autonomous path auto-denies. Needs a daemon restart to activate.
`tsc` clean, full suite green (657).

**Priority tags · decisions queue · secretary loop — nothing blocking is lost.** Neo runs many
projects and sends a high volume of messages; the operator muted the bot, so blocking questions got
lost in the noise. The engine now gives every outbound line a deterministic **priority** —
`decision`, `alert`, `result`, `progress`, or `done` (`src/engine/priority.ts`, pure, AI-free) — and
splits the output into two surfaces: a muted **firehose** (the admin DM) for `progress`/`done`, and a
high-priority **Decisions** channel (`decisionsChatId`, kept unmuted) for `decision`/`alert`/`result`.
The tag comes from intent the sender already has, never from reading prose: a worker raises a blocking
question through the `ask_operator` MCP tool (options → tappable buttons); a governor escalation
(Allow/Deny) is a decision too; dispatch/API/loop failures are alerts. Each is recorded in a durable
`decisions` ledger table, so the queue survives a restart. **Answering resolves and unblocks:** a
tapped option, a typed "Other" answer, or a plain Telegram **reply** to the decision message all mark
the row answered and **resume the raising project's session** with the answer, reusing the
reply-routing resume path (`deliverIntoFolder`/`answerDecision` in `reply-routing.ts`). An ignored
escalation stays OPEN — surfaced later, never silently dropped. Finally a **secretary** loop
(`src/engine/loops.ts`, opt-in, latest model) reviews the open queue on a cadence (`secretaryCron`,
default every 2h in waking hours), writes ONE warm digest to the Decisions channel, and flags items
past `secretaryStaleHours` as escalations; the engine renders the queue deterministically into the
prompt and the worker only phrases it (no AI in the engine, and the worker never mutates a decision).
The digest is silent when the queue is empty. The firewall holds by construction: `ask_operator`
attaches only on operator paths, so customer-tainted work can never raise a decision. Config knobs:
`decisionsChatId`, `decisionsKeep`, `secretaryCron`, `secretaryStaleHours`, `workers.secretary`
(`docs/CONFIG.md`). Built phase by phase, TDD. Going live needs a daemon restart (operator-gated).
`tsc` clean; full suite green (695).

**Structured questions + styled/colored operator messages.** Two follow-ups to the decisions work,
both about how operator Telegram messages look and how the engine asks. **(1) A first-class
structured-question path**, reusing the decisions machinery — not a parallel system. The SDK's native
`AskUserQuestion` tool used to hard-error ("Neo has no structured-question UI"); it is now SERVICED:
`buildCanUseTool` parses it into a `StructuredAsk` (`src/engine/structured-question.ts`, pure) and
raises a tracked decision with tappable buttons, then denies the tool with the same check-point +
STOP steer `ask_operator` returns (the worker suspends; the operator's tap/reply resumes it). This is
wired through a `RunHandlers.onStructuredQuestion` hook on the interactive + dispatched paths, gated
on `postDecision` — the SAME firewall gate as `ask_operator`, so customer-tainted work still gets only
the plain steer. The `ask_operator` MCP tool gains a `multiSelect` flag. A structured ask (1–4
questions, each 2–5 options, optional multi-select, always an implicit free-form "Other") is stored on
the decision row (`spec` column, migration-guarded) so it survives a restart; taps accumulate an
ephemeral selection (single-select resolves on one tap as before; multi-select / multi-question show a
`✅ Submit`), and answering resumes the raising session with the combined answer. The pure module owns
all the logic (normalize, callback encode/decode — backward-compatible with the legacy
`dec:<id>:<idx>` — selection reducer, keyboard spec); the frontend stays thin. **(2) Styled + colored
messages.** Telegram has no text colors, so "color" = one data-driven accent-emoji map keyed by the
existing priority (`PRIORITY_STYLES` in `priority.ts`: decision 🔵, alert 🔴, done 🟢; `progress` is
the silent firehose default). The accent is applied once at each surface's formatting boundary —
Telegram `sendFormatted` (`outboundTag` composes accent + `#project` tag) and the web mirror — so both
render consistently and degrade to plain text where rich markup isn't supported; the redundant
per-call-site ✓/✗ (pipeline) and ✅/⛔ (dispatch) glyphs are removed. Escaping is safe by construction
(the HTML `parse_mode` path escapes bodies and falls back to plain text if Telegram rejects the
markup — a metacharacter-heavy message still sends, proven by test). Built TDD, commit per piece.
Going live needs a daemon restart (operator-gated). `tsc` clean; full suite green (730; one
pre-existing env-only config test unrelated to this work).

**Result routing — the Decisions group carries important outcomes, not just questions.** A follow-up
on the same branch. The operator keeps the Decisions group unmuted and wants it high-signal: only
decision questions and important **outcomes**. Before this, a job's completion was tagged `done`,
which stayed in the muted DM firehose, so a finished dispatch was easy to miss. A new deterministic
`result` priority (`priority.ts`) routes to the Decisions group, styled ✅ RESULT. The split is by
**call site**, never by reading prose: a background **dispatch** completion (`dispatch.ts`, the
`"<name> finished: …"` line) is a `result` → group; an **interactive-turn** completion (`pipeline.ts`)
stays `done` → DM, because the operator is already in that conversation and an echo to the group would
be noise. Routine `progress` can never be promoted, so the group never gets streamed chatter. Built
TDD (result → decisions, progress → DM, group gets no routine progress). Going live needs a daemon
restart (operator-gated). `tsc` clean; suite green (one pre-existing env-only config test unrelated).

**Bug fix — answering a decision in the group no longer floods the group with progress.** Same branch.
When the operator answered a tracked decision **in the unmuted Decisions group**, the raising project
resumed but then streamed ALL its progress to the group instead of the DM. Root cause (two parts):
(1) `answerDecision` (`reply-routing.ts`) seeded the resume against the chat the ANSWER arrived on
(the group), so `deliverIntoFolder` homed the reopened Order + focus to the group. The decision row
already stored the ORIGINAL raising chat (`chat_id`, the DM) separately from `decision_chat_id` (the
group it was posted to). Fix: resume against `dec.chatId` (fall back to the answer chat), and return
the resolved `homeChat` so the frontend runs the resumed turn on the DM too. The answer
acknowledgement still lands in the chat the operator answered in. (2) Defense in depth: a new pure
`routeChat(priority, {cid, adminDm, group})` (`priority.ts`) makes a firehose (`progress`/`done`) line
divert to the DM even if a session's chat IS the group, so routine progress can NEVER reach the group
regardless of where a session is homed; `surfaceChat` now delegates to it. Built TDD (answer-in-group
→ resume-in-DM; group-homed progress → DM; decision/result still → group; both a tapped button and a
typed reply). Needs a daemon restart (operator-gated). `tsc` clean; suite green (same pre-existing
env-only config test unrelated).

**Matured operator decisions — the schema makes a shapeless question impossible to raise.** Same
branch. An `eticket_prod` worker raised a decision the operator called unclear: three separate
questions ("Scope / Granularity / Ingestion") mashed into one message, flat option chips, no context,
no recommendation. Root cause, in code: the `ask_operator` schema was `{ question: string, options?:
string[], multiSelect? }` — `question` is free text, so a worker crams several decisions into one
call; there is **no `context` field** for the root cause and **no `recommendation` field**; and
`options: string[]` is a bare label with nothing behind it. Prose guidance in the tool description
(the earlier self-challenge hardening — root-cause first, the industry-standard fix not a patch,
self-critique) nudged but never guaranteed the shape. The fix is a **schema-enforced matured
decision**: one `ask_operator` call now carries a crisp `title`, the `context` (what happened + the
root cause), 2–5 `options` that each state what they mean + their trade-off, and a `recommendation`
(which + why); the description adds *raise exactly ONE decision per call — never bundle several*. Zod
`.min(2)` + required fields reject a shapeless or bundled question at the tool boundary, so the SDK
hands the worker a validation error and forces a well-formed retry — that is the hard guarantee
(depth is still only nudged, not proven). It **enriches, does not fork**: `StructuredQuestion` gains
`optionDetails`/`recommended`, `StructuredAsk` gains `title`/`context`/`recommendation`, but `options`
stays the index-addressed `string[]`, so every existing path (callbacks, `applyTap`, `answerText`,
`keyboardRows`, the legacy flat form) is untouched; the new fields ride in the same `spec` JSON column
and old rows degrade gracefully. `maturedAsk` (`structured-question.ts`, pure) normalizes the tool
input into the single-question ask; `decisionBody` renders the title, the root cause, each option as
`• label — detail` (⭐ on the recommended one), and a `Recommendation:` line; `fromAskUserQuestionInput`
now keeps the SDK-native option `description` as its detail (it used to throw it away), so native
structured questions render just as richly. AI stays out of the engine — it only validates shape,
renders, and routes; any *writing* of context/recommendation is the worker's job. The **maturing
reviewer** (a fresh worker that sharpens a shallow ask before it posts) is designed as the next phase
on the same choke point (`raiseOperatorDecision`), not built. Design doc:
`docs/superpowers/specs/2026-09-09-matured-decisions-design.md`. Built TDD (schema rejects the bare/
bundled/contextless/recommendation-less forms; `maturedAsk` builds + aligns details and the
recommended index; `decisionBody` renders + degrades). Going live needs a daemon restart
(operator-gated; the tool schema + description are read at worker launch). `tsc` clean; full suite
green (750).

**Two-phase design→build worker flow — dispatched work is designed before it is built.** Same
branch. The dispatch preamble (`briefWithProjectDocs`) told every worker to "use the superpowers
skills for the shape of work at hand" — a flat list that let a worker go straight to code. It now
steers the worker through **two phases**. **DESIGN** first: before writing code for any feature or
non-trivial change, sharpen the domain model with the model-invocable **`domain-modeling`** and
**`codebase-design`** skills — define the real terms and write/update the project's `CONTEXT.md`
glossary, record each genuine design decision as a short ADR (rejected alternatives included), then
synthesize a concise spec (acceptance criteria + edge cases) and design it as one clean seam (a lot
of behavior behind a small, testable interface); use `brainstorming` → `writing-plans` for the plan
and `systematic-debugging` to root-cause a bug first. **BUILD** second: implement against that spec
with `test-driven-development` (the failing test first, per acceptance criterion), then
`verification-before-completion` + `requesting-code-review` before claiming done. A trivial mechanical
edit may skip the CONTEXT.md/ADR step but must say so. The two design skills are the model-invocable
half of Matt Pocock's skill set, adopted 2026-09-10 and pinned into `~/.claude/skills` on the `user`
settingSource with a `PINNED.txt` provenance note; the interactive-only ones
(`grill-with-docs`/`to-spec`/`to-tickets`, all disable-model-invocation) are deliberately NOT named
to workers — a governed autonomous worker cannot invoke them. Evaluated in a dev-desk trial (memory
`mattpocock-skills-evaluation`): the design phase's highest-value output was making a "total order"
tiebreak explicit — exactly the eticket Sindibad nondeterministic-group bug class. Built TDD (a new
`dispatch.test.ts` assertion: the preamble names `domain-modeling`/`CONTEXT.md`/`codebase-design`
before `test-driven-development` and omits the disable-model-invocation skills). Going live needs a
daemon restart (operator-gated; the preamble is read at worker launch). `tsc` clean; full suite green
(751).

**Engine bug: dispatched workers killed while waiting on a background wait; "permission stream"
hiccups are SDK-side, not ours.** Branch `fix/dispatch-stall-background-wait`. A waselni go-live
worker reported the permission stream "erroring on repeated calls — a harness hiccup, not a CI
problem," then went idle on a background Monitor and was aborted by the 5-minute stall detector
(ledger `dispatch_abort` `limit:"stall"`, 2026-09-13 13:05 + 14:19 UTC). Root cause, two layers.
**(1) The permission-stream errors are SDK-side.** Every tool call — even an auto-approved one — is
routed through the SDK's `canUseTool` control-request protocol over the child `claude` process's
stdio; on a long, high-volume session (hundreds of `gh run view`/`sleep` calls) that control stream
transiently errors. Our governor never threw: **zero `approval_error` events all-time**, and waselni
is a *trusted* folder, so `autoApprove` returns allow instantly with no escalation round-trip.
`buildCanUseTool` is already hardened (stateless + try/catch fail-safe + self-heal), so the worker
recovered — the "harness hiccup" it described. Pinned to SDK `0.3.270`; the mitigation is fewer,
shorter calls per session (below). **(2) The stall abort of a non-hung worker is ours, by contract.**
The dispatch liveness monitor bumps `lastActivityAt` only when the SDK generator yields an event
(`onHeartbeat` fires on every streamed event; also `onMessage`/`onActivity`/`onTurnComplete`, and the
clock is held through engine-driven API-retry waits), and aborts at `t - lastActivityAt >= stallMs`
(default 5 min, `dispatch.ts`). A single step that blocks silently — a background wait/Monitor, a
long `sleep`, `gh run watch`, tailing logs — yields no events for its whole duration, so a worker
that is merely *waiting* looks identical to a hung one and is killed. The SDK exposes no in-tool-call
progress signal (`includePartialMessages` streams assistant tokens, not tool execution), so the
engine cannot observe liveness inside one opaque call. Rejected the engine-timer "fixes" — counting
an in-flight tool as activity, or raising `stallMs` — because they blind the detector to genuinely
hung tool calls, trading a precise guard for up-to-ceiling (2 h) hangs. The correct fix is the
**behavioral contract**: the dispatch preamble (`briefWithProjectDocs`) now forbids background
waits/Monitor and requires short FOREGROUND polling (status check → brief `sleep` → check again, each
under 90 s) and finishing within the single-shot run — so tool-call boundaries keep the heartbeat
fresh while the detector still catches true silence. What counts as "activity" is unchanged (any
streamed SDK event); what changed is the worker contract that keeps those events flowing. Built TDD
(a new `dispatch.test.ts` preamble assertion for the no-background-wait / poll-in-foreground /
single-shot rule; an `approval-resilience.test.ts` guard that 300 repeated trusted calls auto-allow
with no state leak, pinning that repeated-call robustness is ours-clean). No CONTEXT.md/ADR files (the
repo has no ADR convention; this is a one-line contract + guard-test edit) — the decision and its
rejected alternatives are recorded here and in memory. Going live needs a daemon restart
(operator-gated; the preamble is read at worker launch). `tsc` clean; full suite green (752).

**Engine bug: the interactive reserve was gating the wrong side — the operator's own turn was
throttled while background dispatches ran unchecked.** On 2026-09-13 at 16:50 UTC the operator's
`/open /home/waselni say hi back` was answered `throttled: protecting interactive headroom — try
again shortly`. Root cause: `handleMessage` — the operator's interactive entry point — called
`meter.shouldThrottle()` (`pipeline.ts:263`), the same class-blind predicate the loop scheduler
uses for background work. The meter is a single in-memory pool over a rolling 5 h window
(`budgetWindowUsd` 20 × `1 - subscriptionInteractiveReservePct` 0.2 = a $16 background allowance),
and the daemon had been up since 06:37 UTC, so the window held every dispatch charge of the day:
$0.76 + $11.89 + $15.56 + $4.35 + $9.82 = **$42.39 against $16**. Every one of those dollars was
background dispatch work; the operator was refused by a guard whose entire purpose is to keep room
*for* them. The mirror image was also true and is the other half of the bug: `dispatchToProject`
checked `draining` and the API `cooldown` but **never** the meter, so background dispatches kept
starting while over budget — the reserve was enforced against exactly the wrong party. Notably the
API-cooldown gate next door had the invariant right all along and said so in a comment
(`api-retry.ts:12-14`, `daemon.ts:70-73`: "the operator's own interactive messages are never held —
that's the headroom"); the budget guard simply contradicted it.

The fix makes **work class** a first-class domain term (`CONTEXT.md`): an order is either an
*interactive turn* (the operator is waiting) or *background work* (dispatch, loop, scheduler,
secretary, dream), orthogonal to `source`. `Meter.shouldThrottle` is renamed
**`shouldThrottleBackground`** so the class is in the name and no call site can gate an operator
turn without reading obviously wrong; the interactive gate at `pipeline.ts` is deleted outright, the
matching gate is added to `dispatchToProject` (refusal recorded as `dispatch_refused` /
`reason: "budget"`), and the interactive retry gate no longer passes `throttled` — the background
reserve must not cut the operator's own retry short. Rejected: giving interactive turns a *higher*
engine-side threshold (an interactive turn hitting any engine-local ceiling means the reserve
failed), and keeping one predicate with a per-call-site flag (that is the shape that produced the
bug — a flag defaults, a name cannot). The engine now has exactly one authority that may refuse an
operator turn: Anthropic. When a rate-limit window is actively `rejected` with its real `resetsAt`
still ahead, the turn is **warned** with the wall-clock reset time and started anyway
(`apiExhaustionWarning`) rather than refused on a possibly stale snapshot — failing closed on the
operator is precisely the failure being removed, and the existing retry path already reports a real
refusal honestly. Background work is what gets held meanwhile. Built TDD (four failing tests first:
an interactive turn starts at $42-over-$8; its API retry is not suppressed; the rejected-window
warning names the reset time and still starts; and a background dispatch *is* held at that same
usage, with a companion test that it still runs under the reserve). Self-review caught one thing the
first cut got wrong: reading the windows via `usage.snapshot()` would have put a full walk of
`~/.claude/projects` — every transcript re-read — on the path *every* operator message takes, so
`UsageMeter` grew a cheap in-memory `rateLimits()` accessor and the interactive gate uses that;
`snapshot()` stays for `/usage`. A review pass then caught five more: the warning fired only on
`/open` (most operator messages are plain-text follow-ups that return from branch 1, so it moved to
the top of `handleMessage`); it was sent at `"alert"` priority, which would repost an identical line
into the unmuted Decisions channel on every message for the hours a window lasts (now default
priority, the operator's own chat); it claimed "background work is held meanwhile", which is simply
untrue (removed); the dispatch gate sat *before* `resolveProject`, so a typo'd project reported a
budget hold instead of "not found" (reordered); and `budgetHoldMessage` claimed the dispatch would
"go through after the window rolls off" when nothing queues or re-issues it — it now names the real
spent-vs-allowance figures, says the work was dropped, and points at `/open`. The same pass found a
pre-existing bug this change newly exposes: `resolveApiRetryDelayMs` treated any window that was not
`allowed` as governing, so an `allowed_warning` (merely *approaching* a limit) made a retry wait out
the full reset — up to 7 days on a `seven_day` window. Harmless while the interactive retry was
short-circuited by the budget gate; reachable the moment that gate was removed, so it now governs
only on `rejected` (or a bare future reset), with a test.

**The calibration is the operator's call and is deliberately not guessed.** `dispatchToProject` has
exactly one caller — the company session's `dispatch` tool — so a hold lands on work the operator
just asked for conversationally, one hop from their message. At the `20` default the background
allowance is $16 while real dispatches measured on this box cost $10–35 each, so one dispatch can
arm the hold for the rest of the window. The gate is what was asked for and is correct; the dollar
figure is a cost decision, so `docs/CONFIG.md` states the real cost range and leaves the number
alone. Decision recorded in `docs/adr/0001-interactive-reserve-gates-background-work-only.md` — the
repo's first ADR, which also notes the unbuilt follow-up (work class following the *originating
trigger*, so an operator-requested dispatch inherits `interactive`). `tsc` clean; full suite green
(761). Going live needs a daemon restart (operator-gated).

**Work class now follows the originating trigger, so a conversational order is never held.** The
operator took the follow-up the ADR above had left unbuilt, and closed the calibration question with
it rather than with a bigger number. The reasoning: `dispatchToProject` has exactly one caller — the
company session's `dispatch` tool — and that session is one hop from the operator's own message, so
classifying by *mechanism* ("a dispatch is background work") meant the reserve would hold nearly
every order the operator typed conversationally. At the `20` default that is a $16 allowance against
real dispatches measured at $10–35 each; no dollar figure repairs a rule that counts the operator's
own work against a reserve held *for* them. So the rule changed, not the number: work is
`interactive` or `background` by **what triggered it**. `handleMessage` — the operator's only entry
point, since every caller uses the default `source: "neo"` — launches `interactive` workers, the
`dispatch` tool inherits the class of the worker calling it, and a sub-worker inherits it again;
`background` is scheduler-fired work (loop fires, cron/automations, the secretary, the dream sweep)
plus the customer-brief ingress run, where nobody is at the keyboard either. The class is decided
ONCE per worker launch (`pipeline.ts` interactive, `ingress.ts` background) and captured in the
tool's closure, so no call site re-derives it and no mechanism can imply it.

The seam is one function: `heldByReserve(workClass, meter)` in `budget.ts` — the single answer to
"does the interactive reserve apply to this work?" — used by both the dispatch gate and the sub-run's
API-retry gate, which previously cut an operator-originated retry short on the same predicate. Beside
it sits `DEFAULT_WORK_CLASS = "background"`, pinned by its own test: unclassified work is background
on purpose, so a forgotten wiring can only ever *over*-protect the reserve (a visible hold that names
its spent-vs-allowance numbers and that `/open` bypasses) and can never silently switch the guard off.
That default is the one deliberate concession — making the class a required field would have touched
~60 existing test call sites for no behavioural gain. Every `dispatch_*` event now carries
`workClass`, so `dispatch_end`'s existing `costUsd` splits into interactive vs background spend with
no new accounting. Rejected along the way: raising `budgetWindowUsd` (treats a classification bug as a
calibration problem — the same refusal returns one busy day later), and gating on whether an operator
session is live (liveness is not the question; the company sits registered and idle forever, so that
rule would read "almost always interactive" by coincidence rather than by intent). Two honest limits
are recorded in the ADR: loop workers hold no `dispatch` tool today, so a loop-originated dispatch is
currently unreachable in production — it is wired and tested anyway, so the day a loop gets the tool
it is background without anyone remembering to make it so; and because the class is captured per
*launch*, a message that queues as a follow-up into an already-live worker inherits that worker's
class, a seconds-wide window that only an operator message landing mid customer-brief run can hit.
Built TDD (eight failing tests first: three on `heldByReserve`, one pinning the default, and four in
`dispatch.test.ts` — an interactive dispatch starting at the very usage that holds a background one,
the fail-safe default, the class riding on the events, and the `dispatch` tool inheriting its
session's class, proven by invoking the real MCP handler against a mid-turn folder so the brief
queues instead of spawning a worker). ADR 0001 amended with the new rule, its rejected alternatives
and its consequences; `CONTEXT.md` gains **originating trigger** and re-scopes *interactive turn* /
*background work* / *dispatch*; `docs/CONFIG.md` and `README.md` now say `budgetWindowUsd` governs
background work alone. `tsc` clean; full suite green (769). Going live needs a daemon restart
(operator-gated) — the running daemon still classes every dispatch as background.

**Telegram group commands + SDK reproducibility:** `handleCommand` now accepts Telegram's
group-chat command form (`/command@bot_username`) by stripping the bot suffix before command
lookup; `/sdk@neo_bot codex` therefore switches the provider exactly like `/sdk codex` instead of
falling through into ordinary work. The Claude Agent SDK dependency is now pinned to `0.3.270`
rather than floating on `latest`, making installs reproducible while retaining the version in the
lockfile. Built TDD (the suffixed `/sdk` path switches the configured provider).

**The engineering baseline is now engine-carried, not brief-carried (2026-09-18).** The operator's
hard rule — non-standard code is a failure even when it works (the five items are listed once, in
`CLAUDE.md`) — lived only in this repo's `CLAUDE.md`. A dispatched worker loads the *target*
folder's `CLAUDE.md`, never Neo's, so the baseline reached a worker only when whoever wrote the
brief remembered to type it. `briefWithProjectDocs` now carries it alongside the other standing
instructions (project docs, codebase-memory first, design→build, challenge yourself, stay alive),
phrased tightly and stack-neutrally ("or the stack's equivalent") because targets range from an
Expo app to a Go service to this engine. Rejected: copying the baseline into every project's
`CLAUDE.md` (N copies drift; new projects start without it) and enforcing it in the governor (it
gates tool calls, and "is this i18n'd?" is a judgment about a finished change, not a tool
decision) — see `docs/adr/0002-engineering-baseline-lives-in-the-dispatch-preamble.md`;
`CONTEXT.md` gains **dispatch preamble** and **engineering baseline**. The preamble grows 3627 →
4311 chars (~1080 tokens, charged on every dispatch), so a second test pins a 5000-char ceiling —
a new rule must be phrased tightly, not appended as prose. Built TDD (a preamble assertion per
baseline item + the size ceiling). `tsc` clean; full suite green (772). Going live needs a daemon
restart (operator-gated) — the preamble is read at worker launch.

**Neo can tell a working session from a wedged one (2026-09-18).** The operator caught the engine
lying in both directions on the same day: `sessions` reported `adminli · running · waiting for 10h ·
up 1d` while adminli was healthy and answered the next brief 3.4 s later (the company read that as
wedged and offered to restart a working project), a worker hung ~9 minutes on an interactive `cp -i`
prompt with nothing noticing, and dispatch refused healthy projects as "busy — queued" / "busy but
no live handle". One defect underneath all of it: the engine held several partial signals and no
authoritative one. `status` is entry lifecycle and reads `running` for a session's whole life;
`activity.since` is the age of a *label*, which between turns is `waiting`; `lastActivityAt` was fed
only by completed tool calls; and `onHeartbeat` — the one handler that fires on *every* streamed SDK
event — was wired solely to a local variable inside `dispatch.ts`, where nothing else could read it.
`active()` was `delivered > completed`, so any turn ending without an SDK `result` (an interrupt, a
stream error, the resume-missing restart) left a session reporting busy **forever**.

The fix is one seam: `src/engine/liveness.ts` decides, purely, from two clocks — **last activity**
(any streamed event; the only thing alive-or-wedged may read) and **last output** (reported, never
judged) — plus whether a turn is in flight and whether the operator owes an answer. It yields one
state: `starting` / `working` / `quiet` / `idle` / `awaiting-operator` / `wedged`, and every surface
(`/list`, the `sessions` tool, the web console, dispatch's busy replies) renders that word and both
ages. `running` is gone from operator text. A session between turns is `idle` at any age; the gap
between "registered" and "worker attached" (folder indexing + the context gate — minutes on a big
repo) is `starting`, not "appears busy". Escalations and raised decisions mark the session blocked,
so the dispatch stall monitor pauses instead of aborting a worker that is waiting on the operator,
and the watchdog swaps its blanket "label is `waiting` → never alert" exemption (which made a
session wedged *at* a turn boundary undetectable) for the correct one. Every abort/alert records its
evidence first — both ages, the label, the turn state, the queue depth, and a cheap `looksLikeStdinWait`
read that names a `cp -i`-shaped hang. Thresholds are config (`liveness.wedgedAfterMs`,
`quietAfterMs`). See `docs/adr/0003-one-activity-clock-one-derived-session-state.md`; `CONTEXT.md`
gains the whole vocabulary. Built TDD (41 new assertions across liveness, registry, session-runner,
session-status, watchdog, dashboard and the dispatch wiring). `tsc` clean; full suite green (813).
Going live needs a daemon restart (operator-gated).

**A loop can be authored from the CLI, and the first operator-authored project loop is live
(2026-09-29).** Loop definitions have been data since 2026-06-28, but the only door was
`/api/loop/*`, which is admin-session-gated. An agent working in this repo on the operator's behalf
therefore could not author a loop, and the tempting shortcut was hand-written SQL into `loop_defs`.
`tools/create-loop.ts` is the same engine one door down: `validateLoopInput` → `createLoop` → the
ledger, so the `/home` folder fence and every validation rule apply exactly as they do from the
console. `effectiveLoops()` re-reads `loop_defs` on every scheduler tick, so a loop written this way
needs **no restart**. The input file may carry `promptFile` (resolved beside the input file) instead
of `prompt`, because a loop prompt is long (see below) and a long brief belongs in reviewable
markdown, not in one JSON string — one source of truth, not two. Two cleanups rode along:
`LEDGER_PATH` moved into `ledger.ts` (the literal was repeated three times in `daemon.ts`, and
`memory-bootstrap.ts` carried a "no shared constant exists yet" note), and `tools/` joined
`tsconfig.json`'s `include`, so a tool without a test is still typechecked. Built TDD (8 assertions
in `tests/create-loop-tool.test.ts`: the validated path the scheduler then sees, the folder fence
writing nothing, `--update` refusing to clobber an existing loop, `promptFile`, and unreadable input
reported rather than thrown).

The first real project loop exposed what the loop path does **not** do. `waselni-store-readiness`
fires daily `0 6 * * *` (06:00 server-local/UTC ≈ 09:00 Asia/Baghdad) on `/home/waselni` with a judge
goal, 30 iterations, $12 per fire and `freshSession: true`; its state lives in
`docs/store-readiness.md` in the waselni repo, so the FILE is the memory, not the session (definition
checked in at `docs/loops/waselni-store-readiness.json` + `.prompt.md`). A loop's prompt is a
**standing brief**: `runProjectLoop` puts `LoopDef.prompt` into `Order.task` verbatim
(`project-loop.ts:60`), so there is no dispatch preamble — no engineering baseline, no
read-the-project's-docs instruction — `loopRunExtras` attaches `mcpServers` only for the dream loop,
so there is no `ask_operator`, and escalations are auto-denied rather than asked. Everything a
dispatched brief gets for free, a loop prompt has to carry itself: the engineering baseline, the
project's own rules, the reuse-the-existing-pipeline rule, the never-push/deploy/submit rule, an
ask-once protocol for operator-blocked items, and the governance envelope the worker runs under. See
`docs/adr/0004-a-loop-prompt-is-a-standing-brief.md`; `CONTEXT.md` gains **standing brief**.
Rejected: wiring `neoMcpServers` + `briefWithProjectDocs` into the loop path. It is the better
long-term answer, but it is an engine change needing a restart, and it silently re-prices every
existing built-in loop.

Two gaps stay open, each needing an engine change and therefore a restart. **Loop workers have no
`ask_operator`**, so a blocked item can only leave as the worker's reply text — which does reach the
operator's chat, tagged with the loop's `#project`, but is not a decision the engine tracks. **The
declared budget is not the whole cost:** `runLoop` sums only `iterate()`'s `costUsd`
(`loop-runner.ts:54`) and never the judge run between iterations, so real spend is roughly
`budgetUsd` plus one judge run per iteration, and `Bounds.budgetUsd`'s "incl. judge runs" comment
(`project-loop.ts:16`) is wrong today. Related and minor: `judgeGoal` accepts `timeoutMs` and never
reads it (`goal.ts:73`), so a judge run is effectively unbounded. `tsc` clean; full suite green
(826).

**The governor runs before settings allow rules (2026-10-01).** Neo governed tools only through
`canUseTool`. The SDK runs a project's `.claude/settings.json` allow rules *before* `canUseTool`, and
workers load project settings. A live probe through the real `runOrder()` proved the bypass on SDK
0.3.286: in a trusted folder that allows `Bash(git:*)` (as `/home/mirshad` does), `git push --dry-run`
ran with zero governor calls. The probe also found that allow rules apply only in a *directly*
trusted folder, which is why an untrusted `/tmp` scratch showed no bypass at first. The fix adds
the governor as a `PreToolUse` hook (`buildGovernorHook`). Hooks run first. The hook shares
`decide()` with `canUseTool`. It gives no opinion on an allowed call and returns `ask` on anything
else, which sends the call to `canUseTool`, where escalation, trust, AskUserQuestion and the
fail-safe deny live. It is synchronous and never throws, because a throwing hook fails open (also
proven live). `permissionMode: "default"`, `canUseTool` and `hooks` now go last in `sdkOptions`, so
no per-run field can replace them. One seam covers every Claude launch path. Re-run against the fix,
the same probe saw `git push` escalated and denied, also inside a team subagent. See
`docs/adr/0006-the-governor-runs-as-a-pretooluse-hook-first.md`. Built TDD (17 new tests). `tsc`
clean; full suite green. Going live needs a daemon restart (operator-gated).

**Dispatches have no time limit and always report to the company (2026-10-04).** A dispatch had a
15-minute default ceiling, a per-call `timeoutMinutes`, and a 2-hour hard cap. The operator asked
for no limits, because some tasks take hours. An eticket-v3 plan run also "stopped silently". The
ledger and transcript showed the real cause. The worker ran its plan with background subagents.
Dispatch read the first turn's `result` as the end of the brief and closed the worker's input
channel. The company's next brief was then "delivered" into the closed channel and dropped without
a word. The fix removes the wall clock (`dispatchTimeoutMs`, `dispatchTimeoutMaxMs`,
`timeoutMinutes`). The only automatic abort is now the stall limit, which fires on true silence.
"Done" now means settled: long-running Claude sessions set
`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, and the runner follows `session_state_changed: idle`, so
`active()` stays true while background agents work. A closing session refuses a brief out loud. A
progress digest (`dispatchProgressMs`, default 10m, engine-built, no AI) goes to the operator and
the live company. Final results go through a durable dispatcher inbox (a ledger table). They are
delivered to a live company, or wake an idle one. Undelivered results are prepended to the
operator's next message to the company. An abnormal end says where it stopped (last commit, latest
note, last activity). At boot, dispatches the previous daemon never finished are reported the same
way. See `docs/adr/0007-a-dispatch-has-no-wall-clock-and-always-reports-to-its-dispatcher.md`.
Built TDD. `tsc` clean; full suite green. Going live needs a daemon restart (operator-gated).

**Per-project todo queue (2026-10-04, ADR-0008).** The operator asked for a todo list per project:
when a project is busy, more tasks wait and run one by one after the current task completes.
Before, a dispatch to a busy project pushed the brief into the running session's input channel. That
queue was invisible, in memory only, lost on reload, and released at a turn boundary, not at task
end. Now every brief the company dispatches is a durable todo in the ledger (`project_todos`). A
brief for a busy project, or one whose queue is non-empty or paused, waits in order, and the company
gets "queued as #N for <project>, position P" at once. The next todo starts when the current dispatch
run ends (the SDK-settled end from ADR-0007), after its result reached the operator and the
dispatcher. The dispatcher's result says what the queue does next. A bad end applies `todoOnFailure`
(`continue` by default, or `pause`). At boot, a todo still marked running is failed with its stop
point; queued todos resume in order from the heartbeat tick. Control: the company's `todo` tool,
`/todo` for the operator (Telegram and the web compose box share it), and a Queue tab in the web
console. Each release sends one line ("eticket-v3: done #12, starting #13 'fare step UI'").
Built TDD. `tsc` clean; full suite green. Going live needs a daemon restart (operator-gated).
Code-review pass fixed three things. (1) A dispatch run that threw before it had a result (for
example, the worker failed to launch) left its session and its todo `running`, so that project's
queue stopped until a restart. Dispatch now closes such a run as failed through the normal exits,
and the next todo starts. (2) `cancel` of a running todo trusted the registry, which reads the
session idle a moment before the run's end reaches the queue. The queue now tracks its own live
runs, and clearing a really stale todo releases the next one at once. (3) `/todo` refuses loose
input: ids must be plain digits (`0x2` and `2e0` were accepted), extra words give the usage line,
and verbs ignore case.

### Toolchain auto-updater (ADR-0009, 2026-10-04)

Neo keeps its own toolchain current: the worker Agent SDK pin, the Claude Code plugins, and the MCP
servers workers launch. It is a deterministic engine job on the heartbeat (`updates.everyMs`,
default 24 h), not an AI loop. The SDK bump runs on its own branch and worktree and fast-forwards
`master` only when `tsc` and the tests are green. Plugin and MCP changes wait until no session runs,
are verified after the change (plugin validate; MCP `initialize` + `tools/list`), and roll back on a
failed check. A release whose notes flag a breaking change is held for `/updates apply <item>`. A
pin in another project's `.mcp.json` is reported, never edited. Nothing restarts the daemon. A
scheduled run reports only what is new. `/updates` steers it from Telegram and the web console.
Also: `@openai/codex-sdk` is now pinned to the exact `0.145.0` it was already resolving to, not
`latest`. Built TDD; `tsc` clean, full suite green. Going live needs a daemon restart (operator-gated).

**New projects start trusted (2026-10-02, operator choice).** The operator asked for `/trust` to be
on by default for new projects. "No row" still means *not trusted*, because changing that would have
given full auto-approve to every existing project at once. Instead each row in `data/trust.db` is a
folder Neo has **seen**, with `state` `on` or `off` (schema `user_version` 1). The migration keeps
legacy rows `on` and, once, records every folder in the ledger's order history (`ledger.folders()`)
as `off`, so no existing project gains auto-approve. `/trust off` now writes an `off` row instead of
deleting one, so the choice is remembered. The new `noteProject(folder)` gives a never-seen folder a
row (`on` when the new `trustNewProjects` config key is set, default `true`) and leaves a seen folder
alone. `noteProjectStart` calls it at every operator session start (`pipeline.ts` `startSession`,
`dispatch.ts` `dispatchToProject`) and records a `trust_default_on` ledger event when it trusts a
folder. The firewall does not move: a `source:"customer"` order never seeds trust, and the customer
path's `denyAllTrust()` has a `noteProject` that never trusts. See the 2026-10-02 amendment in
`docs/superpowers/specs/2026-06-20-trust-idle-and-files-design.md` and `trustNewProjects` in
`docs/CONFIG.md`. Built TDD (new cases in `trust`, `pipeline`, `dispatch`, `ledger` and `config`
tests). The trust store opens at daemon start, so going live needs a restart (operator-gated).

**Tool-step lines stay off Telegram on every path (2026-10-02).** The flood-control change put the
`telegramToolSteps` filter inside the session `send()` only. Tool lines reach Telegram through every
worker `onMessage`, and three paths skipped `send()`: scheduled loops (`sendOperatorLine`), loops
started from Telegram (`/loop`, the ▶ button: raw `sendMessage`), and company briefs
(`sendFormatted`). The filter now lives once at the worker-output egress: `sendFormatted` and
`sendOperatorLine` each take `toolSteps` and default to dropping tool lines. Every call in
`startTelegram` goes through one `sendWorkerLine` with `cfg.telegramToolSteps`. The scheduled-loop
mirror still sends tool lines to the web console. The test fixtures also gained the two flood-control
fields that the base commit left out, which had made `tsc` red. Built TDD (7 new tests). `tsc` clean;
full suite green (881). Going live needs a daemon restart (operator-gated).

**Trust never lifts the fence (2026-10-04, ADR-0011).** Two branches built "new projects start
trusted". `master` now has both, with one trust store: the store from `207aed4` (the schema the live
`data/trust.db` uses) and the governor part of `4b7848c`. `decide` marks an out-of-folder
Write/Edit as `fenced`. `buildCanUseTool` auto-approves only when the verdict is not fenced and the
order source is not `customer`, so only the operator can approve a fence escalation. `/trust on` now
says that writes outside the folder still ask. The store from `4b7848c` was rejected: it reads any
row as trusted, so the eight live `off` rows would become trusted. Tests: `tests/trust-fence.test.ts`.
Going live needs a daemon restart (operator-gated).

**Out-of-folder writes pre-approved; approvals never wait forever (2026-10-06, ADR-0012).** The
fence stalled gold for 4h+ and waselni for 7h on a worker's own memory or `/tmp` writes. The
operator gave a standing approval. New `governor.outOfFolderWrites` (default `"allow"`) allows
those writes for all own work. Customer work and ingress keep the fence, and tainted briefs keep zero
tools. Every operator approval now goes through `patientApproval`: a reminder every 30 min and a deny
after 2 h (`governor.approvalRemindMs` / `approvalTimeoutMs`). Tests:
`tests/governor-out-of-folder.test.ts`, `tests/approval-patience.test.ts`. Going live needs a daemon
restart (operator-gated).

### Engine error containment (ADR-0010, 2026-10-04)

One error no longer takes the engine down. An audit found no process error handlers, no grammy
`bot.catch`, about 15 Telegram sends with no `.catch`, and SQLite with no `busy_timeout`. The log
showed three crashes from them. Now every unit of work contains its own failure, and an engine fault
goes to the log (with the stack), an `engine_fault` event, one deduplicated alert, and the company's
queue to investigate. Each heartbeat step is isolated and the tick always re-arms. Every Bot API call
(the bot, loop output, alerts) goes through the one Telegram flood gate, which logs failures. All SQLite
stores use WAL + `busy_timeout`. A health check reports event-loop lag, memory and ledger reach once
on a change. Only a startup failure exits. Also fixed: the Telegram inbox send waited for an
Allow/Deny press that grammy could not deliver while the handler waited (a deadlock). Fault-injection
tests cover every wired path. Going live needs a daemon restart (operator-gated).

Code-review fixes (same day): the company handoff is capped at 3 an hour and fault signatures ignore
digits, so a flood ban cannot loop through the company. Telegram polling exits only on 401/409; any
other stop restarts polling. Inbox Send is idempotent on a new `draft_version` (double tap → busy,
edited or already-sent draft → stale), for web and Telegram. The context handoff is contained. The
branch's own 429 retry was dropped for the existing flood gate, and the Telegram tests now run
through it (grammy `client.fetch`).

### Web console freeze fixed (2026-10-06, ADR-0014)

The web console froze after a day of uptime. The engine replayed every feed event since boot to
each new connection (9,729 events, 3.6 MB), and the page rescanned all rows and forced a layout
per event: a 46 s long task, then no response. The feed is now a bounded replay window
(`webFeedWindow`, 500) with SSE ids, so a reconnect resumes after `Last-Event-ID`. The page keeps
the same window and does O(1) work per event. `/api/state` no longer re-parses whole session
transcripts (10–37 MB) on each poll: `sessionContext` parses only the appended bytes (0.6–0.9 s →
~20 ms). Going live needs a daemon restart (operator-gated).

### Context % over 100% fixed (2026-10-06, ADR-0013)

The console showed 235–306% context for waselni, gold and eticket-v3. The sessions were at 47–71%.
Transcripts report `claude-opus-5-5` (the SDK strips `[1m]`), and the window table only had a 200k
default, so every Opus 5.5 session (1M window) read five times too full. The gates used the same
number: 519 `clear` verdicts since 2026-07-08, only 2 of them truly at 85% of 1M. Each `clear`
dropped a session with no handoff note. The window now comes from the SDK's
`result.modelUsage[*].contextWindow`, kept per model in the ledger, with the operator override on
top. Going live needs a daemon restart (operator-gated).

### Context sweet spot (2026-10-06, ADR-0021)

A live session was measured only when its run ended or at the next resume, so it grew without a
check. Handoffs then ran lazily against a cold cache, and 8 of 47 fresh sessions told to read
HANDOFF.md never did. Now the policy is asked at three boundaries: `resume`, `settled` and
`checkpoint`. The band comes from transcript data: sweet spot 40%, checkpoint 60%, emergency 90%.
A settled session above 40% is handed off at once, while its cache is warm. A heavy session is
steered at a safe, committed checkpoint through the governor hook to write its note, and a
continuation starts fresh with the note inline. The note has fixed sections plus engine facts from
git. A resumed session's orientation (model calls to its first edit) is measured. A message sent
while a session closes is no longer dropped. Going live needs a daemon restart (operator-gated).


### Trace spine (2026-10-06, ADR-0015/0016)

Neo could not answer "why did this happen?". Now every message has an id and a short ref (like
`m4g2`), and messages join threads. A reply-to in Telegram, or the web composer's thread, joins
that thread. Dispatches, todos, decisions, files, tool actions, loops and ingress all carry their
cause. `/trace <ref>` and `GET /api/trace/:ref` show the chain. Refs show on acks, a turn's first
reply and result lines (`trace.showRefs`). Tool calls are kept in a new `tool_actions` table
(`toolActionsKeep`). The ledger now has numbered migrations (v1–v4). On first boot after the
restart, the migration runs once (about 8 s on a 142 MB ledger). A backup, `ledger.db.bak-v<from>`,
is written first. Going live needs a daemon restart (operator-gated).

### Plan registry and auto-send (2026-10-06, ADR-0019)

Plans used to reach the operator only when a brief said "send it". Now the engine does it. At every
run end (a session turn, a dispatch, a loop fire) it lists the plan files the run changed under
`plans.paths`, registers them (migration v5, `plans` table) and sends each new content version once
as a card: the file, its caption (`📄 plan · gold · Fare list port · thread m4g2`) and buttons. A
worker's own `send_file` of a plan goes through the same registry. Approve, Execute (one todo),
Done and Drop move the status; Changes sends the operator's next message to the worker that wrote
the plan. A plan that is executing is done when every checkbox is ticked. `/plans` lists them. The
dispatch preamble tells workers where plans go. Going live needs a daemon restart (operator-gated).

### Console threads, attention items and the repo scan (2026-10-06, ADR-0017/0018)

The console has a Threads view (by project, state, search; Arabic and English, i18next catalogues).
One table, `attention_items`, holds what needs the operator; producers reconcile it, and nothing an
unreadable source reports is resolved. The engine producer (every tick) raises stuck approvals,
spinning dispatches (the same digest fingerprint, or the same tool call, again and again), paused
queues, failed or long-waiting threads, stale decisions and an impossible ctx %. A todo that leaves
uncommitted files says so and raises a high item. The restart producer and `/gated` compute what is
built but not running from git and the boot record (`engine_boots`). The repo scan (`github`,
`projects`) reads every tracked repo with git and `gh` through `git-read.ts`. `/attention` lists it
all with one-tap → todo / snooze / dismiss (and remove for a clean leftover worktree), on Telegram
and in the console; a daily digest goes out at `attention.digestAt`. Migrations v6 (console
indexes), v7 (attention, boots) and v8 (`meta`). Going live needs a daemon restart (operator-gated).

### Project dashboard (2026-10-06, P6)

One read model, `project-view.ts`, gives each project its view: now, queue, live git facts, GitHub
scan counts, open decisions, plans, attention, threads, Neo's restart-gated work and a health rule.
Three surfaces read it: the console's Projects tab (`GET /api/projects`, `GET /api/projects/:name`;
its attention buttons use the same action path as the feed), `/project <name>` (alias `/p`) on
Telegram with attention, threads and console buttons, and the company's `sessions` tool, which ends
with one summary line per project. No new knob. Going live needs a daemon restart (operator-gated).

Task 6.3 added two optional probes to the repo scan (`producers/probe.ts`). With
`projects.<name>.healthUrl` set, the scan GETs it and a failed answer makes the project `down`. With
`deployedVersionUrl` set, it reads the deployed sha from the JSON answer, checks it is a hex sha in the
repo, and counts the commits on the deploy branch after it: the console DEPLOY line and `/project`
show "N commits not deployed (branch @ sha live)", or the probe's error. Each call is bounded in
time and size, only http(s), no redirects; old rows are ignored. Without config there is no call.

### Console on phones and installable (2026-10-07, ADR-0022)

The existing console now works from 360 px phones to tablets: below 1024 px the sidebar is a drawer
(from the inline-start edge, so from the right in Arabic), below 768 px the top bar has two rows
(the tabs get their own scroller) and Threads/Projects show the list or the detail with a back
button that stays in step with the browser's back. Buttons are at least 44 px on touch, the app
height follows the on-screen keyboard and the safe areas, and a light theme follows the system
setting. The project kill button now needs two taps. The console is a PWA: a localized manifest,
icons, an offline page, and a service worker (`sw.ts` → `/sw.js`) that caches only that public
shell; `/`, `/app.js`, the API, the live feed, login and uploads are never cached or intercepted.
An **Install app** chip appears when the browser offers it (on iPhone it shows the Add to Home
Screen hint). Verified in Chromium at 360/390/412/820 px, EN+AR, light+dark. Going live needs a
daemon restart (operator-gated).

### Console: worker output as formatted content (ADR-0025, 2026-10-07)

Worker output in the Activity feed and in thread history now renders as formatted content. Tables
are bordered, with zebra rows, a sideways scroll on phones, and right-aligned number columns.
Headings, lists, task lists, links and inline code render as HTML. Code blocks keep their whitespace
and get syntax colours (highlight.js, coloured only when they scroll into view) and a copy button.
The engine's step lines show their payload as code: a shell command (the auto-approval note, a
`🔧 Bash` milestone) is a bash block, and tool output is an output block (a diff gets diff colours).
A heredoc's `# comment` is no longer a heading. Each row has a colour tone (tool, output, error,
warning, done, approval). Code and tables stay LTR in the Arabic UI, and an English line keeps its
own direction. One renderer: `mdToHtml` parses with marked's GFM lexer and walks the tokens itself
for the web and Telegram targets, so raw HTML in worker text is always shown as text. Verified in
Chromium at 360/390/412 px, EN+AR, light+dark. Going live needs a daemon restart (operator-gated).

Follow-up (todo #70): a tool result keeps its first line's indentation, so a ClickHouse box table
stays aligned (the result preview used to trim it). JSON output gets JSON colours. A code block over
16 lines starts folded, with a "show all lines (N)" toggle. Verified in Chromium at 360/390 px, EN+AR,
light+dark, against the real ledger rows behind the operator's two screenshots.

### Console: attachments travel with their message (ADR-0026, 2026-10-08)

A file attached in the web console used to go to the worker at once, as its own `📎 operator
attached` message. The typed text came as a second message, so the worker could not tell which
message the file belonged to. Now attaching (📎 or paste) only stages the file: it is saved to the
inbox and shows as a chip with its name, size, upload progress and ×. Send posts the text and the
staged files together. The worker gets ONE message, the text and then an `Attached files:` list of
inbox paths, with one ledger row, one trace id, and the same thread routing as any message. The
thread composer has the same flow, and its files go to the thread's project. Telegram's caption +
file uses the same `withAttachments` format. Send waits for every upload. A send whose staged files
the server no longer has (reload, 6 h TTL), or a slash command with files, is refused (409). The
composer then keeps the text and the chips and shows the reason in EN or AR. Verified in Chromium at
390/360 px, EN+AR, light+dark: one row per send, thread replies filed under the thread. Going live
needs a daemon restart (operator-gated).

### Shift-left security checks (ADR-0024, 2026-10-08)

One kit in `tools/security/` scans every project at four layers: each file a worker edits (a Claude
Code hook), pre-commit, pre-push, and a nightly sweep loop. Every scanner (semgrep, gitleaks,
osv-scanner, trivy, gosec, hadolint, ZAP, testssl, syft) runs from a digest-pinned Docker image.
Only new high or critical findings block; a project's existing findings are its baseline. A guard
hook keeps workers away from secret files, and workers now run with `NEO_WORKER=1` so it can tell
them from the operator. The write-time scan was too slow at first (36.7 s for one file); merged
per-language rule files, osemgrep and warm, network-less containers cut its CPU time to 5.9 s.
`install.ts` sets it up for every session, `init.ts` turns it on per repo (chaining existing git
hooks), `/security-scan` runs it on a branch, and the dispatch preamble tells workers to fix what
it blocks. Not installed on the host yet: install, `init` per repo and the nightly loop are
operator steps. Reference: `docs/security-checks.md`.

### Todo failures are retried and never dropped (ADR-0027, 2026-10-08)

On 2026-10-07 a Claude account error (`oauth_org_not_allowed`) failed five todos in one minute.
Nothing re-ran them, and the work was later re-dispatched as new todos, so the old rows stayed red.
Now dispatch tells the queue why a run ended (`stall`, `reload`, `checkpoint`, `launch`,
`api:<kind>`; boot recovery adds `restart`). A passing reason keeps the todo as `retry` with a
backoff (`todoRetryBackoffMs`, default 15m→1h→4h→12h). It then goes back to the head of its queue
and runs with a preamble that says "continue from what is done". When the ladder is used up, or the
end was a task failure, the todo is `failed`. A failed todo is never pruned and can be re-run with
`/todo retry <id>`, the company's `todo` tool, or a Retry button in the Queue tab. A todo that
finishes in the same thread and folder closes the earlier failed or retry todos there as done.
Migration 9 adds `attempts`, `retry_at` and `failure`.

### The project index is checked on every dispatch and named in the brief (ADR-0028, 2026-10-09)

Workers kept finding no codebase-memory index for their project. The binary (0.8.1) writes a new
DB file on any change and crashes now and then (11 SIGABRT dumps since 2026-10-05), so index DBs
went missing. The engine checked each folder only once per daemon lifetime, so a lost DB stayed
lost until a restart, and the preamble told workers to list projects and match the path themselves.
Now `ensureIndexed` checks on every dispatch, indexes a missing folder, refreshes one whose HEAD
moved since the last index (kept in the ledger `meta`), and returns the exact project name. Dispatch
puts that name in a short line at the top of the brief and tells the worker not to list, check or
index. Worktrees use the same index.

### A handoff always says what happens next; Neo's note is outside the repo (ADR-0029, 2026-10-09)

A handoff after a finished task ("task done", above the 40% sweet spot) used to only reset the
session and say "the next session starts from HANDOFF.md", and then nothing ran. Now the engine
decides from facts. If the run raised a decision that is still open, the continuation is parked as a
`waiting` todo and queued when the decision is answered. If the note's next steps list work, the
continuation is queued at the head ("continuing as #n"). Otherwise it says "done, idle". The
continuation sticks to approved work and asks before anything else. Neo's note now lives in
`handoffNotesDir` (default `data/handoffs`), so Neo never overwrites a project's own `HANDOFF.md`.
Migration 10 adds `waiting_on`.

### Guard reads, project fence, shared browser (ADR-0030/0031/0032, 2026-10-10)

The secret guard now judges reads, not text: code, search patterns, commit messages and name listings
are not reads, and a bare key-file name counts only when the file exists (it had blocked `e.key` and
a git listing). Dispatched and loop workers, helpers included, get a project fence: a write, branch or
commit in another project under `/home` escalates (a mirshad worker's subagents had branched in
eticket-v3); the preamble says to send such work back to Neo. And workers share one browser:
`tools/browser` runs a digest-pinned browserless Chromium on 127.0.0.1:9222, capped at 3 GB with 4
concurrent browsers; `install.ts --wire-mcp` points the Playwright/Chrome MCPs at it.

The console composer is a multi-line compose box (ADR-0033). One shared, delegated component
(`web/compose-box.ts`) handles every field that takes a message or a brief:
- On a desktop, Enter sends and Shift+Enter adds a new line.
- On a phone, Enter adds a new line.
- The box grows to a max height, then scrolls. Pasted lines are kept.

Each line of a message now takes its own direction (`dir="auto"`): the operator's own text, the
Telegram echo, and the paragraphs, lines and list items of worker Markdown. An Arabic message reads
right-to-left with its bullets on the right, and numbers stay LTR.

Execute no longer starts duplicate work (ADR-0034). Before a todo is queued, `judgeExecute` reads
these facts:
- the plan file itself, not the ledger row's last count;
- every worktree of the repository (by git common dir);
- active todos;
- live sessions.

A finished plan (only operator-gated boxes left) is reported as done, with a Run anyway button.
A plan already queued or running anywhere in the repository is reported with where it is. Execute
from a worktree runs in the main checkout when the plan is there. A spec and its plans are one
unit, so a spec resolves to its open plan. The reply is a real Telegram message, not only a toast.

A plan the registry first sees finished is no longer sent (ADR-0035). eticket-v3's finished
sub-users plan and spec reached the operator as new cards with Approve and Execute, and two todos
re-checked done work. Now such a plan is recorded done with ADR-0034's judge (a spec with its
plans), with an event and a log line, and no card or file. It is sent normally if it gets an open
step again.

Big plans now wait for the operator (ADR-0036). gold's wallet-bars plan reached the operator with
Approve and Execute after the worker had built and committed it. Now:
- A plan is big by config: task count, step count, risky words (migrations, auth, money, deploy,
  deletes), or `approval: required`.
- A big plan that a worker writes stops that worker through the governor hook until the operator
  taps **Approve & build**. That tap resumes the same worker. A small plan's card is information
  only, with a Stop button.
- Each button has one meaning, set in one place, and Telegram and the console use the same labels
  (AR+EN).
- Every state change edits the card in place: building, done · commit, dropped, or superseded.

A run that ends with uncommitted work is asked once to commit (ADR-0037). On gold, nine runs
ended on their `/security-review` step with the build uncommitted, and the next todo started on top
of the files; the chief of staff committed each one by hand. Now, when a dispatch run settles with
its own changes uncommitted (not files that were already dirty and untouched, not the handoff
notes), the engine sends one fixed follow-up into the same session: commit, or say why not. The
todo stays running, and queued todos for any worktree of the repository wait. The result keeps the
worker's first end and adds one line: committed by resume, cleaned, or still uncommitted (an alert).
Config `commitFinish`.

A thread waits only on a live question (ADR-0038). The console's Threads tab showed 19 threads as
waiting, though their work had finished: their decisions stayed open after the operator answered in
chat, after the worker asked the same question again, or after the plan was executed. The engine
now supersedes such decisions, with the reason kept in the answer, before it derives the thread
state. The operator can close any thread: **Close thread** in the console (AR+EN) or `/close <ref>`
on Telegram. Close dismisses the thread's open decisions and cancels the todos parked on them. A
new message reopens the thread. An approval counts only while its session is running. Config
`decisionSettle`.

A failed web bind no longer stops Neo (2026-10-17). The hosting side powered the server off and on.
Docker was not enabled at boot, so the `WEB_HOST` bridge IP did not exist. `Bun.serve` threw,
the daemon exited, and Telegram went silent too. Now:
- Docker and containerd are enabled at boot (host change, not in the repo).
- `startWeb` builds the app once and retries only the bind (`keepBinding`). Each failure is a
  `web.bind` engine fault. The retry interval is `webBindRetryMs` (default 15s).

Projects tell each other through Neo (ADR-0043, 2026-10-22). prod-ops found D13–D19 for eticket-v3
and could only write "for Neo to send"; the chief of staff had to notice and dispatch each by hand,
and a prod-ops note still listed D16 as open after eticket-v3 had fixed it. Now a worker sends a
**project note** with the `project_notes` tool (`finding`, `fyi` or `request`; the sender comes
from the session). The note is an attention item on the target project, so it shows on the
dashboard, in `/attention`, the digest and the console, with → todo, snooze and dismiss. A request
or a high finding is also told to the operator at once. No note starts work: only → todo does, and
that todo joins the thread the note came from, so `/trace` shows the finding, the note, the todo and
its run. A fresh session starts with its open notes and the state of the notes it sent (titles
only, capped; information, not orders). A note closes from facts: `resolve … fixed` with a commit
the engine finds on a branch of the target, `not_needed`/`duplicate` with a reason, a todo made
from it that ends done, the sender's `withdraw`, or the operator's dismiss. Secrets are refused by
pattern; sizes and per-sender caps are config (`notes`). The customer/ingress path never gets the
tool. The preamble and the fence's reason now point at `project_notes`. Loop workers and Codex
workers have no Neo tools yet, so they cannot send notes (they still see the notes block on a fresh
start where it applies). Restart-gated.

Finished threads no longer stay WAITING (2026-10-22, ADR-0045). The console listed 20 WAITING
threads that looked finished. Every one held a real `ask_operator` question or plan card. A
decision closes only through its own card, but the operator answered elsewhere: a new message
(which starts a new thread), a re-asked question under a new id, or chat that the worker then acted
on. Nothing closed the original question. ADR-0038 (on `dev`, not live) would have settled 1 of the
20. Fix:
- A decision can be closed on evidence that the engine checks: a commit or a tracked file in its
  repository that is newer than the question. The decision is superseded with the reason, and the
  todos parked on it are cancelled.
- A new hourly loop, `waiting-sweep`, runs a worker only when a decision's repository moved.
- The operator gets one reminder of what still needs them, sent only when the list changed.
- Loops gained `report: "goal"`, and a command goal keeps its whole output.
- A one-off closed the 14 decisions a person had checked as done. 9 threads went to `done`. 10
  threads still need the operator, and 1 is unclear. The evidence is in
  `docs/investigations/2026-10-22-waiting-threads.md`.

Restart-gated.

Markdown file links in the console (2026-10-22, ADR-0046). A worker's reply often names a `.md`
file it wrote. The console now shows an absolute `.md` path (inline code or plain text) as a
download link.

- `GET /md-file?path=…` serves the file to the admin session only. `src/engine/md-file.ts` checks
  the path as written and its real path: absolute, `.md`, no hidden, `..` or secret-named segment,
  inside a readable root (`mdFiles.roots`, default `[workRoot]`), at most `mdFiles.maxBytes`.
- Each request with a session writes the ledger event `md_file` (path, real path, status, user,
  session hash).
- `src/frontends/web/md-links.ts` finds the paths in the browser and links them, LTR in RTL text.

Restart-gated.

A running todo shows its limit wait (2026-10-23, ADR-0047). While a dispatch waits out a usage or
session limit, its todo stays `running`, but the queue now says why it is quiet.

- `limitWait(ledger, orderId, now)` in `src/engine/api-retry.ts` reads the order's newest
  `api_retry` event. A `rate_limit` wait still ahead gives `resumesAt = at + delayMs`.
- `todo list` and Telegram `/todo` show `⏳ #id waiting for limit reset · resumes HH:MM UTC`. The
  date comes first when the resume is not today.
- The console Queue tab shows `queue.limitWait` (AR+EN), with the time as an LTR isolate.

Restart-gated.

Desks are not blamed for the parent repo's changes (2026-10-23, ADR-0048). The ops and research
desks raised "1 uncommitted file … HANDOFF.md". The file was `/home/neo`'s own root note.

- `uncommittedFrom` counts only paths under the folder's prefix.
- `uncommittedIn` returns undefined for a folder its repo ignores (a desk under `/home/neo/agent/`).

Restart-gated.

Decision cards explain themselves (2026-10-23, ADR-0049). The operator could not understand two
eticket-v3 cards: they showed only a jargon title and bare buttons.

- Root cause: the Telegram card rendered the title alone. `decisionBody()` existed, but nothing called
  it. The schema also accepted blank text and jargon, and the native `AskUserQuestion` made bare cards.
- `ask_operator` now takes `title`, `context`, `options[{label, explanation}]` and
  `recommended {option, reason}`. `checkDecision()` rejects a blank part, a label over 40 characters,
  a wrong recommended option, or unexplained jargon, and the tool returns every problem as an error.
- The Telegram card, the decision's thread line and the console (thread and project views) show the
  context, the numbered options with their explanations, and the recommendation.
- The native `AskUserQuestion` is redirected to `ask_operator`. The preamble and the governor's
  plain-text steer (loops) ask for the same parts, for a non-technical reader.

Restart-gated.

Agents ask each other through project notes (2026-10-25, ADR-0050 rev. 2, with ADR-0044 P1-P2).
On 2026-10-24 eticket-v3 needed the ScaleDown key and tool. The main agent knew; the worker could not ask.

- `project_notes ask` stores a note of kind `question` (need: `info`, `resource` or `help`). The target
  is a project or `main` (the company folder only). A read-only consult run answers it: it forks an idle
  known-Claude session of the target, or starts fresh. It has no codebase-memory server, because the
  governor escalates that server's reads and a consult denies every escalation. Its cost goes on the meter.
- The asker waits up to `notes.questions.answerWaitMs`. A late answer is held and reaches the asker at its
  next step. Notes from `main` (`fyi`, `request`) reach a running worker live the same way.
- Follow-ups carry a timing, `followUp(text, "steer" | "after-turn")` (port of `c12c46f`).
- Tools catalogue: cards in `docs/tools/`, `tools_for`, the dispatch hint, BM25 search, and a fail-closed
  API relay (`tools.relayEnabled`, default false). The worker env drops relay keys and reports the engine's
  key names (`worker_env_report`); `strip` exists and is not enabled.
- The rev. 1 design (own table and tools) was dropped before it was built. A test guards against its return.
- The console shows note kind `question` and state `answered` (i18n keys `notes.kind.*`, `notes.state.*`).
  `/trace` shows a question and its answer as one line. The preamble names `project_notes ask` and `tools_for`.
- The push scan found two HIGH advisories in transitive deps (body-parser 2.3.0, zod 4.4.3). They were
  already on `dev` and master. `package.json` `overrides` now set body-parser `^2.4.0` and zod `^4.6.6`.

Operator steps still open: the tool skills are not installed (`bun tools/catalogue/install.ts` is an
operator step), the relay is off (`tools.relayEnabled` is false), `workerEnv.engineSecrets: "strip"` is not
enabled, and ScaleDown is still a candidate card, not active.

Migration v13. Restart-gated.

Security kit: semgrep in parts, incomplete baselines, fail-closed chained hook (2026-10-25, ADR-0051).
Found while turning the kit on in eticket-v3: its baseline's single 30-minute semgrep run timed out twice
and the baseline was written without semgrep findings, silently. A missing `.githooks/pre-commit.pre-neo`
made the kit's hook exit 0.

- Semgrep runs in parts (`semgrepChunkFiles`, default 200), each under `semgrepTimeoutSec` (default
  1800), both per repo in `.security/config.json`.
- A part with no result is a missing part: `baseline.json` and reports list it under `incomplete`, and
  later layers warn against an incomplete baseline.
- A recorded chained hook that is missing or not executable exits 1. A `.git/hooks` chain is found
  through the common git dir, so it also runs from a linked worktree.

Not live until the operator re-installs the kit (`install.ts`) and re-runs `init.ts` on each repo.

A session held at a big plan takes no brief (2026-10-26, ADR-0052).
contantme todos #659/#660/#665/#666/#680 were marked `done` ("delivered into the operator's open
session") but did nothing: the session was held at its master plan, so every delivered turn met STOP.
Each delivery also cleared the hold's registry block, so `sessions` showed the session idle.

- `SessionControl.held()` (from the plan watch) names the plan a live session is held at.
- Dispatch refuses a brief for a held session (`plan_held`); `projectBusy` counts it busy, so the todo
  waits `queued` and starts once the hold lifts. A delivery no longer clears a plan hold's block.

Restart-gated.

A decision lands on the thread of its work, and closes when its question is gone (2026-10-26, ADR-0053).
The console showed 23 WAITING threads; the ledger had 110 open decisions back to 2026-09-03.
- New work (dispatch, todo add, ask_operator) takes only a live cause, never an ended turn's
  (`workCause`); the dispatcher names a thread with `thread`; else a `dispatcher` thread root.
- Every decision close re-derives its thread (`ledger.onDecisionClosed`). An older plan card is
  superseded with its reason, and a parked todo moves to the new card.
- Settle rules: replaced cards; a settled plan closes its card even when a todo is parked on it;
  `expired` for a question whose work moved on (keep patterns protect prod/irreversible ones; an
  expired card still takes a late answer). The company `plan` tool records a chat Approve/Drop.
- One-time cleanup `tools/threads/settle-decisions.ts` (dry run by default; `--apply` only after
  the restart). Dry run on 2026-10-26: 26 closable, 84 kept, 8 threads leave waiting, #611 released.
  `--keep <id>,<id>` (2026-10-27) keeps the cards the operator picks open (the 8-character #ids of
  the dry-run list).

Restart-gated.

Waiting work has an owner, and a fix is done only when it runs (2026-10-27, ADR-0054).
This was the third report (`docs/investigations/2026-10-27-waiting-threads-third-report.md`).
- 23 of the 30 open decisions on waiting threads were done or moot in their repos.
- None of the earlier fixes (ADR-0038/0045/0052/0053) ran: the daemon was on master and they sat
  on `dev`.
- The restart producer could not see `dev`.

The changes:
- The "answered in chat" guess is gone, and the dispatcher records chat answers with `decision`.
- Orders silent across a restart end as `interrupted`.
- A plan done by any path closes its card: the plan settles, the sweep has evidence, or the checked cleanup runs.
- The sweep judges every open decision.
- `waitingWork()` gives every item an owner and a next action, in Threads and Queue.
- Orphaned parked todos are released at boot.
- Overdue questions come first in the reminder.
- `integrationGap()` says "dev +N not running" in the restart item, in `/list`, in the console
  header and in the handoff facts.

Restart-gated (one release).

Long checks run in the background and never block the worker (2026-10-28, ADR-0055).

- Operator order: an eticket-v3 worker ran `go vet` over 7 modules in a foreground loop with
  `timeout` wrappers, and the session waited for all of it.
- The preamble's one "stay alive" rule is rewritten, not doubled. Long checks (vet/test/lint loops,
  builds, image pulls, CI waits) start in the background (background Bash or a subagent), with one
  log per module. The worker keeps working and reads each result when it is ready. It polls in
  foreground steps under 90 s only when nothing else is left. It never ends its turn while a check
  runs or its result is unread, and it never wraps a real test in `timeout`.
- The stall detector is unchanged. Test: the preamble assertion in `tests/dispatch.test.ts`.

Restart-gated.

Neo's logo is "Core", and the console shows the running build under it (2026-10-28, ADR-0056).

- Operator order: adopt logo concept #3 "Core", and show a small version label under it in the
  web console.
- The console header and the login page show the Core wordmark (inline SVG copied from
  `agent/desks/dev/neo-logos.html`). Its ink follows the theme; the engine dot is orange
  (`BRAND.logoAccent`). The favicon (`/icons/favicon.svg`) and the PWA PNG icons are the o mark.
  The shell cache is `neo-shell-v2`, so installed PWAs update by themselves. Assets and how the PNGs
  were made: `docs/brand/README.md`.
- The build label under the logo shows `v<package version> · <short boot commit>` (10px, muted, LTR in
  both languages, AR+EN hover text). It comes from the boot record: `runningBuild()` beside
  `bootFacts()` in `producers/restart.ts`, with the `package.json` version read at the same boot. It
  goes to the console in the state snapshot (`build`, beside `deploy`). It names the running build,
  never `dev`. Tests: `tests/console-build-label.test.ts`, `tests/console-pwa.test.ts`.

Restart-gated.

Side lanes: small, independent todos run beside a project's main task (2026-10-28, ADR-0057).

- Operator order: small side jobs ("create a dev super-admin", "run a test", "check docker") waited
  hours in eticket-v3's queue behind long builds.
- The chief of staff picks the lane while it writes the brief: `dispatch` / `todo add` take `lane:
  "side" | "queue"` and a `kind` (`ops`, `test`, `read-only`, `code`). A brief with no lane queues as
  before. CLAUDE.md now says AI decides and code enforces.
- The governor enforces the kind (`laneVerdict`, shared shell reader `bash-walk.ts`) and denies, never
  escalates. Shared-folder kinds never write the project's files, run git writes or restart
  containers. `code` works in a temporary worktree on `side/<todo>`. The engine removes it at the end
  (kept if dirty) and queues a main-lane todo to merge the branch.
- The todo queue starts a side todo at once when the project is busy and a side slot is free
  (`lanes.maxSidePerProject`, `lanes.maxDispatchesHost`, the reserve). Otherwise the todo waits for a
  slot, not for the main queue. A free project runs it in the main lane. The Codex SDK, or
  `lanes.enabled: false`, sends side briefs to the queue.
- A side lane is its own fresh session (registry `lane`, skipped by `findByFolder`). It has no resume,
  context handoff, notes block, indexing or commit-finish nudge.
- `/list`, `/todo` and the console Queue tab show side lanes in their own group (AR+EN). The ledger
  migrates to v14 (`project_todos.lane`, `lane_kind`).

Restart-gated.

The Core logo animates as the console's splash, and the PWA icons sit on the console ink (2026-10-28,
ADR-0056 amendment).

- The splash draws the wordmark in and pops the core (~1.2 s, CSS/SVG, `--splash-ms`). It fades once
  the first state load settles and the intro has played. It is static under reduced motion, and an inline
  fallback removes it if the app never starts. It works the same in a browser tab and as an installed
  PWA.
- The icon tile is `#080b10` = the manifest background, so the native launch screen has no seam.
  `tools/brand/render-icons.ts` re-renders the PNGs from the SVG. Shell cache `neo-shell-v3`.

Restart-gated.

Stop, or send to the background, ONE running tool call (2026-10-29, ADR-0058).

- Operator order: a worker's `git push` pre-push scan and foreground poll loops held eticket-v3. The
  only ways out were `/kill` (losing the session) or killing PIDs by hand.
- Native SDK controls (spiked on 0.3.310): Background = `backgroundTasks(toolUseId)`; Stop = background
  + `stopTask`, then the engine kills that call's leftover host processes by the per-call
  `NEO_TOOL_USE_ID` marker (the governor hook adds it), and its `docker exec` children inside
  containers (Docker API, exact command match; ambiguous → none). The worker is steered not to retry.
- Surfaces: the console "Running now" strip (AR+EN), a Telegram notice with buttons for calls past
  `toolControl.noticeAfterMs`, `/stop` and `/bg <project> [n]`, `/list`, and the company's
  `tool_control` tool (instead of ps/kill). Codex: stop ends the turn; no background.
- Also: reach-plan hardening P0.3–P0.5. SSH private keys are secrets to the guard (re-install the kit
  to make it live). `mcp__neo__*` is trusted by `mcpServer.source`. Machine bearers are compared in
  constant time, and `INBOX_INGEST_SECRET` can be set.

Restart-gated.

The gateway's Traefik host comes from `NEO_API_HOST` (2026-10-29, traefik note #455).

- The public-release scrub (5ee1f22) left `neo-api.example.com` in the gateway's Traefik labels. Let's
  Encrypt refused it (400) on every retry: 266 errors in a day. The real route,
  `neo-api.tech-gate.online`, no longer matched.
- The labels now take the host from `NEO_API_HOST` (gateway `.env`, documented in `.env.example`).
  Unset means `traefik.enable` is empty: no router and no certificate request (Traefik runs with
  `exposedbydefault=false`; verified with a throwaway container).
- Live: only `neo-gateway` was recreated (from the `dev` compose file). It serves the existing
  `*.tech-gate.online` certificate, `/healthz` returns 200 through Traefik, and there were 0
  example.com errors after the recreate.

The tools catalogue learns from use (2026-10-29, ADR-0044 Phase 3–5, Amendment 2).

- Ranking: a card's usage count is the `done` orders of the last 30 days that used it (its `usage` globs,
  or a load of its generated skill). Denied calls, failed and unfinished orders do not count. The relay
  p50 comes from completed `tool_api` events. The daemon wires `ledgerUsageSource`, not `nullUsage`.
- A Skill call's activity label names the skill (`Skill: neo-recipe-x`); before, all 339 recorded Skill
  calls read just `Skill`.
- Four recipes: `deploy-check`, `e2e-test`, `prod-readonly-query` (eticket-v3), `store-build` (waselni).
- Skillify: once a day, a task the operator gave one project on 3 different days in 30, with no tool that
  fits, becomes one low attention item (source `skillify`). Plan steps, continuations, cancelled todos and
  todos from an attention item never count; a same-day re-queue counts once. On the live ledger it raises
  nothing today.
- `tools-enrich` loop (checked in, off): weekly, `misses.ts check` is the goal, so a quiet week runs no
  worker; the worker improves tags and examples on a branch, then `misses.ts mark --through <at>`.
- An independent review found, and this fixed: a regex glob match that backtracked (10 stars hung),
  a 1.3 s usage refresh (now about 0.5 s, every 10 minutes at most), skillify noise from re-queues, a
  `mark` that any branch passed, and a mark that could swallow a miss that came after `list`.
- The preamble names `neo-tool-*` skills and `tool_api` next to `tools_for`.

Restart-gated. `bun tools/catalogue/install.ts` (skills) and loading the loop are operator steps.

A limit-held todo resumes with `todo retry` (2026-10-29, ADR-0060).

- Bug: the main agent told the operator four held projects could only be resumed with `/kill`. The wait
  was a bare sleep, `todo retry` refused a running todo, and the `todo` tool said to `/kill` it. The
  operator's own "Resume" message went on at once, and the old timer would then have re-sent the brief again.
- `api-wait.ts` gives every held API wait a handle: `todo retry` wakes it (the same run, brief re-sent once),
  a turn that goes through on it sends its re-send at once (not days later), and one on the same provider
  wakes the other limit holds early (`apiLimitWakeEarly`, jitter `apiLimitWakeJitterMs`).
- `/todo`, the Queue tab (a "resume now" button, AR + EN) and `sessions` show "held: limit wait · resumes
  HH:MM · retry resumes now". `cancel` on a held todo points at `retry`.

Restart-gated.

The chief of staff speaks to a project's session (2026-10-29, ADR-0061).

- `project_message(project, text)` delivers a short message into a project's open session through the
  operator's own path (`deliverToSession`, extracted from `handleMessage`): a working session sees it at its
  next step, an idle one wakes, one held in a limit wait starts a turn now.
- Refused in code: a customer session, empty or long text, no open session, the company, more than 6 an hour
  per project. The ingress never has the tool. Each message is a `project_message` event (no text) and a
  "chief of staff → <project>" line in Telegram and the console thread (AR + EN label).
MCP secrets reach workers through the env, never argv (2026-10-29, ADR-0062, ops note #478).

- The SDK writes external MCP configs into the worker's `--mcp-config` argv; the Stitch header held the
  Google key there, readable by any process on the host. Now the header is `${STITCH_API_KEY}` (the CLI
  expands it from the worker env, checked on the real binary) and the scrub keeps the names a run's MCP
  configs reference. A test spawns the SDK against a fake executable and reads the real argv.
- Operator step: rotate that Google API key.

Restart-gated.

Every worker plans fully, finishes non-stop, designs on the planner model (2026-10-29, ADR-0063).

- Operator order (very important): five standing rules in every brief — plan fully then finish non-stop,
  rich plans, the strongest model at the highest effort for planning and review, production-grade code,
  the best technology with an ADR. One text (`standing-rules.ts`) in the dispatch preamble (merged into its
  sections, under the 5000-char ceiling), loop briefs and consult runs.
- A `planner` SDK subagent on every dispatch, project and loop run: config `planner`, default the pinned
  Opus id at effort `max`.

Restart-gated.

Attention items and todos explain themselves (2026-10-29, ADR-0059, ledger v15).

- Each item shows a kind badge, its project, a plain title ("expo-localization 57.0.1 → 58.0.5", not
  "PR #31: chore(deps)(deps): bump …"), why it is there, its links, what → todo will do and the exact brief —
  in EN and AR from `att.*` keys, values isolated LTR. Telegram shows `[badge] plain title`.
- → todo now works for every GitHub and git kind (it answered "no brief template" before).
- Todos are named by a summary: deterministic at once (a continuation shows its task), an accepted haiku line
  after (`todoSummary`). The Queue tab opens the brief on tap.

Restart-gated.

## Status list moved from CLAUDE.md (2026-10-25)

Phases 1-3 (skeleton → live sessions → operator web console) are done. Also live: the loop runtime,
customer inbox, governor hardening, context policy + session liveness, graceful daemon reload, API
rate-limit recovery, data-driven loop CRUD, loop-failure isolation (one crashing loop can't take
down the daemon), one-shot session focus, the per-project todo queue (ADR-0008), the toolchain auto-updater
(ADR-0009), engine error containment (ADR-0010), trust that never lifts the write fence (ADR-0011), pre-approved out-of-folder writes + approval
reminders/timeout (ADR-0012),
the Telegram flood gate, the trace spine (message ids, threads, causes, `/trace`; ADR-0015/0016; restart-gated), the plan
registry (every plan sent once with Approve/Changes/Execute, `/plans`; ADR-0019; restart-gated), the context sweet spot (boundary handoffs + safe checkpoints, ADR-0021), and context-efficiency Phase 1
(per-path worker profiles, learned cache TTL, derived heartbeat, per-model context window), and
memory Phase 2 (capped curated memory + frozen snapshot injection + FTS recall + dream loop;
default off — `memory.scopes`), and project notes (one project tells another through the
`project_notes` tool; only → todo starts work; ADR-0043), with questions answered by read-only consult
runs, live notes from main and the tools catalogue (ADR-0050, ADR-0044; restart-gated). Full phase-by-phase narrative: `docs/HISTORY.md`.

Workers never run the Telegram channel plugin (2026-10-29, ADR-0064).

- The daemon's Telegram poller kept failing with 409 Conflict: each worker loaded the operator's user
  plugins, including the Telegram channel plugin, which long-polled the same bot. `sdkOptions` now sends
  `settings.enabledPlugins` with that plugin set to false (flag layer, outranks user settings), for every
  run path; all other user plugins and skills stay on. Checked on the real CLI.

Restart-gated.

Needs you vs housekeeping, pins, superseded items, tappable todos (2026-10-29, ADR-0065, ledger v16).

- Root cause of "every project reads ATTENTION": the badge counted any open item a producer marked high
  (notes between projects, files left uncommitted after a todo, CI failures), while plans and decision cards
  never counted. Now one table classes each kind as needs-you or housekeeping (an unknown kind: needs-you),
  and `needsYou()` joins open decisions, failed todos, needs-you items and pins. The badge, the project list,
  `/attention` and the digest (Decisions group only when something needs you) read it.
- A "Pinned — needs you" strip on every tab with one-tap Approve / Answer / Retry / Open; pins live in the
  ledger (`pins`, v16). Older versions of a branch-named item or a dependency PR close, dismissed, with the
  reason in `resolution` (the agent-sdk bump series keeps only the newest).
- Todo rows open a detail sheet (`GET /api/todo/:id`); every console button is busy while it runs and shows a
  toast with the reply. AR + EN keys; screenshots `agent/needs-you-*-2026-10-29.png`.

Restart-gated.

Task history with hybrid search, and a snapshot backup of `history.db` (2026-10-30, ADR-0067, ledger v17).

- Neo keeps a searchable archive of past work (todos, orders, results, digests, your messages, plans,
  notes, GitHub/git items, decisions, remembered facts) in `data/history.db`. Search fuses exact ids,
  meaning (a local bge-m3 embedder, vectors in the shared Qdrant `neo_history`), words (FTS5 with Arabic
  normalization and stems) and the ledger's worker lines. Each hit cites its source.
- A ledger change feed (migration v17) keeps the history in step. Entries that the ledger's retention
  deletes stay as archived entries. The firewall excludes chat `-3` (customer work and consult runs) and
  ingress threads. Secret-shaped chunks are never stored.
- Surfaces: the console History tab, Telegram `/find`, `/remember` and `/forget`, and the worker tools
  `history_search` and `remember`. When the embedder or Qdrant is down, search is keyword-only and says
  why. The `history_off`, `history_degraded` and `backup_failed` attention items name the step.
- `tools/history/install.ts` runs the embedder (loopback, capped). `admin.ts` and `eval.ts` serve the
  operator and the verify step. A nightly snapshot of `history.db` goes to `/var/backups/neo`, with a weekly
  restore drill (`docs/backup.md`). Operator guide: `docs/history.md`.

Restart-gated.

A disk guard in the heartbeat (2026-10-30, ADR-0068, note #555).

- On 2026-10-30 the dev disk reached 100 %. Root cause: Tier A ran only through the `disk-cleanup` loop,
  whose folder (`/home/neo`) is almost always busy, so the scheduler skipped it for 19 hours while the disk
  went from about 58 % to 100 % (about 3.3 GB per hour). The 10 GB build-cache cap was already in Tier A.
- The daemon's heartbeat now runs the kit's Tier A at once below 10 % free and once in the daily hour,
  and alerts at 80, 90 and 95 % with the hours until full; it reports what each run freed. Thresholds in
  `tools/disk/defaults.json`; on/off and the kit folder in config `diskGuard`.
- Run by hand the same day: Tier A freed 95.4 GB (95.3 % → 73.1 %).

Restart-gated.

Order sizes: quick, standard or big; the engine only moves a size up (2026-10-31, ADR-0072, ledger v18).

- Before, every brief got the full flow (planner, spec, ADR, plan, approval gate), so a one-page fix cost an
  hour of documents. Now each order has a size, and each size has its own preamble. The big preamble is the
  old text, byte for byte. Security, the push rule, LTR numbers and AR+EN are the same at every size.
- The chief of staff sets `size` on `dispatch` and `todo add`. The operator's `/quick`, `/full` or "quick fix"
  overrides it in code. No size means big. Customer, Codex and team orders are always big. Engine-made todos
  get their size by rule (Execute and merge: big).
- The upgrade guard in the governor hook moves a run up when it touches a sensitive area (migrations, auth,
  money, secrets, deploy, prod, a new module) or passes a size's limits on files, lines or services. It
  estimates on each call and measures with git at each commit point. A move to big means plan first, through
  the existing plan gate. The plan gate never holds a quick order.
- Fail closed: a guard that cannot be made, or a small brief sent into a live session, runs big (`size_forced`).
- A todo shows its size in `/todo`, the queue lines and Telegram (`[quick]`, `[quick→big]`), and on the
  console as an AR+EN chip and a Size row in the todo sheet. A quick result is clamped to 3 lines.
- Config key `sizes` (`docs/CONFIG.md`); `sizes.enabled: false` brings back the old flow.

Restart-gated.

Verified done: the engine assigns the verdict (2026-11-06, ADR-0085, ledger v19) — built on `dev`, not live.

- Before, a run that ended without an error made its todo `done`, on the worker's own word. Now a run can
  end `ready`, `failed`, `unreported`, `no_change_needed` or `awaiting-acceptance`, and the engine decides
  which: it runs the project's own checks (`.neo/checks.json`, frozen per project and accepted by the
  operator) at one revision in a clean worktree. A changed policy raises a `policy_changed` item and is
  never applied silently.
- The worker reports through a `report` tool. `enforce` mode sends a failing check back into the same
  session up to `checkRetries` times; `observe` verifies after the run and changes nothing. The chief of
  staff sets `workKind` and, only for a real condition, `acceptance` items. Also built: held-out suites, the
  diff review and security signals, `/verify` and `/verify policy`, a no-progress detector, the verbatim
  order, and tokens per verified-solved task in `/usage` and the metrics tool.
- Everything is off by default (`verify.mode: "off"`, `noProgress.enabled: false`, `verbatimOrder.enabled:
  false`). Config keys: `docs/CONFIG.md`. Rollout (observe, then enforce per project, spec §13) is the
  operator's step, each with fresh approval (ADR-0081).

Restart-gated.

Find the bug (2026-11-06, ADR-0086, ledger v20) — built on `dev`, not live.

- A bug fix now starts with a suspected cause and ends with a supported one. The `cause` tool records the suspect and
  its observations; the cause gate in the governor denies a code edit before a cause exists (a test file is allowed).
  Only the engine marks a cause supported: when a reproduction (a test that fails at the base commit and passes at
  the head) passes through the verification hub. A test that passes on the base blocks the order: "reproduction not
  established". Config: `verify.bug`.
- Loops gained gates (a command or a built-in, the exit convention in `docs/loops.md`), script-only loops with no
  worker, the `at` trigger, caps (`maxTokens`, `dailyFires`, `dailyTokens`), observe mode (`/loop <name>
  live|observe`), a silence token, a quiet alert, a denials line, and a `loop_runs` row per fire.
- Incidents: sources (engine faults, project commands, trackers), a state machine derived from facts, one bug todo
  per incident, `/incidents`, `/incident`, the `incident-sweep` and `incident-actions` built-in gates, and the
  `what_changed` tool. Production telemetry is never read by default (ADR-0087, proposed).
- Everything is off by default except one: `loops.observeNewLoops` is `true`, so a new loop starts read-only.
  Config keys: `loops`, `verify.bug`, `whatChanged`, `incidents`, `observability`, `bisect` in `docs/CONFIG.md`.
- T30, T31 and T32 are not built: they wait on operator decisions 4 and 5. The restart, any merge or push, and the
  rollout (spec §14) are the operator's, each with fresh approval (ADR-0081).

Restart-gated.

## 2026-11-06 — roadmap decisions

The operator accepted every recommendation in `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md`
(sections 3.1, 3.2 and 5). The decisions are recorded here, not in the plan files, because an edit to a plan file
makes the engine send the plan again as a new card. The only edit made to plan files in this pass is `- [ ]` to
`- [x]` for steps checked as built.

- **Closed.** `2026-10-04-neo-research-improvements`: the world-class plan replaced it. Backlog lines kept: P0.1 (one
  approval board), P2 (morning brief), P5.1 and P5.2. `2026-09-06-claude-app-feature-parity`: cut (PR watching is
  W3, many hosts is W5). "Agent View" stays as an idea only.
- **Cut and folded into W5.** `2026-11-02-codex-production-launch-grants` (ADR-0076): release tools that the engine
  owns serve both SDKs.
- **Parked.** `2026-11-01-codex-external-mcp-capabilities` (ADR-0075), because Claude is the selected worker. W8
  (parallel main work) stays parked; its 8.3 (company layer) joins MVP Phase 4. The reach-layer plan
  (`2026-10-27-neo-reach-layer-infinity.md`) is dropped. The shared-browser memory plan is "not now".
- **Joined.** `2026-07-23-memory-phase2` and `2026-10-06-one-project-memory` go to W7, decision 9. W6.1 joins W5.1
  (one registry for projects and their environments).
- **W7.** 7.4 is cut (codebase-memory and grep already cover a code index; ADR-0067 refused a second search store).
  7.5 (write-protect CLAUDE.md, MEMORY.md and `.claude/` on autonomous paths) is pulled forward.
- **Phase order:** W4, then W5, then W3 (narrowed).
- **D1 to D5:** all answered (a). D1 reload now. D2 Neo in observe for one week, then enforce, then eticket-v3.
  D3 only loops the operator switches on may ask a question. D4 Grafana + Loki + Tempo with GlitchTip, structured
  fields only. D5 W4, then W5, then W3.
- **Stale line.** The world-class plan (`2026-11-02-world-class-coding-agent.md`) still names the running build as
  `0a78705`. That is stale: the running build is `f41c805` (boot of 2026-11-06 16:03 UTC); `bf45749` ran from
  06:15 UTC. The plan file is not edited, for the reason above.
- **ADR number.** There were two files numbered 0067. The task-history ADR (older, a558281) keeps 0067. The
  Codex tools and SDK switch ADR (f68feef, 2026-11-01) is now `docs/adr/0089-scoped-codex-tools-and-platform-sdk-switch.md`.
  Nothing else in the repo referred to it by number. The ADRs that W3 and later planned to use move up by one.
- **Live now.** ADR-0083 (Opus lead, Sonnet implementer; commit 6efae1c) is in the build booted at 06:15 UTC.
  ADR-0088 (one plan card per plan while a worker runs; commit 74163d7) is in `f41c805`, the build booted at
  16:03 UTC.
- **Plans ticked as built** (steps checked against the code, tests and commits; steps that need a restart, deploy,
  live run or the operator stay open): the 14 plans from June to October (customer-email-gateway,
  trust-idle-and-files, loop-runtime, loop-crud, governor-hardening, context-policy, session-liveness,
  dispatch-mandatory-codebase-memory, context-efficiency-phase1, engine-event-log, priority-decisions-secretary,
  context-sweet-spot, operator-traceability-and-project-management, console-mobile-and-pwa), plus
  codex-planner-parity, codex-queue-side-lanes, codex-project-routing and sent-files task 1 (`file-kind.ts`).
  codex-worker-workspace-grants was already fully ticked. Still open on purpose: optional-github-protection (needs
  an approved push), task-history step 20 (needs the embedder), sent-files from task 2 on.

## 2026-11-06 — no fixed limits (#1194)

Operator order: no limit on any task or job he never gave; every limit is configurable, not fixed. Built on
`dev`; **live after the next reload** (ADR-0054).

- **Worker shell.** `workerShell.defaultTimeoutMs` / `maxTimeoutMs` set Claude Code's `BASH_DEFAULT_TIMEOUT_MS` /
  `BASH_MAX_TIMEOUT_MS`; `0` = the largest timer delay (no practical limit).
- **Silence abort is opt-in.** `dispatchStallMs` defaults to `0` (off).
- **Work limits to 0 (= none).** Verification (`checkTimeoutMs`, `totalTimeoutMs`, `securitySignals.timeoutMs`,
  `review.timeoutMs`, `review.maxTurns`), loop goals (`loops.goalTimeoutMs`; a custom loop no longer defaults to
  120 s) and gates (`loops.gateTimeoutMs` accepts 0), the post-edit hook timeout (1 day), and the security scans
  (`NEO_SCAN_TIMEOUT_S`, `semgrepTimeoutSec`, `osvTimeoutSec`, all default none; the 60 s hook cut is gone).
- **`engineTimeouts`.** The engine's own call bounds are one config block (`0` = none).
- **Kept as safety bounds (configurable):** the engine guards `engineTimeouts` (git reads, docker API, worktree
  remove...), `verify.gitTimeoutMs` (60 s, verification git reads), the updater bounds (now config
  `updates.timeouts`), semgrep's per-rule bound (`NEO_SEMGREP_RULE_TIMEOUT_S`, 20 s), the rule-pack download
  (`NEO_RULES_FETCH_TIMEOUT_S`, 30 s), the backup `timeoutMs` (`backup/cfg.ts`) and the loop gate default (60 s,
  `loops.gateTimeoutMs`).

**Review fixes (same day).** The principle: a limit on the WORK (a worker's command, a check, a scan) defaults to
none; a bound that keeps the ENGINE from freezing, or lets other work go on, is an engine guard that keeps a value
and stays configurable. Fixes: `engineTimeouts.worktreeGitMs` back to 60 s (synchronous git on the daemon thread);
`contextPolicy.handoffTimeoutMs` 180 s, `codebaseMemoryIndexTimeoutMs` 300 s and `notes.questions.consultMaxTurns` 12
restored as guards. The stall monitor (when on) judges a worker alive by a running call with a live marked process or
a live background task (`ToolCallsTracker.liveBackground`), no longer by a task id alone. The preamble tells workers
never to pass `timeout` to a shell call and to use `run_in_background` and poll (and is shorter than before).
`workerShell.bgWaitCeilingMs` sets `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`. The customer/ingress path keeps bounds
(`ingress.workerShell`, `ingress.stallMs`). The verification's abort signal now stops its review run. Timers are
capped at the largest delay (`nonNegMs`, goal judge, loop goal, failsafe); a loop's explicit goal `timeoutMs: 0` stays
no limit; `stopFrontendsMs` must be 1 or more; with the stall off the liveness tick still follows the drain window.
The `DEFAULT_EXEC_TIMEOUT_MS` line above was wrong to call that value configurable then: it is now
`updates.timeouts.execMs`.

## 2026-11-06 — shell folder (ADR-0092, roadmap step 4)

Every shell rule (size guard, project fence, held-out fence, cause gate, side lanes, bisect, publication) judges a
call from the folder its shell is in, as the CLI reports it (`41a44fd`, `bd5370c`). Fixes gold #1190 (a `package.json`
bump in `ui/` moved a quick order to big) and two fence gaps (`../..` out of a subfolder; a `cd` into the held-out
suite). Built on dev, live after the next reload.

## 2026-11-06 — customer briefs run in their own fenced session (ADR-0093, roadmap step 7)

A customer-driven brief never enters, resumes or reports into an operator session: it runs in its own read-only
customer session (code in a `customer/<key>` worktree), with no operator tools, no auto-memory and the CLI's write
block; customer todos start only on the customer path; a customer branch is merged only after the operator accepts it
(`55ab552`, `c151036`, `024aba6`). Built on dev, live after the next reload.

## 2026-11-07 — instruction files are write-protected on autonomous paths (ADR-0094, W7.5)

Loops, customer work, engine helper runs and engine-started background dispatches can no longer change
`CLAUDE.md`, `AGENTS.md`, `MEMORY.md`/`memory/`, `.mcp.json`, `.claude/` or `.codex/` by themselves (deny, or an
approval card for a background dispatch); the operator's own sessions are unchanged. A before/after check of those
files around each guarded run raises one `instruction_changed` item for an unapproved change (`939ab1b`, `d9c984b`).
Built on dev, live after the next reload.

## 2026-11-07 — Own the PR (ADR-0097, W3, ledger v21)

Neo links the PRs its own work made (`pr_links`), reads their checks and allowed review text, and delivers new events
to the owning todo as one round at a time in a `pr` lane worktree on the PR's branch. One notice marks a merged or
closed PR. Dependency-update PRs fold into one card with one locally tested combined update per project. `/pr`, the PR
attention kinds, PR metrics and the console block are in. Run heads (start and end HEAD of every order) are recorded.
Neo writes nothing to GitHub; a GitHub write is a publication action. The links, the `pr-reactions` and `dep-updates`
loops and the dependency grouping are off by default (`pr.*`, loops observed). Checked end to end with fakes
(`tests/w3-e2e.test.ts`). Built on dev, live after the next reload.

## 2026-11-07 — Index the why (ADR-0099, ADR-0100, W7, ledger v22, `history.db` v3)

The task history now indexes six more kinds: incidents and causes (from the ledger) and commits, ADRs, glossary terms
and auto-memory notes (from each tracked repository, through a repo feed). Each hit carries its provenance: origin,
file and commit, ADR status, commit link and stale code references. Each run's commits are recorded (`run_commits`).
Commit trailers (`Neo-Trace`, `Neo-Todo`/`Neo-Order`, `Neo-Plan`) are off by default (`history.trailers`). Auto-memory
is the one project memory: `/memory`, `/correct`, `/memory forget`, health items, a console Memory panel and
`tools/memory/admin.ts`. Neo memory Phase 2 is retired. Repeated corrections can become a proposed rule through the
`corrections-review` loop, and an over-limit index through `memory-tidy`; both loops are off and observed by default.
Checked end to end by `bun tools/history/w7-check.ts`. Docs: `docs/history.md`, `docs/memory.md`. Built on dev, live
after the next reload.

## 2026-11-07 — Count tokens once, cache the rules, replay like for like (W4, ADR-0090, ADR-0091, ledger v23)

Every SDK result is now booked once in the ledger (`spend` journal): the change from the session's booked total, tagged
with the session, the run and the work class. The meter, `/usage`, the dashboard, the console and the metrics read that
journal, so a resumed session no longer counts twice. The standing rules can ride in the cached system prompt
(`briefs.carrier: "system"`, off by default). The context size comes from the stream and the SDK (`context.live`), and a
worker transcript is archived before compaction (`transcripts.archive`). Helper agents get config caps and one return
contract. A zero-token docs audit (`docs-audit` loop) raises housekeeping items, and the docs sweep wakes a model only
on a day with commits (`docs-changed` gate). Replay cohorts (`/replay`, `tools/replay.ts`) compare harness changes on
the same past todos. Everything new is off by default. Probe answers: `docs/sdk-notes.md`. Checked end to end by
`bun tools/w4-check.ts`. Docs: `docs/CONFIG.md`, `docs/loops.md`, `docs/metrics.md`. Built on dev (commits 2520961 to
737686a), not live; going live is the operator's reload.

## 2026-11-08 — Hosts and deploys: Neo reaches a server only through its own tools (W5, ADR-0095, ADR-0096, ledger v24)

A project now has environments (`dev`, `staging`, `prod`) on named hosts, from one registry in `config.json`. A remote
host runs a small deploy shim behind a forced-command `neo-deploy` user; the engine's SSH key can run only the shim's
nine typed verbs. A deploy is a state machine: a worker or you propose, a card shows the manifest, only your tap
approves, then pull, backup, migrate and up run as detached host jobs, two health windows judge the result, and a bad
result rolls back by itself only when the database changes allow it. A freeze stops all deploys. Workers get four tools
(`deploy_status`, `deploy_health`, `deploy_logs`, `deploy_propose`; none approves). The prod rule set (floors for the
deploy key and `NEO_ENV`, built-in rules in `off`, `observe` or `enforce`, and `/rules` of your own) makes the governor
stricter about production reach and fails closed at boot. New: `/deploy`, `/hosts`, `/rules`, `/audit`, console
Environments and Hosts panels, 13 attention kinds, deploy metrics, `NEO_ENV` in every worker launch, an opt-in local
harness (`tools/deploy/harness`). Everything is off by default. Operator guide: `docs/deploy.md`. Config:
`docs/CONFIG.md`. Built on dev (commits bd4576b to ca05ae7), not live; going live is the operator's reload, and every
server step of spec 16 needs its own approval.

## 2026-11-08 — Cross-project changes: one change across projects through an API (W6, ADR-0103, ledger v25)

Each project may describe itself in a `neo.yaml` (Backstage format): its type, the APIs it provides with their contract
files, the APIs it consumes, and what it depends on. Neo reads it from the base branch, and a version counts only after
you accept it (`/catalog accept`). The accepted entries give a project graph and a blast radius. A change that crosses
projects is now a change-set: the chief of staff plans it with the `change_set` tool, you approve one card, and the
engine orders the legs, starts each only when the legs before it are live, and verifies them. A breaking change has an
expand leg, consumer legs and a contract leg. Contract checks in `.neo/checks.json` are judged by exit code only; a
missing tool is "unavailable", never a pass. Compatibility cells are cached by their inputs, and the `compat-matrix`
loop (off by default) runs the live cells each day. New: `/changeset`, `/catalog`, `/blast`, `/compat`, console panels
and matrix (AR+EN), change-set metrics, attention kinds `compat_broken` and `compat_unchecked`. Everything is off by
default (`catalog.enabled`, `changesets.enabled`). Guide: `docs/changesets.md`. Config: `docs/CONFIG.md`. Built on dev,
not live; going live is the operator's reload.

## 2026-11-08 — Every card button works the same on Telegram and the console (ADR-0102, ledger v26)

The console now has the same action buttons as the Telegram cards, with the same effect. Every press goes through one
engine path (`card-actions.ts`) and one escalation desk (`escalation.ts`). The first answer wins: a later answer from
either surface gets "already answered" with who answered and when. An answer on one surface edits the card on the
other, live. A governor approval has Allow and Deny in the console, with the command in a code block. The console
route `POST /api/card-action` needs the admin session and a session-bound CSRF token; a stale tab is told "Your console
session changed". Every action is written to the action journal. Config: `cards` in `docs/CONFIG.md`. Real-browser
check in EN and AR at 390 px: `tests/console-card-actions.e2e.test.ts`. Built on dev, not live; going live is the
operator's reload, and open console tabs need one fresh page load.

## WCCA W2 T31 and T32: telemetry tools and the tracker source (ADR-0087, decision 5)

Built on dev, not live. Three read-only tools on operator sessions of a project that has a profile: `telemetry_count`,
`telemetry_logs`, `telemetry_trace`, over Grafana Loki and Tempo through an engine-held token (the variable name is scrubbed from
workers). The engine composes the selector; count comes before logs; every call records a `telemetry_query` event. A production
project answers structured fields only (error type, route, status, counts, stack frames of file/function/line): free text and
exception messages are dropped, not redacted. The GlitchTip tracker is an incident source with the same rule (the title is the
error type and route). Off by default: `observability.enabled` false, `prodTelemetry` `never`. Config: `observability` and the
tracker fields of `incidents.sources` in `docs/CONFIG.md`; tool card `docs/tools/telemetry.md`. Only tested against a fake HTTP
server, not a real Grafana or GlitchTip.


## 2026-11-08 — Worker internet, recovery, console space and publication scan scope

The following changes are committed locally; activation in the running daemon and publication are unverified.

- **Own-work internet:** new own-work workers default to public networking independently of their filesystem
  policy. Malformed configuration disables networking; customer/ingress restrictions survive fresh-order handoffs.
  Codex uses its managed public proxy with private/local destinations disabled; Docker access remains an explicit,
  separate privilege. ADR-0106 supersedes ADR-0105's project-only network opt-in. The governed-Claude fallback for
  public read-only requests is additional uncommitted work, not part of this committed implementation.
  See [ADR-0106](adr/0106-own-work-workers-have-public-internet-with-independent-filesystem-policy.md) and
  [worker internet policy](CONFIG.md#worker-internet-policy).
- **Console space:** Pinned and Running now each collapse independently to a thin title/count row. Each choice
  persists in local storage across reloads; updates preserve header focus and list scroll position. EN and AR
  browser coverage is in `tests/console-panels.e2e.test.ts`.
- **Dispatch recovery and loop alerts:** identical tool input with changing output counts as polling; bounded
  Bash waits skip the repeated-tool counter, while changing wait output resets the digest fingerprint. Alerts
  distinguish repeated tools from no new commit/note. Fresh operator dispatches carry fixed recovery guidance
  after a failed/stalled run or an explicit unreported/stale verdict; the guidance grants no new permissions.
  See [recovery spec](superpowers/specs/2026-11-08-dispatch-recovery-notice.md) and
  [dispatch settings](CONFIG.md).
- **Command completion:** timeout/abort retains captured output and settles readers after the direct child exits,
  even if descendants retain inherited pipes. Process-group cleanup remains; ordinary successful output still
  drains. Pre-aborted commands spawn no child and do not fabricate a timeout. See `runCommand` in
  [configuration](CONFIG.md) and `tests/run-command.test.ts`.
- **Updater transport:** MCP probe write/flush/read failures return a failed probe and clean up without an
  unhandled rejection or waiting on stream cancellation. See `src/engine/update-sys.ts` and
  `tests/update-sys.test.ts`.
- **Publication scanning:** push Trivy scans complete committed trees for all positive revisions, using Git
  object bytes rather than working files, ignore/export rules or checkout filters. Snapshot failures block the
  push; other scan layers retain their existing scope. Installed-kit activation remains a separate requirement.
  See [ADR-0104](adr/0104-push-trivy-scans-the-complete-committed-trees-being-published.md) and
  [security checks](security-checks.md).

## 2026-11-12 — Golden set build starts, a waiting todo says why, push scan level (ADR-0114, ADR-0024, ledger v31)

All of this is on `dev` and not in the running build (boot `06f0132`); the engine parts need a reload.

- **Golden set, tasks T1-T5 of 12** ([ADR-0114](adr/0114-a-golden-entry-is-graded-by-held-out-tests-in-a-sealed-clone.md),
  [plan](superpowers/plans/2026-11-12-p1-golden-set.md)). Ledger v31 adds golden replay rows, grades and replay
  spend; `replayEntries` still returns only recorded rows, so `/replay run` and the W4 report do not change.
  New knobs `replay.golden.*` and `changeGate.mode` (see [CONFIG](CONFIG.md)); golden runs stay off by default
  (caps 0). `harnessCfgHash` now also covers `workerContext`, `sizes` and `workerToolOutput`, and
  `applyCandidate` refuses a key outside those sections. `sealed-clone.ts` makes a clone at a base commit with
  no remote; the governor denies every tool access to a lane's sealed roots. `golden.ts` finds a source todo,
  splits code from tests, proves an entry (fails on base, passes at head) and stores a checked overlay.
  `runBatch` gains `repeat` and `allowNext`; replay tool deps gain `historyUntil` and `noCodebaseMemory`.
  T6-T12 (CLI, candidate finder, sealed dispatch, change gate, grader, reports, nightly loop) are not built.
- **A queued todo says why it waits** (bug, waselni #1325). A refused start now leaves a record
  (`src/engine/todo-wait.ts`, ledger meta `todo-wait:<id>`) that names the dirty files. The dispatch reply,
  `/todo list` and `sessions` show it. `/todo retry <id>` on a queued todo checks again now and still fails
  closed on a dirty tree. One `todo_wait` attention item comes after `todoWaitAlertMs` (default 10 min, `0` =
  off); a paused or busy queue never alerts. Tests: `tests/todo-wait-recheck.test.ts`.
- **Push scan level is the operator's host setting** (ADR-0024 amendment). `pushScan` in `host.json`: `deep`
  (unset, every layer), `quick` (secrets in the pushed commits and their changed files) or `off`.
  `/security-scan` always runs every layer. Write-time, pre-commit and nightly layers do not change. See
  [security checks](security-checks.md).

## 2026-11-13 — Held messages are saved, finished runs stop re-queueing, WIP notes are appended (ADR-0029)

All of this is on `dev` and not in the running build (boot `06f0132`); it needs a reload (ADR-0054).

- **A message held by a worker transition is saved, not dropped.** Before, the operator only read "worker
  transition held — your message was not delivered". `holdMessage` (`src/engine/pipeline.ts`) now puts a
  project's message in the todo queue (`interactive`, lane `queue`: durable, first in first out, with
  `todo retry`/`cancel` and the `todoWaitAlertMs` alert). It starts by itself when the transition clears. A
  message to the company goes to the dispatcher inbox; the company reads it with its next wake or message.
  With no todo queue, the reply quotes the words back so the operator can send them again. Tests:
  `tests/pipeline.test.ts`, `tests/todo-wait-recheck.test.ts`.
- **A finished run no longer re-queues itself** (bug, waselni #1348 ran four more times and #1350 never
  started). "Next steps" lines that wait for the operator are no work; a continuation whose next steps did not
  change stops (event `todo_continuation_stopped`); the queue line says "starts next", not "starts now". See
  the [ADR-0029 amendment](adr/0029-a-handoff-always-says-what-happens-next-and-neo-keeps-its-note-out-of-the-repo.md).
  Tests: `tests/handoff-next.test.ts`.
- **Wrap-up never overwrites a WIP note.** The stall-limit and reload wrap-up text (`WIP_NOTE_LINE` in
  `src/engine/context-policy.ts`, used by `wrapUpBrief` and `wrapUpFollowUp`) tells the worker to read an
  existing WIP note and append a dated section. It drops an item only when it verified the item is done.
  Tests: `tests/reload.test.ts`.

## 2026-11-17 — Handoff loops stop, side todos start on a free project, stale exclusive-run claims clear

The service restarted at 22:19 UTC on 17 Nov from the working tree at `4e490cb`. So the first two fixes are live;
the third (`9717c6e`) is on `dev` only and needs a reload (ADR-0054).

- **A failing worker-transition handoff no longer repeats for ever** (`1d692f5`, live). Bug: every waselni todo
  (#1401-#1405) read "the project's session is writing its handoff note" with no session. The handoff resumed the
  old 1M session, timed out after `handoffTimeoutMs` (180 s) with no note, and the queue started it again every
  3 minutes. Now `runHandoff` (`src/engine/context-policy.ts`) records a `handoff-failed` context event. After
  `contextPolicy.handoffFailureLimit` (2) failures inside `handoffFailureWindowMs` (30 min), dispatch refuses at
  once with a plain message. `todo retry` writes `handoff-failed-reset` and allows one more try. The count is in
  the ledger, so it survives a restart. Open: why that big session writes no note. Tests:
  `tests/handoff-failure-loop.test.ts`, `tests/config.test.ts`. Config: `docs/CONFIG.md` (`contextPolicy`).
- **A read-only, ops or test side todo on a free project runs as a side lane** (`4e490cb`, live). Bug: prod-ops
  #1418 never started. A free project turned the side brief into a main-lane todo, and the main-lane transition
  wanted a clean tree. `isSharedFolderKind` (`src/engine/lanes.ts`) now keeps these kinds as side lanes in
  `submit` (`src/engine/todo-queue.ts`). They start in a fresh session with no handoff. `code`, `queue` and
  unlaned briefs keep the clean-tree rule. See the
  [ADR-0057 amendment](adr/0057-side-lanes-small-tasks-run-beside-the-main-task.md). Tests:
  `tests/side-lane-free-project.test.ts`, `tests/todo-lanes.test.ts`.
- **A stale "exclusive run" claim no longer blocks a project's queue** (`9717c6e`, not live, #1427). Bug: waselni
  #1414 and #1426 waited on "exclusive run" while the session was idle. The 60 s recovery pass finalized a run
  before the run did, so the run's own `settleAttempt` (`src/engine/dispatch.ts`) returned early and the in-memory
  claim was never deleted. Now `settleAttempt` still calls `onFinalized` when the ledger already holds a result,
  `finalized` (`src/engine/queue-main-workspace.ts`) drops the claim of a closed attempt, and `pipeline.ts`
  releases the claim when a handoff rejects. Tests: `tests/queue-main-workspace.test.ts`.

## 2026-11-19 — Done is agreed before the code, tested in the running app, and review is measured (ADR-0115, ledger v33)

Plan: `docs/superpowers/plans/2026-11-12-p1-done-contract-tester-review.md` (T1-T15). Built on `dev`, not live: it
needs a reload (ADR-0054). Every part is off by default; the operator's rollout steps are spec §10.

- **Knobs and ledger** (T1, T2). `verify.acceptance`, `verify.tester`, `verify.reviewVote`, `verify.reviewFix`,
  `verify.scorecard` and `verify.observeUnreportedLine`, each with a per-project override where `docs/CONFIG.md`
  says so. Ledger v33 adds the `review_findings` table and `verifyMode` on verified rows.
- **The done contract** (T3, T4, T12). The worker's `acceptance` tool (beside `report`, only with
  `acceptance.workerItems` and a todo) states what done means before the first code edit. After the first edit only
  additions are taken, marked late. The finish verifies the live items.
- **The tester** (T7, T8, T10, T11). With `tester.enabled` and a `required-tester` item, Neo starts the project's app
  from the policy's `app` section on loopback and runs a fresh Sonnet tester. It may use only the origin-limited,
  read-only Playwright tools and `app_request`, and answers through `tester_report`. The engine grades the answer
  and keeps the captures. Codex own work: the tester is unavailable.
- **Measured review** (T5, T10, T11). Review findings are stored as rows and resolved by the next diff (`fixed`,
  `persisted` or `dropped`). With `reviewVote.enabled`, a big order that hits a risk rule gets several shuffled
  review passes, and a finding is kept when a quorum agrees.
- **No silent end** (T13). With `observeUnreportedLine`, an observe run with no claim says `report: none —
  unreported` under its result line, and no second 🔎 line is sent.
- **Operator surfaces** (T14). With `verify.scorecard.enabled`, `/usage` adds one `verdicts …` line under each
  verified project line (verdict counts, claim mismatches and rate, unreported, contracts, tester results, the review
  fix rate per profile). The console project view gets a Scorecard section, and `/project` gets a `scorecard:` line,
  from the AR and EN catalogues with every number LTR. `/verify score [project] [days]` prints the full card on demand
  (it does not need the knob). Code: `src/engine/verify-scorecard.ts`, `src/frontends/web/scorecard-render.ts`.
- **Proof** (T15). `tests/tester-planted-defect.test.ts` (scripted tester) fails the planted a2 defect only. The live
  probe `tests/sdk-live/tester-planted-defect.live.test.ts` runs the real tester. It is skipped unless `NEO_LIVE=1`
  and is ready for one manual run. Cards: `docs/tools/acceptance.md` (candidate). Metrics: `docs/metrics.md`.

## 2026-11-20 — Lag alerts are damped and show the host, console rows get a time, big-order briefs are narrower

- **Lag alerts** (`74c26dc`, `ef654de`). An event-loop lag alert now needs the lag to last (sustain window) and
  to clear (recover window). There is one alert per cooldown. Spikes held back are counted and added to the next
  message. A chronic flapper gets one digest. The knobs are under `health.*` in `docs/CONFIG.md`. Each alert also
  carries a host line from `src/engine/host-load.ts` (load, CPU steal since the last sample, swap use), so a
  starved host is not mistaken for a blocked engine. Built on `dev`; it goes live at the next operator reload.
- **Console time** (`196a40d`). `src/frontends/web/time-format.ts` is the one timestamp rule: the time for today,
  the date and time for an older day, the year too for another year. "Today" is the viewer's own day. Digits stay
  Latin, and the caller wraps the result as an LTR isolate. Every feed event now carries `at`, the time the engine
  emitted it (`emit()` in `src/engine/web-channel.ts`, stamped once), so a replay shows the same time.
  Not yet committed, in the working tree (22 Nov, still so on 4 Dec): `stampHtml` renders each feed row's time as a
  `<time class="ts">` with an LTR isolate and a full date-and-time tooltip (`time.at` in the AR and EN
  catalogues; the `.ts` style is in `index.html`). `feedMsg` appends it, and a stream event passes its own `at`
  (an event from an older daemon has no `at`, so the page uses its own clock). The `/attention` list, the
  escalation card and the file row show the stamp too.
  Loop last-fire, history hits, thread messages and the todo detail use the same `stamp()` instead of the plain clock.
  Tests: `tests/console-time-format.test.ts` (`stampHtml`), `tests/console-i18n.test.ts` (every feed row ends with a
  stamp).
- **Big-order briefs** (`b4270f0`, operator, 2026-11-20: no scope or test inflation). In `src/engine/standing-rules.ts`
  the plan rule now says: plan only what the order asks (goal, acceptance criteria, real edge cases); extras are
  follow-ups; keep the spec near 150 lines with at most 10 acceptance criteria. The quality rule is "production-grade;
  tests cover the behaviour you change". The lead writes no code (the `implementer` does), checks its diff and its
  reported tests, and does not rerun them. Run only the tests near the change, never the full suite. See the
  amendments in ADR-0063 and ADR-0072. The commit message also names planner effort `high` and a Sonnet default and
  big lead. The tracked defaults in `src/config.ts` are unchanged (`planner` is still `opus`/`max`); such a change
  would be in the local `config.json`, which is not tracked.
- **PWA share target, in progress** (working tree, 22 Nov; ADR-0022 has no addendum yet). The service worker
  takes a same-origin `POST /share` (`isShareTarget` in `src/frontends/web/sw-rules.ts`). `stashShare` in the new
  `src/frontends/web/share.ts` parks the title, text, URL and files in the device cache `neo-share-v1` (one share at
  a time, kept for one hour), and the worker answers 303 to `/?share=1` (`failed` if the stash fails). `takeShare`
  reads it once. Not done yet: the manifest `share_target`, the server `POST /share` fallback (303 to
  `/?share=unsupported`, reads no body) and the page code that calls `takeShare` and stages the files through
  `/upload`. `tests/console-pwa.test.ts` already expects the manifest and the fallback: on 25 Nov its 2 share tests
  (manifest `share_target`, `POST /share` fallback) still fail. On 3 Dec and again on 4 Dec the same 2 are the only failures in
  `console-pwa`, `console-share`, `console-time-format` and `console-i18n` (65 pass; the 25 Nov run also covered
  `queue-main-workspace`: 80 pass). `tests/console-share.test.ts` (9 tests) covers the stash. The `sw-rules.ts` header
  now says the share target is the one POST the worker takes. Do not call this a feature until they are in.

## 2026-11-22 — Queue and index fixes (`1c82324`; waselni #1459, eticket-v3 #1439)

- **Side todo moved to the main lane.** `mainTodoOrigin` in `src/engine/ledger.ts` returned `unknown` for a todo
  whose earlier order ran in a `neo-lanes` worktree, so the main lane refused it as unsupported. A folder under
  `/neo-lanes/` now counts as canonical, and the retry goes on.
- **Host cap counts running todos only.** `src/engine/todo-queue.ts` no longer reads `mainWorkspace.hostRuns()`
  for `hostRunning`. It counts todos with status `running`, so idle or waiting sessions (5 phantom runs on 22 Nov)
  do not fill `lanes.maxDispatchesHost`.
- **A hung index no longer holds a dispatch.** `ensureIndexed` waits at most 120 s, then the dispatch starts
  without the index (eticket-v3 had sat "preparing" for 10 h). See the amendment in ADR-0028.
- Tests: `tests/queue-main-workspace.test.ts`, `tests/codebase-memory.test.ts`. Built on `dev`; live only after
  the next operator reload (ADR-0054).

## 2026-11-24 — The operator's own message skips the host cap; the dispatch brief keeps the operator's words (`5ba7a72`)

- **Host cap does not hold the operator's own open.** In `src/engine/queue-main-workspace.ts`, `claimCanonical` and
  `recheckCanonical` (the claim for a session the operator opens) no longer return `host_capacity`. The cap counts
  todo runs, not a person, so an open was held only because todos filled the host (the 22 Nov phantom runs in
  `1c82324` were one cause). The other waits stay: `canonical_session`, `canonical_pool_active` and
  `stale_resume_session`. A todo run (`claimHost`, `recheckHost`) is still held by `hostCap`.
- **The dispatch brief is the operator's words.** The `task` field of the `dispatch` tool in
  `neoMcpServers` (`src/engine/dispatch.ts`) used to ask for "a clear, self-contained brief". Per the commit message,
  briefs grew 5 to 25 times and carried invented details. The field now says: keep the operator's own words when they
  are clear, add only what the project cannot know (a resolved reference, an attached file path), and never invent
  parameters, steps or limits.
- Tests: `tests/queue-main-workspace.test.ts` (4 lines changed to match; passes on 25 Nov). The `dispatch.ts` change
  is a tool description, so no test covers it. Built on `dev`; live only after the next operator reload (ADR-0054).

## 2026-12-03 — A waiting todo re-checks the slot holder every pass; stale open threads close (`b463856`, `9f6b9c0`)

- **Queue hold, interim fix** (`b463856`; eticket-v3 #1821 and #1825, same fault as waselni #1639). In
  `src/engine/todo-queue.ts`, `retireSettledHolder` now runs on every refused pass of the head todo, not only when
  its wait reason changes. A session that was mid-turn when the todo first waited and settled later is now closed
  (`close()`, the run ends as done and the SDK session stays resumable). `parkedSessionOf` never treats a session
  with a running tool or a live background task as settled. This is the first step of ADR-0124 (see its "Interim
  step built" section). Not built: `slot-holders.ts`, the holder-naming alert and the background ceiling.
  Test: `tests/todo-wait-recheck.test.ts`.
- **Stale open threads** (`9f6b9c0`). The hourly waiting sweep (`src/engine/waiting-sweep.ts`) now re-derives every
  OPEN thread idle for `waitingSweep.staleOpenAfterMs` (default 6 h; `docs/CONFIG.md`), so a thread with no queued
  todo and no live session becomes done. Before this, the state was written only when something touched the thread,
  so a restart or a cancelled todo left such threads open. The sweep runs in its own process and cannot see live
  sessions, hence the idle threshold.
- **Console project rail.** `GET /api/thread-projects` takes an optional `state` (`ledger.threadProjects(limit,
  state)`); a value that is not a thread state is ignored. The rail counts now follow the state filter on the
  threads page. Tests: `tests/waiting-sweep.test.ts`, `tests/console-threads.test.ts`.
- Built on `dev`; live only after the next operator reload (ADR-0054). The console time stamp and the PWA share target
  (see 2026-11-20) are still working-tree changes and are not part of these commits.

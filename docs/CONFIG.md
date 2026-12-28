# Configuration reference

Neo resolves every setting with the precedence **environment variable → `config.json` → built-in
default** (`src/config.ts`). Secrets belong in `.env`; structured non-secret knobs belong in
`config.json`. Both files are gitignored — only `.env.example` and `config.example.json` are
committed. A fresh clone runs with a single value set: `TELEGRAM_TOKEN`.

## GitHub protection is not a release setting

Native branch protection/rulesets are optional hardening, including private repositories. No paid
upgrade or protection-availability probe is a publication/deployment prerequisite. Preserve configured
protection and the independent safeguards in [release policy](release-policy.md). The `github` scanner
reports repo/CI/security health; a failed or unavailable GitHub feature is not itself a protection gate.
This policy introduces no config switch, bypass, approval gate or deployment authority.

## Secrets & deployment (`.env`)

These are read from environment variables (a few also fall back to `config.json`). Put the sensitive
ones in `.env` (`chmod 600`).

| Variable | Env-only? | Default | Purpose |
| --- | --- | --- | --- |
| `TELEGRAM_TOKEN` | yes | — | BotFather token. Required for the Telegram bot + web console. |
| `GEMINI_API_KEY` | yes | *(empty)* | Gemini key for the customer-facing path. Never touches the Claude subscription. |
| `AGENT_INGRESS_SECRET` | yes | *(empty)* | Bearer secret for `POST /agent/ingress` (and `/inbox` unless `INBOX_INGEST_SECRET` is set). Compared in constant time. Empty → those endpoints refuse all requests. |
| `INBOX_INGEST_SECRET` | no | *(empty)* | Its own bearer secret for `POST /inbox` (the gateway's customer-message ingest), so one leaked secret does not open both endpoints. Empty → `/inbox` uses `AGENT_INGRESS_SECRET`, as before. |
| `STITCH_API_KEY` | yes | *(empty)* | Google Stitch MCP (design generation) for operator workers. Off when empty. |
| `BOT_USERNAME` | env or `config.json` | *(auto via getMe)* | Bot `@username` (no `@`) for the web Telegram Login Widget. |
| `WEB_HOST` | env or `config.json` | `127.0.0.1` | Interface the web console binds. Set to a bridge IP to let a proxy reach it. |
| `WEB_PORT` | env or `config.json` | `3003` | Web console port. |
| `PUBLIC_URL` | env or `config.json` | *(empty)* | Public HTTPS URL the console is reached at (behind your proxy). Also the base of the `/trace` link to a long thread (`<PUBLIC_URL>/api/trace/<ref>`); empty → the link is the bare path. |
| `GATEWAY_SEND_URL` | env or `config.json` | *(empty)* | Customer-reply gateway `/send` endpoint. Off when empty. |
| `MEETING_LINK` | env or `config.json` | *(empty)* | Booking link for the customer-reply CTA. |
| `BUSINESS_NAME` | env or `config.json` | *(empty)* | Name customer replies sign off as (never "Neo"). |
| `NEO_WORKER_MODEL` | env or `config.json` (`models.default`) | `opus` | The model fallback for unsized work; configured size/path and shipped size/role models take precedence. A deployment escape hatch — the normal home for this is `models.default` in `config.json`. See "Worker models". |
| `CODEBASE_MEMORY_BIN` | env or `config.json` | *(empty)* | Path to the codebase-memory MCP binary (code intelligence) for Claude and Codex operator project workers. Codex enables only the seven query tools; indexing stays engine-owned. Off when empty. |
| `WORK_ROOT` | env or `config.json` | `/home` | Root holding your project repos (picker / dispatch / loop fence). |
| `COMPANY_FOLDER` | env or `config.json` | `<repo>/agent` | The always-on "company" workspace folder. |
| `NEO_LOOP_SCHEDULER` | env or `config.json` | `1` (on) | Set `0` to disable the loop scheduler. |
| `DECISIONS_CHAT_ID` | env or `config.json` | *(unset)* | Telegram chat/group id for the high-priority **Decisions** channel — blocking questions, escalations, failures. Keep it unmuted; mute the normal DM (the firehose). Unset → decisions are still tagged, tracked, and reminded, but post to the admin DM. |
| `HISTORY_EMBEDDER_KEY` | yes | *(empty)* | ADR-0067: the bearer key of the local embedder (TEI). Written by `tools/history/install.ts`. Empty → meaning search is off (`not_configured`); keyword search works. The name is `history.embedder.keyEnv`. |
| `SHARED_QDRANT_URL` | yes | *(empty)* | ADR-0067: the shared Qdrant (written by ops). Must be loopback. Empty → meaning search is off; keyword search works. The name is `history.vectors.urlEnv`. |
| `SHARED_QDRANT_API_KEY` | yes | *(empty)* | ADR-0067: Neo's JWT for its `neo_*` collections (written by ops). A plain or global key is refused. A new key needs a reload. The name is `history.vectors.keyEnv`. |
| `NEO_POST_EDIT_TIMEOUT_S` | no (read by `tools/security/install.ts`) | `86400` (1 day) | The Claude Code hook timeout, in whole seconds, of the post-edit security scan hook the installer writes to `~/.claude/settings.json`. No fixed 90 s limit. A value that is not a whole number above 0 gives the default. Re-run `bun tools/security/install.ts` after a change. The scan itself has no limit (see `NEO_SCAN_TIMEOUT_S`). |
| `NEO_SCAN_TIMEOUT_S` | no (read by `tools/security/scan.sh` and `hooks/post-edit.sh`) | unset = `0` (no limit) | One time limit, in whole seconds, for the post-edit scan, each semgrep part, the gitleaks run and the Go call analysis. `0`, unset or a value that is not a whole number = no `timeout` wrapper. A repo's `semgrepTimeoutSec` / `osvTimeoutSec` apply when this is unset; their default is also `0` now. A cut part is listed as a missing part. (#1194)|
| `NEO_SEMGREP_RULE_TIMEOUT_S` | no (read by `tools/security/scan.sh`) | `20` | Semgrep's own per-rule, per-file bound (`--timeout`). A safety bound, kept at its old value; `0` = none. |
| `NEO_RULES_FETCH_TIMEOUT_S` | no (read by `tools/security/update-rules.sh`) | `30` | Network bound for downloading one semgrep rule pack. A safety bound, kept at its old value; a failed download keeps the old copy. |
| `SECRETARY_CRON` | env or `config.json` | `0 8-22/2 * * *` | Cron (server-local) for the secretary digest loop. The loop is still opt-in (`/loop secretary on`). |

## Structured knobs (`config.json`)

Non-secret tuning, read only from `config.json` (copy `config.example.json`). All optional.

| Key | Default | Purpose |
| --- | --- | --- |
| `telegramAllowFrom` | `[]` | Numeric Telegram ids allowed to reach the bot / claim admin. Empty → first-come trust-on-first-use. |
| `providers` | `{ ownWork: "subscription", customerWork: "gemini" }` | Provider routing (the compliance firewall). `ownWork` may be `"subscription"` (Claude Agent SDK, default) or `"codex"` (OpenAI Codex SDK). |
| `solo` | off | [Solo pilot](solo-pilot.md) restricts managed launches to verified subscriptions, refuses paid SDK choices and requires current provider-specific confirmation that overages are disabled. See [ADR-0130](adr/0130-solo-subscription-launches.md). |
| `subscriptionInteractiveReservePct` | `0.2` | In the web panel, **Usage → Interactive reserve** accepts 1–99% in whole numbers. The saved value overrides this file across restarts and applies at the next background check. It sets the slice of `budgetWindowUsd` held back for the operator's own turns. It gates **background work only** — loop fires, scheduled jobs, and dispatches a *schedule* originated are held once *total* window spend reaches the rest (the background allowance, `budgetWindowUsd × (1 - pct)`). It is never a ceiling on an interactive turn, nor on a dispatch the operator asked for conversationally; those are what it reserves room for (ADR 0001). |
| `budgetWindowUsd` | `20` | Total USD budget per rolling window. **Governs background work only:** work class follows the originating trigger, so anything one hop from an operator message runs regardless of this number, and only scheduler-fired work is measured against `× (1 - subscriptionInteractiveReservePct)` of it. Size it to what you want Neo to spend *while you are away* per window (for reference, a real dispatch on this box costs $10–35). |
| `budgetWindowMs` | `18000000` (5h) | Rolling budget window, matching the subscription usage window. |
| `idleCloseMs` | `86400000` (24h) | Idle-close threshold for normal projects (the company is exempt). |
| `webBindRetryMs` | `15000` (15s) | If the web console cannot bind (its `WEB_HOST` bridge IP is not up yet, e.g. Docker still starting after a reboot), the daemon keeps running and retries this often. |
| `dispatchStallMs` | `0` (off) | Opt-in silence abort: abort a dispatched sub-run that produces no activity (no streamed SDK event) for this many ms. `0` = never abort for silence (operator order 2026-11-06), with one narrow exception: `queueHungHolderMs` can stop a run that stays silent after Neo stopped its hung command, while a queued todo waits (ADR-0167). When set, it never aborts a run whose shell command still has a live process, or that has a backgrounded task running; waiting on the operator and API backoff do not count as silence either. A dispatch has **no wall-clock limit** (ADR-0007). A consult run uses the same key; `0` = no stall bound. |
| `queueHungHolderMs` | `3600000` (60 min) | A command that gives no output and uses no CPU for this long, while a queued todo waits behind it, is stopped; if the run then stays silent, the run is stopped and its todo is retried. A command that uses CPU is never stopped. A command with an open TCP connection (loopback too) or a remote or database client such as `ssh` or `psql`, or a migration (an argument with `migrat`, or `goose`, `flyway`, `liquibase`, `alembic`, `atlas`), is never auto-stopped by Neo; its CPU is still read for the alert. `0` = never stop, alert only: the queue's `todo_wait` alert still offers Stop. A negative or non-numeric value keeps the default (ADR-0167). |
| `workerShell` | `{ "defaultTimeoutMs": 0, "maxTimeoutMs": 0, "bgWaitCeilingMs": 0 }` | Claude Code's shell timeouts for every operator worker, set as `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` in the worker env. `0` = no limit = `2147483647` ms (the largest timer delay); larger values are clamped to it. `bgWaitCeilingMs` sets `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (how long a run waits for background tasks); `0` = wait indefinitely (env `0`). `turnIdleGraceMs` (default `180000`, ADR-0129): after a turn's result with no tool call, no live task and no queued input, the engine ends the turn itself when the CLI's `idle` has not come within this time; `0` = off. Codex does not read these variables. |
| `ingress` | `{ "workerShell": { "defaultTimeoutMs": 120000, "maxTimeoutMs": 600000, "bgWaitCeilingMs": 600000 }, "stallMs": 300000 }` | The customer/ingress path keeps bounds (customer-driven work must not run unbounded; the operator has not decided its limits): its own worker shell timeouts (the Claude CLI's stock values) and the stall bound of the dispatches it starts. Same units as `workerShell` and `dispatchStallMs`. |
| `dispatchGraceMs` | `75000` (75s) | Grace window to commit green work + write a WIP note before a stall abort. |
| `dispatchProgressMs` | `600000` (10m) | Progress-digest interval for a running dispatch. One engine-built line (elapsed, current activity, latest note, last commit) goes to the operator's project chat (default priority, not the Decisions group) and into the live company session. It is sent only when there was activity since the last digest. It never wakes an idle company, but each digest into a live company is one low-effort company turn (and its short reply shows in your DM). `0` turns digests off. |
| `dispatchSpinDigests` | `3` | Spinning dispatch (spec §8.1). When this many progress digests in a row have the same fingerprint — the activity label (numbers, hex ids and paths ignored), the latest note, the last commit and the output fingerprint of a bounded Bash wait — the worker did real work (a tool call or a message) but nothing changes. A digest while the worker waits on the operator or an API retry, or sits in one long tool call, does not count. The engine records a `dispatch_spinning` event, marks the session (a high attention item), and sends one alert to the operator (Decisions group) and one line to the dispatcher. A new commit, note, step or changed bounded-wait output resets the count. Needs digests on (`dispatchProgressMs` > 0). A whole number ≥ 2, else the default. |
| `dispatchSpinPolicy` | `"alert"` | What a spin does: `"alert"` only alerts; `"wrapup"` also sends the stall limit's wrap-up follow-up (commit green work, write a WIP note). It never aborts the run. |
| `toolLoopLimit` | `8` | Identical tool, input and output within a turn trigger one spin alert at this count. Bounded Bash waits and configured polling tools are exempt. For queued `Agent` and `Task` helpers, the same threshold also stops the helper tree and holds the todo for review. A digest and count survive automatic retries. A different result, intervening main-thread work or an explicit retry resets the streak. Use a whole number ≥ 2. |
| `toolLoopExempt` | `["BashOutput", "TaskOutput"]` | Tools the tool-loop guard never counts: polling a background job with the same input is waiting, not looping. |
| `handoffNotesDir` | `"data/handoffs"` | Where Neo keeps its handoff notes, one file per project folder (the path with `/` and `.` as `-`). It is outside every project repo, so Neo never writes a project's own `HANDOFF.md`. A relative path resolves against Neo's folder. See ADR-0029. |
| `todoWaitAlertMs` | `600000` (10 min) | A queued todo that has waited this long without starting raises ONE attention item (kind `todo_wait`) that says why in plain words, for example the uncommitted files that block a worker handoff. The item closes when the todo starts or is cancelled. A queue paused by the operator never raises it. When the wait names its holder (ADR-0167), the holder's state decides: an approval, a plan, an API-limit wait, a run that really works and a session the queue is about to retire stay quiet; a silent, hung or leftover holder raises it, and so does a background task, a stopping run or a CPU-busy silent command with no activity for `longTurnAlertMs`. On a full host or project (a capacity wait), while one holder works normally or waits for an approval or a plan answer, only a hung holder raises it. The card has a **Stop what holds it** button when it names one holder; it refuses a holder that works again, waits for the operator or waits for an API limit. A wait with no named holder stays quiet while a live run holds the folder. `0` turns the alert off; a value that is not a number ≥ 0 → the default. The wait reason itself always shows in the dispatch reply, `/todo list` and `sessions`; `/todo retry <id>` on a queued todo checks it again now, and allows one more worker-transition handoff after `contextPolicy.handoffFailureLimit` failures. |
| `todoTiming` | `true` | Record redacted `queue_timing` events and a per-todo checkpoint. Set to `false` at startup to stop instrumentation. Existing checkpoints stay readable. Only an independent passing verdict counts toward verified latency. |
| `todoAutoReclaim` | `true` | At startup, retry interrupted work within its remaining retry budget after checking ownership and provider backoff. Set to `false` to hold orphaned jobs for review. A completed worker or interrupted check needs verification. Migrations, browser work, PRs, ops and attempts with approved actions require inspection before replay. The inbox links to the original todo. |
| `todoRetryBackoffMs` | `[900000, 3600000, 14400000, 43200000]` (15m→1h→4h→12h) | How long a todo that ended for a passing reason (stall, reload, restart, launch failure, API or account error) waits as `retry` before it re-runs at the head of its queue. The number of automatic retries is **derived from the array's length**; `[]` turns them off. After the last one the todo is parked as `failed`, still visible and re-runnable with `/todo retry <id>`. Not an array of positive numbers → the default. See ADR-0027. |
| `commitFinish` | `{ enabled: true, ignore: ["HANDOFF.md", "**/HANDOFF.md", "data/handoffs/**", ".neo/evidence/**", ".neo/scratch/**"], holdMaxMs: 1800000 }` | The commit finish (ADR-0037). When a dispatch run settles with its **own** changes uncommitted (paths new or changed since the run started, minus `ignore`), the engine keeps the run open and sends one fixed follow-up into the same session: commit (never `--no-verify`) or say why not, then end. One follow-up per run. While it runs, queued todos for every worktree of the repository (same git common dir) wait, for at most `holdMaxMs`. The result keeps the first end and adds `committed by resume: <sha> <subject>`, `cleaned by resume (nothing committed)` or `still uncommitted after one resume: <files>` (that one also alerts the operator). Skipped after an API error, while draining, after a stall or spin wrap-up, with a context checkpoint armed, or while the session waits on the operator. `ignore` are Bun globs on repo-relative paths. `enabled: false` turns it off; a field with the wrong type keeps its default. |
| `decisionSettle` | `{ enabled: true, expireAfterDays: 7, keepPatterns: [...] }` | Stale decisions are closed with the reason kept in their answer, so a thread waits only on a live question (ADR-0038, ADR-0053, ADR-0054). Before a thread's state is derived, an open decision becomes `superseded` when (1) a later decision in the thread asks the same question, (2) it is a plan card and its plan is done, dropped or executing — even with a todo parked on it when the plan is done, dropped or building as another todo (that todo is cancelled with the reason; Approve & build on a held plan is left to the frontend's answer), or (3) it is an older card of a plan (`replaced by plan card v<N>`; a todo parked on it moves to the current card). It becomes `expired` when it is no plan card, no todo is parked on it, it is older than `expireAfterDays` days (0 = never), its order ended and a later order in the same folder ended `done`, and what the operator decides on its card (the question, the structured questions and the button labels; never the explanations) matches none of `keepPatterns` (regexes, case-insensitive; the default covers prod/release/deploy, restart/merge/push, migrations, deletes, secrets and tokens, money, DNS/SQL/PII). An expired decision still takes the operator's late answer. There is no "answered in chat" rule (removed by ADR-0054): the dispatcher records an answer given in chat with its `decision` tool. A governor escalation (no order) never expires. Every close re-derives the decision's thread. `enabled: false` turns the rules off; the operator can still close a thread (console **Close thread**, Telegram `/close <ref>`). A bad value keeps the default. |
| `waitingSweep` | `{ rejudgeAfterMs: 21600000, reminderMaxLines: 15, escalateAfterDays: 3, staleOpenAfterMs: 21600000 }` | The hourly waiting sweep (ADR-0045, ADR-0054, `tools/threads/sweep.ts`, loop `waiting-sweep`). It judges every open decision with a repository, including decisions with no thread and plan cards. A question older than `escalateAfterDays` days is overdue: the reminder lists it first, oldest first, with its age (`⚠ 9d`), and it is sent once more when a question crosses that line. A decision that a worker judged still open is judged again only when its repository has a newer commit **and** `rejudgeAfterMs` has passed. The reminder lists at most `reminderMaxLines` threads, then "…and N more". An OPEN thread idle for `staleOpenAfterMs` is re-derived each pass, so a thread with no queued or running work becomes done. A bad value keeps the default. |
| `brief` | `{ enabled: false, decisionAgeHours: 48, fyiCloseDays: 7, requestAgeDays: 7, weeklyDay: 1, maxItems: 5 }` | Plan v2 T.3 (`readBriefCfg`, `src/engine/daily-brief.ts`): the one daily brief. Off = today's digest, unchanged. On: the daily attention digest (`attention.digestAt`) carries more sections in the same one message, built by a script (no model call): open decisions older than `decisionAgeHours` (the secretary then leaves them out of its list and its reminders, and its `open-decisions` gate does not fire for them); FYI notes open longer than `fyiCloseDays` days are closed `not_needed` through the notes path (`0` = never close); requests open longer than `requestAgeDays` days, listed only on `weeklyDay` (server time, `0` = Sunday … `6` = Saturday); what ended since the last digest (todos done/failed, loop runs by outcome); the pace line when P0 wires it; and one race line from the golden report of `replay.golden.cohort` when it has graded runs. Each list shows at most `maxItems` lines, then a count. A bad value keeps the default. Restart-gated. |
| `goalMode` | `{ maxRounds: 5, maxTokens: 3000000 }` | Plan v2 T.4 (`readGoalModeCfg`, `src/engine/goal-mode.ts`): the budget of a todo in goal mode (`execution: "goal"`, or `goal: true` on the `dispatch` / `todo add` tool; never customer work). Only such a todo uses it. When Neo's check (enforce mode) says `failed` or `stale`, the todo ends `done` and a fresh continuation goes to the head of the queue with the check's reason; it stops when the check passes, when the run needs the operator (blocked, handback, an open decision, operator acceptance, verification unavailable), when there is no verdict, or when the chain reaches `maxRounds` runs or `maxTokens` tokens (summed over the chain's orders from the spend journal). A budget stop ends the todo `failed` and sends one alert that names the cause and the action. Whole numbers above 0; a bad value keeps the default. |
| `triggers` | `{ enabled: false, ratePerMinute: 10, maxBodyBytes: 1000000, list: [] }` | Outside events can submit a background todo or start a named loop via `POST /hooks/<name>`. Off returns `404`. Each entry has a unique lowercase `name` of up to 40 letters, digits or hyphens, a `kind` and an `action` of `{ "todo": { "project": "<folder name>" } }` or `{ "loop": "<loop name>" }`. GitHub uses `kind: "github"`, `secretEnv` and a `repos` allowlist. Optional `events` include `ci_failed`, `pr_comment` and `issue_label`. Fork failures never start work. Comments and labels require allowlisted `people`, and labels also require `labels`. Optional positive integer `maxAgeMs` rejects undated, future and expired GitHub events. Email uses `kind: "email"`, a bearer-token `tokenSha256` and allowlisted `senders`. Invalid or duplicate definitions are dropped. `ratePerMinute` caps authenticated deliveries per trigger (`429`). `maxBodyBytes` caps the body (`413`). A refused submission or loop admission returns retryable `503`. See ADR-0118 and ADR-0132 for setup, background limits and replay protection. Restart-gated. |
| `quietHours` | `{ enabled: false, timeZone: "UTC", start: "22:00", end: "07:00", hold: ["decision", "result"], maxHeld: 200, onChangeOnly: false, digestLines: 20 }` | Plan v2 T.2 (`readQuietHoursCfg`, `src/engine/quiet-hours.ts`). Off = today's behaviour. On: inside the local window `start`–`end` (`HH:MM` in the IANA zone `timeZone`; `start` > `end` wraps midnight; `start` = `end` = no window) only `alert` lines go out at once. A Telegram line whose priority is in `hold` (`decision`, `result`, `progress`, `done`; `alert` is never held), a scheduled loop's line and a note told "now" are kept in the ledger and sent in the next daily digest; they are cleared only after that send worked. The web console still shows every line. At most `maxHeld` lines are kept (the oldest go, and the digest counts them); the digest shows the newest `digestLines` and counts the rest, and the whole digest is cut to one Telegram message. Decision cards and approval prompts are not held. An unknown zone means never quiet. `onChangeOnly` (independent of `enabled`): the secretary's `open-decisions` gate fires only when the set of open decisions changed since its last fire. A bad value keeps the default. Restart-gated. |
| `answers` | `{ pin: true, pinMax: 1 }` | ADR-0127 (`readAnswersCfg`, `src/engine/answer-pins.ts`). The answer to an operator question is pinned in Telegram. `pin: false` is today's behaviour (no pin). `pinMax` is 1-10 Neo-pinned answers per Telegram chat; the oldest is unpinned. A bad value keeps the default. Restart-gated. |
| `mdFiles` | `{ roots: [workRoot], maxBytes: 2097152, viewMaxBytes: 262144 }` | Markdown file links in the console (ADR-0046, `GET /md-file`). Only a regular `.md` file whose real path is inside one of `roots` (absolute folders) and at most `maxBytes` is served, to the admin session only. Hidden, `..` and secret-named segments are always refused. `viewMaxBytes` caps the rendered view (`view=html`, ADR-0071: a plan read before approval), which runs on the engine thread; a larger file is refused (413) and is still downloadable. A bad value keeps the default. |
| `todoOnFailure` | `"continue"` | What a project's todo queue does when a todo ends `failed` (a task failure, or a passing failure whose retries are used up). A todo waiting as `retry` has not ended, so this does not apply to it. `"continue"`: report the failure and start the next todo. `"pause"`: pause that project's queue; its todos wait until `/todo resume <project>`. Any other value falls back to `"continue"`. See ADR-0008. |
| `dispatchRecoverWindowMs` | `86400000` (24h) | At boot, a dispatch started within this window with no recorded end was cut short by a reload or crash. Its end is recorded, and a report with where it stopped goes to the dispatcher inbox. The operator's next message to the company carries that report. |
| `trustNewProjects` | `true` | **Operator choice (2026-10-02).** A project Neo sees for the first time starts trusted (full auto-approve), as if you had sent `/trust on` for it; an audit event `trust_default_on` is recorded. Projects that existed before (any folder in the ledger's order history when the trust store first migrated) keep their state, and `/trust off` is remembered, so a project you turned off is never re-trusted. Customer work never carries trust, and trust never approves a write outside the project folder (a fence escalation always asks — ADR-0011). Set `false` to go back to off-by-default. |
| `apiRetryLadderMs` | `[30000, 120000, 480000]` (30s→2m→8m) | Second-tier backoff waits (ms/attempt) when a rate-limited turn gives no real reset time. The number of automatic retries is **derived from this array's length** — a longer ladder means more retries, no separate knob. |
| `apiRetryJitterFrac` | `0.2` (±20%) | Jitter magnitude (0–1) on every retry wait so co-throttled workers don't sync up: ladder waits get ±frac, reset-based waits get +frac (upward only). |
| `apiLimitWakeEarly` | `true` | ADR-0060: when a worker's turn goes through, the same provider's other runs held in a usage-limit wait wake early instead of waiting for their reset. A wrong type keeps the default. |
| `todoSummary` | `{ ai: true, model: "haiku", effort: "low", timeoutMs: 30000, maxTurns: 1 }` | ADR-0059 (`maxTurns`, default 1, is the turn cap of the summary run; a whole number above 0, else the default): a model proposes a one-line summary for each new todo; the engine keeps it only if it is one plain line of 8–90 characters with no secret shape, else the deterministic summary stays. The run has no tools, no settings and no MCP servers. `ai: false` turns it off. |
| `spend` | `{ keepDays: 0, rateLimitSampleEveryMs: 900000, windowGuard: "off", viewDays: 7, sinkFailureHold: 5, paceGuard: "off", paceSlack: 0.05 }` | ADR-0090 (W4 spec §14; `readSpendCfg`): `keepDays` is the retention of spend-journal rows, `0` = keep for ever (data, not work; a whole number of 0 or more). `rateLimitSampleEveryMs` is how often the window share Anthropic reports is sampled (a whole number of 1 or more). `windowGuard` is `"off"`, `"observe"` (records would-be holds) or `"enforce"` (holds background work near the window limit; the line is `1 - subscriptionInteractiveReservePct`, a kept subscription guard). `viewDays` is the span in days of the cache figures and the guard count in `/usage` and the console (a whole number of 1 or more). `sinkFailureHold` is how many booking failures in a row make the meter hold background work (fail closed) and report; a booking that works resets the count (a whole number of 1 or more). A bad value keeps the default. `paceGuard` (ADR-0113 §7) is `"off"`, `"observe"` (records one `window_guard_would_hold` event with `rule: "pace"` per window, reset and local day) or `"enforce"` (holds background work while a window in `usage.pace.windows` is over pace: its share is above the elapsed part plus `paceSlack`; interactive work is never held; a missing or stale share holds nothing). `paceSlack` is a share from 0 to 1. Restart-gated. |
| `usage` | see below | ADR-0113 (P0 meter and pace; `readUsageCfg` in `src/engine/usage-cfg.ts`). A bad value keeps its default, key by key; a list with one bad item keeps the default list; a share must be 0 to 1. `meter.*` (read on each meter pass): `entrypoints` `["cli"]` (entry points the meter books), `backfillDays` `7` (first pass: how far back it starts), `rescanSlackMs` `7200000` (files changed this long before the last pass are read again), `projectsDir` `""` (= `~/.claude/projects`). `plan.*` (restart-gated): `read` `false` (read the plan windows through the SDK usage call after a Claude subscription result), `everyMs` `3600000` (at most one reading per span, engine-wide), `timeoutMs` `5000`. `pace.*` (restart-gated): `windows` `["seven_day"]` (windows of the pace line and the pace rule; `model:<name>` is allowed), `maxSampleAgeMs` `10800000` (an older share counts as unknown). `alerts.*` (restart-gated): `enabled` `false`, `projectedShare` `1.0`, `modelWeekShare` `0.7`, `helperStartTokens` `200000`, `sessionTokensPerHour` `200000000`, `findingHours` `24`, `usage.alerts.cacheWriteShare` `0` (plan P2 2.12: with `enabled`, one `usage_cache_write` item per run whose cache writes in the last `findingHours` pass this share of its input-side tokens; `0` = off), `cacheWriteMinTokens` `2000000` (a run with fewer input-side tokens never counts: its first call is nearly all writes). `directGuard.*` (read by the hook on each call; the operator installs the hook): `enabled` `false`, `forkContextTokens` `200000`. `statusLine.path` `""` (plan T13, read on each meter pass; `""` = off): the JSON file an operator-installed status line writer drops (example `tools/usage/statusline-writer.ts`, never installed by Neo). Each `book` pass records its `five_hour` and `seven_day` windows as `rate_limit_sample` events (`via: "statusline"`, share = percent / 100, event time = the file's write time) once per newer file; a missing or bad file records nothing and never fails the pass. |
| `briefs` | `{ carrier: "brief", excludeDynamicSections: true, waitRule: "poll", sleepPollHintAfter: 3, rules: "full", finalReview: true }` | ADR-0090 (`readBriefsCfg`): `carrier` `"brief"` (today) or `"system"` (the standing rules ride in the cached system prompt, not in each brief). `excludeDynamicSections` (boolean) takes the working folder, memory path and git status out of the system prompt; it is used with `carrier: "system"` only. A bad value keeps the default. Restart-gated. |
| `briefs.rules` | `"full"` | ADR-0126 (`readBriefsCfg`): `"full"` is today's rules text; `"lean"` is the goal-first text. Applies to Claude own-work dispatch briefs and Claude `preamble` loop briefs only; Codex, customer briefs and the planner, implementer and searcher prompts stay byte for byte the same. Changes `rulesHash`, so each run records it. Split-test it with a `replay.candidates` patch, e.g. `"lean-text": {"briefs": {"rules": "lean"}}`. A bad value keeps `"full"`. Restart-gated. |
| `briefs.finalReview` | `true` | ADR-0126 (`readBriefsCfg`): `false` removes only the "one final `planner` review" clause from the big head; `true` is today's text. Same scope as `briefs.rules` (Claude own-work dispatch and loop briefs). Changes `rulesHash`. Example candidate: `"no-review": {"briefs": {"finalReview": false}}`. A bad value keeps `true`. Restart-gated. |
| `briefs.waitRule` | `"poll"` | Plan P2 2.1 (wait without polling; ADR-0055 and ADR-0091 amended). `"poll"` = today: one waiting sentence for both SDKs ("POLL in FOREGROUND steps under 90 s"). `"per-provider"`: the shared stay-alive paragraph holds no waiting sentence, and the order body carries one line for the run's SDK. Claude: when only a background task is left, end the turn; the engine keeps the run open (bounded by `workerShell.bgWaitCeilingMs`) and the session wakes when the task ends. Codex keeps the bounded poll. The block stays one text for both SDKs, and `rulesHash` hashes the block that is sent. A customer brief keeps today's text. Off until a live wake probe (dispatch, loop, helper) and the golden-set comparison. A bad value is `"poll"`. Restart-gated. |
| `briefs.sleepPollHintAfter` | `3` | Plan P2 2.1: with `briefs.waitRule: "per-provider"`, a Claude worker's governor hook adds a hint as context on every Nth `sleep` poll in a row on the main thread (any other main-thread call resets the count; a helper's polls are not counted). Only on dispatch runs (never a customer dispatch) and `preamble` loops, whose briefs carry the Claude waiting line. `briefs.sleepPollHintAfter` applies only with the per-provider rule. It never changes a verdict. `0` = never. A bad value keeps the default. Restart-gated. |
| `context` | `{ live: false, compactFacts: false }` | ADR-0090 (`readContextCfg`), both switches off: `live` reads the context size from the SDK (`getContextUsage`) at a settle; `compactFacts` sends the engine's task facts back to the model after a compaction. Booleans only. Restart-gated. |
| `transcripts` | `{ archive: { enabled: false, dir: "data/transcripts", keepDays: 30 }, localGc: false, factsDirtySample: 10, factsMaxChars: 1500 }` | ADR-0090 (`readTranscriptsCfg`): `archive.enabled` copies a transcript before each compaction; a relative `archive.dir` is resolved against Neo's folder, an absolute one is kept. `archive.keepDays` is a **kept limit** (it protects the disk, as Claude Code's `cleanupPeriodDays` does; `0` = keep for ever). `localGc` lets the CLI trim archived transcripts; it reads as `true` only together with `archive.enabled`, else it reads `false` and one warning is logged at load. `factsDirtySample` (a whole number of 1 or more) and `factsMaxChars` (`0` = no cap) shape the compaction facts. A bad value keeps the default. Restart-gated. |
| `subagents` | `{ planner, implementer, backend, frontend }`, each `{ maxTurns: 0, autoCompactWindow: 0 }` | ADR-0090 (`readSubagentsCfg`): caps for the helper agents. `0` = none (it would stop work), so nothing changes until you set a value. A bad value (not a whole number of 0 or more) is `0`. Restart-gated. |
| `leads` | all off | ADR-0122 (`readLeadsCfg` in `src/engine/leads-cfg.ts`), key by key; a bad value keeps its default. Restart-gated. `leads.longContext.enabled` `false` (plan P2 2.2): the `dispatch` and `todo add` tools get `long_context`, and an operator message with one of `leads.longContext.phrases` `["/1m"]` (a whole word) asks for it; a trusted big order so flagged runs at 1M even with `workerContext.bigTokens: 200000`, and the absolute `contextPolicy.checkpointTokens` trigger does not hand it off (the ratio rules still do). Never on a customer chat. To keep leads under 200k, set `workerContext.bigTokens: 200000` and try `contextPolicy.checkpointTokens: 150000` on the golden set. `leads.contextPack.enabled` `false` (plan P2 2.9): before a fresh own-work dispatch (not a replay, not a customer brief) the engine writes `.neo/scratch/context-pack.md` (kept out of git by the local exclude file) from facts: files past orders on the topic touched (history keyword search, no embedding), the last commits there, the open notes and the `.neo/checks.json` checks; `maxPaths` `15`, `maxCommits` `8`, `maxChars` `6000`. The brief and the planner name it. `leads.planner.effortUnlessRisk` unset (plan P2 2.5; recommended `"high"`): the dispatch planner runs at this effort unless a rule in `leads.planner.riskRules` `["auth", "money", "migration"]` fired before launch (the todo's size-up rule, or a `migration` work kind); unknown = `planner.effort`. The planner's turn limit is `subagents.planner.maxTurns`. `leads.advisor.enabled` `false` (plan v2 M.1): a Sonnet dispatch lead gets `leads.advisor.model` `"opus"` as its advisor (flag settings, over the user setting) and a brief line allowing at most `leads.advisor.maxCalls` `3` calls (after the plan, before the final commit, after a failed check); each call is an `advisor_call` event, the ones over the count are marked `overCap` (the SDK has no cap, so this is a count, not a block). Off = nothing is passed and `~/.claude/settings.json` `advisorModel` applies as today. `leads.ladder.bigLead` `"opus"` (plan P2 2.13): `"sonnet"` makes the shipped big dispatch lead Sonnet (it coordinates; the planner and the reviewer stay on their own models); a `workers.dispatch` model or `bySize.big.model` still wins. |
| `subagents.<name>.denyAgent` | unset (false) | Plan P2 2.6 (implementer limits): `true` gives that helper `disallowedTools: ["Agent", "Task"]`, so it cannot start helpers of its own. Meant for `subagents.implementer.denyAgent`. Only `true` counts. Also new: when `subagents.implementer.maxTurns` > 0, the implementer prompt names the cap and asks it to return what is still open before it runs out (with `0`, the prompt is unchanged). What the lead receives when a helper reaches `maxTurns` is not verified live. Restart-gated. |
| `subagents.searcher` | `{ enabled: false, model: "haiku", effort: "low", autoCompactWindow: 100000, tools: [Read, Grep, Glob, the read-only codebase-memory tools] }` | Plan P2 2.3 / v2 M.2 (cheap search helpers). With `subagents.searcher.enabled: true`, Claude runs on the dispatch, project and loop paths get a `searcher` helper (no CLAUDE.md, `omitClaudeMd`), and the standard and big lead rule names it in place of `Explore` (the brief names it only when the run has it; Codex and the secretary keep `Explore`). `model` is an id or a tier word resolved through `models.aliases`; the default `haiku` follows that tier. A write, shell, helper or index-changing tool in `tools` is always dropped. A bad value keeps its default. Off until the golden-set comparison. Restart-gated. |
| `subagents.implementer.noSkills`, `subagents.searcher.noSkills` | unset (false) | Plan P2 2.4 (helpers without the long skill list): `true` gives that helper `disallowedTools: ["Skill"]` (joined with the `denyAgent` denies) and puts its few rules in its own prompt: for the implementer TDD, verify before you claim, and a surgical change; for the searcher one line that it has no Skill tool (its `tools` allowlist already has no `Skill`; one listed there is dropped). Read for these two helpers only: the planner keeps its skills. Whether a helper without the `Skill` tool still receives the skill list is **not verified** (no live probe; `docs/sdk-notes.md`). Only `true` counts. Restart-gated. |
| `subagents.denyForks` | `false` | Plan P2 2.3: `true` makes the governor refuse an `Agent` (or `Task`) call with `subagent_type: "fork"` on every Claude worker path (also a helper type that is not a string: it fails closed). The refusal tells the worker to start a fresh helper with a brief. Deterministic; both governor call sites (the PreToolUse hook and `canUseTool`) apply it. Only `true` counts. Restart-gated. |
| `kinds.enabled` | `false` | Plan P5 / v2 K (ADR-0121): kinds of work beyond code. With `true` the chief of staff may set `workKind` to `research`, `document`, `slides`, `sheet`, `data` or `browser` on `dispatch` and `todo add` (off: the offered kinds and their text are today's, and such a kind is refused, never run as code work). A beyond-code order is always verified in `enforce`, even on a project whose verification is off, by its own engine check (`research`, `render`, `rerun`, `browse`). Customer work never gets a kind beyond code. Restart-gated. |
| `kinds.skills.<kind>` | research `["anthropic-skills:deep-research"]`, document `["anthropic-skills:docx","anthropic-skills:pdf"]`, slides `["anthropic-skills:pptx","anthropic-skills:pdf"]`, sheet `["anthropic-skills:xlsx"]`, data `["dataviz"]`, browser `[]` | ADR-0121: skills added to the path's configured `workers.<path>.skills` list for that kind only (ADR-0112). A path with `"all"` or no list already shows them, so nothing is added. |
| `kinds.research` | `{ model: "opus", effort: "high", taskBudgetTokens: 500000, searcherModel: "haiku", searcherEffort: "low", maxLinks: 40, fetchTimeoutMs: 15000, fetchMaxBytes: 2000000, sampleClaims: 5, sourceChars: 6000, judgeTimeoutMs: 300000 }` | ADR-0121 (5.2): the research lead's model, effort and token budget; its web `searcher` helpers (WebSearch, WebFetch, Read, Grep, Glob; never a write or a shell). WebFetch is allowed without a card on a research order only. The check: at most `maxLinks` links, each fetched once with the timeout and byte cap (http/https on default ports, public addresses only, checked on every redirect), and a judge with no tools reads `sampleClaims` claims (picked from the head sha) with `sourceChars` of each source. A bad value keeps its default. |
| `kinds.render` | `{ soffice: "soffice", image: "gotenberg/gotenberg:8", timeoutMs: 120000, maxPages: 3, lookTimeoutMs: 300000 }` | ADR-0121 (5.3): the headless renderer of the document, slides and sheet check: a host `soffice` on PATH first, else the local Docker `image` (inspected, never pulled; run with no network, 1 GB memory, 256 processes, read-only input, a named container removed after each run). Neither present: the check is `unavailable`, never a pass. `pdftoppm` renders `maxPages` pages to PNG and `pdftotext` reads the text (both from the host). `lookTimeoutMs` bounds the fresh look at the pages for `required-tester` items. |
| `kinds.data.runTimeoutMs` | `300000` | ADR-0121 (data kind): the time limit of each of the two runs of the data script in the verification checkout. |
| `workers.<path>.subagentCacheTtl` | unset | ADR-0090: the cache lifetime of helper-agent prompts, `"5m"` or `"1h"`. Unset or a bad value = the CLI's own. Restart-gated. |
| `workers.<path>.maxConcurrentSubagents` | unset | ADR-0090: how many helper agents may run at once. **Kept limit** (it guards the 5-hour window against a runaway fan-out; without it the CLI's own cap of 20 applies). A whole number of 0 or more; `0` = no limit. A bad value = unset. Restart-gated. |
| `workers.<path>.taskBudgetTokens` | unset | ADR-0090: a token budget for one task, a whole number of 1 or more. Unset or a bad value = none. Restart-gated. |
| `workers.company.alwaysLoadNeoTools` | unset (false) | Plan P2 2.11 (a lighter company session): `true` marks every tool of Neo's own `neo` MCP server in the company session as always loaded (SDK `createSdkMcpServer({ alwaysLoad: true })`, `defer_loading: false`), so the company never spends a ToolSearch call to load its own tools (16 such calls measured). The schemas then ride in every call's prompt. Company session only; project sessions and dispatched workers keep today's deferral. Only `true` counts. The model half of 2.11 needs no new key: `workers.company.model: "sonnet"` (expanded through `models.aliases`; effort stays `low`). The plan's proof (50 past messages get the same routes) needs live runs and is still open. Restart-gated. |
| `workers.<path>.denyTools` | unset | Plan P2 2.7 (fewer tool schemas): tool names joined into that path's `disallowedTools` on Claude runs (never replacing a call site's own list; Codex ignores it). Measured: no call of `Workflow` (22k characters of schema) or `ReportFindings` in 14 days, so the candidate value is `["Workflow", "ReportFindings"]`. Off by default because adding a deny list is not a pure removal under the change gate: turn it on per path after the golden-set comparison. A non-list or a non-string entry is dropped. Restart-gated. |
| `docsAudit` | `{ claudeMdMaxLines: 200, adrDir: "docs/adr", rulesDir: ".claude/rules", checkLinks: true, lookbackHours: 24, maxFiles: 0, maxFileBytes: 1048576 }` | ADR-0090 (`readDocsAuditCfg`): the zero-token docs audit. `claudeMdMaxLines` is the line limit the audit checks (a whole number of 1 or more). The memory index limit is not here: W7's memory health owns it (`autoMemory.indexMaxLines` / `indexMaxBytes`). `maxFiles` `0` = no cap. `maxFileBytes` is a **kept engine guard** (one huge file never fills the daemon's memory); `0` = none. A bad value keeps the default. Restart-gated. |
| `replay` | `{ enabled: false, worktreeRoot: "$TMPDIR/neo-replay" }` | ADR-0090 (`readReplayCfg`): `enabled` lets `/replay run` start a batch (off by default). `worktreeRoot` must be absolute (read at load, so it follows the process `TMPDIR`); a relative or bad value is the default. Restart-gated. |
| `replay.golden.*` | see below | ADR-0114 (`readGoldenCfg`), all restart-gated, a bad value keeps its default. `enabled` `false` (golden runs may start, with `replay.enabled`); `cohort` `"golden-v1"`; `cron` `"15 2 * * *"` (loop trigger); `runsPerEntry` `3`; `entriesPerNight` `4`; `nightTokens` `0` and `weekTokens` `0` (spend-journal caps, 0 = no golden run); `paceSource` `"pace"` or `"guard"`; `proofRuns` `2`; `maxOverlayFiles` `10`; `maxDiffLines` `2000`; `projectChecks` `true`; `allowUnnamedSymbols` `false`; `symbolPatterns` (regex strings, group 1 = the name; default: Bun, TS and ESM missing-export and missing-module texts; an invalid regex is dropped); `candidate` (unset: name of a `replay.candidates` patch the loop applies). |
| `replay.candidates.<name>` | `{}` | ADR-0114 §10: a patch over the `harnessCfgHash` sections (`models`, `workers`, `planner`, `implementer`, `subagents`, `briefs`, `verify`, `contextPolicy`, `workerContext`, `sizes`, `workerToolOutput`). Plain objects deep-merge, arrays and scalars replace; a key outside those sections makes the candidate an error. Applies to replay runs only. Restart-gated. |
| `replay.claudeCode.*` | see ADR-0116 | The plain Claude Code baseline harness (`readClaudeCodeCfg`), restart-gated, a bad value keeps its default. It runs only when a golden batch names the reserved candidate `claude-code` (and needs bubblewrap and socat). `cli` `"claude"` (name on PATH or absolute path); `timeoutMinutes` `60` (wall-clock bound, the process group is killed); `denyRead` (paths the sandboxed shell may not read besides the fence; `~/` = home; default `~/.ssh`, `~/.claude`, `~/.config`, `~/.aws`, `~/.docker`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`); `allowedDomains` `[]` (network hosts the shell may reach). `replay.candidates.claude-code` is refused (reserved name). |
| `replay.hermes.*` | see ADR-0123 | The Hermes Agent race harness (`readHermesCfg`), restart-gated, a bad value keeps its default. Off: `enabled` `false`. It runs only in the weekly `hermes-race` loop (off by default) or a golden batch that names the reserved candidate `hermes`, and only with the operator's API-credit key (`claudeAuth.apiKeyEnv`, default `NEO_CLAUDE_API_KEY`); no key = refused "unavailable", never the subscription. `docker` `"docker"`; `image` `"neo-hermes-race:v0.23.2"` (built from `tools/replay/hermes/Dockerfile`, base pinned by digest; never pulled); `cron` `"45 3 * * 0"` (the weekly race); `weekTokens` `0` (tokens Hermes runs of the cohort may spend in 7 days; 0 = every run refused; a timed-out run of unknown spend in the window also holds it); `timeoutMinutes` `60` (the containers are removed after it); `models` `{}` (Neo's model alias → full API model id, e.g. `{"sonnet": "claude-sonnet-…"}`; an alias with no id is refused); `toolsets` `["terminal","file","code_execution","todo","delegation"]`; `egressAllow` `["api.anthropic.com:443"]` (the only `host:port` the egress proxy tunnels to); `memoryMb` `4096`, `pids` `512`, `cpus` `2` (agent container caps); `maxTurns` `0` (Hermes default). `replay.candidates.hermes` is refused (reserved name). |
| `changeGate.mode` | `"auto"` | ADR-0114: `auto` (warn until a baseline exists, then block), `warn`, `off`. A bad value is `auto`. Restart-gated. |
| `history` | on, see "Task history" | ADR-0067: the task history — hybrid (meaning + words + exact) search over past work. Its keys are in the section "Task history (`history`)" below. |
| `planner` | `{ model: "opus", effort: "max" }` | ADR-0063: the `planner` subagent every dispatch, project and loop run gets for its DESIGN phase and final review. `model` is a tier alias (resolved through `models.aliases`) or an id; `effort` is one of `low`, `medium`, `high`, `xhigh`, `max`. A blank model or unknown effort keeps the default. |
| `implementer` | `{ model: "sonnet", effort: "medium" }` | ADR-0083: the `implementer` subagent the same runs get. The main worker (the lead, using its resolved role/size policy) plans, verifies and commits; it hands each build step to this subagent, so code-writing tokens run on the cheaper model. Same value rules as `planner`. Set `model: "opus"` to undo. |
| `projectMessage` | `{ maxChars: 500, perProjectPerHour: 6 }` | ADR-0061: the chief of staff's `project_message` — a message longer than `maxChars` is refused (new work goes through dispatch), and at most `perProjectPerHour` messages are delivered to one project in an hour. A value that is not a positive whole number keeps its default. |
| `apiLimitWakeJitterMs` | `30000` | ADR-0060: each early-woken run first waits a random 0..this ms, so they do not all re-send at once. A negative or non-number keeps the default. |
| `apiCooldownMs` | `60000` (60s) | Engine-wide hold on **new** background work after a throttle report, so retries + the scheduler can't amplify a rate-limit storm. |
| `routeKeep` | `20000` | Reply-route retention cap: max persisted message→project routes (oldest pruned; the ledger stays the source of truth). |
| `eventsKeep` | `50000` | Diagnostic event-log retention cap: max rows kept in the `events` table (pruned in amortised batches). |
| `decisionsChatId` | *(unset)* | The Decisions channel chat id (also `DECISIONS_CHAT_ID`). See the `.env` table above. |
| `decisionsKeep` | `5000` | Pending-decisions retention cap: max RESOLVED (answered/dismissed) decision rows kept. OPEN rows are never pruned. |
| `toolActionsKeep` | `100000` | Tool-action retention cap: max rows kept in the `tool_actions` table (one row per governed tool call; pruned in amortised batches, separate from `events`). See ADR-0015. |
| `secretaryCron` | `"0 8-22/2 * * *"` | Secretary digest cadence (also `SECRETARY_CRON`) — every 2h, 08:00–22:00, server-local. Opt-in (`/loop secretary on`). |
| `secretaryStaleHours` | `24` | A decision waiting longer than this many hours is flagged **STALE** (an escalation) in the digest. |
| `codebaseMemoryIndexTimeoutMs` | `300000` | Engine guard: wait for an engine-side codebase-memory `index_repository` before a dispatch proceeds (best-effort; indexing must never block a dispatch). The index stops after that many ms and the dispatch proceeds anyway. `0` = no timer. A bad value is `300000`. |
| `codebaseMemoryListTimeoutMs` | `15000` (15s) | Bounded wait for a codebase-memory `list_projects` op (the sibling of the index timeout above). |
| `inboxListDefault` | `100` | Default page size for the customer-inbox list in the web console when no explicit limit is given. |
| `consoleLang` | `"en"` | The web console's language until the operator picks one with its EN / ع switch (remembered in a `neo_lang` cookie): `"en"` or `"ar"`. Arabic renders right-to-left. Every console string lives in `src/frontends/web/locales/{en,ar}/console.json` (i18next). |
| `webFeedWindow` | `500` | Web console feed replay window (ADR-0014): the newest feed events kept for a console that opens or reconnects, and the rows the page keeps. Older lines drop out of the console only. |
| `messageRoutesCacheCap` | `2000` | In-memory reply-route cache bound (oldest evicted first); the ledger backs it, so this only sizes the fast front cache. |
| `telegramToolSteps` | `false` | Send each worker tool step (`🔧 Tool: …`, `↳ result`, `🔓 auto-approved: …`) to Telegram. Off by default: these lines were ~86% of outbound volume and caused a ~9h Telegram 429 ban. Applies on every Telegram path: project sessions, dispatches, scheduled loops, loops started from Telegram, and company briefs. The worker's own text, decisions, approval requests, stall/error alerts and the final result always go out. The web console always gets every line. |
| `telegramFloodMaxWaitMs` | `30000` (30s) | Telegram flood gate: a 429 with `retry_after` up to this is waited out and retried once; a longer one holds sends to that chat until it lifts, logs it once, then posts how many messages were not delivered. Every failed send is logged to `/var/log/neo.log`. |
| `telegramPlanEditRetryMs` | `250` | Backoff before one retry of an idempotent plan-card `editMessageCaption` after Telegram 502, 503 or 504. This never retries sends, so it cannot duplicate a card or message. If the first edit reached Telegram despite its gateway error, the second may report “message is not modified”, which Neo treats as success. A non-positive or non-integer value uses the default. |
| `trace` | `{ showRefs: "auto" }` | Message refs (spec §4.3). `"auto"`: an ack line, the first reply of a turn and every result/decision/alert line end with `` · `m4f2` `` (the message ref; `/trace m4f2` finds its thread). Streamed progress never carries one. `"off"`: no refs on any line (the ledger keeps the ids either way). See ADR-0016. |
| `plans` | `{ paths: ["docs/**/plans/**/*.md", "docs/**/specs/**/*.md", "specs/**/*.md", "plans/**/*.md"], send: true, maxBytes: 1000000, executeBrief: "Execute the plan at {path} task by task. …", maxPerRun: 3, gatedStepPatterns: ["\\bpush(es|ed|ing)?\\b", "\\bdeploy", "\\brestart", "\\breload", "\\bpublish", "\\bask (the )?operator\\b", "\\boperator('s)? (approval\|permission\|decision\|sign-off)\\b", "\\(operator\\)"], activeWindowMinutes: 30, reviseMinIntervalMinutes: 5, approval: { maxTasks: 4, maxSteps: 20, patterns: [migrations, auth, money, deploy/production, deletes] } }` | The plan registry (ADR-0019). At every run end the engine finds the files under `paths` (globs relative to the project folder) that the run changed, or that are uncommitted, registers them, and sends each new content version once as a card (the file + Approve / Changes / Execute / Drop, later Done). Ticking checkboxes is progress, not a new version. At most `maxPerRun` cards go out per run end (a merge or pull can bring many); the last card says how many more wait in `/plans`. `send: false` keeps registering (`/plans`) but sends nothing. A file over `maxBytes` is skipped and logged. `executeBrief` is the todo an Execute tap queues; `{path}` is the plan's path. Detection is per run: a plan written outside a Neo run is found only at that project's next run end, and only while it is uncommitted. A field with the wrong type keeps its default; `paths` globs are also git pathspecs, so no `{a,b}` braces (use one glob per path). Needs a Telegram bot token (the cards are posted there); without one nothing is detected.<br>A plan first seen finished (every box ticked, or only `gatedStepPatterns` boxes left; a spec when all its plans are) is recorded done and not sent; it is sent normally if its file later gets an open step (ADR-0035).<br>**Approval gate (ADR-0036).** `approval` decides when a plan is big: front matter `approval: required`, more `### Task` headings than `maxTasks`, more steps than `maxSteps`, or a line that matches `patterns` (case-insensitive regex sources; fenced code and operator-gated steps are skipped; one invalid entry keeps the default list). A big plan that a running worker writes holds that worker until Approve & build. A small plan's card is information only (Stop). At a run end, every unfinished plan waits for Approve & build. A card is edited in place on every state change.<br>An Execute is judged first (ADR-0034). It starts nothing, and says why, in three cases:<br>• **done**: the file's unticked steps all match `gatedStepPatterns` (case-insensitive regex sources; one invalid entry keeps the default list). Run anyway skips this check.<br>• **busy**: an active todo or a live session of the same repository already has the design. A session counts when its order or current turn names the plan, or when it wrote the ticked file within `activeWindowMinutes`.<br>• **choose**: a spec has several open plans. While a worker runs, a plan is sent once when first written; a revision of a plan that waits for approval goes out at most once per `reviseMinIntervalMinutes`, and other edits (progress lines, ticks) only redraw the card's caption; the run end sends the newest unsent version once. A quick or standard order sends no plan mid-run unless it is held for approval (ADR-0088). |
| `attention` | `{ queuePausedHours: 6, waitingHours: 12, decisionStaleHours: 24, failedLookbackHours: 72, keepResolvedDays: 30, snoozeHours: 24, listLines: 30, listButtons: 10, staleBranchDays: 21, worktreeIdleHours: 12, digestAt: "0 8 * * *" }` | Attention items (ADR-0018). Every heartbeat tick the engine producer raises what the engine itself sees: an approval pending longer than `governor.approvalRemindMs` (high), a todo queue paused longer than `queuePausedHours`, a thread `failed` in the last `failedLookbackHours`, a thread `waiting` with no new line for `waitingHours`, an open decision older than `decisionStaleHours`, and a ctx% over 100 (impossible: it names the model and the window used, and the console shows `ctx ?%`). An item resolves when its cause goes away (a `dirty` item raised when a todo leaves uncommitted files is resolved by the repo scan once the folder is clean); resolved items are deleted after `keepResolvedDays` (an item the operator dismissed is kept, so it stays closed). Items with no project are filed under the company. The repo scan uses `staleBranchDays` and `worktreeIdleHours` (see `github`). The daily digest goes out at `digestAt` (cron, server time): per project the count by severity and its top 3 high items with → todo — to the Decisions group when something is high, else your DM; one line when nothing is new and nothing is high; at most `listLines` lines, plus a `+N more` line and the console link. An invalid cron keeps the default. The digest is sent once per matching minute: if the daemon is down then, or the send fails, that day has none (`/attention` still shows everything). `/attention` shows at most `listLines` lines (plus a `+N more` line and the console link) with one-tap buttons (→ todo, snooze `snoozeHours`, dismiss) for the first `listButtons` items. A value that is not a positive number keeps its default. |
| `notes` | `{ maxTitleChars: 120, maxBodyChars: 4000, maxRefs: 10, maxRefChars: 200, maxReasonChars: 500, maxPerSenderPerDay: 30, maxOpenPerPair: 50, blockMax: 8, blockMaxChars: 1500, sentLookbackDays: 14, listMax: 30, keepResolvedDays: 180, gitTimeoutMs: 10000 }` | Project notes (ADR-0043). A worker tells another project something with the `project_notes` tool; the note is an attention item on the target (source `note`). `send` is refused, with nothing stored, when the title, body, a ref or the refs list is over its cap, when any text matches a secret pattern, when the sender already raised `maxPerSenderPerDay` notes in 24 hours, or has `maxOpenPerPair` open notes to that target (a refresh of the same `ref` is not a new note). A fresh session starts with the notes block: at most `blockMax` lines per part (notes for it; notes it sent, resolved ones from the last `sentLookbackDays`), at most `blockMaxChars` in all. `list` shows at most `listMax` lines. `resolve … fixed` checks the commit with git, each read bounded by `gitTimeoutMs`. Resolved notes are deleted after `keepResolvedDays` (a dismissed one is kept). A value that is not a positive number keeps its default. |
| `lanes` | `{ enabled: true, maxSidePerProject: 1, maxDispatchesHost: 3, worktreeRoot: "<os tmpdir>/neo-lanes", noLaneClassifier: "none" }` | Side lanes (ADR-0057): a small todo the chief of staff marks `lane: "side"` with a `kind` (`read-only`, `ops`, `test`, `code`) runs beside a busy project's main task instead of waiting in its queue. `enabled: false` sends every brief to the queue. `maxSidePerProject` side lanes may run per project (0 = none) and they start only while fewer than `maxDispatchesHost` todos are running on the host (the count is running todos only; an idle or waiting session is not counted, 22 Nov); otherwise the side todo waits for a free side slot. `code` lanes get a temporary git worktree under `worktreeRoot` (absolute; keep it outside the work root so no file watcher in the project sees it). Native Codex read-only side lanes with restricted/disabled networking have no Docker, MCP, plugins, hooks or subagents; Codex ops, test and code side requests are queued in the main lane. The locally committed implementation of the ADR-0106 amendment routes public-network read-only work to governed Claude instead, retaining lane limits and reporting the effective provider (see the own-work internet section below); activation is unverified. `noLaneClassifier` is reserved: a brief with no lane always goes to the queue in v1. A bad value keeps its default. |
| `pr.links.enabled` | `false` | The scan links an open PR to the Neo order that made its commits, reads when it is merged or closed and sends one merge notice (ADR-0097). `/pr adopt` needs it. Neo writes nothing to GitHub. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.everyMs` | `600000` | How often the `pr-reactions` built-in loop reads linked PRs (min 1000). The loop is off and observed until the operator switches it on. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.allowAssociations` | `["OWNER","MEMBER","COLLABORATOR"]` | GitHub author associations whose review text may reach a worker. Text from anyone else is withheld. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.allowLogins` | `[]` | Logins always allowed, whatever their association. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.allowBots` | `[]` | Bot logins whose text may reach a worker. Bot text is withheld otherwise. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.denyLogins` | `[]` | Logins never allowed. Wins over every allow rule. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.failConclusions` | `["FAILURE","TIMED_OUT","STARTUP_FAILURE"]` | Check conclusions that make a `ci` event. CANCELLED, NEUTRAL, SKIPPED and ACTION_REQUIRED never do. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.waitForChecks` | `true` | A `ci` event waits until no check of the PR head is pending. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.maxRounds` | `0` | Rounds per PR before the link pauses. 0 = no limit. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.size` | `"standard"` | Order size of a round todo (`quick`, `standard`, `big`). Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.forkOwner` | `false` | A PR-lane round forks the owner's session. Turn on only after the SDK probe (T6) proved a fork works from a worktree folder. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.callTimeoutMs` | `60000` | Engine guard on one `gh` call (min 1000). Not a work limit. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.logTailLines` | `200` | Display cap: lines kept per failed step in a round brief. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.logMaxChars` | `12000` | Display cap: characters of failed-check log in a round brief. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.commitsShown` | `30` | Display cap: commits listed in a round brief. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.maxCommentsShown` | `50` | Display cap: events quoted in a round brief. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.reactions.briefMaxChars` | `40000` | Display cap: size of a whole round brief; a cut says so. Restart-gated (ADR-0097). A bad value keeps its default. |
| `review.prProjects` | `[]` | Plan v2 Q.3: the projects (by name) whose linked PRs get the measured reviewer. The `pr-review` built-in loop (off and observed by default; same cadence as `pr.reactions.everyMs`; needs `pr.links.enabled`) reviews each new PR head once, in a detached worktree, against its merge base with the base branch: one plain review, or the review vote when `verify.reviewVote` is on and the diff hits a vote rule. The review is a verification under the order id `pr:<link id>`, and its findings go to `review_findings`, so the fix rate counts the PR's next head. The findings are posted to the operator as one line plus ONE card per PR (a newer head replaces it). Neo posts a PR comment only on the operator's own Post tap (Telegram or the console), once per head, and only while the head Neo last read (kept by the repo scan, so up to `github.scanEveryMs` old) is still the reviewed one. A head not in the local clone is skipped (no fetch); background work held by the reserve waits for the next fire. Third-party PR text never reaches the reviewer. Each review is a model call (background work); the gate runs them one by one and is bounded only by `verify.review.timeoutMs` (0 = none) and `maxTurns`. Restart-gated. A bad value keeps its default. |
| `pr.deps.enabled` | `false` | Dependency-update PRs are grouped: their per-PR rows leave the lists and one `dep_updates` item per project and base branch takes their place. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.botLogins` | `["app/dependabot","dependabot[bot]","app/renovate","renovate[bot]"]` | Author logins that mark a dependency-update PR. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.branchPrefixes` | `["dependabot/","renovate/"]` | Head-branch prefixes that mark a dependency-update PR. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.labels` | `[]` | PR labels that mark a dependency-update PR. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.cron` | `"0 9 * * 1"` | When the `dep-updates` built-in loop raises the dependency card (server time, Mondays 09:00). Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.snoozeDays` | `7` | How long a "Not now" answer holds the same list back. 0 = ask again at the next fire. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.branch` | `"deps/{date}"` | Local branch of a combined update; `{date}` (server-local day) is the only placeholder. `projects.<name>.depsBranch` overrides it per project. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.size` | `"standard"` | Order size of a combined-update todo. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.workKind` | `"chore"` | Work kind of a combined-update todo. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.deps.cardMaxProjects` | `8` | Display cap: projects named on the dependency card. Restart-gated (ADR-0097). A bad value keeps its default. |
| `pr.notice.priority` | `"result"` | Priority of the one merge or close notice (`result` = the Decisions channel). Restart-gated (ADR-0097). A bad value keeps its default. |
| `customerSessions` | `{ maxPerProject: 1, defaultKind: "read-only", branchPrefix: "customer/" }` | Customer sessions (ADR-0093): every customer brief (the ingress run and each dispatch it makes) runs in a fresh, fenced session of its own beside the project's main lane, never inside an operator session. `maxPerProject` customer sessions may run per project (0 = customer work for projects is refused); a full slot or a hold makes the brief wait as a customer todo. `defaultKind` (`read-only`, `ops`, `test`, `code`) is the kind a brief gets when it names none. A `code` session works in its own worktree on `<branchPrefix><key>` (ends with `/`, no space, no `..`); its branch is merged only after the operator accepts it. There is no switch that sends customer work into an operator session. A bad value keeps its default. |
| `sizes` | `{ enabled: true, default: "big", side: { "read-only": "quick", ops: "quick", test: "quick", code: "standard" }, override: { quick: ["/quick", "quick fix", "إصلاح سريع"], big: ["/full"] }, quick: { maxFiles: 5, maxLines: 200, maxServices: 1, resultMaxLines: 3, noNewFiles: ["**/adr/**"] }, standard: { maxFiles: 20, maxLines: 1000, maxServices: 3 }, guard: { rules: <defaults>, serviceMarkers: ["Dockerfile", "Containerfile"], ignore: <docs, images, snapshots, generated code> }, attention: {}, projects: {} }` | Order sizes (ADR-0072): each order is `quick`, `standard` or `big`, and the engine only moves a size up. `enabled: false` runs every order big, with no guard and no override (the flow before ADR-0072). `default` is the size of an order that nobody sized. `side` gives a side brief with no size the size of its lane `kind`. `override`: an operator message that STARTS with one of these phrases sets the size (`quick` or `big`); a `/command` phrase may carry a bot name. `quick` and `standard` are the guard's limits: changed files, changed lines and services (a service is the nearest folder below the project root that holds one of `guard.serviceMarkers`). Over a limit, the order moves up. `quick.resultMaxLines` clamps a quick result notification (the full text stays in the thread). A quick worker may not create a file that matches `quick.noNewFiles`. `guard.rules` are the rules that move an order up: each has a `name`, a target `to`, and any of `paths` and `except` (globs), `names`, `words` and `commands` (regexes, case-insensitive), `created` (new files only) and `always` (checked on ignored paths too, by `paths` and `names` only). A command rule sees each simple command's first 4 words, the command that `docker compose exec|run <svc>`, `docker exec|run <ctr>` or a package runner (`npx`, `bunx`, `pnpm exec`, …) wraps, and a `psql -c` call as `psql -c <sql>`. The defaults move migrations and data-model files (`*.prisma`, `ent/schema/**`, `schema.sql`, package-runner and in-container migrate commands, `psql -c` DDL), auth (auth-token files too, not design or parser tokens), money, secrets (`.envrc`, `.dev.vars`, `service-account*.json`, crypto code too), deploy/CI, prod and a new module to big, and `.proto` files and dependency manifests to standard. `guard.ignore` globs are not counted and match no rule, except the `always` rules: the default `secrets` and `deploy` rules, so `docs/.env.production` or a Dockerfile under `gen/` still counts (Markdown files stay documents). `attention` maps an attention kind to a size, over its brief's own. `projects.<name>` adds a project's own `rules` and global `except` globs. A missing or badly typed field keeps its default; a limit must be an integer of 1 or more. One bad rule (a bad type or an invalid regex) rejects its whole list: the default rules stay, and a project gets no rules. |
| `toolControl` | `{ killGraceMs: 5000, noticeAfterMs: 120000, dockerSocket: "/var/run/docker.sock", cardSweepMs: 5000, cardRemoveAttempts: 5, waitLoopEndedGraceMs: 60000, waitLoopMaxMs: 7200000 }` | Stop or background ONE running tool call (ADR-0058). A stop uses the SDK (`backgroundTasks` + `stopTask`), then sends SIGTERM to the call's leftover host processes (found by its `NEO_TOOL_USE_ID` marker) and SIGKILL after `killGraceMs`, and stops its `docker exec` children inside their containers through the Docker API at `dockerSocket` (absolute). Telegram posts one Stop/Background notice for a call running longer than `noticeAfterMs`. The notice card is deleted when its call ends (its buttons are dropped when Telegram refuses the delete); every `cardSweepMs` the engine checks for ended calls, and a removal that hits a 429 or a network error is tried up to `cardRemoveAttempts` times. Wait-loop guard (ADR-0166): the engine stops a shell loop that only polls (`until`/`while` on a read-only test, body `sleep N`), foreground or background. It stops the loop when the task whose `.output` file it waits on has already ended (`waitLoopEndedGraceMs` after the later of the loop start and the task end), or when the loop has polled for `waitLoopMaxMs` (a loop may wait on CI that no SDK wake covers). Real work is never bounded. `0` turns a limit off; these two keys accept `0`. A bad value keeps its default. |
| `notes.questions.enabled` | `true` | Questions on project notes (ADR-0050). `project_notes ask` refuses when false. `ask` stores a note of kind `question` on the target (a project, or `main` = the company folder) through the same send checks and caps as `send`, then a read-only consult run in the target folder answers it. |
| `notes.questions.answerWaitMs` | `240000` | How long `ask` holds the asking worker for the answer. The stall limit does not run during the wait (`blockedOn: agent`). A later answer is held on the note and reaches the asker at its next step. |
| `notes.questions.consultMaxTurns` | `12` | Engine guard: the turn cap of one consult run (a stalled consult holds a slot). `0` = no `maxTurns` is sent to the SDK; a positive whole number caps the run. A bad value is `12`. |
| `notes.questions.forkMaxOccupancyPct` | `60` | A consult forks the target's last saved session only when the target is between turns, on the same SDK, and its last context occupancy is at or below this %. Otherwise it starts fresh in the target folder. |
| `notes.questions.maxOpenPerPair` | `1` | Open questions from one sender to one target, so two agents cannot ping-pong. |
| `notes.questions.maxPerOrderPerHour` / `notes.questions.backgroundMaxPerOrder` | `6` / `2` | Questions one order may ask in the last hour; the second value applies to background work. |
| `notes.questions.maxConcurrentConsults` | `2` | Consult runs at once, engine-wide. A background question is also refused while the interactive reserve is held (`subscriptionInteractiveReservePct`). |
| `notes.questions.questionMaxChars` / `notes.questions.answerMaxChars` | `1500` / `4000` | Size caps. A longer question is refused; a longer answer is cut. An answer that matches a secret pattern is replaced by a fixed "answer withheld" line. |
| `notes.live.deliverMaxChars` | `6000` | Live notes (ADR-0050 §4): an open `fyi` or `request` note from `main`, and a held answer, are handed to a running worker of the folder at its next step. This is the most text one delivery carries; rows that do not fit wait for the next point. |
| `notes.live.holdMaxMs` | `86400000` | After this, an undelivered answer is not delivered live any more; it stays visible on the resolved note. The existing `notes.maxPerSenderPerDay` and `notes.maxOpenPerPair` also count questions. A bad value keeps its default. |
| `tools` | `{ relayEnabled: false, maxCallsPerProjectPerDay: 200, timeoutMs: 20000, maxReplyChars: 20000, whenMaxChars: 300, catalogueDir: "docs/tools", stopWords: [...], queryMaxTerms: 24, minScore: 0.5, usageWeight: 0.3, usageCacheMs: 600000, showDisallowed: false, findLimit: 5, replyMaxChars: 4000, howMaxChars: 400, hintMaxCards: 3, hintMaxChars: 500, hintPaths: ["dispatch"], skillifyMin: 3, workerEnv: { engineSecrets: "report", inherit: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY"] } }` | The shared tools catalogue (ADR-0044). Tool cards live in `catalogueDir` (relative paths resolve against Neo's folder); the validator rejects a card whose `when` is longer than `whenMaxChars`. `relayEnabled` is the fail-closed switch for the API relay: it stays `false` until the operator sets it. The relay allows each project `maxCallsPerProjectPerDay` calls in 24 hours (all cards together), gives each call `timeoutMs`, and cuts the reply to `maxReplyChars`. The search keys (`stopWords`, `queryMaxTerms`, `minScore`, `usageWeight`, `usageCacheMs`, `showDisallowed`, `findLimit`, `replyMaxChars`, `howMaxChars`) and the dispatch hint keys (`hintMaxCards`, `hintMaxChars`, `hintPaths`) drive `tools_for` (reply caps, default result count) and the dispatch hint (`hintPaths` lists the worker paths that get it: `dispatch`, `project`, `company`); `usageWeight` scales the boost from a card's usage count (the `done` orders of the last 30 days that used it), which is re-read every `usageCacheMs`. `skillifyMin` is on how many different days the operator must give one project the same kind of task in 30 days before the daily skillify check raises an attention item (ADR-0044 Amendment 2). A value of the wrong type keeps its default (`usageWeight` may be 0). `workerEnv` sets what a worker inherits from the engine's own environment (ADR-0050 §7), for Claude and Codex alike. A card's `relay.envKey` is always removed from the worker env. `engineSecrets: "report"` (default) keeps the other keys that Neo's own env file set, and the daemon records one `worker_env_report` event with their names (never values) at each start. `"strip"` removes them too, except the names in `inherit` (the SDK auth keys workers need). Not enabled by default; a bad value keeps the default. |
| `restart` | `{ branchPrefixes: ["fix/", "feat/", "chore/"], integrationBranch: "dev", maxUndeployedDays: 2 }` | Restart-gated work (spec §8.4). **ADR-0054:** the commits on `integrationBranch` that are not in the running build are ONE item, "N commits on dev are not running (oldest D days)", with the ADRs they name. It turns `high` after `maxUndeployedDays` days. A branch already merged into `integrationBranch` gives no separate merge item. No item while the daemon runs on that branch itself. At boot the daemon records its HEAD, branch, SDK version and a hash of `config.json` (`engine_boots`). Every heartbeat tick the restart producer lists, for the Neo repo: commits after the boot HEAD (live code differs from running code), local branches with one of `branchPrefixes` not merged into the running branch ("waiting to merge"), updater results that need a restart, and a changed `config.json`. `/gated` shows the same list, or "running build = HEAD". A list that is empty or holds a non-string keeps the default. |
| `runCommand` | `{ timeoutMs: 0, maxOutputChars: 200000, killGraceMs: 5000 }` | The bounded runner every command the engine runs itself goes through (`src/engine/run-command.ts`; loop command goals use it now). `timeoutMs` `0` (default) = no limit: no timer starts (a caller may still pass its own `timeoutMs`). A command that runs past a positive `timeoutMs` gets SIGTERM to its whole process group, then SIGKILL after `killGraceMs`. Abort uses the same cleanup without reporting a timeout; an already-aborted signal returns without spawning a child (an empty command still fails validation). Once a stopped direct child exits, both output readers settle without waiting for descendants to close inherited pipes; captured output is retained and final process-group cleanup still runs. Normal successful commands drain output to completion. Each of stdout and stderr keeps its first `maxOutputChars` characters; the rest is read and dropped, and the kept text ends with `[output truncated at N chars]`. The command gets a scrubbed env: engine file keys and relay keys removed (strip mode, no SDK auth keys), so a gate command never sees a secret; before the daemon sets the scrub, only PATH, HOME, USER, LANG, LC_ALL, TMPDIR, TERM, SHELL, TZ, BUN_INSTALL and NODE_ENV pass. A bad value keeps its default (`timeoutMs`: a number of 0 or more; the others: above 0). Restart-gated. |
| `engineTimeouts` | `{ gitReadMs: 5000, revParseMs: 5000, worktreeRemoveMs: 30000, dockerApiMs: 5000, codexMcpListMs: 10000, diskKitMs: 15000, stopFrontendsMs: 5000, worktreeGitMs: 60000, contextUsageMs: 5000, archiveHookMs: 60000 }` | Bounds on the engine's own calls (`src/engine/limits.ts`), in ms; `0` = no bound (except `stopFrontendsMs`). The first seven keep the daemon from blocking on a stuck call and keep their old values: `gitReadMs` (a read-only git query, `git-read.ts`), `revParseMs` (the codebase-memory HEAD read), `worktreeRemoveMs` (the leftover-worktree status read and remove), `dockerApiMs` (the Docker API call that finds a tool call's in-container process), `codexMcpListMs` (`codex mcp list`), `diskKitMs` (the `systemd-run` call of the disk kit), `stopFrontendsMs` (each frontend's stop hook at shutdown; it must be 1 or more, because the shutdown failsafe is built from it: `0` or a bad value is 5000). `worktreeGitMs` bounds the git calls of verification and lane worktrees (add, remove, sweep). It is an engine guard too: these are synchronous calls on the daemon thread, so a hang would freeze the whole engine (default 60000). W4 adds two more kept guards: `contextUsageMs` (5000; the daemon never waits on a stuck `getContextUsage` control call) and `archiveHookMs` (60000; a worker never waits on a stuck transcript-archive copy in the PreCompact hook); `0` = none. A bad value (not a number of 0 or more) keeps the default. The daemon applies it once at start; restart-gated. |
| `verify` | `{ mode: "off", checkRetries: 2, reportFinish: true, stopHook: { enabled: false, maxContinues: 8 }, staleRetries: 1, worktreeRoot: "$TMPDIR/neo-verify", maxConcurrent: 1, checkTimeoutMs: 0, totalTimeoutMs: 0, maxOutputChars: 200000, excerptChars: 4000, excerptKeepDays: 90, failFast: false, policyFileMaxBytes: 262144, env: { CI: "1", NEO_VERIFY: "1" }, evidenceDir: "data/evidence", captures: { maxFiles: 24, maxBytes: 10485760 }, review: { enabled: true, minSize: "standard", maxDeficiencies: 10, maxTurns: 0, timeoutMs: 0, diffMaxChars: 60000, attempts: 2, loadProjectRules: false }, securitySignals: { enabled: true, scanPath: "~/.claude/security/scan.sh", timeoutMs: 0 }, heldOut: { root: "company/heldout" } }` | Verified-done (W1 spec §10; `src/engine/verify-cfg.ts`). `mode` is `off` (nothing changes), `observe` (report tool and one background verification, no effect on the todo) or `enforce` (verification before the run closes, follow-ups up to `checkRetries`, todo follows the verdict). `projects.<folder>` may set `mode`, `checkRetries` and `stopHook` (boolean) for one project; the project value wins over the global one. The mode is read once at dispatch start. Also: `policyFiles` (globs of test-config files frozen with the policy; default bunfig.toml, vitest/jest/playwright configs, pytest.ini, tox.ini, phpunit.xml*, .golangci.yml/.yaml), `scratchGlobs` (default `.neo/evidence/**`, `.neo/scratch/**`) and `pathKinds.docs` (default markdown, txt, rst and `docs/**`). A relative `evidenceDir` and `heldOut.root` are resolved against Neo's folder; `~` in `securitySignals.scanPath` is the home directory; `worktreeRoot` must be absolute. A bad value (wrong type, unknown mode, negative number, relative `worktreeRoot`, non-object project entry) keeps that field's default. **No limit by default (operator order 2026-11-06):** `checkTimeoutMs` (one check), `totalTimeoutMs` (the whole verification; the Stop hook timeout derived from it is then the largest timer delay, 2147483 s, never 60 s), `securitySignals.timeoutMs` (the security scan), `review.timeoutMs` and `review.maxTurns` (the review run; `0` sends no `maxTurns` to the SDK) are all `0` = none. A positive value still stops the work. A bad value is `0`. A per-check `timeoutMs` in `.neo/checks.json` (and `reproduce.timeoutMs`) takes any whole number of ms from 0; `0` = none. Restart-gated. `gitTimeoutMs` (60000) and `gitMaxBytes` (268435456) bound the verification's git reads (diff, show); `briefTailChars` (1500) is the most output end a failure follow-up quotes per item. `captureLocales` (`["ar","en"]`) are the locales a UI order must capture when the policy lists no `ui.locales`; `rtlLocales` (`["ar"]`) are the locales whose captures must say `rtl`. `lintLineMax` (3) is how many diff-lint findings the result line names. `bug` (W2 spec §11, find-the-bug): `{ enabled: false, causeGate: true, reproRuns: 2, controlRun: true, maxTestFiles: 10, testGlobs: ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "test/**", "tests/**", "**/*_test.go", "**/test_*.py", "**/*_test.py"], failExit: [1], setupPatterns, assertionPatterns, junitMaxBytes: 1048576, causeFileMaxBytes: 2097152 }`. `projects.<folder>.bug` (boolean) overrides `bug.enabled` for one project. `failExit` is up to 10 whole numbers 1-255; `setupPatterns` and `assertionPatterns` are regular-expression lists (each up to 200 chars): a list with one pattern that does not compile keeps the default list (the defaults are in `src/engine/verify-cfg.ts`, spec §5.4). A bad `bug` value keeps its default. Restart-gated. |
| `noProgress` | `{ enabled: false, repeat: 3, consult: true, maxPerRun: 2, noteMaxChars: 1500, commandPattern: "\\b(test\|tsc\|vitest\|jest\|pytest\|go (test\|vet\|build)\|cargo (test\|build\|check)\|eslint\|lint\|build\|check)\\b" }` | Detector for a worker that repeats the same failing check (W1 spec §10). `repeat` is how many identical failures trigger it; `maxPerRun` caps triggers per run; `consult` allows a consult run; `noteMaxChars` caps the note. `commandPattern` is a regular expression for the commands that count as checks; one that does not compile keeps the default. Restart-gated. |
| `verbatimOrder` | `{ enabled: false, maxChars: 4000 }` | When on, the operator's order text goes into the brief unchanged, cut at `maxChars` (W1 spec §10). Restart-gated. |
| `loops` | `{ gateTimeoutMs: 60000, goalTimeoutMs: 0, gateMaxOutputChars: 4000, silentToken: "", quietAlertAfter: 0, reportDenials: false, observeNewLoops: true, askOperator: false, runsKeepDays: 90, dailyTokenCaps: {} }` | Loop gates and quiet loops (W2 spec §11; `src/engine/loop-cfg.ts`). `gateTimeoutMs` is the bound of a gate command without its own `timeoutMs`; `0` = no limit, and a loop's own `gateTimeoutMs` takes any whole number from 0. `goalTimeoutMs` (default `0` = no limit) is the timeout of the goal command or judge of the built-in loops (`green`, `docs-sweep`); a custom loop with no goal timeout of its own gets it too (a custom loop no longer defaults to 120 s); a goal timeout set on the loop wins. `silentToken` is `""` (off) or a word like `NEO_SILENT` (`^[A-Z][A-Z0-9_]{2,39}$`); `quietAlertAfter` 0 never alerts. `observeNewLoops: true` is the one default that changes behaviour (new loops only): a new loop starts read-only. `askOperator: false` (WCCA W2 decision 4): when true, a loop that also sets `askOperator: true` gets an `ask_operator`-only `neo` server; the answer reaches that loop's next fire as a brief block, never a session resume. `loops.dailyTokenCaps` (plan P2 2.14, default `{}` = none) maps a loop name to a daily token cap for its scheduled fires, e.g. `{ "waselni-store-readiness": 5000000 }`; the lower of it and the definition's `bounds.dailyTokens` applies, and a spent cap records `capped` and sends the "paused at its daily cap" line once a day. Only whole numbers ≥ 1 count. A bad value keeps its default. Restart-gated. |
| `whatChanged` | `{ enabled: false, maxCommits: 50, maxEvents: 30, maxChars: 6000, gitTimeoutMs: 10000, maxFileBytes: 262144, dependencyFiles, configGlobs, migrationGlobs }` | The `what_changed` tool (W2 spec §11; `src/engine/diagnose-cfg.ts`). `dependencyFiles` are basenames (lockfiles and manifests); `configGlobs` and `migrationGlobs` are path globs (defaults in the source file). A bad value keeps its default. Restart-gated. `maxDiffLines` (20000), `maxManifestReads` (40), `maxLabels` (3) and `maxLabelChars` (60) bound the diff parse, the manifest reads and the approval-group labels. |
| `incidents` | `{ enabled: false, readEveryMs: 3600000, observeDays: 7, reopenGraceMs: 600000, actionGraceDays: 3, sources: [], engineFaults: { excludeComponents: ["ingress","inbox"], lookbackDays: 7 }, sweep: { topN: 3, maxTodosPerDay: 3, halfLifeDays: 2, retryAfterDays: 7, maxAttempts: 2, size: "standard" }, projects: {} }` | Incident tracking (W2 spec §11). `sources` entries are `{ project, kind: "engine-faults"\|"command"\|"tracker", env: "dev"\|"prod", command?: string[], timeoutMs? (60000), maxItems? (200), url?, org?, trackerProject?, tokenEnv? }`; a `tracker` entry (GlitchTip, ADR-0087) needs an http(s) `url`, an `org` and a `trackerProject` slug (the tracker's own project; `project` stays Neo's) and `tokenEnv`, the NAME of the engine env variable that holds a read-only token (scrubbed from workers; the body limit is `observability.adapter.maxBodyBytes`); on `prod` a tracker issue's title is built from its error type and culprit route only (structured fields, never the tracker's title or exception text). An entry with a missing project, an unknown kind, another `env`, `command` without a non-empty string array, or a tracker entry missing a field is dropped and logged. `projects.<name>.sweep` is a partial override merged field by field over `sweep`. Restart-gated. |
| `observability` | `{ prodTelemetry: "never", enabled: false, adapter: { kind: "grafana", lokiUrl: "", tempoUrl: "", tokenEnv: "", timeoutMs: 10000, maxBodyBytes: 1048576 }, projects: {}, allowLabels: ["level","service","route"], maxLines: 200, countFreshMs: 600000, maxRangeMs: 86400000, maxLineChars: 400, maxSpans: 200, maxFrames: 30, piiPatterns: [email, phone] }` | Telemetry tools and the data-policy gate (W2 spec §6.2, ADR-0087, operator decision 5: Grafana with Loki and Tempo; the tracker is GlitchTip). `enabled` false = no `telemetry_count`, `telemetry_logs`, `telemetry_trace`. `adapter.tokenEnv` names the engine env variable with the read-only backend token (scrubbed from workers; never in a reply, event or log). `projects.<name>` = `{ env: "dev"\|"prod", matchers: { label: value }, tenant? }`: the fixed matchers the engine puts on every query (a project without a valid profile is dropped and logged; a worker session gets the tools only for a project with a profile). Only `allowLabels` names may come from arguments, values as literals; a raw query is never accepted. `telemetry_logs` needs a `telemetry_count` of the same query within `countFreshMs` with at most `maxLines`. `prodTelemetry`: `never` (default) refuses every `prod` project and `prod` incident source; `redacted` lets a `prod` project answer **structured fields only** (error type, route, status, counts, stack frames of file/function/line, span ids and timing): message bodies, free-text attributes and exception messages are dropped, not redacted, and `contains` is refused. A `dev` log line passes the secret check and `piiPatterns` (regular expression sources; a hit is withheld and counted). Restart-gated; the operator flips `prodTelemetry`. |
| `bisect` | `{ guard: false, oracleMaxBytes: 65536 }` | Bisect helper (W2 spec §11): `guard` turns the bisect guard on; `oracleMaxBytes` is the largest oracle script (bytes) the guard reads and lints; a larger file is refused. Restart-gated. |
| `workers.review` | `{}` | The model and effort of the verification review pass (like any other `workers.<path>`); empty keeps the role model. |
| `workers.tester`, `workers.review-vote` | `{}` | The P1 tester run and the review vote passes (like any other `workers.<path>`). Empty keeps the role model: Sonnet at `high`. A configured model or effort wins. |
| `verify.observeUnreportedLine` | `false` | P1 (ADR-0115 1.6): in `observe`, a run that ends with no claim gets `report: none — unreported` (and a cut run its failure) under the result line and in the dispatcher report, and no second 🔎 line. Enforce already does this. |
| `verify.scorecard` | `{ enabled: false, days: 7 }` | P1 (ADR-0115): when on, `/usage` adds one `verdicts …` line under each verified project line, and the console project view and `/project` show the scorecard, over the last `days` days (`docs/metrics.md`). `/verify score [project] [days]` prints the card on demand without the knob; its days default to `days`. |
| `verify.acceptance` | `{ workerItems: false, minSize: "off", workerHuman: false, lateCounts: false }` | P1 acceptance contract. `minSize` is `off`, `standard` or `big`. `projects.<folder>.acceptance` (a partial object) wins per field. Late items make a contract only when `lateCounts` is true. |
| `verify.tester` | `{ enabled: false, kinds: ["ui","contract"], provider: "ownWork", maxTurns: 60, timeoutMs: 900000, attempts: 1, maxCaptures: 24, cdpEndpoint: "", tools: [read-only Playwright browser tools], appStartTimeoutMs: 120000, appStopTimeoutMs: 10000 }` | P1 tester. `provider` is `ownWork` or `claude` (pins Claude). Empty `cdpEndpoint` = its own headless browser. `tools` never include `browser_run_code_unsafe`, `browser_file_upload` or `browser_evaluate`: deny wins, even if configured. `projects.<folder>.tester` (partial) wins per field. |
| `verify.reviewVote` | `{ enabled: false, passes: 3, quorum: 2, rules: ["auth","money","migration"], concurrency: 1, settle: "off" }` | P1 review vote. `settle` is `off` or `opus`. A `quorum` above `passes` keeps the default (or `passes`). `projects.<folder>.reviewVote` (partial) wins per field. |
| `verify.reviewFix` | `{ lineSlack: 3, textJaccard: 0.6 }` | P1 finding-share rule. `textJaccard` must be 0 to 1; a bad value keeps the default. |
| `resultEvidence` | `{ enabled: false, maxChars: 20000, excerptLines: 5, uiLocales: ["ar","en"] }` | Plan v2 Q.1. When on, the result of a code order (one that made a commit or was verified) gets one `📎 evidence:` line (verdict, checks passed, review findings, captures, commits, cost) and one engine-written `evidence.md` sent with the file channel: each check's command, exit code and time, the last `excerptLines` lines of its kept output (the test counts), the review, the captures (a UI order names each of `uiLocales` with no capture), the worker's own report shown apart, the run commits and the spend. Built from ledger facts only; no model call. Held-out output is never shown; a line that matches a secret shape is replaced. The file goes under `verify.evidenceDir` (never a project folder) and is pruned with it. Enforce and verify off: the line is in the result; observe: the file follows the check. Never for a customer order or a replay. `maxChars` is a display cap (min 100). Restart-gated. A bad value keeps its default. |
| `bestOfN` | `{ enabled: false, n: 2, rules: ["auth","money","migration"], siblingWaitMs: 7200000 }` | Plan v2 Q.4 (ADR-0120). A big order whose size-up rule or approved plan paths hit one of `rules` may run `n` attempts, each in its own W8 main worktree, only with verify `enforce`, the week on pace (P0 pace signal) and W8 able to place `n` worktrees; any missing fact runs it once. The kept attempt: verified first, then fewer kept review blockers, then majors, then fewer measured tokens, then fewer changed lines, a full tie to attempt 1; none verified = attempt 1's result stands. Only the kept attempt is finished and may import; every other attempt's todo is cancelled and its worktree removed (W8 `discard`). A sibling still running `siblingWaitMs` after the first ended is stopped and discarded with one alert. Costs about `n` times the order; the extra attempts are background work. **Wired in the queue and the daemon (ADR-0120 amendments 2 and 3):** off at boot, the daemon passes no seam; on, the seam reads size, verify mode, the size-up risk rule, the P0 pace and `parallelSlots`. W8 places no worktree today: with `parallelSlots` empty no probe runs and nothing is attached, and even with slots the daemon composes no sealed runtime producer, so placement waits (`sealed_profile_unavailable`). Every order still runs once even when on. With `bestOfN.enabled` on, the risk rules also read the paths the todo's approved plan names (backticked repo paths, read only while the plan file matches its registered hash; ADR-0120 amendment 4). Changed lines are measured only by W8's private numstat, passed only when the daemon composed W8 (some project has `parallelSlots` > 1); else that tie-break is skipped. `n` min 2, `siblingWaitMs` min 1000. A bad value keeps its default. |
| `github` | `{ scanEveryMs: 1800000, callTimeoutMs: 20000 }` | The repo scan (spec §7). Every `scanEveryMs` the engine reads every tracked repo, one at a time: the repo folders it has worked in under `workRoot`, plus Neo. The git read raises `unpushed`, `no_upstream`, `dirty` (no session working there; a `dirty` left by a todo stays high and resolves here once clean), `stale_branch` (`attention.staleBranchDays`), `drift` (configured pairs) and `worktree` (a linked worktree idle for `attention.worktreeIdleHours`; a clean one whose branch is pushed or merged gets a one-tap **remove**: `git worktree remove`, never `--force`; git deletes ignored files such as a `.env`, so when there are any the first tap names them (on Telegram the full list is also posted in the chat, as a tap's toast holds 200 characters) and only a second tap within 5 minutes removes — if the ignored files changed since, it names them again; a worktree any session uses is never removed). The GitHub read (`gh … --json`, the logged-in account) raises `pr_open`, `pr_review_requested`, `ci_failed` (newest completed run of each workflow on a tracked branch, high), `issue_open` (assigned to you or labelled), `dependabot`, `code_scanning`, `secret_scanning` (critical/high alerts and leaked secrets are high). A read that fails — gh down, a rate limit, a timeout — changes nothing; the error and the last good scan time are kept (`meta` → `gh:<project>`) and one `github_scan_error` event is logged per project per hour. An alert feature that is off is no items. One git/gh call may take `callTimeoutMs`. Values under 1000 ms keep the default. |
| `codexOwnWork` | `{ "enabled": true, "dockerSocket": "/var/run/docker.sock" }` | Shared permissions for ordinary Codex own-work: the native `:danger-full-access` built-in, direct development networking and native approval `never`, even when stale run settings say `on-request`. Full execution has no Codex OS workspace or project boundary; assigned-project scope remains a workflow rule. Host DAC and administrator restrictions still apply. Explicit `workspace-write` or `read-only` requests, project `false` or malformed opt-outs, disabled/malformed global policy and restricted lineage retain scoped behavior; unauthorized explicit full requests are refused. Customer/ingress, consult/judge/review/tester, read-only/restricted/network-disabled, side lanes, Solo, private/sealed workspaces, replay and sole status-broker runs keep their restrictions. A supplied object requires boolean `enabled`; omitted `dockerSocket` uses the default. Supplied sockets must be absolute local paths without control characters; malformed configuration disables the policy with a sanitized warning. Missing, inaccessible or non-socket automatic candidates emit a bounded diagnostic and allow work to continue without changing full filesystem authority. An explicit project socket remains strict and fails launch when unavailable. Neo pins `DOCKER_HOST` to the canonical local candidate when available (otherwise the configured absolute path) and clears `DOCKER_CONTEXT`, including project `false`; inherited remote endpoints/contexts never provide a fallback. The private launcher excludes ambient user Codex configuration and sends no competing legacy sandbox setting or scoped tables on the full branch. Neo decision tools and the seven codebase-memory reads retain their finite scope; full execution does not load arbitrary ambient MCP tools. Publication/CI/deployment and restart still require their separate specific approvals. Changes affect new turns on the intended engine build; source completion does not prove activation (ADR-0170). |
| `projects` | `{}` | Per-project scan settings, by project name (the folder name): `trackedBranches` (the branches that must have an upstream; CI is read on them; the first is the base for merged/stale — default: the remote's default branch, else the checked-out one), `driftPairs` (`[["dev", "main"]]` → "dev is N ahead of main"), `issueLabel` (default `"neo"`), `ignoreKinds` (kinds never raised for this project), `healthUrl` (P6: each repo scan GETs it; a 2xx answer is ok, anything else or no answer is a failed probe and the project dashboard shows `down`; meta `probe:<project>`), `deployedVersionUrl` + `deployedVersionPath` + `deployBranch` (P6: each repo scan GETs the URL, reads the deployed sha at the dot path — e.g. `"version"` or `"build.sha"`, default `"version"` — accepts only a 7–40 char hex sha, and counts the commits on `deployBranch` after it with `git rev-list --count`; `deployBranch` defaults to the git producer's base branch, the first of `trackedBranches`, else the remote's default branch, else the checked-out one; it is the local branch. The dashboard (console DEPLOY line, Telegram `/project`) shows "N commits not deployed (branch @ sha live)", or the probe's error; meta `deploy:<project>`). `codexNetworkDomains` is deprecated under the global own-work public-internet policy (ADR-0106); it no longer narrows new own-work sessions or enables networking for only one project. The parser retains validation and warnings for old configuration; malformed old values never preserve an unrestricted Docker fallback. `codexDockerSocket` is an optional absolute local Unix-socket path overriding the shared `codexOwnWork` candidate for that named project, or `false` to disable Docker and direct networking and retain the constrained managed proxy. Omission uses the shared default for eligible ordinary writable own-work. Malformed supplied socket or legacy network settings become `false`, never default eligibility. Explicit paths retain strict canonicalization/socket/host-DAC checks: an unavailable explicit socket fails launch. See `codexOwnWork` above for full-execution defaults, automatic discovery, scoped opt-outs and privilege scope. Without these fields there is no call and nothing about health/deployment is shown. Both probes run in the repo scan, every `github.scanEveryMs`, each call bounded by `github.callTimeoutMs` and each answer by 64 KB (`MAX_PROBE_BODY_BYTES`; a larger answer is a failed probe); a failed probe never guesses a count. Only `http`/`https` URLs are called (any other scheme is a failed probe, no call). Redirects are not followed: a 3xx answer is a failed probe ("redirected to …"), so point the URLs at the final address. Errors are stored with each URL's userinfo, query and fragment removed. A probe row older than 2 × `github.scanEveryMs` is ignored (the dashboard shows nothing rather than an old answer), and the rows of a configured project the scan no longer tracks are deleted. No repo, branch or label name is in code. A malformed field is dropped. |
| `drainWindowMs` | `90000` (90s) | Graceful-reload wait for running turns to wrap up before interrupt. |
| `liveness` | `{ wedgedAfterMs: 300000, quietAfterMs: 180000 }` | Thresholds behind the **derived session state** every surface reports (`working` / `quiet` / `idle` / `starting` / `awaiting-operator` / `wedged`). `wedgedAfterMs` = a turn is in flight and nothing at all has been seen for this long; `quietAfterMs` = alive, but nothing operator-visible for this long. See "Session liveness" below. |
| `stuckAfterMs` | `600000` (10m) | Watchdog: alert when a session **with a turn in flight** shows NO activity for this long (any streamed SDK event counts as activity). A session sitting between turns, or waiting on the operator, is never alerted however old it is. |
| `longTurnAlertMs` | `1200000` (20m) | Watchdog: an FYI when one activity label has run this long **while still pulsing** — explicitly not a "stuck" claim. |
| `reloadWaitMaxMs` | `1800000` (30m) | ADR-0129: `/reload` waits for running todos and in-turn sessions (the queue starts nothing new meanwhile), then reloads; past this wait it drains anyway. `/reload now` drains at once. |
| `alertRepeatMs` | `900000` (15m) | Minimum interval for repeat fault and long-turn alerts. A silent live command gets one notice until its evidence changes. |
| `contextPolicy` | `{ sweetSpotPct: 0.4, checkpointPct: 0.6, checkpointTokens: 200000, emergencyPct: 0.9, handoffNoteMaxChars: 20000, handoffOrientationMaxSteps: 70, maxTurns: 100, maxAgeMs: 604800000, handoffTimeoutMs: 180000, handoffFailureLimit: 2, handoffFailureWindowMs: 1800000, staleResumePct: 0.35, cacheTtlFallbackMs: 3600000, cacheTtlMinObservations: 5, cacheObsWindow: 50 }` | Session context lifecycle. `maxTurns` is 100 since ADR-0090: the policy now counts responses, where before it counted transcript lines (about two per response), so the rule fires at about the same point; an explicit value wins. `handoffTimeoutMs` (engine guard, default `180000`) bounds the handoff turn, so a stuck handoff cannot hold the folder: `0` starts no interrupt timer, and the "folder is handing off" hold is then unbounded too (it is 2x a positive value). A bad value is `180000`. `handoffFailureLimit` (default `2`, `0` = off) and `handoffFailureWindowMs` (default `1800000`): a required worker-transition handoff that wrote no note this many times on one session is not started again by itself; the todo waits with a plain message, and `todo retry` or the window allows one more try. See "Context sweet spot" below for the band and the handoff knobs, and "Context policy: learned cache TTL + per-model window" for `staleResumePct`/`cacheTtlFallbackMs`/`cacheTtlMinObservations`/`cacheObsWindow`/`windowTokensByModel`. |
| `models` | `{ default: "opus", aliases: { opus: "opus", sonnet: "sonnet", haiku: "haiku", fable: "fable" } }` | Which model workers run. `default` is the unsized fallback after size/role choices; `aliases` maps a tier word to a model (by default the SDK family alias). See "Worker models" below. |
| `workers` | `{ company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} }` | Configured per-launch-path overrides start empty. Role/size defaults are resolved separately: company/ingress effort is `low`, sized quick/standard leads use Sonnet, big leads and review use Opus; an unsized model fallback uses `models.default`. See "Worker profiles" below for precedence. |
| `sandbox` | `{ autonomous: "off", allowedDomains: [], extraWritable: [] }` | Plan v2 S.1 (ADR-0117): `autonomous: "on"` runs every autonomous Claude run (a loop, the secretary loop, a background dispatch: replays, golden runs, sweeps, PR and dependency rounds) in the Agent SDK OS sandbox: its shell writes only in the run folder (a worktree also its branch's git directories), the system temp folder and `extraWritable` (absolute paths); its shell reaches only `allowedDomains` (a strict allowlist). Reads are not limited. With the knob on and the sandbox missing (`bwrap` or `socat` not installed), a loop fire ends with the reason and a dispatch is refused (`sandbox_missing`); nothing runs unsandboxed. Interactive operator orders, the operator's own sessions, customer work (its own sandbox, ADR-0093) and Codex runs are unchanged. The SDK sandbox confines Bash only; file tools stay under the governor. `"off"` = today's behaviour. A bad value keeps its default with a warning. |
| `unknownToolJudge` | `{ enabled: false, model: "sonnet", maxPerRun: 3, inputChars: 2000 }` | Plan v2 S.3 (D6 c, ADR-0095 amendment): a second opinion on a loop's unknown-tool deny. On a loop every escalation is denied; with `enabled`, an escalation whose reason is exactly the governor's `unrecognized tool: X` (not one joined with another rule) is shown to a judge run (the `judge` worker profile on `model`, zero tools, no MCP, at most `inputChars` of the call's input). The judge answers ASK or DENY; only a last line of exactly `ASK` raises an operator approval card (the escalation desk, with the usual reminders and timeout); anything else, an error, `maxPerRun` judge runs already made in this fire, or no card channel keeps the deny. The judge never allows: only the operator's tap does. Every opinion is an `unknown_tool_judge` event (`opinion`: `agree`, `card` with the operator's answer, `error`, `capped`, `no_channel`): the agreement stats. Never used for customer work, background dispatches (they already ask) or replays. `false` = today's behaviour. |
| `workerNetwork` | `{ ownWork: "public" }` | Network policy for every own-work coding-agent launch, including company/project sessions, read-only side lanes, resumed turns, loops, judges, reviews, consults, summaries, handoffs and native helpers. `"public"` enables public internet independently of filesystem permissions. `"disabled"` denies networking, or refuses a provider launch when denial cannot be enforced. A supplied malformed value resolves to disabled with a warning. Customer/ingress/tainted lineage remains restricted; read-only own-work sessions keep their filesystem/tool restrictions while receiving internet. See "Worker internet policy" below. |
| `workerEnv` | `{}` | Extra env vars merged over `process.env` for every spawned worker after SDK-specific filtering. Claude Code env knobs such as `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `MAX_MCP_OUTPUT_TOKENS`, and `CLAUDE_CODE_SUBAGENT_MODEL` apply only on the Claude adapter. |
| `memory` | `{ scopes: [], snapshotMaxPct: 0.004, userMaxPct: 0.0025, dreamMaxMutations: 3, dreamMaxAdds: 1, dreamMaxNetChars: 250, dreamLookbackDays: 14 }` | Per-project long-term memory (store/inject/recall). `scopes: []` = off. See "Memory system" below. |

> **Note:** if you raise `drainWindowMs` past ~90s, also raise `TimeoutStopSec` in your service unit
> (systemd's default stop timeout is 90s and would kill the process mid-drain).

## Codex session ownership conflicts

`session_conflict` is an exception to `todoOnFailure: "continue"` and is not an automatic
`todoRetryBackoffMs` retry. A thread reporting an active writer fails the same todo and holds
that project's main/side queue, preserving any manual hold. Inspect the owner through supported
session controls; only after it clears, use `/todo retry <same-id>`. Generic project resume
cannot bypass an unresolved conflict. Never delete writer locks or create a replacement brief.
See ADR-0082 and the 2026-11-03 Codex writer-conflict spec. Applying source changes to the daemon
requires fresh operator restart permission; this configuration does not authorize a restart.

## Worker models (`models`)

`models` is the one place Neo says which model a worker runs.

```json
"models": {
  "default": "opus",
  "aliases": {
    "opus": "opus",
    "sonnet": "sonnet",
    "haiku": "haiku",
    "fable": "fable"
  }
}
```

| Key | Default | Purpose |
| --- | --- | --- |
| `models.default` | `opus` | The unsized model fallback after configured path/size and shipped size/role choices. Also settable with the `NEO_WORKER_MODEL` env var, which wins over `config.json`. |
| `models.aliases` | the four tiers above | Tier word → model. Set an exact id to pin one tier. Entries **merge** over the built-in values, so overriding one tier leaves the others alone. |

**Always the latest model** (operator order, 2026-12-23; replaces the pin rule of ADR-0005). Each tier
is the SDK's family alias (`opus`, `sonnet`, `haiku`, `fable`). The installed SDK resolves it to the newest
model of that family, so a new release needs no edit here. To pin one tier, set an exact id in
`models.aliases`. A profile or a brief may write `opus`, or `opus[1m]` for the 1M form. The `[1m]` tag is
carried onto the resolved value, so `sonnet[1m]` stays `sonnet[1m]` (or becomes `<pinned id>[1m]`) on a
permitted big query. The 200k launch policy strips this tag on ordinary queries.

Two Claude names are **not** tiers and are deliberately left alone: `best` (pick the best model
available) and `opusplan` (switch model by phase). They depend on the release *and* the settings, so
no single id expresses them — pinning them would change what they mean rather than fix anything. Neo
does not use them. On Codex they are still dropped rather than forwarded, because neither is an
OpenAI model.

**Resolution order**, in `profileDeps` (`src/engine/worker-profile.ts`) — the one place this happens:

1. a model the call site set on its `RunDeps`, else
2. the path's `workers.<path>.model`, else
3. `models.default`,

then the winner is expanded through `models.aliases`. An unset or blank value falls to
`models.default`. An id the alias map does not recognise is sent **as written**: the SDK decides
whether an id is real and reports an unknown one as `model_not_found`, whereas quietly substituting
the default would hide a typo.

This applies to all eight launch paths including **dispatch**, which reaches `profileDeps` through
`DispatchDeps.models` (`src/engine/dispatch.ts`). A caller that builds `DispatchDeps` by hand and
omits `models` gets an unpinned worker, so thread `models: cfg.models` alongside `workers` and
`providers` — `tests/dispatch.test.ts` asserts the pin on a real dispatch launch to keep that honest.

`[1m]` is the 1M-context tag. It is valid on any canonical id and the SDK strips it from the model it
reports back. The default carries it because that is the context size operator workers already run
on; the cheap tiers stay plain, where 1M is cost with no benefit.

**Codex (`providers.ownWork: "codex"`) gets no Claude pin.** These are Claude ids, so injecting one
into a Codex run would only be dropped downstream as a foreign model, leaving the Codex default to
apply invisibly. On Codex the model still comes from `workers.<path>.model`, and the SDK
compatibility table maps a Claude tier to a reasoning effort — see the Codex table below.

**Upgrading a tier** is a `config.json` edit plus a daemon reload. That is the point: before this
existed, no key set a model anywhere, so every worker silently took whatever the subscription
defaulted to — a cost and capability change with no config edit and no record (ADR-0005).

## Worker tool output (`workerToolOutput`)

Default: `{ "enabled": true, "maxChars": 8000, "testSuccessLines": false, "artifactDir": ".neo/scratch/tool-results" }`.
`maxChars` must be an integer from 4,000 to 128,000. Malformed flags, limits or traversal paths
are rejected at configuration load. Relative artifact paths resolve inside each worker's actual
working directory, including a side/replay worktree; an external root does not authorize writing
or reading beyond the existing project fence.

Enabled Claude queries receive native `settings.bashOutputMaxChars` and a `PostToolUse` adapter
for Bash, PowerShell and MCP text results. Before returning a bounded excerpt to the model, the
adapter saves the complete result with its metadata as a private local JSON artifact and adds
its path and SHA-256. Directories are 0700 and files 0600; artifacts are retained, not automatically
deleted. The exact artifact directory is locally excluded from Git so private output does not
become product changes, block clean checkpoints, or enter a normal `git add -A`. Existing excludes
are preserved. This local exclusion is distinct from changing a tracked `.gitignore` or a safety
filter. A failed safe artifact write leaves the original SDK output intact. Reads of the saved
artifact and native SDK file-backed receipts remain intact.

For unambiguous governor-approved `bun test` commands, `testSuccessLines: false` adds Bun's native
`--only-failures`, preserving summaries, failures, exit status, other arguments and process markers.
Ambiguous shell code and permission escalation decisions retain their original command. Set
`testSuccessLines: true` to keep normal Bun reporting, or `enabled: false` to omit both the native
cap and replacement hook and restore original reporting. Existing SDK defaults can still apply.
Policy reaches project, company, loop, dispatch and governed Claude fallback queries; native Codex
is unchanged. An explicit per-call policy overrides the loaded configuration.

The native cap covers successful shell output. `PostToolUseFailure` has no replacement-output
field in the installed SDK; failed-tool events that reach only that hook cannot be claimed as
trimmed. Callback tests prove replacement when an SDK `PostToolUse` result is delivered, including
failure metadata, helper calls and background receipts. A live failed/background/helper SDK probe
has not been run. Activation requires the operator's later `/reload`; existing sessions retain
their installed query settings/hooks until relaunched. No token savings are measured by these tests.

### Reads that stay small (`workerToolOutput.reads`, plan v2 2.8)

Default: absent, read as `{ "enabled": false, "maxWholeFileBytes": 20000, "unchanged": true, "searchHint": true }`
(today's behaviour). With `workerToolOutput.reads.enabled: true`, every Claude query gets one read watch
(`src/engine/read-guard.ts`), used by the governor's PreToolUse hook on calls the governor allowed:

- A Read with no `offset` and no `limit` of a text file above `maxWholeFileBytes` (2,000 to 10,000,000) is refused.
  The refusal carries an outline (declaration and heading lines with their numbers, at most 80) and asks for a
  line range. Only a source or doc file (`.ts`, `.go`, `.py`, `.md` and similar) inside the project folder, with no
  secret-like name (`secret`, `token`, `key`, `.env`, `.pem`), gets the outline; any other file gets the size-only
  answer, so the outline never shows a line a settings rule or guard hook would have refused. Images, PDFs (`pages`),
  notebooks and missing files are never refused. The refusals are error results; the check-failure watch
  (`noProgress`) counts only check commands, so they do not trip it.
- With `unchanged: true`, a second Read of the same file and range by the same agent (main thread or one helper),
  with the same size and modification time, is refused once with "unchanged since your last read". The next
  identical Read runs, and a compaction clears the record, so a worker that lost the earlier result can read again.
- With `searchHint: true`, a Bash command that starts with `grep`, `rg`, `find` or `ls` (not fed by a pipe) gets a
  hint to use Grep, Glob or codebase-memory. The call still runs.

A wrong type or limit is rejected at configuration load, like the rest of `workerToolOutput`. An error inside the
watch is no opinion: the call runs. Not measured live yet. Restart-gated.

## Worker context (`workerContext`)

Claude queries use `{ "defaultTokens": 200000, "bigTokens": 1000000, "plannerTokens": 200000 }`.
`defaultTokens` is always 200,000. `bigTokens` and `plannerTokens` accept 200,000 or
1,000,000; invalid explicit values or malformed section shapes fall back to 200,000. Only a trusted explicit big order
may use `bigTokens`; an unknown size or a workflow's legacy fallback to big stays at 200k.
Set `bigTokens` to 200,000 to restrict every query. This policy also applies to a governed
Claude fallback from Codex; native Codex context and reasoning policy are unchanged.

The actual query environment sets `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` for ordinary work and
`0` for authorized 1M work, after ambient/profile environment and authentication merging.
It overrides `workerEnv` for this key; global Claude settings are never edited. The plain
Opus pin no longer carries a default `[1m]` suffix. Explicit tagged models are retained on
permitted 1M runs and stripped on 200k runs. Native Opus/Sonnet 5.5 need the environment
control even without the suffix.

Planner `autoCompactWindow` defaults to 200k and is bounded by the containing query's
capability. A configured 1M planner inside an ordinary query receives 200k. All other helpers,
including implementers, custom agents and frontend/backend teams, receive at most a 200k
target even inside a big query. Existing smaller positive helper caps still win. Missing helper
effort is explicit `high` (`max` for a directly supplied planner); configured effort takes precedence.
Helpers have no independent environment capable of lifting a parent restriction.

Actual SDK-reported windows are persisted per SDK session in existing ledger metadata.
Context readers never borrow another session's model-global window, even when canonical
model IDs match. Explicit `contextPolicy.windowTokensByModel` overrides retain precedence;
an unreported session window stays unknown rather than becoming a fabricated SDK fact.
The first-turn checkpoint may use the applied query's launch budget until an observed SDK
window arrives. Trusted launch provenance is stored separately from SDK facts. A warm handoff
in that same SDK session inherits an authorized big capability so it can save a note from
contexts above 200k; an unknown provenance never grants 1M. Fresh ordinary work returns to
200k. Existing sessions created before this policy have no trusted provenance; save their warm
notes using the previous build before any separately approved rollout. No restart is authorized
by this configuration documentation. Rollout also requires the size-transition guard in
Step 3: a big session already above 200k must save its warm note before an ordinary query
reduces its capability, even if the earlier ratio gate would keep that session.

## Worker profiles (`workers`)

Each launch path — `company`, `project`, `dispatch`, `loop`, `judge`, `ingress`,
`handoff`, `secretary`, `consult`, `review`, `tester`, `review-vote` — accepts `{ model?, effort?, bySize?, skills?,
maxTurns? }`. `bySize` accepts `quick`, `standard`, and `big` objects with optional `model`
and `effort`. Models must be nonblank strings; effort accepts `low`, `medium`, `high`,
`xhigh`, or `max`. Invalid cost fields are dropped independently without discarding other
profile controls. Unrelated W4 fields keep their validated merge behavior.

`skills` absent = every discovered skill (`"all"`). A non-empty list shows the model only those
skills plus the worker folder's own `.claude/skills/` (added at launch, ADR-0112); `[]` turns
skills off. Restart-gated.

`profileDeps(cfg, path, base)` resolves each Claude cost field independently, in this order:
explicit caller field, configured `bySize` field, configured path field, shipped size default,
then shipped role/model default. Shipped cost defaults are immutable resolver fallbacks;
they are never materialized into configured path objects. Thus a model-only override keeps
the selected size's effort, and an effort-only override keeps its selected model.

| Role / size | Shipped model | Shipped effort |
| --- | --- | --- |
| Quick dispatch / project / loop | Sonnet | medium |
| Standard dispatch / project / loop | Sonnet | high |
| Big dispatch / project / loop | Opus | high |
| Planner / final planner review | configured planner, Opus by default | max |
| Fresh verification review | Opus | high |
| Tester / review vote pass | Sonnet | high |
| Company / ingress | existing configured model policy | low |
| Judge / handoff / secretary / consult / unsized work | existing configured model policy | high |
| Implementer | configured implementer, Sonnet by default | medium |

Unknown size retains the existing model policy and a 200k capability. Helpers retain the
context targets documented above. Every Claude query states effort explicitly, including
direct calls that bypass path profiles (default `high`), so ambient effort cannot silently
restore `xhigh`. Explicit valid caller/configured `xhigh` remains supported.

Native Codex model/reasoning defaults and provider filtering are unchanged. Claude size
model defaults and `bySize` apply on governed Claude routes. Choices are fixed for one query;
size escalation and capability downgrade use the existing safe continuation boundary.

**Known defect (found 2026-12-24, not fixed).** When a run asks for Codex and the engine routes it to
Claude, `governedClaudeModel` keeps only ids that start with `claude-`. A tier alias, which is the
default since commit `488ed991`, fails that test, so such a run gets `opus` even when its size or role
selects `sonnet` or `haiku`.

`consult` is the read-only run that answers a `project_notes ask` (ADR-0050 §6). Its profile sets
only the model/effort/skills (the empty default takes `models.default`). The path itself always
denies `Write`, `Edit`, `NotebookEdit`, `Bash`, `Task`, `Agent`, `KillShell`, `SlashCommand` and the
mutating codebase-memory tools (`delete_project`, `index_repository`, `manage_adr`, `ingest_traces`),
keeps the project fence, and gets a `neo` server with only `tools_for` (and `history_search` when history is on) — no
codebase-memory server (the governor escalates foreign MCP tools and a consult denies every
escalation). It resumes a session only to fork it, and only on the Claude SDK; a Codex or unknown-SDK
target gets a fresh consult. Its cost is noted on the budget meter. Its turn cap is
`notes.questions.consultMaxTurns`, and, when `dispatchStallMs` is set (default off), it is bounded by it: a consult with no
activity for that long ends as "no answer: stall" and frees its slot.

### Economy mode (opt-in, measured)

Eligible paths only (their output is not project work product): `handoff`, `judge`, `ingress`.
Example: `"workers": { "handoff": { "model": "haiku", "effort": "low" }, "judge": { "model": "haiku", "effort": "low" } }`.
(`"haiku"` is the newest Haiku unless `models.aliases.haiku` pins an id — see "Worker models" above.)
`CLAUDE_CODE_SUBAGENT_MODEL` is the same trade for subagents inside workers — set it only after
reading the guardrail. Guardrail: watch ledger loop `goal-met` rate, iterations-to-green, and
whether resumed sessions recover from handoff notes without re-asking, for two weeks; any
regression → remove the override (a config flip). ADR-0108 supersedes the historical ban on
Sonnet leads for quick/standard code-writing work; their shipped model/effort policy is the table
above. Big work retains strong planning and independent final review. The existing helper workflow
uses the configured `implementer` (Sonnet by default). Do not use `CLAUDE_CODE_SUBAGENT_MODEL` to
implement this policy: it can move the `planner` off Opus too.

## Worker SDK provider

### Claude subscription and API credits

Claude has two explicit authentication modes:

- `/sdk claude` — subscription, the default.
- `/sdk claude-api` — API credits (aliases: `claude-credits`, `credits`).
- `/sdk codex` — existing Codex path.

The console's Worker SDK selector exposes the same three choices in English and Arabic. The choice is
persisted in the existing `worker_sdk_provider` ledger key. Both Claude choices keep the provider
`subscription` internally because they use the same SDK, governor, tools and customer firewall.
Running sessions finish accepted work and drain before reopening in the chosen mode. A Claude session's
captured billing mode remains unchanged while it drains. The sidebar reports sessions still switching.

Optional configuration (values are non-secret; every field has a default):

```json
{ "claudeAuth": { "mode": "subscription", "apiKeyEnv": "NEO_CLAUDE_API_KEY" } }
```

Put the Console API key in the named environment variable on the engine host, or its protected `.env`
file, then apply it through the operator-approved runtime update process. No value goes in `config.json`.
The linked Console organization must hold the plan's API credits. The SDK selector verifies that the
key is configured before saving API mode. An API run without the key fails before launching the SDK;
it never uses subscription credentials instead. A persisted API selection also fails if the key is removed.

Subscription runs clear API/bearer credentials and cloud-provider selectors, disable `apiKeyHelper`,
and select `forceLoginMethod: "claudeai"`; an existing Claude subscription login or OAuth token is required.
API runs inject the dedicated key as `ANTHROPIC_API_KEY`, clear OAuth/bearer credentials and cloud
selectors, and select `forceLoginMethod: "console"`. Both use the native Anthropic endpoint.
The SDK's reported `apiKeySource` is checked at startup; a reported mismatch interrupts the run.
The engine environment is not mutated. Actual keys go only in the worker environment, never SDK
settings JSON or recorded auth events. Helpers share their parent run's authentication mode.

API mode uses the organization's **API balance**: included monthly credits are used first, then any
existing purchased balance or Console auto-reload settings apply. Neo does not enable paid top-ups,
claim to know the remaining free grant, or automatically switch to subscription when the API refuses a run.
Use the Console's balance and billing controls to limit spending. Existing Neo background budget guards
continue to apply; this feature adds no new credit accounting or exception to the customer firewall.

Source: [Anthropic monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans),
[Claude authentication precedence](https://code.claude.com/docs/en/authentication#authentication-precedence).

By default Neo runs operator work through the Claude Agent SDK:

```json
{ "providers": { "ownWork": "subscription", "customerWork": "gemini" } }
```

Set `ownWork` to `"codex"` to run operator workers through the OpenAI Codex SDK instead:

```json
{ "providers": { "ownWork": "codex", "customerWork": "gemini" } }
```

At runtime, `/sdk claude`, `/sdk codex`, and the console SDK control save the operator choice in the ledger, taking precedence over the config default on restart. New work uses the selection. Existing operator sessions finish their accepted work before closing and reopen on the selected SDK; the console shows sessions still switching. Loop iterations re-read the selection and start a fresh thread when it changes. Customer-direct routing remains separate. Customer-tainted inbox drafting is unavailable on Codex because its adapter cannot guarantee a zero-tool run; Neo reports the limitation and leaves the inbox item unchanged.

The runner wrapper keeps the engine-facing API the same (`runOrder` / `startOrder`), including live
follow-ups and resume. The Claude adapter keeps Neo's existing `canUseTool` governor and in-process
MCP servers. The Codex adapter uses Codex SDK threads with `workingDirectory`, `sandboxMode`,
`approvalPolicy`, model, and reasoning-effort controls; it streams Codex JSON events into Neo's
message/activity/event hooks. Compatibility is table-driven in `src/engine/model-resolver.ts`:

| Run/profile setting | `subscription` (Claude Agent SDK) | `codex` (OpenAI Codex SDK) |
| --- | --- | --- |
| `model` | A tier alias (`haiku`, `sonnet`, `opus`, `fable`) resolves to `models.aliases` (by default the SDK family alias itself); a full model id is forwarded unchanged. | Provider-native model IDs pass through. A Claude tier — alias **or** pinned id — maps to Codex default model plus effort (`haiku`→`low`, `sonnet`→`medium`, `fable`→`medium`, `opus`→`high`). |
| `effort` | Forwarded to the Claude adapter. | Forwarded as Codex reasoning effort (`max` becomes Codex `xhigh`). |
| `skills` / `maxTurns` | Forwarded to Claude Code. | Dropped from worker profiles and omitted from Codex launch config; direct `RunDeps` usage records `worker_compat_warning`. |
| `agents` / dispatch team mode | Forwarded to Claude Code; team dispatch adds the lead-agent preamble. | The native Codex planner role is available when configured below. Claude-style `agents` definitions and Neo's team-dispatch translation remain unsupported and are reported. |
| `mcpServers` | In-process MCP servers attach to the Claude SDK. | Registered Neo-owned servers attach through an authenticated loopback bridge scoped to the run. Ambient and other external servers are disabled and reported unavailable. |
| `disallowedTools` | Forwarded to Claude Code/governor. | The standard read-only deny-list (`Write`, `Edit`, `NotebookEdit`, `Bash`) selects a native Codex profile extending `:read-only`; its network policy remains independent. Other tool deny-lists record `worker_compat_warning`. |
| `workerEnv` | Merged over `process.env` unchanged. | `CLAUDE_*`, `ANTHROPIC_*`, and `MAX_MCP_OUTPUT_TOKENS` are filtered before launch; other keys such as `CODEX_API_KEY` stay available. |

Worker profile `model` values are resolved at the SDK boundary. Provider-native model IDs pass
through unchanged, but a Claude tier does not leak into Codex: `haiku` maps to Codex default model +
`low` effort, `sonnet` and `fable` to default model + `medium` effort, and `opus` to default model +
`high` effort. The tier is matched as a substring, so the pinned ids behave identically to the bare
aliases (`claude-sonnet-5-5` → `medium`, `claude-opus-5-5` → `high`). A Claude id with no tier
word in it is dropped with no effort set, because no effort can be inferred from it. An explicit
`effort` in the worker profile wins over the tier-derived effort.

Set `NEO_CODEX_MODEL` in the environment or `workerEnv` to a model supported by your Codex account when its configured default is unavailable. Explicit provider-native worker models take precedence. With no override, Codex uses its own configured default.

For separate Codex planning and implementation models, set `workerEnv.NEO_CODEX_MODEL` to the
worker model and `workerEnv.NEO_CODEX_PLANNER_MODEL` to the planner model. Optional
`workerEnv.NEO_CODEX_PLANNER_EFFORT` accepts `minimal`, `low`, `medium`, `high` or `xhigh` (default
`high`). `workerEnv.NEO_CODEX_EFFORT` sets a default worker effort using the same values; an explicit
worker-profile effort wins. Project, dispatch and loop workers receive a native `planner` role on each turn; company,
consult, judge and ingress paths do not. The worker is instructed to delegate substantial planning
and final review, and the SDK decides when to invoke it. An unset planner model disables the role.
Both models must be available to the signed-in Codex account. This is separate from Claude's
`planner` setting. Codex's sandbox and Neo-owned MCP bridge remain in effect; it does not add
Claude's per-tool governor or enable external MCP servers.

Codex SDK auth is handled by Codex itself: use your local Codex login or provide `CODEX_API_KEY` in
the process environment. Neo does not read or store that key directly.

## Context sweet spot (ADR-0021)

Neo keeps each session's context in a sweet spot. It hands a session off only at a **task
boundary** (the session settled after a task, or is about to resume for a new one) or at a **safe
checkpoint** mid-task (a commit just succeeded or a plan step was marked done, and the tree is
clean). A number crossing a line never interrupts work by itself.

| Field | Default | Meaning |
| --- | --- | --- |
| `sweetSpotPct` | `0.4` | Above this occupancy, hand off at the next task boundary. Was `handoffPct` (0.65); a legacy `handoffPct` in config.json is still read as `sweetSpotPct`. |
| `checkpointPct` | `0.6` | Above this, also hand off at the next safe checkpoint, mid-task. Set it to `1` or more to disable ratio-based mid-task checkpoints; the absolute token checkpoint remains independent. |
| `checkpointTokens` | `200000` | At a resume, settled boundary or safe checkpoint, measured input-side context at or above this count requests a handoff. Finite non-negative integer; malformed values use `200000`. Set `0` to disable only the absolute trigger. Earlier ratio/emergency/stale rules retain precedence; an unknown capacity does not invalidate an actual token count. |
| `emergencyPct` | `0.9` | The last resort. Hand off even with uncommitted work; at a cold resume, clear and alert. |
| `handoffNoteMaxChars` | `20000` | Max characters of the handoff note put into the next session's first brief. |
| `handoffOrientationMaxSteps` | `70` | A resumed session that reaches its first edit or commit within this many model calls counts as a clean resume. |

The defaults come from 31,585 Opus turns (2026-07-08 → 2026-10-06). Quality (tool-error rate) is
flat to ~65%. Cost per turn grows with occupancy: the 19% of turns above 40% read 41% of all cache
tokens. The SDK auto-compacts at ~97%. The handoff never runs with uncommitted work, except in the
emergency band. Every handoff, clear, deferral and resume is a `context_events` row with its reason,
shown in `/status` and in the console's Recent tab. Absolute checkpoints require a verified clean boundary, no owned helper work, and a complete durable continuity note before the SDK resume ID is cleared. A failed safety read or note write retains the session for recovery. Completed clean loop iterations may instead reread their existing standing brief in a fresh session.

## Context policy: learned cache TTL + per-model window

Three `contextPolicy` fields (`ContextPolicyCfg` in `src/engine/context-policy.ts`) gate the
LEARNED cache-TTL resume rule: a resume idle past the *effective* cache TTL (derived from real
per-resume cache-hit observations in the ledger's `cache_observations` table via
`effectiveCacheTtlMs`) on a transcript at/above `staleResumePct` occupancy triggers a handoff
instead of a cold, unwarmed-cache resume.

| Field | Category | Default | Meaning |
| --- | --- | --- | --- |
| `staleResumePct` | ratio | `0.35` | Occupancy above which a stale-past-TTL resume triggers handoff instead of keep. |
| `cacheTtlFallbackMs` | provider-fact fallback | `3600000` (1h) | The provider-documented prompt-cache TTL, used until enough real observations exist to derive a learned TTL. |
| `cacheTtlMinObservations` | operator choice | `5` | Minimum `(gapMs, hit)` observations required before the learned TTL is trusted over the fallback. |
| `cacheObsWindow` | operator choice | `50` | Rolling sample size for the learned-TTL window — how many of the most recent `(gapMs, hit)` observations the learner keeps. |

`contextPolicy.windowTokensByModel` (optional, `Record<string, number>`, unset by default) is an
operator-choice override of a model's context window, keyed by the model id the transcripts report
(`claude-opus-5-5`, never the `[1m]`-tagged pin). You normally leave it unset: the SDK reports each
model's real window on every completed turn and the ledger keeps the newest one per model
(`model_windows`, ADR-0013). The window for a measurement is the override, then the SDK-reported
window, then 200k for a model the SDK has not reported yet. On that 200k guess a gate never
clears a session (it hands off instead), and the console shows no ctx%. The same windows reach every place that
measures context: `dispatch`'s gate, `pipeline`'s pre- and post-resume gates, the loop-resume gate,
`runHandoff`'s re-measurement, the web console and `/status` ctx%.

## Governor (`governor`) — ADR-0012

```json
{ "governor": { "outOfFolderWrites": "allow", "approvalRemindMs": 1800000, "approvalTimeoutMs": 7200000 } }
```

| Key | Default | Meaning |
|---|---|---|
| `outOfFolderWrites` | `"allow"` | Write/Edit/NotebookEdit outside the session's project folder. `"allow"` = no approval (operator order, 2026-10-06). `"ask"` = a fence escalation the operator must tap (ADR-0011). Any other value acts as `"ask"`. Own work only, loops included. Customer-sourced work and the ingress path always ask. Tainted briefs have no tools at all. |
| `approvalRemindMs` | `1800000` (30m) | While an approval is pending, re-post a reminder to the Decisions surface this often. `0` = no reminders. |
| `approvalTimeoutMs` | `7200000` (2h) | Deny an approval nobody answered after this long. The worker gets the deny, the operator gets an alert, and the ledger records `approval_timeout`. `0` = wait for the operator forever. |
| `instructionFiles` | `{ enabled: true, names: ["CLAUDE.md","CLAUDE.local.md","AGENTS.md","AGENTS.override.md","MEMORY.md",".mcp.json"], dirs: [".claude",".codex",".agents"], projectDirs: ["memory"], files: ["~/.claude.json","/etc/claude-code"], previewChars: 600, skillDirs: [".claude/skills",".claude/plugins"], check: { enabled: true, maxFiles: 200, maxFileBytes: 1048576, claudeEntries: ["settings.json","settings.local.json","CLAUDE.md","rules","agents","commands","skills","hooks"], itemHours: 72, maxListed: 5000 } }` | Instruction and memory files are write-protected on autonomous paths (ADR-0094, narrows ADR-0012). `names` = file names anywhere; `dirs` = any path segment; `projectDirs` = directly under the project folder; `files` = exact absolute paths (`~/` = home) and everything below them (`~/.claude.json`, the managed settings and MCP files), protected by the rule but not hashed by the check. A move, removal, link or download over a protected file or folder, a glob that expands to one, `find -exec`/`xargs` writers, and git commands that rewrite the whole tree (branch switch, `checkout -- .`, `stash`, `clean -f`) in a folder with such files count as writes. On a guarded run every escalation is fenced (trust never approves it). A background dispatch the engine started asks the operator (an approval card with a preview of `previewChars`); loops, customer work and the engine's helper runs are denied. The operator's own sessions and dispatches are unchanged. `check` is the end-of-run look at these files (`maxFiles`, `maxFileBytes`, `claudeEntries` under `.claude/`, `itemHours` = how long a change stays an attention item, `maxListed` = the most directory entries the check walks per folder tree). The check never opens a special file: a symlink is hashed by its link text (plus its target's content when that is a regular file), and a file is read through a non-blocking open of at most `maxFileBytes`. Settings, hooks, MCP and Codex config, CLAUDE.md, AGENTS.md and the memory index are hashed first; the rest is cut by `maxFiles` in a fixed order. When a cap, the walk limit or a failed `git ls-files` cuts the list the event says `truncated`, and only files seen in both snapshots are compared (no false "removed"). A run with Claude Code auto-memory off does not hash the operator's memory folder. An event records `overlap` (other runs live in the same folder) and `startedAt`; overlapping events for one path make one item, and an overlapped item is `normal`, not `high`. `skillDirs` (plan v2 S.4, ADR-0094 amendment): relative folder pairs; a write under one of them, anywhere (a project's `.claude/skills`, `~/.claude/skills`, `~/.claude/plugins`), an unpack into one (`git clone`, `unzip -d`, `tar -x -C`, `wget -P`, `curl -O`) or an installer command (`claude plugin install`, `claude plugin marketplace add`, `skills add` through `npx`/`bunx`/`pnpm dlx`/`npm exec`) is a skill or plugin install: a fenced escalation (an operator card that trust never approves) on EVERY run, the operator's own sessions included. Reading or running an installed skill is not an install. `[]` turns only this rule off. The mode table is code, not config. `enabled: false` turns the rule, the install rule and the check off. A bad value keeps its default. |

Per-key merge: setting one key keeps the defaults of the others. Restart-gated, like all config.

## Toolchain updates (`updates`) — ADR-0009

Neo keeps its own toolchain current: the worker Agent SDK pin, the Claude Code plugins, and the MCP
servers workers launch. It is a deterministic engine job, not a loop (no AI worker, no budget). The
daemon checks on its heartbeat whether a run is due. **It never restarts the daemon.** The ledger
holds every result (`update_result`, `update_run` events), so a restart neither skips nor repeats a
day.

| Key | Default | Meaning |
|---|---|---|
| `updates.enabled` | `true` | Run the scheduled check. `/updates run` works either way. |
| `updates.everyMs` | `86400000` (24 h) | Interval between scheduled checks. |
| `updates.autoApply` | `{ "sdk": true, "plugins": true, "mcp": true }` | Per category: apply what is newer, or only report it as `available`. Merged per key. |
| `updates.timeouts` | `{ gitMs: 120000, installMs: 300000, tscMs: 600000, testMs: 1200000, mcpQueryMs: 60000, mcpInstallMs: 300000, mcpPullMs: 600000, pluginListMs: 60000, pluginMarketplaceMs: 300000, pluginUpdateMs: 300000, pluginVerifyMs: 120000, execMs: 60000, fetchMs: 30000, downloadMs: 600000 }` | Engine guards on the updater's own git, install, build, test, plugin, MCP, fetch and download calls (`execMs` is the default of a call with no bound of its own). `0` = no bound; a bad value keeps the default. Applied once at start; restart-gated. |
| `updates.holdBreaking` | `true` | A release whose notes say breaking / incompatible / migration / rebuild / removed is **held** until `/updates apply <item>`. |
| `updates.retryDeferredMs` | `1800000` (30 min) | Plugin and MCP changes wait while a session is running (`deferred`). The retry runs this soon after, once no session runs. |
| `updates.baseBranch` | `"main"` | The branch a green SDK bump fast-forwards (local only, never pushed). Explicit configuration overrides remain supported. |
| `updates.verifyTimeoutMs` | `60000` | Time an updated MCP server gets to answer `initialize` + `tools/list`. A failed probe rolls it back. |
| `updates.npmGlobals` | `{ "playwright-mcp": "@playwright/mcp" }` | MCP launch command → the global npm package that installs it. Merged per key. |
| `updates.codebaseMemory` | `{ "repo": "DeusData/codebase-memory-mcp", "asset": "codebase-memory-mcp-linux-amd64.tar.gz" }` | Where the `codebase-memory-mcp` binary (`CODEBASE_MEMORY_BIN`) is released. The download is checked against the release `checksums.txt`; the old binary is kept as `<bin>.bak`. |

What each category does:

- **sdk** — bumps the exact `@anthropic-ai/claude-agent-sdk` pin on a branch in its own git worktree,
  runs `bunx tsc --noEmit` and `bun test`, and fast-forwards `baseBranch` only when both are green.
  The live checkout and its `node_modules` are not touched: run `bun install` at the restart.
- **plugins** — `claude plugin update` for each enabled user-scope plugin, then validates it. A
  failed check restores the old entry in `installed_plugins.json`.
- **mcp** — applies only what Neo owns: npm-global servers, the codebase-memory binary, and untagged
  docker images. A floating `npx` server or a remote server resolves at launch. A version pinned in
  another project's tracked `.mcp.json` is **report only** (change it in that project).

A scheduled run reports to the Decisions channel only when something is new. The same hold every
day stays quiet; `/updates` still shows it. Commands: `/updates` (status) · `/updates run` (check
now) · `/updates apply <item>` (apply one item, held or not) · `/updates rollback <item>`.

## Errors and engine health (`faults`, `health`) — ADR-0010

One error never stops the engine. Each unit of work (a session turn, a Telegram update, a web
request, a loop start, a heartbeat step) catches its own failure. An error that no unit handled is
an **engine fault**. The engine logs it with its stack and context, records an `engine_fault` event
(`/events engine_fault`), sends one alert to the Decisions channel, and queues a note for the
company to investigate. Then the engine continues. Only a failure **at startup** exits the process
(the ledger does not open, the web port does not bind). The supervisor then restarts it.

| Key | Default | Meaning |
|---|---|---|
| `faults.dedupeMs` | `900000` (15 min) | A fault with the same signature (component + first line of the message) in this window is counted, not sent again. The next alert says how many repeats there were. |
| `faults.maxAlertsPerHour` | `6` | Distinct fault alerts per rolling hour. More faults are logged and recorded only. |
| `faults.companyHandoff` | `true` | Queue each deduplicated fault for the company (as project `neo-engine`). The company gets it with its next delivery; a fault never wakes it. |
| `faults.maxHandoffsPerHour` | `3` | Company handoffs per rolling hour. More are logged and recorded only. Fault signatures ignore digits, so one cause with a changing number (a 429's `retry_after`) is one fault. Together these stop a loop where the company's own reply fails and becomes the next fault. |
| `health.everyMs` | `60000` | How often the daemon samples its health. `0` turns the check off. |
| `health.lagWarnMs` | `2000` | Event-loop lag (how late the sample timer fired) above which the engine is degraded. |
| `health.rssWarnMb` | `2048` | Resident memory (MB) above which the engine is degraded. |
| `health.lagSustainSamples` | `3` | Lag samples over the limit in a row before the first "degraded" alert. A lone late timer sends nothing. |
| `health.lagRecoverSamples` | `3` | Lag samples under the limit in a row before the "recovered" message. |
| `health.lagAlertCooldownMs` | `1800000` (30 min) | At most one lag "degraded" alert (or digest) per this window. Spikes held back are counted and folded into the next message ("lag spiked 37× in 30m, max 27s"). `0` = no cooldown. |
| `health.lagDigestSpikes` | `10` | This many unsent spikes inside one window send one digest even if no spike lasted. `0` = no digest. |
| `sqliteBusyTimeoutMs` | `5000` | How long a SQLite store waits on a locked database before the write fails. All stores open in WAL mode. |

The health check reports a metric once when it crosses its limit and once when it recovers. It
also does a `SELECT 1` on the ledger and reports when the ledger cannot be read.

Telegram handles updates one at a time. A handler that must wait for a later update (the inbox
send waits for an Allow/Deny press) runs that wait detached, so the press can arrive. An approval
whose message cannot be posted is denied at once, so a worker never waits for a button nobody sees.

## Memory system (`memory`) — retired

Neo memory Phase 2 (the frozen snapshot, the `memory` and `memory_log`/`memory_search` tools, the daily log, the
`memory-dream` loop and the flush sentence) is removed (ADR-0100). Auto-memory is the one project memory; see the
next section. A `memory` section in `config.json` is ignored and named in one alert at boot.

## Auto-memory (`autoMemory`) and corrections (`corrections`) — ADR-0100

`readAutoMemoryCfg` and `readCorrectionsCfg` (`src/engine/learn-cfg.ts`) read the sections, key by key: a value of the
right type and range is kept, any other value keeps its default. `0` means "no limit" where a default says so.

| Key | Default | Purpose |
| --- | --- | --- |
| `autoMemory.indexMaxLines` / `indexMaxBytes` | `200` / `25000` | The CLI's load limit for `MEMORY.md`: a line past either limit is not loaded. Checked against the bundled CLI of SDK 0.3.316 (CLI 2.1.316): it holds `200` lines and `25000` bytes. |
| `autoMemory.nearRatio` | `0.9` | `near` when lines or bytes reach this share of their limit. |
| `autoMemory.health` | `true` | The near/over load limit attention items. |
| `autoMemory.showChars` | `2000` | Display size of a note in `/memory`. |
| `autoMemory.trashDir` | `data/memory-trash` | Where removed notes go (a relative path, no `..`). |
| `autoMemory.correctionsHeading` | `Operator corrections` | The index heading `/correct` writes under. |
| `autoMemory.tidy` | `{ cron: "", keepTypes: ["feedback", "user"], maxNoteChanges: 0, maxTokens: 300000, proposalDir: "data/proposals", keepDays: 90 }` | Memory tidy. `cron` `""` = only `/memory tidy` and the item's tap. `keepTypes` (of `user`, `feedback`, `project`, `reference`) are never removed or rewritten. `maxNoteChanges: 0` = no limit. |
| `corrections` | `{ record: true, followUpWindowMs: 0, minRepeats: 2, lookbackDays: 30, rejectCooldownDays: 30, maxProposalsPerRun: 0, textMaxChars: 600, ruleMaxChars: 600, kinds: ["rule_line", "check", "policy_rule"], verifyChecks: true, review: { cron: "0 9 * * 1", maxTokens: 200000 } }` | Recording and the `corrections-review` loop (disabled until `/loop corrections-review on`). `followUpWindowMs: 0` = the follow-up window is off. `maxProposalsPerRun: 0` = no limit. |

**Retired:** every `memory.*` key (Neo memory Phase 2, ADR-0100). The engine ignores them and sends one alert at boot
that names them (`Config.retiredMemoryKeys`).

## Learning (`learn`) — ADR-0119 (plan v2 track L)

`readLearnCfg` (`src/engine/learn-cfg.ts`) reads the section key by key; a bad value keeps its default. Every default
keeps today's behaviour: nothing is drafted, gated, loaded or reviewed until a switch is turned on.

| Key | Default | Purpose |
| --- | --- | --- |
| `learn.skills.propose` | `false` | L.1: after a verified order, a fresh drafter run (zero tools) writes a skill draft. The engine checks and writes it; customer and replayed orders never qualify. |
| `learn.skills.minApiCalls` | `40` | A todo qualifies only when its orders booked more model API calls than this (`spend.api_calls`). |
| `learn.skills.lookbackHours` | `24` | How far back the tick looks for verified orders. |
| `learn.skills.model` | `sonnet` | The drafter model (an alias resolves through `models`). |
| `learn.skills.summaryChars` / `draftMaxChars` | `12000` / `8000` | What the drafter sees; the largest draft the engine accepts. |
| `learn.skills.maxPerTick` | `1` | Drafts per heartbeat pass; `0` = no limit. |
| `learn.skills.dir` | `.neo/skills/proposed` | Where drafts go, relative to the project (kept out of git by the local exclude). |
| `learn.skills.gate` | `off` | L.2, the golden gate: `observe` records what it would do (`skill_gate_observed`) and starts no batch; `on` runs the project's golden entries without and with the draft (candidate `skill:<project>:<slug>`), under the golden pace and token caps, then promotes or deletes. Won = the same or a higher pass rate AND fewer tokens per verified order. |
| `learn.skills.batchRetryHours` / `maxBatches` | `24` / `3` | A draft's trial batch is not started again within this many hours; after `maxBatches` batches with no result the draft ends `unproven` (kept, never promoted). |
| `learn.skills.liveDir` | `.claude/skills` | Where a won one-project skill goes live (not committed; kept out of git by the local exclude). A shared skill (`scope: shared`) raises one card; Neo never writes `~/.claude`. |
| `learn.operatorModel.file` | `""` | L.4: the operator profile file under the engine folder (e.g. `data/operator-profile.md`). `""` = off: no block, today's prompts. On: the company session and the dispatch preamble get it on a fresh start of own work (never customer work or a replay). Each line: `- <text> (source: correction:<id> \| decision:<id> \| file:<path>, YYYY-MM-DD)`. |
| `learn.operatorModel.maxLines` / `maxBytes` | `40` / `1500` | The most of the file a prompt gets (its own ceiling, beside the brief ceilings). The file may never be `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` or under `.claude/`. |
| `learn.operatorModel.checkEveryDays` | `30` | The check against facts runs at most this often: it drops lines whose source is gone, rejected, dismissed or no longer in its file, then adds the typed corrections and the dated `(operator, YYYY-MM-DD)` lines of the instruction files. |
| `learn.operatorModel.staleDays` | `0` | A line older than this is dropped by the check; `0` = no age limit. |
| `learn.operatorModel.instructionFiles` | `["~/.claude/CLAUDE.md", "CLAUDE.md"]` | Read only, never written: where dated operator lines come from. |
| `learn.traceReview.enabled` | `false` | L.6: the weekly trace review. A script groups the week's failed, slow and costly own-work orders (never customer work); one review run (zero tools) names the top patterns; the engine checks every cited todo and files each as a `trace_pattern` item with a → todo tap. Never dispatched by itself; runs only when the pace signal allows background work. |
| `learn.traceReview.everyDays` / `lookbackDays` | `7` / `7` | At most one review in this many days; the window it reads. |
| `learn.traceReview.slowMinutes` / `costlyTokens` | `120` / `5000000` | The slow and costly thresholds. |
| `learn.traceReview.maxRows` / `maxPatterns` / `orderMaxChars` | `30` / `3` / `1500` | Rows per group the review sees; patterns filed; the longest proposed order. |
| `learn.traceReview.model` | `opus` | The review model. |
| `corrections.minOrders` | `1` | L.3: a rule proposal needs corrections from at least this many separate orders (rows with no order do not count above 1). `1` = today's check. The plan's target is `2`. |
| `corrections.goldenCheck` | `false` | L.3: an applied rule stays only when the golden set of its project does not get worse (runs under the live harness before and after the apply). Worse: one `rule_golden_worse` item asks the operator to revert it (a governor rule is never removed by the engine). |
| `corrections.probationDays` | `14` | How long the golden check waits for runs on both sides; then the rule is recorded as unproven and kept. |

## Disk guard (`diskGuard`) — ADR-0068

A heartbeat step that runs the installed disk kit's Tier A at once under disk pressure and once in its
daily hour, and alerts the operator (Decisions channel) before the disk is full. No AI session.

| Key | Default | Meaning |
|---|---|---|
| `diskGuard.enabled` | `true` | Off with `false` or the env `NEO_DISK_GUARD=0`. |
| `diskGuard.kitDir` | `~/.local/share/neo/disk` | The installed kit (`bun tools/disk/install.ts`). |

The thresholds live in the kit's config (`tools/disk/defaults.json`; a host overrides them in
`config.json` next to the installed kit), read every tick:

| Kit key | Default | Meaning |
|---|---|---|
| `alertStepsPct` | `[80, 90, 95]` | Alert when the use reaches each step. |
| `alertRepeatMinutes` | `120` | The same step alerts again after this long. |
| `pressureFreePct` | `10` | Less free space than this (percent) starts Tier A at once. |
| `pressureCooldownMinutes` | `30` | No second pressure run sooner than this. |
| `sampleKeepHours` | `6` | The fill rate (and the hours left) is measured over this window. |
| `dailyHour` | `4` | The daily Tier A run (server-local hour). |

A missing or broken value falls back to these defaults, so a bad edit never turns the guard off.

## Task history (`history`) — ADR-0067

`readHistoryCfg` (`src/engine/history/cfg.ts`) reads the section. Each key keeps a value of the right type
and range; any other value keeps its default. One bad key never turns a guard off. The defaults are
dev-safe: with no key or URL in `.env`, history runs keyword-only. The operator guide is `docs/history.md`.
The section is read once at start: a change needs a daemon reload.

| Key | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | `false` → no store opens and no worker gets `history_search` or `remember`. The ledger's change feed is still pruned. |
| `dbPath` | `data/history.db` | The history store (mode 0600). A corrupt file is moved to `<dbPath>.corrupt-<UTC time>` at start, with one alert; history is then not available until a snapshot is restored and the daemon reloads. |
| `chunk` | `{ chars: 1200, overlap: 150, minChars: 24, maxPerRef: 300 }` | Chunk size and overlap (the overlap stays below the size), the shortest source indexed, the most chunks for one source. |
| `sources` | `{ kinds: [all], planMaxBytes: 1048576, boilerplateMinRows: 25, lineageDepth: 8, keywordOnlyKinds: [], prodIncidentText: false }` | The source kinds to index (`todo`, `order`, `result`, `digest`, `message`, `plan`, `note`, `attention`, `decision`, `remembered`, and the W7 kinds `incident`, `cause`, `commit`, `adr`, `term`, `memory`; an unknown kind keeps all), the plan file read cap, the boilerplate threshold, the firewall's parent-order depth. `keywordOnlyKinds`: kinds never embedded (no vector, no point, not counted in coverage; an unknown kind keeps `[]`). `prodIncidentText`: index a production incident's title and excerpt (also needs `incidents.prodTelemetry: "redacted"`; ADR-0099). |
| `embedder` | `{ url: "http://127.0.0.1:8088", keyEnv: "HISTORY_EMBEDDER_KEY", model: "BAAI/bge-m3", revision: "5617a9f61b028005a4858fdac845db406aefb181", dims: 1024, batch: 8, timeoutMs: 60000, queryTimeoutMs: 3000, queryCache: 200, backoffMs: 5000, backoffMaxMs: 300000 }` | The local TEI service. The URL must be loopback. `keyEnv` names the env variable (never the key). `model` and `revision` must name the pair that `tools/history/embedder.env` pins (a test checks the defaults match). An empty `revision` → meaning search is off (`not_configured`). |
| `next` | `null` | A model change: the same shape as `embedder`, plus `collection` when its `dims` differ. Kept only with a `model` and a `revision` that differ from the active model, and, for other dims, an allowed `neo_` collection. Else it is dropped. |
| `retireAfterDays` | `7` | The old model's points and vectors go this many days after the model tag changed. |
| `vectors` | `{ urlEnv: "SHARED_QDRANT_URL", keyEnv: "SHARED_QDRANT_API_KEY", collection: "neo_history", allowedCollections: ["neo_history"], uploadBatch: 128, timeoutMs: 10000, queryTimeoutMs: 2000, knn: 50, minScore: 0.35, driftRatio: 0.9 }` | The shared Qdrant. `urlEnv` and `keyEnv` name env variables (never values). Each `allowedCollections` entry must start with `neo_` (others are dropped); a `collection` outside the list keeps the default. `minScore` and `driftRatio` are in 0–1. |
| `search` | `{ rrfK: 60, weights: { meaning: 1, words: 1, lines: 0.5 }, exactBoost: 1, defaultLimit: 10, maxLimit: 50, listLimit: 50, snippetChars: 240, maxQueryChars: 500, maxTerms: 12, fullCoverage: 0.99, perSessionMinute: 30, reserved: { within: 10, groups: [] } }` | The fusion and the limits. `reserved` keeps places for chosen kinds among the first `within` hits of a search that names no kinds, e.g. `{ within: 10, groups: [{ kinds: ["adr"], places: 1 }, { kinds: ["term"], places: 1 }, { kinds: ["memory"], places: 1 }] }`; each group is also searched on its own; two places always stay with the ranking; exact id hits never move. No group = off (the default: no clear gain on 2026-11-28). `defaultLimit` never exceeds `maxLimit`. Coverage below `fullCoverage` reports meaning search as partial. `meaning: 0` turns the meaning list off (no query embed). `perSessionMinute`: worker `history_search` calls per session per minute. |
| `indexer` | `{ feedBatch: 500, sliceRows: 200, busyPauseMs: 200, reconcileRows: 500, embedBatchesPerPass: 16, embedGrowAfter: 4, uploadBatchesPerPass: 8, embedPriority: [todo, result, plan, decision, note, incident, cause, remembered, memory, adr, term, order, message, digest, attention, commit] }` | `embedPriority`: the embed order (the best rank of a waiting text's source kinds first, then chunk id; unknown kinds are dropped, an unlisted kind ranks last). One pass's bounds. An embed request that times out is not sent again: its first half goes next (down to one chunk; a timeout at one chunk ends the pass's embedding as `embedder_slow`). After `embedGrowAfter` successes in a row the batch doubles again, up to `embedder.batch`. The size carries from pass to pass (event `history_embed_batch`). While a pass leaves work that can go on (feed rows or a reconcile; embeds with the embedder up; uploads and deletes with Qdrant up), the next pass starts after `busyPauseMs`, not at the next heartbeat. |
| `reconcileCron` | `17 4 * * 0` | The weekly reconcile (5-field cron, server-local). An invalid cron keeps the default. |
| `feedKeep` | `200000` | The ledger change-feed rows kept (pruned at most once an hour). A prune past the history cursor starts a reconcile. |
| `degradedAlertMinutes` | `60` | A service down this long raises `history_degraded`. |
| `remember` | `{ minChars: 10, maxChars: 4000, perSessionHour: 20 }` | The `remember` limits. A project name longer than 128 characters, or with a slash or a control character, is refused (`bad_project`). |
| `telegram` | `{ findLimit: 5 }` | Hits in a `/find` reply. |
| `repos` | `{ enabled: true, include: [], exclude: [], scanEveryMs: 300000, itemsPerPass: 400, commitRefs: ["--branches"], merges: false, adrGlobs: ["docs/adr/*.md", "**/docs/adr/*.md"], termFiles: ["CONTEXT.md", "**/CONTEXT.md"], fileRefs: {}, memory: true, gitTimeoutMs: 30000 }` | ADR-0099: the repo feed (commits, ADRs, terms, auto-memory notes of the tracked repositories). `include`/`exclude` are project names. `commitRefs` may hold `--branches`, `--remotes`, `--tags`. Globs are git pathspecs and may not hold `{}`. `fileRefs`: per project, the ref ADRs and terms are read at (default HEAD). `scanEveryMs` and `itemsPerPass` pace the work; `gitTimeoutMs` keeps the indexer from hanging. |
| `provenance` | `{ enabled: true, kinds: [all but commit, attention], checksPerPass: 200, maxPathsPerSource: 0 }` | ADR-0099: code references are anchored and re-checked; hits carry stale references. `0` = no limit. |
| `runCommits` | `{ enabled: true, clockSkewMs: 120000 }` | ADR-0099: each run's commits are recorded in the ledger (`run_commits`). `clockSkewMs`: tolerance for "made during the run". |
| `trailers` | `{ mode: "off", projects: {} }` | ADR-0099: `off`, `ask` (a section and a trailer finish) or `require` (also W1 evidence `trailers`). `projects` sets a mode per project. |
| `store` | `{ lockStaleMs: 180000 }` | The store also gets `embedPriority` and `keywordOnlyKinds` from `indexer` and `sources`. A writer lock older than this may be taken over. A pass renews the lock before each write and each outside call, so a long pass keeps it; a pass that finds the lock taken over stops (`locked`, event `history_lock_lost`). |

## Snapshot backup (`backup`) — ADR-0067 Decision 8

`readBackupCfg` (`src/engine/backup/cfg.ts`) reads the section. Each key keeps a value of the right type;
any other value keeps its default. The heartbeat step `backup` runs each job in a child process. The
runbook (restore, drill, failures) is `docs/backup.md`.

| Key | Default | Purpose |
| --- | --- | --- |
| `dir` | `/var/backups/neo` | The backup folder. Must be absolute and used only for these backups: a folder that holds other files is refused (`dir_not_dedicated`) and never changed. Made with mode 0700; files are 0600. The disk-cleanup kit protects it. |
| `databases` | `[{ path: "data/history.db", cron: "41 3 * * *" }]` | The SQLite files to snapshot, each on its own cron (server-local). A relative path resolves against the daemon's folder. An entry with a bad cron, a path that is not `*.db`, a file name (without `.db`) that is not lower-case letters, digits and `_`, or the same file name as an earlier entry is dropped. The file name names the snapshots (`history-<stamp>.db.gz`). An empty list turns the job off. The ledger is not in the list: it joins only by the operator's decision (ADR-0067). |
| `keepRecent` | `8` | The newest snapshots kept. |
| `keepDaily` | `7` | Then the newest of each day, for this many more days (`0` allowed). |
| `keepWeekly` | `4` | Then the newest of each ISO week, for this many more weeks (`0` allowed). Rotation deletes only files that match the naming rule `<name>-<UTC yyyymmddThhmmssZ>.db[.gz]` (and their `.manifest.json`). |
| `compress` | `true` | Gzip each snapshot. |
| `drillCron` | `23 5 * * 0` | The weekly restore drill: the newest snapshot of each database is checked against its manifest, restored to a temp file, `integrity_check`ed and its row counts compared. |
| `minFreeGb` | `20` | A snapshot does not start with less free space (GiB) in `dir`. Any number from `0`. |
| `timeoutMs` | `900000` | A snapshot or drill child that runs longer is ended (a failure). |

The failure codes and the restore steps are in `docs/backup.md`. A failure records `backup_failed` (codes only), sends one alert for each failure streak and keeps the
`backup_failed` attention item until the job works again. A success records `backup_done` (or
`backup_drill`).

## There is no `idlePollMs` / `loopTickMs`

The daemon's scheduler tick is **derived**, not a fixed config knob. `heartbeatMs()`
(`src/engine/heartbeat.ts`) returns `min(CRON_RESOLUTION_MS /* 60s, cron's own minute resolution */,
...everyMs of every enabled interval-trigger loop)` — so the tick is 60s unless an *enabled* loop
with an `interval` trigger wants something faster, in which case the fastest such interval wins
(disabled loops and manual/cron-trigger loops never speed it up). In practice operator-authored
loops can't go below 60s — loop validation rejects intervals under `MIN_INTERVAL_MS` (= the 60s
cron resolution), so today only a code-defined interval loop could pull the tick faster; the
derivation (plus its 1s defensive floor) exists so that if one ever does, the daemon follows it
with no restart. The daemon re-derives this every
tick from `effectiveLoops()` (built-in + data-driven loops) and self-reschedules a single
`setTimeout` (not `setInterval`) — so enabling a fast loop speeds up the daemon with no restart, and
there is no separate poll-interval setting to keep in sync.

## `freshSession` (loop definitions, not global config)

A per-loop flag (`LoopDef.freshSession?: boolean` in `src/engine/loops.ts`, also settable on
data-driven loops via `loop-validate.ts`), not a `config.json` key. When `true`, the loop never
resumes across iterations — every fire starts a brand-new session, overriding the normal
context-gated resume decision entirely (useful for judge/report loops where a fresh look matters
more than continuity). When `false`/unset, the loop defers to the normal context-policy
`gateResume` (keep / handoff / clear based on measured occupancy).

## Recipes

**Run locally (minimum).** Set `TELEGRAM_TOKEN` in `.env`, `bun run src/daemon.ts`, message your
bot. The web console needs `BOT_USERNAME` too.

**Expose the web console behind a TLS reverse proxy.** Bind the console where your proxy can reach
it and tell it its public identity:

```env
WEB_HOST=172.17.0.1          # a docker-bridge / LAN IP your proxy can reach (not 127.0.0.1)
WEB_PORT=3003
PUBLIC_URL=https://neo.example.com
BOT_USERNAME=your_bot        # must match @BotFather /setdomain for this PUBLIC_URL
```

Point your proxy (Traefik/Caddy/nginx) at `WEB_HOST:WEB_PORT` and terminate TLS there. Register the
`PUBLIC_URL` domain with @BotFather (`/setdomain`) so the Telegram Login Widget works.

**Enable the optional MCP servers.** If you have the binary installed, set `CODEBASE_MEMORY_BIN`
(codebase-memory is Neo's one code-intelligence MCP — chosen by a measured head-to-head, see the
2026-07-23 context-efficiency design spec) and `STITCH_API_KEY` for Stitch. Codebase-memory works
with Claude and Codex across operator projects. Codex uses native stdio with a finite query-tool
allowlist (ADR-0168); it does not load ambient MCP settings or expose index-changing tools.
The engine supplies the exact project-index name on dispatch, with a direct-file fallback when
preparation fails. Customer/ingress, consult, restricted, read-only and isolated runs retain their
existing exclusions. Stitch remains subject to its SDK support and configured authority.

Operator workers also get a **Playwright browser MCP** (headless, isolated Chromium) for web/UI
testing. This one needs no config — it attaches automatically on the operator path, never the
customer/ingress path. It requires the `playwright-mcp` binary on `PATH` (`@playwright/mcp`) and a
Chromium browser (`playwright install chromium`). If the binary is absent, the MCP does not start and
the worker runs without it. The browser launches only on first tool use.

**Point projects at a non-`/home` root.** Set `WORK_ROOT=/srv/projects` (and, if you keep the
company workspace elsewhere, `COMPANY_FOLDER=/srv/projects/company`).

## Session liveness

Neo keeps **two** clocks per session and judges on exactly one of them:

- **last activity** — the last time *any* streamed SDK event arrived (a partial generation delta, a
  tool call, a tool result, a system event, a turn result). This is the only signal that decides
  alive-or-wedged: the dispatch stall abort, the stuck watchdog, the idle sweep and every status
  line read it and nothing else.
- **last output** — the last operator-visible line. Always reported, never judged: a worker writing
  one huge file for ten minutes is silent to you and perfectly alive.

From those, plus whether a turn is in flight and whether the operator owes it an answer, the engine
derives ONE state and shows that word everywhere (`/list`, the company's `sessions` tool, the web
console, dispatch's busy replies):

| State | Means | Action |
|---|---|---|
| `working` | A turn is in flight and activity is fresh. | Nothing. |
| `quiet` | Alive with no recent output, or a command is still present with no recent SDK activity. | Check for an input wait before intervening. |
| `idle` | Open, between turns. **Healthy and free at any age** — a project idle for two days answers instantly. | Nothing. |
| `starting` | Registered, worker not attached yet (folder indexing + the context gate). | Retry shortly. |
| `awaiting-operator` | Blocked on a permission escalation or a raised decision. Never stall-aborted; its clock is yours. | Answer it. |
| `wedged` | A turn is in flight and there has been NO activity past the threshold. | The only state worth `/kill`. |

The registry's own `status` (`running`/`idle`/`done`/`error`) is entry *lifecycle* bookkeeping — it
reads `running` for a session's whole life — and is deliberately never shown as a status.

Every stall-monitor abort or alert records its evidence to the event log first (`dispatch_stall_evidence`,
`session_stuck`): both clock ages, the last activity label, the turn state, the queue depth, and a
cheap "this command looks like it is waiting on stdin" read for interactive-prompt hangs such as
`cp -i`. Read them with `/events dispatch_stall_evidence` or `/events session_stuck`.

The two engine guards that stop things record their own events: `wait_loop_stopped` and
`wait_loop_stop_failed` (ADR-0166); `hung_holder_stopped` and `hung_holder_stop_failed` (ADR-0167).
A run stop also records `run_stop_requested`, whoever asked for it.

The observer records `session_long_turn` for a long-running command. On Linux,
`session_stdin_wait` identifies a single marked shell whose child is reading from the
inherited input socket. Confirm the current command in `/list` before using `/stop <project>`.
That action ends only the current command. These two events start no action. Separately, the engine can
stop a wait loop (`toolControl.waitLoop*`) or a hung command in front of a queued todo
(`queueHungHolderMs`).

## Hosts, environments, deploy, policy and `neoEnv` — ADR-0095 (W5)

Read by `src/engine/deploy-cfg.ts`, key by key: a value of the right type and range is kept; any other value keeps its
default and logs one line at boot. Everything is off by default. All keys are restart-gated. Example hosts and domains
in the spec are documentation values only.

| Key | Default | Meaning |
|---|---|---|
| `hosts.<name>` | none | A named host: `env` (`dev`/`staging`/`prod`), `local` (at most one), `ssh` `{ address, port 22, user "neo-deploy", key, hostKey }`, `addresses`, `aliases`, `dockerContexts`, `kubeContexts`, `platform "linux/amd64"`. The reader keeps the values; the registry applies the cross-entry rules. **`ssh.key` must be a full path:** `~`, `..` or a relative path is refused, and so is a link that leads out of a `.ssh` folder. A refused key drops that host with one log line. |
| `projects.<name>.environments.<env>` | none | `host`, `owner` `"external"` (or `"neo"`), `fromBranch`, `domains` `[]`, `deployedVersionUrl`, `deployedVersionPath` `"version"`, `healthUrl`, `imageTag` `"{sha}"`, `identity` `"label"` (or `"tag"`), `primary`, `prodConfigGlobs` (compose, env.prod, Dockerfile, `deploy/**`, `infra/**`, `k8s/**`). An unknown environment name drops that entry. A project with `environments` ignores its top-level probe fields (the registry warns once). |
| `deploy.enabled` | `false` | Master switch for the deploy domain. |
| `deploy.startWithinMs` | `1800000` | Safety: an approved deploy not started within this time expires (default: 30 minutes); `0` disables this expiry. |
| `deploy.proposalTtlMs` | `0` | Work limit: `0` = a proposal never expires. |
| `deploy.statusFreshMs` / `jobPollMs` / `healthMinIntervalMs` | `600000` / `10000` / `30000` | Guards: how old a host status may be, the job poll step, the least gap between health probes. |
| `deploy.publicProbeTimeoutMs` | `10000` | How long the engine waits for an environment's public health URL and version URL (its own GET, not the image registry's `oci.timeoutMs`). |
| `deploy.slowStepNoticeMs` / `unreachableNoticeMs` | `1800000` / `900000` | Notice only; `slowStepNoticeMs` `0` = no notice. |
| `deploy.undeployedNoticeHours` | `72` | Notice only; `0` = off. |
| `deploy.minFreeDiskMb` | `2048` | Safety: a host with less free disk is not deployed to. |
| `deploy.minShimVersion` | `"1.0.0"` | Safety: the oldest host shim accepted (`x.y.z`). |
| `deploy.workerBreakGlass` / `breakGlassMinReason` / `breakGlassConfirmMs` | `true` / `20` / `300000` | Break-glass for workers: allowed, least reason length, confirmation window. |
| `deploy.samplesKeep` | `200` | Health samples kept per target. |
| `deploy.ssh` | `{ connectTimeoutSec: 10, serverAliveSec: 15, callTimeoutMs: 120000, maxResponseChars: 1000000 }` | Guards for each SSH call. Host jobs have no engine timeout: a migration is never interrupted. |
| `deploy.heartbeat` | `{ everyMs: 300000, unreachableAfter: 3 }` | Host heartbeat step and the failures before `host_unreachable`. |
| `deploy.verify` | `{ windows: 2, windowMs: 300000, sampleMs: 30000, severeConsecutive: 2, restartDelta: 1, errorRateFactor: 2, minRequests: 50, absErrorRate: 0.02, rollbackWindowMs: 300000, sampleGapRestart: 3 }` | Safety: the post-deploy health judge. `absErrorRate` is above 0 and at most 1; `errorRateFactor` is 1 or more. |
| `deploy.logs` | `{ maxLines: 200, maxChars: 20000 }` | Safety (data exposure): the most host log text a worker or card may see. |
| `deploy.oci` | `{ timeoutMs: 20000, maxManifestBytes: 4194304, maxConfigBytes: 4194304 }` | Guards for registry reads. |
| `deploy.imageAuth` | `{}` | `{ "<registry host>": { "usernameEnv": "…", "tokenEnv": "…" } }`: the NAMES of env variables only, never the secret. |
| `deploy.audit` | `{ scanProjectEnvFiles: true, maxEnvFileBytes: 65536 }` | Whether the audit reads project env files, and the size cap. |
| `policy.prodRules` | `"off"` | `off`, `observe` or `enforce`. Anything else keeps `off`. |
| `policy.prodShellFolders` | `[]` | Folders whose shell is treated as a prod shell. |
| `policy.observeEventEveryMs` | `3600000` | Least gap between `observe` events for one subject. |
| `policy.browserTools` | the Playwright and Chrome navigate/tab tools | Browser tools the prod rules judge by URL. |
| `policy.prodReach` | `{ hosts: [], keys: [], exemptFolders: [], sshIdentities: false }` | Plan v2 S.2 (ADR-0095 amendment): rule `prod-reach`. A shell call that names one of `hosts` (as `prod-endpoint` reads hosts: `ssh`, `scp`, `rsync`, URLs, `-h`; `echo`/`grep` and other text programs never count) or one of `keys` (any word that resolves to the key file, as written or through a link; `-i`, `IdentityFile=`, `GIT_SSH_COMMAND`) asks the operator: a fenced card that project trust never approves, also while `prodRules` is `off`. The session's project folder in `exemptFolders` (and below) gets no opinion from this rule (prod-ops, ADR-0070); a shell that only `cd`s there is not exempt. `sshIdentities: true` adds each entry of `~/.claude/security/ssh-identities.json`: its key to `keys`, its folder to `exemptFolders` (only paths are read). `keys` and `exemptFolders` are absolute paths. All empty = today's behaviour. On this host the operator sets the prod server names/addresses in `hosts` and `sshIdentities: true`. |
| `neoEnv.enabled` | `false` | The `NEO_ENV` switch. Only a real `true` turns it on. |
| `catalog.enabled` | `false` | W6 (ADR-0103): the repo scan reads `neo.yaml` and builds the project graph. Only a real `true` turns it on. Restart-gated. |
| `catalog.file` | `"neo.yaml"` | The repo-relative file the scan reads. An absolute path, a `..` segment or `://` keeps the default. |
| `catalog.maxBytes` / `maxNodes` / `maxDepth` / `maxApis` / `maxRefs` | `65536` / `5000` / `20` / `20` / `100` | Guards: the most bytes, YAML nodes, nesting depth, APIs and references one catalogue file may have. Whole numbers of 1 or more. |
| `catalog.readEveryMs` | `300000` | Guard: the least gap between catalogue scans of one project. |
| `catalog.whatChangedDepth` | `1` | Notice: how far `what_changed` follows dependencies. `0` = off. |
| `changesets.enabled` | `false` | W6: the `change_set` tool, the change-set runner, its cards and commands. Needs `catalog.enabled` and the verification hub. Only a real `true` turns it on. Restart-gated. |
| `changesets.maxLegs` / `legBriefMaxChars` / `legSectionMaxChars` | `12` / `8000` / `2500` | Guards: the most legs in one change-set, and the size caps of a leg brief and of one section of it. |
| `changesets.legWorkClass` | `"background"` | `interactive` or `background`: the work class of a leg's todo. Anything else keeps `background`. |
| `changesets.defaultSize` | `"standard"` | `quick`, `standard` or `big`: the order size of a leg that names none. |
| `changesets.proposalTtlMs` | `0` | Work limit: `0` = a proposed change-set never expires. |
| `changesets.notLiveNoticeHours` | `48` | Notice only: how long a finished leg may stay not live before a notice. `0` = off. |
| `changesets.remoteReadEveryMs` / `proposeRetryMs` | `600000` / `600000` | Guards: the least gap between remote live-fact reads, and between retries of a deploy proposal. |
| `changesets.proposeDeploys` | `true` | Safety: a ready leg of an `owner: neo` target gets its W5 proposal (only a card, never a deploy). |
| `changesets.handoff` | `{ dir: ".neo/handoffs", maxChars: 12000, contractDiffLines: 300 }` | Handoff files between legs. `dir` is relative to the project (no `..`, not absolute); the others are guards (1 or more). |
| `verify.contracts` | `{ unavailableExits: [125, 126, 127], maxFileBytes: 2097152, matrix: { enabled: true, onProposal: true, maxCellsPerRun: 40, unavailableRetryMs: 1800000 } }` | W6 contract gates (`verify-cfg.ts`). `unavailableExits` is 1 to 10 whole numbers from 1 to 255: exit codes that mean the tool is missing (result `unavailable`, never a pass). `matrix.enabled` and `onProposal` default on but are inert without accepted catalogue entries and graph edges. A bad value keeps its default and logs one warning. Restart-gated. |

## Cards (`cards`) — ADR-0102

Read by `readCardsCfg` in `src/config.ts`. A value that is a whole number of 1 or more is kept. Any other value keeps
its default. All keys are restart-gated. The approval wait is not here: it stays in `governor.approvalRemindMs` and
`governor.approvalTimeoutMs`. The security checks of the console card route (admin session, CSRF token, same-origin
check) have no switch.

| Key | Default | Meaning |
|---|---|---|
| `cards.journalKeepDays` | `90` | Housekeeping: the action journal keeps each row this many days. The engine prunes it once a day. |
| `cards.postsKeepDays` | `7` | Housekeeping: the record of a posted Telegram card is kept this many days after the card closes. |
| `cards.postsPerSubject` | `5` | Display: when a card changes, the engine redraws only this many of its newest Telegram messages. |


## Worker internet policy

`workerNetwork.ownWork` defaults to `"public"` under ADR-0106. Public read-only requests use the governed Claude adapter even when Codex is the preferred SDK; provider choice is a capability decision, not permission to publish. The daemon installs it at boot and the common SDK launch seam applies it to every new own-work worker process, including direct judge/summary callers and resumed or read-only turns. A role being read-only does not mean its network is disabled. This supersedes ADR-0105's project-only hostname opt-in; `projects.<name>.codexNetworkDomains` is deprecated and does not silently restrict new own-work workers.

Eligible ordinary Codex own-work selects the native `:danger-full-access` built-in and approval `never` under `codexOwnWork` (ADR-0170), independently of automatic Docker availability. This removes Codex OS filesystem and project isolation; assigned-project scope remains a workflow rule, and host DAC and administrator restrictions remain effective. Explicit `workspace-write` requests keep a scoped writable profile. Project `codexDockerSocket: false` or malformed project settings retain the constrained native managed proxy with no Unix grant and `allow_local_binding=false`; local/private destinations stay disabled because direct networking cannot enforce a socket opt-out. Other constrained public profiles use the native managed proxy, network `enabled=true`, HTTP-method mode `"full"` and literal domain rule `"*"="allow"`, with local/private destinations kept disabled. Explicit read-only settings retain their restrictions. Public own-work read-only requests select the existing governed Claude adapter, because the pinned Codex SDK cannot intercept shell commands and filesystem isolation alone cannot block remote writes. Native Codex read-only profiles remain available for restricted/disabled policy and component diagnostics. The fallback uses a governed read-only tool facade: it removes shell/file-write/notebook-edit tools, helper agents, skills, MCP and ambient settings sources while retaining Neo’s own governor hooks and native read tools. This is tool-level enforcement, not a claim of native OS sandbox equivalence. It receives a Claude-compatible configured model/environment, starts fresh when changing SDKs, and reports the actual provider; later Claude resumes retain their Claude session id. Read-only roles gain no writable Git metadata, Docker socket or publication authority. Docker client routing remains local and pinned, with strict explicit overrides and optional automatic discovery; missing Docker does not downgrade full execution. Disabled networking cannot acquire ordinary own-work full execution or Docker/direct-network policy. Existing managed denies and outer executor policy still apply. Claude receives supported network settings without changing supplied filesystem restrictions, sandbox enablement or governor/tool controls. Customer sandbox and tainted zero-tool policy remain restricted through handoffs as well. Explicit strict allowlists and wildcard denies in supplied sandbox settings take precedence, including copied customer settings with no separate origin marker. Publication and activation still require their separate specific authorizations.

Configuration changes require the intended engine build to load them. `/trust` changes governor escalation handling; it does not change the active Codex process's native permissions, override explicit opt-outs or restricted lineage, or prove that Docker works. A native process keeps its enforced launch policy until its turn ends. For an existing Codex session, the runner already prepares a fresh CLI process for each accepted input and resumes the same SDK thread, preserving queued inputs in order. The next natural turn uses the running engine's loaded policy; there is no separate permission-refresh command or trust-triggered restart (ADR-0171). Changing a marker or ambient Codex configuration cannot upgrade a running process.

If the engine itself predates the permission fix, new turns under that old build cannot apply a source-only change. Confirm the active engine boot/source identity and that its commit contains the full-execution implementation before claiming activation. Any required engine restart still needs its specific approval. Inspect active tools, accepted queued inputs and migrations before using the existing authenticated `/reload` lifecycle: its drain has a maximum wait and can eventually interrupt work, so it must not be treated as an indefinitely safe wait for a migration. Do not start a competing worker or force a reload to refresh permissions. This setting grants no publication approval and does not clear tests or security gates.

Closure of the reported Adminli Docker block additionally requires a successful read-only Docker server query from the affected live Adminli worker, at its next natural turn, after verifying the containing engine build. Use its engine-pinned local Docker endpoint and `docker version --format '{{.Server.Version}}'`; require exit 0 and a nonempty server version. Record the worker/thread identity, time and sanitized result. Client-only output, socket metadata, a host-side probe or passing configuration tests do not meet that requirement. A continuing denial, unavailable live-control tools or an unverified active build keeps the runtime issue open. Adminli implementation and Iraq Test notification checks remain owned by that project; this configuration change does not authorize alert transmission, deployment or another project's edits.

On a supported host, the existing native sandbox diagnostic can exercise writable and read-only policy separately:

```sh
bun tools/verify-codex-workspace.ts --network=public
bun tools/verify-codex-workspace.ts --read-only --network=public
bun tools/verify-codex-workspace.ts --read-only --network=disabled
```

External probes are opt-in and read-only. Supply all three targets to test raw system DNS, HTTPS and Git smart HTTP; choose public probe endpoints appropriate to the host:

```sh
bun tools/verify-codex-workspace.ts --read-only --network=public --dns-host=example.com --https-url=https://example.com/ --git-url=https://github.com/mahdi-awadi/neo.git
```

`NEO_NETWORK_SMOKE_TIMEOUT_S` sets the HTTPS limit and Git low-speed limit window (positive whole seconds; default `30`). The diagnostic suppresses credential-bearing command output, rejects URL credentials/query/fragment and prints separate `RAW_DNS_PASS`, `RAW_DNS_UNAVAILABLE` or `RAW_DNS_TOOL_UNAVAILABLE`, `HTTPS_PASS` and `GIT_REMOTE_PASS` evidence. Raw libc DNS and proxy-resolved HTTPS are distinct capabilities; HTTPS/Git success does not establish raw DNS access. No external call is made without explicit targets. Disabled mode's filesystem smoke is not proof of an external denial without a known-working host control.

The diagnostic checks a disposable native sandbox, not a newly launched SDK worker or live daemon. Its public read-only component profile is not the engine’s governed read-only provider selection. Exit `77` means the executor cannot nest that sandbox and no pass is claimed. Actual activation additionally requires fresh primary and read-only SDK workers to demonstrate network access while forbidden filesystem/private-socket operations remain denied. Never clear a gate using an unavailable result or cached remote ref. See the [implementation spec](superpowers/specs/2026-11-08-own-work-public-internet.md).

## Dormant parallel-main configuration (WCCA W8)

These readers are built on dev; the main-workspace execution path is still under construction.
The defaults preserve one canonical main slot per project and do not expose batch submission.
Setting these values alone is not an activation or publication instruction.

| Key | Default | Validation and purpose |
| --- | --- | --- |
| `parallelSlots` | `{}` | Project map; integers 1 through `parallel.maxSlotsPerProject`. A missing project uses 1. |
| `parallel.maxSlotsPerProject` | `8` | Positive safe integer; bounds configured project slots, never enables them. |
| `parallel.portRange` | `[40000,49999]` | Ordered integers in 1024…65535; container-internal labels, reusable across network-isolated containers. No host binding or port lease. |
| `parallel.portsPerSlot` | `4` | Positive safe integer; placement refuses a range smaller than one label block. |
| `parallel.localDockerHost` | unset | Explicit `unix:///absolute/socket` URI only. No host, credentials, query, fragment, percent encoding, path aliases or ambient Docker host/context fallback. Unset disables isolated execution. Runtime must separately validate socket ownership/locality. |
| `parallel.checkImages` | `{}` | Project map of fully qualified digest-pinned image references. The execution path must prove the image is already local; no automatic pull. |
| `parallel.checkResources` | `{memoryMb:1024,cpus:1,pids:256,tmpMb:256}` | Positive resource bounds; integer bounds except finite positive fractional CPUs. |
| `parallel.recoveryFinalizationsPerPass` | `100` | Positive safe integer; pending-order recovery batch size, not a work deadline. |
| `parallel.maxBundleBytes` | `268435456` | Positive safe integer; bounds source/result bundles before clone/import. |
| `parallel.ownedRoot` | unset | Absolute normal path. The engine-owned root of private checkouts and their scratch. Unset: the daemon composes no W8 workspace resources. Read at boot only when some project has `parallelSlots` > 1 (ADR-0120 amendment 4). |
| `parallel.gitBinary`, `parallel.gitHome` | unset | Absolute normal paths: the host Git binary, and the HOME whose global Git config the canonical checkouts use (normally the engine user's HOME, so a globally set `core.hooksPath` such as the security kit's is seen). Used for the canonical-folder probe and the hook facts. Unset: the git probe reads false. No PATH lookup. |
| `parallel.dockerBinary`, `parallel.dockerConfigDir` | unset | Absolute normal paths: the Docker CLI and the engine-owned Docker config the executor and the probes use with `parallel.localDockerHost`. Unset: the local executor, Docker and check-image probes read false. |
| `parallel.controlTimeoutMs` | `30000` | Positive safe integer; the time limit of one control command (a launch probe, a hook-facts read, a bundle step). |
| `parallel.maxOutputChars` | `1048576` | Positive safe integer; the output limit of one control command. |
| `parallel.probeTtlMs` | `60000` | Positive safe integer; how long one launch-probe result stays fresh. A read from half that age starts a new probe while the old result still serves. Before the first result and once a result is older than this, a probed fact reads false until a new probe ends. |
| `parallel.tools.maxFileBytes` | `1048576` | Positive safe integer; bounds owned-file operations. |
| `parallel.tools.maxSearchHits` | `200` | Positive safe integer; bounds non-executing search results. |

Invalid values retain the individual default and emit one sanitized field warning; warnings never
include supplied values. Parallel placement requires the sealed engine-tool profile and validated
local executor/image capability. SDK shell-sandbox availability is not a prerequisite because the
profile exposes no native shell. The ordinary one-slot path retains its existing behavior.

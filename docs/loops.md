# Loops & Automations — reference (the autonomy model for Neo)

Saved because Neo's company-engine autonomy **is** a loop runtime. Distilled from field practice;
the last section maps it onto Neo.

> **Status (2026-06-26): the core loop runtime is implemented.** The trigger→action→goal model
> below is now engine-native: `Goal` union (verifiable command + LLM-judge worker) in
> `src/engine/goal.ts`; `Trigger` union (manual/interval/cron) + matcher in `src/engine/trigger.ts`;
> per-loop bounds (`maxIterations` + `budgetUsd`) wired to the budget meter in
> `src/engine/loop-runner.ts`; a deterministic scheduler in `src/engine/scheduler.ts` fired from the
> daemon (every 60s, `NEO_LOOP_SCHEDULER`); the loop library + `/loop` command (list · run · on/off)
> in `src/engine/loops.ts`. Design + plan:
> `docs/superpowers/specs/2026-06-26-loop-runtime-design.md`,
> `docs/superpowers/plans/2026-06-26-loop-runtime.md`. Deferred: event triggers, the in-iteration
> Stop-hook guard, dynamic self-paced intervals.
>
> **Shipped built-in loops** (code-defined in `src/engine/loops.ts`) are generic, deployment-neutral
> examples that maintain the engine's *own* repo, so they work on a fresh clone: `green` (run `bun
> test` + `bunx tsc --noEmit` until green — verifiable, manual), `error-sweep` (nightly cron;
> root-cause + fix unaddressed errors — verifiable), and `docs-sweep` (nightly cron; sync docs to the
> day's diff — LLM-judge). Each runs through `runProjectLoop`, so it's governed +
> escalation-auto-denied (never pushes/deploys). Operators author their own project loops from the
> web console (see the CRUD note below); built-ins stay run/toggle-only.
>
> **`memory-dream` is retired** (ADR-0100): Neo memory Phase 2 is removed and auto-memory is the project memory.
>
> **`secretary` — decisions digest (disabled by default).** A scheduled worker (the latest model, the
> `workers.secretary` profile) that keeps the operator reminded of everything blocking. At each fire
> the engine reads the pending-decisions queue **deterministically**, renders it (project · age ·
> reminder count · question) into the prompt, and stamps a reminder on each open row; the worker only
> phrases and prioritises it into ONE warm digest — it never invents or mutates a decision. The digest
> streams to the high-priority **Decisions** channel (`decisionsChatId`); items waiting longer than
> `secretaryStaleHours` are flagged as escalations. A no-op gate (`secretaryGateOutcome`) refuses to
> spend a run when the queue is empty — a quiet queue means a quiet secretary. Cadence is
> `secretaryCron` (default every 2h, 08:00–22:00 server-local); `freshSession: true`, fire-once. Turn
> it on with `/loop secretary on`. See `docs/CONFIG.md` for the knobs.
>
> **Data-driven loop CRUD — live (2026-06-28).** Loop *definitions* are data (ledger `loop_defs`),
> merged with the built-in library by `effectiveLoops()` and re-read each tick, so an operator
> authors/edits/deletes loops from the admin web console (Loops tab + `/api/loop/{create,update,delete,enable}`)
> with no restart. Validated input + `/home` folder fence (`src/engine/loop-validate.ts`), admin-gated;
> built-ins stay run/toggle-only. Spec/plan:
> `docs/superpowers/specs/2026-06-27-loop-crud-design.md`, `docs/superpowers/plans/2026-06-28-loop-crud.md`.
>
> **Authoring a loop from the CLI — `tools/create-loop.ts` (2026-09-29).** The web CRUD is
> admin-session-gated, so an agent working in this repo on the operator's behalf cannot use it.
> `bun run tools/create-loop.ts <input.json> [--update] [--ledger <path>]` goes through the SAME
> path — `validateLoopInput` → `createLoop` → `loop_defs` — never hand-written SQL, so the `/home`
> folder fence and every validation rule apply identically. Because a loop's prompt is a **standing
> brief** (ADR-0004) and therefore long, the input may set `promptFile` (relative to the input file)
> instead of `prompt`, keeping the brief reviewable and diffable. Checked-in definitions live in
> `docs/loops/`.
>
> **First operator-authored project loop: `waselni-store-readiness` (2026-09-29).** Daily
> `0 6 * * *` (06:00 server-local/UTC ≈ 09:00 Asia/Baghdad), `/home/waselni`, judge goal, 30
> iterations, $12 per fire, `freshSession: true`, enabled. It drives the parent and driver apps to
> publishable state on both stores, keeping its state in `docs/store-readiness.md` in the waselni
> repo — one row per requirement × target, so the FILE is the memory, not the session. Definition:
> `docs/loops/waselni-store-readiness.json` + `.prompt.md`.
>
> **`security-sweep` (2026-10-08, defined, not yet created on the live ledger).** Nightly `0 3 * * *`,
> `/home/neo`, command goal `sweep.ts check --root /home` (every repo with `.security/config.json`
> has a nightly report under 20 hours old), 3 iterations, $3 per fire, `freshSession: true`. It runs
> `scan.sh full` per repo and reports new high/critical findings; it changes nothing in the swept
> repos (ADR-0024). Create it with `tools/create-loop.ts docs/loops/security-sweep.json` after the
> kit is installed (`bun tools/security/install.ts`). Definition: `docs/loops/security-sweep.json`
> + `.prompt.md`.
>
> **`disk-cleanup` (2026-10-17, live).** Tier A no longer depends on this loop: the **disk guard** in the
> daemon's heartbeat (ADR-0068) runs it under disk pressure and in the daily hour, and alerts before the
> disk is full — the loop's folder, `/home/neo`, is almost always busy, and on 2026-10-30 the scheduler
> skipped it for 19 hours while the disk filled. The loop stays: when it does fire it still runs Tier A
> (the kit's lock keeps it from running beside the guard's run) and reports the Tier B list.
> Every 60 minutes (interval: a busy folder delays a fire, never
> loses it), `/home/neo`, command goal
> `cleanup.ts check`, 2 iterations, $1 per fire, `freshSession: true`. The goal fails once a day in
> the daily hour (04:00) whatever the disk use, and outside it when the disk is at 80% or more,
> unless a clean in the last 6 h freed under 1 GB. The worker only
> runs the deterministic kit `tools/disk/` (installed to `~/.local/share/neo/disk/` by
> `bun tools/disk/install.ts`) and relays its report. Tier A, everything that can be rebuilt
> (images, build cache, cache and test volumes, mounted caches over 5 GB, big container logs, core
> dumps, build outputs of projects with no live dev server, old test artifacts, finished
> worktrees), is removed by code (ADR-0041). Tier B, which cannot be undone (possible DB data,
> backups, worktrees with work in them), is listed with stable ids and deleted only by
> `cleanup.ts delete --ids …` after the operator approves those exact ids (ADR-0040). Values:
> `tools/disk/defaults.json`; a host overrides them in `config.json` next to the installed kit.
> Definition: `docs/loops/disk-cleanup.json` + `.prompt.md`. Loop workers have no `ask_operator`
> yet, so the reply carries the Tier B list and Neo raises the decision.
>
> **Scheduled-loop output → operator — live (2026-07-10).** A scheduled fire now streams **only** the
> worker's real text to the operator's Telegram chat (the admin id, resolved at fire time so a late
> TOFU admin still works), tagged with the loop's `#project` — the same streaming style as dispatch.
> There is **no** start/iteration/outcome chrome, so a loop that emits no worker text sends nothing
> (silent success): a nightly reminder loop stays quiet when there's nothing to report. Falls back to
> daemon stdout when there's no admin/token yet. `runProjectLoop` gained an
> `onMessage` sink (worker text) split from `onProgress` (engine chrome); `startScheduledLoop`
> (`src/engine/loops.ts`) forwards worker text only, delivered by `sendOperatorLine`
> (`src/frontends/telegram.ts`). The interactive `/loop` path keeps `startLoop`'s start/progress/outcome
> chrome.
>
> **Loop-failure isolation — live (2026-07-24).** One loop crashing can no longer take down the
> daemon. `tickScheduler` (`src/engine/scheduler.ts`) now treats each `start(def)` as fallible — a
> **synchronous throw** or a **rejecting promise** (the daemon returns the run promise instead of
> discarding it) is caught and routed to an `onError(def, err)` sink, never propagating and never
> aborting the rest of the tick. The daemon's `onError` logs `[loop] "<name>" failed` and pings the
> admin (`⚠️ loop "<name>" failed and was skipped`), so a bad loop is visible, not silent. Belt-and-
> braces, `commandGoal` (`src/engine/goal.ts`) wraps `Bun.spawn` in try/catch and reports a missing
> binary/cwd (a **deleted project folder** → ENOENT on the executable) as **not-met** rather than
> throwing — the exact 2026-07-24 crash (a loop whose folder was removed → uncaught rejection →
> daemon exit 1 → every in-memory session dropped). Tests: `tests/scheduler.test.ts` (sync-throw +
> async-reject), `tests/goal.test.ts` (missing cwd).

## What a loop is

A way to let an AI agent work autonomously toward a goal, removing the human from the inner cycle.
Two parts: a **trigger** (what starts it) and a **goal** (when it stops).

## Triggers — how a loop starts

- **Manual** — you tell it to run. (Sometimes necessary, but keeps a human in the loop.)
- **Scheduled** — cron / time-based (e.g. nightly).
- **Action** — fires on an event (PR opened, error logged, board task assigned).

To actually remove the human, prefer **scheduled** or **action** triggers over manual.

## Goals — when a loop stops

- **Verifiable** — a deterministic check. Best kind, least brittle. e.g. "100% test coverage",
  "every page < 50ms", "no unaddressed errors in logs", "`bun test` + `tsc` green".
- **LLM-as-judge** — the model decides it's done. Flexible but brittle (taste left to the model).
  The judge run's cost counts toward the loop's `budgetUsd`, and the goal's `timeoutMs` aborts a
  judge run that takes longer (not met). A timed-out Claude judge run reports no cost: the SDK sends
  the cost only with its final result (2026-10-27).
  e.g. "refactor until satisfied", "docs are complete". Mitigate by giving explicit criteria
  ("be strict about simplicity", "every line DRY", a scoring rubric).

## The loop library (concrete, reusable)

| Loop | Trigger | Goal type | What it does |
|---|---|---|---|
| **Sub-50ms page load** | manual / PR | verifiable | optimize every page/modal/sidebar, re-measure under the same conditions, until all load < 50ms |
| **Overnight docs sweep** | nightly | LLM-judge | review the day's diff, update docs to match, open a PR |
| **Refactor-until-happy** | nightly / manual | LLM-judge | refactor until the architecture is clean (DRY/simple); after each step live-test + review + commit; track progress in a `.md` |
| **Logging coverage** | manual | LLM-judge | add logging until every important path produces useful, tested logs |
| **Production error sweep** | nightly | verifiable (no unaddressed errors) | scan prod logs → root-cause → fix → verify → PR → ping with findings (or "none") |
| **SEO/GEO visibility** | weekly | verifiable (no critical issues) | audit → rank gaps → fix highest-leverage → re-crawl → repeat |
| **Full product evaluation** | manual | LLM-judge | generate N realistic scenarios + success criteria → run all under the same conditions → fix root causes → rerun until every scenario meets the bar |

Common shape: **define success criteria up front → act → re-measure under identical conditions →
repeat until the goal holds**, tracking progress in a markdown file as it loops.

### `waiting-sweep` (hourly, ADR-0045)

Checked in as `docs/loops/waiting-sweep.json`. Load it with `bun tools/create-loop.ts
docs/loops/waiting-sweep.json` (after the restart that brings ADR-0045 live).
- **Goal first:** `bun tools/threads/sweep.ts check` re-derives every WAITING thread. If no decision
  has new evidence to judge, the goal is met and **no worker runs**.
- **Worker:** otherwise a worker judges only the decisions whose repository moved. It runs
  `sweep.ts list`, reads the evidence read-only, then runs `close <id> --commit|--file … --reason`
  (the engine checks the evidence) or `keep <id> --ask "…"`.
- **Report:** `report: "goal"`. The operator gets only the goal's output: one reminder of the threads
  that still need them. It is sent only when that list is not empty and changed. Worker text is
  never sent.

### `tools-enrich` (weekly, off by default, ADR-0044)

Checked in as `docs/loops/tools-enrich.json` (Mondays 05:00, `enabledByDefault: false`). Load it with
`bun tools/create-loop.ts docs/loops/tools-enrich.json` after the restart that brings ADR-0044 Phase 3–4
live, then enable it when you want it.
- **Goal first:** `bun tools/catalogue/misses.ts check` is met when no tool search missed since the last
  mark, so a quiet week runs **no worker**. (The goal is not the catalogue test: `runLoop` checks the goal
  before each iteration, and a test that is almost always green would never let a worker run.)
- **Worker:** reads `misses.ts list` (search terms only, never a brief), adds tags and examples to cards on
  a `chore/tools-enrich-<date>` branch in a `/tmp` worktree, may add `candidate` cards, runs the catalogue
  test, commits, then `misses.ts mark --through <at> --branch <b>` (the engine checks the branch has
  commits beyond `dev` that change only `docs/tools/`) or `mark --through <at> --none "<why>"`. It never makes a card `active`: that stays the operator's decision.

A loop with `report: "goal"` sends the goal command's whole output once, when the goal is met, and
never the worker's text. Without it, a scheduled loop sends the worker's text, as before.

## Gates, script-only loops and quiet loops (W2, ADR-0086)

Built on `dev`, not live. Restart-gated. Config: `loops` in `docs/CONFIG.md`.

- **Gate.** A loop may have a `gate`: a check that runs before the worker and decides whether the loop fires.
  A command gate is `gateCommand` (a shell one-liner run in the loop folder through `runCommand`, bounded by
  `gateTimeoutMs`, default `loops.gateTimeoutMs`). The exit convention: **exit 0 with output** = fire, and the output
  goes into the prompt as a `## Gate output (what changed)` section; **exit 0 with no output** or **exit 1** = nothing
  to do (no worker, no cost); **any other exit, a timeout or a spawn error** = a gate error (no fire, reported once
  per day). A gate never throws. A built-in gate is `gateBuiltin`; an operator-authored loop may name only
  `incident-sweep`.
- **Script-only loop.** A loop with a gate and an empty prompt runs no worker. The gate is the whole action; a fire
  writes a `loop_runs` row and sends the gate output as the report. Skips of busy and throttle checks do not apply.
- **`at` trigger.** `triggerKind: "at"` with `atTime` (an ISO 8601 time in the future) fires once, then the loop
  is disabled.
- **Caps.** `maxTokens` (per fire), `dailyFires` and `dailyTokens` (per day, scheduled fires). Config `loops.dailyTokenCaps` (by loop name) caps a loop without editing its definition; the lower cap applies. A spent cap skips the
  fire and tells the operator once per day. The loop budget also counts judge tokens, and the denials of the worker
  are summed.
- **Silence token.** `loops.silentToken` (for example `NEO_SILENT`, off by default): a scheduled worker that answers
  with exactly that word sends nothing. `loops.quietAlertAfter` sends one alert after N quiet fires in a row
  (0 = never).
- **Denials.** `loops.reportDenials: true` adds one line per fire naming the tools the governor denied.
- **Preamble.** `preamble: true` gives the worker the big dispatch preamble (with the loop push rule) instead of the
  loop standing rules. `askOperator: true` AND config `loops.askOperator: true` (both default off) let the worker ask the
  operator: the run gets a `neo` MCP server with ONLY `ask_operator` (no dispatch, todo, notes or relay), and never on an
  observe fire. The decision carries the loop's project, its folder and the marker `loop:<name>` (its `orderId`). The
  worker stops; nothing resumes it. Answering the decision only records it (`answerDecision` skips any `loop:` decision:
  no session resume, no parked todo, no dispatch). The loop's NEXT fire gets an engine-rendered
  `## Operator answers since the last fire` block: this loop's decisions answered since the mark kept in ledger meta
  `loop:<name>:answersThrough` (the mark then advances). Escalations stay auto-denied. Either switch off: no `neo` server.
- **Observe mode.** A new loop starts in observe mode (`loops.observeNewLoops`, default `true`; the one W2 default
  that changes behaviour). An observe fire is read-only: no edits, no shell. The worker writes what it would change
  and the report is tagged `🔎 observe`. `/loop <name> live` lets the loop act; `/loop <name> observe` puts it back.
  The list shows `observe` and `script` marks. A loop that carries `observe` in its own definition is not changed by
  the config default.
- **Run rows.** Every fire writes a `loop_runs` row (how, mode, gate mark, outcome, tokens, cost, denials), kept
  `loops.runsKeepDays` days.

### Built-in gates

| Gate | Used by | Fires when |
|---|---|---|
| `open-decisions` | `secretary` | there is an open decision |
| `incident-sweep` | `error-sweep` | `incidents.enabled`, verify mode not `off` and the bug flow on for the project, the daily todo cap has room, and an open incident is picked (in observe mode it only lists what it would queue) |
| `incident-actions` | `incident-actions` | never wakes a worker: it reconciles the attention items for live incidents (`incidents.actionGraceDays`) and reports that |
| `pr-reactions` | `pr-reactions` | `pr.links.enabled` and a linked PR has a new failed check at its head or new review text from an allowed author; it queues one round todo per link (ADR-0097) |
| `pr-review` | `pr-review` | never wakes a loop worker, but each review is one engine model call (the reviewer): with `pr.links.enabled`, each new head of a linked PR of `review.prProjects` gets one engine review and one card per PR (plan v2 Q.3) |
| `docs-audit` | `docs-audit` | never wakes a worker: it audits the folder's docs and raises or resolves housekeeping items (ADR-0090) |
| `docs-changed` | `docs-sweep` | the last `docsAudit.lookbackHours` hours hold a commit; the commits and audit findings go into the prompt |
| `dep-updates` | `dep-updates` | `pr.deps.enabled` and dependency-update PRs are open and the set changed (or a "not now" answer is old enough); it raises the one dependency card (ADR-0097) |

### `docs-audit` and the docs sweep's gate (W4, ADR-0090)

Built on `dev`, not live. Config: `docsAudit` in `docs/CONFIG.md`. Both loops are off by default.

- **`docs-audit`** is a script-only loop (nightly, `30 4 * * *`) with the built-in gate `docs-audit`. It uses zero
  tokens and never edits a file. It checks a long CLAUDE.md, a rule file without path scopes, an ADR superseded without
  saying so, a duplicate ADR number and a link to a missing file. Each finding becomes a housekeeping item (source
  `docs`); a finding that is fixed resolves its item. A file it cannot read is recorded once as
  `docs_audit_unreadable`, and then nothing is resolved. In observe mode it lists what it would raise. An example
  definition is `docs/loops/docs-audit.example.json`.
- **`docs-sweep`** now has the built-in gate `docs-changed`. It reads `git log` for the last `docsAudit.lookbackHours`
  hours. No commit means a quiet skip and no model run. Commits mean a fire, and the gate output (the commits with
  their files, and the audit findings) goes into the prompt. A folder that is not a git repository is a gate error.

### PR reactions and dependency updates (W3, ADR-0097)

Built on `dev`, not live. Both loops are script-only built-ins (no worker, no prompt), **off by default and observed**:
`enabledByDefault: false` and `observe: true`, so a fire only reports what it would do until the operator taps
"go live" (`/loop <name> live`). Config: `pr` in `docs/CONFIG.md`.

- `pr-reactions` runs every `pr.reactions.everyMs` (default 10 minutes). For each linked PR it reads the checks, reviews
  and comments through `gh` (reads only), keeps text from allowed authors, and queues **one round todo** per link
  at a time, in a worktree on the PR's own branch (a `pr` lane). A round never pushes by itself: its push is the one
  allowed form and it asks the operator.
- `pr-review` runs at the same cadence. For each linked PR of a project in `review.prProjects` whose head is new, it
  runs the measured reviewer (ADR-0115) in a detached worktree and stores the findings for the fix rate. The findings
  go to the operator as one line and one card per PR. Only the operator's Post tap posts them as a PR comment.
- `dep-updates` runs on `pr.deps.cron` (default Mondays 09:00). It raises **one dependency card** for all open
  dependency groups; the answer queues one locally tested combined update per project. It never merges a bot branch
  and never pushes.

Neo writes nothing to GitHub by itself: a GitHub write is a publication action and needs the operator's fresh
approval (`docs/release-policy.md`). The `pr-review` card's Post tap is that approval for one comment.

### `memory-tidy` and `corrections-review` (W7, ADR-0100)

Built on `dev`, not live. Restart-gated. Both are built-in loops. Both are **off by default** and run in **observe**
mode. Each runs in the company folder with read-only tools, one iteration and a fresh session. Each has a gate
that decides if the loop fires. The worker only proposes. The operator's tap applies. See `docs/memory.md`.

| Loop | Trigger | Gate | Worker tools | Result |
| --- | --- | --- | --- | --- |
| `memory-tidy` | `autoMemory.tidy.cron` (empty = none), the Tidy button or tap | A requested project wins. Else the project with the worst index at or over `autoMemory.nearRatio`. None: quiet skip. | `history_search`, `propose_memory_edit` | One `memory_tidy` item with a diff |
| `corrections-review` | `corrections.review.cron` (`0 9 * * 1`) | Lists groups of at least `corrections.minRepeats` repeated corrections that have a new row. None: quiet skip. | `history_search`, `propose_rule` | One `proposal` item for each valid rule |

Turn one on with `/loop <name> on`. A scheduled fire in observe mode proposes nothing: it reports what it would
propose. `/loop memory-tidy live` ends observe for the scheduled fires. A **requested** tidy (the Tidy button, the
`tidy` tap, `/memory tidy`) runs live even in observe mode; the worker is still read-only and only proposes. Only one
`memory-tidy` fire runs at a time: a second request answers "already running" and its request stays written. The token guards are `autoMemory.tidy.maxTokens` and
`corrections.review.maxTokens`.

### `compat-matrix` (W6, ADR-0103)

Built on `dev`, not live. Restart-gated. A built-in, script-only loop. It is **off by default** and starts in **observe**
mode. It uses zero tokens and never edits a file. Trigger: `0 5 * * *`.

For each API with an accepted provider, it finds each environment where the provider and a consumer are both live. It runs
the consumer's contract checks at the consumer's live commit against the provider's live contract, through the verify hub.
It runs at most `verify.contracts.matrix.maxCellsPerRun` new cells for each run. A cell it has run before is free.

| Cell result | Item |
| --- | --- |
| fail | `compat_broken` for the consumer, per API and environment (needs you) |
| unchecked | `compat_unchecked` (housekeeping) |
| pass | Both items of that cell resolve |

If a result is "unavailable", a live version is unknown, or a cell is over the cap, nothing changes and the item stays open.
Turn it on with `/loop compat-matrix on`. See `docs/changesets.md`.

### `golden-replay` (ADR-0114)

Built on `dev`, not live. Restart-gated. A built-in, script-only loop. It is **off by default** and starts in **observe**
mode. The gate itself uses zero tokens; the golden runs it starts spend tokens. Trigger: `replay.golden.cron`
(default `15 2 * * *`).

The gate checks these steps in order. The first "no" stops the fire quietly:

1. `replay.enabled` and `replay.golden.enabled` are both true.
2. Pace. With `replay.golden.paceSource` `pace`, the P0 pace signal (ADR-0113) must allow background work. Until P0 is
   live there is no signal, so the gate holds. With `guard`, the window guard must not hold background work and the API
   cooldown must be off.
3. Budget. The replay spend of the last 24 hours is under `nightTokens`, and of the last 7 days under `weekTokens`.
   A cap of 0 means no golden run.
4. Rotation. It picks `entriesPerNight` entries of `replay.golden.cohort`: the fewest graded runs under the harness of
   the batch first, then the oldest last run, then the lowest todo id.
5. It starts one batch: each picked entry `runsPerEntry` times. Before each run the runner asks pace and budget again;
   a "no" ends the batch. A run that has started is never cut.

The fire line is `golden batch <id>: N entries × R runs`. In observe mode the fire lists the plan and starts nothing.
With `replay.golden.candidate` set, the batch runs under that `replay.candidates` patch. `/replay run <cohort>
--candidate <name>` does the same by hand. An unknown name is refused.

To switch it on: set `replay.enabled`, `replay.golden.enabled`, `nightTokens`, `weekTokens` and (until P0 is live)
`paceSource: "guard"`, reload, then `/loop golden-replay on`. After one observed fire, `/loop golden-replay live`.

### `hermes-race` (ADR-0123)

Built on `dev`, not live. Restart-gated. A built-in, script-only loop, **off by default**, starts in **observe** mode.
Trigger: `replay.hermes.cron` (default `45 3 * * 0`, once a week). It starts one golden batch under the reserved
candidate `hermes` (Hermes Agent in a container, ADR-0123), so the weekly race table gets a third column.

The gate checks, in order: `replay.enabled`, `replay.golden.enabled` and `replay.hermes.enabled`; the Hermes week cap
(`replay.hermes.weekTokens` above 0, the tokens of Hermes runs of the cohort in 7 days under it, and no timed-out
Hermes run of unknown spend in those 7 days); the harness (the
API-credit key is set, the image is built, every order size has an API model id). A "no" is a quiet skip that names the
reason. Then the same rotation as `golden-replay` (`entriesPerNight` entries, `runsPerEntry` runs each), with the cap
asked again before each run. There is no pace check: the runs use API credits, never the subscription.

To switch it on: put the API-credit key in the engine env (`NEO_CLAUDE_API_KEY`), build the image
(`docker build -t neo-hermes-race:v0.23.2 tools/replay/hermes`), set `replay.hermes.enabled`, `weekTokens` and
`models`, reload, then `/loop hermes-race on`. After one observed fire, `/loop hermes-race live`.

### Error sweep and incident actions

`error-sweep` is script-only now: nightly (03:30) the `incident-sweep` gate (it needs `incidents.enabled` and `verify.bug` on) picks the top `incidents.sweep.topN`
open incidents and queues **one bug todo per incident** (never a second one for the same incident), at most
`maxTodosPerDay`. `incident-actions` (04:15) updates the attention items of incidents that are due. Both are off by default
(`enabledByDefault: false`) and `incidents.enabled` is `false`. They never push. A custom per-project version:
`docs/loops/error-sweep.example.json`. Sources, states and the data policy (production is never read by default,
`observability.prodTelemetry: "never"`): `docs/CONFIG.md` -> `incidents`.

### Bisect

A worker that must find the commit that broke something follows `docs/loops/bisect.prompt.md` (oracle script, then
`git bisect run` in a detached worktree).

## The `usage-meter` loop (ADR-0113)

Script-only and hourly: `docs/loops/usage-meter.json` runs `bun --no-env-file tools/usage/meter.ts book`, which books the
operator's direct Claude Code sessions in the spend journal and refreshes the meter findings. It needs ledger v32 (the
meter refuses an older ledger with exit 2, a gate error). Off by default. Details: `docs/usage-meter.md`.

## Caveats

- **Goal design is the hard part.** Verifiable goals work great; LLM-judge goals are brittle.
- **Not for day-0 feature building.** "Loop until you build a permissioning system" doesn't work —
  the agent's direction is unpredictable. Loops are for **convergence to a measurable state**, not
  open-ended creation.
- **Loops are expensive.** They churn tokens autonomously — minutes to *days*. Watch the budget.

## How this maps to Neo (why we saved this)

Neo's company-engine autonomy is a loop runtime, and the existing pieces already line up:

- **Trigger** = a department's cron schedule, a board event (new/assigned task), or a manual order.
- **Action** = work a board task via a governed SDK worker — exactly what Neo does today per `/open`.
- **Goal** = verifiable (the task's `bun test`/`tsc` green, an acceptance check, the board drained) or
  LLM-judge (the worker reports done). **Prefer verifiable goals for Neo's loops**; reserve LLM-judge
  for refactor/docs-style sweeps.
- **Governance still applies every iteration** — firewall + approval gate + usage guard. Loops remove
  the human from the *kickoff*, not from the irreversible/external actions, which still escalate.
- **Cost guard is load-bearing here** — loops are token-hungry, so gate loop-driven background work on
  the usage/interactive-reserve guard, never draining the plan you use yourself.
- **The board makes loops safe + resumable** — progress lives on the board, not in a session, so a
  loop survives idle-close / restart. That reuses Neo's existing idle-close + resume.

**First loops worth shipping in Neo** (each a department/scheduler behavior, verifiable-goal first):
nightly **docs-sweep** per active project · **error-sweep** over a project's logs · a **test/coverage**
loop that runs until green before a board task is marked done.

This is the design backbone for the scheduler when we build the company engine.

## Not everything scheduled is a loop

A loop's action is an AI worker. A **fixed procedure** with no judgment in it must not depend on
one, so it is an engine job on the same trigger code instead. The first one is the **toolchain
updater** (ADR-0009, `src/engine/updater.ts`): an `interval` trigger (`updates.everyMs`, default
24 h) checked on the daemon heartbeat with the loop runtime's own `isDue`. It uses no worker and
no budget. Its last run is read from the ledger. It is steered with `/updates`, not `/loop`. See
`docs/CONFIG.md` → "Toolchain updates".

## When a loop waits for a busy folder (roadmap step 10)

A folder is busy for a loop only while a session in it is **mid-turn** (`SessionControl.active()`, the
signal `liveness.ts` uses). An open session sitting between turns does not block, because its registry
status stays `running` for its whole life. A session still starting (no worker attached) counts as busy.
A loop never waits for a session it cannot conflict with: a script-only loop (`opensFolder` false) and a
read-only fire (observe mode, `conflictsWithSession` false). The budget throttle still applies to
read-only fires. A busy skip is not a run: `lastRun` stays unset, so the loop is retried at the next
tick (60 s). If a loop stays skipped busy for longer than its period (its interval; 24 h for a cron), the
scheduler records a `loop_starved` event and alerts the operator once for that streak.

## Neo Solo continuation

The operator requested a 15-minute continuation interval on 2026-12-18. The [definition](loops/neo-solo-continue.json) and [brief](loops/neo-solo-continue.prompt.md) use the Neo scheduler and retain its reserve, cooldown and operator controls. Each eligible fire starts one worker with the current handoff and backlog. The worker can finish multiple items. The schedule can slip when the host is busy or quota is held.

The [gate](../tools/ops/solo-continue.ts) reads the tracker and recent ledger state. It skips competing project tasks and unfinished worker fires, refuses an unknown or API-funded selection, and allows one initial read-only assessment. Use `/loop neo-solo-continue live` as the operator to allow local edits. Use `/loop neo-solo-continue off` to suspend future fires.

When every remaining item requires external authority or evidence, set the top-level `continuation` field of the [tracker](superpowers/plans/neo-solo-progress.json) to `"waiting"`. The scheduler keeps checking without launching another worker. Record the new scope separately before setting it to `"active"`. The command goal requires all backlog IDs marked `Verified` with evidence notes. Review the evidence independently. Completion leaves the gate quiet and grants no release authority.

# Neo — MVP Implementation Plan (locked)

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development`
> (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax. Read `CLAUDE.md` first.

**Goal:** Neo is a personal work *engine*. You give it an order ("open this project and do X") and
it opens the project as a headless coding-agent worker (Claude Agent SDK by default; OpenAI Codex
SDK optionally), governs the work deterministically, and streams progress back over Telegram — no
`cd`, no terminal, no tmux.

**Architecture:** Three layers — Frontend (channels) → Engine (deterministic: orders, provider
routing, governance, budget, ledger) → Worker (coding-agent SDK in a folder). AI decides; the engine
acts and governs.

**Tech Stack:** Bun + TypeScript · `@anthropic-ai/claude-agent-sdk` · `@openai/codex-sdk` · grammy
(Telegram) · bun:sqlite (ledger) · MCP (worker→engine callback channel).

**Decision (locked):** New project (not an evolution of operant). Port the proven, model-agnostic
modules from `/home/operant`; drop its tmux/shim/socket/scraper spine. See `CLAUDE.md` → "Why these
decisions."

---

## Global Constraints (copied into every task's context)

- **PROVIDER FIREWALL (compliance, enforced in engine code — never a prompt):**
  - **Operator SDK (`providers.ownWork`)** → only Neo's own work. Default `subscription` uses the
    Claude Agent SDK and draws from your normal Claude subscription usage limits today; `codex` uses
    the OpenAI Codex SDK. The Anthropic monthly-credit change is **paused** — build **no** credit
    accounting (YAGNI). Provider choice stays in `config` so a future plan change is a flip.
  - **Gemini** → all customer-direct interaction. The router must **refuse in code** to route
    `source: "customer"` to the subscription. Never offer customers a Claude login.
- **BUDGET GUARD:** background SDK work shares your subscription pool — reserve interactive headroom
  (`subscriptionInteractiveReservePct`); never drain the plan you use yourself.
- **APPROVAL GATE:** irreversible/external actions escalate to Neo before running.
- **Secrets** in `.env` (gitignored, `chmod 600`); runtime data under `company/` gitignored.
- `bun test` + `bunx tsc --noEmit` GREEN before any task is "done." Commit per logical piece.

## Port / build / drop (from operant)

| Disposition | Modules | Why |
|---|---|---|
| **Port (trim)** | `store.ts`→`ledger.ts`, `finance.ts`, `frontends/telegram.ts`, `config.ts` pattern, `autopilot-risk` keywords | Proven, model-agnostic. |
| **Build fresh** | `engine/session-runner.ts` (SDK), `provider-router.ts`, `governor.ts`, `orders.ts`, `budget.ts` | The new SDK execution core + firewall. |
| **Drop** | `screen-manager.ts`, `shim.ts`, `socket-server.ts`, `autopilot.ts`, `autopilot-parser.ts` | Existed only to puppet the interactive CLI. |

## Current local acceptance

Run `bun --no-env-file tools/mvp-check.ts` from the repository root with dependencies installed and Playwright Chromium available. The [runner](tools/mvp-check.ts) runs the following groups in order with temporary home directories. It continues after a failure and exits unsuccessfully if a group fails, skips tests or omits expected files.

| Phase | Local evidence |
| --- | --- |
| 0 | Configuration defaults and acceptance checks |
| 1 | Orders, routing, governor, ledger migration, recovery, retention, durable replies, Git change measurement, Telegram commands, daemon admission and Codex boundaries |
| 2 | Sessions, cross-SDK resume, queue waits, worker capacity, handoffs, command delivery, worker input, activity, usage, headroom, context, indexing, telemetry, graceful reload and skill selection |
| 3 | Admin authentication, sessions, streaming, history search, rendering and browser input while the console loads |
| Loops | Goals, triggers, scheduling, heartbeat fault handling, disk guard launches, memory alerts, authoring and persistence |
| 3b | Gateway access, provider isolation, simulated drafts, late failures and approval checks |
| 4 | Dashboard, project lists, attention counts, Workspace evidence, planner and browser checks in English and Arabic |

The phase notes below record historical milestones. Their counts and live observations apply to those revisions. The local run does not contact live providers, validate the deployed domain, deliver email or start the production daemon. For the separate 44-ticket backlog see [Solo acceptance](docs/solo-implementation.md#local-acceptance-for-one-operator).

## Implementation map

- [Daemon](src/daemon.ts), [configuration](src/config.ts) and [types](src/types.ts) connect the frontends to the engine.
- [Orders](src/engine/orders.ts), [routing](src/engine/provider-router.ts) and the [pipeline](src/engine/pipeline.ts) handle operator requests.
- The [session runner](src/engine/session-runner.ts) implements both SDK adapters. [Governance](src/engine/governor.ts), [headroom](src/engine/budget.ts), the [registry](src/engine/registry.ts) and [ledger](src/engine/ledger.ts) enforce and record work.
- [Telegram](src/frontends/telegram.ts) and the [web console](src/frontends/web.ts) share engine state.

---

## Phase 0 — Scaffold + verify the SDK  *(verified during initial development)*

- [x] git init, `package.json`/`tsconfig`/`bunfig`/`.gitignore`/`.env.example`, dirs.
- [x] Typed module stubs + real `config.ts`/`types.ts` + runnable `daemon.ts` banner + smoke test.
- [x] `bun install` — Agent SDK `0.3.183`, grammy `1.44.0`, `@types/bun`, `typescript`.
- [x] `bunx tsc --noEmit` + `bun test` green; `bun run src/daemon.ts` banner runs.
- [x] **Live spike (passed)** — `query()` ran headless against a scratch folder: `canUseTool` fired,
      `Bash` denied, `hello.txt` written, the folder's `CLAUDE.md` loaded and honored (MARKER.txt),
      messages streamed as structured objects, `result` subtype `success`. Findings in
      `docs/sdk-notes.md` (key gotcha: the `allow` decision MUST echo `updatedInput`). Spike deleted.

**Phase 0 complete — Phase 1 builds on `docs/sdk-notes.md`.**

## Phase 1 — Walking skeleton: order → open project → govern → stream back  *(the MVP — DONE ✅)*

**Status: complete.** All 8 tasks implemented TDD (`bun test` green, `tsc` clean). Verified
end-to-end with a real SDK run: `/open <folder> <task>` → parse → route (firewall) → headless
Claude worker opened the folder → governed via `canUseTool` → wrote the file → outcome recorded.
The frontend-agnostic pipeline lives in `engine/pipeline.ts`; Telegram is thin grammy glue.

Eight TDD tasks (each: failing test → minimal code → green → commit):

1. **`orders.parseOrder`** — `"/open <folder> <task>"` → `Order`; reject missing/nonexistent folder.
2. **`provider-router.route`** — `source:"neo"`→`{provider:"subscription"}`; `source:"customer"`→
   `{refuse}`. Assert the firewall refusal in a test.
3. **`governor.decide`** — auto-allow `SAFE_TOOLS`; escalate `Bash` matching `RISKY_BASH`; test each
   branch.
4. **`budget.createMeter`** — under reserve → no throttle; over → throttle.
5. **`session-runner.runOrder`** — opens `order.folder` via the SDK, wires `canUseTool →
   governor.decide` (escalations bubble to `onEscalation` and block until answered), streams to
   `onMessage`, returns result. TDD with `query()` mocked.
6. **`ledger`** — `recordOrder` / `recordOutcome` / `listRecent` over bun:sqlite.
7. **`frontends/telegram`** — `/open` → parse → route → run; stream back; escalations as Allow/Deny
   inline buttons that resolve the blocked `onEscalation`.
8. **`daemon`** — wire it all; `bun run src/daemon.ts` serves the bot.

**Verification (real scratch project):** from Telegram, `/open /home/neo/scratch "add add(a,b) to
math.ts and a test"` → progress streams in → safe edits auto-approve → a `Bash` test-run escalates
→ tap Allow → tests run → outcome recorded. No tmux, no terminal, no `cd`.

## Phase 2 — Live follow-ups + resume + full budget  *(DONE ✅)*

**Status: complete** (`bun test` green — 58 tests, `tsc` clean). Built TDD in 8 tasks, one commit each,
then verified end-to-end against the **real** SDK (build-then-verify), which surfaced + fixed two
shaping bugs (see `docs/sdk-notes.md` → Phase 2):

- **T2.1 registry** — concurrent live sessions keyed by order id, addressable by name + chat.
- **T2.2 budget** — rolling-window meter + `spent`/`remaining` for `/status`.
- **T2.3 session-runner** — `startOrder`: streaming input channel + `followUp`/`interrupt` handle.
- **T2.4 session-runner** — `resume` option + `onCost` callback.
- **T2.5 ledger** — persist + look up the SDK session id (resume target).
- **T2.6 idle watchdog** — `sweepIdle` closes stale sessions, persists their id; registry holds control handles.
- **T2.7 pipeline** — `handleMessage`: follow-up routing · resume · budget gate · register + supervise.
- **T2.8 commands + daemon** — `/status` + `/kill`; daemon owns the shared registry + meter + idle sweep.

**Verified (real SDK run):** a live `/open` worker created a file; a follow-up pushed into the
*running* session created a second file; `interrupt()` resolved cleanly; `resume` continued the same
session and recalled its prior work. Firewall assertion preserved (customer → never the subscription).

## Phase 3 — Operator web console  *(DONE ✅ — reprioritized)*

**Status: complete** (`bun test` green — 82 tests, `tsc` clean; live-verified over the real domain).
Reprioritized from the Gemini customer path to a **second operator frontend**: a web console at
`neo.example.com` where Neo talks to the engine exactly like Telegram (`source:"neo"` → Agent
SDK on the subscription). The engine is unchanged — the web frontend is thin glue over the existing
`handleMessage`, sharing the registry/meter/ledger/admin with Telegram. Built TDD in 7 tasks:

- **T3.1 admin** — trust-on-first-use: the first Telegram id to message claims admin; only that id
  acts on both the bot and the web login.
- **T3.2 telegram-auth** — verify the Telegram Login Widget hash (key `SHA256(bot_token)`) + freshness.
- **T3.3 web-session** — stateless HMAC-signed session cookies.
- **T3.4 web-channel** — adapter driving `handleMessage` from the web, streaming worker output +
  escalations as events (SSE), resolving Allow/Deny out-of-band.
- **T3.5 frontends/web** — `Bun.serve` app (login/console UI); auth + routing unit-tested via `fetch`.
- **T3.6 daemon** — Telegram gate swapped to the TOFU admin; daemon owns admin + web session stores,
  resolves the bot @username, serves the console on the configured `WEB_HOST:WEB_PORT` (default `127.0.0.1:3003`).
- **T3.7 reverse proxy** — front the console with your own TLS proxy (e.g. Traefik) → `PUBLIC_URL` (e.g. `neo.example.com`).
  Live-verified: HTTPS 200 + valid cert + login page over the real domain.

## Loop runtime — trigger → action → goal  *(DONE ✅ — the autonomy backbone)*

**Status: complete** (`bun test` green, `tsc` clean). The company-engine autonomy from `docs/loops.md`
is now engine-native: autonomous loops run through the **same governed worker** (firewall + approval
gate + budget every iteration; escalations auto-deny, so loops never push/deploy). Built TDD per the
plan (`docs/superpowers/plans/2026-06-26-loop-runtime.md`; design
`docs/superpowers/specs/2026-06-26-loop-runtime-design.md`):

- **`goal.ts`** — `Goal` union: verifiable command (deterministic check) + LLM-judge (read-only
  worker via `disallowedTools`); `makeGoalCheck` resolves either to a `met` boolean.
- **`trigger.ts`** — `Trigger` union (manual / interval / cron) + a dependency-free 5-field cron
  matcher (`isDue`).
- **`loop-runner.ts` / `project-loop.ts`** — iterate the worker toward the goal under `Bounds`
  (`maxIterations` + `budgetUsd`); stop on goal-met, bound, or throttle, with `spentUsd` accounting.
- **`scheduler.ts`** — deterministic tick: fire a loop only when **due + enabled + a free slot +
  unthrottled**. `LoopStateStore` (ledger) persists each loop's `enabled` + `lastRun`.
- **`loops.ts`** — a code-defined loop library (including `green`, `error-sweep` and `docs-sweep`) + the `/loop` command (list · run-now · `on|off` a schedule).
- **`daemon.ts`** — derives the scheduler tick from [active triggers](src/engine/heartbeat.ts) (`NEO_LOOP_SCHEDULER`, default on), wiring the
  ledger as the state store and the meter as the throttle, and streaming each scheduled fire's worker
  text to the operator's Telegram chat (`startScheduledLoop` → `sendOperatorLine`, `#project`-tagged;
  silent when a fire emits nothing; falls back to daemon stdout with no admin/token).

- **`tools/create-loop.ts`** — author or edit a loop definition from the CLI through the same
  validated path the console uses (`validateLoopInput` → `createLoop` → ledger `loop_defs`), because
  `/api/loop/*` is admin-session-gated. `promptFile` keeps a long standing brief in reviewable
  markdown. Checked-in definitions live in `docs/loops/`.

**Data-driven loop CRUD — DONE ✅ (2026-06-28).** Loop *definitions* are data: `effectiveLoops()`
reads built-ins ∪ custom fresh on every tick, so authoring or editing a loop needs **no restart**.
Built-ins stay run/toggle-only. Design + plan:
`docs/superpowers/specs/2026-06-27-loop-crud-design.md`,
`docs/superpowers/plans/2026-06-28-loop-crud.md`.

**A loop prompt is a standing brief (ADR 0004).** `runProjectLoop` puts `LoopDef.prompt` into
`Order.task` verbatim, so a loop gets no dispatch preamble and no `ask_operator`. The prompt must
carry the engineering baseline, the project's own rules and the governance envelope itself.

## Phase 3b — Customer email through Gemini · built locally

- [x] Receive email through the authenticated gateway and keep messages as inbox data.
- [x] On an explicit Draft action, route a customer order to the opt-in Gemini adapter. The engine can only stage a draft. The general worker pipeline still refuses customer orders.
- [x] Exercise authentication, Solo refusal, wrong providers, stale drafts and provider errors with a fake transport. No subscription call or automatic send.

The gateway and the operator retain their existing roles. No live Gemini call was made.

## Phase 4 — Operator dashboard, finance, reminders and board · built locally

- [x] Retain the console dashboard and the multi-project Workspace with revision, checks, dependencies and decision controls.
- [x] Add an optional private SQLite planner for outstanding payables, receivables and reminders. Totals stay separate by currency.
- [x] Test the English desktop and Arabic phone interfaces, due reminders, closure, persistence, duplicate submissions and access controls.

See [setup and limits](docs/roadmap-features.md) and [ADR 0137](docs/adr/0137-email-and-planner.md). Activation and live verification are separate from the local build.

---

## Decisions that affect the remaining work

- [ADR 0133](docs/adr/0133-keep-a-single-scheduler.md) keeps the Bun scheduler and SQLite. N18–N22 are parked in the separate Solo backlog.
- [ADR 0100](docs/adr/0100-auto-memory-is-the-one-project-memory-and-a-repeated-correction-becomes-a-proposed-rule.md) retired the second memory system proposed in the earlier context design. [ADR 0112](docs/adr/0112-worker-skill-sets-keep-project-skills.md) defines current skill filtering.
- [ADR 0137](docs/adr/0137-email-and-planner.md) keeps email drafting and the planner opt-in. The local checks use a simulated provider. Live activation and deployment remain separate under the [release policy](docs/release-policy.md).

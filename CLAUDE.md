# Neo

Neo is a personal work **engine**: an order opens a headless coding-agent worker (Claude Agent SDK
by default, OpenAI Codex SDK optionally). It governs work deterministically and streams progress
over a channel (Telegram first). No `cd`, no terminal, no tmux.

**Core principle:** AI *decides*, anywhere it helps (operator, 2026-10-28): a worker, the chief of staff
picking a lane, a judge (Claude, Jev or ScaleDown; provider in config). The engine *acts, governs and
enforces* every decision deterministically, failing closed. Customer-tainted input never reaches Claude.

Neo succeeds **operant** (`/home/operant`) on the Agent SDK, dropping the tmux/socket/scraper spine.

## Architecture (three layers)

```
Frontend  (Telegram / email / WhatsApp)            ← you talk to projects here
   ↕
Engine    (orders · provider routing · governance  ← deterministic. THIS repo's job.
           · budget · ledger)
   ↕  query(task, { cwd, canUseTool, mcpServers, settingSources })
Worker    (Claude Agent SDK by default, or Codex    ← does the actual project work
           SDK when selected in config)
```

## Rules that live in CODE, not prompts (the compliance firewall)

These are enforced by `src/engine/provider-router.ts` and `governor.ts` — never by trusting a
prompt:

- **Your own work → configured operator SDK** (Claude Agent SDK on your subscription by default;
  OpenAI Codex SDK when `providers.ownWork` is `"codex"`). The Claude default draws from your normal
  subscription usage limits. Operator order (2026-11-08): also offer an explicit Claude API-credit
  mode, using the same governed SDK with `NEO_CLAUDE_API_KEY`; subscription stays the default.
  `/sdk claude` selects subscription; `/sdk claude-api` selects the linked Console credit balance.
  Never fall back between billing modes or build speculative credit/overflow accounting.
- **Customer-direct work (email/WhatsApp/web) → Gemini.** A customer must never touch the
  subscription, and Neo must never offer customers a Claude login. The router must **refuse, in
  code**, any attempt to route `source: "customer"` to the subscription.
- **Budget guard:** background SDK work shares your subscription pool, so reserve interactive
  headroom — never drain the plan you use yourself (`subscriptionInteractiveReservePct`).
- **Approval gate (hardened):** the governor is default-ESCALATE — unknown tools, foreign MCP
  tools and WebFetch all ask Neo (autonomous paths auto-deny). Out-of-folder Write/Edit is
  pre-approved for own work by operator order (`governor.outOfFolderWrites`, ADR-0012); customer
  work stays path-fenced to the project folder. A pending approval reminds the operator, then
  denies on timeout. Customer-tainted briefs (inbox
  drafting) run with **zero tools** (`TAINTED_DISALLOWED_TOOLS` + no MCP): customer email text
  never reaches a worker that can act. Operator-mediated drafting on Claude is own-work
  (Neo reviews/edits/sends every reply); direct customer I/O stays off the subscription.

## Current status

Phases 1-3 are done and many engine features are live or restart-gated (project notes with
questions and live notes, the tools catalogue, loops, plans, context policy, memory Phase 2). The
feature-by-feature list is in `docs/HISTORY.md` ("Status list moved from CLAUDE.md").

Next: harden the Codex SDK adapter (Codex uses sandbox/approval policy, not `canUseTool`), later
context-efficiency phases (2026-07-23 spec), then **Phase 3b** (deferred Gemini customer path), then
Phase 4 (finance/board). Keep building **phase by phase, TDD**, per `MVP-PLAN.md`.

## How to work here

- **Stack:** Bun + TypeScript. `bun install` · `bun test` · `bunx tsc --noEmit` · `bun run
  src/daemon.ts`.
- **Done means live (ADR-0054).** A fix on `dev` is "built on dev, not live" until the running build
  contains it (`git merge-base --is-ancestor <commit> <boot head>`). `/list`, `/gated` and the
  console header show how far `dev` is ahead. Never report it as fixed before then.
- **Follow `MVP-PLAN.md`** in order. Write the failing test first, then the minimal code (TDD).
  `bunx tsc --noEmit` + `bun test` must be green before any task is "done." Commit per logical piece.
- **Port the proven code from `/home/operant`** — don't rebuild it: `store.ts` → `ledger.ts`,
  `finance.ts`, `/home/operant/frontends/telegram.ts`, the `config.ts` precedence pattern, risk keywords from
  `autopilot-risk.ts`. **Do NOT port** `screen-manager.ts`, `shim.ts`, `socket-server.ts`,
  `autopilot.ts`, `autopilot-parser.ts` — they exist only to puppet the interactive CLI and are
  deleted by design.
- **Verified Agent SDK surface:** `@anthropic-ai/claude-agent-sdk`, `query({ prompt, options })`.
  Load user/project settings and all skills; use the Claude Code system preset, `canUseTool`,
  MCP servers and resume. User settings load `~/.claude` plugins/skills; project settings load its
  CLAUDE.md/.mcp.json/settings. Full options and event shapes: `src/engine/session-runner.ts` and
  `docs/sdk-notes.md`; upstream: https://code.claude.com/docs/en/agent-sdk/typescript.

## Engineering baseline (operator hard rule, 2026-09-18 — every project, every dispatch brief)

Code that is not industry-standard is a **failure / no-go**, even when it works:

1. **Standard i18n translation files** (react-i18next or the stack's equivalent: one catalogue per
   locale, namespaced keys, AR+EN complete). No literal user-facing strings in components, no
   bespoke translation mechanism.
2. **`.env` + environments**; everything **starts as dev** by default (fail closed to dev-safe
   behaviour, never to prod).
3. **Everything runs in Docker.**
4. **No hardcoding** — values live in env/DB/config.
5. **Read the existing code first and REUSE it** — extend what exists; never a second implementation.
6. **Production-grade, tested code; the best technology** (not the quickest hack), the choice in an ADR. Plus:
   plan by order size (ADR-0072: big = rich plans + `planner`) and finish non-stop — ADR-0063, `standing-rules.ts`.

The dispatch preamble (`briefWithProjectDocs` in `src/engine/dispatch.ts`) carries this baseline:
workers in other folders load that project's CLAUDE.md. Don't re-type the baseline into briefs.

## Publication and CI/CD permission (operator, 2026-11-03)

Effective immediately, everywhere including eticket-v3: no publication or CI/CD without **fresh
explicit operator approval** for the specific action and its downstream effects. This covers Git
push/merge (including local merges and `git pull`), workflow launch/retry, image/artifact publication and deployment. All earlier
standing publication/deploy permissions in this conversation are superseded, including Mirshad
#1113, WIP pushes, branch cleanup and publication of policy edits. Automatic main-release automation
is not permission; do not push to trigger it. Local edits/tests/builds/commits remain
allowed. This task is local-only: no push, CI trigger, remote CI configuration change or restart.
Relay to active workers through supported tools; safely stop pending publication where permitted,
never abruptly interrupt an in-flight DB migration. Report running workflows and request the
necessary next action. See [release policy](docs/release-policy.md) and ADR-0081.

## GitHub protection policy (operator, 2026-11-02)

Native GitHub branch protection/rulesets and paid protection features are **optional hardening**,
including private repositories; never make them prerequisites to publication/deployment or demand
a paid upgrade. Preserve configured protection and independent CI/test/security gates, least-privilege
secrets, verified source/image identity, backups/migrations, release concurrency, health and rollback.
This adds no approval gate or deployment authority. See [release policy](docs/release-policy.md)
and ADR-0079; the shared dispatch/advice rule lives in `src/engine/standing-rules.ts`.

## Security checks (ADR-0024)

The kit in `tools/security/` scans at four layers: each edited file (Claude Code hook), pre-commit,
pre-push, and a nightly sweep (`docs/loops/security-sweep.json`). Only NEW high or critical findings
block; a project's existing findings are its baseline (`.security/baseline.json`). Every scanner
runs in a digest-pinned Docker image; a missing Docker only warns.

- The host is a dev server but public, so the bar is a public server's, not a laptop's.
- Install for all sessions: `bun tools/security/install.ts`. Turn on for a repo:
  `bun ~/.claude/security/init.ts <repo>`. Full reference: `docs/security-checks.md`.
- The rules for every session live in `~/.claude/CLAUDE.md` and, for workers, in the dispatch
  preamble. Don't re-type them into briefs.

## Conventions

- **Secrets** in `.env` (gitignored, `chmod 600`). Runtime/tenant data under `company/` is
  gitignored. Never commit keys or echo them into logs/replies.
- **Machine-local state never touches tracked files** — `git pull` on any deployment must always be
  conflict-free. Deployment specifics go in untracked files: secrets in `.env`, knobs in
  `config.json` (e.g. `companyFolder`), personal agent notes in `CLAUDE.local.md` (auto-loaded by
  Claude Code, gitignored). Tools that inject into tracked files must be told not to — keep any
  tool-generated instruction blocks in `CLAUDE.local.md`, never in tracked docs.
- **AI decides, code enforces.** An AI decision (worker, chief of staff, judge) is always checked and
  enforced by deterministic engine code, with a fail-closed fallback (operator, 2026-10-28).
- Operator is addressed as **Neo** (not "Mahdi" — that's only the repo-author handle).
- Commits and PRs carry no AI attribution lines (operator, 2026-11-06); the global settings key
  `attribution` (`~/.claude/settings.json`) enforces it.

## Workflow patterns

- **Skillify recurring work.** Turn repeated reviews, release checks and ports into skills/commands;
  use the existing `superpowers` skills.
- **Loops are the product model.** Automation: `trigger → prompt`; loop: `trigger → action → goal`.
  Schedule departments by that shape. Docs-sweep syncs the day's diff; error-sweep diagnoses logs;
  coverage loops write tests until green. Keep tests, docs and diagnostic logs current.
- **Be concise.** Use short, plain-English summaries, including progress reports.
- **Isolate parallel work in worktrees.** Batch merges/deploys carefully. Create a worktree only
  when needed or clearly best; remove its folder with `git worktree remove` as soon as work is done
  (operator, 2026-10-05). Keep the branch; `/home/neo` is the only permanent Neo folder.

## Why these decisions (so you don't relitigate them)

- **New project:** build clean on the SDK and port only proven, model-agnostic operant modules;
  its socket-server/shim/tmux/scraper spine would carry dead abstractions.
- **Agent SDK, not Managed Agents:** the SDK runs on *your* server against *your* `/home` folders,
  on *your* subscription. Managed Agents runs in a remote sandbox that can't see your files.
- **Gemini for customers:** customer-facing usage must not draw on the personal Claude subscription.
- **Subscription use is confirmed compliant — DO NOT re-litigate (Anthropic support, 2026-06-20):**
  a personal, single-user, self-hosted Agent-SDK daemon — *including* scheduled/autonomous automation
  and client-*motivated* work (you own the output) — is "ordinary individual usage" covered by the Max
  subscription; **no API key needed.** (The credit change announced 2026-06-15 is paused.) The
  invariant that keeps it compliant, in support's words: **"Claude never touches clients directly"** —
  it only does *your* own work; direct customer-facing I/O (email/WhatsApp reading + reply) stays on
  Gemini (that's all the firewall enforces). Don't change authentication on compliance grounds or
  narrow autonomy. The operator's explicit API-credit choice above is independent of this rule.

## Map

- `MVP-PLAN.md` — the phased build plan; Phases 0–3 and the loop runtime are complete.
- `src/` — engine modules; each file header states its responsibility + its Phase 1 TODO.
- `/home/operant` — the predecessor. Mine it for proven code to port.
- `docs/loops.md` — loops & automations (trigger → action → goal); the scheduler autonomy model.
- `tools/create-loop.ts` — author or edit a loop from the CLI through the engine's own validated path
  (the web CRUD is admin-session-gated, so an agent in this repo cannot use it). Never write
  `loop_defs` by hand. Checked-in definitions live in `docs/loops/`.
- `docs/HISTORY.md` — the phase-by-phase build narrative (moved out of this file to stay lean).
- `docs/CONFIG.md` — full config reference (env vars + `config.json` knobs).
- `tools/security/` + `docs/security-checks.md` — scan layers, install/init, nightly sweep (ADR-0024).
- `tools/browser/` + `docs/browser.md` — the shared, memory-capped browser workers attach to (ADR-0032).
- `src/engine/project-notes.ts` — project notes (ADR-0043): send/list/show/ack/resolve/withdraw, the
  notes block a fresh session starts with, resolution from facts; the `project_notes` worker tool.
  Questions + consult runs: `src/engine/consult.ts` (ADR-0050); tool cards + recipes: `docs/tools/`, `tools_for`,
  usage ranking, skillify items, `tools/catalogue/misses.ts` for the `tools-enrich` loop (ADR-0044).
- `tools/threads/sweep.ts` + `src/engine/waiting-sweep.ts` — hourly checked-evidence closure and
  one reminder per change (ADR-0045, loop `waiting-sweep`).
- `tools/disk/` — disk-cleanup: Tier A automatic, Tier B approved ids (ADR-0040/0041, `docs/loops.md`).

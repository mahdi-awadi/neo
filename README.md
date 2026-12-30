# Neo

**A personal work engine on coding-agent SDKs: Claude Agent SDK by default, OpenAI Codex SDK optionally.**
You give Neo an order over a channel ("open this project and do X"); it opens the project as a
governed, headless worker, drives the work
deterministically, and streams progress back to you. No `cd`, no terminal, no tmux.

**Core principle:** AI *decides*; the engine *acts and governs*. The engine itself contains **no
AI** — it routes, governs, meters, and records. AI lives only inside SDK workers (Claude or Codex)
and, optionally, customer-message reading (Gemini).

> Neo runs the Agent SDK on **your** machine against **your** folders on **your** Claude
> subscription by default. You can flip new operator work to OpenAI Codex SDK with `/sdk codex`,
> the web console switch, or `config.json`.

## Customer email and reminders

The [email and planner guide](docs/roadmap-features.md) covers two optional features. Gemini can prepare email drafts for review outside Solo mode. Workspace can track reminders and outstanding amounts locally, including in Solo mode. Both features default to off.

## Try the multi-project workspace

For the [local acceptance suite and prerequisites](docs/solo-implementation.md#local-acceptance-for-one-operator), run `bun --no-env-file tools/solo/check.ts`. It uses fixtures and requires no outside testers.

Run from a development checkout with Bun 1.3.11. This loopback demo uses ten synthetic projects, a temporary login and read-only phone pairing.

```sh
bun install --frozen-lockfile
(cd apps/web && bun install --frozen-lockfile --ignore-scripts)
NEO_WORKSPACE=1 NEO_WORKSPACE_CONNECTIONS=1 NEO_COMPANION=1 NEO_COMPANION_READ_ONLY=1 bun --no-env-file tools/console-demo/serve.ts --solo en
```

Open the printed login locally, choose **Workspace**, and select a project. Open **Operations** to inspect queue delays or try adding a disposable development connection with no credentials. Use `--solo ar` for Arabic. Keep the login URL private. Stop with Ctrl+C. For a network-disabled check using a local Docker engine, run `tools/console-demo/check-container.sh`.

[Workspace settings](docs/workspace.md) · [Mobile companion](docs/mobile.md) · [Service evidence](docs/service-evidence.md) · [API and MCP connections](docs/connection-rehearsal.md) · [Private trial](docs/solo-pilot.md) · [Implementation status](docs/solo-implementation.md)

## Architecture

```
Frontend  (Telegram / web console)                 ← you talk to projects here
   ↕
Engine    (orders · provider routing · governance  ← deterministic. no AI. THIS repo.
           · budget · ledger · loops)
   ↕  runOrder/startOrder wrapper
Worker    (Claude Agent SDK by default, or Codex    ← does the actual project work
           SDK when selected in config)
```

- **Frontends** — a Telegram bot and a web operator console, both driving the same pipeline.
- **Engine** — provider routing (a compliance firewall enforced in code), a rolling budget meter
  that reserves interactive headroom, a session registry with idle-close + resume, a governor that
  path-fences file writes and escalates risky tools, a ledger (bun:sqlite), and a `trigger → action
  → goal` **loop runtime** for autonomous work.
- **Worker** — a SDK session opened in a project folder. The default Claude adapter uses
  `@anthropic-ai/claude-agent-sdk`, loading `~/.claude` plugins/skills and that folder's
  `CLAUDE.md` / `.mcp.json` / settings. The optional Codex adapter uses `@openai/codex-sdk` threads
  with full host access for authorized operator work (ADR-0172).

## Features

- **Two operator frontends, one engine.** A Telegram bot and a web console both drive the same
  `source:"neo"` SDK pipeline — sharing the registry, budget meter, ledger, and admin. Plain
  messages stream as **follow-ups into the running worker**.
- **Full-fidelity progress stream.** Worker progress streams back as it happens — tool milestones
  plus a concise **result preview** (`↳ …`) for the meaningful tools (Bash / web / MCP / Task), so
  you see a command's output, not just that it ran. Long reports are **chunked** to fit Telegram's
  4096-char limit (never silently dropped), and the chunker is **table-aware** so a Markdown table
  survives the split and renders as an aligned block instead of raw pipes.
- **Compliance firewall, in code.** Your own work runs on the configured operator worker SDK
  (`subscription`/Claude by default, optionally `codex`); customer-direct work is refused onto the
  Claude subscription and routed to Gemini. Enforced by `provider-router.ts`, never a prompt.
- **Governed workers.** A default-escalate governor path-fences file writes to the session's project
  folder and escalates unknown/foreign MCP tools, `WebFetch`, and out-of-folder writes to the
  operator (autonomous paths auto-deny). Customer-tainted briefs run with **zero tools**.
- **Browser automation for web/UI testing.** Every operator project worker gets a headless Playwright
  MCP (isolated Chromium). The browser launches only on first tool use, and the MCP never attaches on
  the customer/ingress path.
- **Budget & usage metering.** A rolling meter reserves interactive headroom and throttles
  background work; `/usage` reports measured subscription token usage and rate-limit status read
  from Claude Code's own transcripts.
- **Live, concurrent, resumable sessions.** Each [project folder](docs/adr/0185-one-main-session-per-project-folder.md)
  has one main entry. Unrelated queued tasks start fresh SDK conversations under the same project
  name and keep your selection. Side lanes and private worktrees can run separately. Quiet
  sessions **idle-close** and persist their SDK id so a later `/open` **resumes** them. A context
  policy measures each session and hands off at safe boundaries before it fills the window.
- **One-shot project focus.** The default target is always the company; addressing a project is
  explicit and reverts after a single message (`/pin` to hold it), so stray messages never stick to a
  project. When a project is busy, the reply reports its **real status** — not an opaque "busy".
- **The "company" — an always-on default project** that answers free-text orders when nothing else
  is active, and can **dispatch** project work to governed sub-workers. A dispatch has no time limit.
  The opt-in stall monitor (off by default) aborts a truly silent worker after a wrap-up window. While queued
  work waits, Neo also stops a hung command, and then its run if the run stays silent (ADR-0167).
  The company gets a progress digest while a dispatch runs and always gets its final result,
  including where an interrupted run stopped (ADR-0007). A `sessions`
  tool gives it live awareness of every project's state. Every dispatched brief steers the worker
  through a two-phase **design → build** flow: DESIGN — sharpen the domain model into a `CONTEXT.md`
  glossary + ADRs and a spec (one clean seam) — then BUILD with TDD → verify → code-review. The same
  engine-owned preamble carries the **engineering baseline** (see `CLAUDE.md`), so the rule reaches
  every worker whatever the brief says — a worker sent into another folder never loads this repo's
  `CLAUDE.md`.
- **Per-project todo queue.** A brief for a busy project waits as a durable todo in the ledger and
  starts when the current dispatch settles, one by one (ADR-0008). `/todo` and the web Queue tab
  show and steer it.
- **Priority routing + a decisions queue — nothing blocking is lost.** Every outbound line gets a
  deterministic priority (`decision`/`alert`/`result`/`progress`/`done`, AI-free), rendered with a
  consistent colored accent (decision 🔵, alert 🔴, result ✅, done 🟢; progress is the silent
  firehose). Blocking questions, escalations, failures, and important **results** (a finished
  dispatch — shipped/fixed/committed) route to a high-priority **Decisions** channel you keep
  unmuted (`decisionsChatId`), while routine progress and interactive-turn `done` replies stay in
  the muted firehose. The `result`/`done` split is by call site (a walked-away background job vs. a
  reply in a live DM), never by reading prose, so the group stays high-signal. A worker raises ONE
  **decision card** with the `ask_operator` tool, written for a non-technical reader: a plain title,
  the context, 2–5 options each with a short label and an explanation of what it does, and the
  recommended option with a reason (ADR-0049). The engine rejects a card with a blank part, an
  over-long label or unexplained jargon (an ADR number, a code name), and tells the worker what to
  rewrite. The card shows all of it: numbered options, the recommended one ⭐, tappable buttons,
  optional `multiSelect`, always an implicit free-form "Other". The SDK's native structured-question
  tool is redirected to `ask_operator`. A decision is tracked in a durable queue that survives a
  restart. **Answering** — a tapped button (or several,
  then Submit), a typed answer, or a plain reply to the decision message — resolves it and **resumes
  the raising project**. An opt-in **secretary** loop (latest model) digests the open queue to the
  Decisions channel on a cadence and escalates stale items; silent when the queue is empty.
- **Loop runtime (autonomy).** `trigger → action → goal` loops run autonomous work through the same
  governed worker; loop **definitions are data** — author, edit, and toggle them from the web
  console with no restart.
- **Customer inbox.** Inbound customer mail queues as plain data (no auto-reply) for operator
  review — view, draft-with-agent, edit, approval-gated send, delete — from Telegram `/inbox` or the
  web console. The optional Go **gateway** (`gateway/`) bridges email/WhatsApp/voice into it.
- **Toolchain auto-updater.** A deterministic heartbeat job (default every 24 h) keeps the Agent SDK
  pin, Claude Code plugins and MCP servers current, verifies each change and rolls back on failure.
  It holds breaking releases for `/updates apply` and never restarts the daemon (ADR-0009).
- **Error containment.** Every unit of work contains its own failure. An engine fault goes to the
  log, an `engine_fault` event, one deduplicated alert and the company's queue. Only a startup
  failure or a final Telegram polling stop (401/409) exits (ADR-0010).
- **Graceful reload.** `/reload` (or `SIGTERM`, e.g. `systemctl restart neo`) drains running
  sessions (commit green work + WIP note), snapshots them, and exits for the supervisor to restart —
  open projects reappear as idle + resumable.

## Quick start

### Prerequisites

- **[Bun](https://bun.sh)** ≥ 1.0 (`curl -fsSL https://bun.sh/install | bash`).
- A **Claude subscription** with **[Claude Code](https://claude.com/claude-code)** installed and
  logged in — the Agent SDK runs the worker on that subscription (no API key needed).
- *(Optional)* **Codex SDK/CLI auth** if you set `providers.ownWork` to `"codex"`: use local Codex
  login or provide `CODEX_API_KEY` in the process environment.
- A **Telegram bot** — create one with [@BotFather](https://t.me/BotFather) and copy its token.
- *(Optional)* a TLS reverse proxy (Traefik/Caddy/nginx) if you want the web console on a public
  domain, and a **Gemini API key** if you run the customer-facing path.

### Install & configure

```bash
git clone https://github.com/mahdi-awadi/neo.git
cd neo
bun install

cp .env.example .env      # then edit .env — at minimum set TELEGRAM_TOKEN
chmod 600 .env
# optional: cp config.example.json config.json  (structured, non-secret knobs)
```

At minimum set `TELEGRAM_TOKEN` in `.env`. For the web console also set `BOT_USERNAME` (your bot's
`@username`, without the `@`) and, if you front it with a proxy, `PUBLIC_URL`. See
[Configuration](#configuration) below.

### Run

```bash
bun run src/daemon.ts
```

You should see the engine boot log — providers, ledger, idle policy, loops, and the Telegram + web
frontends. If `TELEGRAM_TOKEN` is unset the daemon prints a clear notice and starts without the
frontends (the loop scheduler and the always-on "company" project still run).

### Become the operator (admin)

Admin is **trust-on-first-use**: the *first* Telegram id to message the bot (or log into the web
console) claims admin, and it is remembered in `data/admin.db`. Message your own bot before anyone
else. To reset admin, delete `data/admin.db`. You can pre-restrict who may claim admin with
`telegramAllowFrom` in `config.json`.

- **Telegram:** message the bot. Try `/help`, `/open <folder> <task>`, `/list`, `/loop`.
- **Web console:** put a TLS proxy in front of `WEB_HOST:WEB_PORT` (default `127.0.0.1:3003`),
  register your `PUBLIC_URL` domain in @BotFather (`/setdomain`), open it, and "Log in with
  Telegram". The console binds localhost by default and is meant to sit behind your proxy — don't
  expose the raw port publicly.
- **On a phone:** the same console works at phone and tablet widths (a drawer for the sidebar, one
  pane at a time for Threads and Projects, 44 px buttons, light or dark from your system setting).
  Install it from the browser (the console's **Install app** button, or on iPhone: Share → Add to
  Home Screen). The installed app keeps only its public shell (icons, manifest, offline page) on the
  device; everything else, including login, comes live from the server (ADR-0022).

### Talking to projects — one-shot focus

The default target for a plain message is always **the company** (the main/chief-of-staff agent).
Addressing a specific project is **explicit and one-shot**: you direct *one* message to a project,
then focus reverts to the company — so a stray next message never sticks to a project.

- **Address a project for one message:** `/use <name>` (then send your message), tap a project in
  `/list`, or reply to one of its streamed messages. After that one message, you're back on the company.
- **Have a back-and-forth with a project:** `/pin <name>` holds focus on it across messages; `/unpin`
  (alias `/company`, `/main`) returns to the company. `/list` marks the focused project `▶` (one-shot)
  or `📌` (pinned).
- **`/open <folder> <task>`** delivers its task to the project (that's the one message) and reverts to
  the company; `/pin` it if you want to keep working there.

A company **dispatch** to an already-open project checks whether a turn is really in flight, not just
whether the session is live. An **idle** project takes the brief right away. A **mid-turn** project
**queues** it behind the current turn. A stale session with no live handle is refused. When a dispatch
queues or refuses, the reply reports the **real status** — which project, what it's doing, how long,
and how many follow-ups are queued — not a bare "busy". The company also has a `sessions` tool to see
every project's live state at once.

### Operator commands

The same commands work over Telegram and the web console.

In a Telegram group, Telegram may address a command as `/command@your_bot_username`; Neo accepts
that form too (for example, `/sdk@neo_bot codex`).

| Command | Does |
| --- | --- |
| `/open <folder> <task>` | Start a project session (or resume one) and give it a task; reverts to the company after. |
| `/list` (`/ls`, `/status`) | List open projects with live status (`▶`/`📌` = focused); tap a name to address it once. |
| `/use <name>` | Address a project for your **next message only**, then revert to the company. |
| `/pin <name>` | Keep talking to a project across messages (until `/unpin`). |
| `/unpin` (`/company`, `/main`) | Return focus to the company / main agent. |
| `/kill <name>` | Stop a project session. |
| `/trust [<project-or-folder>] [on\|off]` | Auto-approve actions for a project or folder (skip Allow/Deny prompts). New projects start trusted by default (`trustNewProjects`); `/trust off` is remembered. Trust never decides a write outside the project folder (`governor.outOfFolderWrites` does; default allow, ADR-0012) and never applies to customer work (ADR-0011). |
| `/loop [<name>]` | List loops; `/loop <name>` runs one; `/loop <name> on\|off` toggles its schedule. |
| `/todo [<project>]` (`/queue`) | The per-project todo queues: what runs and what waits. `/todo cancel <id>` and `/todo up <id>` change one todo; `/todo pause\|resume <project>` holds or releases a queue. |
| `/trace <ref>` | Show the thread behind a message ref (e.g. `m4g2`): who caused what, in order. Replying to a message in Telegram joins its thread. |
| `/plans [<project>]` | Plans and specs the engine sent you: status, steps done (`3/12`), thread ref and path. Each plan arrives once per version as a file with Approve / Changes / Execute / Drop buttons (ADR-0019). |
| `/attention [<project>]` | What needs you, by project, severity first (ADR-0018): stuck approvals, spinning dispatches, paused queues, failed or long-waiting threads, stale decisions, an impossible ctx %, work left uncommitted, restart-gated changes. Each item has → todo (queues a brief built from the item, once), snooze 1 day and dismiss — on Telegram and in the console. Items resolve by themselves when their cause goes away. Git and GitHub items come from the repo scan (every 30 min); a clean leftover worktree whose branch is pushed or merged also gets **remove** (when it holds ignored files, such as a `.env`, the first tap names them and a second tap within 5 minutes deletes them). A daily digest arrives at 08:00 (`attention.digestAt`). |
| `/project [<name>]` (alias `/p`) | One project's dashboard (spec §9): what runs now, the queue, git (branch, last commit, unpushed or no upstream, uncommitted files, drift, worktrees; with `projects.<name>.deployedVersionUrl` set, "N commits not deployed (branch @ sha live)"), GitHub (PRs, CI, issues, alerts, the last good scan), open decisions, plans (a deleted plan file reads "file missing"), open attention and, for Neo, restart-gated work. Health is `down` when a configured `healthUrl` failed its last probe (see `docs/CONFIG.md` `projects`). Buttons: **attention (N)** (the same list as `/attention <name>`), **threads** (`/project <name> threads`) and **open console** (when `publicUrl` is set). With no name: one line per project — health, session state, queue, open attention. The console has the same dashboard in its **Projects** tab, and the company's `sessions` tool ends with the one-line summaries. |
| `/gated` | What is built but not running yet: commits after the daemon's boot, work branches not merged into the running branch, updates that need a restart, a changed `config.json` — or "running build = HEAD". Computed from git and the boot record. |
| `/updates` | Toolchain updates (Agent SDK, plugins, MCP servers): the last run and each item's state. `/updates run` checks now; `/updates apply <item>` applies one item, held or not; `/updates rollback <item>` restores the previous version. See `docs/CONFIG.md` → "Toolchain updates". |
| `/inbox` | Review queued customer messages (tap one to view & reply). |
| `/recent` (`/history`) | Recent orders and their outcomes. |
| `/usage` | Subscription token usage + rate-limit status. |
| `/sdk [claude\|codex]` | Persistently switch the operator SDK; running sessions finish accepted work before reopening. |
| `/reload` | Gracefully restart the engine (drains running sessions, resumes them after). |
| `/help` | Show the command list. |

## Configuration

Precedence is **environment variable → `config.json` → built-in default**. Secrets go in `.env`
(gitignored); structured non-secret knobs go in `config.json` (gitignored; see
`config.example.json`). Every setting has a sane default — a fresh clone runs with only
`TELEGRAM_TOKEN` set. Full reference: **[docs/CONFIG.md](docs/CONFIG.md)**.

### Environment variables (`.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `TELEGRAM_TOKEN` | — | BotFather token. **Required** for the Telegram bot + web console. |
| `BOT_USERNAME` | *(auto via getMe)* | Bot `@username` (no `@`) for the web Telegram Login Widget. |
| `WEB_HOST` | `127.0.0.1` | Interface the web console binds (localhost by default). |
| `WEB_PORT` | `3003` | Web console port. |
| `PUBLIC_URL` | *(empty)* | Public HTTPS URL the console is reached at (behind your proxy). |
| `NEO_GEMINI_EMAIL_MODEL` | *(empty)* | Gemini text model ID for operator-requested email drafts. Disabled in Solo. |
| `NEO_WORKSPACE_PLANNER` | `0` | Set to `1` with Workspace enabled for private finance and reminders. |
| `GEMINI_API_KEY` | *(empty)* | Gemini key for the customer-facing path (kept off the subscription). |
| `STITCH_API_KEY` | *(empty)* | Google Stitch MCP (design generation) for operator workers. Off when empty. |
| `CODEBASE_MEMORY_BIN` | *(empty)* | Path to the codebase-memory MCP binary (code intelligence). Off when empty. |
| `AGENT_INGRESS_SECRET` | *(empty)* | Bearer secret for `POST /agent/ingress` + `/inbox` (gateway). |
| `GATEWAY_SEND_URL` | *(empty)* | Customer-reply gateway `/send` endpoint. Off when empty. |
| `MEETING_LINK` | *(empty)* | Booking link used in the customer-reply CTA. |
| `BUSINESS_NAME` | *(empty)* | Name customer email replies sign off as (never "Neo"). |
| `WORK_ROOT` | `/home` | Root holding your project repos (picker / dispatch / loop fence). |
| `COMPANY_FOLDER` | `<repo>/agent` | The always-on "company" workspace folder. |
| `NEO_LOOP_SCHEDULER` | `1` | Set `0` to disable the autonomous loop scheduler. |
| `DECISIONS_CHAT_ID` | *(unset)* | Telegram chat id for the unmuted **Decisions** channel (blocking questions/escalations/failures). Unset → decisions post to the admin DM but are still tracked + reminded. |

**Session liveness.** Every surface reports one derived state — `working` · `quiet` · `idle` ·
`starting` · `awaiting-operator` · `wedged` — plus two ages, `last activity` (any streamed SDK
event) and `last output` (what you can read). Only `wedged` means something is wrong: a session
between turns is `idle` and free at any age. Aborts and alerts log their evidence first
(`/events dispatch_stall_evidence`, `/events session_stuck`). See `docs/CONFIG.md`.

Structured knobs in `config.json` (budgets, dispatch/watchdog timeouts, context policy, provider
routing, `telegramAllowFrom`, …) are documented in **[docs/CONFIG.md](docs/CONFIG.md)**.

### The compliance firewall (enforced in code, not prompts)

- **Your own work → configured operator SDK**. Default is the Claude Agent SDK on your Claude
  subscription (`"subscription"`); use `/sdk codex`, the web console switch, or set
  `providers.ownWork` to `"codex"` to use OpenAI Codex SDK. A saved console or `/sdk` selection takes precedence over the config default.
- **Customer-direct work → Gemini.** `provider-router.ts` refuses, in code, to route
  `source: "customer"` onto the subscription. Neo never offers a customer a Claude login.
- **Budget guard.** Background SDK work shares your subscription pool, so the meter reserves
  interactive headroom (`subscriptionInteractiveReservePct`) and throttles background work — and
  only background work. Work class follows the **originating trigger**: your message launches an
  `interactive` worker and the dispatches it makes inherit that class, so a conversational order is
  never held; loop fires, the scheduler, and customer-brief runs are `background` and gated by
  `heldByReserve()` (ADR 0001). When Anthropic itself is rejecting a window, an interactive turn is
  warned with the real reset time and started anyway, never refused by the engine.
- **Approval gate.** The governor is default-escalate: unknown/foreign MCP tools, `WebFetch`, and
  out-of-folder writes ask the operator on the Claude path (autonomous paths auto-deny). File writes
  are path-fenced to the session's project folder. Neo launches Codex with its OS sandbox disabled.
  The SDK lacks Claude's `canUseTool` hook. Public read-only work uses governed Claude, and
  requests that need isolation cannot start a Codex process.

## Loops (autonomy)

A **loop** is `trigger → repeated action → goal` — it runs until the goal is met (a verifiable
command, or an LLM-judge). Triggers are manual / interval / cron. A few generic, deployment-neutral
built-ins ship as examples (`green`, `error-sweep`, `docs-sweep`) that maintain the running repo;
operators author their own project loops from the web console (persisted as data, no restart), or
from the CLI with `bun run tools/create-loop.ts <input.json> [--update]`, which goes through the same
validated path and the same `/home` folder fence. A loop's prompt is a **standing brief** — the engine
hands it to the worker verbatim, with no dispatch preamble — so it must carry the project's rules and
the governance envelope itself; keep a long one in a sibling `promptFile`. Checked-in definitions live
in [docs/loops/](docs/loops). `/loop` lists them, `/loop <name>` runs one, `/loop <name> on|off`
toggles a schedule. See [docs/loops.md](docs/loops.md).

## Development

Stack: **Bun + TypeScript**, test-driven.

```bash
bun install
bun --no-env-file test # run local tests without loading .env
bunx tsc --noEmit     # typecheck
bun run src/daemon.ts # run the engine
```

The Bun test preload blocks the default Claude `query` and Codex constructor. Inject a fake
worker, query or Codex factory for ordinary tests. Keep `NEO_SDK_LIVE` and `NEO_LIVE` unset
in the shell. Those flags enable explicit live probes that can consume subscription usage.
The preload applies to the test process and does not isolate arbitrary subprocesses.

`@anthropic-ai/claude-agent-sdk` is pinned to an exact version in `package.json`, so
every install of a given commit gets the same worker binary. Bump the pin deliberately, then restart
the daemon: a worker reads its SDK at launch, so a new version reaches no running worker.

Keep `bun test` and `bunx tsc --noEmit` green before anything is "done", and write the failing test
first. See **[CONTRIBUTING.md](CONTRIBUTING.md)** for the workflow and commit style. The phased build
history is in [MVP-PLAN.md](MVP-PLAN.md); design specs live under `docs/superpowers/`.

## License

[MIT](LICENSE) © 2026 Mahdi Awadi.

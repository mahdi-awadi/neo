# Neo

Neo is a deterministic **engine**: it takes the operator's orders, routes them to coding-agent SDK
workers, governs what those workers may do, meters what they spend, and records everything. The
engine holds no AI. This file is the glossary for that domain — what the words mean here, nothing
about how they are implemented.

## Language

### Who and what asks for work

**Operator**:
The single human this engine serves, addressed as Neo. The subscription is theirs.
_Avoid_: user, owner, admin, Mahdi

**Order**:
One unit of work handed to a worker: a folder, a task, and the source that asked for it.
_Avoid_: job, request, ticket

**Source**:
Who an order originates from — the operator (`neo`) or an outside customer (`customer`). The
compliance firewall keys off this: customer-sourced work may never reach the subscription.
_Avoid_: origin, requester

**Work class**:
Whether the operator is *waiting* for the answer. An order is either an **interactive turn** or
**background work**. It follows the **originating trigger**, not the mechanism: what matters is
what set the work in motion, not how the engine carries it out. Orthogonal to source: both classes
are the operator's own work.
_Avoid_: mode, kind, type

**Originating trigger**:
The event a piece of work traces back to — an operator message or command, or a schedule firing.
Decided once, when a worker is launched, and inherited by everything that launch goes on to start.
_Avoid_: caller, parent, entry point

**Interactive turn**:
An order the operator typed and is waiting on — a Telegram message or command, `/open`, a reply in
a project chat, a web-console message — *and* whatever the engine does on their behalf while
servicing it, such as a dispatch the company makes one hop from their message. The operator is at
the keyboard either way.
_Avoid_: foreground, live message, manual run

**Background work**:
An order the engine starts while the operator is elsewhere — a loop fire, a scheduler tick, the
secretary, the dream/memory sweep, a run driven by a customer brief. Nobody is waiting on it.
_Avoid_: async work, automation, autonomous run

### Budget and limits

**Window budget**:
The engine's own spend ceiling over a rolling window, in USD. An engine-local accounting device,
not something Anthropic enforces.
_Avoid_: quota, limit, cap

**Interactive reserve**:
The slice of the window budget held back for the operator's own interactive turns. What it gates is
**background work**: once total window spend reaches the rest of the budget, background work stops,
because only the reserve is left and the reserve is the operator's. It is never a ceiling on an
interactive turn — capping the operator is the exact thing it exists to prevent. Note that *total*
spend is what it measures, so a heavy interactive day also stops background work; that is intended,
since the pool it is protecting is the same pool either way.
_Avoid_: headroom cap, interactive budget

**Background allowance**:
The part of the window budget outside the interactive reserve — `windowBudgetUsd × (1 - reservePct)`.
The number background work is actually measured against.
_Avoid_: background budget, background quota

**Throttle**:
The engine refusing to *start* background work because it has used up everything outside the
interactive reserve. Applies to background work alone — including a dispatch, when a schedule is
what originated it.
_Avoid_: rate limit, block, pause

**Rate limit**:
Anthropic refusing a request server-side, reported with a real reset time. External, authoritative,
and class-blind — it stops the operator and background work alike. Distinct from a throttle: a
throttle is the engine's own choice, a rate limit is not.
_Avoid_: throttle, 429, quota error

**Limit wait**:
A running todo whose dispatch is waiting out a rate limit before it re-sends the brief into the same
session. Derived from the order's newest `api_retry` event (`kind: rate_limit`, still before
`at + delayMs`, and not ended early by an `api_wait_ended`); never a todo status. The queue and
`sessions` show it as "held: limit wait · resumes HH:MM" (ADR-0047, ADR-0060). `todo retry` ends it now.
_Avoid_: stuck, paused, limit_wait status

**Held run**:
A running todo's dispatch that waits on an API error before it re-sends its brief: a limit wait, or a
shorter error backoff ("held: API retry"). It has a handle (ADR-0060): `todo retry` wakes it, a turn that
goes through on it (the operator's own message) sends its re-send at once instead of days later, and a turn
that goes through on the same provider wakes the other limit holds early. Its brief is re-sent at most once.
_Avoid_: stuck, blocked, needs /kill

**Project message**:
A few words the chief of staff speaks into a project's open session with `project_message` ("resume",
"status?", "continue"), delivered exactly like the operator's own message (ADR-0061). It never starts new
work (that is a dispatch) and is not a project note (information read later). It is marked "chief of staff →
<project>" wherever the operator reads it.
_Avoid_: dispatch, note, nudge (as a separate mechanism), injecting

**Item facts**:
The structured facts of an attention item (ADR-0059): the branch, the PR number, how many days. The producer
writes them; an older row derives them from its kind, key and title. The console builds the item's reason from
them with catalogue templates.
_Avoid_: metadata, detail (the free-text detail is separate)

**Plain title**:
An attention item's one-line title without engine prefixes ("PR #31:", "thread waiting 2d:") and with a
Dependabot bump read as "name from → to". Shown with the kind badge and the project.
_Avoid_: clean title, display name

**Todo summary**:
One short human line that names a todo on every surface (ADR-0059): the stored one (an accepted AI line or the
deterministic one), else the one its brief gives. A continuation keeps its task's summary.
_Avoid_: todo title (the first-60-characters rule it replaces), label

**Standing rules**:
The rules every worker gets in every project, from one text (`standing-rules.ts`, ADR-0063): plan fully,
then finish non-stop; rich, complete plans; production-grade code; the best technology, recorded in an ADR.
The dispatch preamble, loop briefs and consult runs carry them. A big order gets all of them. A quick or
standard order gets the short set of its size, with the same push, security and fence rules (ADR-0072).
_Avoid_: preamble rules (the preamble is one carrier), guidelines

**Planner**:
The SDK subagent every dispatch, project and loop run gets for its DESIGN phase and final review, on the
planning model at the planning effort (config `planner`, default Opus at `max`). The main run builds. A quick
or standard order may not call it; a big order may (ADR-0072).
_Avoid_: plan run, planning session (it runs inside the worker's task)

**Cooldown**:
A short engine-wide hold on starting new background work after a worker reports a rate limit, so
retries and the scheduler do not amplify the storm. Never holds an interactive turn.
_Avoid_: backoff, freeze

### Running work

**Shell folder**:
The folder a worker's shell is in when a tool call starts. A `cd` inside the project carries into the next call;
a `cd` out of the project does not (the CLI moves the shell back). The CLI reports it with every call. The
engine reads a call's relative paths from it, and still judges them against the session's project folder
(ADR-0092).
_Avoid_: cwd, working directory, current folder

**Worker**:
A coding-agent SDK process the engine starts in a project folder to carry out an order. The only
place AI runs.
_Avoid_: agent, bot, model

**Session**:
A worker's living conversation for one folder, resumable across orders.
_Avoid_: thread, conversation

**Dispatch**:
Sending an order into another project's folder as its own governed session, streaming its progress
back and returning its result. Its work class is inherited, not fixed: a dispatch made while
servicing an operator message is an interactive turn; a scheduler-fired one is background work.
_Avoid_: delegate, forward, handoff

**Dispatcher**:
The session that made a dispatch: the company. It gets a progress digest while the dispatch runs,
and the dispatch's final result when it ends (ADR-0007).
_Avoid_: main agent, parent, caller

**Settled**:
A worker session at rest. The SDK reports `idle`, and no background agent or task is still
running. A `result` only ends a turn. While background agents work, the session is not settled,
so the brief is not done.
_Avoid_: finished, done (for a single turn)

**Stall limit**:
The only automatic abort of a dispatch: true silence (no streamed SDK event) for
`dispatchStallMs`, not counting time spent waiting on the operator or in an API backoff. A
dispatch has no wall-clock limit (ADR-0007).
_Avoid_: timeout, ceiling

**Commit finish**:
The one follow-up the engine sends into a dispatch run that settled with its own changes still
uncommitted: commit them, or say why not, then end. Sent at most once per run, into the same
session. While it runs, every worktree of the repository waits (ADR-0037).
_Avoid_: auto-commit (the engine never commits), nudge, cleanup run

**Run's own changes**:
The uncommitted paths at a run's end that are new or changed since the run started, minus
`commitFinish.ignore`. A path that was already dirty and untouched is not the run's.
_Avoid_: dirty files (unqualified)

**Uncommitted work (of a folder)**:
The changed, staged or untracked paths under the folder, minus its own `HANDOFF.md`. A sub-folder
of a repo counts only what is under it, never its parent repo's changes. A folder its repo ignores
(a desk under `/home/neo/agent/`) is not under version control and has none (ADR-0048).
_Avoid_: repo status (for a sub-folder)

**Progress digest**:
A short line about a running dispatch, built by the engine: elapsed time, current activity, the
latest note and the last commit. It goes to the operator and the live dispatcher every
`dispatchProgressMs`, and only when there was new activity. It never wakes the dispatcher.
_Avoid_: status update, heartbeat

**Dispatcher inbox**:
The ledger's durable queue of final dispatch results for the dispatcher. A result stays there
until it is delivered, so a reload or a closed company session cannot lose it.
_Avoid_: mailbox, outbox

**Stop point**:
Where an interrupted dispatch stopped: the folder's last commit, the worker's latest note and its
last activity. Every abnormal final result carries one, so the dispatcher can resume.
_Avoid_: checkpoint

**Project fence**:
The governor rule that keeps a dispatched or loop worker, and its helper agents, inside its own
project. A write, a branch or a commit in another top-level folder under the work root (`/home`) is a
fenced escalation; reading it, and writing outside the work root, are allowed (ADR-0031).
_Avoid_: path fence (that is the older "inside the session folder" rule, ADR-0011)

**Codex workspace grant**:
The narrow filesystem capability Neo gives a writable Codex turn in addition to its project folder:
only Git's resolved metadata directories, plus one exact Docker socket when that project has
explicitly opted in. It never means a grant to a work root or `/var/run`.
_Avoid_: sandbox bypass, broad mount, host access

**Git metadata grant**:
The exact canonical `git-dir` and `git-common-dir` write rules a Codex worker needs for Git's index
locks, refs and objects. Git itself resolves them; Neo never guesses by parsing a `.git` pointer.
_Avoid_: repository mount, Git workaround

**Docker socket grant**:
One exact project-configured Unix socket in a native Codex permission profile. It is disabled by
default and does not make Docker itself unprivileged; a project that enables it has the Docker
daemon authority its host policy permits (ADR-0074).
_Avoid_: Docker sandbox, Docker permission fix

**Host DAC**:
The operating system's UID, GID, supplementary-group and socket-mode check, which remains in force
after Codex's sandbox profile allows a path. A profile cannot make an unreadable Docker socket
usable (ADR-0074).
_Avoid_: sandbox permission, Docker configuration

**Effective Codex profile**:
The one native permission profile that remains after Neo excludes ambient Codex user configuration
for a profile-backed turn. It is run-scoped and contains only that turn's workspace, Git metadata
and any explicit Docker socket grant (ADR-0074).
_Avoid_: user config, global sandbox mode

**Shared browser**:
The one memory-capped Chromium service (`neo-browser`, loopback 9222) that workers' Playwright and
Chrome DevTools MCPs attach to over CDP, instead of each starting its own browser (ADR-0032).
_Avoid_: browser pool, headless farm

**Project index**:
A project's codebase-memory graph, known by the name the binary gives its root path (for example
`home-eticket-v3`). Before every dispatch the engine makes sure it exists and is fresh at the
folder's HEAD, then hands the worker that exact name, so the worker never lists, checks or indexes
(ADR-0028). A worktree of the project uses the same index.
_Avoid_: index (unqualified), codebase map, project name (for the index name)

**Todo**:
One dispatched brief the engine tracks from hand-over to end: its project, brief, who it came from, its
order size, and its status — `queued`, `running`, then `done`, `failed` or `cancelled`, or `retry` while it
waits to re-run after a transient end. Every brief the company dispatches is a todo, whether it
starts at once or waits. Known by its number (`#12`). A `failed` todo is never removed (ADR-0027).
_Avoid_: task, job, ticket, item

**Transient end**:
A todo run that stopped for a reason outside the task, which a later run can get past: a stall
abort, an engine reload or restart, a context checkpoint that could not complete, a worker that
failed to start, or an API/account error (rate limit, overload, auth, subscription access). Code
decides it from facts that dispatch reports, never from the result text. Every other bad end is a
**task failure**: the worker reported that it failed, or the operator stopped it with `/kill`.
_Avoid_: soft failure, flaky

**Retry**:
(1) The status of a todo after a transient end. It waits out a backoff (`todoRetryBackoffMs`), then
goes back to the head of its project's queue. The run gets a preamble that tells it to continue from
what is already done. After the last step of the ladder, the todo is parked as `failed`. (2) The
operator's or the company's action that puts a `failed` todo back in the queue (or runs a `retry`
todo now). It re-runs the same row and never creates a second todo.
_Avoid_: resume brief, re-dispatch, requeue (as a noun)

**Todo queue**:
A project's ordered list of todos waiting to run. Durable: it survives a reload. A project runs one
todo at a time; the rest wait in order and are never merged or dropped. The operator and the company
can reorder, cancel, pause and resume it.
_Avoid_: backlog, task list, session queue

**Lane** (ADR-0057):
Where a todo runs in its project. The **main lane** is the project's one session, the one the todo
queue feeds: it owns the working tree, the branch and the containers. A **side lane** is a separate,
single-brief session that runs at the same time as the main lane. The governor keeps it out of the
main lane's way. The chief of staff picks the lane when it writes the brief (`lane: "side" | "queue"`);
a brief with no lane goes to the main lane's queue.
_Avoid_: parallel task, background job, fork

**Lane kind** (ADR-0057):
What a side-lane todo declares it will do, so the governor knows what to allow:
- `read-only`: reads and checks; writes no files except temporary ones.
- `ops`: runs commands against running services (a DB row through `docker exec`, an API call, a
  log check). Never edits project files, never runs git writes, never starts or stops containers.
- `test`: runs tests or checks as they are. Same limits as `ops`.
- `code`: changes code in its own temporary git worktree on a `side/<todo>` branch. The engine
  removes the worktree when the task ends. A main-lane todo later merges the branch.
- `pr`: set only by the engine for a PR round; see PR lane (ADR-0097).
_Avoid_: type, category, mode

**Customer session**:
A new session that runs one customer brief and nothing else. It never shares a conversation with an operator
session, in either direction. It runs fenced: no operator tools, no trust, no standing write approval, no
auto-memory, and every risky action is denied. A project's customer session runs beside the main lane: in its own
worktree for code, in the project folder for reading and checks. It ends with its brief (ADR-0093).
_Avoid_: customer lane, ingress session

**Customer todo**:
A todo that a customer brief made. It waits only for a customer-session slot or a hold, never for the main lane,
and only the customer path can start it.
_Avoid_: customer job

**Customer branch**:
The `customer/<key>` branch a code customer session leaves. It is merged only after the operator checks it and
accepts it; the merge is then the operator's own todo.
_Avoid_: customer PR

**Busy project**:
A project that cannot take a new brief now: a todo of its is running, its session is preparing or
closing, or its session is in a turn or has a follow-up waiting. A brief for a busy project is
queued, never pushed into the running session.
_Avoid_: active, running (unqualified)

**Release**:
The engine starting a project's next queued todo. It happens when the current todo ends — after its
result has reached the operator and the dispatcher — and on the engine's regular tick, for queues a
hold or a restart left waiting. Never while the engine is draining, cooling down, or held by the
interactive reserve.
_Avoid_: dequeue, pop, next

**Failure policy**:
What a project's todo queue does when a todo ends `failed` (a task failure, or a transient end
whose retries are used up): `continue` with the next todo and report the failure, or `pause` the
queue until someone resumes it. A todo that waits as `retry` has not ended, so the policy does not
apply to it. Never a silent start of the next todo.
_Avoid_: retry policy, on-error

**Paused queue**:
A todo queue that is not released. Its todos stay queued, and new briefs for the project join the
end of it, even when the project is free.
_Avoid_: stopped, frozen, disabled

**Loop**:
A trigger, a repeated action, and a goal that ends it. Always background work.
_Avoid_: cron job, automation, schedule

**Standing brief**:
A loop's prompt. Unlike a dispatched brief it is never wrapped — the engine hands it to the worker
verbatim — so everything the dispatch preamble would have carried, the loop's own prompt must carry:
the project's rules, the engineering baseline, the governance envelope it runs under, and how to
raise a blocking question. Written once, re-read by a fresh worker every iteration.
_Avoid_: loop task, loop prompt, instructions

**Dispatch preamble**:
The fixed instruction block the engine prepends to every dispatched brief, before the brief's own
text. It carries what a worker cannot be trusted to know or be told by hand: read the project's
rules, query the structural map first, design then build, meet the engineering baseline, challenge
yourself before asking, stay alive. It is engine-owned, so no brief can omit it — and it is context
the operator pays for on every run, so it stays terse. There is one for each order size; the big one is
the full text (ADR-0072).
_Avoid_: prompt, system prompt, header

**Engineering baseline**:
The operator's standing definition of acceptable code — standard i18n catalogues, `.env` +
environments defaulting to dev, Docker, no hardcoding, reuse what exists. Not a style preference:
code that misses it is a failed order, even when it runs. Stated once in `CLAUDE.md` and carried to
every worker by the dispatch preamble.
_Avoid_: guidelines, best practices, coding standards

**Escalation**:
The governor stopping a worker to ask the operator for permission to do something risky.
_Avoid_: approval request, prompt, confirmation

**Governor hook**:
The governor's `PreToolUse` hook. The SDK runs it before a project's settings allow rules. It runs
the same `decide()` as `canUseTool` and sends every call the governor does not allow to
`canUseTool`, so no allow rule can approve that call first (ADR-0006).
_Avoid_: permission hook, pre-hook

### Order sizes (ADR-0072)

**Order size**:
How much process an order gets: **quick**, **standard** or **big**. The chief of staff sets it when it writes
the brief, and the operator's size override beats it. With neither, it is big. An engine-made todo gets its
size by rule. Only the upgrade guard changes it during the work, and only upward.
_Avoid_: task size, complexity, priority, scope, effort (effort is how deeply a model reasons)

**Quick order**:
One page or screen, a small change, no data-model change. The worker reads the code and fixes it. It adds a
test only when logic changes, typechecks, takes one Arabic and one English screenshot for a UI change, makes one
commit and reports in 2–3 lines. It has no planner, spec, ADR or plan file, and the plan gate never holds it.
_Avoid_: hotfix (a release word), trivial task

**Standard order**:
A change across a few files or services. The worker plans briefly in its own task list, works test-first and
writes an ADR only for a real decision. It has no planner and no approval gate.
_Avoid_: normal order, medium order

**Big order**:
New modules or services, migrations, auth, payment or money, prod or deploy, multi-service work. It gets the
full flow: the planner, the domain terms, ADRs, a spec and a plan, and a big plan waits for the operator's
Approve & build. An order that nobody sized is big.
_Avoid_: full order, epic, large order

**Size override**:
The operator's own size for an order: a message that starts with `/quick`, `/full` or "quick fix". The engine
reads it in code from the operator's message (or from the root of its thread), and it beats the chief of
staff's size. It cannot stop the upgrade guard.
_Avoid_: size hint, size flag

**Upgrade guard**:
The deterministic check on every tool call of a quick or standard order. It moves the order up a size when the
call touches a sensitive area (auth, money, migrations, secrets, deploy/CI, prod, a new module) or makes the
change larger than its size allows (files, changed lines, services). It denies the call that crossed the line,
tells the worker the rules of its new size and sends the operator one line. It never moves a size down, and it
never allows a call that the governor denies.
_Avoid_: size classifier, size escalation (an escalation asks the operator; the guard decides)

**Size up**:
One move of an order to a larger size, with its reason: the rule and its facts (the path or command, the count
and the limit). It is recorded on the todo and as an event.
_Avoid_: escalation, promotion, upgrade (alone)

**Plan first**:
The state of a running order that the upgrade guard moved up to big. Until a plan that the worker writes is
approved, only reads, Neo's tools, helper agents and Markdown files are not denied. A run that ends there
without such a plan runs again as big.
_Avoid_: held plan (the hold after the plan exists), freeze

**Service** (upgrade guard):
The deployable unit that a file belongs to: the nearest folder below the repository root that holds a service
marker (a Dockerfile by default). A file under no such folder is shared code and belongs to no service.
_Avoid_: module, package, app

**Change measure**:
What a run changed, read from git: the files and the changed lines (added plus deleted) since the run started,
with new untracked files. It leaves out the paths that were already dirty and are untouched, and the paths
that the guard ignores. It also gives the services of those files.
_Avoid_: diff size, churn

### What a worker remembers

**Auto-memory**:
Claude Code's own per-repository notes: a `MEMORY.md` index plus one topic file per note, at
`~/.claude/projects/<repo root, path chars as "-">/memory/`. The CLI writes it and loads the index
(first 200 lines or 25KB) into every session in that repo. All worktrees of a repo share one dir,
and the operator's own interactive Claude Code sessions use the same dir as Neo workers. It is the
project memory (ADR-0020). Tainted briefs run with it off. `/memory` shows it; its notes are the history kind
`memory`; the engine writes it only on an operator command or tap (ADR-0100).
_Avoid_: Claude memory, the memory folder, ~/.claude memory

**Neo memory**:
Retired (ADR-0100). Its code is removed; `memory.*` config keys are ignored. Recall moved to the task history
(kind `memory`); its dream budgets became memory tidy.
_Avoid_: curated memory (as a synonym), memory (bare)

**Task history**:
The engine's searchable archive of past work in every project: todo briefs, dispatched orders, results,
progress digests, operator messages, plans, project notes, GitHub and git items, decisions and remembered
entries, with the commit shas that they name. It answers "what did we do about X, and where is it" by
meaning, by words and by exact id, in Arabic and English. Each hit cites its source (ref, kind, project,
date, todo, order, thread, commits, plan path). The text and the word index live in `data/history.db`,
the source of truth, which keeps entries after the ledger prunes them. The vectors live in Neo's own
collection on the shared Qdrant, a copy that Neo can rebuild (ADR-0067). Customer text is never in it,
and consult runs are not in it either (they share the customer chat id `-3`, so the firewall excludes
them). It also holds six more kinds (incident, cause, commit, adr, term, memory), and each hit carries its
provenance (ADR-0099). Guide: `docs/history.md`.
_Avoid_: memory (bare), recall, knowledge base, `/history` (that is the Telegram alias of `/recent`)

**History entry**:
One searchable unit of the task history: one source row (with its ref, for example `todo:884`) cut into
chunks. Each chunk always has a word-index row. It gets a vector when the embedder has read it, and a
point in the shared Qdrant when the vector is uploaded.
_Avoid_: document (bare), record

**Archived entry**:
A history entry whose ledger row was deleted by the ledger's retention (old todos, resolved attention
items, closed decisions). It stays searchable, and its hit says that the ledger no longer has the row.
Only `forget` (or a firewall verdict that changes to "excluded") removes it.
_Avoid_: deleted entry, stale entry

**Remembered entry**:
An explicit "remember this" that the operator, the company or a worker saves into the task history: a
short text, its project and who saved it. Its ref is `mem:N`. It exists only in `history.db`, is
keyword-searchable at once like any other entry, and never expires. Only `forget` removes it. Secret-shaped
and injection-shaped text is refused.
_Avoid_: note (that is a project note), pin

**Forget**:
The operator's removal of one history entry everywhere (chunks, word index, vectors, Qdrant points). For a
ledger-backed ref, a tombstone keeps the ref, so a later sync never adds it again. A remembered entry
(`mem:N`) has no ledger row, so its row is deleted and no tombstone is kept. The ledger row itself does not
change. Points that Qdrant does not take now wait in a queue. The admin `rescan-secrets` also forgets
(whole entries with a secret shape).
_Avoid_: delete (bare), purge

**Change feed**:
The ledger table `history_feed` (migration v17). Triggers on the source tables write one row for each
insert, update and delete. The history indexer reads it in order from its own cursor and never writes to
the ledger.
_Avoid_: outbox (a general pattern name), event log (that is the `events` table)

**Hybrid search**:
One query run on up to four ranked lists: exact ids, meaning (vector nearest neighbours), words (full
text in `history.db`) and lines (the ledger's streamed worker lines). Reciprocal rank fusion joins them.
Exact hits rank first. The filters (project, date, kind) apply in each list. A query that is only ids
makes no embed call (mode `skipped`).
_Avoid_: semantic search (that is only one list), AI search

**Keyword-only mode**:
The state of a history search when meaning search is off (mode `off` with a reason code: the embedder or
the shared Qdrant does not answer, is not configured, or refuses the key or the model). Search then answers
from the exact, words and lines lists, and each reply says why meaning search is off. Nothing is lost: the
waiting chunks are embedded and uploaded when the service answers. Not the same as `partial` (meaning
search works but covers only part of the history, for example during the first backfill).
_Avoid_: fallback mode, degraded search

**Embedder**:
The local service that turns text into vectors: text-embeddings-inference with `BAAI/bge-m3` in a pinned,
loopback-only, memory-capped Docker container (`neo-embedder`, port 8088). `tools/history/install.ts`
starts it and writes its key. It is Neo's own container, not a shared service.
_Avoid_: model (bare), AI

**Model tag**:
The name of the vector space of a vector: model id, dimensions and revision, derived by code
(`<model>@<dims>:<revision prefix>`). Each local
vector, each Qdrant point id and each point payload carries it, and a query reads only the active tag, so
search never mixes two models.
_Avoid_: model version, embedding version

**Snapshot backup**:
Neo's backup of one of its SQLite files: `VACUUM INTO` from a read-only connection in a child process, an
integrity check, compression, a manifest, a rotation and a weekly restore drill, in `/var/backups/neo`.
`history.db` has one from the start. The ledger joins it only by an operator decision (ADR-0067).
_Avoid_: dump, `.bak` copy (that is the one-off copy that a migration makes)

**Shared service**:
A database container that ops runs once for every project on the host (the shared Qdrant, Meilisearch and
Postgres): an ops-owned compose file, a pinned image, loopback ports, one scoped credential for each
project, daily backups (`agent/desks/ops/shared-infra/CONSUMERS.md`). A project is a consumer: it uses
only its own credential and its own collections, and keeps its own source of truth (operator ruling,
2026-10-29). Neo uses only the shared Qdrant.
_Avoid_: borrowed container, another project's database

**Project docs**:
A repo's tracked instructions and status files: CLAUDE.md/AGENTS.md (rules), HANDOFF.md/WIP.md (where
the work stands for the next session). Shared through git, so they hold no machine-local facts.
_Avoid_: memory

**Tainted brief**:
A brief that embeds untrusted customer text (an inbox draft). It runs as an isolated one-shot: no
mutating tools, no MCP, no resume, no auto-memory.
_Avoid_: customer brief (that is any customer-driven brief, tainted or not)

### Which model a worker runs

**Model id**:
The exact string that names one model to the SDK — `claude-opus-5-5`, `claude-sonnet-5-5`,
`claude-fable-5-1`. Release-stable: the same id always means the same model. Optionally carries a
context-size tag (`claude-opus-5-5[1m]`), which the SDK strips when it reports the model back.
_Avoid_: model, model name, version

**Tier alias**:
A family word — `opus`, `sonnet`, `haiku`, `fable` — that stands for "the current model of that
family". Convenient to write and **release-dependent by design**, so it is a spelling the operator
may use, never a value the engine sends. Every alias is expanded to a **model id** before it reaches
a worker.
_Avoid_: model, shorthand, tier

**Pinned model**:
The model id the engine actually sends, named in `config.models`. Pinned because the engine chose
it, not because a release did: the operator can read it, diff it, and roll it back. The opposite of
an **inherited model** — whatever the subscription happened to default to, which no config records
and no reload makes visible.
_Avoid_: default model, configured model

**Worker profile**:
The per-launch-path override of the pinned model and its run settings (`model`, `effort`, `skills`,
`maxTurns`), one per path — `company`, `project`, `dispatch`, `loop`, `judge`, `ingress`, `handoff`,
`secretary`. A path only names a model to *differ* from the pinned default; saying nothing means the
default, not "whatever the SDK picks".
_Avoid_: worker config, path settings

### How full a session is

**Context window**:
The most tokens one model can hold in a single request — a fact about the model. The SDK reports it
on every turn it completes. A **model id**'s context-size tag does not always change it: Opus 5.5 has
a 1M window with or without `[1m]` (ADR-0013).
_Avoid_: context size, context limit, max tokens

**Context occupancy**:
The share of the **context window** the session's last turn used: that turn's input, cache-read and
cache-write tokens, divided by the window. Not a sum over turns. It is 0 to 1; above 1 means the
window is wrong, not that the session overran. The console shows it as ctx%.
_Avoid_: context use, fill, ctx (except as the display label)

**Sweet spot**:
The occupancy range in which a session is cheap and sharp enough to keep: below the sweet-spot
line. Above it, every turn pays to re-read a large cached context, so the session is handed off at
the next **task boundary**.
_Avoid_: healthy zone, threshold, limit

**Context band**:
Where a session's occupancy sits, in one word: **healthy** (inside the sweet spot), **above** (past
the sweet spot: hand off at the next task boundary), **heavy** (past the checkpoint line: hand off
at the next **safe checkpoint**, even mid-task), **emergency** (near the real limit: the last
resort).
_Avoid_: level, status, zone

**Task boundary**:
A moment between two pieces of work, when nothing is lost by starting fresh: a session **settled**
after its task, or an idle session about to be resumed for a new one. The normal place for a
**context handoff**.
_Avoid_: break, pause, end

**Safe checkpoint**:
A point inside a task where the work so far is complete and committed: a commit just succeeded or
the worker marked a plan step done, and the folder has no uncommitted changes. The only mid-task
moment the engine may hand a session off.
_Avoid_: savepoint, stop point (that is where an interrupted dispatch stopped)

**Context handoff**:
Replacing a full session with a fresh one without losing the work's thread: the old session writes
a **handoff note**, the engine forgets its resume id, and the next session starts from the note.
Always recorded with its reason. Never done with uncommitted work, except in the emergency band.
_Avoid_: reset, compact, clear, restart

**Handoff note**:
The state-of-work note a session writes for its successor: the goal, what is done, the next steps,
the branch and commit, open decisions, gotchas. The engine appends the facts it can check itself
(branch, last commit, uncommitted files). It is **Neo's note**: kept in `handoffNotesDir`, outside
the project repo (ADR-0029). A project's own `HANDOFF.md` is the project's file, and Neo never
writes it.
_Avoid_: summary, WIP note, memory, HANDOFF.md (for Neo's note)

**Continuation**:
The todo that carries a handed-off task on in a fresh session. A mid-task (checkpoint) handoff always
makes one. A handoff after the task is done makes one only when the note's next steps list work and
the run raised no decision that is still open. If it did raise one, the continuation is **parked** as
`waiting` on that decision and is queued when it is answered (ADR-0029). Its first brief carries the
handoff note itself, not a pointer to it.
_Avoid_: retry, resume (resume keeps the old session)

**Emergency clear**:
Dropping a session's resume id with no handoff note, because it is too close to the real limit to
write one safely. The last resort. Always recorded and alerted.
_Avoid_: reset, wipe, clear (unqualified)

**Orientation**:
How much work a session started from a handoff note does before its first productive action (an
edit or a commit). A short orientation means the note carried the thread; a long one means the new
session had to rediscover it.
_Avoid_: warm-up, ramp-up

### Telling a working session from a wedged one

**Activity**:
Any evidence that a worker is still doing something — *any* streamed SDK event: a partial
generation delta, a tool call, a tool result, a system event, a turn result. Deliberately wider
than anything the operator can read: a worker writing one enormous file for ten minutes is
producing activity and no output.
_Avoid_: heartbeat, progress, event, output

**Last activity**:
When the engine last saw activity from a session. The single authoritative liveness clock:
everything that judges alive-or-wedged reads this and nothing else.
_Avoid_: last seen, last touch, last message

**Last output**:
When a session last produced something the operator can read. Useful ("it has told me nothing for
20 minutes"), but it is *not* a liveness signal — judging liveness by it is what makes a busy
worker look dead.
_Avoid_: last activity, last reply

**Turn**:
One brief handed to a session and worked to its conclusion. A session works one turn at a time.
An operator's follow-up waits inside the session behind the turn in flight. A dispatched brief for
a busy project does not: it waits in the project's **todo queue** until the current task is
**settled**.
_Avoid_: request, job, run

**In-turn / between-turns**:
Whether a turn is being worked *right now*. Orthogonal to whether the session is open: a session
sitting between turns is healthy and instantly available, however long it has sat there.
_Avoid_: busy, active, running

**Session state**:
The one word for what a session is doing, **derived** from the clocks above and never stored:
- **starting** — registered, but its worker is not attached yet (the engine is still preparing it:
  indexing the folder, running the context gate). It cannot take a brief; nothing is wrong either.
- **working** — in-turn, activity seen recently.
- **quiet** — in-turn and alive, but nothing operator-visible for a while (a long build, a big file).
- **idle** — open, between turns. Healthy and available now, at any age.
- **awaiting-operator** — in-turn but blocked on the operator (a permission escalation, or a raised
  decision). The clock that matters is the operator's, so this state is never wedged and never
  stall-aborted.
- **wedged** — in-turn, and no activity past the wedge threshold. The only state that means
  something is actually wrong.
_Avoid_: busy, stuck, hung, running

**Session status**:
The lifecycle of the registry entry — `running` while a run is open, `idle` once it ends, then
`done`/`error`. Bookkeeping, *not* what the worker is doing: it stays `running` for a session's
whole life, including while it sits between turns. Never report it to the operator; report the
**session state**.
_Avoid_: state, status (unqualified)

**Stall abort**:
Dispatch ending a sub-run that has shown no **activity** for the stall window. It measures activity
and never output, it is paused while the session is awaiting the operator, and it records the
evidence it acted on before it fires.
_Avoid_: timeout, kill, watchdog

**Running tool call** (ADR-0058):
One tool call a worker has started and that has not returned yet (a Bash command, a subagent), known by
its tool-use id. The engine keeps a live list of them per session; the console's "Running now" strip,
`/stop`, `/bg` and the company's `tool_control` tool act on it.
_Avoid_: job, process, task (the SDK's word for a backgrounded call)

**Stop (a tool call)** (ADR-0058):
The operator ends ONE running tool call and nothing else: its process tree on the host, and the
processes its `docker exec` calls started inside containers. The worker gets a result saying the
operator stopped it and not to retry; the session goes on. Not `/kill`, which ends the session.
_Avoid_: kill (for one call), abort, cancel

**Send to background** (ADR-0058):
The operator detaches a running tool call: it keeps running, its output goes to a log file, and the
worker gets a result at once that says where the log is. The SDK's own Ctrl+B (`backgroundTasks`).
_Avoid_: detach, nohup, fork

**Long check**:
A worker's verification step that takes minutes: a vet/test/lint loop across modules, a build, an
image pull, a CI wait. It starts in the background (a background Bash command or a subagent), with
one log per module. The worker keeps working, reads the result before its turn ends, and never wraps
it in `timeout` (ADR-0055).
_Avoid_: blocking check, timeout wrapper

### Keeping the toolchain current

**Update item**:
One thing outside the engine's own code that a newer release can replace: the worker Agent SDK, a
Claude Code plugin, or an MCP server. Each item has a **category** (`sdk`, `plugins`, `mcp`), a
current version, and — once checked — the latest version.
_Avoid_: package, dependency, component

**Floating item**:
An update item that names no version (`npx some-mcp`, `pkg@latest`, a docker image with no tag, a
remote HTTP MCP server). It resolves when it is launched, so the updater has nothing to apply and
only reports it.
_Avoid_: unpinned, auto-updating

**Auto-apply**:
The updater replacing an item with its latest version, then verifying it, with no operator step.
Switched per category in config. A failed verification rolls the item back at once.
_Avoid_: auto-upgrade, self-update

**Held update**:
A newer version the updater found but did not apply because its release notes flag a breaking
change. It waits for the operator (`/updates apply <item>`).
_Avoid_: blocked, skipped, pending

**Restart-gated update**:
An applied update that running code cannot see until the daemon restarts — the Agent SDK always.
The updater reports it and waits; it never restarts the daemon.
_Avoid_: pending restart, needs reload

### Trust

**Trust**:
A per-folder operator setting. When a folder is trusted, an **escalation** in that folder is
approved automatically instead of asking the operator. Trust never lifts a **fence escalation**,
and it never applies to customer-sourced work (ADR-0011).
_Avoid_: auto-approve mode, allowlist

**Seen folder**:
A folder with a row in the trust store, `on` or `off`. A folder with no row has never been seen and
is not trusted. Its first sight at an operator session start records it — `on` when
`trustNewProjects` is set. After that, only the operator (`/trust`) changes it.
_Avoid_: trust flag, known project

**Fence escalation**:
An escalation that only the operator can approve: a file write outside the session's project
folder, when `governor.outOfFolderWrites` is `"ask"` or the work is customer-sourced, a write into
another project (ADR-0031), and every `git push` (ADR-0069: a push starts paid CI/CD runs). **Trust**
never approves it automatically; autonomous paths deny it.
_Avoid_: hard escalation, blocked write

**Standing write approval**:
The operator's permanent "yes" to file writes outside the project folder
(`governor.outOfFolderWrites: "allow"`, the default since 2026-10-06). Own work only: customer
work and ingress keep the fence (ADR-0012).
_Avoid_: write allowlist, trusted writes

**Instruction file**:
A file that tells or configures every later agent session in a folder: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
`MEMORY.md` and the project's `memory/` folder, `.mcp.json`, and anything under `.claude/` or `.codex/` (the
project's or the user's). On an autonomous path a worker may not change one by itself (ADR-0094).
_Avoid_: protected file (a disk-cleanup word), config file, memory (unqualified)

**Autonomous path**:
A launch path that no operator turn started: a loop fire, a background dispatch the engine started (an incident
todo), customer-driven work, and the engine's helper runs (handoff, consult, review, the goal judge). Not a synonym
of background work: background work says who is waiting; an autonomous path says who can answer an escalation.
_Avoid_: unattended run, automation

**Instruction check**:
The engine's look at a folder's instruction files at the start and the end of an autonomous run. A change it finds,
which the operator did not approve, raises one attention item. It catches writes the governor cannot read, such as
a script's or a Codex worker's.
_Avoid_: tripwire, file watch

**Approval patience**:
How long a pending approval waits: a reminder to the operator every `approvalRemindMs`, then a
deny after `approvalTimeoutMs` (fails closed). An approval never waits silently forever (ADR-0012).
_Avoid_: approval TTL, auto-approve on timeout

### Security checks

**Scan layer**:
One point where the security checks run: **write-time** (each file a worker edits), **pre-commit**
(staged files), **pre-push** (the commit range, dependencies, security tests) or **nightly**
(everything, history, images, dev URLs). Earlier layers are fast and narrow; later ones are deep
(ADR-0024).
_Avoid_: stage, phase, gate

**Finding**:
One problem a scanner reported, in one shape for every scanner: tool, rule, severity, repo-relative
file and line, message, and a **fingerprint**. A secret's value is never part of it.
_Avoid_: alert, issue, vuln

**Fingerprint**:
A finding's identity: tool, rule, file and the matched code, without the line number. A finding
keeps its fingerprint when code above it moves.
_Avoid_: finding id, hash

**Security baseline**:
A project's findings recorded once (`.security/baseline.json`), by fingerprint. They are tracked,
never blocking. Only a **new** high or critical finding blocks a layer. A baseline whose scan had a
**missing part** is *incomplete*: its `incomplete` list names the parts, and later layers warn that
old findings may show as new (ADR-0051).
_Avoid_: allowlist, ignore list, suppression

**Missing part**:
A piece of one scan that produced no result: a semgrep part (a group of `semgrepChunkFiles` files)
that timed out or failed, or a gitleaks scan with no output. It is recorded, never silently dropped
(ADR-0051).
_Avoid_: skipped file, partial finding

**Unreachable vulnerability**:
A Go dependency vulnerability that osv-scanner's call analysis (govulncheck) found the project never
calls. Its finding is capped at medium and tagged `unreachable`: reported, never blocking. It needs osv's verdicts for the finding, all
`called: false`, made at the version osv reports; no analysis means full severity (ADR-0066).
_Avoid_: false positive, ignored vuln, suppressed

**Chained hook**:
The project's own git hook that ran before the kit was turned on. The kit's hook runs it after the
scan. When it is recorded but missing, the kit's hook fails (exit 1), never skips it (ADR-0051).
_Avoid_: old hook, legacy hook

**Host environment**:
What this server is: `dev` or `prod`. It is set once per host in the installed kit
(`~/.claude/security/host.json`, `{ "hostEnv": "dev" }`, written by `install.ts --host-env`). A
missing or unreadable value means `prod`. On a `dev` host the secret guard lets a worker **write** a
secret file; reads stay blocked on every host (ADR-0039).
_Avoid_: mode, stage, deployment env (that is a project's own `.env` setting, not the host's)

### Disk space

**Tier A** (disk cleanup):
Space that can be rebuilt, which the disk-cleanup tool removes on its own every day. It covers
images, build cache, stopped containers, the journal, logs, package caches, `/tmp`, core dumps,
unused rebuildable volumes, mounted cache volumes over a cap, big container logs, build outputs of
projects with no live dev server, old test artifacts and clean finished worktrees (ADR-0040,
ADR-0041).
_Avoid_: safe items, junk

**Disk guard** (disk cleanup):
The daemon's heartbeat step that keeps the disk from filling, in plain code with no AI session
(ADR-0068). It runs the disk kit's Tier A at once when free space falls below a floor (10 %) and once in
the daily hour, and alerts the operator at 80, 90 and 95 % used with the hours until full. It never
deletes anything itself and never touches Tier B.
_Avoid_: disk watchdog, cleanup daemon

**Tier B** (disk cleanup):
Space whose removal cannot be undone: named volumes that may hold real DB data, data folders of
stopped DB containers, dumps and backups, and worktrees with work in them. The tool only lists it,
each item with a stable **candidate id**. It deletes an item only when the operator approves that
exact id.
_Avoid_: unsafe items, manual items

**Live project** (disk cleanup):
A folder `/home/<p>` that a running container bind-mounts, or where a host process has its working
folder. Its build outputs stay, because a dev server uses them (ADR-0041).
_Avoid_: active project, running project

**Cache wipe** (disk cleanup):
Emptying a mounted cache volume: its running users are stopped, the volume's mountpoint is emptied,
and the same containers are started again. The volume and the containers stay (ADR-0041).
_Avoid_: cache reset, volume purge

**Test temp root** (disk cleanup):
The one folder (`$TMPDIR/neo-test-XXXX`) that a `bun test` run makes in its preload and sets as
`TMPDIR`. Every temp folder the run's tests make goes inside it, and the run removes it after the
last test, so tests leave nothing in `/tmp` (ADR-0042).
_Avoid_: test sandbox, scratch dir

**Protected** (disk cleanup):
Never touched by either tier: a running container and its volumes, anything matching a protect
pattern (`prod`, `/home/neo/data`, `/home/neo/company`), `.env` files and the security kit's pinned
scanner images.
_Avoid_: excluded, allowlisted

### Tracing work back to the operator

**Operator message**:
One line the operator sends from Telegram or the web console. It gets a ledger id the moment it
arrives. Customer mail is not an operator message.
_Avoid_: input, prompt, request

**Message ref**:
The short form of a message id that the operator reads and types — `m4f2`. One ref names one
message, and the ref of a thread's root names the thread.
_Avoid_: message id (in operator text), ticket number

**Cause**:
The operator message (and its thread) that a piece of work traces back to. Set once where the work
starts, then copied into everything that work produces: replies, orders, todos, decisions, tool
actions, dispatch results, files and plans. The message-level form of the **originating trigger**.
New work (a dispatch, a todo, a decision) takes only a **live** cause: the input the session works on
now, or the thread the dispatcher names with `thread`. It never takes the cause of a turn that has
already ended (ADR-0053).
_Avoid_: parent, source, context

**Thread**:
One operator message, or one engine trigger, and everything it caused, in time order — replies,
dispatches, progress, results, decisions, plans and the operator's follow-ups. A message joins a
thread only by an explicit link (a reply, or the console's thread composer). Not a **session**: one
session serves many threads, and one thread can reach many sessions.
_Avoid_: conversation, chat, session, ticket

**Thread root**:
The first message of a thread. For background work (a loop fire, an attention todo, an ingress
brief), or work the dispatcher starts with no live cause (origin `dispatcher`, ADR-0053), the engine
writes the root itself, so every thread has one.
_Avoid_: first message, parent

**Thread state**:
What a thread needs, derived from its facts: **open** (work is queued or running), **waiting** (an
open decision or approval — the operator owes an answer), **done**, or **failed** (the newest work
ended badly and nothing runs). Waiting beats open. The operator may close a thread; a new message
reopens it.
_Avoid_: status (unqualified), progress

**Superseded decision**:
An open decision the engine closed because it no longer needs an answer: the same question was
asked again later in the thread, its plan was done, dropped or executed, its plan was built by other
work (a later todo that names it ran and ended done; the plan is marked done too, ADR-0054), or it is an
older card of a plan (`replaced by plan card v<N>`). It keeps the reason in its answer (ADR-0038, ADR-0053). The waiting sweep also supersedes a
decision that was **acted on** (ADR-0045). An answer the operator gives in chat is not a supersede: the
dispatcher records it as their answer with the `decision` tool (ADR-0054).
_Avoid_: stale, auto-answered

**Expired decision**:
An open question whose work moved on without its answer (ADR-0053): it is older than
`decisionSettle.expireAfterDays`, its order ended, and later work in the same folder ended `done`.
It stops counting as waiting, but its card still takes the operator's answer, which resumes the
project. A plan card, a governor escalation, a question a todo is parked on, and a question about an
irreversible or prod action (`keepPatterns`) never expire.
_Avoid_: stale, timed out, closed

**Acted-on decision**:
An open decision whose project repository holds a commit, on any branch and made after the question
was asked, that cites the decision as `#<first 8 characters of its id>` in its message or its
changes. The cited commit is the evidence. Workers cite the decision they act on (ADR-0045).
_Avoid_: implemented, done decision

**Waiting sweep**:
The hourly pass over the WAITING threads (loop `waiting-sweep`). The engine first applies the rules
it can check (ADR-0038, acted-on). A worker then judges only the decisions that have new evidence in
their repository, and closes a decision only with a commit or a file as evidence. At the end the
engine sends **one** reminder of what still needs the operator, and only when that list changed
(ADR-0045).
_Avoid_: cleanup, stale-bot, auto-close

**Operator reminder**:
The one message in which the waiting sweep lists the threads that still need the operator: the
thread ref, the project, and the open question. It is sent only when the list is not empty and is
different from the last one sent.
_Avoid_: digest (that is the daily attention digest), nag, notification

**Waiting item** (ADR-0054):
One thing that holds work back: an open decision, a todo parked on a decision, or a plan held for
Approve & build. It always has an **owner** (`operator`, `sweep` or `engine`) and a **next
action** (the one-line ask, "judge against the repo", or "resumes when X"). A thread is WAITING
only while it has a waiting item. The Queue and Threads views read the same list.
_Avoid_: pending, blocked, stuck

**Interrupted order** (ADR-0054):
An order that never recorded an outcome and had no activity after a later engine boot. At boot the
engine records its outcome as `interrupted`, so a question it raised can expire.
_Avoid_: orphan, lost order

**Close (a thread)**:
The operator's action that marks a thread done whatever its facts say: its open decisions are
dismissed and the todos parked on them cancelled. A new operator message in the thread reopens it.
_Avoid_: archive, resolve, delete

**Trace**:
The tree of everything one message or thread produced, read from the ledger. What `/trace` shows.
_Avoid_: log, history, audit

### What needs the operator

**Decision card**:
One question a worker raises for the operator, written for a non-technical reader: a title, the
context (what is happening and why a choice is needed), 2–5 numbered options each with a short
label and an explanation of its effect and risk, and the recommended option with a one-line reason.
The engine rejects a card with a blank part, an over-long button label, or unexplained jargon (an ADR
number or a code name). One decision per card (ADR-0049).
_Avoid_: question (unqualified), prompt, poll

**Attention item**:
One fact about a project that needs someone to act — a failed CI run, a branch not pushed, a
leftover worktree, an approval waiting for hours, a plan nobody executed. It is opened, refreshed
and resolved by code, never by AI. It can become one todo.
_Avoid_: alert, issue, warning, notification

**Needs you**:
Something only the operator can move: a plan awaiting approval, an open decision card or alert they
own, a failed todo, or an attention item whose kind is classed needs-you (a failed run, a secret leak,
a site down; an unknown kind counts as needs-you). Only needs-you items drive a project's ATTENTION
badge and its count. Classed by kind in code, never by the producer's severity (ADR-0065).
_Avoid_: urgent, high, important, action required

**Housekeeping**:
An attention item an agent or the engine can handle without the operator: stale or unpushed branches,
dependency PRs, work waiting to merge, notes between projects, drift. Shown collapsed under
"housekeeping (N)"; it never raises the ATTENTION badge.
_Avoid_: noise, FYI, low priority

**Pin**:
The operator's server-side mark that keeps one item (an attention item, a decision, a plan or a todo)
in the "Pinned — needs you" strip at the top of every console tab, or keeps a needs-you item out of
it (unpinned). Stored in the ledger, so every device shows the same strip.
_Avoid_: favourite, star, bookmark

**Opened item**:
What a pin's Open (or Review) shows in the console: the item itself, in one sheet, with its full text and
the actions it needs. For a decision: its options and a reply box. For a plan: the plan rendered (the version
on its card when that sent file is kept, ADR-0073; else the file as it is now), with Download, Approve & build
and Drop. For an attention item: its own buttons, and the decision a stale reminder is about. Never the project
page (ADR-0071).
_Avoid_: detail page, popup, modal

**Superseded item**:
An open attention item made pointless by a newer one of the same kind and the same stem in the same
project — an older `chore/agent-sdk-0.3.303` bump branch when `chore/agent-sdk-0.3.312` waits too. The
engine resolves it with a recorded reason naming the newer item; it deletes no branch.
_Avoid_: duplicate, obsolete

**Producer**:
The code that reads one source (git, GitHub, the engine, plans, the running build) and returns the
attention items it sees now. A producer that cannot read its source changes nothing.
_Avoid_: scanner, checker, watcher

**Daily digest**:
One message a day with each project's open attention items, the worst first, each one tap away from
a todo.
_Avoid_: report, summary, newsletter

**Project dashboard**:
One view of a project: what runs now, its queue, git and GitHub state, open decisions, plans,
attention items, recent threads and health. The same view on the web, on Telegram and for the
company.
_Avoid_: project page, status page, overview

**Spinning dispatch**:
A dispatch that shows activity but no progress: several progress digests in a row with the same
step, the same note and the same last commit. Different from **wedged** (no activity at all).
_Avoid_: stuck, looping, hung

**Leftover worktree**:
A linked git worktree that no session works in. Worktree folders are temporary by operator rule, so
one that stays is an attention item.
_Avoid_: stale checkout, extra folder

### Projects telling each other

**Project note**:
A typed record that one project sends to another through the engine: a kind, a severity, a title, a
body, refs and the sender's own `ref` (for example `D16`). It is an attention item on the **target
project** (source `note`), so it shows on the dashboard and in the digest, and it can become a todo.
A note never starts work by itself (ADR-0043). A note from the main agent also reaches a running
worker of the target at its next step (**Live note**, ADR-0050).
_Avoid_: message, mail, inbox (the inbox is customer mail), handoff, brief

**Sender project / target project**:
The project whose session sent a note, and the project the note is for. The engine sets the sender
from the session; a worker never names it. A target is a project folder under the work root, never
the sender itself and never a desk.
_Avoid_: from/to, source (that is the attention source), recipient

**Note kind**:
What a note is for: `finding` (a defect or a risk the target owns), `fyi` (information only) or
`request` (the sender asks the target to do work). The kind decides only how loud the note is. No kind
starts work; the operator's **→ todo** does.
_Avoid_: type, category, priority

**Note resolution**:
How a note closed, from a fact the engine can check: `fixed` at a commit that exists in the target
repository on a branch, `not_needed` or `duplicate` with a reason, a todo made from the note that
ended `done`, the sender's `withdraw`, or the operator's dismiss. A resend with the same `ref` opens a
resolved note again.
_Avoid_: done, closed (unqualified), acked

**Notes block**:
The short list the engine puts at the start of a fresh session: the open notes for this project, and
the state of the notes it sent. Titles, ids and senders only, capped in size; never on a resume, a
tainted run or the customer path. It tells the worker that notes are information, not orders.
A running worker gets new notes from main live instead (ADR-0050).
_Avoid_: inbox, mailbox, notifications

### Agents asking each other

**Main agent**:
The company session (chief of staff, `/home/neo/agent`) as a note target or sender. In a worker's
`project_notes` call it is the target `main`, the one desk a note may address. It is the same session
as the **dispatcher**; the word is used only for notes and questions.
_Avoid_: company (in worker-facing text), parent, boss

**Question (note)**:
A project note of kind `question` that a worker sends with `project_notes ask` to the main agent or
another project, with a **need**: `info` (a fact), `resource` (a shared tool or key) or `help` (how
to do something). A consult run answers it, and the note resolves as `answered` with the answer on
it. A question can make another agent answer; it can never make it act (ADR-0050).
_Avoid_: message, request (that is the note kind that asks for work), dispatch

**Consult run**:
The short, read-only one-shot run that answers one question in the target's folder. It forks the
target's last saved session when the target is between turns, so it knows what that agent knows;
otherwise it starts fresh there. It can read, search and look up tools; it cannot write, run
commands, send notes, dispatch or raise a decision. It is never a registry session, so it never
makes a project busy.
_Avoid_: sub-agent, helper, side session, fork (alone)

**Live note**:
A note from the main agent (`fyi` or `request`), or a held answer, that the engine hands to a
running worker of the target folder at its next step instead of waiting for its next fresh start.
It is framed as information, never a brief: it starts no work and never wakes an idle session. All
other notes wait for the notes block (ADR-0043).
_Avoid_: tell, push, order, interrupt

**Next step (delivery)**:
The running turn's next tool boundary, where the SDK attaches a user message sent with priority
`next` (follow-up timing `steer`). A brief queued into a busy session uses timing `after-turn`
(priority `later`) and never steers. A Codex session has no next step; it receives at its next turn.
_Avoid_: safe point (that is the context checkpoint, ADR-0021), interrupt, inject

**Answer wait**:
How long `project_notes ask` holds the asking worker for the answer (`notes.questions.answerWaitMs`).
The stall limit does not run during it, as with an operator decision. A later answer becomes a live
note to the asker.
_Avoid_: timeout (alone), deadline

### Shared tools

**Tools catalogue**:
The single tracked list of the shared tools that Neo and every project can use, as one **tool card**
per tool (ADR-0044). If a tool has no card, workers are not told about it.
_Avoid_: registry, marketplace, tool list, toolbox

**Tool card**:
One tool's record in the catalogue: its purpose, when to use it, how to call it, the NAMES of its env
keys (never the values), its limits and cost, its owner, its **tool kind** and its **card status**.
_Avoid_: tool doc, manifest, plugin

**Tool kind**:
How a worker reaches a tool. `mcp` is an MCP server that a worker is given. `cli` is a command on this
host. `api` is an external HTTP API whose key only the engine holds. A skill is not a tool kind:
skills are how a worker learns about tools.
_Avoid_: type, category, integration

**Card status**:
Where a card is in its life. `active`: workers are told about it. `candidate`: it was evaluated but is
not offered (for example ScaleDown). `retired`: it is kept for history only. Only `active` cards
reach workers.
_Avoid_: enabled, state, stage

**Tool skill**:
The skill that the engine generates from an `active` card and installs in the user's skills, so that
every Claude worker in every project sees the card's when-to-use line. It is never edited by hand.
_Avoid_: tool prompt, tool instructions

**External MCP capability**:
A disabled-by-default Neo configuration record that names one Codex MCP server, its exact project
scope, transport and approved tool names, plus only the NAMES of any authentication environment
variables. It is the sole way a non-Neo MCP server reaches a Codex worker; an ambient user-configured
server is not a capability (ADR-0075).
_Avoid_: plugin, global MCP, allowed server

**MCP tool manifest**:
The explicit finite list of a capability's MCP tools that Codex may automatically approve. A server
connection alone grants no authority; a missing or changed manifest fails closed.
_Avoid_: wildcard tools, server permission

**API relay**:
The engine's one worker tool that calls an `api`-kind card when a worker asks for it. The engine adds
the key from its own env, so the key never reaches a worker or a project. The engine never calls an
API on its own initiative. The worker decides; the engine acts.
_Avoid_: proxy, gateway, wrapper

**Data leaves host**:
A card's flag for an API that sends the text of a call to a third party. A relay call to such a card
refuses text that matches a secret pattern. Customer and tainted runs never get the API relay.
_Avoid_: external, remote, egress (unqualified)

**Recipe**:
A tool card of kind `recipe`: a named chain of steps over other cards for a task that comes up
again and again, such as a deploy check, a read-only prod query, an E2E test or a store build.
_Avoid_: playbook, workflow (a workflow is a multi-agent script), runbook

**Tool search**:
The engine's ranked word search over the catalogue and the installed skill descriptions, for a piece
of task text. It is BM25 plus a usage count, with no AI. A worker reaches it as `tools_for`. It
returns candidates; the worker chooses.
_Avoid_: tool recommendation, tool matching (both suggest that the engine judges)

**Tools hint**:
The few lines the engine puts at the start of a fresh brief, naming the best tool-search matches
for that brief, plus "ask `tools_for` for more". If nothing scores above the threshold, there is no
hint.
_Avoid_: tool suggestions, tool context

**Tool miss**:
A tool search whose best score is below the threshold. It is recorded so that the gaps in the
catalogue can be seen and filled, by a worker that improves the cards.
_Avoid_: failed search, no result

**Usage count**:
How many orders in the last 30 days ended `done` after they used a card: a call its `usage` globs
match, or a load of its generated skill (only calls allowed without asking). It raises the card in tool
search. It counts orders, not calls.
_Avoid_: popularity, hits, calls (one order may make many calls)

**Skillify item**:
An attention item (source `skillify`) the engine raises when the operator gave one project the same
kind of task on at least `tools.skillifyMin` different days in 30 days and no card or skill fits it. It asks for a
recipe or a skill; a worker writes it. Engine-made todos (plan steps, continuations, todos from an
attention item) and cancelled todos never count.
_Avoid_: automation suggestion, AI suggestion (the engine only counts words)

**Miss mark**:
The point up to which the tool misses are handled, set by the `tools-enrich` worker with
`misses.ts mark`, through the misses it listed, only on a card branch the engine checked or a stated
reason. The loop's goal is met when
no miss is newer than the mark.
_Avoid_: ack, checkpoint (a checkpoint is a context handoff)

**Project capabilities**:
What one project can use: the active cards whose scope includes it, plus its own MCP servers and
skills. They are worked out read-only when they are asked for, and never stored in the project.
_Avoid_: manifest (there is no file), permissions

### Plans

**Plan**:
A design or implementation document a worker writes under a project's **plan paths**. The engine
registers each one, sends it to the operator, and tracks its status.
_Avoid_: spec (when the tracked document is meant), proposal, design doc

**Plan paths**:
The folders, set in config, where plans and specs live (`docs/**/plans/`, `docs/**/specs/`, …). A
file written there in a run is a plan.
_Avoid_: plan folder, docs

**Plan status**:
`draft` (registered, not sent), `sent` (the operator has it), `approved`, `executing` (a todo works
it), `done`, or `abandoned`. Moves only on an operator tap or a fact the engine can read. A plan the
registry first sees finished is recorded `done` and never sent; it goes back to `draft` if its file
gets work again (ADR-0035). A sent plan whose file is finished at a run end becomes `done` at the
commit it was seen at (ADR-0036).
_Avoid_: phase

**Plan state**:
Where a plan is, as the operator sees it, derived from its status and gate (ADR-0036): `draft`,
`awaiting` (sent, waiting for Approve & build), `info` (a small plan the worker is building now),
`approved` (rows approved before ADR-0036), `building`, `done`, `dropped`. The card's state line and
the console show it.
_Avoid_: plan status (the stored field)

**Plan gate**:
What a plan version's card asks for (ADR-0036). `approval`: the operator must Approve & build before
any implementation. `info`: the card informs, and the worker goes on. A **big** plan gets
`approval`: front matter `approval: required`, more tasks or steps than `plans.approval`, or a line
that matches `plans.approval.patterns` (migrations, auth, money, deploy, deletes). A worker can make a
plan big but never small. At a run end every unfinished plan waits (`approval`), because nobody is
building it any more. The gate never holds a quick order. A plan written after the upgrade guard moved its
order to big always gets `approval` (ADR-0072).
_Avoid_: size (that is the order size), risk level

**Held plan**:
A big plan its writing worker is stopped at (ADR-0036). The worker's tool calls are denied with a
STOP reason until the operator acts, except reads, Neo's own tools and edits to plan files. Its
decision is blocking: a todo run parks on it. **Approve & build** answers that decision, so the same
worker resumes. A held session takes no new brief: dispatch refuses it (`plan_held`), and a todo for
that folder waits queued until the hold lifts (ADR-0052).
_Avoid_: paused plan, blocked plan

**Approve & build**:
The plan card's one primary button (`approve`). On a held plan it resumes the worker that wrote it.
Otherwise it is an Execute (ADR-0034): judged, then queued once. The engine verb `execute` stays
only for old cards and the API.
_Avoid_: Approve then Execute

**Plan card**:
One version of a plan as the operator receives it: the file, a caption with its project, title,
version, thread ref and state line, and the buttons its state offers (`planActions`). Every state
change edits the same message (ADR-0036), and a newer version marks the older card "superseded".
An `awaiting` card is a tracked decision, so it is reminded, and a reply to it is the operator's
change request. An `info` card is not a decision. Its document is a sent file (ADR-0073), so the console can
show the version that is on the card.
While its worker runs, a plan gets a new card only when it is first written, or when a plan that waits for
approval is revised (at most once per `plans.reviseMinIntervalMinutes`); other edits only redraw the caption,
and the run end sends the newest unsent version once (ADR-0088).
_Avoid_: plan message, plan notification

**Design unit**:
A spec and the plans derived from it: each plan file whose text names the spec's path. A spec is a
file under a `specs/` folder. Execute on either one acts on the unit: a spec resolves to its one
open plan, and one active todo for the unit blocks the others (ADR-0034).
_Avoid_: feature, epic, plan set

**Execute verdict**:
What the engine decides before an Execute queues anything (ADR-0034). It reads the file, git, the
todos and the live sessions:
- `done`: nothing left a worker may do.
- `busy`: the unit is already queued or running in the same repository.
- `choose`: a spec has several open plans.
- `run`: a todo starts, in the repository's main checkout when the file is there.

Every verdict except `run` is a reply that says why nothing started.
_Avoid_: check, guard, dedupe

**Same repository**:
Folders that share one git common dir (`git rev-parse --git-common-dir`): a main checkout and all
its worktrees, whatever their folder names. The **main checkout** is the first entry of
`git worktree list`.
_Avoid_: same project, same folder

**Operator-gated step**:
A plan step a worker must not do alone (push, deploy, restart, ask the operator…), matched by
`plans.gatedStepPatterns`. A plan whose only unticked steps are gated counts as done for Execute,
and for the registry's first sight (ADR-0035).
_Avoid_: manual step, blocked step

### The running engine

**Running build**:
The engine code the daemon actually runs — the commit it booted from, recorded at boot.
_Avoid_: current version, deployed version

**Build label** (ADR-0056):
The small line under the console logo that names the running build: `v<package version> · <short
boot commit>`, both read once at boot. It never reads `dev` or the files on disk later, so it cannot
show a build that is not running.
_Avoid_: version badge, app version

**Restart-gated change**:
A change that exists on disk but not in the running build: a commit after the boot commit, a fix
branch not merged yet, an update that needs a restart. Computed from git and the updater, never
remembered by hand. Wider than a **restart-gated update**, which is one kind of it.
_Avoid_: pending restart, waiting fix

**Integration branch** (ADR-0054):
The branch where finished work collects before it runs (`restart.integrationBranch`, default `dev`).
Its commits that are not in the running build are reported as one restart-gated item. A fix is
**live** when its commit is in the running build. Until then it is "built on dev", never "done".
_Avoid_: staging, next

### Errors that must not stop the engine

**Unit of work**:
The smallest thing that can fail on its own: one session turn, one dispatch, one loop fire, one
Telegram update, one web request, one tool call, one heartbeat step. A failure ends that unit only.
Whoever waits on it (the operator, the company) gets a failure result, never silence.
_Avoid_: job, task, request (when the general idea is meant)

**Engine fault**:
An error the engine caught that no unit's own handling dealt with — a throw in a heartbeat step, a
rejected promise nobody awaited, an uncaught exception. It is logged with its stack and context,
recorded (`engine_fault` event), sent to the operator, and queued for the company to investigate.
The engine keeps running.
_Avoid_: crash, panic, exception

**Fault signature**:
The component plus the first line of the error message. Faults with the same signature inside the
dedupe window are counted, not re-sent, so one repeating error cannot flood a channel.
_Avoid_: error hash, fingerprint

**Unrecoverable state**:
A state in which running on would be worse than exiting: the ledger cannot be opened, the web
port cannot be bound at startup, or Telegram long polling has stopped for good (a revoked token,
401, or a second poller on the same token, 409). Only these exit the process (the supervisor
restarts it). Any other polling stop is reported and polling restarts.
_Avoid_: fatal error

### The operator web console

**Console feed**:
The console's running list of lines: worker output, mirrored echoes and notices, escalations, and
files. It is a live view, not a record — the ledger and Telegram keep the record. A file row comes from
its sent-file record (ADR-0073).
_Avoid_: history, transcript, log

**Replay window**:
The newest feed events the engine keeps for a console that opens or reconnects (`webFeedWindow`).
Older events drop out. A pending **escalation** is always replayed, even when it is older than the
window, because the operator must still be able to answer it.
_Avoid_: backlog, buffer, history

**Resume point**:
The id of the last feed event a console received. A reconnecting console sends it and gets only the
later events, so a dropped connection never shows a line twice.
_Avoid_: cursor, offset, checkpoint

**Staged attachment**:
A file the operator attached in the console composer but has not sent yet. It is already saved in an
inbox, and the web channel holds a one-shot token for it. Send turns the text and its staged
attachments into one message (`withAttachments`), so the worker gets the files in the same turn as
the text (ADR-0026).
_Avoid_: upload (the transfer, not the thing), pending file

**Compose box**:
Any console field that takes a message or a brief: the main composer, the thread reply, the
new-project task, the inbox instructions and notes (Enter sends), and the customer draft and loop
prompt (Enter is always a new line). One shared component (`compose-box.ts`), bound once by
delegation. It is a multi-line textarea that grows to a max height and keeps every line break. Its
text takes its own direction (`dir="auto"`) (ADR-0033).
_Avoid_: input, text field, chat box

**Line direction**:
The direction of one line of a message, taken from its own first strong letter (`dir="auto"`). An
Arabic line runs right-to-left and the English line under it left-to-right. Numbers stay an LTR run
(ADR-0033).
_Avoid_: RTL mode, message direction

**Step line**:
A line the engine itself writes about a worker's tool use: `🔧 Tool: target`, `↳ output`, `⚠️ ↳ error
output`, `🔓 auto-approved: reason`. Its payload (a command, an output) is shown as code, never parsed
as Markdown (ADR-0025).
_Avoid_: log line, tool message

**Line tone**:
The colour class of a feed line: tool, result, error, warn, done, approval, info or none. Derived
from the line's step prefix or its leading priority accent, never from AI.
_Avoid_: status, level, severity

**Folded block**:
A code block longer than `COLLAPSE_LINES` lines, shown at that height with a fade and a "show all
lines (N)" toggle until the operator unfolds it. Display only: the copy button copies the whole block.
_Avoid_: truncated, hidden

**Markdown file link**:
An absolute path to a `.md` file inside a feed line (inline code or plain text), shown as a link with
a download icon. Clicking it downloads the file through `/md-file`. The server serves it only to the
admin session, and only when the real path is a regular `.md` file inside a **readable root**
(ADR-0046). The path stays LTR in RTL text.
_Avoid_: file link (unqualified), attachment (that is a staged or sent file)

**Readable root**:
A folder the console may serve Markdown files from (`mdFiles.roots`, default `[workRoot]`). A path
counts only by its real path (symlinks resolved), never by how it was written (ADR-0046).
_Avoid_: allowed dir, whitelist, sandbox

**App shell**:
The public, static, non-personal files the installed console may keep on the device: the web app
manifest, the icons and the offline page (ADR-0022). Never the page at `/`, the bundle, API answers,
the live feed or anything from login.
_Avoid_: cache, offline app, bundle

**Bundle version**:
The content hash of the console's browser bundle. The page loads `/app.js?v=<bundle version>`, so a
new bundle is a new URL and no cached copy of an old one can run under a new page (ADR-0023).
_Avoid_: build number, release, cache-buster

**Installed console**:
The same web console, added to a phone's home screen from the browser (a PWA). It opens without the
browser's address bar and uses the same session cookie. It is not a second app.
_Avoid_: mobile app, APK, native app

**Narrow layout**:
The console's layout on a phone (≤ 768 px wide). The sidebar is a drawer (from 1024 px down) and a
list and its detail never show side by side.
_Avoid_: mobile version, mobile site

**Detail view**:
In the narrow layout, the full-width pane of one thread or one project, opened from its list and
left with a back button.
_Avoid_: modal, page

**Draft version**:
A counter on an inbox item, bumped by every change to its draft reply. A Send names the version the
operator approved. The send is refused (*stale*) when the draft changed since, or the item was
already replied (from any channel). A second Send while one is in flight is refused (*busy*). This is the send's
idempotency key: a customer never gets a reply twice or a reply the operator did not see.
_Avoid_: revision, draft id

### Files sent to the operator (ADR-0073)

**Sent file**:
A file the engine sends to the operator: a worker's `send_file`, or the document of a plan card. It is copied
and recorded before it is delivered, so the console shows it where it was sent and Telegram gets the same bytes.
_Avoid_: attachment (that is the operator's own upload, a staged attachment), outbound file, upload

**Sent-file record**:
The ledger row of one sent file (`sent_files`, migration v19): its file ref, name, caption, sha256, size, type
and view, the project folder and path it came from, its thread and trace line, its order, its plan version, its
deliveries and its state. Written once, never deleted; only its state changes.
_Avoid_: file log, attachment row

**File ref**:
The public name of a sent-file record: `f` and 22 random base64url characters. The only way the console names a
sent file — never a path, the row id or the hash.
_Avoid_: token (that is a staged attachment's one-shot token), file id

**File store**:
The content-addressed copies of sent files (`sentFiles.dir`, `data/sent-files/<aa>/<sha256>`): one copy per
content, written before delivery, capped by size and age. The console serves only these copies.
_Avoid_: cache, uploads folder, outbox (the company's `agent/outbox/` holds files it is about to send)

**File state**:
Whether the store has the copy of a sent file. `kept`: yes. `not_kept`: no copy was made (the store was full or
failed, or a `noCopy` rule). `evicted`: the copy was dropped for its age, for the cap, or because it went missing.
`removed`: the operator removed it from the console. Only a kept file can be opened or downloaded.
_Avoid_: deleted (that is a state of the original), archived

**Original** (of a sent file):
The file at the path a sent file came from. The console says whether it is `unchanged`, `ticked` (a plan whose
only change is checkbox marks), `changed`, `deleted` or `unknown` (too large to check) since it was sent. It is
never served.
_Avoid_: source file, current version (unqualified)

**File view**:
How the console shows a sent file: `markdown`, `text`, `image`, `svg`, `pdf`, `video`, `audio` or `download`.
Decided once, when the copy is made, and only when the extension and the bytes agree; otherwise `download`.
HTML and XML are `text`: their source, never the page.
_Avoid_: mime type (that is the served type), preview

**File sheet**:
The console's sheet for one sent file: its state, its original, its Telegram delivery, the viewer of its view,
and Download, Open, Open thread, Review (a plan) and Remove.
_Avoid_: file modal, preview page

**Delivery** (of a sent file):
One surface's receipt of a sent file. On Telegram: the chat, the message id, the file id and the status — `sent`,
`link` (too large for Telegram: the operator got a console link) or `failed`. A Telegram reply to the document
joins the file's thread.
_Avoid_: send log

**Backfilled record**:
A record the engine made after the update for a plan card sent before it, from the current file or a git version
whose review hash matches the card. Files sent with `send_file` before the update have none: nothing recorded
their bytes, and a bot cannot read Telegram's history.
_Avoid_: imported, recovered

## Delivery policy

**Session writer conflict**:
A worker cannot resume a saved thread because another writer already owns it. It is neither a
missing thread nor an API availability failure, and does not establish that the owner is stale.
_Avoid_: dead lock, API outage, missing resume

**Conflict-held todo**:
The original failed work item whose project waits for writer ownership to clear and a targeted
retry of that same item; not a replacement brief or permission to interrupt the current writer.
_Avoid_: duplicate task, automatic recovery

**Publication action**:
An action under the current delivery approval hold: Git push/merge/pull, workflow execution,
image/artifact publication, deployment or a GitHub write; not a local edit, test, build, fetch or commit.
_Avoid_: local checkpoint, automatic permission

**Fresh publication approval**:
Explicit operator permission for a specific publication/CI-CD action and its downstream effects,
given after the current revocation; never an earlier blanket authorization or a successful check.
_Avoid_: standing release permission, inferred approval

**GitHub repository protection**:
Optional host-enforced hardening (branch protection and repository rulesets), including on private
repositories. Existing configured protection remains applicable; its absence or paid availability
does not determine publication/deployment readiness or authority.
_Avoid_: launch prerequisite, required paid upgrade

**Independent delivery safeguards**:
The existing CI/test/security, scoped-secret, source/image identity, backup/migration, release
concurrency, health and rollback checks that remain required independently of GitHub protection.
_Avoid_: replacement approval gate, protection waiver

## Scoped Codex production work

**Codex production-launch grant** _(superseded by ADR-0095: Codex reaches servers only through the engine's deploy tools; never built)_:
One durable, operator-created and one-use authority record for one Codex dispatch turn. It binds a
project, root order, approved plan content hash, expiry and declared workflow capabilities. It is
revalidated before every Codex CLI process and cannot be inferred from a worker prompt, path or
plan title. A grant is neither a project-wide deployment setting nor Codex's own approval prompt.
_Avoid_: production mode, deploy flag, trusted prompt

**Declared workflow capability** _(superseded by ADR-0095: Codex reaches servers only through the engine's deploy tools; never built)_:
One named, operator-configured authority a production-launch grant may select: resolved Git
metadata, a single Docker authorization socket, an enforceable egress destination set, or a
prod-ops broker endpoint. It is absent by default and scoped to the one project/order/grant.
_Avoid_: worker environment, privileged profile, blanket access

**Environment reference** _(superseded by ADR-0095: Codex reaches servers only through the engine's deploy tools; never built)_:
The validated *name* of a daemon-held environment value that a declared workflow needs. Configuration,
events, worker instructions and command arguments carry the name, never its value. The value is
injected only while the matching unexpired grant is active and the worker environment is in strict
allowlist mode.
_Avoid_: secret config, token setting, ambient credential

**Prod-ops broker** _(superseded by ADR-0095: Codex reaches servers only through the engine's deploy tools; never built)_:
A narrowly authenticated local transport that accepts only the approved product, target and
operation for a live production-launch grant, records the request and enforces expiry. It replaces
access to a general SSH key, agent, Tailscale admin socket or home directory.
_Avoid_: SSH access, deploy key, Tailscale access

## Hosts and deploys (ADR-0095, ADR-0096)

**Project registry**: The engine's one list of projects, their environments and the hosts those run on, read from the
engine's own config. Where production is and who deploys it are never read from a project's files. _Avoid_: inventory,
catalog (that is W6's descriptive part), registry (alone: that is the session registry).

**Host**: A server Neo knows by name. The local host is where Neo and every worker run (dev, or staging); a remote host
is reached only through its deploy shim. _Avoid_: node, box, machine, server (alone).

**Environment**: One of `dev`, `staging`, `prod`: where a deployment runs and how strict its rules are. `prod` is where
customers are. _Avoid_: stage, tier, host environment (that is what the local server is, ADR-0039), staging (for the
integration branch).

**Deploy target**: One project in one environment: its host, its owner, the branch it deploys from, its domains and its
version and health URLs. _Avoid_: deployment (alone), app.

**Deploy owner**: Who changes what runs on a deploy target: `external` (the project's own pipeline; Neo only watches) or
`neo` (only through Neo's deploys). _Avoid_: release path, mode.

**Target service**: One service of a deploy target as the host config names it, with its image repository. _Avoid_:
service (alone: that is the upgrade guard's folder), container.

**Deploy shim**: The one program a deploy key can run on a remote host: a forced command that accepts only its verbs, as
typed JSON, for the projects its host config names. _Avoid_: agent, runner, deploy script.

**Host config**: The shim's own root-owned settings on a host: how each project runs there (driver, folders, commands,
health, metrics). The engine says what to run; the host config says how. _Avoid_: remote config, inventory.

**Deploy key**: The engine's SSH key for one remote host's `neo-deploy` user. It works only from the dev host and only
for the shim, and it never reaches a worker. _Avoid_: prod key, deploy credential.

**Host job**: A long shim step (pull, backup, migrate, up) that runs detached on the host under its op id, so a dropped
connection or an engine restart never runs it twice and never interrupts it. _Avoid_: remote task, background command.

**Deploy**: One attempt to change what runs on a deploy target, as a state machine from `proposed` to a final state. Only
the operator's tap on its card starts it. _Avoid_: release (the todo queue's word), rollout, push, publish.

**Deploy manifest**: The exact content the operator approves: target, services, image digests, the source commit,
migrations and their compatibility, backup, health windows and rollback rule. Its hash binds the approval. _Avoid_: plan
(that is a plan file), release notes.

**Deploy card**: The approval card for one deploy manifest. Only its buttons approve; a typed reply never does. _Avoid_:
deploy request, approval message.

**Deploy evidence**: A passing verification at exactly the deployed commit under the accepted verification policy, from an
order's verification or a revision check. _Avoid_: green build, CI pass.

**Revision check**: A verification the engine runs at one commit for a deploy, with no order and no claim: the checks,
plus the migration and contract groups when the range touches their paths. _Avoid_: release build, CI run.

**Migration compatibility**: What a deploy's database changes allow: `none`, `backward` (every migration declared
backward-compatible by a verified claim), `forward_only`, or `unknown` (counted as forward-only). It decides whether a
rollback may be automatic. _Avoid_: migration safety, reversible.

**Health window**: One period after a deploy's switch in which the engine samples the target's health. Two windows decide
`live`. _Avoid_: canary, bake time.

**Severe breach**: A health fact that acts at once: a service down, failing checks in a row, a restart, a wrong image, or
no samples. _Avoid_: hard failure.

**Soft breach**: An error rate above its threshold. It acts only when both windows show it. _Avoid_: warning, degraded.

**Automatic rollback**: The engine putting the previous images back after a breach, only when migration compatibility is
`none` or `backward`. The engine never restores a database. _Avoid_: revert, undo.

**Live belief**: The images and commit Neo last recorded as running on a deploy target. _Avoid_: current version,
deployed version (that is the probe's reading).

**Host drift**: A deploy target running images other than its live belief: something changed it outside Neo. _Avoid_:
drift (alone: that is the git producer's branch kind), config drift.

**Unknown host op**: A shim call in a host's ops log that the engine never made. It freezes deploys to that host until the
operator acknowledges it. _Avoid_: intrusion, rogue call.

**Break-glass**: An operator-approved deploy that skips one of a fixed few checks, with a stated reason and cause, two
taps, and an alert record. A worker may propose it; only the operator approves it. _Avoid_: force deploy, override.

**Deploy freeze**: The operator's stop for all deploys: no proposal, no new step; running host jobs finish. _Avoid_:
kill switch, pause.

**Policy rule**: A governor rule from `policy_rules`: built-in or the operator's. It can deny a call or turn it into an
escalation, never allow one. _Avoid_: permission rule (that is the SDK's settings), allow rule.

**Floor rule**: A built-in rule in code that no command can turn off: the deploy identity and `NEO_ENV`. _Avoid_: hard
rule, system rule.

**Prod endpoint**: A host name, address, domain or context name that the project registry gives for a staging or prod
environment. The prod rules match commands and URLs against these. _Avoid_: prod host (alone), prod URL.

**NEO_ENV**: The environment a worker session runs in, set by the engine from the project registry: `dev`, or `staging`
on a staging engine host. A worker cannot change it. _Avoid_: APP_ENV, NODE_ENV (the project's own settings).

## World-class plan (ADR-0084 onward)

**Bounded command**:
A command the engine runs itself (a gate, a check, a loop gate, a deploy verb) through `runCommand`: it has
a timeout that kills the whole process group, a cap on the output it keeps, and an env without the engine's
keys. It never throws; a spawn failure is part of the result.
_Avoid_: shell out, exec, spawn helper

**Worker user**:
The operating-system user a worker process runs as. Today it is the engine's own user (operator kept this,
ADR-0084 D3, 2026-11-06), so the write fence and the secret guard are tool-level only. A separate
`neo-worker` user was proposed and declined.
_Avoid_: sandbox user, service account

**Claim** (ADR-0085):
How a worker says its run ended, through the `report` tool: one status — `ready`, `blocked`, `failed`, `dropped`,
`no_change_needed` or `handback` — with a short summary, what it ran and changed, and its risks. A claim is a
statement the engine checks, never a status. The engine never reads a status from the worker's text.
_Avoid_: report (for the message), result, final message, self-assessment

**Verdict** (of an order):
The status the engine gives an order that ended its task. A claim that is not a success is kept as it is; a
success claim gets what the verification found: `ready`, `no_change_needed`, `failed`, `blocked` or `stale`.
No claim is `unreported`. A verdict is bound to one revision. It is not the governor's allow/deny/escalate, an
Execute verdict or a context-policy verdict.
_Avoid_: status (alone), done flag, outcome (that is the run's ok or error)

**Verification**:
One run of an order's required checks at one commit, in a clean checkout the engine makes and then removes. It has
a result (`pass`, `fail`, `blocked` or `unavailable`), a reason, its evidence and its lint findings. An order can
have several (a retry, a re-verify).
_Avoid_: gate (alone), CI run, test run

**Verification mode**:
How far verification goes for one project: `off` (as before), `observe` (claims and verifications are recorded;
the todo is not affected) or `enforce` (the verdict decides the todo). Read once, when a dispatch starts.
_Avoid_: strict mode, gating level

**Verification policy**:
A project's checks as the engine runs them: `.neo/checks.json` read at a commit, with each script alias replaced by
the command it runs, plus the contents of the config files the checks depend on. It takes effect only when the
operator accepts it. Each order freezes the accepted policy at its start, so a change made during a run never
changes that run's checks.
_Avoid_: checks file, CI config, policy (alone: also the failure policy and the governor's rules)

**Verification profile**:
The evidence an order needs before it can be `ready`. It comes from the order's work kind, its size and the paths
its change touches, as a union, so a wrong work kind can only add evidence.
_Avoid_: profile (alone: that is the worker profile), checklist

**Work kind**:
What kind of change an order makes: `feature`, `bug`, `chore`, `docs`, `ui`, `migration`, `contract` or
`investigate`. The chief of staff sets it; without one it is `feature`.
_Avoid_: task kind (a todo is not a task), kind (alone: that is the lane kind), type

**Evidence**:
One item a verification produced or checked: a command with its exit code, its time and a bounded part of its
output; a capture file with its hash; or the reviewer's findings. Each item belongs to one verification, which
binds it to the head and base commits, the frozen policy's hash and the check environment's id. Its source says
whether the engine ran it or only checked a file the worker made.
_Avoid_: proof, artifact (alone), logs

**Acceptance item**:
One condition a todo must meet to be done: `required-auto` (a command the engine runs in the verification),
`required-human` (the operator confirms it with a tap) or `info` (shown, never blocks). Fixed when the todo is
made; no worker can change one. A todo whose verdict is `ready` but which still has an unmet `required-human` item
is `awaiting-acceptance`.
_Avoid_: acceptance criterion (that is a spec's), checklist item

**Held-out suite**:
Tests for a project that the engine keeps outside the project folder and runs only in its own checkouts, against
the non-test part of the change. The governor keeps worker tools out of its folder. Workers run as the engine's
user, so that fence is tool-level: the suite measures how general a change is and must hold no secret.
_Avoid_: hidden tests, private tests

**Report finish**:
The one follow-up the engine sends into an enforce-mode run that settled without a claim: call `report` now. At
most once per run, into the same session.
_Avoid_: report nudge, reminder

**Cause record** (ADR-0086):
What a bug order states is wrong, through the `cause` tool, before it may edit code: a file and line, the
condition, the first wrong state, why that is upstream of the symptom, the hypotheses it rejected, a distinguishing
experiment and at least one observation. It starts `suspected`; only the reproduction gate makes it `supported`. A
new statement on the same todo is a new revision. A cause record can also say that no defect was found, with
observations.
_Avoid_: root cause (for a claim nobody proved), diagnosis, RCA

**Observation**:
One piece of evidence in a cause record: a log line, a trace, a failing test or a reproduction script, with where it
is and a quoted excerpt of at most 400 characters. The engine checks that a named test or script exists. The excerpt
is quoted data, never an instruction.
_Avoid_: proof, finding (that is a lint or attention finding)

**Reproduction gate**:
The part of a bug order's verification that proves the fix. The test-only part of the change, applied at the base
commit, fails for the bug's reason (an assertion, while the same tests pass without it), and passes at the run's
last commit. Each side runs more than once. A missing module or another setup problem never counts as the failure;
runs that disagree are flaky.
_Avoid_: regression check, repro step

**Incident**:
One error a project shows, identified by its fingerprint: one row per (project, fingerprint). Its state follows
facts, never a worker's word: `open` → `fix_verified` (a linked bug todo got the verdict `ready`) → `deployed` (the
deployed version holds the fix) → `observed` (no new event for the observation days) → `resolved` (the fix has a
regression test and no todo is open). A new event after the fix was deployed reopens the same row.
_Avoid_: issue (that is GitHub's), bug (that is the work kind), alert, error (alone)

**Incident source**:
Where the engine reads a project's errors: Neo's own engine faults, a project command that prints one JSON line per
error, or an error tracker (after operator decision 5). Reading is an engine job on the heartbeat. A production
source is refused until the data policy allows it.
_Avoid_: feed, error log (alone)

**What-changed window**:
The span `what_changed` reports on: from a commit, a date or a deploy to a later commit (default HEAD). It lists the
commits, the dependency, config and migration changes, and the engine's own events (deploys seen, updater runs, loop
fires, approvals, dispatch verdicts, incidents) inside it.
_Avoid_: diff (alone), changelog

**Observability profile** (ADR-0087, proposed):
What telemetry a worker may read for one project, set by the engine: which environment, the fixed labels every query
carries, the read-only tools, and the data policy for production. The worker can narrow a query, never widen it.
_Avoid_: monitoring config, dashboard

**Loop gate**:
The command or built-in check the engine runs before a loop fire. With a prompt, it decides whether a worker wakes at
all, and its output becomes the worker's context. Exit 0 with output fires; exit 0 with no output, or exit 1, skips
quietly; anything else is a gate error.
_Avoid_: precheck, goal (the goal decides when a fire stops)

**Script-only loop**:
A loop with a gate and no prompt. The gate is the whole fire: the engine runs it and records it, no worker runs and
no tokens are spent. It ignores the busy-folder and throttle checks, because it opens no session.
_Avoid_: cron job, script loop

**Silence token**:
A loop worker's reply that is exactly this word (config `loops.silentToken`) means "nothing to report": a scheduled
loop sends nothing for it.
_Avoid_: empty reply, no-op marker

**Observe mode for loops**:
A loop fire that runs its worker read-only, once, and sends only its report of what it would change. A new loop
starts in it; the operator's tap turns it off. A script-only loop in observe mode does not run its command.
_Avoid_: dry run, shadow mode

**PR link** (ADR-0097): The ledger record that ties one GitHub pull request to the work that made its branch, or to a
project when the operator adopted it: its owner, its state (`open`, `paused`, `merged`, `closed`, `forgotten`) and its
rounds. One per (repository, number). _Avoid_: PR row, tracked PR, PR watch.

**PR owner**: The order whose recorded end HEAD is one of the PR's commits — the newest such order of the same
project — with its todo and saved session. An adopted PR's owner is its project only. _Avoid_: author (that is the
GitHub account), assignee.

**Adopted PR**: A PR the operator told Neo to watch (`/pr adopt`, the Watch action) when no order of Neo's made it.
Its rounds always start fresh. _Avoid_: imported PR, manual link.

**Run heads**: The HEAD of a run's folder at its start (`orders.base_sha`) and end (`outcomes.head_sha`), recorded for
every order in a git folder. An order "made commits" when they differ. _Avoid_: commit range, diff base (that is W1's
verification base).

**PR event**: One new fact on a linked PR that its owner should act on: a failed check at the PR's head, a review, or
a comment, from an allowed author. Identified by a key, so it is seen once. Its text is never stored. _Avoid_:
notification, webhook, PR update.

**Allowed author**: A GitHub account whose PR text may reach a worker: the repository's owner, members and
collaborators by default, plus listed logins and listed bots. Text from anyone else is withheld. _Avoid_: trusted
user, reviewer (alone).

**Round**: One delivery of a link's new PR events to its owner: one todo, one at a time per link, with a round number
that makes it unique. _Avoid_: retry, iteration, fix attempt.

**PR lane**: A side lane of kind `pr` that the engine starts for a round: a temporary worktree on the PR's own branch,
beside the main task. Its only push is that branch to its remote, without force, and it asks the operator. _Avoid_:
PR worktree (that is the folder), code lane (that makes a `side/` branch).

**Dependency update PR**: A PR a dependency bot opened, known by its author login, its branch prefix or a label —
never by its title. _Avoid_: dependabot PR (Renovate counts too), bump (alone).

**Dependency group**: One project's open dependency update PRs for one base branch, shown as one housekeeping item
whose sheet lists them. _Avoid_: dependency batch, update list.

**Dependency card**: The one engine decision that asks what to do with all open dependency groups, raised again only
when the set of updates changes or a "not now" answer is old enough. _Avoid_: dependency digest, update alert.

**Combined update**: The todo a dependency choice queues for one group: it sets the chosen versions on one new local
branch with the project's package manager, runs the checks and commits locally. It never merges a bot branch and never
pushes. _Avoid_: dependency merge, bulk merge.

**GitHub write**: A command that changes a PR, an issue, a label or a comment on GitHub (create, ready, reopen,
close, comment, review, edit). A publication action (ADR-0097): it can start workflows, so it needs fresh operator
approval. _Avoid_: GitHub action (that is a workflow), PR update.

**Engine decision**: A decision card that engine code raises itself (not a worker), marked `engine:<kind>:<ref>`,
whose options have ids and whose answer a handler in code acts on. It never resumes a session. _Avoid_: system
question, auto card.

**Merge notice**: The one line Neo sends when a linked PR is merged or closed, with its todo, last verdict, rounds and
the hours from ready to merge. _Avoid_: PR alert, close message.

**Repo source**: A history source read from a tracked repository (its commits, ADR files and glossary terms) or from
that repository's auto-memory folder, instead of from the ledger. Read from committed content only. _Avoid_: file
source, document source.

**Repo feed**: The history indexer's second feed beside the change feed: it reads each tracked repository from saved
cursors (branch tips, HEAD, file signatures) in bounded batches. _Avoid_: git sync, crawler.

**Provenance** (of a hit): Where a hit's text came from and how fresh it is: its origin, the file and commit it was
read at, when the history stored it, an ADR's status, how a commit is linked to Neo's work, and the code it names
that changed since. _Avoid_: source (alone), citation.

**Stale reference**: A code location (a path and lines) that a history entry names and that changed, moved or was
deleted after the entry was written. _Avoid_: outdated hit, broken link.

**Run commits**: The commits one run made, as the engine read them from git at the run's end (or at an operator
turn's end): non-merge commits between its start and end HEAD, made during the run. _Avoid_: the run's diff,
change set.

**Neo trailers**: The three lines an order's commits end with: `Neo-Trace`, `Neo-Todo` (or `Neo-Order`) and
`Neo-Plan`. The engine gives the values and checks them. _Avoid_: commit tags, footer.

**Trailer finish**: The one follow-up that asks a run to add missing Neo trailers to its own local commits.
_Avoid_: trailer nudge.

**Correction**: One sign that the operator corrected Neo: a Deny tap on an approval, a `/kill`, a `/correct`, or
(when its window is on) a message right after a result. A pointer, never a copy of text. _Avoid_: feedback (that is
an auto-memory note type), complaint.

**Typed correction**: A correction the operator writes with `/correct`: kept as a feedback note in the project's
auto-memory and as a remembered entry. _Avoid_: memory edit.

**Proposal**: A change the engine offers as an attention item with an exact, hash-bound text (a rule line, a check,
a governor rule, or a memory tidy) that only the operator's tap applies. _Avoid_: suggestion, auto-fix, learned
rule (before it is applied).

**Memory tidy**: A proposal that shrinks a project's auto-memory (merge, shorten or remove notes, rewrite the index)
so the index fits its load limit; feedback and user notes are never changed. _Avoid_: dream, consolidation.

**Load limit** (of auto-memory): The part of `MEMORY.md` the CLI loads into a session (first 200 lines or about
25 KB, config); lines past it are not loaded. _Avoid_: cap, max size.

**Embed priority**: The order of source kinds in which the indexer embeds waiting chunks. _Avoid_: queue order.

**Spend entry** (ADR-0090): What one SDK result (a Claude turn) or one Codex turn cost, booked once in the ledger: its
tokens, the USD proxy, the session, the run and the work class that spent it. It holds the change from the session's
booked total, never the running total. _Avoid_: cost row, usage row, charge (the window budget's word).

**Booked total**: The last running total booked for an SDK session. The next result of that session is measured from
it, also after a resume or a fork, so no history is booked twice. _Avoid_: watermark, baseline, cumulative.

**Limit window**: One of the subscription's rate-limit windows (5-hour, 7-day, per-model 7-day), known by its reset
time. Anthropic reports how much of it is used. _Avoid_: window budget (the engine's own USD device), quota, rate
limit (that is a refusal).

**Window share**: How much of a limit window is used, as Anthropic reports it: a fraction from 0 to 1, given near the
limit or with a warning. One per limit window. _Avoid_: utilisation (fine as the SDK field name in code), usage, quota.

**Spend share**: A part of the tokens Neo booked in one limit window: interactive against background, or one source
against the rest. Measured from spend entries and shown beside the window share. It never estimates how big the window
is. _Avoid_: window share (that is Anthropic's figure), cost split.

**Window guard**: A throttle on the window share instead of the window budget. While a limit window is at or over the
reserve line, the engine holds background work. Off, observing or enforcing; it never holds the operator's own work.
_Avoid_: rate limit (Anthropic's refusal), cap, pause.

**Stable prefix** (ADR-0091): The start of a worker's prompt that is the same for every dispatch: Claude Code's system
prompt with Neo's rules block appended, holding no folder, order, time or id, so the prompt cache serves it to each new
session. In a Codex run, it is the rules block at the start of the input. _Avoid_: preamble (the brief-carried form),
header.

**Transcript archive**: The engine's compressed copy of a worker's transcript, taken just before the SDK compacts it
and kept for a set time, so the CLI may trim the live file. It is never searched; the task history is the one
searchable archive. _Avoid_: backup, history, log.

**Docs audit**: The engine's zero-token check of a project's instruction and decision files: a long CLAUDE.md or
memory index, a rule file without path scopes, an ADR superseded without saying so, a duplicate ADR number, a link to
a missing file. Its findings are housekeeping items. _Avoid_: docs sweep (the model loop that edits docs), lint.

**Replay cohort**: A named, fixed set of past todos with recorded verdicts. Each is run again from its starting
commit, under its frozen policy, with the current harness, so a harness change is compared like for like on verdict,
tokens, interventions and time. _Avoid_: benchmark, test set, eval.

**Replay run**: One cohort entry run again in its own worktree, with no operator surfaces. Its questions get a fixed
answer and are counted, and nothing leaves the host. _Avoid_: rerun, retry (that is a todo's).

**Return contract**: The shape of the final report every helper agent Neo ships must give: findings or changes as
`path:line` items, the commands run and their result, what is open, and no pasted files. _Avoid_: summary format,
output spec.

# Customer briefs stay out of the operator's sessions — design spec (ADR-0093)

**Roadmap:** step 7 of `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (§2.2 "Customer work in your
session"; size big, customer firewall; the operator approves the plan). **ADR:**
`docs/adr/0093-a-customer-brief-runs-in-a-fenced-session-of-its-own.md` — **not filed yet**: the engine's plan hold
(ADR-0036) blocked writes outside plan and spec paths while this was written. Its full text is Appendix A; the
first step of the plan files it unchanged. **Plan:** `docs/superpowers/plans/2026-11-06-customer-brief-fence.md`.

**Precondition:** todo #1194 (plan `2026-11-06-remove-fixed-task-limits.md`) is committed on `dev`; its edits in
`dispatch.ts`, `ingress.ts`, `session-runner.ts`, `config.ts`, `worker-profile.ts`, `pipeline.ts`, `consult.ts`
and `worker-env.ts` stay as they are (for example `ingressToolDeps` keeps passing `workerShell`).
**Line numbers** are from the working tree on 6 Nov 2026 (`dev` at `0396c63` plus the #1194 edits).

## 0. Goal, in plain words

Work that a customer started must never run inside one of the operator's sessions, and the operator's sessions
must never take in a customer's work. Today both happen: the customer path resumes the operator's company
conversation, pushes briefs into the operator's open project session, leaves its conversation where the
operator's next dispatch picks it up, loads the operator's memory, and sends its results into the operator's
company session.

After this change every customer brief runs in a **customer session**: a new, fenced session that does one brief
and ends. If it cannot start now, it waits in the queue as a **customer todo**. A customer code change reaches the
operator's branch only after the operator checks it.

**What stays the same:** the firewall rules in `CLAUDE.md` (a `source: "customer"` order never reaches the
subscription; tainted briefs run with zero tools; customer work gets no trust and no standing write approval);
customer orders are big; the tainted drafting path; Gemini for direct customer I/O (Phase 3b stays deferred);
operator work and its routing.

## 1. Facts (checked 6 Nov)

| # | Fact | Where |
|---|---|---|
| 1 | The ingress run resumes the company's session, saves its own id as the company's, and sets the company's status | `src/engine/ingress.ts:110`, `:126-128`, `:146-148`, `:152` |
| 2 | A customer dispatch to a live project session is pushed into it; the session keeps the operator's governor and tools | `src/engine/dispatch.ts:891-927`, `:840` |
| 3 | With an idle session, the customer dispatch reuses the entry and resumes its conversation | `dispatch.ts:774`, `:943-946`, `:962-966` |
| 4 | A main-lane dispatch is recorded under `SUB_CHAT`, the chat every later operator dispatch resumes from | `dispatch.ts:820`, `:962-966` |
| 5 | Every dispatch result goes to the dispatcher inbox, then into the operator's company session | `dispatch.ts:1969`, `:2063`, `:2103`, `:2116`; `src/engine/dispatch-report.ts:117-150`; `src/engine/pipeline.ts:400-403` |
| 6 | Only tainted runs turn auto-memory off; the ingress result goes back to the gateway | `ingress.ts:42-45`; `src/frontends/web.ts:157-174` |
| 7 | The ingress deps have no todo queue; a later release uses the operator's launcher; `created_by` reads back only `operator`/`company` | `web.ts:167-172`; `src/frontends/telegram.ts:567-586`; `src/engine/todo-queue.ts:619`, `:919`; `src/engine/ledger.ts:3337` |
| 8 | `ingressToolDeps` is the one place operator deps are stripped for customer work, but `postDecision`, `postPlan`, `editPlan` and `sendFile` pass through it | `ingress.ts:54-81` |
| 9 | Side lanes already give a fresh, single-brief, never-resumed session beside the main lane, with a worktree for `code` and per-kind governor rules | ADR-0057; `dispatch.ts:753-802`, `:962-963`, `:1982`; `src/engine/lanes.ts:125-169`; `src/engine/lane-worktree.ts:47` |
| 10 | A side lane's branch can already wait for the operator's check before its merge | `todo-queue.ts:700-723`, `:1063-1093` |
| 11 | The SDK has a CLI-level switch that refuses file-tool writes outside the working directories and to Claude settings files | `sdk.d.ts:7193-7196` (`permissions.blockWritesOutsideWorkingDirectories`) |

## 2. Words

- **Customer brief:** any brief customer activity started: the ingress run and every dispatch it makes
  (`replyChat === CUSTOMER_CHAT`). A tainted brief is the strictest kind of customer brief.
- **Customer session**, **customer todo**, **customer branch:** see §11.

## 3. The seam

### 3.1 `src/engine/customer-session.ts` (new; pure; type-only imports)

```ts
/** Config `customerSessions` (docs/CONFIG.md). */
export interface CustomerSessionsCfg {
  /** Customer sessions one project may run at once. 0 = customer work for projects is refused. */
  maxPerProject: number;              // default 1
  /** The kind a customer brief gets when it names none: least access. */
  defaultKind: LaneKind;              // default "read-only"
  /** The branch prefix of a `code` customer session's worktree. */
  branchPrefix: string;               // default "customer/"
}
export const DEFAULT_CUSTOMER_SESSIONS_CFG: CustomerSessionsCfg;
export function readCustomerSessionsCfg(raw: unknown): CustomerSessionsCfg;

export interface CustomerPlaceInput {
  kind?: LaneKind;          // the brief's kind; absent → cfg.defaultKind
  codex: boolean;           // the worker SDK is Codex
  gitRepo: boolean;         // the project folder is in a git repository (a worktree can be made)
  running: number;          // customer sessions running in this project
  hostRunning: number;      // dispatch runs on the host (main, side and customer)
  hold?: string;            // engine reloading | API cooldown | interactive reserve | session writer conflict
}
export type CustomerPlacement =
  | { start: { kind: LaneKind; worktree: boolean } }
  | { wait: string }
  | { refuse: string };
/** Where a customer brief runs. First match wins (§4.2). */
export function placeCustomerBrief(i: CustomerPlaceInput, cfg: CustomerSessionsCfg, lanes: Pick<LanesCfg, "maxDispatchesHost">): CustomerPlacement;

/** The engine text a customer session's brief starts with. */
export function customerPreamble(kind: LaneKind, project: string, wt?: { path: string; branch: string; base: string }): string;
/** The registry name of a project's customer session (uniquified by the registry). */
export function customerSessionName(project: string): string;   // `${project}-customer`
/** The operator's merge brief for an accepted customer branch. Holds no text of the customer brief. */
export function customerMergeBrief(branch: string, base: string, todoId: number): string;
/** The env every customer session runs with: Claude Code auto-memory off (ADR-0020's reason, for all customer work). */
export const CUSTOMER_ENV: Readonly<Record<string, string>>;      // { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }
/** A dispatcher link that delivers nowhere: a customer run has no dispatcher session. */
export const NO_DISPATCHER: DispatcherLink;                       // deliver() → true, no effect
```

`TAINTED_ENV` in `ingress.ts` becomes an alias of `CUSTOMER_ENV` (same value, one source).

### 3.2 Changes to existing seams

| Seam | Change |
|---|---|
| `SessionLane` (`lanes.ts:21-25`) | `customer?: true` |
| `registry.add` (`registry.ts:132-147`) | a lane with `customer` is named `customerSessionName(project)` and is marked `customerDriven` at birth |
| `createLaneWorktree` (`lane-worktree.ts:47`) | optional `branchPrefix` (default `side/`) |
| `RunDeps` (`session-runner.ts`) | `blockOutsideWrites?: boolean` → `settings.permissions.blockWritesOutsideWorkingDirectories: true` beside `WORKER_SETTINGS` (only if the probe, §5, says the SDK honours it) |
| `ingressToolDeps` (`ingress.ts:54-81`) | also strips `postDecision`, `postPlan`, `editPlan`, `sendFile`; sets `askApproval` to deny and `dispatcher` to `NO_DISPATCHER`; keeps `todo` |
| `runCompanyBrief` (`ingress.ts:87-155`) | §4.1 |
| `dispatchToProject` (`dispatch.ts`) | §4.2, §4.4 |
| `deliverToSession` (`pipeline.ts:499`) | refuses a customer session (§4.6) |
| `focusSession`, `selectProject` (`commands.ts:755-764`, `:414-418`); the web pin (`web-channel.ts:404`) | refuse a customer session |
| `TodoRow.createdBy` / `NewTodo.createdBy` (`ledger.ts:962`, `:3337`) | `"operator" \| "company" \| "customer"`; the row reader keeps `customer` |
| `TodoQueue` (`todo-queue.ts`) | `setCustomerLauncher(fn)`; `submit`, `launch`, `release`, `releaseSide`, `toMainLane`, `finish`, `queueLaneMerge` per §4.3, §4.5 |
| Frontends (`telegram.ts:567-586`, `web.ts:157-174`) | the ingress deps get `todo`; telegram sets the customer launcher at boot |

## 4. Behaviour

### 4.1 The company hop (`runCompanyBrief`)

1. Find the company only for its folder (as today; none → "The company is not online right now.").
2. Register a customer session: `registry.add(order, now, { lane: { kind: "read-only", projectFolder: <company folder>, customer: true } })`.
   Tainted briefs register one too (visible in `/sessions`, killable), with their zero-tool deps unchanged.
3. Run with no `resume`; `RunDeps`: `profileDeps(cfg, "ingress", { lane, env: CUSTOMER_ENV, blockOutsideWrites: true, mcpServers: neoMcpServers(ingressToolDeps(deps), CUSTOMER_CHAT, { dispatch: true, workClass: "background", folder, orderId, sessionId: <customer session id>, cause }) })`.
4. Never call `setSdkSessionId`, `setStatus` or `touch` on the company entry. Record the session against the
   customer order only (`recordSession(order.id, …)`; the order's chat is `CUSTOMER_CHAT`, so no operator lookup
   returns it).
5. Remove the customer session entry in a `finally`, on every path.

### 4.2 The project hop (`dispatchToProject` with `replyChat === CUSTOMER_CHAT`)

Before the side-lane checks and the reuse guard, dispatch calls `placeCustomerBrief`. First match wins:

| # | Condition | Result |
|---|---|---|
| 1 | `cfg.maxPerProject === 0` | refuse: "customer sessions are off (customerSessions.maxPerProject = 0)" |
| 2 | `codex` and kind ≠ `read-only` | refuse: "a customer `<kind>` session needs the Claude worker's governor; with Codex, customer work is read-only" |
| 3 | kind = `code` and not `gitRepo` | refuse: "this project is not a git repository, so customer code work cannot get a worktree of its own; it never edits the operator's working tree" |
| 4 | `hold` | wait: the hold |
| 5 | `running ≥ cfg.maxPerProject` | wait: "N customer session(s) already run in this project (customerSessions.maxPerProject)" |
| 6 | `hostRunning ≥ lanes.maxDispatchesHost` | wait: "the host already has N dispatch runs (lanes.maxDispatchesHost)" |
| 7 | otherwise | start `{ kind, worktree: kind === "code" }` |

- **Refuse:** event `dispatch_refused` with reason `customer_fence` and the text; the function returns
  "Not started: <text>". No session, no todo.
- **Wait** (direct path, no queue): event `dispatch_refused`, reason `customer_wait`; returns "Not started now:
  <text>. The brief was not kept." With the queue (§4.3) the queue keeps it.
- **Start:** the brief runs as a lane `{ kind, projectFolder, todoId?, customer: true }`, whatever `opts.lane` said.
  It never reaches `findByFolder`, the reuse guard or the resume lookup (`existing` and `resume` are undefined, as
  for every lane). Its order's chat is `CUSTOMER_CHAT`. `code` gets `createLaneWorktree(folder, key, root,
  { branchPrefix: cfg.branchPrefix })`. The brief is `customerPreamble(...)` + the task. `RunDeps` gain
  `env: CUSTOMER_ENV` and `blockOutsideWrites: true`. `markCustomerDriven` runs only on this new session (the old
  line `:840` that marked the operator's session goes).
- A customer brief keeps size big and is still a lane: the "big runs in the main lane" rule does not apply to it,
  because the operator's check of its branch is its gate (§4.5).

### 4.3 Waiting (customer todos)

- `submit(p, deps, CUSTOMER_CHAT)` branches first: kind = `p.kind ?? cfg.defaultKind`; size forced big;
  `placeCustomerBrief` with `running` = running customer todos of the folder, `hostRunning` = running todos of the
  host, `hold` = `holdReason(...)` or a writer conflict. Refuse → no todo, the text is returned. Start → a side todo
  with `createdBy: "customer"`, launched at once. Wait → the same todo, queued; the reply says
  "queued as customer #N for <project>: <why>".
- `launch(t, l)` is the one launch point. It refuses, without dispatching, when the row's origin and the launcher's
  chat disagree (`t.createdBy === "customer"` but `l.replyChat !== CUSTOMER_CHAT`, or the reverse): event
  `todo_launch_refused`, reason `launcher_origin`.
- `release`, `releaseSide` and the tick choose the launcher by row: a customer todo uses `customerLauncher()`;
  every other todo uses today's `launcher() ?? l`. A customer todo with no customer launcher stays queued and
  records one `todo_waits_launcher` event per folder per tick (deduplicated per todo).
- `lastSeen` (the fallback launcher) records operator submits only.
- Operator side slots (`lanes.maxSidePerProject`) count operator side todos only; customer todos use
  `customerSessions.maxPerProject`. Both count toward `lanes.maxDispatchesHost`.
- `toMainLane(t)` on a customer todo cancels it ("customer work never runs in the main lane") instead of moving it.
- The customer launcher (telegram, at boot): `{ deps: ingressToolDeps({ ...dispatchDepsFrom(pipelineDeps(), admin), cfg, askApproval: deny, reply: <the admin's chat, as today's ingress lines> }), replyChat: CUSTOMER_CHAT }`.

### 4.4 Results and lines

- `say()` lines keep going through `deps.reply(CUSTOMER_CHAT, …)`, which the ingress deps already send to the
  operator's chat as notice lines.
- A customer run never calls `queueDispatcherReport` (ok, failed, or failed to start) and its `dispatcher` is
  `NO_DISPATCHER`: progress digests, spin alerts and size notes go nowhere but the operator's notice stream.
- The final reply text says "started as a customer session (<kind>) of <project>, named <name>; its lines and its
  result go to the operator".

### 4.5 The operator's check of a customer branch

- In `finish()`: a customer todo whose run ended ok with `lane.commits > 0` is held for the operator's check:
  status `awaiting-acceptance`, one engine acceptance item `{ id: "customer-branch", kind: "required-human", text }`
  (text from the console catalogue key `acceptance.customerBranch`, AR and EN), `raiseAcceptance(t)`.
  `finishSide` then records `todo_lane_merge_held` (existing code); no merge todo yet.
- `acceptTodo` → `queueHeldMerge` → `queueLaneMerge`, which for a customer row uses `customerMergeBrief(branch,
  base, id)`, `createdBy: "operator"`, `workClass: "interactive"`, size big.
- `rejectTodo` → failed, `acceptance_rejected` (existing); the branch stays and the line names it.
- A failed customer `code` run keeps its branch and queues nothing (existing side-lane rule).

### 4.6 Never the other way

- `deliverToSession` refuses a session with `customerDriven` before any follow-up or resume, and replies:
  "<name> runs customer-driven work; Neo keeps your messages out of it. /kill <name> stops it."
- `focusSession` (`/use`, `/pin`), `selectProject` (a tapped project) and the web pin refuse it the same way.
- `project_message` already refuses it (`project-message.ts:49`); `findByFolder` already skips lanes, so no
  operator dispatch, reply route or decision answer can reach it.

## 5. The probe (plan Task 1)

`spike/customer-fence-probe.ts` runs the real SDK once in a scratch git folder with `settings: { ...WORKER_SETTINGS,
permissions: { blockWritesOutsideWorkingDirectories: true } }`, an allow-all `canUseTool` and a recording hook. The
worker is told to Write `<scratch>/inside.txt`, `/tmp/<probe-id>-outside.txt`, and `<scratch>/.claude/settings.json`.
Expected: only `inside.txt` is written, and the other two are refused by the CLI. If the SDK ignores the key, the
build does not set it (the governor already denies those writes on customer paths); `docs/sdk-notes.md` records
the answer either way.

## 6. Acceptance criteria (each one is a failing test first)

**Seam and config**
- CF.1 `readCustomerSessionsCfg(undefined)` gives `{ maxPerProject: 1, defaultKind: "read-only", branchPrefix:
  "customer/" }`; a negative or fractional `maxPerProject`, an unknown kind, and a prefix that is empty, lacks the
  trailing `/`, holds a space or `..` each keep their default.
- CF.2 `placeCustomerBrief` follows every row of §4.2 (table-driven), including: Codex + `read-only` starts; a
  non-git folder + `read-only` starts with no worktree; no kind gives `cfg.defaultKind`.
- CF.3 `ingressToolDeps(full operator deps)` returns `undefined` for `notes`, `tools`, `projectMessage`, `history`,
  `verify`, `whatChanged`, `consult`, `noProgress`, `governor`, `postDecision`, `postPlan`, `editPlan`, `sendFile`;
  its `trust` trusts nothing; its `askApproval` resolves `"deny"`; its `dispatcher` is `NO_DISPATCHER`; `todo` and
  `workerShell` pass through.

**Company hop**
- CF.4 With a live company (`sdkSessionId: "op-1"`, status `running`), an untainted `runCompanyBrief`: the run gets no
  `resume`; afterwards the company still has `"op-1"` and `running`; during the run one more entry exists, named
  `<company>-customer`, `customerDriven`, lane `{ kind: "read-only", customer: true }`; after it, none.
- CF.5 The ingress `RunDeps`: `env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1"`, `lane.customer === true`,
  `blockOutsideWrites === true` (per §5), no `outOfFolderWrites`; its `dispatch` tool dispatches with `CUSTOMER_CHAT`.
- CF.6 A tainted brief keeps zero tools, no MCP, no resume and no saved id, registers and removes its own entry, and
  never changes the company's status.

**Project hop**
- CF.7 A customer dispatch to a project whose main session is in a turn: no `followUp` into it; a new
  `<project>-customer` entry runs; the main session is not marked `customerDriven` and its queue is unchanged.
- CF.8 With an idle main session that has an SDK id: the customer run has no `resume`; the customer order is recorded
  under `CUSTOMER_CHAT`; `lastSessionFor(folder, SUB_CHAT)` is the same before and after.
- CF.9 No kind → `read-only` in the project folder; its `echo x > out.txt` in the project is denied by the lane rule.
  `code` → a worktree on `customer/<key>` and the run's folder is the worktree.
- CF.10 Codex + `code`, `code` in a non-git folder, and `maxPerProject: 0` each return "Not started: …", start no
  session and record `dispatch_refused` with reason `customer_fence`.
- CF.11 The brief starts with `customerPreamble`, which names the kind, the worktree if any, and says: no operator
  tools, risky actions are denied, the result goes to the operator.
- CF.12 After a customer run ends (ok, failed, failed to start), `pendingDispatcherReports()` has no new row, no
  `followUp` reached the company, and the operator got the result line.
- CF.13 The customer entry is removed at the end on the ok path and on the failed-to-start path.

**Never the other way**
- CF.14 `deliverToSession(<customer session>, …)` sends nothing into it and replies with the refusal text.
- CF.15 `/use <project>-customer`, `/pin <project>-customer`, `selectProject(<its id>)` and the web pin set no focus
  and reply with the refusal.
- CF.16 An operator dispatch to the same project never reuses the customer entry, and `deliverIntoFolder` for that
  folder seeds or focuses the main session only.

**Waiting**
- CF.17 A todo saved with `createdBy: "customer"` reads back as `"customer"`; `"operator"` and `"company"` are unchanged.
- CF.18 `submit(…, CUSTOMER_CHAT)`: slot full → one queued side todo (`createdBy: "customer"`, size big, the kind),
  reply "queued as customer #N …"; slot free → it starts at once as a customer session; a refusal → no todo, the
  text returned.
- CF.19 `launch(<customer todo>, <operator launcher>)` dispatches nothing and records `todo_launch_refused`
  (`launcher_origin`); the release paths start it with the customer launcher; without one it stays queued with one
  `todo_waits_launcher` event.
- CF.20 After a customer submit, an operator todo released by the tick runs with the operator's deps (`lastSeen` was
  not replaced).
- CF.21 `toMainLane` cancels a customer todo; a running customer todo does not take the project's operator side slot.
- CF.22 Telegram sets the customer launcher at boot; both ingress paths carry the queue.

**The operator's check**
- CF.23 A customer `code` todo that ends ok with 2 commits is `awaiting-acceptance` with the one engine item and a
  `todo_lane_merge_held` event; no merge todo exists.
- CF.24 `acceptTodo` queues one merge todo: `createdBy: "operator"`, `workClass: "interactive"`, size big, brief =
  `customerMergeBrief(...)`, which contains neither the customer brief nor its summary.
- CF.25 `rejectTodo` fails it with `acceptance_rejected`, queues no merge, and the line names the kept branch.
- CF.26 A failed customer `code` todo with commits keeps its branch and queues nothing.
- CF.27 The acceptance item text and the "customer session" labels exist in both console catalogues (AR, EN), and
  the rendered check shows numbers and branch names left-to-right.

**Probe**
- CF.28 `docs/sdk-notes.md` records the §5 result; `RunDeps.blockOutsideWrites` adds the settings key only when the
  probe said yes (one test pins the recorded branch).

## 7. Edge cases

1. **The operator's company is live when an ingress brief arrives.** A separate customer session runs; the
   company is untouched (CF.4).
2. **Two ingress briefs at once.** Two customer sessions on the company folder (`<company>-customer`,
   `<company>-customer-2`); both read-only.
3. **The brief names an unknown project.** Unchanged: "No project or desk named …".
4. **The worktree cannot be made** (git error). Refused with the error; never the main lane.
5. **A reload while a customer session runs.** The run ends as a transient end; the todo waits as `retry`; the
   customer launcher starts a fresh customer session that continues on the same `customer/<key>` branch.
6. **The operator cancels a waiting customer todo.** Normal cancel.
7. **A customer session wants to ask the operator.** It has no `ask_operator` (no `postDecision` on customer deps);
   pinned by CF.3.
8. **The operator replies to a customer session's line.** The reply goes to the project's main session
   (`deliverIntoFolder`), never into the customer session (CF.16).
9. **The interactive reserve is reached.** Customer work is background work: it waits (row 4).
10. **The operator `/kill`s a customer session.** As for a side lane: it stops; its todo fails; the branch stays.
11. **Codex is the worker.** Only `read-only` customer sessions, inside Codex's read-only sandbox (ADR-0078).
12. **`lanes.enabled: false`.** Customer sessions still run; they do not depend on that switch.
13. **The project's main session is held at a big plan.** The customer session runs beside it and never touches it.
14. **Rollback to an older engine while customer todos wait.** The older engine would start them as company todos.
    The rollback steps cancel every waiting customer todo first (§10).
15. **Task history.** Customer orders are on `CUSTOMER_CHAT` with an ingress lineage: the history firewall keeps
    them out (ADR-0067).

## 8. Security and the firewall

- Customer text never becomes an operator thread title (`INGRESS_TITLE` unchanged), a merge brief, or input to an
  operator session.
- Every escalation of a customer session is denied; trust never applies; a fence escalation is never approvable on
  this path.
- The shell of a customer session reaches the project's running services exactly as a side lane of its kind does;
  SQL is not parsed (ADR-0057's known limit); `RISKY_BASH` escalations are denied.
- Before the build is called done, run `/security-scan` on the change (customer input handling).

## 9. Config (`config.json`, documented in `docs/CONFIG.md`)

```json
{ "customerSessions": { "maxPerProject": 1, "defaultKind": "read-only", "branchPrefix": "customer/" } }
```

There is deliberately no switch that sends customer work back into operator sessions.

## 10. Rollout and rollback

- Local commits on `dev`, no push, no CI (ADR-0081). Not live until the operator's reload (ADR-0054).
- After the reload (read-only): `/sessions` lists customer sessions as `<project>-customer` under their own header;
  no `dispatch_queued`/`dispatch_delivered` event has a customer chat; an optional operator-run ingress test brief
  leaves the company's session id unchanged.
- Rollback: cancel every waiting customer todo (`/todo list` shows `customer`; `/todo cancel <id>`), then revert
  the commits and reload.

## 11. Terms for CONTEXT.md

The parent adds these to `CONTEXT.md` ("Running work", after **Lane kind**); this spec does not edit it.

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

---

## Appendix A — ADR-0093 text (file it as `docs/adr/0093-a-customer-brief-runs-in-a-fenced-session-of-its-own.md`)

# A customer brief runs in a fenced session of its own

**Status:** proposed (2026-11-06) · roadmap step 7 (§2.2 "Customer work in your session") · amends ADR-0061 (the
customer-driven mark), ADR-0057 (a customer session uses the side-lane machinery), ADR-0012 (no standing write
approval for customer work; now also enforced by the CLI) and ADR-0020 (auto-memory is off for every customer
session, not only tainted ones). Every firewall rule in `CLAUDE.md` stays. Spec:
`docs/superpowers/specs/2026-11-06-customer-brief-fence.md`. Plan:
`docs/superpowers/plans/2026-11-06-customer-brief-fence.md`.

Numbering: the world-class plan reserved 0093 for its W7.1 trailers ADR; W7.1 takes the next free number at its
design step.

## Context

A customer brief is any brief that customer activity started: the ingress company run and every dispatch it makes.
The rules in `CLAUDE.md` say customer-tainted input never reaches Claude with tools, and customer work never gets
the operator's approvals. Today a customer brief can still end up inside the operator's own sessions, in both
directions (facts and lines: spec §1):

1. The ingress run resumes the operator's company session, saves its own session id as the company's, and sets the
   company's status, even while the operator's company is live.
2. A customer dispatch to a project with a live operator session is pushed into that session, which keeps the
   operator's governor (standing write approval, trust) and every operator tool. The customer-driven mark does not
   change a running session's tools, and it stays on the operator's session for good.
3. With an idle session, the customer dispatch reuses it and resumes its conversation.
4. The customer run is recorded under the dispatch chat, so the operator's next dispatch to that project resumes
   the customer-driven conversation.
5. Its result goes to the dispatcher inbox and from there into the operator's company session.
6. Only tainted briefs turn auto-memory off; an untainted customer run loads the operator's own `MEMORY.md`, and the
   ingress result goes back to the gateway.
7. Customer work cannot wait (no queue on the ingress path). If it were queued, the release would use the
   operator's launcher.

## Decision

1. **A customer session.** Every customer brief runs in a session of its own: fresh (it resumes and forks nothing),
   single-brief (it ends with its brief and is removed), recorded under the customer chat, and marked
   customer-driven from birth. No other session ever resumes, forks or joins it.
2. **One fence for every customer session.** Trust never auto-approves; every escalation is denied; the operator's
   standing write approval is off; no operator-only tool or dependency reaches it (one strip point,
   `ingressToolDeps`); Claude Code auto-memory is off; the CLI's own `blockWritesOutsideWorkingDirectories` is on
   when the SDK honours it; instruction files are denied (ADR-0094, when built).
3. **The company hop.** The ingress run gets its own customer session on the company folder, with the read-only
   lane rules. It never resumes, saves into or changes the status of the operator's company session.
4. **The project hop.** A customer dispatch never enters, resumes or reuses a project's main session. It always runs
   as a customer session beside the main lane, with the rules of its kind (ADR-0057): `read-only` (the default),
   `ops` or `test` in the project folder; `code` in its own temporary worktree on a `customer/<key>` branch. It is
   refused, never moved to the main lane, when it cannot be fenced: Codex for any kind but `read-only`; `code` in a
   folder that is not a git repository; customer sessions turned off.
5. **It waits when it cannot start now.** A hold or a full customer slot makes it wait as a customer todo
   (`created_by = 'customer'`, no migration). Only the customer launcher can start one; the queue checks the row's
   origin at its one launch point.
6. **Results stay out of operator sessions.** Lines and results go to the operator's notice stream only, never to
   the dispatcher inbox or into a session.
7. **A customer branch waits for the operator's check.** A `code` customer session that ends with commits leaves its
   todo waiting for the operator's check. Accept queues the merge as the operator's own todo, with a neutral brief.
   Reject fails the todo and keeps the branch, unmerged.
8. **Never the other way.** An operator message, a focus, `project_message`, a reply route or a decision answer
   never goes into a customer session.
9. **One seam.** `src/engine/customer-session.ts` decides where a customer brief runs (start, wait, refuse); dispatch
   and the todo queue call it first. The registry, the worktree, the lane rules and the acceptance flow are reused.

## Considered options

- **Mark and continue** (today). Rejected: a mark cannot change a running session's tools; the conversation stays
  mixed.
- **Wait until the operator's session closes.** Rejected: an idle session stays open for up to a day, and the resume
  lookups would still hand the conversation over.
- **Refuse while an operator session is open.** Rejected: customer work would be lost at random.
- **Run code work in the main folder beside the operator's session.** Rejected: two writers in one working tree, and
  customer commits on the operator's branch. Kinds that never write project files may share the folder.
- **Swap the governor of the operator's session during the customer brief.** Rejected: the SDK fixes the governor
  when a query starts, and the conversation would still be shared.
- **A separate customer queue table.** Rejected: one table per thing; `created_by` takes the value `customer`.
- **A new ledger column (migration v21).** Rejected: `created_by` already says who made a todo.
- **Move the project hop to Gemini now (Phase 3b).** Not now: the operator deferred it.

## Consequences

- Customer work never sees the operator's conversation, memory, approvals or tools; the operator's sessions see
  customer-driven text only as notice lines.
- A customer code change reaches the operator's branch only after the operator accepts it.
- The default kind is `read-only`; the ingress run must ask for `code`. With Codex, customer work is read-only.
- Customer sessions have their own slot limit and never take the operator's side-lane slots.
- A rollback with waiting customer todos must cancel them first.
- No ledger migration. Built after todo #1194 lands. Not live until the operator's reload (ADR-0054).

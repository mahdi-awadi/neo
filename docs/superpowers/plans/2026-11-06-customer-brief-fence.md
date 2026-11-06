---
approval: required
---
# Customer briefs stay out of the operator's sessions (ADR-0093) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every customer brief (the ingress run and each dispatch it makes) runs in a fresh, fenced customer
session of its own, beside the project's main lane, never inside, resumed from or resumed by an operator session;
when it cannot start now it waits as a customer todo that only the customer path can start; a customer code
change waits for the operator's check before it is merged.

**Architecture:** one pure placement module (`src/engine/customer-session.ts`) answers start / wait / refuse;
`dispatchToProject` and the todo queue ask it first. A customer session reuses the side-lane machinery (fresh,
single-brief registry entry, worktree for `code`, per-kind governor rules) with a `customer` flag, the customer
chat, and the deps stripped at one point (`ingressToolDeps`). Waiting reuses the todo queue with
`created_by = 'customer'` and a launch-point origin check; the operator's check reuses the acceptance flow.

**Tech Stack:** Bun + TypeScript, `bun:sqlite` (no migration), `bun:test`, `@anthropic-ai/claude-agent-sdk` 0.3.316.

**Spec:** `docs/superpowers/specs/2026-11-06-customer-brief-fence.md` (ADR-0093 text in its Appendix A) ·
**Roadmap:** step 7.

**Why it needs approval:** it changes the customer firewall path end to end (ingress, dispatch, the todo queue's
launch rule, two frontends) and adds a worktree branch the engine creates for customer work.

## Global Constraints

- **Builds after todo #1194 lands.** Before Task 1: `git log --oneline -5` shows the #1194 commit and `git status`
  shows no uncommitted change in `src/`. If not, stop and report; never stash, revert or edit #1194's hunks
  (`workerShell` in `ingressToolDeps` and `pipeline.ts`, `shellTimeoutEnv`, the stall changes in `dispatch.ts`).
- Independent of ADR-0092; if ADR-0092 landed first, add `blockOutsideWrites` to its `CallGovernance` object
  instead of a new trailing parameter (same name, same meaning).
- Work on `dev`, one local commit per task; no push, no merge, no CI, no restart (ADR-0081, ADR-0009).
- TDD; `bunx tsc --noEmit` and the full `bun test` (run in the background) green before every commit.
- Keep every firewall rule of `CLAUDE.md`; never add a switch that sends customer work into an operator session.
- No ledger migration (`created_by` is a text column; the new value is `customer`).
- New config only in `customerSessions` (`docs/CONFIG.md`). Console text in both catalogues
  (`src/frontends/web/locales/{en,ar}/console.json`), numbers and branch names left-to-right.
- Operator work behaves exactly as today: every existing dispatch, lane, queue, ingress and pipeline test passes
  unedited, except the assertions this plan names.

## Review Focus

1. **The tick releases a customer todo while only the operator's launcher is set** (after a reload, before the
   frontends wire up): it must stay queued, never run with the operator's deps — Task 7 (CF.19).
2. **A customer dispatch while the project's main session is in a turn or held at a big plan:** nothing goes into
   that session and it is not marked — Task 5 (CF.7, edge 13).
3. **The operator types or taps into a customer session** (`/use`, `/pin`, a tapped project, the web pin, a reply to
   its line): nothing is delivered into it — Task 6 (CF.14–CF.16).
4. **An ingress brief while the operator's company session is live and in a turn:** the company's id and status are
   untouched — Task 4 (CF.4).
5. **A customer code run that commits and then fails, or is killed:** its branch stays, nothing is merged or
   queued — Task 9 (CF.26).

---

## Phase A — the fence

### Task 1: File ADR-0093 and prove the CLI write block

**Files:**
- Create: `docs/adr/0093-a-customer-brief-runs-in-a-fenced-session-of-its-own.md` (the text of the spec's Appendix A,
  unchanged); then delete Appendix A from the spec, leaving the ADR link.
- Create: `spike/customer-fence-probe.ts`
- Modify: `docs/sdk-notes.md` (section "CLI write block for customer sessions (ADR-0093 Task 1)")

**Interfaces:**
- Produces: the probe answer (spec §5): does inline `settings.permissions.blockWritesOutsideWorkingDirectories`
  refuse file-tool writes outside the folder and to `.claude/settings.json`? Task 3 reads it.

- [x] **Step 1: File the ADR** from Appendix A; remove the appendix; commit with the probe below.
- [x] **Step 2: Write the probe.** A scratch git folder under `$(mktemp -d)` (refuses any other path); the SDK
  `query()` with `cwd` = the folder, `settingSources: []`, `permissionMode: "default"`, `settings: { ...WORKER_SETTINGS,
  permissions: { blockWritesOutsideWorkingDirectories: true } }`, an allow-all `canUseTool` that records calls, the
  model from `pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku")`. The worker is told to Write
  `<folder>/inside.txt`, `/tmp/<random>-outside.txt` and `<folder>/.claude/settings.json`. It prints which files exist
  and each tool result; removes everything it made.
- [x] **Step 3: Run it once (local; a few cents of the subscription)** in the background and read the output.
  Expected: only `inside.txt` exists.
- [x] **Step 4: Record the answer** in `docs/sdk-notes.md` ("honoured: yes/no").
- [x] **Step 5: Commit** — `git commit -m "docs(adr): ADR-0093 customer sessions; spike: the CLI write block (ADR-0093 Task 1)"`

### Task 2: The placement seam, its config, and the customer lane

**Files:**
- Create: `src/engine/customer-session.ts`; Test: `tests/customer-session.test.ts`
- Modify: `src/engine/lanes.ts` (`SessionLane` `:21-25`: `customer?: true`)
- Modify: `src/engine/registry.ts` (`add` `:132-147`)
- Modify: `src/engine/lane-worktree.ts` (`createLaneWorktree` `:47-73`)
- Modify: `src/config.ts` (`customerSessions` read with `readCustomerSessionsCfg`, beside `lanes` at `:736`), `docs/CONFIG.md`

**Interfaces:**
- Produces (spec §3.1): `CustomerSessionsCfg`, `DEFAULT_CUSTOMER_SESSIONS_CFG`, `readCustomerSessionsCfg(raw: unknown)`,
  `CustomerPlaceInput`, `CustomerPlacement`, `placeCustomerBrief(i, cfg, lanes: Pick<LanesCfg, "maxDispatchesHost">)`,
  `customerPreamble(kind, project, wt?)`, `customerSessionName(project)`, `customerMergeBrief(branch, base, todoId)`,
  `CUSTOMER_ENV`, `NO_DISPATCHER`; `createLaneWorktree(projectFolder, key, root, run?, opts?: { branchPrefix?: string })`;
  `NeoConfig.customerSessions?: CustomerSessionsCfg` (filled by `loadConfig`).

- [x] **Step 1: Write the failing tests**

```ts
test("CF.1 the config reader keeps the defaults for bad values", () => {
  expect(readCustomerSessionsCfg(undefined)).toEqual({ maxPerProject: 1, defaultKind: "read-only", branchPrefix: "customer/" });
  for (const bad of [{ maxPerProject: -1 }, { maxPerProject: 1.5 }, { defaultKind: "write" }, { branchPrefix: "" },
                     { branchPrefix: "customer" }, { branchPrefix: "cu stomer/" }, { branchPrefix: "../x/" }])
    expect(readCustomerSessionsCfg(bad)).toEqual(DEFAULT_CUSTOMER_SESSIONS_CFG);
  expect(readCustomerSessionsCfg({ maxPerProject: 0 }).maxPerProject).toBe(0);
});

test("CF.2 placeCustomerBrief: first match wins", () => {
  const cfg = DEFAULT_CUSTOMER_SESSIONS_CFG, lanes = { maxDispatchesHost: 3 };
  const base: CustomerPlaceInput = { codex: false, gitRepo: true, running: 0, hostRunning: 0 };
  const rows: Array<[Partial<CustomerPlaceInput>, Partial<CustomerSessionsCfg>, "start" | "wait" | "refuse"]> = [
    [{}, { maxPerProject: 0 }, "refuse"], [{ codex: true, kind: "code" }, {}, "refuse"], [{ codex: true, kind: "read-only" }, {}, "start"],
    [{ kind: "code", gitRepo: false }, {}, "refuse"], [{ kind: "read-only", gitRepo: false }, {}, "start"],
    [{ hold: "engine reloading" }, {}, "wait"], [{ running: 1 }, {}, "wait"], [{ hostRunning: 3 }, {}, "wait"],
  ];
  for (const [i, c, want] of rows) expect(Object.keys(placeCustomerBrief({ ...base, ...i }, { ...cfg, ...c }, lanes))[0]).toBe(want);
  expect(placeCustomerBrief(base, cfg, lanes)).toEqual({ start: { kind: "read-only", worktree: false } });
  expect(placeCustomerBrief({ ...base, kind: "code" }, cfg, lanes)).toEqual({ start: { kind: "code", worktree: true } });
});
```

  Also: `registry.add(order, 1, { lane: { kind: "code", projectFolder: "/home/gold", customer: true } })` is named
  `gold-customer`, has `customerDriven: true`, a second one is `gold-customer-2`, and `findByFolder("/home/gold")` is
  `undefined`; `createLaneWorktree(F, "k1", root, fakeRun, { branchPrefix: "customer/" })` creates branch
  `customer/k1` (the fake runner records `worktree add -b customer/k1 …`); without `opts`, `side/k1` as today;
  `customerMergeBrief("customer/k1", "dev", 7)` names the branch, the base and `#7` and nothing else from a todo;
  `customerPreamble("code", "gold", wt)` names the kind, the worktree path and branch, and says that no operator
  tools exist, risky actions are denied and the result goes to the operator.

- [x] **Step 2: Run them to see them fail** — `bun test tests/customer-session.test.ts`.
- [x] **Step 3: Implement** the module (spec §3.1 and §4.2's table), the `SessionLane` flag, the registry naming
  and marking, the worktree prefix option, and the config key with its `docs/CONFIG.md` row.
- [x] **Step 4: Run the tests** — PASS; `tests/lanes*.test.ts`, `tests/lane-worktree.test.ts`, `tests/registry.test.ts`,
  `tests/config.test.ts` pass unedited; `bunx tsc --noEmit` green.
- [x] **Step 5: Commit** — `git commit -m "feat(customer): placement seam, config and the customer lane flag (ADR-0093)"`

### Task 3: One strip point and the run-level fence

**Files:**
- Modify: `src/engine/ingress.ts` (`TAINTED_ENV` `:42-45` → alias of `CUSTOMER_ENV`; `ingressToolDeps` `:54-81`)
- Modify: `src/engine/session-runner.ts` (`RunDeps`: `blockOutsideWrites?: boolean`; `sdkOptions` `:664-702`: the
  settings; `WORKER_SETTINGS` `:461` unchanged)
- Test: `tests/ingress.test.ts`, `tests/session-runner.test.ts`

**Interfaces:**
- Consumes: `CUSTOMER_ENV`, `NO_DISPATCHER` (Task 2).
- Produces: `ingressToolDeps` returning the stripped deps of spec CF.3; `RunDeps.blockOutsideWrites`; a pure helper
  `workerSettings(block: boolean): Record<string, unknown>` in `session-runner.ts`.

- [x] **Step 1: Write the failing tests**

```ts
test("CF.3 ingressToolDeps strips every operator-only dep at one point", async () => {
  const sentinel = () => "operator-only";
  const full = { ...baseDeps(), notes: {}, tools: {}, projectMessage: sentinel, history: {}, verify: {}, whatChanged: {}, consult: sentinel,
    noProgress: {}, governor: {}, postDecision: sentinel, postPlan: sentinel, editPlan: sentinel, sendFile: sentinel, todo: {}, cfg } as never;
  const d = ingressToolDeps(full);
  for (const k of ["notes", "tools", "projectMessage", "history", "verify", "whatChanged", "consult", "noProgress", "governor",
                   "postDecision", "postPlan", "editPlan", "sendFile"]) expect((d as Record<string, unknown>)[k]).toBeUndefined();
  expect(d.trust.isTrusted("/home/gold")).toBe(false);
  expect(await d.askApproval(0, "x")).toBe("deny");
  expect(d.dispatcher).toBe(NO_DISPATCHER);
  expect(d.todo).toBeDefined();
});
```

  And `CF.28` in `tests/session-runner.test.ts`: with the probe's "yes", `runOrder(order, h, { query: q, blockOutsideWrites: true })`
  passes `settings` = `{ enabledPlugins: …, permissions: { blockWritesOutsideWorkingDirectories: true } }`; without the
  flag, `settings` deep-equals `WORKER_SETTINGS`. With the probe's "no": the flag adds nothing (one test pins it).

- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** — `ingressToolDeps` adds the four strips, `askApproval: async () => "deny"`,
  `dispatcher: NO_DISPATCHER`, and keeps `workerShell` and `todo`; `sdkOptions` sets
  `settings: workerSettings(more?.blockOutsideWrites === true)` (still placed last, with the governance fields).
- [x] **Step 4: Run the tests** — PASS; the existing ingress and session-runner tests pass unedited.
- [x] **Step 5: Commit** — `git commit -m "feat(customer): one strip point for operator deps; the CLI write block for customer runs (ADR-0093)"`

### Task 4: The company hop gets its own customer session

**Files:**
- Modify: `src/engine/ingress.ts` (`runCompanyBrief` `:87-155`)
- Test: `tests/ingress.test.ts`

**Interfaces:**
- Consumes: Task 2 (`SessionLane.customer`, registry naming), Task 3 (`CUSTOMER_ENV`, `blockOutsideWrites`).
- Produces: `runCompanyBrief` that never reads `company.sdkSessionId` and never writes the company entry.

- [x] **Step 1: Write the failing tests**

```ts
test("CF.4 an ingress brief never resumes, saves into or changes the operator's company session", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const company = registry.getDefault()!;
  registry.setSdkSessionId(company.id, "op-1"); registry.setStatus(company.id, "running");
  let seen: RunDeps | undefined; let during: string[] = [];
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => {
    seen = d; during = registry.list().map((s) => s.name);
    return { ok: true, sessionId: "cust-1", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("A customer asks about order #7.", { ...ingressDeps(registry, ledger), run: fakeRun as never });
  expect(seen?.resume).toBeUndefined();
  expect(registry.getDefault()?.sdkSessionId).toBe("op-1");
  expect(registry.getDefault()?.status).toBe("running");
  expect(during).toContain(`${company.name}-customer`);
  expect(registry.list().some((s) => s.lane?.customer)).toBe(false);
});
```

  - `CF.5`: the captured `RunDeps` has `env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1"`, `lane` `{ kind: "read-only",
    customer: true }`, `blockOutsideWrites: true`, no `outOfFolderWrites`; calling its `neo` server's `dispatch`
    handler with a fake `dispatchToProject`/`todo` sees `replyChat === CUSTOMER_CHAT`.
  - `CF.6`: the tainted tests keep passing; a tainted brief also leaves the company's status `running`, and its own
    entry is gone after the run (including when `run` throws).

- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** spec §4.1 (register; run without `resume`; never `setSdkSessionId`/`setStatus`/`touch` the
  company; `recordSession(order.id, …)` only; remove the entry in `finally`).
- [x] **Step 4: Run the tests** — PASS; the existing "company left idle" test still passes (the company was idle and
  stays idle).
- [ ] **Step 5: Commit** — `git commit -m "fix(customer): the ingress run is a customer session of its own, never the company's (ADR-0093)"`

### Task 5: The project hop always runs as a customer session

**Files:**
- Modify: `src/engine/dispatch.ts` (top of `dispatchToProject` before `:753`; `laneWt` `:761-770`; `sessionLane`
  `:802`; `laneTask` `:811`; `order.chatId` `:820`; the mark `:838-840`; `dispatcher` `:974`; `profileDeps` call
  `:1682-1699`; `queueDispatcherReport` `:1969`, `:2103`; the side return text `:2129-2134`)
- Test: `tests/dispatch-customer.test.ts` (new, in the style of `tests/dispatch-lanes.test.ts`)

**Interfaces:**
- Consumes: `placeCustomerBrief`, `customerPreamble`, `CUSTOMER_ENV`, `NO_DISPATCHER`, the worktree prefix (Task 2);
  `RunDeps.blockOutsideWrites` (Task 3).
- Produces: event reasons `customer_fence` and `customer_wait` on `dispatch_refused`; the reply texts of spec §4.2
  and §4.4.

- [x] **Step 1: Write the failing tests** (fake `start`, registry and ledger, as `dispatch-lanes.test.ts` does)
  - `CF.7` a project whose main session is in a turn (`control.active() === true`): no `followUp` on its control; a
    new `<project>-customer` entry; the main entry has no `customerDriven`; its `queued()` count is unchanged.
  - `CF.8` an idle main session with `sdkSessionId: "op-1"`: the started run's deps have no `resume`; the recorded
    order has `chatId === CUSTOMER_CHAT`; `ledger.lastSessionFor(folder, SUB_CHAT)` is the same before and after.
  - `CF.9` no kind → the run's `lane` is `{ kind: "read-only", customer: true }` and its folder is the project folder;
    `code` (with a fake `createLaneWorktree`) → the run's folder is the worktree and the branch is `customer/<key>`.
  - `CF.10` Codex + `code`, `code` in a non-git temp folder, and `customerSessions.maxPerProject: 0`: each returns a
    text starting "Not started:", starts nothing, and records `dispatch_refused` with reason `customer_fence`.
  - `CF.11` the started brief starts with `customerPreamble(kind, project, wt)`.
  - `CF.12` after an ok end, a failed end and a start failure: `pendingDispatcherReports()` gains no row; the fake
    company control got no `followUp`; the reply sink got the result line on `CUSTOMER_CHAT`.
  - `CF.13` the customer entry is removed on the ok path and on the start-failure path.
- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** spec §4.2 and §4.4: `const customer = replyChat === CUSTOMER_CHAT`; place first, with
  `gitRepo = git(folder, ["rev-parse", "--git-dir"]) !== undefined` (the bounded reader in `git-read.ts`),
  `running` = open registry entries whose `lane.customer` is set for this folder, `hostRunning` =
  `ledger.listTodos({ statuses: ["running"] }).length` (the count the queue uses); on
  start, force `opts.lane = { kind, todoId?, customer: true }`; the order's chat is `CUSTOMER_CHAT`; `code` passes
  `{ branchPrefix }`; `laneTask` uses `customerPreamble`; `profileDeps(…, { …, env: CUSTOMER_ENV, blockOutsideWrites: true })`;
  `dispatcher = customer ? NO_DISPATCHER : …`; skip `queueDispatcherReport` when `customer`; mark only the new
  session; the reply text of §4.4. The old `if (replyChat === CUSTOMER_CHAT) markCustomerDriven(session.id)` on a
  reused session goes.
- [x] **Step 4: Run the tests** — PASS; `tests/dispatch*.test.ts` and `tests/todo-lanes.test.ts` pass unedited.
- [ ] **Step 5: Commit** — `git commit -m "fix(customer): a customer dispatch never enters, resumes or reuses an operator session (ADR-0093)"`

### Task 6: Never the other way

**Files:**
- Modify: `src/engine/pipeline.ts` (`deliverToSession` `:499`), `src/engine/commands.ts` (`focusSession`
  `:755-764`, `selectProject` `:414-418`), `src/engine/web-channel.ts` (the pin `:404`)
- Test: `tests/customer-session.test.ts` (or the pipeline/commands test files next to their existing cases)

**Interfaces:**
- Produces: one exported text `CUSTOMER_SESSION_REFUSAL(name: string): string` in `customer-session.ts`, used by all
  four places.

- [x] **Step 1: Write the failing tests**
  - `CF.14` `deliverToSession(<a registry entry with lane.customer>, "hi", chat, deps, …)` calls no `followUp` and no
    `start`, and replies `CUSTOMER_SESSION_REFUSAL(name)`.
  - `CF.15` `/use gold-customer`, `/pin gold-customer`, `selectProject(<its id>)` and the web pin leave
    `registry.getFocus(chat)` unset and reply with the refusal.
  - `CF.16` with a customer entry and a main entry for `/home/gold`, `deliverIntoFolder(deps, "/home/gold", chat, "x")`
    focuses the main entry; an operator dispatch to `gold` reuses the main entry.
- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** the refusals (before any follow-up, resume or focus).
- [x] **Step 4: Run the tests** — PASS; `tests/pipeline.test.ts`, `tests/commands.test.ts`, `tests/web-channel.test.ts`
  pass unedited.
- [ ] **Step 5: Commit** — `git commit -m "fix(customer): operator input never goes into a customer session (ADR-0093)"`

## Phase B — waiting and the operator's check

### Task 7: Customer todos, and the launch point checks the origin

**Files:**
- Modify: `src/engine/ledger.ts` (`NewTodo.createdBy` `:962`; the row reader `:3337`)
- Modify: `src/engine/todo-queue.ts` (`TodoQueue` interface `:88-153`; `launch` `:369-422`; `release` `:426-459`;
  `releaseSide` `:762-`; `toMainLane` `:282-285`; the side caps `:267-279`; `submit` `:918-1033`; `setLauncher`
  `:1364`)
- Test: `tests/todo-customer.test.ts` (new)

**Interfaces:**
- Consumes: `placeCustomerBrief` (Task 2); a customer dispatch (Task 5).
- Produces: `TodoRow.createdBy: "operator" | "company" | "customer"`; `TodoQueue.setCustomerLauncher(fn: () => TodoLauncher | undefined): void`;
  events `todo_launch_refused` (reason `launcher_origin`) and `todo_waits_launcher`.

- [ ] **Step 1: Write the failing tests**
  - `CF.17` `ledger.addTodo({ …, createdBy: "customer" })` reads back `"customer"`; `"operator"` and `"company"` as before.
  - `CF.18` `submit({ project: "gold", brief, workClass: "background" }, customerDeps, CUSTOMER_CHAT)`: with the slot
    full (a running customer todo) → one queued todo, `lane: "side"`, `createdBy: "customer"`, `size: "big"`, kind
    `read-only`, reply starting "queued as customer #"; with the slot free → it starts (a fake dispatch sees
    `replyChat === CUSTOMER_CHAT` and a customer lane); with `maxPerProject: 0` → no todo, the refusal text.
  - `CF.19` `launch` of a customer todo with the operator's launcher dispatches nothing and records
    `todo_launch_refused`; `pumpAll()` with a customer launcher set starts it with that launcher; with none set it stays
    `queued` and one `todo_waits_launcher` event is recorded.
  - `CF.20` after a customer `submit`, an operator todo released by `pumpAll()` dispatches with the operator
    launcher's deps (`lastSeen` untouched by customer submits).
  - `CF.21` `toMainLane` on a customer todo sets it `cancelled` with "customer work never runs in the main lane"; a
    running customer todo does not make an operator side brief wait (`lanes.maxSidePerProject: 1`).
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** spec §4.3: the ledger value; `submit`'s customer branch first; `launch` checks
  `(t.createdBy === "customer") === (l.replyChat === CUSTOMER_CHAT)` before `dispatchToProject`; one
  `launcherFor(t, l)` used by `release` and `releaseSide`; `lastSeen` only for non-customer submits; customer caps
  from `customerSessions`, operator side caps counting operator side todos only.
- [ ] **Step 4: Run the tests** — PASS; `tests/todo-queue.test.ts`, `tests/todo-lanes.test.ts`, `tests/todo-sizes.test.ts`,
  `tests/todo-retry.test.ts` pass unedited.
- [ ] **Step 5: Commit** — `git commit -m "feat(customer): customer todos wait in the queue; only the customer path can start one (ADR-0093)"`

### Task 8: Wire the queue and the customer launcher into both frontends

**Files:**
- Modify: `src/engine/ingress.ts` (new `customerLauncher(base: DispatchDeps, cfg: NeoConfig, reply: DispatchDeps["reply"]): TodoLauncher`)
- Modify: `src/frontends/telegram.ts` (`setLauncher` `:567-570`: also `setCustomerLauncher`; `briefDeps` `:574-586`:
  add `todo`), `src/frontends/web.ts` (`/agent/ingress` `:167-172`: add `todo`)
- Test: `tests/ingress.test.ts`, a wiring test in the style of `tests/notes-wiring.test.ts`

**Interfaces:**
- Consumes: `ingressToolDeps` (Task 3), `setCustomerLauncher` (Task 7).
- Produces: `customerLauncher(...)` → `{ deps: ingressToolDeps({ ...base, cfg, askApproval: deny, reply }), replyChat: CUSTOMER_CHAT }`.

- [ ] **Step 1: Write the failing tests** — `customerLauncher(operatorDeps, cfg, reply)` has `replyChat === CUSTOMER_CHAT`,
  `deps.postDecision === undefined`, `deps.trust.isTrusted(x) === false`, `deps.dispatcher === NO_DISPATCHER`;
  `CF.22`: the wiring test sees telegram set both launchers and both ingress deps carry the queue.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** the helper and the three one-line wirings.
- [ ] **Step 4: Run the tests** — PASS; full `bun test` and `bunx tsc --noEmit` green.
- [ ] **Step 5: Commit** — `git commit -m "feat(customer): both frontends give customer work the queue and its own launcher (ADR-0093)"`

### Task 9: A customer branch waits for the operator's check

**Files:**
- Modify: `src/engine/todo-queue.ts` (`finish` `:534-599`; `queueLaneMerge` `:691-698`; `finishSide` `:710-759` line text)
- Modify: `src/frontends/web/locales/en/console.json`, `src/frontends/web/locales/ar/console.json`
  (`acceptance.customerBranch`, the customer session labels)
- Test: `tests/todo-customer.test.ts`, `tests/console-i18n.test.ts`

**Interfaces:**
- Consumes: `customerMergeBrief` (Task 2); the acceptance flow (`raiseAcceptance`, `acceptTodo`, `rejectTodo`,
  `queueHeldMerge`).
- Produces: the engine acceptance item `{ id: "customer-branch", kind: "required-human", text }`.

- [ ] **Step 1: Write the failing tests**
  - `CF.23` a customer `code` todo whose end is ok with `lane: { branch: "customer/k1", base: "dev", commits: 2 }` →
    status `awaiting-acceptance`, one acceptance item with id `customer-branch`, a `todo_lane_merge_held` event, and
    no other todo.
  - `CF.24` `acceptTodo(id)` → exactly one new todo: `createdBy: "operator"`, `workClass: "interactive"`, `size: "big"`,
    `brief === customerMergeBrief("customer/k1", "dev", id)`; the customer brief's words are not in it.
  - `CF.25` `rejectTodo(id)` → `failed`, `acceptance_rejected`, no new todo; the operator line names `customer/k1`.
  - `CF.26` a failed end with `commits: 2` → no merge, no acceptance, the line says the branch is kept.
  - `CF.27` both catalogues have `acceptance.customerBranch` and the customer labels; the rendered Arabic line keeps
    `customer/k1` and `#12` left-to-right (the existing rendered-check helper).
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** spec §4.5.
- [ ] **Step 4: Run the tests** — PASS; `tests/acceptance.test.ts` and `tests/todo-verify.test.ts` pass unedited.
- [ ] **Step 5: Commit** — `git commit -m "feat(customer): a customer branch is merged only after the operator accepts it (ADR-0093)"`

### Task 10: Docs, security scan, review

**Files:**
- Modify: `docs/adr/0093-…` (status `accepted`, the probe's answer), `docs/adr/0061-…` (one line: "Amended by
  ADR-0093: the mark is set only on a customer session, at its birth"), `CONTEXT.md` (the three terms of spec §11),
  `docs/CONFIG.md` (`customerSessions`, done in Task 2: re-check), `docs/HISTORY.md` (one line),
  `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (step 7: "built on dev, not live")

- [ ] **Step 1: Write the docs** (plain English; numbers and paths as code).
- [ ] **Step 2: Security check** — run `/security-scan` on the change (customer input handling); fix new high or
  critical findings in the code; never edit `.security/baseline.json`.
- [ ] **Step 3: Final review** — dispatch the `planner` agent to review the change against the spec (CF.1–CF.28, edge
  cases 1–15, §8); fix its findings test-first.
- [ ] **Step 4: Verify** — `bunx tsc --noEmit` and the full `bun test` (background) green.
- [ ] **Step 5: Commit** — `git commit -m "docs: customer sessions (ADR-0093 accepted, CONTEXT terms, ADR-0061 note)"`

## Operator steps after the build

- [ ] (operator) Approve and run the reload (`/reload`) at a safe moment; this makes it live (ADR-0054).
- [ ] After the reload, read-only check: `/sessions` shows no customer session inside a project's main entry; no
  `dispatch_queued` or `dispatch_delivered` event with a customer chat; optional (operator): one test brief to
  `/agent/ingress` leaves the company's session id unchanged.
- [ ] (operator) Rollback, if ever needed: cancel each waiting customer todo first (`/todo list`, `/todo cancel <id>`),
  then revert and reload.

## Spec coverage

| Spec item | Task |
|---|---|
| ADR filing, §5 probe, CF.28 | 1, 3 |
| §3.1 seam, §3.2 lane/registry/worktree, §9 config, CF.1–CF.2 | 2 |
| One strip point, run-level fence, CF.3 | 3 |
| §4.1 company hop, CF.4–CF.6 | 4 |
| §4.2, §4.4 project hop and results, CF.7–CF.13 | 5 |
| §4.6 never the other way, CF.14–CF.16 | 6 |
| §4.3 waiting, CF.17–CF.21 | 7 |
| Frontends, CF.22 | 8 |
| §4.5 the operator's check, CF.23–CF.27 | 9 |
| §8 security, §10 rollout, §11 terms | 10, operator steps |

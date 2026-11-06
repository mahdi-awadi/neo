---
approval: required
---
# Shell folder (ADR-0092) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every rule that reads a worker's shell command (upgrade guard, project fence, held-out fence, cause gate,
side-lane rules, bisect guard, publication rule) starts from the folder the shell is really in, which the CLI
reports with each call, so `cd ui` + `sed -i … package.json` counts `ui/package.json` (standard, not big) and a
relative write that reaches another project is fenced.

**Architecture:** one pure resolver and one bounded per-run record (`src/engine/shell-folder.ts`). The governor
hook notes each call's folder by tool-use id; `canUseTool` and the stream observers read it back; `GovernorCtx`
carries it as `shellFolder`; one helper in `governor.ts` picks the walk start. The upgrade guard gets the call's id
and folder through the steer. A live SDK probe runs first and can stop the build.

**Tech Stack:** Bun + TypeScript, `bun:test`, `@anthropic-ai/claude-agent-sdk` 0.3.316.

**Spec:** `docs/superpowers/specs/2026-11-06-shell-folder-paths.md` · **ADR:**
`docs/adr/0092-a-shell-call-is-judged-from-the-folder-its-shell-is-in.md` · **Roadmap:** step 4.

**Why it needs approval:** it changes the governor's input on every Claude tool call (the hook and `canUseTool`),
and with it the project fence, the held-out fence and the cause gate.

## Global Constraints

- **Builds after todo #1194 lands.** Before Task 1, `git log --oneline -5` must show the #1194 commit ("remove fixed
  task limits") and `git status` must show no uncommitted change in `src/`. If not: stop and report; never stash,
  revert or edit #1194's hunks (`workerShell`, `shellTimeoutEnv`, `dispatchStallMs: 0`, `runningCallAlive`, the
  stay-alive sentence).
- Work on `dev` in `/home/neo`, one local commit per task; no push, no merge, no CI, no restart (ADR-0081,
  ADR-0009). The reload is the operator's.
- TDD: the failing test first, then the code. `bunx tsc --noEmit` and `bun test` green before each commit. Run the
  full `bun test` in the background and read its log; never wrap a test in `timeout`.
- No new config key, no ledger migration, no new operator-facing text, no dispatch-preamble change (the preamble
  ceiling test stays as it is).
- Additive signatures only: every new parameter is optional and trailing, so the 35 existing direct calls of
  `buildCanUseTool` / `buildGovernorHook` / `governorCtxFor` in 10 test files keep compiling unchanged.
- With no shell folder, every verdict equals today's. Every existing governor, lane, size-guard and hook test stays
  green without edits.
- Codex runs are untouched.

## Review Focus

1. **The hook input has no `cwd`, or a relative one** (an older CLI, a malformed event): verdicts equal today's —
   pinned in Task 3 (SF.17).
2. **The stream reports a call before the hook runs** (the order is not fixed): the guard counts the hook's
   folder — pinned in Task 5 (SF.13).
3. **A subagent's call while the main shell stands in a sub-folder:** judged from the folder the probe proved —
   pinned in Task 2 (S3 row) and Task 4 (SF.15).
4. **A shell folder that is a symlink into another project:** fenced where it leads — pinned in Task 4.
5. **A long run with thousands of calls, or calls denied before they run:** the record stays bounded and never
   throws — pinned in Task 2 (SF.2).

---

### Task 1: Prove on the real CLI that the hook's `cwd` follows `cd`

**Files:**
- Create: `spike/shell-folder-probe.ts`
- Modify: `docs/sdk-notes.md` (new section "Shell folder (ADR-0092 Task 1, SDK 0.3.316, <date>)")

**Interfaces:**
- Produces: the answers S1–S6 (spec §2), written in `docs/sdk-notes.md`; Tasks 2, 4 and 5 read them.

- [x] **Step 1: Write the probe**

  `bun run spike/shell-folder-probe.ts` creates a scratch folder `$(mktemp -d)/neo-shell-probe` (refuses any other
  path), `git init`, `ui/package.json` with `{ "version": "1.0.0" }`. It calls the SDK `query()` directly with
  `cwd` = the scratch folder, `settingSources: []`, `permissionMode: "default"`, `maxTurns: 20`, the model from
  `pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku")` (no literal model id), and:
  - `hooks.PreToolUse`: records `{ tool_name, tool_use_id, cwd, agent_id }`, returns `{}`;
  - `hooks.CwdChanged`: records `{ old_cwd, new_cwd }`;
  - `canUseTool`: records `{ toolName, toolUseID, agentID }`, returns `{ behavior: "allow", updatedInput: input }`.

  The prompt orders exactly: Bash `cd ui`; Bash `pwd`; Bash `cd /tmp`; Bash `pwd`; Write `file_path`
  `probe-relative.txt` (exactly that relative path), content `probe`; one Agent (Task) call, `general-purpose`,
  that runs Bash `cd ui` then Bash `pwd` and reports; then reply `DONE`. It prints one JSON object: the hook
  records, the `canUseTool` records, each `pwd` output, where `probe-relative.txt` exists (`<dir>`, `<dir>/ui`,
  none), and the `CwdChanged` records. It removes the scratch folder at the end.

- [x] **Step 2: Run it once (costs a few cents of the subscription; local only)**

  Run: `bun run spike/shell-folder-probe.ts > /tmp/neo-shell-probe.json 2>&1` (in the background), then read the file.
  Expected: S1 call 2 `cwd` = `<dir>/ui`; S2 call 4 `cwd` = `<dir>`; S4 ids equal.

- [x] **Step 3: Record S1–S6 in `docs/sdk-notes.md`, and apply the spec §2 table**

  If S1 is not "yes": STOP here. Commit only the probe and the notes, and report to the operator that ADR-0092
  needs revising (source: `CwdChanged`). Otherwise write, under the section, one line per row: the answer and which
  branch of Tasks 2, 4, 5 it selects (S3: agent rule; S4: fallback on/off; S5: file-tool paths follow the shell or
  not).

- [x] **Step 4: Commit**

```bash
git add spike/shell-folder-probe.ts docs/sdk-notes.md
git commit -m "spike(governor): prove the PreToolUse cwd follows cd on SDK 0.3.316 (ADR-0092 Task 1)"
```

### Task 2: The resolver and the per-run record

**Files:**
- Create: `src/engine/shell-folder.ts`
- Test: `tests/shell-folder.test.ts`

**Interfaces:**
- Produces: `shellFolderOf(reported: unknown): string | undefined`; `SHELL_FOLDER_LOG_MAX = 256`;
  `interface ShellFolderLog { note(toolUseId: string | undefined, reported: unknown, agentId?: string): string | undefined; of(toolUseId: string | undefined, agentId?: string): string | undefined; drop(toolUseId: string | undefined): void }`;
  `createShellFolderLog(opts?: { max?: number }): ShellFolderLog`.

- [x] **Step 1: Write the failing tests**

```ts
test("SF.1 shellFolderOf takes an absolute path only, normalized", () => {
  expect(shellFolderOf("/home/gold/ui")).toBe("/home/gold/ui");
  expect(shellFolderOf("/home/gold/ui/")).toBe("/home/gold/ui");
  for (const bad of [undefined, null, "", "ui", "./ui", 42, {}]) expect(shellFolderOf(bad)).toBeUndefined();
});

test("SF.2 the log notes by tool-use id, stays bounded, drops on result, never throws", () => {
  const log = createShellFolderLog({ max: 2 });
  expect(log.note("a", "/p/ui")).toBe("/p/ui");
  expect(log.of("a")).toBe("/p/ui");
  expect(log.of("zz")).toBeUndefined();
  expect(log.of(undefined)).toBeUndefined();
  expect(log.note("b", "relative")).toBeUndefined();
  log.note("c", "/c");
  log.note("d", "/d");
  expect(log.of("a")).toBeUndefined(); // the bound evicted the oldest
  log.drop("c");
  expect(log.of("c")).toBeUndefined();
  expect(() => log.note(undefined, "/x")).not.toThrow();
});
```

  Plus the probe rows, written to match `docs/sdk-notes.md`:
  - S3 = no → `test("S3 a subagent call's cwd is not noted: it is judged from the project folder")`:
    `log.note("s1", "/p/ui", "agent-1")` returns `undefined` and `log.of("s1", "agent-1")` is `undefined`.
  - S4 = no → `test("S4 an id canUseTool never saw falls back to the newest folder of the same agent")`:
    after `note("h1", "/p/ui")`, `of("other")` is `"/p/ui"`, and `of("other", "agent-1")` is `undefined`.

- [x] **Step 2: Run them to see them fail**

  Run: `bun test tests/shell-folder.test.ts` — Expected: FAIL (module not found).

- [x] **Step 3: Implement `src/engine/shell-folder.ts`**

  `shellFolderOf`: `typeof reported === "string" && isAbsolute(reported)` → `normalize(reported)` without a
  trailing `/` (keep `/`); else `undefined`. The log is a `Map` in insertion order; `note` deletes and re-sets the
  key (so it is newest), evicts the first key past `max`; every method is wrapped so it can never throw.

- [x] **Step 4: Run the tests to see them pass** — `bun test tests/shell-folder.test.ts` → PASS.

- [x] **Step 5: Commit** — `git commit -m "feat(governor): shell folder resolver and per-run record (ADR-0092)"`

### Task 3: The hook notes, `canUseTool` reads, the stream observers get the folder

**Files:**
- Modify: `src/engine/session-runner.ts` (`RunHandlers` `:180-200`; `governorCtxFor` `:506-515`; `buildCanUseTool`
  `:520-592`; `buildGovernorHook` `:620-644`; `sdkOptions` `:664-702`; `runOrder` around `:1334`; `startOrder`
  around `:1425-1467`; the stream's `onToolUse` call `:750`)
- Modify: `src/engine/governor.ts` (`GovernorCtx` `:49-62`: add `shellFolder?: string`)
- Test: `tests/governor-shell-folder.test.ts` (new), `tests/session-runner.test.ts`

**Interfaces:**
- Consumes: `createShellFolderLog`, `ShellFolderLog` (Task 2).
- Produces: `export interface CallGovernance { shells?: ShellFolderLog }`; trailing optional `more?: CallGovernance`
  on `buildCanUseTool`, `buildGovernorHook` and `sdkOptions`; `governorCtxFor({ …, shellFolder?: string })`;
  `RunHandlers.contextSteer?: (toolName: string, input: unknown, call?: { id?: string; shellFolder: string }) => string | undefined`;
  `RunHandlers.onToolUse?: (id: string | undefined, name: string, input: unknown, shellFolder?: string) => void`;
  `buildCanUseTool`'s third callback argument gains `toolUseID?: string; agentID?: string`; the event kind
  `shell_folder_unknown` (data `{ tool }`).

- [x] **Step 1: Write the failing tests** (`tests/governor-shell-folder.test.ts`)

```ts
const FENCE = { root: "/home" };
const pre = (command: string, cwd?: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command },
  tool_use_id: "t1", session_id: "s", transcript_path: "", ...(cwd ? { cwd } : {}) });
const sig = { signal: new AbortController().signal };

test("SF.3 the hook notes the call's shell folder; canUseTool judges the same call from it", async () => {
  const shells = createShellFolderLog();
  const hook = buildGovernorHook("/home/gold", "allow", undefined, FENCE, undefined, undefined, { shells });
  const out = await hook(pre("echo x > notes.txt", "/home/eticket-v3") as never, "t1", sig);
  expect(out).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("/home/eticket-v3") } });
  const can = buildCanUseTool({ onMessage: () => {}, onEscalation: async () => "deny" }, "/home/gold", "neo", "allow", FENCE, undefined, undefined, { shells });
  expect(await can("Bash", { command: "echo x > notes.txt" }, { toolUseID: "t1" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("/home/eticket-v3") });
  expect(await can("Bash", { command: "echo x > notes.txt" }, { toolUseID: "t9" })).toMatchObject({ behavior: "allow" });
});

test("SF.17 no cwd, or a relative one: the hook's verdicts equal today's", async () => { /* the governor-hook.test.ts
  fixtures (git push, /etc/passwd write, WebFetch, git status, in-folder write, malformed input) with a log present
  and cwd absent, then cwd "ui": same permissionDecision as without a log */ });

test("SF.18 a Bash call with no noted folder records shell_folder_unknown once per run", async () => {
  const events: string[] = [];
  const can = buildCanUseTool({ onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => void events.push(k) }, "/home/gold", "neo", "allow", FENCE, undefined, undefined, { shells: createShellFolderLog() });
  await can("Bash", { command: "ls" }, { toolUseID: "x1" });
  await can("Bash", { command: "ls" }, { toolUseID: "x2" });
  expect(events.filter((k) => k === "shell_folder_unknown")).toHaveLength(1);
});
```

  And in `tests/session-runner.test.ts`: `test("SF.4 runOrder shares one log between the hook and canUseTool")` —
  `runOrder` for an order in `/home/gold` with `projectFence: { root: "/home" }` and `onEscalation: async () => "deny"`;
  its fake `query` calls `options.hooks.PreToolUse[0].hooks[0](pre("echo x > ../../eticket-v3/f", "/home/gold/ui"), "t1", sig)`
  and then `options.canUseTool("Bash", { command: "echo x > ../../eticket-v3/f" }, { toolUseID: "t1", signal })`, and
  expects a deny whose message names `/home/eticket-v3`. A second test: in `startOrder`, a resume-missing restart
  builds a new log (the second query's `canUseTool` for `"t1"` finds no folder and allows the same command).

- [x] **Step 2: Run them to see them fail** — `bun test tests/governor-shell-folder.test.ts tests/session-runner.test.ts`.

- [x] **Step 3: Implement the wiring (spec §3.3)**

  - `governorCtxFor` adds `shellFolder` when defined.
  - Hook: `const at = more?.shells?.note(toolUseId ?? input.tool_use_id, (input as { cwd?: unknown }).cwd, input.agent_id)`,
    inside the existing `try` (a throw stays "ask"); the steer call becomes `steer?.(input.tool_name, input.tool_input, { id: toolUseId, shellFolder: at ?? folder })`.
  - `canUseTool`: `const at = more?.shells?.of(sdk?.toolUseID, sdk?.agentID)`; when `tool === "Bash"` and `at`
    is undefined and a log exists, emit `shell_folder_unknown` once (a closure flag).
  - `sdkOptions(order, handlers, extra, writes, fence, lane, causeGate, more?)` passes `more` to both builders.
  - `runOrder` and `startOrder` (Claude path only) create `const shells = createShellFolderLog()` before each
    `query()` call and pass `{ shells }`. Their `onToolUse` wrapper passes `shells.of(id) ?? order.folder` as the
    4th argument; their `onToolResult` wrapper calls `shells.drop(id)` after the observers.

- [x] **Step 4: Run the tests** — the two files PASS; then the full `bun test` (background) and `bunx tsc --noEmit`
  are green, and `tests/governor-hook.test.ts`, `tests/approval-resilience.test.ts`, the Codex dispatch tests
  (SF.19) pass unedited.

- [x] **Step 5: Commit** — `git commit -m "feat(governor): the hook notes each call's shell folder; canUseTool and the stream read it (ADR-0092)"`

### Task 4: Every governor rule starts from the shell folder

**Files:**
- Modify: `src/engine/governor.ts` (`bashForeignWrite` `:101-117`; `heldOutHit` `:174-211`; `bisectDeny` `:264-289`;
  `causeGateVerdict` `:370-387`; `decide` `:389-466`)
- Modify: `src/engine/lanes.ts` (`laneVerdict` `:125-169`)
- Modify: `src/engine/github-actions-policy.ts` (no signature change; `decide` passes the start)
- Test: `tests/governor-shell-folder.test.ts`

**Interfaces:**
- Consumes: `GovernorCtx.shellFolder` (Task 3).
- Produces: private `startOf(ctx: GovernorCtx): string`; `bashForeignWrite(command: string, start: string, folder: string, fence: ProjectFence)`;
  `laneVerdict(tool, input, ctx: { folder: string; lane: SessionLane; start?: string })`.

- [x] **Step 1: Write the failing tests** (`decide` directly; paths that do not exist, as the fence tests use)

```ts
const ctx = (shellFolder?: string): GovernorCtx => ({ folder: "/home/gold", outOfFolderWrites: "allow", projectFence: { root: "/home" }, ...(shellFolder ? { shellFolder } : {}) });

test("SF.5 the fence reads from the shell folder and judges against the project", () => {
  expect(decide("Bash", { command: "echo x > ../../eticket-v3/f" }, ctx("/home/gold/ui"))).toMatchObject({ escalate: expect.stringContaining("/home/eticket-v3"), fenced: true });
  expect(decide("Bash", { command: "echo x > ../README.md" }, ctx("/home/gold/ui"))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git commit -m x" }, ctx("/home/eticket-v3"))).toMatchObject({ fenced: true });
  expect(decide("Bash", { command: "echo x > ../../eticket-v3/f" }, ctx())).toEqual({ allow: true }); // the old start, kept
});

test("SF.6 a shell standing in the held-out root is fenced on every call", () => {
  setHeldOutRoots([ROOT]); // ROOT = "/nonexistent-neo-sf/company/heldout"
  const c = { folder: "/nonexistent-neo-sf", shellFolder: `${ROOT}/neo` };
  expect(decide("Bash", { command: "cat a.test.ts" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Bash", { command: "ls" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Bash", { command: "cat a.test.ts" }, { folder: "/nonexistent-neo-sf" })).toEqual({ allow: true });
});

test("SF.7 the cause gate reads from the shell folder", () => {
  const gate = { mode: "enforce" as const, root: "/r", allow: ["**/tests/**", "docs/**"], open: () => false };
  expect(causeGateTarget("Bash", { command: "echo x > src/a.ts" }, "/r/ui", gate)).toBe("ui/src/a.ts");
  expect(causeGateTarget("Bash", { command: "echo t > tests/a.test.ts" }, "/r/ui", gate)).toBeUndefined();
  expect(decide("Bash", { command: "echo x > src/a.ts" }, { folder: "/r", shellFolder: "/r/ui", causeGate: gate })).toMatchObject({ deny: expect.any(String) });
});
```

  Also in the same file: SF.8 (read-only lane of `/p`, shell `/p/ui`, `echo x > out.txt` denied naming
  `/p/ui/out.txt`; code lane `/wt`, shell `/wt/sub`, `git commit -m x` allowed); SF.9 (a temp repo with a `.git`
  directory and, inside it, `.neo/scratch/wt` with a `.git` file; `setBisectGuard({ enabled: true, oracleMaxBytes: 4096 })`;
  `git bisect start` from shell `wt` is not denied, from the main folder it is); SF.10 (`git push origin main`
  from shells `/home/gold/ui` and `/home/gold` gives the same escalation); SF.20 (no fence: shell
  `/home/gold/ui`, `echo x > ../x.md` allowed); Review Focus 4 (a temp folder `ln -s` to a fake other project
  under a temp work root; shell = the link; `echo x > f` is fenced naming the real target); SF.15 per S3;
  the governor half of SF.16 per S5 (Write `file_path: "package.json"`, shell `/home/gold/ui`: the fence and the
  in-folder test see `/home/gold/ui/package.json`).

- [x] **Step 2: Run them to see them fail** — `bun test tests/governor-shell-folder.test.ts`.

- [x] **Step 3: Implement**

  `startOf(ctx)` is the one choice of start. `bashForeignWrite(command, start, folder, fence)` walks from `start`
  and calls `foreignProject(resolve(seg.cwd, p), folder, fence)`. `decide` passes `startOf(ctx)` to `heldOutHit`,
  `causeGateVerdict` (→ `causeGateTarget`), `bisectDeny`, `publicationAction` and `laneVerdict` (`start`). Per S5,
  a relative file-tool path is made absolute with `resolve(startOf(ctx), path)` before the fence, `insideFolder`
  and `heldOutHit`; otherwise file-tool paths stay as they are.

- [x] **Step 4: Run the tests** — the new file PASSES; `tests/governor*.test.ts`, `tests/lanes*.test.ts`,
  `tests/bisect-guard.test.ts`, `tests/publication-policy.test.ts` pass unedited; full `bun test` and `bunx tsc --noEmit` green.

- [x] **Step 5: Commit** — `git commit -m "fix(governor): fence, held-out, cause gate, lanes, bisect and publication read from the shell folder (ADR-0092)"`

### Task 5: The upgrade guard counts the real file

**Files:**
- Modify: `src/engine/size-guard.ts` (`touchOf` `:273-319`; `SizeGuard` `:357-369`; `createSizeGuard` `:380-527`)
- Modify: `src/engine/dispatch.ts` (`onToolUse` `:1568-1579`; `contextSteer` `:1591-1594`)
- Modify (per S5 only): `src/engine/plan-watch.ts` (`planPath` `:55-61`, `onToolUse`, `steer`),
  `src/engine/context-checkpoint.ts` (`steerAllows` `:59-68`)
- Test: `tests/size-guard.test.ts`, `tests/dispatch-sizes.test.ts`

**Interfaces:**
- Consumes: `RunHandlers.contextSteer` / `onToolUse` shapes (Task 3).
- Produces: `touchOf(tool, input, o: { folder: string; shellFolder?: string; files?: GuardFiles }): Touch`;
  `SizeGuard.steer(tool: string, input: unknown, call?: { id?: string; shellFolder?: string }): string | undefined`;
  `SizeGuard.onToolUse(id: string | undefined, tool: string, input: unknown, shellFolder?: string): void`.

- [x] **Step 1: Write the failing tests** (reuse the file's `fakeFiles`, `guard`, `abs`, `FOLDER` helpers)

```ts
test("SF.11 touchOf reads a Bash write from the shell folder (the old reading is kept as a test)", () => {
  const files = fakeFiles({ "ui/package.json": '{ "version": "1.0.0" }\n' });
  const input = { command: "sed -i 's/1.0.0/1.0.1/' package.json" };
  expect(touchOf("Bash", input, { folder: FOLDER, shellFolder: abs("ui"), files }).paths).toEqual([{ path: "ui/package.json", lines: 0, created: false }]);
  expect(touchOf("Bash", input, { folder: FOLDER, files }).paths).toEqual([{ path: "package.json", lines: 0, created: true }]);
});

test("SF.12 gold #1190: from ui/, a package.json bump moves quick to standard (deps), never big", () => {
  const { sg, ups } = guard("quick", { files: fakeFiles({ "ui/package.json": '{ "version": "1.0.0" }\n' }) });
  const input = { command: "sed -i 's/1.0.0/1.0.1/' package.json" };
  const call = { id: "t1", shellFolder: abs("ui") };
  expect(typeof sg.steer("Bash", input, call)).toBe("string"); // the one up-steer
  expect(ups).toEqual([expect.objectContaining({ from: "quick", to: "standard", rule: "deps", path: "ui/package.json" })]);
  expect(sg.planFirst()).toBe(false);
  expect(sg.steer("Bash", input, call)).toBeUndefined(); // the same call then runs
});
```

  - `SF.13 a touch the stream built first is replaced by the hook's`: quick guard; `onToolUse("t1", "Bash", { command: "echo x >> notes.txt" }, FOLDER)`,
    then `steer(…, { id: "t1", shellFolder: abs("ui") })`, then `onToolResult("t1", false)`. Then, each through
    `steer(…, { id })` + `onToolUse` + `onToolResult`: a Write to `abs("ui/notes.txt")` (the same file) and Writes
    of new files `ui/a1.ts`…`ui/a4.ts` — all let through (5 files). Had `notes.txt` stayed in the count, `ui/a4.ts`
    would be the 6th file and get the up-steer.
  - `SF.14 two identical calls in flight from two shell folders count two files`: `steer` `t1` (shell `ui/`) and
    `t2` (shell `api/`) with the same `echo x >> notes.txt`, then `onToolUse` for both, then both results; then three
    new files pass and a fourth new file (the 6th) gets the up-steer. (With a tool+input key both calls would count
    `api/notes.txt` once, and the fourth file would pass.)
  - In `tests/dispatch-sizes.test.ts`: `test("a quick dispatch passes the call's id and shell folder to its guard")`
    — the captured `handlers.contextSteer("Bash", input, { id: "t1", shellFolder: F/ui })` returns the up-steer for
    the SF.12 input, and `handlers.onToolUse("t1", "Bash", input, F/ui)` reaches the guard (no throw, no second move).
  - Per S5: the plan-watch half of SF.16 (a relative plan path written from a shell sub-folder is matched against
    the plan paths from that folder) — only if S5 says file paths follow the shell.

- [x] **Step 2: Run them to see them fail** — `bun test tests/size-guard.test.ts tests/dispatch-sizes.test.ts`.

- [x] **Step 3: Implement (spec §3.4)**

  `touchOf`: `const start = o.shellFolder ?? o.folder`; the Bash walk starts at `start`; `at(p)` uses `start` for a
  relative file-tool path only per S5; `add()` still tests against `realish(resolve(o.folder))`. In the guard: a
  `seenById: Map<string, Touch>` (bounded by `SEEN_MAX`) and the old `seen` keyed by tool + input + folder;
  `steer(tool, input, call)` builds the touch from `call?.shellFolder` before the early returns, stores it under
  `call.id`, and replaces `pending.get(call.id)` when present; `onToolUse(id, tool, input, shellFolder)` takes
  `seenById.get(id) ?? build(tool, input, shellFolder)`. In `dispatch.ts`: `contextSteer: (tool, input, call) =>
  planWatch?.steer(tool, input) ?? steering?.steer(tool, input, call) ?? (commitBrief ? undefined : watch?.steer(tool, input))`
  and `guard?.onToolUse(id, toolName, input, shellFolder)`.

- [x] **Step 4: Run the tests** — both files PASS; every existing size-guard, size-measure, size-tools and dispatch
  test passes unedited; full `bun test` and `bunx tsc --noEmit` green.

- [x] **Step 5: Commit** — `git commit -m "fix(sizes): the upgrade guard counts the file the shell really writes (gold #1190, ADR-0092)"`

### Task 6: Docs, review, ADR accepted

**Files:**
- Modify: `docs/adr/0092-a-shell-call-is-judged-from-the-folder-its-shell-is-in.md` (status `accepted`, the probe's
  answers in one line), `docs/adr/0031-a-dispatched-worker-and-its-helpers-stay-in-their-project.md` (one line under
  Consequences: "Amended by ADR-0092: inside the project a `cd` carries over, and the fence reads from the shell
  folder"), `CONTEXT.md` (the term **Shell folder**, text from spec §9, section "Running work"),
  `docs/HISTORY.md` (one line), `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (step 4: "built on
  dev, not live")

- [x] **Step 1: Write the docs** (plain English, short sentences; numbers and paths as code).
- [x] **Step 2: Security check** — run `/security-scan` on the branch's changes (governor = input handling); fix
  any new high or critical finding in the code; never edit `.security/baseline.json`.
- [ ] **Step 3: Final review** — dispatch the `planner` agent to review the whole change against the spec (SF.1–SF.20,
  edge cases 1–12); fix its findings test-first.
- [ ] **Step 4: Verify** — `bunx tsc --noEmit` and the full `bun test` (background) are green; `git log` shows one
  commit per task.
- [ ] **Step 5: Commit** — `git commit -m "docs: shell folder (ADR-0092 accepted, CONTEXT term, ADR-0031 note)"`

## Operator steps after the build

- [ ] (operator) Approve and run the reload (`/reload`) at a safe moment — it makes this live (ADR-0054).
- [ ] After the reload, read-only check (operator or main session): the boot record holds the last commit of this
  plan; no `shell_folder_unknown` events in the first day; no new `size_up` with rule `module` for a sub-folder
  `package.json`.

## Spec coverage

| Spec item | Task |
|---|---|
| §2 probe, S1–S6 | 1 (answers), 2 (S3, S4), 4 (S3, S5), 5 (S5) |
| §3.1 resolver and record, SF.1–SF.2 | 2 |
| §3.3 runner wiring, SF.3, SF.4, SF.17–SF.19 | 3 |
| §3.2 and §4 governor rules, SF.5–SF.10, SF.15, SF.16 (governor), SF.20 | 4 |
| §3.4 upgrade guard and dispatch, SF.11–SF.14, SF.16 (plan watch) | 5 |
| §8 rollout, §9 term | 6, operator steps |

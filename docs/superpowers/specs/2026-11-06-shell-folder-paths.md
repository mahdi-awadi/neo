# Shell folder: one fix for every rule that reads a shell command's paths — design spec (ADR-0092)

**Roadmap:** step 4 of `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (§2.1 item 3; size big,
governor; the operator approves the plan). **ADR:** `docs/adr/0092-a-shell-call-is-judged-from-the-folder-its-shell-is-in.md` ·
**Plan:** `docs/superpowers/plans/2026-11-06-shell-folder-paths.md`.

**Precondition:** todo #1194 (plan `docs/superpowers/plans/2026-11-06-remove-fixed-task-limits.md`) is committed
on `dev`. Its edits in `session-runner.ts`, `dispatch.ts`, `config.ts`, `worker-profile.ts`, `worker-env.ts`,
`ingress.ts`, `pipeline.ts` and `consult.ts` stay exactly as they are; this work is built on top of them.
**Line numbers** are from the working tree on 6 Nov 2026 (`dev` at `0396c63` plus the #1194 edits).

## 0. Goal, in plain words

A worker's shell remembers its folder. After `cd ui`, the next command runs inside `ui/`. Neo's rules did not
know that: they read every command as if it started at the top of the project. So:

- a version bump in `ui/package.json` looked like a brand-new `package.json` at the top, and a quick job became
  big (gold #1190, 6 Nov);
- a write from `ui/` to `../../eticket-v3/notes.md` looked like a write to `/eticket-v3/notes.md` (outside
  `/home`), so the project fence let it through;
- in Neo's own project, a `cd` into the held-out test folder and then a plain `cat` got past the held-out fence.

The fix: every rule starts reading a call from the folder the shell is really in. The CLI reports that folder
with each call. The rules still decide "is this my project?" against the project folder, as before.

**What stays the same:** what each rule fences or counts; the order of `decide()`; the hook never resolves an
escalation; Codex (no hook); every operator-facing text; config; the ledger; the dispatch preamble.

## 1. Facts this design rests on (checked 6 Nov)

| Fact | Where |
|---|---|
| Every hook input carries `cwd`; a PreToolUse input also has `tool_use_id`, and `agent_id` inside a subagent | `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:175-187`, `:2827-2833` |
| `canUseTool` gets `toolUseID` and `agentID`, no folder | `sdk.d.ts:228-319` |
| A `CwdChanged` hook exists (`old_cwd`, `new_cwd`) | `sdk.d.ts:679-683` |
| The governor hook calls `decide()` with the tool and input only | `src/engine/session-runner.ts:620-644` (`decide` at :633) |
| `canUseTool` decides again for every call the hook did not allow | `session-runner.ts:520-592` (`decide` at :558); ADR-0006 |
| The size guard walks Bash from the project folder; a missing file counts as created | `src/engine/size-guard.ts:306`, `:285`, `:287` |
| Project fence, held-out fence, bisect guard and cause gate walk Bash from the project folder | `src/engine/governor.ts:101-117`, `:193-204`, `:264-289`, `:317-345` |
| The side-lane rules and the publication rule do the same | `src/engine/lanes.ts:147`; `src/engine/github-actions-policy.ts:37`, `:52` |
| A `cd` out of the project is reset by the CLI | ADR-0031 consequences (re-proved by the probe, §2) |
| The held-out suite is inside Neo's own folder | `src/engine/verify-cfg.ts:78` (`company/heldout`) |
| A created `package.json` is rule `module` (big); any `package.json` is rule `deps` (standard) | `src/engine/order-size.ts:141-146` |

## 2. The probe (plan Task 1) and what each answer changes

`spike/shell-folder-probe.ts` runs the real SDK once in a scratch git folder that has a `ui/` sub-folder. A
PreToolUse hook records each call's `tool_name`, `tool_use_id`, `cwd` and `agent_id`; `canUseTool` records
`toolUseID` and `agentID` and allows; a `CwdChanged` hook records each move. The worker is told to make exactly
these calls: `cd ui`; `pwd`; `cd /tmp`; `pwd`; a Write to the relative path `probe-relative.txt`; then one
subagent that runs `cd ui` and then `pwd`. The findings go to `docs/sdk-notes.md` under "Shell folder (ADR-0092
Task 1)".

| Id | Question | Expected | If the answer differs |
|---|---|---|---|
| S1 | Is call 2's hook `cwd` `<dir>/ui`, and does `pwd` print it? | yes | **Stop.** Tasks 2-6 are not built. ADR-0092 is revised (source: `CwdChanged`) and goes back to the operator |
| S2 | After `cd /tmp`, what do call 4's `cwd` and `pwd` say? | `<dir>` (reset) | Record it. No design change: the reported folder is used either way |
| S3 | For the subagent's second call, does the hook `cwd` equal its `pwd`? | yes | `note()` ignores `cwd` for a call with `agent_id`, so a subagent's call is judged from the project folder (subagents reset after each call) |
| S4 | Is `canUseTool`'s `toolUseID` the hook's `tool_use_id`? | yes | `of(id, agentId)` falls back to the newest folder noted for the same agent (main thread: no agent id) |
| S5 | Where does `probe-relative.txt` land? | `<dir>/ui/` | At `<dir>/`: relative file-tool paths keep resolving from the project folder (only Bash moves). Refused by the CLI: no file-tool change |
| S6 | Do the `CwdChanged` events agree with S1 and S2? | yes | Note only |

## 3. The seam

### 3.1 `src/engine/shell-folder.ts` (new, pure; imports only `node:path`)

```ts
/** The folder a tool call's relative paths start from, from what the CLI reported for that call. An absolute
 *  path is returned normalized (no trailing slash). Anything else — missing, empty, relative, not a string — is
 *  undefined, and the caller uses the project folder, as before ADR-0092. */
export function shellFolderOf(reported: unknown): string | undefined;

/** The most entries one log keeps (memory bound; the oldest goes first). */
export const SHELL_FOLDER_LOG_MAX = 256;

/** One query's record. The governor hook notes each call's shell folder under its tool-use id; canUseTool and
 *  the stream observers read it back; the call's result drops it. Never throws. */
export interface ShellFolderLog {
  note(toolUseId: string | undefined, reported: unknown, agentId?: string): string | undefined;
  of(toolUseId: string | undefined, agentId?: string): string | undefined;
  drop(toolUseId: string | undefined): void;
}
export function createShellFolderLog(opts?: { max?: number }): ShellFolderLog;
```

`note` returns the shell folder it recorded (undefined when it recorded none). The S3 and S4 rows of §2 are the
only behaviours that depend on the probe; both live inside this module.

### 3.2 The governor (`src/engine/governor.ts`)

- `GovernorCtx` gains `shellFolder?: string`. Absent means exactly today's behaviour.
- One private helper, `startOf(ctx) = ctx.shellFolder ?? ctx.folder`, is the only place the walk start is
  chosen. `bashForeignWrite(command, start, folder, fence)` takes the start and the own folder separately.
- `laneVerdict` (`lanes.ts`) takes `{ folder, lane, start? }`; `publicationAction`/`startsGithubActions` take the
  start as their folder argument; `heldOutHit`, `causeGateTarget` and `bisectDeny` are called with the start.
- For Write, Edit, MultiEdit and NotebookEdit, a relative path is made absolute from the start before the fence,
  the folder test and the held-out test (only when S5 says the CLI resolves it from the shell folder).

### 3.3 The session runner (`src/engine/session-runner.ts`)

- A trailing, optional parameter on `buildCanUseTool`, `buildGovernorHook` and `sdkOptions`:
  `more?: CallGovernance` with `interface CallGovernance { shells?: ShellFolderLog }`. Existing callers and tests
  do not change. (ADR-0094 adds a field to `CallGovernance` later.)
- `governorCtxFor` gains `shellFolder?: string` (omitted when undefined).
- The hook: `const at = more?.shells?.note(toolUseId ?? input.tool_use_id, input.cwd, input.agent_id)`; it passes
  `shellFolder: at` to `governorCtxFor`, and `{ id, shellFolder: at ?? folder }` to the steer.
- `canUseTool`: `const at = more?.shells?.of(sdk?.toolUseID, sdk?.agentID)`. A Bash call that finds no folder
  records `shell_folder_unknown` (`onEvent`, data `{ tool }`) once per run.
- `runOrder` and `startOrder` (Claude path only) make one log per `query()` call. Their stream observers become
  `onToolUse(id, name, input, shells.of(id) ?? order.folder)`; after `onToolResult` the entry is dropped. A
  resume-missing restart makes a new log.
- `RunHandlers.contextSteer?: (toolName, input, call?: { id?: string; shellFolder: string }) => string | undefined`.
- `RunHandlers.onToolUse?: (id, name, input, shellFolder?: string) => void`.

### 3.4 The upgrade guard (`src/engine/size-guard.ts`) and dispatch

- `touchOf(tool, input, { folder, shellFolder?, files })`: the Bash walk, and a relative file-tool path (per S5),
  start from `shellFolder ?? folder`; "inside the run's folder" is still tested against `folder`.
- `SizeGuard.steer(tool, input, call?: { id?: string; shellFolder?: string })` and
  `SizeGuard.onToolUse(id, tool, input, shellFolder?)`.
- The steer always builds the call's touch from `call.shellFolder` before it judges (also while plan first or a
  side stop is in force). It stores the touch under `call.id` (with no id: under tool + input + folder). It
  replaces a touch that `onToolUse` already put in `pending` for the same id, because the stream may report a
  call before the hook runs.
- `dispatch.ts` passes the call through its `contextSteer` (`:1591-1594`) and the folder through `onToolUse`
  (`:1568-1579`). The plan watch and the context checkpoint get the same arguments; they use them only per S5.

## 4. Every rule, one table

| Rule | Starts reading at | Still judged against | Code |
|---|---|---|---|
| Project fence, shell | shell folder | the session's project folder | `governor.ts` `bashForeignWrite` |
| Project fence, relative file path (S5) | shell folder | the project folder | `governor.ts` `decide` (file tools) |
| Held-out fence | shell folder | the held-out roots | `governor.ts` `heldOutHit` |
| Cause gate | shell folder | the gate root and its allow globs | `governor.ts` `causeGateTarget` |
| Bisect guard | shell folder | the repository's worktree kind | `governor.ts` `bisectDeny` |
| Publication rule | shell folder | the command's words | `github-actions-policy.ts` |
| Side-lane rules | shell folder | the lane's project folder, the temp dir | `lanes.ts` `laneVerdict` |
| Upgrade guard | shell folder | the run's folder | `size-guard.ts` `touchOf` |
| Plan watch, context checkpoint (relative file path, S5) | shell folder | plan paths, Neo's note path | `plan-watch.ts:58`, `context-checkpoint.ts:63` |

## 5. Acceptance criteria (each one is a failing test first)

**The resolver and the record**
- SF.1 `shellFolderOf`: `"/home/gold/ui"` and `"/home/gold/ui/"` give `"/home/gold/ui"`; `undefined`, `null`,
  `""`, `"ui"`, `"./ui"`, `42` and `{}` give `undefined`.
- SF.2 `createShellFolderLog`: `note("a", "/p/ui")` returns `"/p/ui"` and `of("a")` gives it; `of("zz")`,
  `of(undefined)` give `undefined`; with `max: 2`, the third note evicts the first; `drop("a")` removes it; a bad
  `reported` value records nothing and returns `undefined`; no input makes it throw.

**One call, two entry points**
- SF.3 A gold dispatch run with the fence on: the hook gets `tool_use_id: "t1"`, `cwd: "/home/eticket-v3"` and
  `echo x > notes.txt`, and returns `"ask"` with the reason "write into another project (/home/eticket-v3)…".
  `canUseTool` for the same input and `toolUseID: "t1"` on a path whose escalations deny returns
  `{ behavior: "deny" }` naming `/home/eticket-v3`. With `toolUseID: "t9"` (nothing noted) the same input is
  allowed, exactly as today.
- SF.4 `runOrder` with a fake query shares one log between the hook and `canUseTool` (the hook notes, then
  `canUseTool` reads by the same id), and a resume-missing restart in `startOrder` builds a new one.

**Each rule**
- SF.5 Project fence, shell `/home/gold/ui`: `echo x > ../../eticket-v3/f` is a fenced escalation naming
  `/home/eticket-v3`; `echo x > ../README.md` is allowed; shell `/home/eticket-v3`: `git commit -m x` is fenced.
  With no `shellFolder` every existing fence test passes unchanged.
- SF.6 Held-out fence, roots `[R]`, shell `R/neo`: `cat a.test.ts` and `ls` are denied with `HELD_OUT_DENY`; from
  the project folder `cat a.test.ts` is allowed.
- SF.7 Cause gate, root `/r`, allow `["**/tests/**", "docs/**"]`, shell `/r/ui`: `echo x > src/a.ts` gives the
  target `ui/src/a.ts` (enforce: deny); `echo t > tests/a.test.ts` gives no target.
- SF.8 Side lanes: a read-only lane of `/p` with shell `/p/ui`: `echo x > out.txt` is denied naming
  `/p/ui/out.txt`; a code lane in worktree `/wt` with shell `/wt/sub`: `git commit -m x` is allowed.
- SF.9 Bisect guard: with a linked worktree (a `.git` file) inside the project as the shell folder,
  `git bisect start` is not refused; from the main checkout it is refused, as today.
- SF.10 Publication rule: `git push` gives the same escalation from any shell folder.

**The upgrade guard**
- SF.11 `touchOf("Bash", { command: "sed -i 's/1.0.0/1.0.1/' package.json" }, { folder: F, shellFolder: F/ui })`
  with `ui/package.json` present gives `[{ path: "ui/package.json", lines: 0, created: false }]`. Without
  `shellFolder` it gives `[{ path: "package.json", lines: 0, created: true }]` (the old reading, kept as a test).
- SF.12 A quick guard: the first steer of that call with `{ id: "t1", shellFolder: F/ui }` returns the up-steer
  text; the one move is `{ from: "quick", to: "standard", rule: "deps", path: "ui/package.json" }`; plan first is
  not set; the same call then runs.
- SF.13 Stream first: `onToolUse("t1", "Bash", input, F)`, then `steer("Bash", input, { id: "t1", shellFolder:
  F/ui })`, then `onToolResult("t1", false)`: the counted path is `ui/package.json`.
- SF.14 The same command from two shell folders, as calls `t1` and `t2`, counts two different paths.

**Probe-dependent rows**
- SF.15 (S3) If S3 is yes, a hook call with `agent_id` and `cwd` `F/ui` is judged from `F/ui`; if no, from `F`.
- SF.16 (S5) If S5 is "follows the shell": Write with `file_path: "package.json"` and shell `F/ui` is fenced and
  counted as `F/ui/package.json`; plan-watch and the checkpoint resolve their relative paths the same way. If not:
  file-tool paths are unchanged and only Bash moves (one test pins whichever the probe recorded).

**Fail-safe and visibility**
- SF.17 A hook input with no `cwd` gives the same verdicts as today (the existing hook fixtures, with `cwd`
  removed). A log whose methods throw never makes the hook throw: the hook still returns `"ask"` on error.
- SF.18 A Bash call that reaches `canUseTool` with nothing noted records one `shell_folder_unknown` event per run.
- SF.19 Codex runs are untouched (no log, no hook): the existing Codex dispatch tests pass.
- SF.20 An operator project session (no fence) with shell `F/ui` writing `../x.md` is still allowed: no new
  escalations for the operator's own work in a sub-folder.

## 6. Edge cases

1. **The shell folder is a symlink into another project.** `realish` resolves it; the write is fenced where it
   really goes.
2. **The shell folder is a sibling git worktree of the session's own repository.** `worktreeOf` counts it as the
   same project; allowed, as for absolute paths today.
3. **The shell folder was deleted during the run.** The CLI reports whatever it falls back to; `resolve()` works
   on missing paths; the rules judge the path, not its existence.
4. **Several tool calls in one assistant message.** Each has its own id; the shell folder can change only after
   a command ends, so they all carry the same one.
5. **A `cd` and a write in one command.** The walker already follows the `cd`; it now starts from the shell
   folder.
6. **`pushd`/`popd` across calls.** The CLI reports the result; a `popd` inside one command is still not followed
   (unchanged limit).
7. **Spaces or non-Latin letters in the folder.** It is a plain string path; it is never parsed as shell text.
8. **Thousands of calls in one run.** The log keeps at most 256 entries and drops each one at its result.
9. **A call that is denied and never runs.** Its error result drops the entry; if none comes, the bound evicts it.
10. **A resume-missing restart.** The new query gets a new log; the old entries die with the old query.
11. **A steer earlier in the chain denies** (a held plan). The size guard's steer is not reached; the call does
    not run; nothing is counted.
12. **The CLI stops resetting a `cd` out of the project** (a future SDK). The rules use what it reports: relative
    writes there are judged where they land (fenced in another project; outside the work root they are allowed,
    as absolute paths there are today).

## 7. Known limits (unchanged)

- Writes made by code the governor cannot read (`python -c`, a script, `tar -C`, `make -C`).
- A lone `cd` into the held-out folder is not refused by itself; every call after it from there is.
- Codex has no hook; its sandbox is its fence.

## 8. Rollout and checks

- Built on `dev`, committed locally, one commit per task; no push, no CI (ADR-0081). Not live until the
  operator's reload (ADR-0054); report it as "built on dev, not live".
- After the reload (read-only): no `shell_folder_unknown` events in the first day; `size_up` events with rule
  `module` for a sub-folder `package.json` stop; fence escalations from operator sessions do not rise.
- Rollback: revert the commits and reload. There is no config switch (the old reading is the bug).

## 9. Terms for CONTEXT.md

The parent adds these to `CONTEXT.md` (section "Running work"); this spec does not edit it.

**Shell folder**:
The folder a worker's shell is in when a tool call starts. A `cd` inside the project carries into the next call;
a `cd` out of the project does not (the CLI moves the shell back). The CLI reports it with every call. The
engine reads a call's relative paths from it, and still judges them against the session's project folder
(ADR-0092).
_Avoid_: cwd, working directory, current folder

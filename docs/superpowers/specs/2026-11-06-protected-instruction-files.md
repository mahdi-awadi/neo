# Instruction and memory files are write-protected on autonomous paths — design spec (ADR-0094)

**Roadmap:** step 20 of `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (W7.5; size big, governor;
after step 4; the operator approves the plan). **World-class plan:** W7.5 and review focus 9
(`docs/superpowers/plans/2026-11-02-world-class-coding-agent.md`). **ADR:**
`docs/adr/0094-instruction-and-memory-files-are-a-write-protected-surface.md` — **not filed yet**: the engine's plan
hold (ADR-0036) blocked writes outside plan and spec paths while this was written. Its full text is Appendix A; the
plan's first step files it unchanged. **Plan:** `docs/superpowers/plans/2026-11-06-protected-instruction-files.md`.

**Preconditions:** todo #1194 is committed on `dev` and its edits stay as they are. ADR-0092 (shell folder,
roadmap step 4) is built: this rule reads shell commands from the shell folder and extends ADR-0092's
`CallGovernance`. ADR-0093 is not required; when it is built, customer sessions get this rule's deny mode too.
**Line numbers** are from the working tree on 6 Nov 2026 (`dev` at `0396c63` plus the #1194 edits).

## 0. Goal, in plain words

Some files steer every later session in a folder: `CLAUDE.md`, `AGENTS.md`, `MEMORY.md` and memory files,
`.mcp.json`, and the `.claude/` and `.codex/` folders (settings with hooks and allow rules). When nobody is
watching — a loop, a background dispatch the engine started, customer work, the engine's helper runs — a worker
must not change these files by itself:

- A wrong "fact" written to memory becomes a standing belief for every future session.
- A changed setting or `.mcp.json` starts code the next time a session opens.

What happens instead:

- **On a background dispatch the engine started** (for example an incident todo): the write becomes an approval
  card for the operator, with a short preview of the change. Trust never approves it.
- **On a loop, customer work, or an engine helper run:** a plain deny. The worker puts its proposal in its result,
  and the operator decides.
- **At the end of every such run**, the engine compares the instruction files with their state at the start and
  raises one attention item when something changed that the governor could not see (a script, a Codex worker).

**Operator paths do not change:** the operator's own sessions, and every dispatch the operator ordered, write these
files as today. Also unchanged: ADR-0012's standing approval for every other out-of-folder write; the dream loop's
budgeted memory tool (the approved route for Neo memory); W1's frozen check policy for `.neo/`; the dispatch
preamble; the ledger schema.

## 1. Facts (checked 6 Nov)

| Fact | Where |
|---|---|
| A write inside the project folder is allowed on every path | `src/engine/governor.ts:428-443` |
| Own work, loops included, has the standing out-of-folder write approval; only ingress keeps the fence | `src/engine/worker-profile.ts:68-72`; `docs/CONFIG.md:374` |
| Loops, ingress, consult, the reviewer, the goal judge and the todo summarizer deny every escalation | `src/engine/project-loop.ts:86`, `ingress.ts:118`, `consult.ts:128`, `review.ts:184`, `goal.ts:85`, `todo-summary.ts:66` |
| A background dispatch the engine started (an incident todo) asks the operator with an approval card | `src/engine/incident-sweep.ts:89`; `dispatch.ts:1532-1546`; `src/frontends/telegram.ts:529-560` |
| Every dispatch from an operator surface is interactive | `src/engine/pipeline.ts:478`, `:731`; `src/engine/attention-actions.ts:358` |
| The auto-memory folder is `~/.claude/projects/<encodeCwd(folder)>/memory/` | `src/engine/context-policy.ts:142`; this host's `/root/.claude/projects/-home-neo/memory/` |
| Neo memory (Phase 2) is `<folder>/memory/`; the dream loop changes it only through its budgeted tool | `src/engine/memory.ts:20-22`; `src/engine/memory-tool.ts:1-30` |
| The cause gate already reads the paths a call writes (file tools, redirects, in-place editors, `git checkout/restore`) | `governor.ts:298-366` |
| A secret-pattern finder exists | `src/engine/secret-patterns.ts:32` |
| The SDK switch `blockWritesOutsideWorkingDirectories` blocks every out-of-folder file write and exempts auto-memory | `sdk.d.ts:7193-7196` |
| Workers run as the engine's user (root), so file modes cannot fence them | ADR-0084 D3 |

## 2. The protected set (config `governor.instructionFiles`)

A path is an **instruction file** when either its path as written or its real path (`realish`) matches:

| Rule | Default | Matches |
|---|---|---|
| `names` (the file name, anywhere) | `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `MEMORY.md`, `.mcp.json` | `/home/gold/CLAUDE.md`, `/home/gold/sub/AGENTS.md`, `/root/.claude/CLAUDE.md` |
| `dirs` (any path segment) | `.claude`, `.codex` | `/home/gold/.claude/settings.json`, `/root/.claude/projects/-home-gold/memory/MEMORY.md`, `/root/.codex/config.toml` |
| `projectDirs` (directly under the session's project folder) | `memory` | `/home/gold/memory/USER.md`, but not `/home/gold/src/memory/cache.ts` |

Names match exactly (`claude.md` is not read by Claude Code, so it is not protected). `.neo/` is not in the set:
W1 freezes the check policy for each dispatch and lints a change to it (ADR-0085).

## 3. Who is protected, and how (code policy, not config)

| Launch (`WorkerPathName`, work class, customer) | Mode |
|---|---|
| `company`, `project` (the operator's sessions) | none — unchanged |
| `dispatch`, interactive (the operator ordered it) | none — unchanged |
| `dispatch`, background, not customer (the engine started it) | **ask**: a fenced escalation (an approval card); trust never lifts it |
| `dispatch` customer-driven; `ingress` | **deny** |
| `loop`, `secretary`, `judge` | **deny** |
| `handoff`, `consult`, `review` | **deny** |

A mode is **ask** only where the path's escalations reach the operator; every path whose escalations are denied
anyway gets a plain **deny** (a clear message, no approval round trip). `enabled: false` turns the rule and the
check off everywhere.

## 4. The seam

### 4.1 `src/engine/instruction-files.ts` (new; pure apart from the snapshot's file reads, which go through a seam)

```ts
export interface InstructionFilesCfg {
  enabled: boolean;                 // true
  names: string[];                  // see §2
  dirs: string[];                   // [".claude", ".codex"]
  projectDirs: string[];            // ["memory"]
  previewChars: number;             // 600
  check: { enabled: boolean; maxFiles: number; maxFileBytes: number; claudeEntries: string[]; itemHours: number };
}
export const DEFAULT_INSTRUCTION_FILES_CFG: InstructionFilesCfg;
export function readInstructionFilesCfg(raw: unknown): InstructionFilesCfg;

export type InstructionMode = "ask" | "deny";
export interface InstructionGuard { mode: InstructionMode; cfg: InstructionFilesCfg }
export interface Launch { path: WorkerPathName; workClass: WorkClass; customer: boolean }
/** §3's table. null = an operator path (unchanged), or the rule is off. */
export function instructionGuardFor(launch: Launch, cfg: InstructionFilesCfg): InstructionGuard | null;

/** The rule an absolute path matches (`"CLAUDE.md"`, `".claude/"`, `"memory/"`), or undefined. `home` defaults to os.homedir(). */
export function instructionFileOf(abs: string, projectFolder: string, cfg: InstructionFilesCfg, home?: string): string | undefined;

/** A short preview of what the call would write, for the approval card; withheld when it matches a secret pattern. */
export function instructionPreview(tool: string, input: Record<string, unknown>, maxChars: number): string;

/** The verdict for one call: a deny, a fenced escalation with the preview, or undefined (no instruction file written). */
export function instructionVerdict(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, g: InstructionGuard): Verdict | undefined;
/** The instruction files one call writes (for the approved-path list). */
export function instructionTargets(tool: string, input: Record<string, unknown>, at: { folder: string; start: string }, cfg: InstructionFilesCfg): string[];

// The instruction check
export interface SnapshotFs { list(dir: string, maxDepth: number): string[]; stat(path: string): { size: number; mtimeMs: number } | undefined; read(path: string, maxBytes: number): Buffer | undefined; gitFiles(folder: string): string[] | undefined }
export interface InstructionSnapshot { hashes: ReadonlyMap<string, string>; truncated: boolean }
export function snapshotInstructions(folder: string, cfg: InstructionFilesCfg, fs?: SnapshotFs, home?: string): InstructionSnapshot;
export function instructionChanges(before: InstructionSnapshot, after: InstructionSnapshot): { changed: string[]; added: string[]; removed: string[] };
```

### 4.2 The shared write-target reader (`src/engine/write-paths.ts`, new)

The cause gate's reader moves here, so both rules read writes the same way:

```ts
export type WriteItem = { path: string } | { hidden: string };
/** The paths one call writes, in walk order, from `start` (ADR-0092): file tools; Bash redirects, write commands,
 *  in-place editors, `git rm/mv`, `git checkout/restore` paths; a `{ hidden }` item for a git or `patch` command
 *  whose targets cannot be read. */
export function writeItemsOf(tool: string, input: Record<string, unknown>, start: string): WriteItem[];
```

`causeGateTarget` becomes "the first item that is hidden, or whose path is in the gate root and matches no allow
glob". The reader also lists `git rm` and `git mv` paths (the upgrade guard already counts them,
`size-guard.ts:313`), so the cause gate now also stops a bug order from removing or moving code before its cause
is recorded: stricter, never looser. Its existing tests pass unedited; one new test pins `git rm`. The instruction
rule ignores `hidden` items: the instruction check covers those.

### 4.3 Changes to existing seams

| Seam | Change |
|---|---|
| `GovernorCtx` (`governor.ts:49-62`) | `instructionFiles?: InstructionGuard` |
| `decide` (`governor.ts:389-466`) | after the cause gate (`:416`), before `SAFE_TOOLS` (`:418`): `instructionVerdict(tool, input, { folder: ctx.folder, start: startOf(ctx) }, ctx.instructionFiles)` |
| `CallGovernance` (ADR-0092, `session-runner.ts`) | `instructionFiles?: InstructionGuard`; `governorCtxFor` passes it |
| `buildCanUseTool` | on an operator "allow" of an instruction escalation, adds `instructionTargets(...)` to the run's approved list |
| `RunDeps` | `instructionFiles?: InstructionGuard \| null` (`null` = operator path; `undefined` = take the path's default) |
| `profileDeps` (`worker-profile.ts:46-105`) | fills `instructionFiles` when `undefined`: `company`/`project` → `null`; `dispatch` → `ask` (fail closed: a dispatch site that forgets is protected); the other paths → `deny` |
| `dispatchToProject` (`dispatch.ts:1682-1699`) | passes `instructionGuardFor({ path: "dispatch", workClass, customer: replyChat === CUSTOMER_CHAT }, cfg)` |
| `runOrder` / `startOrder` (`session-runner.ts`) | the instruction check around the run (§6), both SDKs |
| `runProjectLoop` (`project-loop.ts:82-88`), `loops.ts` `loopRunExtras`, `runCompanyBrief` (`ingress.ts:114-120`) | forward `onEvent` to the ledger so the check's event is recorded |
| Engine producer (`producers/engine.ts:22-25`, `engineScan`) | kind `instruction_changed` (§6) |
| `config.ts:729` | `governor` read through `readGovernorCfg` (per-key merge kept; `instructionFiles` validated by its reader) |

## 5. The rule

- **Tools read:** Write, Edit, MultiEdit, NotebookEdit (their path; a relative one from the start, per ADR-0092's
  S5), and Bash (`writeItemsOf` from the shell folder). Reads are never affected.
- **Deny** text (to the worker): "Instruction file: `<path>`. On this unattended run Neo does not let a worker
  change CLAUDE.md, AGENTS.md, MEMORY.md, memory files, .mcp.json, .claude/ or .codex/. Finish the rest of the
  task, and put the change you propose for this file in your final result; the operator decides."
- **Ask** text (the approval card): "A background run wants to change an instruction file that every later session
  reads: `<path>`" + a blank line + the preview + "Allow only if you want this change kept." The verdict is
  `{ escalate, fenced: true }`: trust never approves it, the approval patience applies (remind, then deny,
  ADR-0012), and an autonomous handler denies it.
- **Preview** (`instructionPreview`): Edit → `- <old>` and `+ <new>` lines; MultiEdit → each edit; Write → the first
  lines and "(<n> lines in all)"; NotebookEdit → the new source's head; Bash → the command. Capped at `previewChars`
  with a marker. When `findSecret(preview)` matches, the preview is "(preview withheld: it looks like a secret:
  <pattern>)".
- **Order in `decide`:** `AskUserQuestion` → held-out fence → lane rules → cause gate → **instruction files** → safe
  tools → Neo's MCP tools → file tools (project fence, folder, standing approval) → Bash. So the rule comes before
  ADR-0012's standing approval: a loop can no longer write `~/.claude/settings.json`.
- **Not read** (the check covers them): code that writes files itself (`python -c`, a script), and git commands
  whose targets are hidden (`merge`, `apply`, `am`, `cherry-pick`, `revert`, `stash pop`, `reset --hard`).

## 6. The instruction check (detect what the rule cannot see)

1. **When:** around every run whose `RunDeps.instructionFiles` is a guard (ask or deny), on both SDKs, when
   `check.enabled`. Nothing is read for a run with no guard.
2. **What:** `snapshotInstructions(folder)` hashes (SHA-256; a file over `maxFileBytes` by size and mtime) at most
   `maxFiles` files: the `names` files at the top of the folder and the tracked or untracked ones below it
   (`git ls-files --cached --others --exclude-standard -z`, through the bounded git reader, filtered by name); the
   `claudeEntries` of `<folder>/.claude/`; `<folder>/.codex/`; `<folder>/memory/*.md`; `~/.claude/CLAUDE.md`,
   `~/.claude/settings.json`, `~/.claude/settings.local.json`; the folder's auto-memory folder; `~/.codex/config.toml`
   and `~/.codex/AGENTS.md`. The CLI's own working files (`~/.claude/projects/*.jsonl`, `.claude/worktrees/`, the
   security kit) are not hashed.
3. **At the end:** `instructionChanges(before, after)` minus the paths the operator approved during the run. Any
   left → one event `instruction_files_changed`, data `{ project, folder, launch, paths (≤ 20), count, truncated }`.
4. **The item:** the engine producer raises one attention item of kind `instruction_changed` per event from the last
   `check.itemHours` hours (key: the event id), severity high, class needs-you; title "Instruction files changed
   during an unattended run: <paths>"; its explain says another session may have made the change at the same time;
   its → todo brief asks an operator todo to review the change and keep or restore it from git. Dismiss keeps it
   closed; past `itemHours` it resolves.

## 7. Acceptance criteria (each one is a failing test first)

**Set and policy**
- IF.1 `readInstructionFilesCfg(undefined)` equals §8's defaults; a non-array `names`, an empty name, a name with `/`,
  `previewChars ≤ 0`, `check.maxFiles < 1` each keep their default.
- IF.2 `instructionFileOf` (home `/root`, project `/home/gold`): protected — `/home/gold/CLAUDE.md`,
  `/home/gold/sub/AGENTS.md`, `/home/gold/.claude/settings.json`, `/root/.claude/projects/-home-gold/memory/MEMORY.md`,
  `/home/gold/.mcp.json`, `/home/gold/memory/USER.md`, `/home/gold/.codex/config.toml`, `/root/.claude/CLAUDE.md`;
  not protected — `/home/gold/src/memory/cache.ts`, `/home/gold/docs/claude.md`, `/home/gold/README.md`,
  `/home/gold/HANDOFF.md`, `/home/gold/.neo/checks.json`. A temp symlink `docs/x` → a `.claude/settings.json` is
  protected.
- IF.3 `instructionGuardFor` gives §3's mode for every path × work class × customer; with `enabled: false`, `null`.

**The rule**
- IF.4 Deny mode: Write `/home/gold/CLAUDE.md`; Edit `/home/gold/.claude/settings.json`; MultiEdit
  `/home/gold/AGENTS.md`; Bash `echo x >> CLAUDE.md`, `sed -i s/a/b/ .claude/settings.json`, `cp x AGENTS.md`,
  `tee -a ~/.claude/CLAUDE.md`, `git checkout -- CLAUDE.md`, `git rm MEMORY.md`; and Bash `echo x > settings.json` with
  shell folder `/home/gold/.claude` — each `{ deny }` naming the path.
- IF.5 Ask mode: the same calls give `{ escalate, fenced: true }` holding the path and the preview; a trusted folder
  still escalates; an operator "allow" lets the call through.
- IF.6 No verdict for: Read `CLAUDE.md`; `cat CLAUDE.md`; `grep -r x .claude`; Write `README.md`;
  `bash ~/.claude/security/update-rules.sh`; `nohup bash ~/.claude/security/scan.sh full /home/x > /tmp/l.log 2>&1 &`;
  a call to the dream loop's in-process `memory` tool.
- IF.7 A session with no guard gets today's verdict for every IF.4 call.
- IF.8 The held-out fence and the lane rules still decide first; the rule decides before the safe-tool allow and
  before the standing approval (a loop with `outOfFolderWrites: "allow"` writing `/root/.claude/settings.json` is
  denied).
- IF.9 `instructionPreview`: an Edit gives `- old` / `+ new`, capped at `previewChars` with a marker; a Write gives its
  first lines and "(N lines in all)"; a preview holding `ghp_` + 36 letters is withheld naming `github_token`.
- IF.10 `git merge x`, `git apply p.diff`, `git stash pop` get no instruction verdict; `causeGateTarget` gives the same
  answers as before on its whole test file, and one new case: `git rm src/a.ts` (root `/r`, no allow match) gives
  `src/a.ts`.

**Wiring**
- IF.11 `profileDeps`: `loop`, `secretary`, `judge`, `ingress`, `handoff`, `consult`, `review` → a deny guard;
  `company`, `project` → `null`; `dispatch` with nothing given → ask; a value the call site gives wins.
- IF.12 Three dispatches: interactive → `null`; background → ask; customer chat → deny.
- IF.13 The guard reaches both entry points: the hook returns "ask" for a deny-mode write; `canUseTool` returns the
  deny message.
- IF.14 A loop run's deps carry the deny guard, an observe fire's too.

**The check**
- IF.15 `snapshotInstructions` reads only §6.2's files (a fake fs records reads), stops at `maxFiles` with
  `truncated: true`, and hashes a big file by size and mtime.
- IF.16 `instructionChanges` lists changed, added and removed paths, sorted.
- IF.17 A guarded run where a file changed by a script → one `instruction_files_changed` event naming it; the same
  with that path approved by the operator during the run → no event; no change → no event; no guard → the fake fs
  is never read.
- IF.18 A Codex run with a guard gets the check.
- IF.19 Loops and ingress record the event in the ledger.
- IF.20 The producer raises one `instruction_changed` item per event inside `itemHours`; dismiss keeps it closed;
  after `itemHours` it resolves.
- IF.21 Both catalogues have the kind's title, explain and action texts; the → todo brief template exists (the
  brief-coverage test passes); the rendered Arabic item keeps paths left-to-right.

## 8. Config (`config.json`, documented in `docs/CONFIG.md`)

```json
{ "governor": { "instructionFiles": {
  "enabled": true,
  "names": ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "MEMORY.md", ".mcp.json"],
  "dirs": [".claude", ".codex"],
  "projectDirs": ["memory"],
  "previewChars": 600,
  "check": { "enabled": true, "maxFiles": 200, "maxFileBytes": 1048576,
             "claudeEntries": ["settings.json", "settings.local.json", "CLAUDE.md", "rules", "agents", "commands", "skills", "hooks"],
             "itemHours": 72 }
} } }
```

The mode table (§3) is code, not config: a config typo can never open a path.

## 9. Edge cases

1. **A docs loop proposes a `CLAUDE.md` change.** Denied; its result carries the proposal for the operator.
2. **The dream loop.** Its budgeted `memory` tool is the approved route and is not a file tool: unaffected.
3. **The security sweep runs `bash ~/.claude/security/update-rules.sh`.** A script: no verdict; its files are not
   hashed by the check.
4. **A worker creates a new `CLAUDE.md` in a sub-folder.** Protected by name (deny or ask).
5. **A project has an unrelated doc named `MEMORY.md`.** An unattended write to it is refused (accepted); operator
   paths are unaffected.
6. **An approval card nobody answers.** Denied after `approvalTimeoutMs` (ADR-0012).
7. **The operator edits `CLAUDE.md` in their own session while a loop runs.** The check reports it; the item says
   another session may have made the change.
8. **`.claude/worktrees/` made by the CLI.** Not hashed; a file-tool write there on an unattended run is refused.
9. **A Codex unattended run.** No governor; the check still reports changes.
10. **A very large memory folder.** Capped at `maxFiles`; the event says `truncated`.
11. **`CLAUDE.md` is a symlink to `AGENTS.md`.** Both names are protected; the real path is judged too.
12. **`git commit` of an already-changed `CLAUDE.md`.** A commit writes no file: allowed. The check reports only a
    change made during this run.
13. **A handoff run.** Its job is Neo's handoff note (`data/handoffs`), not an instruction file: unaffected in
    practice; an instruction write is denied.

## 10. Rollout and rollback

- Local commits on `dev`, no push, no CI (ADR-0081). Not live until the operator's reload (ADR-0054).
- After the reload (read-only): loop digests show any denied instruction write (`permission_denials`); no
  `instruction_changed` item is expected on a quiet day.
- Rollback without a code change: `governor.instructionFiles.enabled: false` and a reload. Or revert the commits.

## 11. Terms for CONTEXT.md

The parent adds these to `CONTEXT.md` (section "Trust", after **Standing write approval**); this spec does not edit it.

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

---

## Appendix A — ADR-0094 text (file it as `docs/adr/0094-instruction-and-memory-files-are-a-write-protected-surface.md`)

# Instruction and memory files are a write-protected surface

**Status:** proposed (2026-11-06) · world-class plan W7.5 and review focus 9 · roadmap step 20 · narrows ADR-0012
(the standing out-of-folder write approval no longer covers instruction files on autonomous paths) · builds on
ADR-0092 (shell folder). Spec: `docs/superpowers/specs/2026-11-06-protected-instruction-files.md`. Plan:
`docs/superpowers/plans/2026-11-06-protected-instruction-files.md`.

## Context

Some files steer every later session in a folder: `CLAUDE.md`, `AGENTS.md`, `MEMORY.md` and memory files,
`.mcp.json`, and `.claude/` and `.codex/` (settings, hooks, allow rules, agents, skills). A wrong line in memory
becomes a standing belief; a changed setting or `.mcp.json` starts code at the next session.

Today any worker may write these files. Inside the project folder every write is allowed. Outside it, own work —
loops included — has the operator's standing approval (ADR-0012), so a loop can rewrite `~/.claude/settings.json`
or the operator's auto-memory without anyone being asked. Nobody watches a loop, an engine-started background
dispatch, customer work or the engine's helper runs. The world-class plan (W7.5) and the roadmap (step 20) ask for
write protection there, and no change on the operator's own paths.

## Decision

1. **The set.** An instruction file is any path whose name is `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
   `MEMORY.md` or `.mcp.json`; any path with a `.claude` or `.codex` segment; and the project's own `memory/` folder.
   The path as written and its real path are both checked. The set is config (`governor.instructionFiles`).
2. **Who.** The operator's sessions and the dispatches the operator ordered: unchanged. A background dispatch the
   engine started: an approval card with a short preview of the change (a fenced escalation; trust never approves
   it). Loops, customer work and the engine's helper runs: a plain deny that tells the worker to put its proposal in
   its result. The table is code, not config. A dispatch site that sets nothing is protected (fail closed).
3. **Where.** One governor rule in `decide()`, after the cause gate and before the safe-tool allow and the standing
   approval, used by both entry points (hook and `canUseTool`). It reads file tools and shell writes through one
   shared write-target reader (moved out of the cause gate), from the shell folder (ADR-0092).
4. **The preview.** Bounded; withheld when it matches a secret pattern.
5. **The instruction check.** The engine hashes the instruction files at the start and the end of every autonomous
   run, on both SDKs. A change the operator did not approve during the run raises one attention item. This catches
   what a tool-level rule cannot read: a script, interpreter code, a Codex worker.
6. **No CLI block here.** `blockWritesOutsideWorkingDirectories` is not turned on for loops or background
   dispatches: it would refuse every out-of-folder file write (a wider change than this decision) and it lets
   auto-memory through. Customer sessions use it (ADR-0093).

## Considered options

- **Only tell workers in the brief.** Rejected: rules live in code (`CLAUDE.md`); a preamble line costs every run and
  does not hold.
- **Deny on operator paths too.** Rejected: the operator keeps these files current through their own sessions
  ("save new facts to docs and memory").
- **Escalate on loops as well.** Rejected: a loop's escalations are denied anyway (ADR-0004); a plain deny is clearer
  and records the same refusal.
- **Turn auto-memory off on autonomous paths.** Rejected: those runs lose the project facts they read; only writing
  is the risk. Tainted briefs and customer sessions already run with it off.
- **Lock the files with file modes or `chattr`.** Rejected: workers run as root (ADR-0084 D3), and a lock would also
  stop the operator's own edits.
- **Restore a changed file automatically after the check.** Rejected: it could undo an operator edit made at the same
  time; the check reports and the operator decides.
- **Put `.neo/` in the set.** Rejected: W1 freezes the check policy for each dispatch and lints a change to it
  (ADR-0085).
- **Turn on `blockWritesOutsideWorkingDirectories` for every autonomous path.** Rejected (Decision 6).

## Consequences

- A loop that wants a change in an instruction file reports it; the operator applies it.
- An engine-started background dispatch asks with an approval card; an unanswered card is denied (ADR-0012).
- A Codex autonomous run has no governor; it gets only the check.
- Rollback without code: `governor.instructionFiles.enabled: false` and a reload.
- No ledger migration, no preamble change. Built after todo #1194 and ADR-0092. Not live until the operator's reload
  (ADR-0054).

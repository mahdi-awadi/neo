---
approval: required
---
# Protected instruction files (ADR-0094, W7.5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** on autonomous paths (loops, engine-started background dispatches, customer work, the engine's helper
runs) a worker can no longer change `CLAUDE.md`, `AGENTS.md`, `MEMORY.md`, memory files, `.mcp.json`, `.claude/` or
`.codex/` by itself: an engine-started dispatch gets an approval card with a preview, the other autonomous paths get
a plain deny, and an instruction check at the run's end reports changes the governor could not see. Operator paths
do not change.

**Architecture:** one module (`src/engine/instruction-files.ts`) holds the set, the launch→mode table, the preview
and the snapshot; one governor rule in `decide()` reads file tools and shell writes through a write-target reader
shared with the cause gate (`src/engine/write-paths.ts`), from ADR-0092's shell folder. The guard rides on
`RunDeps` → `CallGovernance` → `GovernorCtx`. The check wraps every guarded run in the session runner (both SDKs) and
feeds one attention kind.

**Tech Stack:** Bun + TypeScript, `bun:test`, `@anthropic-ai/claude-agent-sdk` 0.3.316; no ledger migration.

**Spec:** `docs/superpowers/specs/2026-11-06-protected-instruction-files.md` (ADR-0094 text in its Appendix A) ·
**World-class plan:** W7.5 · **Roadmap:** step 20.

**Why it needs approval:** a new governor rule on every autonomous path, a narrowing of ADR-0012's standing approval
for these files, and a new attention kind.

## Global Constraints

- **Builds after todo #1194 and after ADR-0092's plan.** Before Task 1: `git log` shows the #1194 commit and the
  ADR-0092 commits (`CallGovernance`, `GovernorCtx.shellFolder`, `startOf`); `git status` shows no uncommitted change
  in `src/`. If not, stop and report; never stash, revert or edit their hunks.
- Work on `dev`, one local commit per task; no push, no merge, no CI, no restart (ADR-0081, ADR-0009).
- TDD; `bunx tsc --noEmit` and the full `bun test` (run in the background) green before every commit.
- Operator paths keep today's verdicts: every existing governor, hook, lane, cause-gate and dispatch test passes
  unedited.
- The mode table is code; config holds only the set, the preview size, the check's bounds and the on/off switch
  (`governor.instructionFiles`, documented in `docs/CONFIG.md`).
- No ledger migration, no preamble change. Console text in both catalogues (`src/frontends/web/locales/{en,ar}/console.json`),
  paths and numbers left-to-right.

## Review Focus

1. **A shell write to an instruction file from a shell folder inside `.claude/`** (`echo x > settings.json` after a
   `cd .claude`): denied — Task 3 (IF.4).
2. **A symlink inside the project that leads into `~/.claude`:** protected by its real path — Task 1 (IF.2).
3. **`git checkout -- CLAUDE.md`, `git restore`, `git rm MEMORY.md`:** read as writes — Tasks 2 and 3 (IF.4, IF.10).
4. **A loop writing `~/.claude/settings.json` under the standing out-of-folder approval:** denied, because the rule
   decides first — Task 3 (IF.8).
5. **An approval card whose preview holds a secret:** withheld — Task 1 (IF.9).

---

### Task 1: File ADR-0094; the set, the mode table and the preview

**Files:**
- Create: `docs/adr/0094-instruction-and-memory-files-are-a-write-protected-surface.md` (the spec's Appendix A,
  unchanged); then delete Appendix A from the spec, leaving the ADR link.
- Create: `src/engine/instruction-files.ts`; Test: `tests/instruction-files.test.ts`
- Modify: `src/config.ts` (`governor` at `:729` read through a new `readGovernorCfg(raw)`, per-key merge kept),
  `src/engine/governor.ts` (`GovernorCfg` gains `instructionFiles: InstructionFilesCfg`), `docs/CONFIG.md` (the
  `governor` table gains `instructionFiles`)

**Interfaces:**
- Produces (spec §4.1): `InstructionFilesCfg`, `DEFAULT_INSTRUCTION_FILES_CFG`, `readInstructionFilesCfg(raw)`,
  `InstructionMode`, `InstructionGuard`, `Launch`, `instructionGuardFor(launch, cfg): InstructionGuard | null`,
  `instructionFileOf(abs, projectFolder, cfg, home?)`, `instructionPreview(tool, input, maxChars)`;
  `readGovernorCfg(raw: unknown): GovernorCfg`.

- [x] **Step 1: File the ADR** from Appendix A; remove the appendix (commit with this task).
- [x] **Step 2: Write the failing tests**

```ts
test("IF.1 the config reader keeps the defaults for bad values", () => {
  expect(readInstructionFilesCfg(undefined)).toEqual(DEFAULT_INSTRUCTION_FILES_CFG);
  for (const bad of [{ names: "CLAUDE.md" }, { names: [""] }, { names: ["a/CLAUDE.md"] }, { previewChars: 0 }, { check: { maxFiles: 0 } }])
    expect(readInstructionFilesCfg(bad)).toEqual(DEFAULT_INSTRUCTION_FILES_CFG);
});

test("IF.2 names anywhere, .claude and .codex segments, memory/ only at the project's top", () => {
  const cfg = DEFAULT_INSTRUCTION_FILES_CFG;
  for (const p of ["/home/gold/CLAUDE.md", "/home/gold/sub/AGENTS.md", "/home/gold/.claude/settings.json",
                   "/root/.claude/projects/-home-gold/memory/MEMORY.md", "/home/gold/.mcp.json", "/home/gold/memory/USER.md",
                   "/home/gold/.codex/config.toml", "/root/.claude/CLAUDE.md"])
    expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeDefined();
  for (const p of ["/home/gold/src/memory/cache.ts", "/home/gold/docs/claude.md", "/home/gold/README.md",
                   "/home/gold/HANDOFF.md", "/home/gold/.neo/checks.json"])
    expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeUndefined();
});

test("IF.3 the mode table", () => {
  const m = (path: WorkerPathName, workClass: WorkClass, customer = false) =>
    instructionGuardFor({ path, workClass, customer }, DEFAULT_INSTRUCTION_FILES_CFG)?.mode ?? null;
  expect([m("company", "interactive"), m("project", "interactive"), m("dispatch", "interactive")]).toEqual([null, null, null]);
  expect(m("dispatch", "background")).toBe("ask");
  expect([m("dispatch", "background", true), m("dispatch", "interactive", true)]).toEqual(["deny", "deny"]);
  for (const p of ["ingress", "loop", "secretary", "judge", "handoff", "consult", "review"] as const) expect(m(p, "background")).toBe("deny");
  expect(instructionGuardFor({ path: "loop", workClass: "background", customer: false }, { ...DEFAULT_INSTRUCTION_FILES_CFG, enabled: false })).toBeNull();
});

test("IF.9 the preview is short and never shows a secret", () => {
  expect(instructionPreview("Edit", { file_path: "/p/CLAUDE.md", old_string: "a", new_string: "b" }, 600)).toBe("- a\n+ b");
  expect(instructionPreview("Write", { file_path: "/p/CLAUDE.md", content: "1\n2\n3\n" }, 600)).toContain("(3 lines in all)");
  expect(instructionPreview("Edit", { file_path: "/p/CLAUDE.md", old_string: "", new_string: `ghp_${"a".repeat(36)}` }, 600))
    .toBe("(preview withheld: it looks like a secret: github_token)");
});
```

  Plus: a temp folder with a symlink `docs/x` → a temp `home/.claude/settings.json` is protected (IF.2's symlink
  row); `readGovernorCfg({ outOfFolderWrites: "ask" })` keeps the other governor defaults and the default
  `instructionFiles`.
- [x] **Step 3: Run them to see them fail** — `bun test tests/instruction-files.test.ts`.
- [x] **Step 4: Implement** the module (spec §2, §3, §5 preview rules; `findSecret` for the withheld case) and the
  config reader; add the `docs/CONFIG.md` row. `instruction-files.ts` imports `WorkerPathName`/`WorkClass` as types
  only (`config.ts` imports `governor.ts`, which will import this module: no runtime cycle), and never imports
  `governor.ts`.
- [x] **Step 5: Run the tests** — PASS; `tests/config.test.ts` passes unedited.
- [ ] **Step 6: Commit** — `git commit -m "feat(governor): instruction-file set, mode table and preview (ADR-0094)"`

### Task 2: One write-target reader for the cause gate and the instruction rule

**Files:**
- Create: `src/engine/write-paths.ts`; Test: `tests/write-paths.test.ts`
- Modify: `src/engine/governor.ts` (`causeGateTarget` `:301-349` and `gitPathArgs` `:354-366` move behind the reader)
- Test: `tests/governor-cause-gate.test.ts` (one new case only)

**Interfaces:**
- Produces: `type WriteItem = { path: string } | { hidden: string }`;
  `writeItemsOf(tool: string, input: Record<string, unknown>, start: string): WriteItem[]` (absolute paths, walk order).

- [x] **Step 1: Write the failing tests**

```ts
test("writeItemsOf lists what one call writes, in walk order, from its start folder", () => {
  expect(writeItemsOf("Bash", { command: "echo x > a.ts; sed -i s/a/b/ b.ts c.ts" }, "/r"))
    .toEqual([{ path: "/r/a.ts" }, { path: "/r/b.ts" }, { path: "/r/c.ts" }]);
  expect(writeItemsOf("Bash", { command: "git checkout -- CLAUDE.md" }, "/r")).toEqual([{ path: "/r/CLAUDE.md" }]);
  expect(writeItemsOf("Bash", { command: "git rm -q MEMORY.md" }, "/r/sub")).toEqual([{ path: "/r/sub/MEMORY.md" }]);
  expect(writeItemsOf("Bash", { command: "git merge x" }, "/r")).toEqual([{ hidden: expect.stringContaining("hidden targets") }]);
  expect(writeItemsOf("Write", { file_path: "/r/x.md", content: "" }, "/r")).toEqual([{ path: "/r/x.md" }]);
  expect(writeItemsOf("Read", { file_path: "/r/x.md" }, "/r")).toEqual([]);
});
```

  In `tests/governor-cause-gate.test.ts`, one new case: `causeGateTarget("Bash", { command: "git rm src/a.ts" }, "/r", gate)`
  is `"src/a.ts"` (no allow match). Every existing case passes unedited.
- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** `writeItemsOf` with the cause gate's reading (file tools; Bash redirects, `writeTargets`,
  the sed-script exclusion, `git checkout/restore` paths, hidden git and `patch` commands) plus `git rm`/`git mv`
  paths; rewrite `causeGateTarget` as "the first hidden item, or the first path in the gate root that matches no
  allow glob".
- [x] **Step 4: Run the tests** — PASS; `tests/governor-w2-review.test.ts`, `tests/dispatch-bug.test.ts` pass unedited.
- [ ] **Step 5: Commit** — `git commit -m "refactor(governor): one write-target reader shared by the cause gate (ADR-0094)"`

### Task 3: The governor rule, at both entry points

**Files:**
- Modify: `src/engine/instruction-files.ts` (`instructionVerdict`, `instructionTargets`)
- Modify: `src/engine/governor.ts` (`GovernorCtx` gains `instructionFiles?: InstructionGuard`; `decide` after `:416`)
- Modify: `src/engine/session-runner.ts` (`CallGovernance` gains `instructionFiles?: InstructionGuard` and
  `approvedInstructions?: Set<string>`; `governorCtxFor`; `buildCanUseTool` adds approved targets on an operator allow)
- Test: `tests/governor-instruction-files.test.ts` (new)

**Interfaces:**
- Consumes: `writeItemsOf` (Task 2); `startOf`, `CallGovernance`, `GovernorCtx.shellFolder` (ADR-0092).
- Produces: `instructionVerdict(tool, input, at: { folder: string; start: string }, g: InstructionGuard): Verdict | undefined`;
  `instructionTargets(tool, input, at, cfg): string[]`; the deny and ask texts of spec §5.

- [x] **Step 1: Write the failing tests**

```ts
const guard = (mode: InstructionMode): InstructionGuard => ({ mode, cfg: DEFAULT_INSTRUCTION_FILES_CFG });
const ctx = (mode?: InstructionMode, shellFolder?: string): GovernorCtx =>
  ({ folder: "/home/gold", outOfFolderWrites: "allow", ...(mode ? { instructionFiles: guard(mode) } : {}), ...(shellFolder ? { shellFolder } : {}) });
const writes: Array<[string, Record<string, unknown>, string?]> = [
  ["Write", { file_path: "/home/gold/CLAUDE.md", content: "x" }], ["Edit", { file_path: "/home/gold/.claude/settings.json", old_string: "a", new_string: "b" }],
  ["MultiEdit", { file_path: "/home/gold/AGENTS.md", edits: [] }], ["Bash", { command: "echo x >> CLAUDE.md" }],
  ["Bash", { command: "sed -i s/a/b/ .claude/settings.json" }], ["Bash", { command: "cp x AGENTS.md" }],
  ["Bash", { command: "tee -a ~/.claude/CLAUDE.md" }], ["Bash", { command: "git checkout -- CLAUDE.md" }],
  ["Bash", { command: "git rm MEMORY.md" }], ["Bash", { command: "echo x > settings.json" }, "/home/gold/.claude"],
];

test("IF.4 deny mode refuses every instruction write and names the path", () => {
  for (const [tool, input, shell] of writes) expect(decide(tool, input, ctx("deny", shell))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
});
test("IF.5 ask mode makes each one a fenced escalation with the path", () => {
  for (const [tool, input, shell] of writes) expect(decide(tool, input, ctx("ask", shell))).toMatchObject({ escalate: expect.any(String), fenced: true });
});
test("IF.7 no guard (an operator path): today's verdicts", () => {
  for (const [tool, input, shell] of writes) {
    const want = tool === "MultiEdit" ? { escalate: expect.stringContaining("unrecognized tool") } // not a fenced tool today
      : tool === "Bash" && /\bgit rm\b/.test(String(input.command)) ? { escalate: expect.stringContaining("risky shell command") }
      : { allow: true };
    expect(decide(tool, input, ctx(undefined, shell))).toMatchObject(want); // in-folder writes, and ~/.claude under the standing approval
  }
});
```

  Also in this file: IF.6 (no verdict for `Read CLAUDE.md`, `cat CLAUDE.md`, `grep -r x .claude`, Write `README.md`,
  `bash ~/.claude/security/update-rules.sh`, the `nohup … scan.sh … > /tmp/l.log 2>&1 &` line, and
  `mcp__memory__memory` with source `sdk`); IF.8 (the held-out fence denies first; a read-only lane denies first; a
  deny-mode loop ctx with `outOfFolderWrites: "allow"` writing `/root/.claude/settings.json` is denied);
  IF.10's instruction half (`git merge x`, `git apply p.diff`, `git stash pop` → no instruction verdict); IF.5's
  entry-point half: `buildCanUseTool(…, { instructionFiles: guard("ask"), approvedInstructions })` with
  `autoApprove: () => true` still calls `onEscalation`; when it answers `"allow"` the call is allowed and
  `approvedInstructions` holds `/home/gold/CLAUDE.md`; IF.13: the hook returns `"ask"` for a deny-mode write and
  `canUseTool` returns its deny message.
- [x] **Step 2: Run them to see them fail.**
- [x] **Step 3: Implement** the rule (spec §5): `decide` calls `instructionVerdict(tool, input, { folder: ctx.folder,
  start: startOf(ctx) }, ctx.instructionFiles)` after the cause gate and before `SAFE_TOOLS`; it ignores hidden
  items; a relative file-tool path resolves per ADR-0092's S5. `canUseTool` adds `instructionTargets(...)` to
  `more.approvedInstructions` after an operator `"allow"`.
- [x] **Step 4: Run the tests** — PASS; every `tests/governor*.test.ts`, `tests/lanes*.test.ts`,
  `tests/approval-resilience.test.ts` passes unedited.
- [ ] **Step 5: Commit** — `git commit -m "feat(governor): instruction files are denied or asked on autonomous paths (ADR-0094)"`

### Task 4: Every launch path carries its guard

**Files:**
- Modify: `src/engine/session-runner.ts` (`RunDeps.instructionFiles?: InstructionGuard | null`; `sdkOptions` passes it
  in `CallGovernance`)
- Modify: `src/engine/worker-profile.ts` (`profileDeps` `:46-105`: the path defaults)
- Modify: `src/engine/dispatch.ts` (`profileDeps(providerCfg, "dispatch", …)` `:1682-1699`)
- Modify: `src/engine/loops.ts` (`loopRunExtras` `:639-` passes cfg through `profileDeps`; nothing else needed),
  `src/engine/ingress.ts` (through `profileDeps(cfg, "ingress", …)`)
- Test: `tests/worker-profile.test.ts`, `tests/dispatch.test.ts` (or a new `tests/dispatch-instruction-files.test.ts`),
  `tests/loops.test.ts`

**Interfaces:**
- Consumes: `instructionGuardFor` (Task 1); the governor rule (Task 3).
- Produces: `RunDeps.instructionFiles` semantics: `null` = operator path; `undefined` = take the path's default.

- [ ] **Step 1: Write the failing tests**
  - IF.11 `profileDeps(cfg, p)` for `loop`, `secretary`, `judge`, `ingress`, `handoff`, `consult`, `review` gives
    `instructionFiles.mode === "deny"`; `company`, `project` give `null`; `dispatch` with nothing given gives `"ask"`;
    `profileDeps(cfg, "dispatch", { instructionFiles: null })` keeps `null`.
  - IF.12 three dispatches through a fake `start`: interactive → `null`; background → `"ask"`; customer chat → `"deny"`.
  - IF.14 a loop run's resolved deps (`loopRunExtras(...).resolveRunDeps()`) have the deny guard, also for an observe
    fire.
  - The governor sees it: a fake `query` in `runOrder` with `instructionFiles: deny guard` gets `"ask"` from the hook for
    Write `CLAUDE.md` in the folder.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** — `profileDeps` fills `d.instructionFiles` only when it is `undefined`, from
  `cfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG` (company/project `null`; dispatch `ask`; the rest
  `deny`); `dispatchToProject` passes `instructionGuardFor({ path: "dispatch", workClass, customer: replyChat === CUSTOMER_CHAT }, cfg)`.
- [ ] **Step 4: Run the tests** — PASS; full `bun test` and `bunx tsc --noEmit` green.
- [ ] **Step 5: Commit** — `git commit -m "feat(governor): each launch path carries its instruction-file guard; operator paths none (ADR-0094)"`

### Task 5: The instruction check around every guarded run

**Files:**
- Modify: `src/engine/instruction-files.ts` (`SnapshotFs`, `realSnapshotFs`, `snapshotInstructions`, `instructionChanges`)
- Modify: `src/engine/session-runner.ts` (`runOrder`, `startOrder`: snapshot before the provider run, compare when it
  ends; both SDKs)
- Modify: `src/engine/project-loop.ts` (`:82-88`: pass `onEvent`), `src/engine/loops.ts` (wire `onEvent` to the
  ledger), `src/engine/ingress.ts` (`runCompanyBrief` handlers: `onEvent` to the ledger)
- Test: `tests/instruction-files.test.ts`, `tests/session-runner.test.ts`, `tests/loops.test.ts`, `tests/ingress.test.ts`

**Interfaces:**
- Produces: `snapshotInstructions(folder, cfg, fs?, home?): InstructionSnapshot`;
  `instructionChanges(before, after): { changed: string[]; added: string[]; removed: string[] }`; the event
  `instruction_files_changed` `{ project, folder, launch, paths, count, truncated }` (paths ≤ 20).

- [ ] **Step 1: Write the failing tests**
  - IF.15 with a fake `SnapshotFs` that records every read: only spec §6.2's files are read (the list is asserted);
    with `maxFiles: 3` and five candidates, three are hashed and `truncated` is true; a file over `maxFileBytes` is
    hashed by size and mtime (its content is never read).
  - IF.16 `instructionChanges` of two snapshots gives `{ changed: ["/p/CLAUDE.md"], added: ["/p/.claude/rules/x.md"], removed: ["/p/AGENTS.md"] }`, sorted.
  - IF.17 `runOrder` with a fake run that changes `CLAUDE.md` in the fake fs and a deny guard → `onEvent` gets one
    `instruction_files_changed` naming it; the same with that path in `approvedInstructions` → no event; no change →
    no event; with `instructionFiles: null` → the fake fs is never read.
  - IF.18 the same as IF.17's first case with a Codex `provider` (the fake Codex client) → one event.
  - IF.19 a loop iteration and an ingress run record the event in the ledger (`listEvents({ kind: "instruction_files_changed" })`).
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** spec §6.1–6.3: the snapshot through `SnapshotFs` (real one: `node:fs` reads, the bounded
  `git()` of `git-read.ts` for `ls-files --cached --others --exclude-standard -z`); `encodeCwd` (from
  `context-policy.ts`) for the auto-memory folder; the run-level helper takes the before-snapshot, then on the run's
  end subtracts `approvedInstructions` and emits the event; `runProjectLoop` and `runCompanyBrief` forward `onEvent`.
- [ ] **Step 4: Run the tests** — PASS; full `bun test` and `bunx tsc --noEmit` green.
- [ ] **Step 5: Commit** — `git commit -m "feat(governor): the instruction check reports changes an unattended run made (ADR-0094)"`

### Task 6: The attention item `instruction_changed`

**Files:**
- Modify: `src/engine/producers/engine.ts` (`ENGINE_KINDS` `:22-25`; `engineScan` reads the events of the last
  `itemHours`), `src/engine/needs-you.ts` (class needs-you), `src/engine/attention-explain.ts`,
  `src/engine/attention-facts.ts`, `src/engine/attention-briefs.ts` (the → todo brief), `src/engine/ledger.ts`
  (`listEvents` gains a `since` filter if it has none; no schema change)
- Modify: `src/frontends/web/locales/en/console.json`, `src/frontends/web/locales/ar/console.json`
- Test: `tests/producer-engine.test.ts`, `tests/attention-explain.test.ts`, `tests/console-i18n.test.ts`

**Interfaces:**
- Consumes: the `instruction_files_changed` event (Task 5).
- Produces: attention kind `instruction_changed` (source `engine`, key = the event id, severity high, facts
  `{ paths, launch, project, at }`).

- [ ] **Step 1: Write the failing tests**
  - IF.20 two `instruction_files_changed` events inside `itemHours` → two open items; after `dismiss` one stays
    closed on the next scan; an event older than `itemHours` → its item resolves.
  - IF.21 both catalogues have the kind's title, explain and action keys; the brief-coverage test sees a template for
    `instruction_changed`; the rendered Arabic item shows `/home/gold/CLAUDE.md` left-to-right.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement** the kind (spec §6.4): title "Instruction files changed during an unattended run: <paths>";
  the explain says another session may have made the change; the → todo brief: "Review the change to <paths> made
  during <launch> on <date>; keep it, or restore it from git; report which" (an interactive operator todo).
- [ ] **Step 4: Run the tests** — PASS; full `bun test` and `bunx tsc --noEmit` green.
- [ ] **Step 5: Commit** — `git commit -m "feat(attention): instruction_changed item, AR and EN (ADR-0094)"`

### Task 7: Docs, security scan, review

**Files:**
- Modify: `docs/adr/0094-…` (status `accepted`), `docs/adr/0012-out-of-folder-writes-are-pre-approved-and-approvals-never-wait-forever.md`
  (one line: "Narrowed by ADR-0094: not for instruction files on autonomous paths"), `CONTEXT.md` (the three terms of
  spec §11), `docs/CONFIG.md` (re-check Task 1's row), `docs/HISTORY.md` (one line),
  `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W7.5 row: "designed: ADR-0094"),
  `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (step 20: "built on dev, not live")

- [ ] **Step 1: Write the docs** (plain English; paths as code).
- [ ] **Step 2: Security check** — run `/security-scan` on the change (governor input handling); fix new high or
  critical findings in the code; never edit `.security/baseline.json`.
- [ ] **Step 3: Final review** — dispatch the `planner` agent to review the change against the spec (IF.1–IF.21, edge
  cases 1–13); fix its findings test-first.
- [ ] **Step 4: Verify** — `bunx tsc --noEmit` and the full `bun test` (background) green.
- [ ] **Step 5: Commit** — `git commit -m "docs: protected instruction files (ADR-0094 accepted, CONTEXT terms, ADR-0012 note)"`

## Operator steps after the build

- [ ] (operator) Approve and run the reload (`/reload`) at a safe moment; this makes it live (ADR-0054).
- [ ] After the reload, read-only check: the next loop digests show any denied instruction write; no
  `instruction_changed` item on a quiet day.
- [ ] (operator) To switch it off without a code change: set `governor.instructionFiles.enabled: false` in
  `config.json`, then reload.

## Spec coverage

| Spec item | Task |
|---|---|
| ADR filing; §2 set; §3 table; §5 preview; §8 config; IF.1–IF.3, IF.9 | 1 |
| §4.2 shared reader; IF.10 (cause gate) | 2 |
| §4.3 governor and entry points; §5 rule and order; IF.4–IF.8, IF.10 (rule), IF.13 | 3 |
| §4.3 launch wiring; IF.11, IF.12, IF.14 | 4 |
| §6.1–6.3 the check; IF.15–IF.19 | 5 |
| §6.4 the item; IF.20, IF.21 | 6 |
| §10 rollout, §11 terms | 7, operator steps |

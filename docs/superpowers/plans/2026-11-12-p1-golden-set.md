# P1 golden set, nightly replay and change gate — implementation plan

**Spec:** `docs/superpowers/specs/2026-11-12-p1-golden-set-design.md` · **ADR:** 0114 · **Program:** steps 1.2-1.4.
**Rules for every task:** TDD (write the named failing tests first, see them fail, then the minimal code). Use
`bun --no-env-file` for every Bun command. Never open the live ledger through engine code. No model call where a
script can do the work. Replay never pushes, never deploys, never writes another project's working tree or `.git`.
The customer firewall is untouched. Commit locally per task; no push. Each task ends with its acceptance command
plus `bunx tsc --noEmit` green. Every new number is a knob from T2 with a default that keeps today's behaviour.
Everything here is "built on dev, not live" until the operator's reload.

## Order and parallel work

| Wave | Tasks (parallel inside a wave) | Why this order |
|---|---|---|
| A | T1, T2, T3 | no shared files: T1 owns `ledger*.ts`; T2 owns `src/config.ts`, `efficiency-*.ts`, `docs/CONFIG.md`; T3 owns `governor.ts`, `lanes.ts` |
| B | T4, T5 | T4 needs T1 types and T2 knobs; T5 owns `replay.ts` and needs T2 |
| C | T6, T7, T8, T9 | T6 owns `tools/replay.ts`; T7 a new tool; T8 owns `dispatch.ts` (needs T3, T5); T9 the gate files |
| D | T10, T11 | T10 owns the runner and grader; T11 owns `tools/replay.ts` (after T6) and `commands.ts` |
| E | T12 | loop, daemon and `/replay run --candidate` need T10 and T11 (`commands.ts` after T11) |

Sequential because of shared files: `src/engine/ledger.ts` and `ledger-migrations.ts` (T1 only; every later ledger
need is in T1), `src/config.ts` and `docs/CONFIG.md` (T2 only; all knobs, including the loop cron, land in T2),
`tools/replay.ts` (T6, then T11), `src/engine/commands.ts` (T11, then T12), `src/daemon.ts` (T12 only). If a later task finds a missing ledger method or knob,
it stops and the lead adds it to T1 or T2 in a follow-up commit, never in parallel.

## Tasks

- [x] **T1 — Ledger v31 and golden reads** (standard; restart-gated)
  - Goal: migration v31 exactly as spec §4.1; ledger methods for golden rows, grades and replay spend.
  - Owns: `src/engine/ledger-migrations.ts`, `src/engine/ledger.ts`, `tests/ledger-migrations.test.ts`,
    `tests/ledger-golden.test.ts` (new).
  - Interfaces: `ReplayEntry` (ledger) gains `kind?: "recorded" | "golden"`, `headSha?`, `overlay?` (JSON text);
    `ReplayRun` gains `grade?`, `gradeJson?`. New: `putGoldenEntry`, `goldenEntries(cohort)`, `gradeReplayRun(id,
    grade, gradeJson)`, `replaySpendSince(since): number` (sum of `spend.total` where `replay_run_id IS NOT NULL`),
    `replayRunsByHarness(cohort): Array<ReplayRun>` ordered by id. `replayEntries` returns only `kind='recorded'`
    rows, so the W4 report and `/replay run` behave as today.
  - Failing tests first: `ledger-migrations.test.ts`: "v31 upgrades v30 and rolls back on an injected error",
    "v31 keeps old replay rows as recorded". `ledger-golden.test.ts`: "putGoldenEntry round-trips kind, head and
    overlay", "replayEntries leaves golden rows out", "gradeReplayRun writes grade and grade_json",
    "replaySpendSince sums only replay rows at or after since", "cutRunningReplays leaves grade empty".
  - Accept: `bun --no-env-file test tests/ledger-migrations.test.ts tests/ledger-golden.test.ts`.
  - Depends: none.

- [x] **T2 — Knobs, harness hash and candidate patches** (standard; restart-gated)
  - Goal: every knob of spec §12; `harnessCfgHash` gains `workerContext`, `sizes`, `workerToolOutput`; a pure
    `applyCandidate(cfg, patch)` that changes only the hash sections.
  - Owns: `src/engine/efficiency-cfg.ts`, `src/engine/efficiency-boot.ts`, `src/config.ts`, `docs/CONFIG.md`,
    `tests/efficiency-cfg.test.ts`, `tests/config.test.ts`.
  - Interfaces: `ReplayCfg` gains `golden: GoldenCfg` and `candidates: Record<string, Record<string, unknown>>`;
    `readChangeGateCfg(raw): { mode: "auto" | "warn" | "off" }`; `NeoConfig.changeGate`; `HARNESS_SECTIONS`
    exported; `applyCandidate(cfg, name): Record<string, unknown> | { error }` (unknown name = error; a key outside
    the sections = error, fail closed).
  - Failing tests first: `efficiency-cfg.test.ts`: "golden defaults keep golden runs off (caps 0, enabled false)",
    "a bad golden value keeps its default", "symbolPatterns drops a bad regex", "readChangeGateCfg defaults to auto",
    "harnessCfgHash changes when workerContext changes", "applyCandidate refuses a key outside the harness sections".
    `config.test.ts`: "changeGate is read from config.json".
  - Accept: `bun --no-env-file test tests/efficiency-cfg.test.ts tests/config.test.ts`.
  - Depends: none. Note in `docs/CONFIG.md`: each knob, its default, restart-gated.

- [x] **T3 — Sealed clone and sealed roots** (standard; restart-gated)
  - Goal: `createSealedClone`, `removeSealedClone`, `sweepSealedClones` (spec §5, §7); `SessionLane.sealed`
    denied to every tool by the governor, reusing the `heldOutHit` path walk (generalise it to
    `rootsHit(tool, input, folder, roots)`; `heldOutHit` keeps its behaviour and tests).
  - Owns: `src/engine/sealed-clone.ts` (new), `src/engine/lanes.ts`, `src/engine/governor.ts`,
    `tests/sealed-clone.test.ts` (new), `tests/governor-sealed.test.ts` (new).
  - Interfaces: spec §5 signatures; `SessionLane.sealed?: string[]`; deny text `SEALED_DENY` names the rule.
  - Failing tests first: `sealed-clone.test.ts` (temp repos only): "the clone is at the base and has no remote",
    "an object after the base is absent", "the project .git gains no ref, branch or worktree", "a bad sha is an
    error, nothing is left behind", "removeSealedClone refuses a path outside the root", "sweep removes clones not
    live". `governor-sealed.test.ts`: "Read under a sealed root is denied", "Grep and Glob roots are denied",
    "a Bash word naming a sealed path is denied", "the clone folder itself is allowed", "no sealed roots = no
    change"; `governor-heldout.test.ts` stays green.
  - Accept: `bun --no-env-file test tests/sealed-clone.test.ts tests/governor-sealed.test.ts tests/governor-heldout.test.ts tests/lanes.test.ts`.
  - Depends: none.

- [x] **T4 — Golden core: source, split, proof, overlay store** (big)
  - Goal: `src/engine/golden.ts` per spec §5-§6: `findSource`, `splitChange`, `baseFailure`, `proveEntry`
    (seams: git, exec through `runCommand` with verify's env and caps, prepare/release like `verify.ts:489-510`),
    `storeOverlay`, `readOverlay`, `goldenFromRow`, `entryToGoldenRow`, `comparisonId`, `parseComparisonId`,
    `harnessKey(sha, cfg)`. Reuse `classifyRun`, `classifierFor`, `expandRun`, `testOnlyChange` (`reproduce.ts`)
    and `matchesAny` (`verify-profile.ts:38`); write no second classifier.
  - Owns: `src/engine/golden.ts` (new), `tests/golden.test.ts` (new), `tests/golden-proof.test.ts` (new),
    `tests/fixtures/golden/` (new: two tiny Bun repos built in a temp dir by a helper).
  - Failing tests first: `golden.test.ts`: "findSource rejects a todo with no brief", "… a customer todo",
    "… a range with a foreign commit", "… a merge commit", "prefers run_commits over the outcome range",
    "splitChange uses the project test globs", "baseFailure: an assertion is valid", "baseFailure: a missing export
    the code diff adds is missing_symbol", "baseFailure: a missing export the diff does not add is setup_error",
    "baseFailure: a missing module the diff adds is missing_symbol", "readOverlay refuses a changed byte",
    "comparisonId round-trips". `golden-proof.test.ts`: "proof keeps an entry that fails on base and passes at
    head", "rejects pass on base", "rejects flaky base", "rejects fail at head", "rejects unnamed symbols unless
    allowed", "worktrees are gone after a reject".
  - Accept: `bun --no-env-file test tests/golden.test.ts tests/golden-proof.test.ts`.
  - Depends: T1, T2.

- [ ] **T5 — Replay seams: repeat, allowNext, sealed tool deps** (quick)
  - Goal: `runBatch` gains `opts.repeat` (runs each entry n times in a row) and `d.allowNext` (asked before each
    run; a no ends the batch with `stopped`, never waits). `replayToolDeps(deps, sink, opts?)` gains
    `historyUntil` (clamps `until`, drops later or timeless hits) and `noCodebaseMemory`.
  - Owns: `src/engine/replay.ts`, `tests/replay.test.ts`.
  - Failing tests first: "repeat runs each entry n times", "allowNext no ends the batch before the next run",
    "allowNext absent keeps today's order", "historyUntil drops a later hit and a hit with no time",
    "noCodebaseMemory removes the codebaseMemory dep", "REPLAY_DEPS_CLASS still covers every DispatchDeps key".
  - Accept: `bun --no-env-file test tests/replay.test.ts tests/dispatch-replay.test.ts`.
  - Depends: T2.

- [ ] **T6 — `tools/replay.ts golden add|list|remove` and neo's reproduce command** (standard)
  - Goal: `golden add <cohort> <todoId> [--range a..b] [--size quick|standard|big]` runs `findSource` +
    `proveEntry`, stores the overlay, writes the row; prints the reason on reject (exit 1). `golden list`
    prints id, size, base class, test files, symbols. `golden remove` deletes row and store folder. Add
    `"reproduce": { "run": ["bun", "test", "--timeout", "30000", "{files}"] }` to `/home/neo/.neo/checks.json`.
  - Owns: `tools/replay.ts`, `tests/replay-tool.test.ts`, `/home/neo/.neo/checks.json`.
  - Failing tests first: "golden add writes row and store on a proven fixture", "golden add prints the reject
    reason and exits 1", "golden list prints no order text", "golden remove deletes the store folder",
    "golden add refuses a ledger below v31 (no migration)".
  - Accept: `bun --no-env-file test tests/replay-tool.test.ts`.
  - Depends: T4. Operator step after commit: accept the changed neo policy.

- [ ] **T7 — Candidate finder** (quick)
  - Goal: `tools/replay-candidates.ts <project> [--max-lines n] [--json]` and `--todo <id> --range a..b`
    (spec §6 "Candidate finder"). Read-only: ledger opened read-only, git through the bounded reader.
  - Owns: `tools/replay-candidates.ts` (new), `tests/replay-candidates.test.ts` (new).
  - Failing tests first: "groups candidates by size", "leaves out a todo with no test change", "leaves out a
    change above max lines", "titles are at most 60 characters and no brief is printed", "a named range is
    checked for merges and foreign commits".
  - Accept: `bun --no-env-file test tests/replay-candidates.test.ts`.
  - Depends: T4 (`findSource`, `splitChange`).

- [ ] **T8 — Dispatch runs a sealed replay** (standard; restart-gated)
  - Goal: `opts.replay.sealed = { path, branch, fence }`: dispatch uses that folder as the run directory (no
    `createLaneWorktree`, no removal in `closeWorktree`), sets `SessionLane { kind: "code", projectFolder,
    sealed: fence }`, resolves preamble project-doc paths against the clone, and books spend with
    `replayRunId` as today. A sealed replay off the replay chat is refused (`replay_misuse`).
  - Owns: `src/engine/dispatch.ts`, `tests/dispatch-replay.test.ts`.
  - Failing tests first: "a sealed replay runs in the given folder and never removes it", "the session lane
    carries the sealed roots", "project doc paths in the brief point into the clone", "spend rows carry
    replay_run_id", "a sealed replay on another chat is refused", "an unsealed replay behaves as before".
  - Accept: `bun --no-env-file test tests/dispatch-replay.test.ts tests/dispatch-lanes.test.ts`.
  - Depends: T3, T5.

- [ ] **T9 — Change gate** (standard; the hook works without reload)
  - Goal: `tools/change-gate.ts msg <file>` and `range <a>..<b>` (audit mode, prints, never blocks) per spec §11.
    Pure `checkCommit(input, surfaces, mode, coverage)`; the CLI reads staged names and diff via git, the
    message file, `config.json` `changeGate` through `readChangeGateCfg`, and the ledger read-only with plain
    `bun:sqlite` (never `openLedger`, never a migration).
  - Owns: `tools/change-gate.ts` (new), `tools/change-gate/surfaces.json` (new), `.githooks/commit-msg` (new,
    executable), `tests/change-gate.test.ts` (new).
  - Failing tests first: "no surface hit passes silently", "standing-rules change with no trailer warns before a
    baseline", "… blocks after a baseline", "Replay-Compare in a staged ADR passes", "an unparseable id blocks
    after a baseline", "an id naming a partial harness blocks", "removal passes only when hunks only delete",
    "behind-knob passes only when docs/CONFIG.md adds the key", "not-worker-behaviour needs 20+ chars",
    "unreadable ledger warns in auto", "mode off passes", "package.json SDK line is a surface; other lines are not".
  - Accept: `bun --no-env-file test tests/change-gate.test.ts`, then a manual dry run:
    `bun --no-env-file tools/change-gate.ts range HEAD~5..HEAD`.
  - Depends: T2, T4 (`parseComparisonId`). Check that `tools/security/init.ts` leaves `commit-msg` alone (it
    manages only `pre-commit` and `pre-push`, `init.ts:11`).

- [ ] **T10 — Grader and the golden runner path** (big; restart-gated)
  - Goal: `src/engine/golden-grade.ts` `gradeRun` per spec §8 (worker head, uncommitted count, clean clone of the
    result, leak check, hash check, overlay copy, frozen base setup, overlay argv once, optional project checks;
    never throws). `replay-runner.ts`: a golden cohort run creates the sealed clone, dispatches with
    `replay.sealed` and the T5 options, grades, writes `gradeReplayRun`, removes the clone in `finally`;
    `createReplayRunner().run` gains `{ only?, repeat?, allowNext?, candidate? }`.
  - Owns: `src/engine/golden-grade.ts` (new), `src/engine/replay-runner.ts`, `tests/golden-grade.test.ts` (new),
    `tests/replay-runner-golden.test.ts` (new).
  - Failing tests first: `golden-grade.test.ts`: "a result that passes the overlay grades pass", "an assertion
    failure grades fail", "a tampered overlay is unavailable", "a byte-identical overlay file in the result is
    unavailable (leak suspected)", "no commit grades fail with uncommitted counted", "setup failure is
    unavailable", "project checks are recorded, not graded", "the grade folder is removed". 
    `replay-runner-golden.test.ts`: "a golden run grades and removes the clone", "a refused dispatch leaves no
    clone", "repeat 3 makes 3 runs", "allowNext no stops between runs", "a recorded cohort runs as before".
  - Accept: `bun --no-env-file test tests/golden-grade.test.ts tests/replay-runner-golden.test.ts tests/replay.test.ts`.
  - Depends: T4, T5, T8.

- [ ] **T11 — Reports and compare** (standard)
  - Goal: `src/engine/golden-report.ts` (`goldenReport`, `compareHarnesses`, `renderGolden`, numbers as LTR
    isolates); `tools/replay.ts golden report <cohort> [--json]` and `golden compare <cohort> <A> <B> [--json]`;
    `/replay report` shows the golden report for a golden cohort.
    User-facing text goes through the existing command text path (no new UI catalogue is needed: admin text).
  - Owns: `src/engine/golden-report.ts` (new), `tools/replay.ts`, `src/engine/commands.ts`,
    `tests/golden-report.test.ts` (new), `tests/replay-tool.test.ts`, `tests/commands-replay.test.ts` (new).
  - Failing tests first: "one-run rate and 3 of 3 rate on a fixture", "tokens per verified order by size",
    "unavailable runs count in neither rate's numerator", "compare refuses partial coverage", "compare prints a
    parseable id", "numbers are LTR isolates", "/replay report routes a golden cohort".
  - Accept: `bun --no-env-file test tests/golden-report.test.ts tests/replay-tool.test.ts tests/commands-replay.test.ts`.
  - Depends: T1, T4, T6 (shares `tools/replay.ts`).

- [ ] **T12 — Nightly loop, pace seam and daemon wiring** (standard; restart-gated)
  - Goal: `src/engine/golden-loop.ts`: `PaceSignal`, `goldenBudget`, `pickRotation`, `goldenReplayGate` (spec §9);
    built-in gate `golden-replay` in `loop-gate.ts` BUILTINS; loop def `GOLDEN_REPLAY` in `loops.ts` (script-only,
    cron from `replay.golden.cron`, off by default); daemon passes the runner, the pace provider (the P0 one when
    ADR-0113 lands, else `undefined`), the guard fallback (`heldByReserve("background", meter) ||
    cooldown.activeAt`), `sweepSealedClones` at boot, and `dispatchDepsFor(candidate)` built with `applyCandidate`.
    `/replay run <cohort> --candidate <name>` passes the candidate to the runner. `docs/loops.md` gets one section.
  - Owns: `src/engine/golden-loop.ts` (new), `src/engine/loop-gate.ts`, `src/engine/loops.ts`, `src/daemon.ts`,
    `src/engine/commands.ts` (after T11), `docs/loops.md`, `tests/golden-loop.test.ts` (new), `tests/loops-w4.test.ts`,
    `tests/commands-replay.test.ts`.
  - Failing tests first: "gate holds when replay is off", "… when golden is off", "… when a cap is 0", "… when the
    night or week cap is spent", "… with no pace signal and paceSource pace", "uses the guard with paceSource
    guard", "pickRotation prefers fewest graded runs under the current harness", "fires with only and repeat 3",
    "an observe fire starts nothing and reports the plan", "the loop is script-only and off by default",
    "/replay run --candidate refuses an unknown name".
  - Accept: `bun --no-env-file test tests/golden-loop.test.ts tests/loops-w4.test.ts tests/loop-gate.test.ts tests/commands-replay.test.ts`.
  - Depends: T10, T11. Interface with P0: only `PaceSignal`; if ADR-0113 names it differently, adapt in daemon.ts.

## Lead steps after the build (not implementer tasks)

- [ ] Full gate once, after another process has finished with the suite: `bunx tsc --noEmit` and `bun --no-env-file test`.
- [ ] Add the spec §2 terms to `CONTEXT.md`; set ADR-0114 to "built on dev, not live" with the commit range.
- [ ] Run `tools/replay-candidates.ts neo`; pick 12 (target 4 quick, 5 standard, 3 big). The ledger holds only one
      quick neo order with a recorded base, so name ranges with `--todo --range` for older todos, and record the
      real split if 4/5/3 is not reachable. Send the list to the operator to read once.
- [ ] After the reload: `golden add` each pick; keep the reject reasons; then the operator sets the caps and
      switches the loop on (spec §15).
- [ ] Spec acceptance G1-G13 map: G1 T1 · G2-G3 T4 · G4-G5 T3 · G6 T5 · G7 T10 · G8 T1/T8 · G9 T12 · G10-G11 T11 ·
      G12 T9 · G13 T7.

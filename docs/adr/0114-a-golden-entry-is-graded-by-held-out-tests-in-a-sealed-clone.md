# A golden entry is graded by held-out tests in a sealed clone

**Status:** accepted (operator order, 2026-11-12). Built on dev, not live: T1-T5 (`6277dcb`..`1cb677a`) and, on
19 Nov 2026, T6 `337e94e`, T7 `55e4a85`, T9 `224dafa` (+ hook fix `32d5b1e`), T11 `b42ecb9`, T8 `1b0ae46`, T10
`53b5685`+`ae21ae4`, T12 `f791727`. The golden loop is off by default. Known limits (19 Nov): a candidate that
changes `verify` changes the harness hash but not the run's verify setup; an entry that can never start is picked
again each night (a started-but-unavailable run counts as graded). Until P0 lands, switch it on with
`replay.golden.paceSource: "guard"`.

**Spec:** `docs/superpowers/specs/2026-11-12-p1-golden-set-design.md`.
**Plan:** `docs/superpowers/plans/2026-11-12-p1-golden-set.md`.
**Program:** steps 1.2, 1.3 and 1.4 of `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md`.
**Amends:** ADR-0090 §10 (replay entries), ADR-0085 §9.6 (the held-out fence gets a per-session form).
**Depends on:** ADR-0113 (P0 pace signal), through one narrow interface only.

## Context

Neo has replay code (ADR-0090, `src/engine/replay.ts`, `src/engine/replay-runner.ts`) that never ran:
`replay_runs` has 0 rows and `replay_entries` has 2. An entry needs a recorded verdict, policy and verify
mode (`replay.ts:57-63`). In the 14 days before 12 Nov, 653 of 668 outcomes had no verdict. So the
existing builder cannot make a useful set. Without a fixed set of real orders, every change to rules,
model, effort, tools or context limits is a guess (program plan §4 rule 1).

Facts that shape the design (all checked on 12 Nov 2026):

- A replay today runs in a `git worktree` of the project repository (`dispatch.ts:907-915`). The worker
  can read the future: `git log --all`, `git show <real head>`, and the live project folder itself.
  For `/home/neo`, the real tests of every past order sit in `/home/neo/tests/`. A score made that way
  is not a measurement (research §7: the Terminal-Bench integrity note).
- The held-out suite of W1 is per project (`verify-producers.ts:171-205`, `verify-hub.ts:325-341`), under
  `company/heldout/<project>/`. The governor denies every tool call that reaches that root
  (`governor.ts:203-262`, `governor.ts:482`). A project name must match `^[A-Za-z0-9]` (`verify-hub.ts:171`).
- The reproduction gate already classifies a test run as pass, assertion failure or setup error
  (`reproduce.ts:87-102`), splits a change into test paths (`reproduce.ts:105-114`) and expands `{files}`
  (`reproduce.ts:117-131`). A missing export counts as a setup error there (`verify-cfg.ts:145-148`).
- `orders.task` holds the composed brief with the preamble, not the order text. `project_todos.brief`
  holds the order text (the existing builder uses it too, `replay.ts:68`).
- Only about 12 neo orders have both a recorded base (`orders.base_sha`) and a different result head
  (`outcomes.head_sha`). Only 4 done neo todos have `run_commits` rows. Only one of them is `quick`.
- Spend rows carry `replay_run_id` (`ledger-migrations.ts:738`, `dispatch.ts:1430`).
- `harnessCfgHash` leaves out `workerContext`, `sizes` and `workerToolOutput` (`efficiency-boot.ts:163-168`),
  which P2 tunes (program plan step 2.2).

## Decision

1. **A golden entry** is a `replay_entries` row of kind `golden`: the base commit, the order text (the todo
   brief, unchanged), the real head commit, and an overlay manifest. The overlay is the set of test files
   that the real change added or changed, at the real head. No recorded verdict, tokens or minutes are needed.
2. **One migration (v31)** extends the two existing tables. `replay_entries` gains `kind`, `head_sha` and
   `overlay`. `replay_runs` gains `grade` and `grade_json`, plus one index. No second replay table.
3. **Overlay bytes** live under the existing held-out root, in `company/heldout/.golden/<todoId>-<head12>/`.
   The leading dot cannot be a project name, so no W1 suite can collide. The existing fence covers it at once.
   The row stores the sha256 of each file; the grader refuses an overlay whose bytes changed.
4. **The builder proves each entry before it keeps it.** It splits the real diff with the project's test globs.
   The kept tests must fail on the base commit for a valid reason and pass on the real head, `proofRuns` times
   each, in clean checkouts. A valid reason is an assertion failure, or a missing symbol or module that the
   real non-test diff adds. A setup error, a flaky result or a pass on base rejects the entry with that reason.
5. **A golden run is sealed.** The worker works in a fresh repository that holds only the base commit's
   history (`git init` plus a fetch of that one sha). It has no remote and no later object. The session gets
   sealed roots (the project folder and its auto-memory folder) that the governor denies to every tool, in
   the same way as the held-out root. History search is clamped to the base commit's time. The codebase-memory
   server is left out (it indexes today's tree). The brief is the order text and nothing else.
6. **Grading is the engine's job.** After the worker ends, the engine clones the worker's committed head into
   a clean folder, checks the overlay hashes, copies the overlay in, runs the frozen setup, and runs exactly
   the overlay tests with the project's `reproduce.run`, through `runCommand`. Pass = the class is `pass`.
   It also records the project's own checks. Uncommitted work is not graded. A result that contains an overlay
   file byte for byte is graded `unavailable` (leak suspected), never `pass`.
7. **Nightly rotation.** A built-in, script-only loop `golden-replay` with a built-in gate starts a rotating
   part of the set, `runsPerEntry` (3) runs per entry. It fires only when `replay.enabled` and
   `replay.golden.enabled` are on, the token budget allows it, and the week is on pace.
8. **The budget is a plain token cap that the operator sets**, per night and per 7 days. It is counted from
   `spend` rows with a `replay_run_id`. Both caps default to 0, which means no golden run (today's behaviour).
   The operator turns decision D2 (a), "at most 5% of the weekly allowance", into these numbers.
9. **Pace comes from P0** through `PaceSignal.paceAllowsBackground(now): { ok; reason }` (ADR-0113). Until P0
   exists, the gate holds with "no pace signal", unless the operator sets `replay.golden.paceSource: "guard"`.
   Then the existing window guard and cooldown decide (`daemon.ts:985`).
10. **Comparison.** A harness is `(harness_sha, harness_cfg)`. A comparison id is
    `<cohort>@<harnessA>..<harnessB>`, valid only when both harnesses have `runsPerEntry` graded runs for every
    entry. `harnessCfgHash` gains `workerContext`, `sizes` and `workerToolOutput`. This is safe now: no run row
    exists. A config-expressible candidate runs before go-live through `replay.candidates.<name>`, a config
    patch over the harness sections that applies to replay runs only.
11. **The change gate** is a `commit-msg` hook (`.githooks/commit-msg`) that runs `tools/change-gate.ts`. A
    commit that touches a watched surface (`tools/change-gate/surfaces.json`) needs a `Replay-Compare:` trailer,
    or the same line in an ADR or spec that it touches. Exemptions: `Replay-Exempt: removal` (checked: the
    surface hunks only delete), `behind-knob <key>` (checked: the commit adds the key to `docs/CONFIG.md`), and
    `not-worker-behaviour` (with a reason; listed in the weekly report). In mode `auto`, the gate only warns until
    the first full baseline exists, then it blocks.

## Rejected options

| Option | Why not |
|---|---|
| Keep the worktree replay for golden runs | The worker can read the real change through git objects and the live folder. The score would be fiction |
| A second table `golden_entries` | The row is a replay entry. The program plan forbids a second replay table |
| Overlay bytes in the ledger | Large blobs in SQLite; the held-out root already has a fence, a sweep and a backup story |
| Overlay in the project folder or a tracked file | The worker could read it; machine-local data never goes in tracked files |
| Treat every base failure as valid | A setup error proves nothing about the change |
| Treat a missing export as a setup error, as the reproduction gate does | Most feature orders add a symbol, so the set would hold almost only bug fixes |
| Budget as a share of the reported weekly percent | The reported share is global. Other work runs at the same time, so the engine cannot say which part replay added. A per-run share needs a window size, which ADR-0090 §6 forbids |
| Budget derived from a token-per-percent calibration in the engine | It is a window-size estimate in another form (ADR-0090 §6) |
| Run golden replays without a pace signal | It breaks D2 (a): "only when the week is on pace" |
| The change gate as a `bun test` case over git history | A test would depend on the machine's history and break on old commits; a hook sees each commit once, with its message |
| The change gate in the security pre-commit hook | Pre-commit has no commit message. The security hooks are generated by `tools/security/init.ts` |
| A judge model grades the run | A test result is deterministic and free (program plan §4 rule 5) |

## Consequences

- Golden runs never write the project's `.git`: the sealed clone only reads it through `upload-pack`.
  No branch, worktree or ref is left in the project. Replay never pushes: the clone has no remote.
- The fence is tool-level, as in ADR-0085. A script that the worker writes can still read a sealed root.
  The byte-identical leak check (decision 6) catches the plain copy case. The residual risk is stated.
- Hidden tests can need names that the order text does not give. The builder lists those names. An entry whose
  names are not in the order text is rejected by default (`allowUnnamedSymbols: false`).
- Version 1 starts with neo orders only. The ledger cannot supply 4 quick neo orders with a recorded base, so
  the candidate finder also accepts a range that the lead names for an older todo. The proof still applies.
- A change to code surfaces (standing rules text, SDK pin) cannot run in a replay before it is built and loaded.
  Such code enters behind a knob that keeps today's behaviour (`behind-knob`), then goes live by config with a
  comparison id. A `config.json` change is not a commit; the harness hash in each run row shows it.
- Restart-gated: the migration, the sealed run, the loop and the config readers. The commit-msg hook works at
  once in every checkout that uses `core.hooksPath=.githooks`.

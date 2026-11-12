# P1 golden set, nightly replay and change gate — design

**Status:** design for phase P1, steps 1.2-1.4 of `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md`
(approved 12 Nov 2026). ADR-0114. Fixed: D2 (a), replay at most 5% of the week, only when the week is on pace.

## 1. Intent

A fixed set of real past orders proves each later tuning change. Each entry is graded by the tests that the real
change added; the worker never sees them. Part of the set runs each night on a token budget. A commit that changes
worker behaviour names a before-and-after comparison.

## 2. Terms for CONTEXT.md (the lead adds them)

**Golden entry** (replay entry of kind `golden`: base, order text, real head, overlay) · **Overlay** (the test files
the real change added or changed, held out) · **Entry proof** (overlay fails on base for a valid reason, passes on
the real head) · **Sealed clone** (fresh repository with only the base history, no remote) · **Grade** (pass, fail
or unavailable of one golden run) · **Harness** (`harness_sha`, `harness_cfg`) · **Comparison id**
(`<cohort>@<harnessA>..<harnessB>`, both with full coverage) · **Change gate** (the commit-msg check).

## 3. Facts from the code (checked 12 Nov 2026; ADR-0114 "Context" has the detail)

- Entry needs verdict, policy, mode, minutes, tokens: `replay.ts:57-66`. Order text = `project_todos.brief` (`replay.ts:68`); `orders.task` is the composed brief.
- Replay worktree in the project repo: `dispatch.ts:905-915`, removed at `:932-940`. Runner: `replay-runner.ts:44-120`; `/replay`: `commands.ts:1414-1435`.
- Held-out suite per project: `verify-producers.ts:171-205`, `verify-hub.ts:325-341,589`; fence `governor.ts:203-262,482`; `SAFE_NAME` `verify-hub.ts:171`.
- Classifier, test split, `{files}`: `reproduce.ts:87-131`; missing export = setup error: `verify-cfg.ts:145-148`.
- Tables `ledger-migrations.ts:773-792`; v30 at `:1065-1075`; rollback tests `tests/ledger-migrations.test.ts:391-411`; `spend.replay_run_id` `:738`, set at `dispatch.ts:1430`.
- Harness hash leaves out `workerContext`, `sizes`, `workerToolOutput`: `efficiency-boot.ts:163-168`. Script-only loops: `loops.ts:274-299`, `loop-gate.ts:285-296`.
- Only `/home/neo` has `.neo/checks.json`, with no `reproduce`. Ledger: about 12 neo orders with base and a different outcome head; 4 done todos with `run_commits`; 1 quick.

## 4. Data model

### 4.1 Migration v31 "golden entries" (one migration, immutable once shipped)

```sql
ALTER TABLE replay_entries ADD COLUMN kind TEXT NOT NULL DEFAULT 'recorded'; -- recorded | golden
ALTER TABLE replay_entries ADD COLUMN head_sha TEXT;                          -- golden: the real change's head
ALTER TABLE replay_entries ADD COLUMN overlay TEXT;                           -- golden: JSON GoldenOverlay
ALTER TABLE replay_runs ADD COLUMN grade TEXT;                                -- pass | fail | unavailable
ALTER TABLE replay_runs ADD COLUMN grade_json TEXT;                           -- JSON GoldenGrade
CREATE INDEX idx_replay_runs_harness ON replay_runs (cohort, harness_sha, harness_cfg, todo_id);
```

Old NOT NULL columns of a golden row: `policy_hash` = policy frozen at the base (`freezePolicy`), `verify_mode` =
the mode at build time, `recorded` = what is known (order ids). `entryFromRow` skips `golden`; `goldenFromRow` reads it.

### 4.2 Overlay storage

`<verify.heldOut.root>/.golden/<todoId>-<head12>/overlay/<paths>` plus `manifest.json` (= the `overlay` column). `.golden`
is never a project (`SAFE_NAME`); the root is already fenced. Files 0600, folders 0700; `golden remove` deletes it.

```ts
interface GoldenOverlay {
  key: string; files: Array<{ path: string; sha256: string; bytes: number }>; deleted: string[]; // deleted = not graded
  run: string[]; timeoutMs?: number;          // reproduce argv with "{files}"/"{dirs}", from the current accepted policy
  baseClass: "assertion_failure" | "missing_symbol"; symbols: string[]; proof: { baseRuns: string[]; headRuns: string[]; at: number };
}
```

## 5. Interfaces

```ts
// src/engine/golden.ts (pure parts plus injected seams)
export interface GoldenSource { project: string; folder: string; todoId: number; orderIds: string[]; brief: string;
  size: OrderSize; workKind: WorkKind; baseSha: string; headSha: string; commits: string[]; how: "run_commits" | "outcome" | "named" }
export function findSource(l: GoldenLedger, todoId: number, named?: { base: string; head: string }, run?: GitRunner): GoldenSource | { reject: string };
export function splitChange(paths: string[], testGlobs: string[]): { tests: string[]; code: string[] };
export function baseFailure(r: { exit: number | null; timedOut: boolean; output: string }, c: Classifier,
  codeDiff: string, patterns: RegExp[]): { cls: "assertion_failure" | "missing_symbol" | "pass" | "setup_error"; symbols: string[] };
export function proveEntry(src: GoldenSource, d: ProofDeps): Promise<{ overlay: GoldenOverlay } | { reject: string }>;
export function storeOverlay(root: string, o: GoldenOverlay, bytes: Map<string, Buffer>): void;
export function readOverlay(root: string, o: GoldenOverlay): Map<string, Buffer> | { problem: string }; // checks sha256
export function goldenFromRow(r: ReplayRow /* ledger ReplayEntry */): GoldenEntry | undefined;
export function comparisonId(cohort: string, a: HarnessKey, b: HarnessKey): string;
export function parseComparisonId(s: string): { cohort: string; a: HarnessKey; b: HarnessKey } | undefined;
export type HarnessKey = string; // `${harnessSha.slice(0,12)}.${harnessCfg.slice(0,12)}`
// src/engine/sealed-clone.ts
export function createSealedClone(folder: string, baseSha: string, root: string, key: string, run?: GitRunner):
  { path: string; branch: string; baseSha: string } | { error: string };
export function removeSealedClone(root: string, path: string): boolean;  // refuses a path outside root
export function sweepSealedClones(root: string, live: ReadonlySet<string>): string[];
// src/engine/golden-grade.ts
export interface GoldenGrade { grade: "pass" | "fail" | "unavailable"; tests: RunClass | "unavailable";
  checks: Array<{ name: string; ok: boolean; note?: string }>; resultHead?: string; uncommitted: number; detail?: string }
export function gradeRun(e: GoldenEntry, clonePath: string, d: GradeDeps): Promise<GoldenGrade>; // never throws
// src/engine/golden-loop.ts
export interface PaceSignal { paceAllowsBackground(now: number): { ok: boolean; reason: string } } // ADR-0113 provides it
export function goldenBudget(spent: { night: number; week: number }, cfg: GoldenCfg): { ok: boolean; reason: string };
export function pickRotation(entries: GoldenEntry[], runs: ReplayRun[], harness: HarnessKey, n: number): number[];
export function goldenReplayGate(loop: LoopDef, ctx: GateCtx, d: GoldenGateDeps): Promise<GateResult>;
// src/engine/golden-report.ts
export function goldenReport(entries: GoldenEntry[], runs: ReplayRun[]): GoldenReport;      // per entry, per harness, per size
export function compareHarnesses(r: GoldenReport, a: HarnessKey, b: HarnessKey): GoldenCompare | { problem: string };
// ledger.ts additions
putGoldenEntry(e: GoldenEntryRow): void; goldenEntries(cohort: string): GoldenEntryRow[];
gradeReplayRun(id: number, grade: string, gradeJson: string): void; replaySpendSince(since: number): number;
```

Existing seams change in four places: `runBatch` gains `opts.repeat` and `d.allowNext?: () => { ok; reason }`
(checked before each run; a no ends the batch, it never waits); `replayToolDeps` gains `{ historyUntil?: number;
noCodebaseMemory?: boolean }`; dispatch `opts.replay` gains `sealed?: { path: string; branch: string; fence: string[] }`
(dispatch uses that folder, never creates or removes it); `SessionLane` gains `sealed?: string[]`.

## 6. The entry builder and its proof

1. **Source.** From the todo: `brief` (the order text, unchanged; no todo = reject "no order text"), `size`,
   `work_kind`, its orders. Commits, in this order of trust: (a) `run_commits` of its orders; base = the first
   order's `base_sha`, head = the newest of those commits; (b) `orders.base_sha` .. `outcomes.head_sha` of the
   same order, accepted only if every commit in the range has an author time inside the order's start and
   outcome time, else reject "the range holds other work"; (c) a range the lead names (`--range base..head`).
   Reject a customer todo (firewall), a merge commit in the range, a base not in the repository, or base = head.
2. **Split.** `git diff --name-status base head`; `splitChange` with the project's `paths.tests` globs
   (`matchesAny`, `verify-profile.ts:38`). Tests empty = reject "no test change". Over `maxOverlayFiles` = reject.
   A name with a control or quote character = reject (`reproduce.ts` ODD_NAME rule).
3. **Run argv.** The project's current accepted policy `reproduce.run` (must hold `{files}` or `{dirs}`). None =
   reject "declare reproduce in .neo/checks.json". It is stored in the overlay, so later policy edits do not move it.
4. **Base proof.** Detached worktree at base under `verify.worktreeRoot` (`createDetachedWorktree`), frozen
   setup, copy the overlay files in, run `proofRuns` times. Each run: `classifyRun`, then `baseFailure`:
   - `assertion_failure` stays valid.
   - `setup_error` becomes `missing_symbol` only when every name caught by `symbolPatterns` (group 1) is declared
     on an added line of the code-only diff (`export function|const|let|class|interface|type|enum NAME`, or
     `export { ... NAME ... }`), or every caught module path matches a file the code diff adds. Else it stays
     `setup_error`.
   - All runs must give the same valid class. A pass = reject "passes on base". Mixed = reject "flaky on base".
5. **Head proof.** Clean worktree at the real head, frozen setup, the same argv, `proofRuns` times; all pass,
   else reject "fails at the real head" or "flaky at head".
6. **Names.** For `missing_symbol`, each symbol must appear in the order text, else reject "the hidden tests need
   names the order does not give: …" (unless `allowUnnamedSymbols`).
7. **Keep.** Write the overlay store, then the row (one ledger write). Both worktrees go in `finally`.

**Candidate finder** (`tools/replay-candidates.ts`, read-only ledger and git): done todos of one project with a
source per step 1 (a or b), a test change, and at most `maxDiffLines` changed lines. It prints, grouped by size:
todo id, size and `size_by`, source kind, commit count, test and code file counts, lines, a title of at most 60
characters. `--todo <id> --range a..b` checks one lead-named range. It never runs tests; `golden add` proves.

**Candidate harness**: `replay.candidates.<name>` is a patch over the `harnessCfgHash` sections (ADR-0114 §10).
`/replay run <cohort> --candidate <name>` and `replay.golden.candidate` apply it to replay runs only;
the run's `harness_cfg` is the patched hash, so a config change is compared before it goes live.

## 7. Keeping the worker away from the overlay

- **Git objects after the base**: the sealed clone (`git init`, then `git fetch --no-tags --upload-pack="git -c
  uploadpack.allowAnySHA1InWant=true upload-pack" <folder> <base>`, detached, branch `golden/<key>`, no remote).
  Probe on 12 Nov: the later head object is absent.
- **The live project folder** (`/home/neo/tests/…`) and its auto-memory folder: `SessionLane.sealed`, denied to every
  tool by the governor (the `heldOutHit` path walk, generalised). Preamble doc paths resolve against the clone.
- **The overlay store**: already under the held-out root. **The brief**: the todo brief only.
- **History search**: `until` = base commit time; a later or timeless hit is dropped. **codebase-memory**: left out.
- **A script that reads a sealed root** (the fence is tool-level, ADR-0085): the grader's leak check; a result file
  byte-identical to an overlay file = `unavailable: leak suspected`.

## 8. A golden run and its grade

The runner (`replay-runner.ts`) per run: `createSealedClone` under `<replay.worktreeRoot>/golden/` → dispatch
with `replay.sealed`, `REPLAY_CHAT`, `workClass: "background"`, the todo's size and work kind, the project's
current verify mode → on end, `gradeRun` → `ledger.gradeReplayRun` → `removeSealedClone` in `finally`.
`gradeRun`: worker head = `git -C clone rev-parse golden/<key>`; uncommitted count from `git status`; clone
the clone at that head into `<root>/golden-grade/<key>`; leak check; `readOverlay` (hash check); copy overlay;
frozen setup at the base policy; run the overlay argv once; `classifyRun`: `pass` → pass, `assertion_failure` or
`setup_error` → fail, a spawn error or timeout → unavailable. With `projectChecks`, run the policy checks on the
result without the overlay and record each. No model call. Tokens come from the journal by `replay_run_id`.

## 9. Nightly loop and budget (step 1.3)

Loop `golden-replay`: built-in, script-only, gate `golden-replay`, cron `replay.golden.cron`, off by default, observed
when switched on (an observe fire reports what it would start). The gate, in order: (1) `replay.enabled` and
`replay.golden.enabled`; (2) pace: `PaceSignal` when wired, else with `paceSource: "guard"` not `heldByReserve` and
no cooldown, else hold "no pace signal (P0 not live)"; (3) budget: `replaySpendSince(now-24h)` and `(now-7d)` under
caps that are both above 0; (4) `pickRotation`: fewest graded runs under the current harness, then the oldest last
run, then todo id, `entriesPerNight` of them; (5) `runBatch(cohort, { only, repeat: runsPerEntry })` with
`allowNext` = pace and budget again. Fire line: "golden batch <id>: N entries × 3 runs".

**Budget rule (chosen: a plain token cap).** The operator sets `nightTokens` and `weekTokens`. Reason: the
reported weekly share is global, so the engine cannot tell which part replay added, and turning a share into
tokens needs a window size (ADR-0090 §6). The spend journal books replay tokens exactly. The program plan's
first calibration (1% ≈ 60M tokens, plan §2 row 5, analysis only) suggests about 300M per week for 5%; the
operator picks the number. A run in progress is never cut; the cap is checked before each run.

## 10. Reports (tools/replay.ts and /replay report)

Per entry and harness: runs, passes, one-run rate, "3 of 3" (last 3 graded runs pass), median minutes, mean
interventions, tokens. Per harness and size: the same rates, tokens per verified order (all run tokens ÷ passing
runs, ADR-0108 §9), project-checks rate. `golden compare <cohort> <A> <B>` prints both columns, the change per size
and the comparison id; it refuses a harness without full coverage. `--json` everywhere; numbers are LTR isolates.

## 11. The change gate (step 1.4)

`.githooks/commit-msg` runs `bun --no-env-file tools/change-gate.ts msg "$1"` on the staged names, the staged diff
and the message. Watched surfaces live in the tracked `tools/change-gate/surfaces.json` (path globs, optional line
regexes): `standing-rules.ts`; `worker-profile.ts`, `model-resolver.ts`; `skill-set.ts`, `tool-skills.ts`, worker
tool lists; `context-policy.ts` and `workerContext` defaults in `src/config.ts`; SDK lines of `package.json`. A hit
needs one of: `Replay-Compare: <id>` in the message or in a staged `docs/adr/*.md` or `docs/superpowers/specs/*.md`;
`Replay-Exempt: removal` (each surface hunk only deletes); `Replay-Exempt: behind-knob <key>` (the staged
`docs/CONFIG.md` diff adds `<key>`); `Replay-Exempt: not-worker-behaviour: <reason, 20+ chars>`. `changeGate.mode`
`auto` blocks only when the ledger (read-only, plain `bun:sqlite`) shows a harness with full coverage of
`replay.golden.cohort`; then the id must parse and name two full-coverage harnesses. No baseline or no ledger: warn
(exit 0). A block exits 1 with the fix.

## 12. Knobs

| Name (`replay.golden.*` unless named) | Default | Meaning |
|---|---|---|
| `enabled`, `cohort`, `cron` | `false`, `"golden-v1"`, `"15 2 * * *"` | golden runs may start (with `replay.enabled`); the set; the loop trigger |
| `runsPerEntry`, `entriesPerNight` | `3`, `4` | runs per entry; rotation size |
| `nightTokens`, `weekTokens` | `0`, `0` | token caps from the spend journal; 0 = no golden run |
| `paceSource` | `"pace"` | `pace` (ADR-0113) or `guard` (window guard and cooldown) |
| `proofRuns`, `maxOverlayFiles`, `maxDiffLines` | `2`, `10`, `2000` | proof runs each side; overlay size cap; finder size cap |
| `projectChecks`, `allowUnnamedSymbols` | `true`, `false` | record project checks; accept hidden names absent from the order |
| `symbolPatterns` | Bun, TS and ESM missing-export and missing-module texts | regexes; group 1 = the name |
| `candidate`; `replay.candidates.<name>` | unset; `{}` | the loop's candidate patch; named patches over harness sections |
| `changeGate.mode` | `"auto"` | `auto` (warn until a baseline, then block), `warn`, `off` |

Timeouts reuse `verify.checkTimeoutMs` and the overlay `timeoutMs`; the store root is `verify.heldOut.root`.
## 13. Failure modes

- Overlay hash mismatch or missing file, setup failure in the grade checkout, spawn error or timeout: `unavailable`, never pass.
- Worker ends with no commit: `fail`, with `uncommitted` counted. Engine restart mid-run: the boot cut marks it `unavailable`; the sweep removes clones.
- Sealed clone cannot fetch: run `failed` "not started", no tokens. Budget or pace says no between runs: the batch ends; rotation continues next night.
- Policy changed since the build: the stored argv and the frozen base policy still apply. Change gate cannot read the ledger: warn in `auto`, never block.

## 14. Acceptance checks

- **G1** v31 upgrades a v30 database, rolls back on an injected error; old rows read as `recorded`. **G2** The builder
  rejects: no brief, customer todo, no test change, setup error, pass on base, flaky, unnamed symbols.
- **G3** Fixture repo: the change adds `export function f` and a test that imports it: proof = `missing_symbol`.
- **G4** The sealed clone has no remote, lacks the head object, and `git log --all` ends at the base. **G5** The
  governor denies Read, Grep, Glob and Bash words under a sealed root and allows the clone. **G6** History hits
  after the base time are dropped.
- **G7** `gradeRun`: pass; fail; tampered overlay, leak copy → `unavailable`; no commit → `fail`. **G8** Spend rows
  of a golden run carry its `replay_run_id`; `replaySpendSince` sums them.
- **G9** The gate holds on each off switch, zero caps, a spent cap and no pace signal; it fires with the right
  `only` list. **G10** Report numbers on a fixture. **G11** `compare` refuses partial coverage; its id parses.
- **G12** Change gate: a `standing-rules.ts` change with no trailer warns before a baseline and blocks after; each
  exemption passes only when its check holds. **G13** The finder groups by size; titles at most 60 characters.

## 15. Rollout

Operator: (1) accept the neo policy once `reproduce` is in `.neo/checks.json`; (2) read the 12-entry list once;
(3) set the token caps from D2; (4) reload (v31, sealed runs, loop, config readers are restart-gated); (5) `/loop
golden-replay on`, `live` after one observed fire. The lead runs `golden add` after the reload (it needs v31). The
first full coverage is the baseline; the change gate then blocks by itself. The commit-msg hook works without reload.

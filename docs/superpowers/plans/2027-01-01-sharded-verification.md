# Sharded Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut the wall time of Neo's required test check, and make a check that did not run every test file fail.

**Architecture:** One repository tool, `tools/test-shards.ts`, replaces the command of the `test` check in `.neo/checks.json`. It lists the test files, runs them in parallel `bun test` processes, and reads Bun's JUnit reports to prove that each file ran once. The engine (`src/engine/verify.ts`) does not change.

**Tech Stack:** Bun 1.3.11, TypeScript, `bun test --reporter=junit`. No new dependency.

**Spec:** GitHub issue #18. Related: #19 (ADR-0191), #20, ADR-0085, ADR-0113.

> Later change: `together` (one shared batch) became `alone` (one process for each file). See ADR-0192.

## What was measured (1 Jan 2027)

| Fact | Evidence |
|---|---|
| The `test` check is almost all of the time | 7 failed verifications in 30 days: test 17.1–19.4 min on five runs, 29.7 and 72.3 min on two; typecheck 0.7–3.4 min; install under 1 min |
| The suite mostly waits | Four shards together used about 1.3 CPU cores while other work loaded the host |
| A saved result would have been reused 0 times | 14 verifications in 30 days, 14 different commit and policy pairs |
| Today's check can pass without running all tests | A test that calls `process.exit(0)` ends `bun test` with exit 0 and no report. A file with no tests also gives exit 0 |
| Bun cannot split a suite | `bun test --help` has no shard option |

## Decisions

- **Do not store verification results on disk.** The ledger shows no case that it would have helped. The current in-memory cache stays. Look again if the ledger shows repeated inputs.
- **Do not add a dependency cache.** Install takes under one minute.
- **Do not add time limits or retries that turn a failure into a pass.** The engine already has `totalTimeoutMs`, `checkTimeoutMs` and `checkRetries`; the operator set "no limit by default" (6 Nov 2026).
- **Both SDKs get the same result,** because the engine runs the check, not the worker.

## Global Constraints

- No push, merge, reload or change to live config. Work on `feat/18-sharded-verification`.
- The required check still runs every file under `tests/`, with `--timeout 30000`.
- Exit 0 only when every file ran once, every shard exited 0 and no test failed. Any doubt is exit 1.
- `bunx tsc --noEmit` is clean and the full suite is green before a task is called done.
- Use `runCommand` (`src/engine/run-command.ts`) to start and stop processes. Do not write a second runner.

## Review Focus

1. A test file ends its process early: the check fails and names the shard's files that have no result (Task 1).
2. A test file has no tests, or fails while loading: the check fails and names it (Task 1).
3. The check is stopped in the middle: no `bun` or browser process stays alive (Task 2).
4. A test passes alone and fails in a shard: the check still fails, and says that it passed alone (Task 2).
5. A new test file is added and nobody edits a list: it runs (Task 1).

---

### Task 1: Inventory, split and proof

**Files:** Create `tools/test-shards.ts`, `tests/shards.json`. Test: `tests/test-shards.test.ts`.

**Interfaces — produces:**
- `interface ShardCfg { shards: number; together: string[] }` read from `tests/shards.json`; initial value `{ "shards": 4, "together": ["tests/*browser*.test.ts", "tests/*.e2e.test.ts"] }`.
- `listTests(root: string): string[]`: sorted paths under `tests/` that match Bun's test file names.
- `splitTests(files: string[], cfg: ShardCfg): string[][]`: files that match `together` share one shard; the others go round-robin over the rest.
- `checkCoverage(expected: string[], reports: Array<string | undefined>): { missing: string[]; repeated: string[]; unexpected: string[]; failed: string[] }`: `reports` are JUnit texts, `undefined` when a shard wrote none.

- [ ] **Step 1: Write the failing tests**

```ts
test("every file lands in exactly one shard, and a new file needs no list", () => {
  const files = ["tests/a.test.ts", "tests/b.test.ts", "tests/c-browser.test.ts", "tests/d.e2e.test.ts", "tests/new.test.ts"];
  const shards = splitTests(files, { shards: 3, together: ["tests/*browser*.test.ts", "tests/*.e2e.test.ts"] });
  expect(shards.flat().sort()).toEqual(files);
  expect(shards.filter((s) => s.some((f) => /browser|e2e/.test(f)))).toEqual([["tests/c-browser.test.ts", "tests/d.e2e.test.ts"]]);
});
test("more shards than files leaves no empty shard", () => {
  expect(splitTests(["tests/a.test.ts"], { shards: 4, together: [] })).toEqual([["tests/a.test.ts"]]);
});
test("a file without a result is missing; a shard without a report misses all its files", () => {
  const xml = '<testsuites><testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="1" failures="0"></testsuite></testsuites>';
  expect(checkCoverage(["tests/a.test.ts", "tests/b.test.ts"], [xml, undefined]).missing).toEqual(["tests/b.test.ts"]);
  expect(checkCoverage(["tests/a.test.ts"], [xml, xml]).repeated).toEqual(["tests/a.test.ts"]);
  expect(checkCoverage([], [xml]).unexpected).toEqual(["tests/a.test.ts"]);
});
test("a suite with failures is failed", () => {
  const xml = '<testsuites><testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="2" failures="1"></testsuite></testsuites>';
  expect(checkCoverage(["tests/a.test.ts"], [xml]).failed).toEqual(["tests/a.test.ts"]);
});
```

- [ ] **Step 2:** Run `bun test tests/test-shards.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the three functions and the config reader. An invalid `tests/shards.json` (not a whole number from 1 to 16, or a non-string glob) throws. Nested `<testsuite>` elements (from `describe`) count once, by `file`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Compare `listTests(".")` with the files that plain `bun test` names in one full run. Expected: the same set. Commit.

### Task 2: Run the shards

**Files:** Modify `tools/test-shards.ts`, `tests/test-shards.test.ts`.

**Interfaces — consumes:** Task 1. **Produces:** `runShards(o: { root: string; cfg: ShardCfg; signal?: AbortSignal; out: (line: string) => void }): Promise<number>` (the exit code), and the command `bun tools/test-shards.ts`.

- [ ] **Step 1: Write the failing tests.** Each makes a temporary project with small test files and asserts on the return value and the lines:
  - `"all pass"`: returns 0; the last line is `tests: 3 files, 3 ran, 0 failed`.
  - `"process.exit(0) in one test"`: returns 1; a line names that file as `no result`.
  - `"a file with no tests"` and `"a file that throws while loading"`: return 1 and name the file.
  - `"a failing test"`: returns 1, prints the failure text, runs that file once more alone and prints `failed again alone`.
  - `"a test that fails only on its first run"` (uses a marker file): returns 1 and prints `passed alone: check for shared state or load`.
  - `"abort"`: a test that starts `sleep 300` and waits; after abort the promise resolves to 1 and `process.kill(pid, 0)` on both processes throws.
- [ ] **Step 2:** Run them. Expected: FAIL, `runShards` is not exported.
- [ ] **Step 3:** Implement. One `runCommand` per shard: `bun test --timeout 30000 --only-failures --reporter=junit --reporter-outfile=<tmp>/<n>.xml ./<file>…`. Print only failures, one line per shard with its time, the ten slowest files and the last line. SIGTERM and SIGINT abort the signal. Remove the temporary folder at the end.
- [ ] **Step 4:** Run them. Expected: PASS. Run `bunx tsc --noEmit`. Expected: no output. Commit.

### Task 3: Measure, then decide

**Files:** Create `docs/adr/0192-sharded-test-check.md` (take the next free number).

- [ ] **Step 1:** On one commit, with no other suite or scan running, run `bun test --timeout 30000 --only-failures` and `bun tools/test-shards.ts` three times each, in turn. Record wall time, CPU time (`/usr/bin/time -v`), peak memory and the list of failed tests.
- [ ] **Step 2:** Set `shards` to the fastest of 3, 4 and 6 that has the same failed tests as the single run each time. Move a file to `together` only when a failure reproduces in a shard and not alone.
- [ ] **Step 3:** Decide. **Go** when the median wall time is at most 60% of the single run and no run has a failure that the single run does not have. **No-go** otherwise: keep the `bun test` command, keep the tool as the coverage check with `"shards": 1`, and record why.
- [ ] **Step 4:** Write the ADR with the table of results. Commit.

### Task 4: Make it the required check

**Files:** Modify `.neo/checks.json`, `docs/CONFIG.md`, `HANDOFF.md`. Test: `tests/test-shards.test.ts`.

- [ ] **Step 1: Write the failing test**

```ts
test("the required test check is the sharded runner, and its files are frozen with the policy", async () => {
  const c = await Bun.file(".neo/checks.json").json();
  expect(c.checks.find((x: { name: string }) => x.name === "test").run).toEqual(["bun", "tools/test-shards.ts"]);
  expect(c.dependsOn).toEqual(expect.arrayContaining(["tools/test-shards.ts", "tests/shards.json"]));
});
```

- [ ] **Step 2:** Run it. Expected: FAIL. Change `.neo/checks.json`. Keep the order install, typecheck, test, and keep `reproduce` as it is. Run it again. Expected: PASS.
- [ ] **Step 3:** Run one complete verification of the final commit: install, typecheck, sharded suite. Record the result and the commit in `HANDOFF.md`. Commit.
- [ ] **Step 4:** Ask the operator for the merge. The changed policy also needs the operator's acceptance in Neo before the engine uses it.

## Requirement check against #18

| Requirement | Where |
|---|---|
| Audit and reuse | Measurements and decisions above; the engine is unchanged |
| Stages | Existing: the worker's focused tests, `reproduce`, then the full check |
| Evidence reuse and invalidation | Existing in-memory cache, keyed by commit, policy and environment; no disk store (no measured use) |
| Parallel only after measurement | Task 3 |
| Exact inventory, fail closed | Tasks 1 and 2 |
| Limits, cancel, cleanup | Existing limits; Task 2 abort test |
| Diagnose alone, do not weaken | Task 2 |
| Compact output | Task 2 |
| Before and after comparison | Task 3 for time, CPU and result. Tokens per verified result are **not** covered: a shorter check does not change them by itself. That saving belongs to #19 and `briefs.waitRule` |

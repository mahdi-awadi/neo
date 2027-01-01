# One Heavy Check at a Time Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A deep security scan and a full test check never run at the same time on this host, and no check is skipped for it.

**Architecture:** One host lock file, taken with `flock`, by the deep paths of `tools/security/scan.sh` and by `tools/test-shards.ts`. A job that finds it taken says so and waits. The lock only sets the order. It never changes what runs or what a result means.

**Tech Stack:** bash, `flock` (already used by `scan.sh` for the Go analysis), Bun.

**Spec:** GitHub issue #20. Builds on #18 (`tools/test-shards.ts`).

## What exists already (checked 1 Jan 2027)

| Requirement of #20 | State |
|---|---|
| Scan depth follows risk; sensitive or unknown goes deep | `tools/security/scope.ts`; a failed classifier runs deep |
| Secrets and changed code always scanned | quick runs semgrep on changed files and gitleaks on the range |
| Dependency change | a manifest or lock file goes deep |
| Periodic full scan | loop `security-sweep` |
| Unsupported classifier | the installed kit had no `scope`; updated 1 Jan 2027. Nothing reports the next outdated kit |
| Heavy jobs do not overlap | only Go analyses lock each other; verifications are one at a time; a scan and a test check can overlap |

## Global Constraints

- A wait never turns into a skip, a pass or a failure. After the wait limit the job runs anyway and says so.
- The quick scan, the file scan and the commit scan never wait: a commit must stay fast.
- A job inside a job that holds the lock must not wait for it (the test check runs the scanner's own tests; the push scan runs `testCmd`).
- Both SDKs get this, because the lock is in the commands and not in a hook.
- No change to `host.json`, `.security/baseline.json` or which findings block.

## Review Focus

- The holder is killed: the lock must be free at once. A scanner that lives on keeps it (it is still heavy); a server left by `testCmd` does not.
- A test clears the environment and calls `scan.sh full`: it must not wait for its own parent.
- `flock` is missing: the job runs, with a warning.
- The lock file cannot be opened (another user owns it): the job runs, with a warning.

### Task 1: The lock in the scanner

**Files:** `tools/security/lib.sh`, `tools/security/scan.sh`, `tests/security-heavy-lock.test.ts`.

**Produces:** `sec_heavy_lock` in `lib.sh`. Lock path: `NEO_HEAVY_LOCK`, default `/tmp/neo-heavy-check.lock`. Wait limit in seconds: `NEO_HEAVY_WAIT_SEC`, default 3600. `NEO_HEAVY_HELD=1` is exported while it is held.

- [ ] **Step 1:** Failing tests: a deep push scan waits while another process holds the lock and prints `waiting for another heavy check`; it runs after release; after the limit it runs and prints `running anyway`; `quick`, `file` and `staged` do not wait; with `NEO_HEAVY_HELD=1` it does not wait; the exit code and findings are the same with and without a wait.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement; call it at the start of the deep push path, `full` and `baseline`.
- [ ] **Step 4:** Run them and every `tests/security-*.test.ts`. Expected: PASS. Commit.

### Task 2: The lock in the test check

**Files:** `tools/test-shards.ts`, `tests/test-shards.test.ts`.

- [ ] **Step 1:** Failing tests on the real command: it waits for a held lock, runs after release, runs anyway after the limit, and a stop while it waits ends it with exit 1.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement with the same names and the same default values as Task 1.
- [ ] **Step 4:** Run them. Expected: PASS. Commit.

### Task 3: Say when the installed kit is old

**Files:** `tools/security/install.ts`, `tests/security-install.test.ts`.

- [ ] **Step 1:** Failing test: `install.ts --check` exits 1 and lists the files that differ from the repo, exits 0 when they match, and writes nothing.
- [ ] **Step 2–4:** Implement, run, commit. Add the command to the nightly `security-sweep` prompt only if the operator accepts the loop change.

### Task 4: Evidence and ADR

- [ ] Run the sample of 40 test files alone, beside a deep scan, and with the lock. Record times and failures.
- [ ] Write the ADR, with the audit table above. Run the full check.

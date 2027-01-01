# 0193 · One heavy check at a time on a host

2027-01-01 · GitHub issue #20 · extends ADRs 0024, 0051 and 0066 · number 0192 is kept for the test check of #18

Issue #20 asks for scans that match the risk of a change, and for no heavy scan beside a heavy test run. An audit
showed that the first part existed already. Worker #2387 had a full test run and scans on the host together: two runs
failed on different tests, and two of the three files that failed last passed alone. That fits contention but does not prove it.

## What existed

| Requirement | State before this record |
|---|---|
| Depth follows risk | `tools/security/scope.ts`: manifests, infrastructure, migrations, secrets, sensitive paths and risky added lines go deep |
| Unknown or unavailable classifier | deep, and it says so |
| Changed code and secrets | always scanned, also in the quick scan |
| Dependencies | a manifest or lock file change goes deep |
| Full scan on a schedule | loop `security-sweep` |
| Record | a report file per scan in `.security/reports/` |
| Heavy jobs do not overlap | missing: only two Go analyses waited for each other |
| An old installed kit is noticed | missing: this host's kit had no `scope` command, so small changes went deep |

## Decision

1. The deep push scan, `full`, `baseline` and the full test check (`tools/test-shards.ts`) take one `flock` lock. The
   second one says that it waits. The file, commit and quick scans never wait.
2. The lock only sets the order. After `NEO_HEAVY_WAIT_SEC` (default one hour), or with no usable lock, the check runs
   anyway and says so. A wait is never a skip, a pass or a failure.
3. `NEO_HEAVY_HELD=1` goes to everything inside a check, so a check never waits for its own parent.
4. A scanner that outlives a killed scan keeps the lock, because it is still heavy. A server that a project's `testCmd`
   leaves behind does not.
5. `install.ts --check` names the kit files that differ from the repo. It changes nothing. The kit still does not update
   itself: an install changes every session on the host, so the operator decides.

The lock is in the commands and not in a hook, so Claude and Codex workers get the same behaviour.

## Not done

- **Scan results are not reused.** A wrong reuse would hide a finding, and no measurement shows repeated deep scans of
  the same commit.
- **A plain `bun test` takes no lock.** Neo's own gate runs that command until the operator accepts the new check of #18.

## Measured

39 ordinary test files in one process, and a `full` scan of this repo (2027-01-01):

| Run | Tests | Scan |
|---|---:|---:|
| Alone | 27.9 and 26.3 s | 180 s |
| At the same time, no lock | 27.0 s | 186 s |
| With the lock | 23.7 s | 198 s, with the wait |

All tests passed in each run. **This sample shows no gain from the lock:** the scan did not slow the tests. The sample is
small: one test process, and the scan had no merged Semgrep rules in this checkout, so it did less work than an installed
kit. The complete test check beside a complete scan was not measured. The lock stays as a guard for that case. If it
makes people wait without a gain, set `NEO_HEAVY_WAIT_SEC=0` or remove it.

## Consequences

- A heavy check can start up to an hour late. A `checkTimeoutMs` or `totalTimeoutMs` above 0 counts that wait.
- The scan side works only after the kit is installed again on the host.

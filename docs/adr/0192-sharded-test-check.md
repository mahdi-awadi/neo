# ADR-0192: The complete test check runs in separate processes, in memory

Date: 2027-01-01 · GitHub #18 · Status: built on a branch. `.neo/checks.json` does not use it yet; that is the operator's decision.

## Decision

`bun tools/test-shards.ts` runs every file under `tests/` once and proves it from Bun's reports (any doubt is exit 1).
Settings: `tests/shards.json`.

- **`lanes`: 3.** One lane stays free of the long files while other files wait.
- **`alone`:** each browser file gets its own process. In a shared process each browser test started one more Bun and one
  more Chromium (`tests/browser-process.ts`). The longest files come first. A file that is not listed still runs.
- **`memoryTmp`:** temp files go to `/dev/shm` when it and the host have 4 GB free, else to the disk, and the run says so.
  A run removes its folder, and the folder of a run that was killed.
- **Browser:** the tests use Playwright's headless build of the same Chromium version. The full build paints at screen speed,
  which made the pages wait. `NEO_TEST_BROWSER=full` uses the full build, for example before a release.
- **Database:** each test process migrates one ledger and copies its schema (`tests/fast-ledger.ts`).

## Measured (shared host, 8 virtual cores that give about 4)

| Complete run, all files passed | Wall | CPU |
|---|---:|---:|
| Before: 2 lanes, all browser files in one batch | 1175 s | 1413 s |
| After: 3 lanes, in an ordinary shell | 490 s | 744 s |
| After: 3 lanes, in a control group of its own | 281 and 290 s | 813 and 817 s |

Compare 1175 s with 490 s: both ran in an ordinary shell. In its own control group the check does not share its part of the
CPU with the other work in the session. The time inside Neo's own service was not measured.

Peak memory after, temp files included: 1.8 GB. It was not measured before.

## Limits

- A complete run in a few seconds is not possible here: 750 to 820 s of CPU on about 4 cores is more than 3 minutes.
- There is no quick partial check. One small test file already loads 97 source files, so a choice by imports saves little.
  A choice by executed lines needs its own design and a proof with planted defects.

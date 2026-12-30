# Portfolio queue replay

From the Neo checkout, with its pinned Bun dependencies installed, run

```sh
bun --no-env-file test ./tests/portfolio-benchmark.test.ts
bun --no-env-file tools/bench/portfolio/index.ts /path/to/results git
bun --no-env-file tools/bench/portfolio/index.ts /path/to/results folder
```

Use a private output parent outside the checkout. If omitted, the system temporary
directory is used. The command creates a unique results directory. It needs local Git
history containing `073dcf6e` and a working `tar`. It never checks out a branch.

## What runs

The driver extracts the original engine with `git archive` and copies the current engine,
including uncommitted and untracked source files, into a second temporary tree. Both use
the same benchmark code and installed dependencies. Run from a stable checkout on a quiet
host. Keep any changes to the source tree for reproducing a working-tree result. The
report records SHA-256 digests of each snapshot and the installed checkout's lockfile.

Each arm gets a fresh Bun process, empty home, temporary project folders and in-memory
SQLite ledger. The normal main queue and dispatch run against a scripted worker via the
same injection point as the queue tests. There are no provider requests, external
approvals, Git worktrees or service connections. The default `git` mode initializes
each repo locally with one fixed commit, no remotes and no allowed network protocols.
It checks for a clean worktree and unchanged HEAD after the measured interval.
The `folder` control exercises non-repository discovery in empty directories.
Compare these separately. Progress timers, external summaries and verification are off.

The workload is a preloaded burst of 100 jobs for each of five seeds, at 1, 3 and 10
projects. A separate 24-job warm-up precedes each measured burst. Before the first
pump all jobs go through queue admission while the project queues are paused, including
normal sizing and provenance. Admission is outside the timer. P01 receives roughly
half the jobs on the 10-project workload. Its first job waits on a decision until at
least half the jobs have finished. Each project allows one writer, with at most ten
workers in all. The driver releases each active wave in seeded order without sleeping.
It waits for a real start in each eligible project before finishing the wave.
Before checking approval or selecting the next wave, it waits for the queue's
completion callback for every job just released. This accounts for a project's
last job while its SDK run has settled and the queue is still recording its result.
Both arms use the same completion and start conditions and the same wait deadline.
A missing callback or missed start fails the run at its timeout.
The original runs first on odd seeds, the candidate on even seeds.

## Interpreting the report

Each run produces 30 raw JSON files, `report.json` and a summary table in `report.md`.
Match fixtures by their input
hashes. The trace hashes cover the raw bytes including the final newline. Each arm and
size pools 500 jobs for nearest-rank percentiles. All reported durations are actual
monotonic milliseconds, independent of Neo's internal instrumentation.

| Field | Measurement |
| --- | --- |
| `readyMs` | Time from the later of approval release or the previous same-project completion callback to the scripted worker start. Initial slots are ready at the first queue pump. |
| `backlogMs` | Time from the initial pump to start, including time waiting behind other jobs, excluding that job's own approval wait. |
| `approvalMs` | Sum of elapsed waits for the held decision across the five seeds. |
| `elapsedMs` | Sum of elapsed times from each initial pump until completion of the last wave. |
| `cpuMs` | Sum of measured Bun process CPU times, excluding Git subprocess CPU. |
| `peakRssKiB` | Maximum process high-water memory across seeds on Linux, including initialization and warm-up. |
| `missing`, `unstarted` | Missing starts or final completions, and the subset without a start. All expected jobs must reach ledger status `done`. |
| `starved` | Projects available at the beginning but still without a worker at the first job completion. |
| `duplicates`, `violations` | Extra starts and timing violations, including overlapping writers and premature starts. |

Exit code 1 indicates a failed comparison or harness error. The gate requires complete
and clean runs at every size, and candidate 10-project ready p90 at or below the
original. The ratio is original divided by candidate for positive p90 observations only.
A small change in either direction can reflect host load. Check individual seeds.
This measures local scheduling under a synthetic burst. No inference about provider
speed, verification quality, real delivery time or subscription savings follows.

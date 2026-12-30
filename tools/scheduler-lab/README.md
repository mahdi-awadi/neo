# Scheduler lab

This Linux-only experiment has no connection to the Neo daemon, no live worker
launcher, and no option to read a project, a Neo data path or a database URL.
Keep [ADR 0133](../../docs/adr/0133-keep-a-single-scheduler.md) with the results.

## Reproduce

Use a quiet local host with Go 1.26, a C compiler for the race detector, Bash,
GNU timeout, Docker Compose v2 with local bind mounts and the checkout's Bun dependencies.
The initial build may fetch the pinned Go module and PostgreSQL image. To run
offline, cache those first. Use a private output directory outside the checkout.

```sh
cd tools/scheduler-lab
go version
go run ./cmd/neo-control validate < fixtures/success.ndjson
go run ./cmd/neo-control validate < fixtures/cancelled.ndjson
work=$(mktemp -d)
./run.sh > "$work/scheduler.json"
```

The runner creates a randomly named Compose project with a dedicated volume
and Unix socket under a private temporary directory. PostgreSQL accepts local
connections there without a password. The container has no network, mapped
port or checkout mount. The script removes only this project and its own
volume on exit. If the host dies, identify the exact project name in stderr
before removing any leftover container or volume. Never point these commands
at a shared database. The lab role owns its disposable instance.

The runner verifies dependencies, runs `go vet` and the local Bun checks, builds the CLI, then seeds
schema v1 and streams a custom dump through `pg_restore` into a second empty
database in the same disposable instance. Both databases roll forward to v4
twice. The queue and outbox hash must match the original at each step. It runs
`go test -race -count=1 ./...` against that real database before the replay.
The crash tests kill child processes before claim, after claim, after intent
and after a simulated effect. A missing receipt stays blocked. An additional
12 child processes die just before or after both ownership transfers at 1,
3 and 10 projects. Reconnect refuses to inherit a different owner's authority.

## Read the report

* `snapshot` records a synthetic in-memory Neo ledger exported through a strict
  projection. Its source IDs and cursor survive import. Waiting on an open
  decision becomes held for approval. Retry times use microseconds in the
  resulting rows. Unrecognized waits and active work are rejected. Full
  snapshot import runs twice. A separate scrambled import must roll back.
* `portfolios` reuses [N12](../bench/portfolio/README.md) generated inputs,
  queue harness and safety scoring. Each cohort has five measured 100-job
  bursts and a fresh 24-job warmup per process. The first arm rotates by seed.
  A temporary file-backed SQLite ledger under a disposable home is used for
  this comparison. The standard N12 command retains its in-memory default.
* Both arms compute SHA-256 of the same ASCII string
  `job-v1:<id>:<project>:<rank>` for each job. Bun routes the scripted response
  through Neo's normal completion callback. Go computes it in the shadow loop
  and stores it with its leased update. A sample ends only after reading back
  the committed result and status. The controller checks every digest, order
  within each project, name, job ID, hold, writer and event count. No prompts,
  SDK launches or external calls are included.
* `readyToDoneMs` starts when the previous writer for the same project finished
  or the job was released, whichever is later. Initially free slots are ready
  at the first queue pump. `releasedToDoneMs` includes the wait behind the
  project's other jobs. Both exclude admission, setup and that job's own
  approval wait. The first P01 job is parked until a wave ends with at least
  half of the jobs complete. An early approval invalidates the run.
* `p90Comparison` uses nearest-rank percentiles across 500 jobs per cohort and
  arm. A ratio above 1 means Bun's p90 took longer. Mismatched per-project
  order, divergent outputs or safety violations suppress the comparison and
  fail the command. Malformed traces also stop the run. `perSeed` records
  individual percentiles and trace hashes. `readyMs` and `backlogMs` remain
  diagnostic only, ending at different dispatch stages.
* The restart arm drops and reopens its PostgreSQL client at a wave boundary
  after one third of jobs complete. `reconnectMs` reports that cost. Abrupt
  process death is tested separately. CPU, RSS and jobs per second count the
  replay process. Go CPU and RSS exclude the database. PostgreSQL proportional
  set size is sampled separately and can miss peaks. Check
  `pgResource.limitsVisible` before relying on container resource caps.
* `reversal` records the ownership drill in a disposable PostgreSQL instance.
  `Writers` is one for an active authority and zero while frozen. Receipts are
  simulated in separate database transactions. For `reverseProjection`, Bun
  validates the frozen checkpoint and final delta against their recorded
  SHA-256 values, checks the history and loads a new paused, in-memory SQLite
  ledger. Replaying the final delta a second time must change zero tasks and
  leave every receipt unique. This verification happens after the drill. The
  copy cannot dispatch, unlock production, or recover arbitrary real projects.

Timing comparisons are limited to the scripted workload. Go omits real
policy evaluation and provider adapters. SQLite WAL and PostgreSQL use their
respective defaults on different storage paths. Extra database costs, real
output quality and human waiting time remain unmeasured. A passing report
cannot authorize a scheduler change.


### Exercise bounds and memory samples

Each synthetic subprocess has a four-minute deadline, including result read-back.
Set `NEO_LAB_TIMEOUT_MS` to an integer from 1 to 600000 before running `run.sh`
to change this per-exercise limit. The report records `timeoutMs`. The bound
covers the subprocess group and leaves five seconds for termination. A timeout
fails the rehearsal. It never relaxes parity or migration checks.

The memory sampler discards a reading when a backend exits before its PSS can
be read. Check `pgResource.discardedSamples` alongside `samples`. An empty
sample set gives a null peak. A sampled peak can miss short spikes.

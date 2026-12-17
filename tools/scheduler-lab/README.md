# Scheduler lab

This Linux-only experiment has no connection to the Neo daemon, no live worker
launcher, and no option to read a project, a Neo data path or a database URL.
Keep [ADR 0133](../../docs/adr/0133-keep-a-single-scheduler.md) with the results.

## Reproduce

Use a quiet local host with Go 1.26, a C compiler for the race detector, Bash,
Docker Compose v2 with local bind mounts and the checkout's Bun dependencies.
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

The runner verifies dependencies, runs `go vet`, builds the CLI, then seeds
schema v1 and streams a custom dump through `pg_restore` into a second empty
database in the same disposable instance. Both databases roll forward to v3
twice. The queue and outbox hash must match the original at each step. It runs
`go test -race -count=1 ./...` against that real database before the replay.
The crash test kills its own child test process before claim, after claim,
after intent and after a simulated effect. A missing receipt stays blocked.

## Read the report

* `snapshot` records a synthetic in-memory Neo ledger exported through a strict
  projection. Its source IDs and cursor survive import. Waiting on an open
  decision becomes held for approval. Retry times use microseconds in the
  resulting rows. Unrecognized waits and active work are rejected. Full
  snapshot import runs twice. A separate scrambled import must roll back.
* `portfolios` reuses [N12](../bench/portfolio/README.md) fixtures and scoring.
  Each cohort has five measured 100-job bursts with a separate 24-job warmup
  per process. The Bun arm runs first with temporary non-repository folders and
  scripted workers. Go reserves up to ten eligible projects per transaction.
  The restart arm drops and reopens the database client at a wave boundary
  after one third of jobs finish. Process death during work is tested separately.
* `readyMs` and `backlogMs` are nearest-rank percentiles across 500 jobs.
  Bun records scripted worker start. Go records a committed lease, with zero
  secondary worker launches. The paths do different work. Neither includes a
  real SDK. Compare quality and order before interpreting latency. `differences`
  records mismatches in the order of decisions within each project. Independent
  checkouts can start in any order. `clean` tests the N12 safety counters only.
* `cpuMs` and `elapsedMs` are percentiles across five measured bursts. RSS
  includes process warmup. Go process metrics exclude PostgreSQL. Database
  proportional set size is sampled separately and may miss short spikes.
  Check `pgResource.limitsVisible` before relying on the Compose resource caps.
* `reversal` shows two simulated scheduler identities sharing a single authority
  row. `Writers` counts enabled authorities, either zero when frozen or one.
  Receipt counts refer to a separate transaction in the disposable database.
  No Neo process receives a lease. A successful report cannot authorize a pilot.

The proof contains hashes, synthetic IDs, aggregate measurements and test names.
It does not require any account, prompt, token, project file or external effect.

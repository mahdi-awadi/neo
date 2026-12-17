# 0133 · Keep a single scheduler and measure the alternative in isolation

## Decision

Keep Bun and the existing SQLite ledger as the sole scheduler for every project.
There is no production bridge, second daemon, migration of live state or change
in concurrency. The Go and PostgreSQL [lab](../../tools/scheduler-lab/README.md)
is an offline experiment on generated work. An operator decision based on a
real pilot (N16) is still absent. No real project has moved.

## Why this boundary

The current path runs through `todo-queue.ts`, `ledger.ts`, `dispatch.ts` and
`session-runner.ts`. Time behind a writer, operator decision, quota or
verification can dominate time from a free writer slot to worker start.
`queue-timing.ts` records phases without granting authority. Use those phases
on approved workloads to locate the largest wait. The portfolio benchmark
isolates the queue with a warm process, fake worker and no provider time.
Its folder control omits repository work, including Git preflight. Even a
zero-cost lease cannot remove time spent waiting for a person or a provider.

| Choice | What it provides | Cost or remaining risk |
| --- | --- | --- |
| Existing Bun and SQLite | One local authority, existing policies, SDK adapters and recovery path | Local write serialization and synchronous work |
| Go supervisor, PostgreSQL, isolated TS adapters | Transactional leases, independent process lifetime, shared ownership fence | Another database to operate and restore, worker isolation and policy parity still required |
| Add Temporal | Durable orchestration and workflow history | Additional service, workflow version management and replay constraints. Remote effects still require idempotency and reconciliation |

Keep the existing runtime unless representative end-to-end traces justify the
extra moving parts. No new paid service. The lab targets one local database
with one CPU, 384 MiB and 80 processes. Its Go replay uses two logical CPUs
and a 128 MiB Go memory target. This is a soft GC setting. Inspect measured
process memory and actual cgroups before any shared-host use.

## Contract and threat model

* Project identifiers represent canonical, distinct checkouts in this fixture.
  A real supervisor would need to resolve aliases, nested roots and worktrees
  before acquiring the lock. A project string supplied by an adapter cannot
  grant access. No live checkout, secret, provider identity or host control
  socket is given to any lab worker.
* In PostgreSQL a run has one scheduler owner and generation. A mutation locks
  and verifies both. Requests deduplicate by run and key. Reusing a key with a
  different project, hold or retry limit fails. Claims lock projects in least
  recently served order, then reserve the first eligible job per project.
  A unique index permits at most one running, executing or unresolved writer.
  Claims expire by the database clock. Completion checks the current project,
  worker, generation and lease epoch.
* Outbox v1 records run, monotonically increasing sequence, key, project,
  state, epoch, reason and recording time in the same transaction. Deduplicate
  by run and sequence. A checkpoint locks the authority against concurrent
  writers and hashes the ordered projection. Reject unknown versions, stale
  cursors, changed content and mismatched row or event reductions. Consumers
  must check their prior cursor. Sequences need not be gapless.
* Policy can park work for approval, pause, capability, budget, quota,
  dependency, workspace, recovery, verification or handoff. Only the matching
  hold can be released. Unknown holds fail closed. The lab models one hold
  at a time. Existing Neo policy remains responsible for evaluating all gates
  before any live dispatch. The snapshot importer accepts only a synthetic
  queued job, an open approval, a scheduled retry or a cancellation. Active
  work and unknown waits require intervention.
* [Worker v1](../../contracts/worker.ts) uses compact NDJSON. A start fixes
  job, project, epoch, provider, subscription billing and permitted capabilities
  from read, test and write. Every frame increments the sequence. Progress
  reports started or checking. Tool calls carry a unique call ID. Cancel only
  permits a cancelled result. Otherwise a single ok or failed result ends
  the stream. Reject malformed or truncated input, duplicate keys and calls,
  changed identity, extra fields, billing changes and ungranted capabilities.
  Frames carry no prompts, tokens or free-form errors. Validation grants no
  filesystem or tool access. Provider checks in ADR 0130 remain mandatory.
* A synthetic dev grant is hashed, short-lived and bound to one project,
  lease, key and generation. Consumption and execution intent commit together.
  There is no production grant. A real write would also need a sealed input
  revision, current approval of the exact operation, independent sandbox
  review and a verifiable receipt from the target.
* A failure before execution can retry after its delay up to the attempt
  limit. An exhausted job fails. Cancelling before an intent ends the job.
  Cancellation or expiration after intent freezes that project's writer in
  reconciliation. A crash after an effect can leave the acknowledgment
  missing. Confirm only a matching durable receipt. With no receipt keep the
  job blocked, even if the worker probably died before sending the request.
  The simulated recipient records one receipt per key in a separate transaction.
  External systems without this behavior remain unproven.

## SQLite storage audit

The Bun build tested here reports SQLite 3.51.2. Keep the current concurrency.
Before any increase, pin and test a fixed build. The reference pin is
[SQLite 3.51.3](https://www.sqlite.org/releaselog/3_51_3.html), with the
WAL-reset fix and source ID
`2026-03-13 10:38:09 737ae4a34738ffa0c3ff7f9bb18df914dd1cad163f28fd6b6e114a344fe6d618`.
Verify the loaded source ID in Bun itself. An installed SQLite command-line
tool does not establish which library the running ledger uses.

## Local evidence

The [runner](../../tools/scheduler-lab/run.sh) uses PostgreSQL 17.12,
Go 1.26.12 and Bun 1.3.11 on Linux for this observation. It tests real
transactions and process death with synthetic identities, an in-memory
SQLite source, fake approvals and synthetic receipts. Each arm replays
five seeds of 100 jobs per cohort. Jobs arrive together. The first P01
job waits until half of all jobs finish. The Go restart arm drops the
database connection pool after a third of the jobs complete.

| Projects | Bun p90 ready, ms | Go p90 ready, ms | Go after reconnect p90 ready, ms |
| ---: | ---: | ---: | ---: |
| 1 | 5.19 | 1.97 | 2.50 |
| 3 | 10.71 | 3.36 | 5.03 |
| 10 | 23.52 | 7.86 | 9.37 |

Per-project dispatch order, including the approval position, matched across
all three arms. There were no missing jobs, duplicate starts, early starts,
overlapping writers or first-wave starvation. The shadow arm produced zero
secondary dispatches. The independent SQLite snapshot projection preserved
four source IDs, the approval, retry timestamp, cancelled attempt and cursor.

Go replay RSS reached 9,176 KiB. PostgreSQL proportional set size reached
36,370 KiB across 152 samples. Sampling can miss peaks. The container saw a
shared cgroup with 32 GiB, four CPUs and no process limit. This host did
not demonstrate the requested per-container caps. Treat resource isolation
as unverified. Go CPU figures exclude the database.

Bun includes normal dispatch through scripted worker start. Go stops at
the committed lease. The test omits provider launch, repository checks
on real Git projects, operator latency and output quality. These durations
cannot establish a product speedup or justify a pilot switch.

## Reversal and recovery

A disposable drill exercises two owner identities sharing one PostgreSQL
authority. It checkpoints, drains and freezes the first owner, copies the
final ordered state, and verifies its digest before incrementing the
generation. Reopen the connection just before and after transfer to check
authority discovery. A stale owner cannot submit. On the way back, freeze
both sides around a partial effect. Block reversal until reconciliation,
refresh the checkpoint, then transfer back once. A missing backup check
or approval must refuse the transfer. Flags in the lab are simulated facts.
The SQL backup test separately restores a v1 dump in a new database and
checks the projection before and after applying v2 and v3 twice.

All 18 top-level Go tests passed with race detection, including the four
child-process kill points. The three reversals completed 3, 9 and 30 jobs
and recorded 1, 3 and 10 distinct simulated receipts respectively. The
observed writer count was 1 → 0 → 1 → 0 → 0 → 1 in each cohort.
No unresolved effect remained after reversal. The raw JSON report includes
UTC timestamps, cursor positions and snapshot hashes for each checkpoint.

This is a shared-database protocol rehearsal. Moving authority between a
live SQLite process and a separate PostgreSQL database would require a
common external fence, a reviewed translation of all policies and a
tested reverse import. None is enabled. No real pilot cohort was selected
and no rollback monitoring window has begun.

To abandon the experiment, tear down its isolated Compose project and
discard the copy. Leave the existing daemon as the only owner. For a real
incident, stop intake, drain writers and reconcile outstanding receipts
before resuming. Verify the actual ledger recovery point under the
[backup runbook](../backup.md). Defaults cover history only. A future
pilot needs a verified ledger backup, agreed scope and monitoring window,
explicit authority for each cohort, and the [release policy](../release-policy.md).
Freeze both sides on first drift and retain one owner after recovery.

# 0133 · Keep a single scheduler and measure the alternative in isolation

## Decision

Keep Bun and the existing SQLite ledger as the sole scheduler for every project.
There is no production bridge, second daemon, migration of live state or change
in concurrency. The Go and PostgreSQL [lab](../../tools/scheduler-lab/README.md)
is an offline experiment on generated work. An operator decision based on a
real pilot (N16) is still absent. No real project has moved.

## Runtime choice on 2026-12-18

Retain Bun, SQLite and the TypeScript Claude and Codex adapters. The Neo daemon owns scheduling and the operator owns recovery. Park further Go and PostgreSQL migration work pending evidence from N16. The scripted replay shows that the adapters can complete, cancel and refuse invalid grants in separate offline containers. Live SDK process isolation would also need to preserve the approval callbacks, tool permissions, billing route, conversation identity and recovery behavior. Do not attach the replay harness to live orders.

On restart, the daemon recovers saved sessions and reconciles interrupted tasks. Preserve manual pauses and investigate ambiguous side effects before retrying. A previous order may already have written to a checkout. For ledger failure, stop intake and follow the [backup runbook](../backup.md) with a verified ledger recovery point. Rehearse a separate restore and compare queued work before authorizing any replacement. The [local operations guide](../solo-operations.md) describes the read-only health and timing checks.

Two changes reduce work in the existing process. Git discovery now uses the bounded asynchronous command runner for the Claude index fingerprint and Codex metadata paths. Codex skips the index it cannot query. Queue transitions restore due retries or answered tasks in one transaction, preserving lane order and writing only changed positions. The timing report separates missing and inconsistent records from completed, verified work. Queue time alone cannot establish scheduler CPU cost or human savings.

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
Go 1.26.12 and Bun 1.3.11 on Linux. Report version 2 supersedes the
lease-to-worker timing comparison. Both arms now process the same scripted
request, persist a job-specific SHA-256 result and read it back with the
terminal state before stopping the job clock. Every digest is independently
checked against the input. Bun uses a fresh SQLite WAL file. PostgreSQL
commits on a disposable Docker volume. The initial source snapshot and the
reverse projection use separate in-memory ledgers outside the timer.

Each cohort runs five seeds of 100 preloaded jobs. The first arm rotates by
seed. A separate 24-job burst warms each process. The first P01 job waits
until a whole wave has finished with at least half the jobs complete.
The reconnect arm drops its database connection pool after a third of the
jobs finish. The cost of reconnecting is included. A reconnect cannot
silently adopt a new owner or generation.

### Time from writer availability to committed result

Values are nearest-rank p90 in milliseconds across 500 jobs per arm. The
start is the later of the previous same-project completion and approval
release. Initially free slots become available at the first queue pump.

| Projects | Bun | Go | Go with reconnect |
| ---: | ---: | ---: | ---: |
| 1 | 97.93 | 12.92 | 9.87 |
| 3 | 71.03 | 8.15 | 9.61 |
| 10 | 167.53 | 17.88 | 17.92 |

### Time from release to committed result

The same clock now includes time behind earlier jobs in the same project.
This p90, also in milliseconds, excludes the job's own wait for approval.
Admission and fixture setup are outside both measurements.

| Projects | Bun | Go | Go with reconnect |
| ---: | ---: | ---: | ---: |
| 1 | 5094.84 | 654.90 | 580.32 |
| 3 | 3197.41 | 796.54 | 527.53 |
| 10 | 2563.89 | 190.46 | 191.79 |

These are observations from the final integrated run at 2026-12-17T17:19:23.562Z.
The shared host was also running unrelated checks. Earlier in development,
the same completion measurement at ten projects returned
478.92 ms for Bun, 35.29 ms for Go and 29.90 ms for Go with reconnect.
Use the per-seed results to assess variability. The timing ratios apply
only to these scripted jobs.

All 4,500 scripted jobs produced the expected stored result. Per-project
dispatch order, including the approval position, matched. No jobs were
missing, started twice, started early, overlapped a writer or missed the
first available wave. There were zero secondary dispatches. The independent
SQLite snapshot projection preserved four source IDs, approval, retry
timestamp, cancellation and cursor.

Go replay RSS reached 9,312 KiB. PostgreSQL proportional set size reached
37,710 KiB across 425 samples. Sampling can miss peaks. The container saw a
shared cgroup with 32 GiB, four CPUs and no process limit. Per-container
limits remain unverified. Go CPU figures exclude the database.

The completion boundary is the same. The work leading to it differs. Bun
runs the normal project queue and dispatch code against empty folders and
a scripted worker. Go uses batched lease decisions and an in-process
scripted response without equivalent dispatch, policy and SDK machinery.
Different storage paths can affect synchronization costs. No real model
latency, repository checks, human waiting, output quality or host costs
were measured. Keep the existing single scheduler.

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
checks the projection before and after applying v2 through v4 twice. The
v4 migration adds the result digest used by the replay.

All 21 top-level Go tests passed with race detection. Four worker death
windows and twelve additional child process deaths cover the queue and
both sides of transfer and reversal for each cohort. The three reversals
completed 3, 9 and 30 jobs and recorded 1, 3 and 10 distinct simulated
receipts respectively. The observed writer count was 1 → 0 → 1 → 0 → 0 → 1 in each cohort.
No unresolved effect remained after reversal. The raw JSON report includes
UTC timestamps, cursor positions and snapshot hashes for each checkpoint.

After the PostgreSQL drill, a fresh Bun ledger per cohort reconstructs the
frozen, reconciled checkpoint. The verifier checks the earlier snapshot
hash, the unchanged history prefix, identities, attempts, state transitions,
cursor and receipt count. Applying the terminal delta moves the remaining
1, 3 and 10 jobs to done. A repeated delta changes zero jobs. All 42 jobs
are represented with 14 receipt markers. Each copy stays paused and
disconnected from dispatch.

The two scheduler identities share one PostgreSQL authority. The SQLite
projection is retrospective and limited to the drill's synthetic states.
Moving authority between a live SQLite process and a separate PostgreSQL
database would require a common external fence, a reviewed translation
of all policies and a verified pre-switch restore of all live fields. No
real pilot cohort was selected and no rollback monitoring window has begun.

To abandon the experiment, tear down its isolated Compose project and
discard the copy. Leave the existing daemon as the only owner. For a real
incident, stop intake, drain writers and reconcile outstanding receipts
before resuming. Verify the actual ledger recovery point under the
[backup runbook](../backup.md). Defaults cover history only. A future
pilot needs a verified ledger backup, agreed scope and monitoring window,
explicit authority for each cohort, and the [release policy](../release-policy.md).
Freeze both sides on first drift and retain one owner after recovery.

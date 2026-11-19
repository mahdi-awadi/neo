# R2: Technology to make the engine hard to wedge (19 Nov 2026)

Labels: **V** = verified today (URL or probe), **VC** = vendor claim, **NV** = not verified, **J** = my judgement.
Probes ran in the scratchpad only (`.../scratchpad/v3/probe`). fast-check 4.10.3 was unpacked from the npm tarball into the
scratchpad (`.../scratchpad/v3/dl`), not installed in `/home/neo`. Host: Bun 1.3.11, systemd 257, SQLite in bun:sqlite 3.51.2,
no Java.

## 1. Model-based and property-based testing (fast-check)

| Item | Finding | Label |
|---|---|---|
| Version, licence | fast-check 4.10.3, MIT, one dependency `pure-rand` | V registry.npmjs.org/fast-check/latest |
| Model-based API | `fc.commands(cmds, {size, replayPath})` + `fc.modelRun` (sync), `fc.asyncModelRun`, `fc.scheduledModelRun` (async + interleavings). Each command has `check(model)`, `run(model, real)`, `toString()`. Failing scenarios shrink; `replayPath` + `seed` + `path` replays the minimal case | V fast-check.dev/docs/advanced/model-based-testing |
| Interleavings | `fc.scheduler()`: `schedule`, `scheduleFunction`, `waitFor`, `waitIdle`, `waitNext`; `waitOne`/`waitAll` deprecated since 4.2.0. Fake timers are combined through a custom `act` (doc example uses Jest timers) | V fast-check.dev/docs/advanced/race-conditions |
| Runs under `bun test` | Yes on 1.3.11: a queue model with `fc.commands`+`fc.modelRun` (seed 42, 200 runs) and an `fc.scheduler` property both passed | V local probe |

Fit (J): model the queue admission as `model = {claims, ledgerRows, children}` and the real system as the engine with an
in-memory SQLite. Add fault commands: `Crash` (drop all in-memory state, keep the DB), `Reload` (drain path), `ChildExit`,
`ApprovalTimeout`, `ClockJump`. After each command assert the invariants (for example: every in-memory claim has a ledger
row in a claiming state, and no ledger row stays "running" without a live claim after recovery). This directly targets the
"in-memory claim vs ledger row after restart" class of bug. Effort: 2-4 days for the first model.

## 2. Quint and other specification tools

| Tool | Version, licence | Checking | Fit for ~15 states x 10 hold conditions | Label |
|---|---|---|---|---|
| Quint | 0.33.1 (28 Oct 2026), Apache-2.0, npm `@informalsystems/quint`, Node >= 18 | `quint run` random simulation (Rust evaluator is the default since 0.31), `quint test`, `quint verify` via Apalache 0.62.4 (needs Java 21) or `--backend=tlc` (0.31+) | Good: TypeScript-like syntax; simulation needs no Java | V github.com/informalsystems/quint/releases, npm |
| TLA+ (TLC) | tools v1.8.0 tagged 19 Nov 2026, MIT | Exhaustive explicit-state; this size is small for TLC | Good, steeper syntax | V GitHub API tlaplus/tlaplus |
| Apalache | v0.63.0 (10 Nov 2026), Apache-2.0 | Symbolic (SMT), bounded | Good; also Quint's verify backend | V GitHub API |
| P | NuGet `P` 3.1.0, MIT | State machines + systematic testing of message interleavings in C# | Good model of machines, but a .NET toolchain | V api.nuget.org, GitHub licence |
| Alloy 6 | v6.2.0 (Jan 2025); repo says code is MIT, Apache-2.0 "not valid yet" | Bounded relational + temporal (Alloy 6) | Fine for structure, weaker for long traces | V GitHub, LICENSE head |

Model-based testing with Quint: `quint run spec.qnt --mbt --n-traces=N --out-itf=traces/out.itf.json` writes ITF traces. Each
state carries `mbt::actionTaken` and `mbt::nondetPicks`; a driver replays the action names against the real code and compares
state (V quint.sh/docs/model-based-testing). ITF = Informal Trace Format (Apalache ADR-015); ints are `{"#bigint":"n"}`, plus
`#tup`, `#set`, `#map` (V apalache-mc ADR-015). The only official connector is Rust (`quint-connect`); Go, C++ and Java users
parse ITF themselves. No TypeScript connector is documented (V same page). So for Neo the driver is hand-written: about 150
lines to decode ITF and dispatch actions (J).

Effort (J): Quint spec of the admission machine 2-3 days; ITF replay driver 1-2 days; TLA+ similar but harder to read for one
operator; P and Alloy add a second toolchain. Quint simulation runs without Java; `quint verify` needs Java 21, absent on host.

## 3. Deterministic simulation testing (DST)

Practice from primary docs:
- FoundationDB: the whole cluster runs in one single-threaded process; simulated clock, disk (including full disk) and network;
  faults at network, machine and datacentre level ("swizzle-clogging"); runs replay exactly (V apple.github.io/foundationdb/testing.html).
- TigerBeetle VOPR: production code with clock, network and disk stubbed; deterministic from seed + commit hash; injects packet
  drop/reorder, partitions, disk read/write corruption; "One minute of VOPR time is equivalent to days of real-world testing"
  (V github.com/tigerbeetle/tigerbeetle docs/internals/vopr.md).
- Antithesis: runs the whole system in a deterministic environment (deterministic hypervisor), injects partitions and node
  kills, explores a branching "multiverse", properties are assertions in the harness; pricing not public (VC antithesis.com docs).

What DST needs in Bun (J unless marked):
- One seam for time, randomness, IDs and child processes: pass a `Clock`, `Rng` and `ProcessHost` into the engine; never read
  `Date.now()`, `Math.random()` or `crypto.randomUUID()` directly in the state machine. Bun has no seedable `Math.random` (NV).
- Fake clock: on 1.3.11 `jest.useFakeTimers()`, `advanceTimersByTime`, `runAllTimers`, `getTimerCount` and `setSystemTime` exist;
  `Date.now()` and `performance.now()` both moved 60000 ms after `advanceTimersByTime(60000)`. No `*Async` variants and no
  `vi.setSystemTime` on 1.3.11 (V local probe). Newest docs (Bun 1.4.5) add `advanceTimersByTimeAsync`, `runAllTimersAsync`,
  tick mode; `setImmediate`, `nextTick`, `queueMicrotask` are not faked by default; `node:timers` exports stay real (V bun.com/docs/test/time).
- In-memory SQLite: `new Database(":memory:")` works; Neo's `openSqlite` skips WAL for `:memory:` (V src/engine/sqlite.ts:12).
- Pitfalls: real I/O (fetch, fs watchers, Telegram) escapes the scheduler; microtask order differs from timer order; a
  `setTimeout` captured before `useFakeTimers()` stays real; a fake child process must model EOF, partial lines, late exit and
  exit-before-stdout-drain; SQLite `:memory:` hides WAL and busy behaviour, so keep one file-backed two-connection test (J).
- Cheapest useful step: run the fast-check model (Q1) on a fake `ProcessHost` and fake clock; the seed is the replay key (J).

## 4. Restart without cutting running children

Facts:
- Today: `Type=simple`, `KillMode=mixed`, `TimeoutStopSec=infinity`, `Restart=always` (V `systemctl cat neo.service`).
- `KillMode=mixed`: SIGTERM to the main process; remaining cgroup processes get SIGKILL after the main exits or after the
  timeout (V freedesktop systemd.kill). A restart job is a stop + start, so every child dies.
- fd store: `FileDescriptorStoreMax=` (v219), `FDSTORE=1` (v219), `FDNAME=` (v233), `FileDescriptorStorePreserve=` (v254,
  default `restart`); stored fds return on the next start after any socket fds, at fd 3+, named via `LISTEN_FDNAMES`
  ("stored" when unnamed) (V systemd.service, sd_notify, sd_listen_fds man pages). The store keeps fds, not processes.
- `MAINPID=` (v233) changes the main PID; `NotifyAccess=main|exec|all`; `Type=notify-reload` + `RELOADING=1` + `MONOTONIC_USEC=`
  (v253) (V systemd.service, sd_notify). `systemd-notify` from a child needs a `NotifyAccess` that accepts that PID and may be
  mis-attributed if it exits early, unless it waits (default) (V systemd-notify man page).
- Claude Agent SDK 0.3.328: the protocol state per child lives in the host's `Query` object. `query()` has `resume`,
  `resumeSessionAt`, `forkSession`, and `spawnClaudeCodeProcess` (custom spawn returning `{stdin, stdout, kill, on('exit')}`)
  (V node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:2266-2280, 2646-2656, 10354). I found no API to attach a new `Query`
  to an already running CLI process; "multi-client (remote) sessions" are mentioned (sdk.d.ts:1900, 1921) but not as a local
  re-attach path (NV that it is usable).

| Option | Works with stdio pipes + KillMode=mixed? | Why | Label |
|---|---|---|---|
| (a) blue/green in one unit (new gen sends `MAINPID=`, old exits) | Only as a reload without a stop job; then children survive, but the new gen must inherit the pipe fds AND rebuild SDK `Query` state it cannot rebuild | No SDK attach API; pending canUseTool requests are lost | V facts above, J verdict |
| (b) long-lived runner owns the children | Yes, if the runner runs in its own unit (for example `systemd-run --unit=neo-run-<id>`) so engine restarts do not touch it, and the runner hosts the SDK `query()` itself, journals events to SQLite/file, and asks the engine for approvals over a socket or table | Only design where in-flight work survives | J |
| (c) fd store keeps the pipes | No, alone. `mixed` kills the children on restart; the store would hold pipes to dead processes. Same SDK-state problem as (a) | V kill + fd store docs, J |
| (d) accept the restart, resume exactly | Yes, today. Child dies; ledger records the cut; resume with `resume: sessionId` (+ `resumeSessionAt`) from the persisted transcript; in-flight tool calls must be idempotent or re-checked | V SDK options, J |

Bun and sd_notify (V local probe against a python AF_UNIX datagram listener):
- `node:dgram` cannot open a unix datagram socket ("Valid types are: udp").
- `bun:ffi` `dlopen("libsystemd.so.0")` + `sd_notify(0,"READY=1")` returned 1 and the message arrived; `sd_pid_notify_with_fds`
  sent `FDSTORE=1` with 1 fd attached. bun:ffi is documented "experimental ... Do not rely on it in production" (V bun.com/docs/runtime/ffi).
- `Bun.spawn(["systemd-notify","--fd=3","FDSTORE=1"], {stdio:[...,fd]})` delivered 1 fd (needs `NotifyAccess=all` or `exec` in a unit).
- Receiving stored fds: `Bun.file(3).text()` read an inherited fd 3; `Bun.spawn` passes extra fds via a 4th+ `stdio` entry (V probe).
Recommendation (J): (d) now, with exact resume; (b) later only if mid-turn survival is worth a second process type.

## 5. Durable-execution engines from Bun on one host

| Engine | Version, licence | Runtime deps | Bun | Fit for order lifecycle + long children + human waits | Label |
|---|---|---|---|---|---|
| Temporal TS SDK | `@temporalio/worker` 1.26.0, MIT; server v1.32.2 | Temporal server + DB; worker pulls webpack, swc, grpc-js | Not supported: "officially supported on Node 20, 22, and 24", other runtimes untested. Third-party `@proompteng/temporal-bun-sdk` 0.11.5 MIT exists | Strong model (signals, timers), heavy ops for one host | V sdk-typescript README, npm |
| Restate | SDK `@restatedev/restate-sdk` 1.18.4 MIT; server v1.8.1, BSL 1.1 (no public Restate platform service) | `restate-server` process | "NodeJS >= v22 or Bun" | Awakeables fit approvals; adds a server; storage engine NV | V docs.restate.dev, LICENSE |
| DBOS Transact TS | `@dbos-inc/dbos-sdk` 5.6.0, MIT | Postgres ("built on top of Postgres") | Not mentioned | `recv/send/setEvent` fit approvals; no SQLite in TS (SQLite is documented for Python/Go only) | V README, npm deps |
| Inngest self-hosted | SDK `inngest` 4.26.2 Apache-2.0; server v1.53.0, SSPL-1.0 with Apache-2.0 future licence | `inngest start` single binary; SQLite + in-memory Redis by default | Not mentioned | HTTP push model into the app; SSPL | V inngest.com/docs/self-hosting, LICENSE.md |
| Vercel Workflow DevKit | `workflow` 5.7.0, Apache-2.0; `@workflow/world-local` 5.5.0 | Local World = one SQLite `world.db` via `bun:sqlite` | Yes for the Local World | Local World "designed for development, not production"; in-memory queue lost on restart (re-enqueues runs) | V workflow-sdk.dev local-world |
| OpenWorkflow | `openworkflow` 0.11.0, Apache-2.0, Node >= 22.22 | Postgres or SQLite backend (`@openworkflow/backend-sqlite` 0.6.3) | README shows `bunx` init | Young (0.x); SQLite maturity NV | V npm, partly NV |
| Absurd | `absurd-sdk` 0.5.1, Apache-2.0 | Postgres only | NV | Postgres only | V npm readme |
| reflow-ts | 0.11.0, MIT | SQLite step checkpoints | NV | Young, single maintainer NV | V npm, rest NV |

Recommendation (J): do not adopt an engine. None is both production-grade and SQLite-native on Bun: Temporal is Node-only and
heavy; Restate is BSL and adds a server; DBOS is Postgres; Inngest is SSPL; Workflow's SQLite world says "not production".
The wedges came from two sources of truth (memory claims vs ledger). Fix that directly: write the order lifecycle as ONE
explicit persisted state machine in SQLite: a `states x events` transition table, one `transition(orderId, event, expectState)`
function inside `BEGIN IMMEDIATE`, an append-only event row per transition, in-memory claims rebuilt only from the table at
boot (never trusted across a restart), and every hold condition stored as a column with an owner and an expiry. Test it with
Q1 (fast-check model + crash commands) and optionally a Quint spec (Q2). Effort 1-2 weeks; risk: a migration of live orders.

## 6. Two processes on one SQLite WAL database (bun:sqlite)

| Caveat | Source | Label |
|---|---|---|
| All processes must be on the same host; WAL does not work on a network filesystem | sqlite.org/wal.html | V |
| Checkpoint starvation: a checkpoint cannot reset the WAL while any reader is open; the WAL can grow without bound; need "reader gaps" or manual `wal_checkpoint(RESTART|TRUNCATE)`; auto-checkpoint at 1000 pages | sqlite.org/wal.html | V |
| `SQLITE_BUSY_SNAPSHOT`: a read transaction that later writes fails if another connection wrote in between | sqlite.org/rescode.html | V |
| Use `BEGIN IMMEDIATE` for read-then-write; `BEGIN IMMEDIATE` itself may return SQLITE_BUSY | sqlite.org/lang_transaction.html | V |
| `busy_timeout` installs a sleeping busy handler; one handler per connection | sqlite.org/c3ref/busy_timeout.html | V |
| bun:sqlite default `busy_timeout` = 0 | local probe `PRAGMA busy_timeout` | V |
| bun:sqlite `db.transaction(fn)()` uses plain `BEGIN` (= DEFERRED); `.immediate()`, `.exclusive()`, `.deferred()` exist; docs recommend WAL + `synchronous=NORMAL` | bun.com/docs/runtime/sqlite, probe | V |
| Neo sets `busy_timeout` 5000 and WAL in `openSqlite` | src/engine/sqlite.ts:7-13 | V |
| Rough grep: about 104 `.transaction(` call sites in `src`, 1 `.immediate()` (history/store.ts:898) | grep | V (count rough) |
| Whether the busy handler is skipped for BUSY_SNAPSHOT | - | NV |
Action (J): make the lifecycle transaction `.immediate()`; a second process (runner, CLI tool) must also set busy_timeout;
run a periodic `wal_checkpoint(TRUNCATE)` and alert on WAL size; keep long reads short.

## 7. `bun test`: 1.3.11 vs newest (1.4.5, released 19 Nov 2026)

| Feature | 1.3.11 | 1.4.5 | Label |
|---|---|---|---|
| `--randomize`, `--seed` | yes | yes | V help / Arguments.rs |
| `--retry=N`, per-test `{retry}` | yes | yes | V |
| `--rerun-each=N` | yes | yes | V |
| `--only-failures` | display filter only ("Only display test failures"), not a rerun | same | V |
| `--concurrent`, `--max-concurrency` (20) | yes | yes | V |
| `--bail` | yes | yes | V |
| `--changed[=ref]` (git changed files, reverse import graph, vitest-compatible) | no | yes | V bun-v1.4.5 src/runtime/cli/Arguments.rs:633, ChangedFilesFilter.rs |
| `--isolate`, `--parallel[=N]` (implies isolate), `--no-isolate`, `--shard=i/n` | no (`--parallel` in 1.3.11 is for `bun run`) | yes | V Arguments.rs:636-651; 1.3.11 tag Arguments.zig |
Proven designs (V bazel.build command-line reference): Bazel `--cache_test_results=auto` reruns a test only when the test or
its dependencies change; `--flaky_test_attempts=N` retries and marks tests that needed more than one attempt as FLAKY.
Neo design (J): key = sha256(test file + transitive import closure contents + bun version + lockfile hash + relevant env +
seed); store only passes; never cache a test that touches the network/clock seam unfaked. Flaky = fails then passes on
`--retry`; record per-test pass/fail history in a table and quarantine on a threshold. On 1.4.5 `--changed` gives the
selection for free; on 1.3.11 build the import graph with `Bun.Transpiler.scanImports` (NV).

## 8. Release layout for the daemon

Pattern (V capistranorb.com structure page): `releases/<id>/` (immutable), `current -> releases/<id>` symlink, `shared/`
(config, data, logs linked in), `repo/`. Atomic switch: create `current.new` then `rename(2)` it over `current`
(`mv -T current.new current`); rename replaces atomically (V man7 rename(2), mv(1) `-T`). `ln -sfn` is not a single rename (J).
systemd pieces (V freedesktop systemd.service / systemd.unit):
- `ExecStartPre=` checks (config, schema, `bun build --target=bun` dry run); may not start long-running processes.
- `ExecCondition=` (v243): exit 1-254 skips start without failing the unit.
- `Type=notify` + `READY=1` only after self-check (DB open, migrations current, port bound); `ExecStartPost=` can run a probe.
- `WatchdogSec=` + `WATCHDOG=1` from the event loop; a missed ping = failure, SIGABRT (`WatchdogSignal=`). From Bun: bun:ffi
  `sd_notify` (experimental) or `systemd-notify` with `NotifyAccess=all` (Q4 probe).
- `OnFailure=` a rollback unit that points `current` at the previous release and restarts; `StartLimitBurst=` stops loops.
- `WorkingDirectory=/srv/neo/current`, `ExecStart=bun run current/src/daemon.ts`; `dev` stays the build source, and a release
  is `git worktree add`/`git archive` of a commit + `bun install --frozen-lockfile` (J).
Note (J): this also gives ADR-0054 "done means live" a file-system truth: `readlink current` = running commit.

## Not verified
- Restate server storage engine and single-binary claim; Antithesis pricing; FoundationDB "buggify" (not on the page read).
- Busy-handler behaviour on SQLITE_BUSY_SNAPSHOT; seedable `Math.random` in Bun; `Bun.Transpiler.scanImports` for closures.
- fd store survival across a manual `systemctl restart` (doc says kept unless unit goes inactive/failed); sd_notify probes ran
  against a test socket, not systemd itself (no restarts allowed).
- OpenWorkflow SQLite maturity; reflow-ts and Absurd Bun support; P language core release cadence (NuGet 3.1.0 only).
- Usability of SDK "multi-client (remote) sessions" as a re-attach path.

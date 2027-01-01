# Current publication authority — 2026-11-03

All earlier publication/deploy permissions and release instructions below are historical, not current
authority. Fresh explicit operator approval is required for publication and CI/CD everywhere, including
eticket-v3; local edits/tests/commits only in this task. See `docs/release-policy.md` and ADR-0081.
Do not push, trigger/retry workflows, publish artifacts, deploy or alter remote CI configuration on the
strength of an old handoff or automatic main-release workflow. Preserve work and safe migration handling.

## Faster complete test check and one heavy check at a time (GitHub #18, #20) · 2027-01-01

Merged into local `dev`, not live until the next reload (ADR-0054). No push, no CI/CD; both issues are still open.
- `bun tools/test-shards.ts` runs every test file and proves it: 1175 s before, 490 s now in an ordinary shell (ADR-0192).
- A deep scan and that check wait for each other. A small measurement showed no gain from it (ADR-0193).
- Operator decisions: use the new check in `.neo/checks.json`; install the security kit again (`install.ts --check` shows
  the difference). Until then Neo's gate runs the old command and the installed scans do not wait.
- `bun tools/test-shards.ts --quick` runs only the tests that use the changed lines: 23 to 44 s for two changes (ADR-0194).
  Run `--record` now and then to refresh its map. It does not replace the complete check before a merge.

## One wait per batch (GitHub #19) · 2027-01-01

Built on `dev` (`c2f54189`), not live until the next reload (ADR-0054). No push, no CI/CD; #19 is still open.
- A Claude worker's wait that repeats a wait of its own batch is refused before it starts (ADR-0191).
- Open for #19: Codex has no hook for this, and polling across turns stays until the operator decides on
  `briefs.waitRule: "per-provider"` (ADR-0055 asks for live wake probes and the golden-set comparison first).

## Activity feed auto-scroll (GitHub #17) · 2027-01-01

Built on `dev`, not live until the next reload (ADR-0054). No push, no CI/CD; #17 is still open on GitHub.
- The feed follows new visible rows only at the bottom; above it, the reading position and the new-item count stay.
  A filter change reopens at the bottom, also when the new filter shows no rows. Real-browser cases:
  `tests/console-activity-scroll.e2e.test.ts`. Bounded window: ADR-0014 note.
- The Telegram plan-state catalogue test now expects `reconciliation`, `reconciliation-blocked` and
  `verification-blocked` (the operator ordered this change to a check file).
- Not tested on real iOS Safari. Above the 2x window cap the reading position can drift without browser anchoring.

## Waiting card with no button · 2026-12-30

Todo #2343. Built on `dev` (`3ead584e`), not live until the next reload (ADR-0054). No push, no CI/CD.
- Cause: a plan card hidden from the "needs you" strip still showed on the Queue tab under "Waiting on someone",
  and that row had no button. Each waiting row now opens its item sheet.
- The stuck card (`#8bf97936`, adminli plan 7008) was closed as Drop in the ledger on the operator's order. The
  plan file stays in adminli (`docs/plans/iraq-platform-2026-12-17.md`); it was not archived.

## Fewer easy orders moved to BIG · 2026-12-29

Live: the 30 Dec 07:17 `/reload` booted `2e47cc8`, which includes the "session" correction (`65e3f17c`).
ADR-0174 amends ADR-0072. No CI/CD.
- Cause: the size guard matched money/auth/secrets words in any file's name (tests, screens, translations).
- Fix: `sizes.guard.noWords` (tests, views/styles, translation catalogues) meet rules by path and file name only;
  `infrastructure/` counts as deploy at the root only. A source file with "session" in its name still counts as
  auth (agent-session files too); tests and screens do not. Backend money/auth code, migrations, `.env`,
  compose/CI and prod commands still move to BIG.
- A prod `ssh` command moves an order to BIG, even to read. This is decided: after two builds failed review, the
  operator chose "Keep asking for approval" (2026-12-30, card `388b791f`; ADR-0175). No work is open on it. Do not
  apply the stash.

## "database is locked" in ledger transactions · 2026-12-25

neo #2276. Merged into `dev` on 25 Dec with the operator's approval (`f2f15503`), not live until the next restart
(ADR-0054). No push, no CI/CD.
- Cause (reproduced on a scratch database): a deferred transaction that reads and then writes fails at once when
  another connection writes; `busy_timeout` does not apply.
- Fix: every writing transaction in `ledger.ts` takes the write lock at its start (`writeTx`); read-only handles
  and the pure read `workspaceFacts` stay deferred. Use `writeTx`, not `db.transaction`, for new ones.
- Not verified: which writer collided in the live fault of 00:02:04Z.
- Other stores (`history/store.ts`, `connection-store.ts`) use the same deferred pattern; not checked or changed.
- Already red on `dev`: 2 tests in `tests/token-diet-searcher.test.ts` expect `claude-haiku-5-5`, get `haiku`.

## Stuck and unexplained task stops · 2026-12-23

ADR-0167, neo #2261, plan `docs/superpowers/plans/2026-12-23-stuck-tasks.md`. Built on `dev`, not live until the
next restart (ADR-0054). No push, no CI/CD.
- An operator stop ends as `stopped`, not `failed`: no retry, no attention item, no queue pause.
- Every queue wait names its holder, its state and what ends it. The `todo_wait` card can stop what holds it.
- A silent command that uses no CPU in front of a queued todo is stopped after `queueHungHolderMs` (60 min;
  `0` = alert only). Remote, database and migration work is only alerted.
- A finished session that cannot be measured is replaced instead of holding the queue.
- Recorded result: 1882 tests in 70 files passed and `tsc` was clean; the full suite was not run. The deep scan
  had no new blocking finding in the files of this work (see the plan's Result section).

## Open: Codex-to-Claude fallback picks Opus · found 2026-12-24

Not fixed; a code change is needed. `governedClaudeModel` (`src/engine/model-resolver.ts`) keeps only ids that
start with `claude-`. Since `488ed991` the tiers are bare aliases, so `sonnet` and `haiku` fall back to `opus`
on a run that asks for Codex and is routed to Claude. Reproduced by calling the function. The commit is in the
running build (boot head `8a5754b2`).

## Stale plan-approval block and SDK 0.3.356 · 2026-12-23

`1ec59890` (neo #2188), built on `dev`, not live until the next restart: the plan-approval block is released when the plan is answered on any surface, so a
queued build no longer waits on a parked session. Blocks that the running build already holds stay until it
restarts.
`8a5754b2`: Claude Agent SDK 0.3.328 → 0.3.356. Live: the running daemon started on 23 Dec at 06:21:59 UTC, after it.

## False "Approve & build" prompt after a reload · 2026-12-23

Note #1464, todo #2239. Local commit, live since the 23 Dec 06:21:59 UTC start of the daemon. No push, no CI/CD.
Cause (checked in the ledger): at 07:24 the `/reload` closed the idle neo session, and the run end in `pipeline.ts`
posted the session's last turn text again as a `result` line. That text was the 05:35 "press Approve & build" line;
the plan (#7752) was approved at 05:53. Every session end repeats its last answer this way (at least 26 cases in the
ledger since 22 Dec; most within minutes, so nobody saw them; waselni 1072 min). Fix: the run end skips the
repeat when the run already showed that text and the run succeeded; a failed run and a new summary still post.
The aqela #2232 alert was true: the todo had waited 113 min (held by the stuck wait loop) and started 35 s after
the screenshot, which closed the alert. No code change for it. Side effect: such a run end no longer writes a
`result` row, which `lastResultLineAt` reads for the follow-up correction window (`corrections.followUpWindowMs`, default 0 = off).

## Wait-loop guard · 2026-12-23

ADR-0166, plan `docs/superpowers/plans/2026-12-23-background-wait-loop-guard.md`. Live since the 23 Dec
06:21:59 UTC start of the daemon. No push, no CI/CD. Cause (aqela, 22 Dec): a helper ran a backgrounded
`until grep -qE "passed|failed|error" <task>.output; do sleep 3; done` on a task that had already ended (its log
said `FAILED`, lowercase pattern). It ran 22.5 h. `bgWaitCeilingMs` is `0` by your order, `tool_control` read
only foreground calls, the stall monitor counts any live background task as life, and the watchdog only alerts.
Fix: the engine stops a polling-only shell loop when every task log it names has ended (`toolControl.waitLoopEndedGraceMs`,
60 s) or when it has polled `toolControl.waitLoopMaxMs` (2 h); `0` = off. Real work is never bounded.
`tool_control` and `/stop` now also see background calls. Event `wait_loop_stopped`. Open follow-ups: a governor
deny at loop start; a worker asking for plan approval with no card (23 Dec screenshot).

## Build label confirms "latest" · 2026-12-21

Local commits `0f1913cd` (UI) and `26b4be61` (state), ADR-0056 amendment. Built on `dev`, not live until
the next restart (ADR-0054). No push, no CI/CD. The console label under the logo now adds `latest`
(current), `behind +N` or nothing (unknown: not checked yet, or git unreadable). One git computation
(`restartReport`), no second read. On a phone the label sits inside the menu drawer. Evidence:
`.neo/evidence/b4457cfe/` and `36279761/` (`bun tools/console-demo/capture-build.ts`). Fix 600f5200: `latest` is never `current` when the boot commit is gone from the repo.

## Interactive startup · 2026-12-19

Local commit `276f7f09`, ADR 0145. No restart or publication. The running ledger remains v35.
Engine startup will migrate to v36 with a backup. Until then use compatible tooling for live
reads. Leave active work intact. At 21:58 UTC #2146 was running and #2138 was queued.
The 21:05 Mirshad warning coincided with a helper command that returned successfully at 21:18.

On a private copy of the same ledger, median times over 11 measured reads before and after the
indexes were 76.9 → 0.21 ms for recent orders, 13.8 → 0.09 ms for a resume lookup and 122.9 →
51.0 ms for a dashboard snapshot with a spend book and empty registry. The copy migrated with
backup in 6.1 s. Chromium with a simulated two-second dashboard delay reached a clickable
composer in 2.56 → 0.57 s median over three loads each. These local samples do not measure
production throughput, network time, queue capacity or model latency.

After authorized activation, compare queue_timing and the new dispatch_start durations by
project and SDK. Check cold launches for extra file searches when indexing exceeds 150 ms.
Measure input readiness and actual first worker activity separately. No production 10× claim.

TypeScript passed. Targeted runs covered 1,840 passing cases across 120 files after reruns.
One combined browser run lost Chromium and timed out. Stopped the obsolete test runner after
covering the affected and remaining files separately. No single full-suite run on this revision.
The commit scan flagged a medium regex warning by the existing Git HEAD read in codebase-memory.ts.
No high or critical findings.

## Recurring production failures · 2026-12-19

Local changes from the 48-hour review ending at 21:07 UTC. The running service still uses the
earlier build. No restart, queue edits, publication or CI. At 21:37 UTC #2138 remained queued with
zero attempts and #2146 was running. Preserve active work and manual pauses.

- `8ae96693` (ADR 0141) handles an expired resume target when the legacy session has a verified,
  complete operator history. Check for one durable handoff and a fresh launch on the next eligible
  admission. Missing or ambiguous evidence still holds the task.
- `d2a32015` (ADR 0142) gives interactive history search priority and slows background catch-up
  during host pressure. Compare search fallbacks, pass duration and backlog together after activation.
  A slower remote service and heavy builds can still contribute to latency.
- `97401292` (ADR 0143) shares command evidence between dispatch and the watchdog. A live process
  shows presence only. Compare fault states separately from long-turn notices in older records.
- `28cf9b4e` (ADR 0144) recognizes the Git state behind 43 of 52 scan errors. Both readers passed
  a read-only check on the affected checkout. Other Git failures still need their own evidence.
- `d76b3451` keeps ordinary SDK calls blocked in tests and isolates the local argv recorder.
  `cb922239` fixes interleaved writes from concurrent fake Docker calls in routing tests.

TypeScript and 12/12 local MVP groups passed. Across 696 files, 10,311 cases passed after
targeted reruns. Three initial batches had failures. The Chromium cases passed again in the
MVP suite and the recorder tests passed after the fixture changes. This was a batched run over
the work, with no single full run on the final revision. The 18 skips comprise 11 live probes,
six deployment cases and one networkless MCP case whose pinned local image was absent.
No context replay comparison ran. The history scanner reported an existing medium regex warning
in `history/index.ts`. No new high or critical findings.

## Storage verification, indexing and test isolation · 2026-12-19

The 03:41 UTC scheduled history snapshot succeeded after the earlier low-space event. A private copy passed a restore drill, including the stricter checks in `7dbbfe3f`. The copy was removed. This covers history only. The scheduled weekly drill remains separate. Commit `310e2e98` records a failed cleanup before spawning and limits unexpected diagnostic output.

The daemon was running `5e767fb0`. All 13 recorded history passes sampled since startup reported full coverage. The median duration was 12.526 seconds. Eight requests to the local sign-in page overlapped an 11.654-second pass. All returned HTTP 200 and the slowest took 2.81 seconds. This does not isolate a cause or measure authenticated pages. Commit `230e7423` yields between steps and adds `stepMs` to existing pass events. After the next authorized activation, compare request timings with those steps. Preserve running tasks and manual pauses.

**Test isolation incident.** Four synthetic workspace decision answers launched real Claude sessions during testing. The four processes were stopped. Their transcripts recorded 26 distinct request IDs and 9,927 output tokens. Billing impact is unknown. Commit `bd2c9c9f` supplies the fake worker and checks the stale answer cannot launch another. Commit `bfc1bf1e` blocks default Claude and Codex calls in the Bun test process unless live probes are enabled. Keep the live flags unset and use disposable homes. The preload cannot isolate unrelated subprocesses.

The root, web and mobile typechecks passed, as did 12/12 MVP groups. The single-process suite timed out in two console browser cases. Both passed in isolation and again with the SDK guard. The remaining 209 top-level test files passed in six batches. Across runs, 10,294 distinct cases passed, including the opt-in local change-set and networkless MCP checks. The six deployment harness and eleven live probe cases stayed disabled. The final guarded run passed 122/122 focused tests. No single full run on the final revision. No restart, push, deployment or CI run.

## Operations and verification reports · 2026-12-19

`45ca47b9` adds [read-only activity](docs/solo-operations.md) alongside queue depth. A running task can have a long gap in order events while child processes still exist. Review live state before any maintenance. A manual pause or open plan requires an operator decision. Do not treat either as permission to resume or approve.

`e7cc202c` distinguishes tasks with no recorded verdict from explicit unreported verdicts and failures in [metrics](docs/metrics.md). Retries count once. Dispatch success alone cannot establish developer time savings or cash savings.

The two changes passed 74 focused tests and both typechecks. The full Solo run passed 37/37 groups across 39 active tickets. Five migration tickets remain parked. No production restart, live backup write, approval, cancellation, publication or CI run. Check the latest scheduled backup result and the prerequisites below before activation.

## Production checks and local fixes · 2026-12-18 19:55 UTC

Neo is already in production. The Solo pilot measures matched comparisons separately. Production activity alone cannot establish developer time savings, verified solves or invoice savings.

- `b82e0f41` restricts the daemon-owned data directory at startup and checks snapshot and restore results. Review [storage prerequisites](docs/adr/0139-private-storage-and-backup-validation.md) before activation. A temporary drill does not clear a production alert. Confirm the next scheduled snapshot and its restore result.
- `9b9e03b4` adds [history schema v4](docs/adr/0140-history-vector-membership.md). A v3 copy migrated with all stored vectors byte-identical. Allow space for the migration copy and measure console latency during an indexing pass after any authorized restart.
- Both typechecks, 51 focused tests and 12/12 MVP groups passed. The history suite first caught an incomplete mock snapshot receipt. With a realistic receipt, 393/393 history tests passed. The MVP run began before the history change. The full Solo suite was not rerun. The commit scans reported three existing medium findings in backup error handling and UUID v5 point IDs. No high or critical findings and no baseline change.

Live checks used aggregate data and unauthenticated local requests. Temporary snapshot and migration copies were removed. The active databases, permissions, backup directory, queued work and daemon were left in place. No activation, approval, external service change or publication.

## Main plan check · 2026-12-18 17:48 UTC

Run `bun --no-env-file tools/mvp-check.ts` per [MVP-PLAN.md](MVP-PLAN.md). The expanded run passed all 12 groups across 62 test files, covering phases 0–4 including the loop runtime and 3b. Both typechecks passed. This run covers selected regressions. The separate Solo run below predates these changes.

Commit `823bcf3b` protects a newer email draft from an earlier request failing. The regression first reproduced a reset to new. The corrected run passed 44 checks across Gemini email, inbox actions and card actions. No live provider calls, activation, restart or publication.

## Console rendering and local acceptance · 2026-12-18 17:29 UTC

Commits `b68c9f35` and `690c137d` separate server formatting from console actions, replace direct HTML insertion across the TypeScript console and rebuild history highlights from text. See [ADR 0138](docs/adr/0138-console-fragments.md) and the [rendering review](docs/console-rendering-review.md). Both code commit scans reported one medium finding on the same single-character RTL test, with no high or critical findings. No baseline changes.

A fresh frozen install with scripts disabled and both typechecks passed. The first Solo run was interrupted in N07. The restart passed 37/37 groups including both isolated SDKs, mobile checks and ten-project restore. The history and Arabic formatting follow-up landed during the run, after the console browser group. The final focused runs passed 324 console unit tests and 43 rich feed, history and browser tests with overlap. A separate 126 checks passed before the follow-up. These were scoped suites.

All 39 active Solo tickets passed local acceptance. N18–N22 remain parked under ADR 0133. The pilot remains paused at three observed pairs. No live provider, billing, restart, publication or deployment actions were taken.

## Customer inbox and roadmap tests · 2026-12-18 17:11 UTC

Commit `7cdac46e` fixes the loss of unsent edits on refresh. Each inbox row owns the version it displayed. A changed draft shows earlier edits as a separate read-only copy. A redraft blocks an earlier Send before approval and again before gateway delivery. See [operator behavior](docs/roadmap-features.md) and [rendering review](docs/console-rendering-review.md). The scanner flagged 34 medium findings on existing lines in the web app, with zero high or critical findings. No baseline changes.

The Solo runner now covers eight additional roadmap test files. The focused run passed 201 tests and both typechecks passed. Six affected Solo groups passed on their final runs (462 tests including overlap with the focused run). The first combined browser run timed out on the Arabic planner case. The unchanged rerun passed, then all 14 cases passed again with a shared Chromium process and separate planner contexts. The other Solo groups were not rerun. No external delivery, provider calls, activation, restart or publication.

## Roadmap phases 3b and 4 · 2026-12-18 16:59 UTC

See [settings and limits](docs/roadmap-features.md) and [ADR 0137](docs/adr/0137-email-and-planner.md). The optional Gemini email draft path is in `fbe87b3b`. The operator planner is in `eac10f39`. The follow-up gives the accessibility assertion an explicit return type. Neither feature is enabled here. The email adapter was exercised with a fake transport only. The existing gateway still receives email without an automatic reply. Reminders use the open Workspace, and closing an entry moves no money.

The root and web typechecks passed. The focused run passed 333 tests across 24 files, 14 Workspace and planner browser cases and 133 console rendering checks. The planner browser cases passed again after the assertion type correction. These runs are separate from the earlier Solo backlog below. No new full-repository run, live Gemini request, rollout, CI, restart, account change or payment took place.

The feature commit scans flagged 36 medium findings on lines present at `b622f5e4`, with no high or critical findings. See [the rendering review](docs/console-rendering-review.md). The other two locations were the Telegram surrogate check and Workspace's bounded control-character filter. No findings were suppressed.

## Expanded local checks · 2026-12-18 16:35 UTC

The full [Solo command](docs/solo-implementation.md#local-acceptance-for-one-operator) passed 37/37 groups in one run. It now includes all 75 unique regression files listed in the plan. The runner reports local results per ticket, accounts for follow-up checks and flags failures shared across tickets. Both TypeScript checks passed. The previous 21-group run below is historical.

The [tracker](docs/superpowers/plans/neo-solo-progress.json) records 39 passing local results and five parked migrations. All 44 original statuses now match their evidence, including the 30 previously blank entries. The P01 pilot remains paused at three pairs. No operator decisions, release authority or live measurements were inferred.

## Single-operator local acceptance · 2026-12-18

See [local acceptance](docs/solo-implementation.md#local-acceptance-for-one-operator). The 39 active tickets passed their grouped local checks in two sections, 9/9 through N27 and 12/12 from N28. ADR 0133 parks N18–N22. Bun and SQLite remain active. No outside tester is needed.

A busy Docker host timed out during a denial case. The replay now allows 45 seconds per container and still rejects timeouts. Both adapters passed read-only success, cancellation and all four denial cases. MCP passed ten standalone checks and the repeated group. The final summary parser change passed ten focused tests and recognized both the captured MCP and focused reports. The earlier full repository regression is recorded below.

The original pilot remains paused at three assistant-observed pairs. There was no live service access, device verification, pilot expansion, spending, publication or deployment in this acceptance run. Keep those decisions separate.

## Rollout costs and service evidence · 2026-12-18 15:36 UTC

Read the [release evidence instructions](docs/solo-pilot.md) before using the recorder. Canary estimates cover providers, hosting, both stores and remaining expenses. The new `operating` event compares actual costs after the provider invoices. Sealed approvals without estimates keep their comparison sheet under a read-only hold. The English and Arabic Operations panel removes expired results and shows only verified aggregate savings. A synthetic 30-pair journal exercised this path without using pilot data or accounts.

[Service imports](docs/service-evidence.md) combine duplicate GitHub run observations by attempt and preserve separate blocking PR checks. Graph version reminders no longer repeat the same deadline for multiple subscriptions. Revoking a connection removes its evidence.

The clean scanned and offline builds at `8ea49762` matched byte for byte for web, mobile and manifest directories. The SBOM lists 960 components with zero high or critical scan findings. Root and web typechecks passed. The grouped Bun run covered 688 files. One Arabic pin test initially opened in English. After switching through the console language control in `32743fdb`, all six tests in that file passed and the Arabic case passed three additional runs. Counting the corrected file once gives 10,245 passes and 24 skips. The 13 local opt-in cases then passed separately across the MCP, deployment and change-set fixtures. Eleven live probes stayed off.

The [tracker](docs/solo-implementation.md) keeps the pilot at three real pairs, pending operator review. Only synthetic data was used in this checkpoint. The remaining evidence requires authorized pilot work with human timing, approved accounts and host isolation checks, native device verification, agreed recovery limits, signing, a separately authorized rollout and comparable billing records. Go migration remains parked. No remote CI, publication, deployment or daemon restart occurred.

## Phone delivery and accessibility · 2026-12-18 14:59 UTC

At `bc50bd31`, two in-memory ledger scenarios interrupted the connection after an answer was recorded. Loss of the acknowledgement showed uncertain delivery. Loss of the next inbox read retained confirmation. Each scenario sent one answer, including after reconnect. The offline banner no longer hides these messages or secure storage warnings. English and Arabic screen-reader labels include the question when choices repeat. See the [mobile guide](docs/mobile.md).

The host and network-disabled container each passed 26 protocol and 30 screen checks, type checking and both Hermes exports. Nine in-memory integrations, 20 targeted Bun tests and the root typecheck passed. Reversing platform order reproduced both host bundles and metadata. Both bundle digests matched the clean development receipt. The dependency scan found zero high or critical issues with 960 SBOM components. Device accessibility, native signing and live transport remain unverified. No release or service restart occurred.

## Store evidence and release rehearsal · 2026-12-18 13:41 UTC

The [service guide](docs/service-evidence.md) covers the optional Apple identity pin and Play `import-bundle` command. The first checks the related app ID and bundle in an export. Team, origin and revision are operator attestations. The second compares the original upload bytes with a configured digest and provider export. Only the CLI receipt reports the local file match. Neither check verifies signing.

At `b4a2181f`, the scanned and unscanned web, mobile and manifest directories matched byte for byte. The offline dependency scan found zero high or critical issues and the SBOM lists 960 components. Publication remains blocked. Both simulated mobile fixes refused the previous approval and test results. All six local deployment scenarios passed, including rollback, a forward-only migration hold and recovery without repeating migration.

The pinned Bun 1.3.11 image became available. All ten broker tests passed with its isolated MCP fixture. The English and Arabic container checks covered the ten-project Workspace, read-only phone pairing and revocation. The same pinned runtime recovered 1,006 generated tasks in 388 ms with the expected archive, pending decision and cutoff.

Root and web typechecks passed. The full Bun run began during edits and ended with 10,233 passes, 24 skips and four failures. All four passed in separate reruns. The Telegram fixture now writes the reviewed file and tests a changed plan. The dispatch test now advances one digest at a time and passed ten independent repeats. The phone-panel wrapper timed out in the combined run and passed alone in 49 seconds. The 13 local opt-in cases passed separately. Eleven live probes stayed off. There was no live rollout, pilot run, remote CI or daemon restart.

## Service imports and phone feedback · 2026-12-18 12:34 UTC

Firebase selections with `crashlyticsBundle` require [local evidence](docs/service-evidence.md). Workspace shows aggregate issue and error counts for one build. The iOS CLI check used synthetic data and verified redaction in SQLite and removal from the summary after revocation. Meta subscription status is independent of the operator's version review date. Webhook observations alone do not claim a current subscription.

The mobile companion distinguishes a missing acknowledgement from a confirmed answer followed by an unavailable inbox. Neither causes automatic replay. Mobile checks passed for 25 protocol cases, 22 screen tests and seven integration scenarios. Reversed exports matched on raw metadata, both Hermes bundles and assets.

Root, web and mobile typechecks passed. The service, connection and Workspace run had 94 passes and one opt-in skip. All ten broker tests then passed, including the skipped test across the Claude and Codex tool interfaces. The pinned Bun base image was unavailable. The isolated fixture used the installed Bun 1.3.11 executable and runtime libraries in a local image built from scratch. No live accounts, release actions or service activation were involved.

## Recovery and phone pairing · 2026-12-18 12:22 UTC

The vault now emits the SHA-256 digest of the authenticated encrypted archive. Save that receipt independently. The [operations guide](docs/solo-operations.md) describes verification without publishing a database and restore with an expected digest. Both compare required tables, columns, declared types and primary key positions with a fresh in-memory ledger. The original unpinned restore command remains available.

The local Bun drill restored 999 queued tasks, one retry and six other task states across ten projects in 180 ms. The pending decision and waiting task matched. A later write stayed out of the recovered database. The pinned Bun container was unavailable for this run. Only generated data was used.

Phone pairing now keeps the slot reserved during project checks. A failed, expired or revoked code cannot issue a grant later. The root typecheck, 74 operations and related tests, 40 Workspace and companion tests, and seven mobile integration scenarios passed. No live ledger, provider, scheduler or service was changed.

## Build verification and versioned approvals · 2026-12-18 11:37 UTC

**Builds.** The pinned scanner was available again. Its public database refreshed in a private temporary directory with no repository mount. On clean `d207fecf`, the full scan covered four manifests with zero high or critical findings and 960 SBOM components. The scanned and unscanned modes matched on the web and mobile artifacts and all eight dependency files. A modified Go checksum file and an unscanned receipt substituted for a scanned one both failed verification. See [the build instructions](docs/solo-operations.md).

**Reproducibility.** The next clean build at `2f0b5c89` produced matching Hermes bundles and assets but reversed the platform keys in Metro metadata. The export script now sorts those keys. Fresh exports with reversed platform order matched on raw metadata, both bundles and assets.

**Checksums.** Two medium scanner findings concern the existing SHA-1 footer required by Hermes v99 and its test fixture. It checks bytecode format integrity. Receipts hash the complete bundles with SHA-256. No scanner finding was suppressed.

**Approvals.** At `f00214aa`, a versioned plan card rechecks the reviewed text before queueing work or resuming a held worker. Changed, missing, oversized or unavailable content prevents the action. The main checkout must match when selected in place of a worktree. Ticking checkboxes remains progress on the reviewed version. Turning off delivery still permits direct unversioned commands.

**Local verification.** The focused run passed 338 tests across 17 files. Chromium passed 14 phone and console card cases. These changes remain local. The running service has not been restarted.

## Workspace, services and mobile · 2026-12-18 05:25 UTC

Disconnect clears local phone access before the server request. Workspace guards against stale environment responses and hidden pairing codes. Firebase and Apple show numeric builds, Apple separates processing, expiry and beta review, and Play shows the selected rollout. Current authorized facts count toward the display limit after filtering. Sentry aliases collapse by issue, account, environment and revision.

In the console plan sheet, actions that start work wait for a rendered preview. For a plan above the rendering limit, the server must confirm that a download is available and the browser must fetch the Markdown attachment first. A failed transfer can be retried. These checks establish availability, not whether a person read the plan.

**Checks.** Root, Workspace and mobile typechecks passed. The focused runs passed 63 Workspace and service tests, 289 web, companion and connection tests with one opt-in MCP skip, 63 plan and web tests, and 334 console and Markdown tests. These runs overlap. Mobile passed 23 protocol checks, 18 screen tests and seven in-memory API scenarios.

**Builds.** The minified Workspace bundle built locally. The unsigned iOS and Android inventories matched when platform order was reversed. All eight manifest and lock files matched the previous receipt at `6e0aebc1`. The pinned Trivy image and cache were unavailable. Rebuild the local inventory with a current feed before relying on a new release assessment. No release, live provider access or service activation occurred.

## Codex continuation · 2026-12-18 04:36 UTC

The requested 15-minute checkpoint is for the active Codex turn. Two checks ran here. A Codex turn cannot resume itself once it has ended. The unintended Neo schedule was removed and neither of its two checks launched a worker. Do not recreate it. The daemon remains active at `1ac2411` with zero automatic restarts. No further activation, publication, CI, live account check or pilot expansion took place.

**Development revision `6e0aebc1`.** The connection store checks private permissions and database identity, refuses mixed worker stores and preserves unrelated files. The grant filename warning led to a regression test, canonical UUID checks and a clear rescan. Older phone choices cannot displace newer ones during evidence checks. Operations distinguishes verified and human-timed samples. Pilot results include per-project paired minutes, and release evidence cannot reuse pilot proofs. The ledger can report a disk-space threshold. See [ticket evidence](docs/solo-implementation.md).

**Verification.** Root, web and mobile typechecks passed. The grouped engine runs across local commits covered 671 files with 10,178 passes and 13 opt-in skips after rerunning the full 85-file group affected by the new cleanup regression. The six change-set, six deployment and one network-disabled SDK checks passed separately. The eight Chromium files passed 42 cases counting the isolated panel checks once. This gives 10,233 passing cases across 679 files with retries. Nine authenticated probes stayed off. Mobile independently passed 19 protocol tests, 18 screen cases and seven in-memory scenarios.

**Rehearsal.** The clean local build receipts verified against `6e0aebc1`. The two unsigned mobile exports matched when built in reverse order. The inventory includes 960 components with zero high or critical findings across four manifests. The disposable recovery drill restored all 1,000 tasks across ten projects exactly in 63 ms. These measurements do not establish production recovery or human savings.

**Next evidence.** The private journal still reports three P01 pairs, all jointly verified, zero human timings. N14 requires the operator's signed decision. N15 requires a new scope naming two further owned dev checkouts, current eligibility and reserve evidence, then six new matched pairs. Keep official TypeScript adapters, Bun and SQLite. Signed native builds, physical devices, scoped service grants, production recovery objectives, rollout approval and comparable invoices remain outstanding.

## Neo Solo continuation · 2026-12-18 03:26 UTC

**Live service.** The authorized restart reached `1ac2411` with zero interrupted sessions. The latest boot log still showed that revision and systemd reported zero automatic restarts. The following engine changes need separate activation. Keep one Bun scheduler, SQLite and both TypeScript adapters. Go migration work is parked.

**Continuation.** The operator wants work to continue in the Codex thread. The mistakenly created Neo schedule was disabled and removed on 2026-12-18. Both checks skipped before worker launch. Do not recreate it. Continue authorized local tasks between checkpoints.

**Local code through `0921750`.** Codex skips unavailable indexing. Git discovery yields during launch. Dispatch writes one assembled context update. Retry and answer groups move atomically by lane. Early exits close their timers. The vault validates tag length and reports aggregate timing coverage. The first ledger sample found four usable timings and no independently verified completion. No latency or savings claim follows.

**Checks.** Root and web typechecks passed. The grouped Bun run covered 671 files with 10,168 passes, 13 opt-in skips and no failures. Eight browser files passed 42 cases including six isolated panel checks. Focused reruns covered dispatch, queues and vault changes across the local commits. Both scripted SDKs passed completion, cancellation and four refusal cases each in offline containers on retry. One launch commit scan flagged a medium warning on the existing bounded HEAD regex. The vault tag finding was corrected and its rescan was clear.

**Continue.** Read the [evidence tracker](docs/solo-implementation.md). Side lanes share the completion timer before lane-specific reporting. The N09 regression now separates a 70 ms operator delay from a 30 ms manual recheck. All 92 focused recovery, verification, timing, native handoff and side-lane checks passed. The N31–32 disposable connection suite passed eight cases and initially denied the container read. Its isolated retry passed on both SDK surfaces with the original limits. Next, inspect the N31 development grant store boundary against worker mounts. Keep ambient host credentials out of all tests. Keep real projects, live grants and signed releases out of these fixtures. N14 still awaits the operator's signed review. Expansion needs two additional approved development checkouts, current subscription evidence and six new matched pairs. No trial expansion, publication, CI or additional restart took place.

## Console continuation · 2026-12-18 UTC

Local development revision `575c729` includes `8848bed`. The Projects pane keeps the latest selection when older project requests, change-set requests or pin actions finish. Three Chromium regressions failed before the fixes and passed afterward. The isolated panel test now gives Chromium 30 seconds per ordinary case after a five-second timeout. The commit scan flagged 34 medium HTML rendering findings and no high or critical findings. Keep the existing baseline.

Root and web typechecks passed. Grouped credential-free Bun runs covered 671 files with 10,161 passes, 13 opt-in skips and zero failures. Eight browser files passed 42 cases including the six isolated panel cases, counting the child cases once. Nine authenticated probe files stayed off. The latest boot log still showed `cc2131b`. No restart or publication occurred.

The private journal still returned `review` for three P01 pairs. Keep expansion on hold pending operator review and separate approval. No new trials or account checks ran.

## Resume checkpoint · 2026-12-18 UTC

**Keep the service running.** The latest boot log reported `cc2131b` on dev with zero systemd restarts at inspection. Local development code is at `9740b32`. No restart, merge, publication, CI, provider call or rollout was performed. Historical instructions below do not grant permission.

**Local verification.** The [machine handoff](docs/neo-solo-codex-handoff.md) and [44-ticket tracker](docs/solo-implementation.md) cover the changes. The scheduler lab passed 4,500 scripted executions, all twelve transfer interruptions and 21 Go race tests. Keep Bun and SQLite active. The rollout recorder checks distinct proof references, exact USD amounts, post-invoice confirmation and health expiry. Both typechecks passed.

**Next decision.** The existing private P01 journal returned review for three matched comparisons. Neo must review the journal before any expansion. Two more approved owned development checkouts and six more matched pairs would be needed for the three-project stage. Do not start new trials or use live accounts. No human or cash savings have been established. Signed native builds, physical devices, service permissions, real host recovery targets, live rollout approval and comparable invoices remain open.

## Earlier Neo Solo checkpoint

Start with the [machine handoff](docs/neo-solo-codex-handoff.md) and [44-ticket evidence tracker](docs/solo-implementation.md).

- **Running service.** Leave Neo running at `cc2131b` per the operator’s latest decision. The authenticated Workspace is at `/workspace`. The console at `/` includes **Usage → Interactive reserve** and Web Share. English is the default.
- **Local upgrades.** Development revision `e3787a6` includes damaged share recovery, exact reserve cutoffs and localized timestamps. The previous boot included timestamp edits in the working tree. Verify any future activation against the boot record. A previous restart interrupted one Claude session despite an empty task queue, so check live turns too.
- **Pilot.** Both sides passed three matched P01 comparisons. The private journal awaits operator review. Keep the scope at one project. Expansion would require two more approved development checkouts and six matched comparisons. No human time or financial savings have been established.
- **External work.** Signed builds, physical-device verification, service grants and a live rollout remain open. Local rehearsal evidence grants no release permission.

The historical restart notes below grant no current operational authority.

# HANDOFF — 2026-11-20: what the next restart makes live, what is not verified, and the host CPU limit

From the direct session that built plan v2 (not a todo). That session does not restart Neo. The operator chose the
restart after eticket-v3 #1437 ends, and one session only must own a restart.

**The next restart makes live** (running build `0491442`, boot 19 Nov 20:01 UTC):
- Code: `34059d4` (finalization recovery after a reload), `2869553` (tester browser as root), `dd3a87d` (best-of-N seam,
  off), `d93e64c` (status line reader, off), `1e990a9` + `feb7661` + `2129c6a` (W8 launch probes and composition, behind
  `parallelSlots`), `74c26dc` + `ef654de` (lag alerts, the entry below).
- `config.json` (untracked, read at boot), changed on 19 Nov after the boot: `policy.prodReach` (4 hosts,
  `sshIdentities`), `replay.enabled` and `replay.golden` (cohort `golden-v1`, 11 entries), `usage.plan.read: true`.
  The file as it was before: `data/config.json.bak-2026-11-19-before-v2-switches`.
- Live already, no restart needed: history search with vectors. The engine has called the `neo-embedder` container
  since 19 Nov 20:24; `data/history.db` holds 8,632 vectors.

**Not verified:** no full `bun test` run passed on `ef654de`. Under the CPU limit a full run cannot end in a useful
time. `loadConfig()` reads the changed `config.json` without an error on `ef654de`. Focused checks: see the last line
of this entry.

**After the restart, check:** (1) the boot head is the `dev` head and `NRestarts` does not grow; (2) `/var/log/neo.log`
has no boot error; (3) within 1 hour the pace has a usage sample with a number; (4) `/loop golden-replay on` is the
operator's command. If the new build does not boot: put the config backup back and restart; if that fails, check out
`0491442` and restart (not tested).

**Host CPU limit (input for neo #1447, which is queued to find the cause of the lag):** netdata, 2-hour averages,
percent of the 8 CPUs. 16 to 19 Nov: steal 8-20%. 19 Nov 22:00 to 20 Nov 06:00 UTC: user 43-49 plus system 19-22, steal
10-13. From the 06:00-08:00 window on 20 Nov: steal 69-70%, flat, with user plus system held at about 29%. Read it with
`docker exec netdata sh -c "curl -s 'http://127.0.0.1:19999/api/v1/data?chart=system.cpu&after=-345600&points=48&group=average&format=csv&dimensions=steal,user,system'"`.
The pattern is the provider's CPU use limit: the host carries the marks of a Hostinger VPS (cloud-init file, Monarx
agent), and Hostinger documents a limit for long high CPU use that shows as steal, lifts when use drops, and has a
"Remove limitations now" button in hPanel (one use a week). Nobody read hPanel; only the operator can. What used the
CPU in those 8 hours: the first indexing run against `neo-embedder` (about 1.3 cores for 8.5 hours, ended about 05:00),
the two orphan `bun test` runs (stopped), the shell calls of the #1437 planner helper (4,317), other sessions. So the
lag follows the steal; no single blocking engine call is needed to explain it.

**eticket-v3 #1437, planner helper (the operator decides; asked on 19 Nov 23:55 and 20 Nov 16:50):** in 20.5 hours it
made 4,244 Opus calls with 229 compactions and used 606.8M tokens. It wrote nothing to the plan file. The lead said at
15:50 that it works from the spec and does not wait for the plan text. Facts: `docs/research/2026-11-19-v3/cost-anatomy-1437.md` §6.

**Zombie processes:** 6,828 zombie `timeout` processes sit under the scanner containers `neo-sec-semgrep-*` and
`neo-sec-gitleaks-*` (their PID 1 is `sleep infinity`, with no init). They use no CPU. A recreate with an init clears
them; that needs the operator's yes.

Focused checks on the source of `ef654de` (20 Nov 16:48 to 17:04 UTC, one process at a time, under the CPU limit): `bunx tsc --noEmit` exit 0; 59 test files passed with 1,087 tests and 0 failures. The files: the boot path (`best-of-n-boot`, `boot-reason`, `daemon-*`, `health`, `host-load`, `config`, `queue-main-workspace`) and the changed modules (`best-of-n`, `direct-meter`, `dispatch*`, `fault-injection`, `golden*`, `launch-probes`, `main-check-executor`, `main-workspace-compose`, `parallel-cfg`, `playwright-launch`, `queue-liveness`, `size-guard`, `todo-queue*`, `usage-*`, `spend*`, `launch-admission*`). The other 559 test files did not run on this head.

# HANDOFF — 2026-11-20: event-loop lag alerts are damped (200+ degraded/recovered messages)

Bug: the operator got 200+ "🩺 engine degraded — event-loop lag 27081ms" / "recovered" messages. `createHealthMonitor`
(`src/engine/health.ts`) sent one message per change of a single sample, so one late timer a minute made a pair. /var/log/neo.log
holds 245 degraded lines, almost all a single bad sample followed by a good one (lag 2.9-27 s). Fix (lag only; memory and ledger
unchanged): alert after `health.lagSustainSamples` (3) bad samples in a row; recover after `lagRecoverSamples` (3) good ones; one
degraded alert per `lagAlertCooldownMs` (30 min); spikes held back are counted and folded into the next message ("lag spiked 37× in
30m, max 27s"); `lagDigestSpikes` (10) unsent spikes in one window send one digest. A recovery always follows an alert.
Lag alerts also carry a host line (`src/engine/host-load.ts`: load, CPU steal since the last sample, swap use).
Cause of the lag itself (evidence, not a single blocking call): the VM is starved. `vmstat` showed 70% CPU steal, load average
40-70 on 8 cores, swap 100% full (the daemon alone has 267 MB swapped out); two orphan `bun test` runs from deleted worktrees
(pids 520395, 789379, running over a day) burn ~40% CPU each. The log has no timestamps, so the individual spikes could not be tied to
one engine call; spawnSync git reads (5 s bound) and bun:sqlite busy waits (5 s, ledger.db is 538 MB; 2 SQLITE_BUSY crashes in the log)
block the loop and can add to a starved host. The new host line will show which one it is. Built on `dev`, not live: needs an operator reload (ADR-0054).

# HANDOFF — 2026-11-18: the console can close a waiting question (todo #1436)

Bug: the operator could not remove items from the Queue tab. "Waiting on someone" listed every open decision with no
control, and the card actions had no way to close an ordinary question (`dismiss` existed for alerts only, as `acknowledge`).
The Pinned strip's × works (checked on a copy of the ledger: `pin()` hides att:1071 and att:1067 at once; the last pin write
was 7 days ago, so no × tap reached the server; why the phone taps did not is not proven). A hide never closes the item: it
hides one occurrence. Fix: card action `decision` with `answer: { dismiss: true }` (`src/engine/card-actions.ts`) calls
`ledger.dismissDecision` (status `dismissed`, no answer text), never routes or resumes, refuses an approval (`useAllowDeny`)
and a plan card (`usePlanButtons`); result code `dismissed`, answer line `card.tg.dismissed`. Console: a Dismiss button on each
"Waiting on someone" row that is a question or alert (`canDismissWaiting`) and in a plain question's sheet, with a confirm;
keys `waiting.dismiss*`, `card.result.dismissed`, `card.tg.dismissed` in EN and AR. The 8 items in the screenshot were closed
through `attention.dismiss` and `ledger.dismissDecision` (full text kept in `agent/removed-console-items-2026-11-18.json`).
Built on `dev`, not live: needs an operator reload (ADR-0054).

# HANDOFF — 2026-11-17: a stale "exclusive run" claim no longer blocks a project's queue for ever

Bug (live, todo #1427): waselni #1414 and #1426 showed "Waiting: exclusive run" while the waselni session was idle;
`todo retry` did not help. The gate is per project: `exclusiveRunActive` is true while an in-memory todo claim (kind
`todo`, canonical) exists for the folder (`src/engine/queue-main-workspace.ts`). Cause: the 60 s recovery pass
(`createQueueMainFinalizationRecovery`) finalized todo #1417's ended order as `unavailable` while the run itself was still
finalizing (ledger: order 803dc77b, `finalization_result='unavailable'`, finalized 12:17:00.008; todo done 12:17:46). The
run's own `finalizeTodoAttempt` then returned false (a different result), `settleAttempt` in `src/engine/dispatch.ts`
returned before `onFinalized`, and the claim was never deleted. Not proven by a memory dump (the 22:19 reload cleared the
claim); it matches all ledger evidence. Fix: (1) `settleAttempt` still calls `onFinalized` for a canonical attempt when
the ledger already holds a recorded result; (2) `finalized` in the controller drops the claim when the attempt is
already closed; (3) `pipeline.ts` releases the canonical-open claim even when a handoff rejects. 4e490cb does not cover
this. Tests: `tests/queue-main-workspace.test.ts` ("a claim is released when recovery already finalized..." and
"real queue: an order finalized by recovery first..."). Built on `dev`, not live: needs an operator reload (ADR-0054).

# HANDOFF — 2026-11-17: a read-only side todo on a free project starts at once

Bug: prod-ops #1418 (side lane, `read-only`, size quick) never started: "Not started: /home/prod-ops has uncommitted
changes (... +50 more) ... needs a clean tree". Cause: `submit` in `src/engine/todo-queue.ts` made a side lane only
when the project was busy (`mustWait`); for a free project the side brief became a main-lane todo (the ledger row
shows lane `main`, no lane kind), and the main-lane worker transition wants a clean tree before it hands off the old
big session. Fix: `isSharedFolderKind` (`src/engine/lanes.ts`): `read-only`, `ops` and `test` are side lanes even on a
free project (unless a hold refuses them), so they start in a fresh session with no handoff. Main lane, `queue` lane and
`code` keep the clean-tree rule. ADR-0057 amendment records the choice and the rejected option. Test:
`tests/side-lane-free-project.test.ts`. Built on `dev`, not live: needs an operator reload (ADR-0054).

# HANDOFF — 2026-11-17: a failing worker-transition handoff no longer repeats for ever

Bug (live): every waselni todo (#1401-#1405) read "the project's session is writing its handoff note" while `sessions`
showed no session. Cause: the transition handoff in `src/engine/dispatch.ts` (the `transition.kind === "handoff"`
branch) resumes the old 1M session (about 777k tokens) and waits up to `handoffTimeoutMs` (180 s) for a note. When the
turn timed out or wrote no note, `runHandoff` (`src/engine/context-policy.ts`) returned without a record and kept the
old session. The queue pumped again when the in-flight hold ended and started the same handoff again: a 3-minute
cycle (failures logged at 06:21:49 and 06:24:49 UTC, exactly 180 s apart), each one resuming the fat session. The wait text was true
while a handoff ran, but nothing ever ended the loop. A dirty tree earlier (#1396-#1402) only started it.
Fix: (1) `runHandoff` records a `handoff-failed` context event on the session when a required handoff wrote no note;
(2) `handoffFailureBlock` counts them (ledger only, so it survives a restart): after `contextPolicy.handoffFailureLimit`
(2) failures inside `handoffFailureWindowMs` (30 min) the dispatch refuses at once with a plain message, no new handoff;
(3) `todo retry` on a queued todo writes `handoff-failed-reset`, which allows one more try. Tests:
`tests/handoff-failure-loop.test.ts`. Built on `dev`, not live: needs an operator reload (ADR-0054).
Not fixed here: WHY the handoff turn of the big waselni session writes no note (no transcript of it was read).

# HANDOFF — 2026-11-13: a finished dispatch no longer re-runs as new todos

Bug (live): waselni todo #1348 finished, then the engine ran copies #1349, #1351, #1352, #1353 (each "Continue this
task…") and todo #1350 never started. Cause: each settled run hands off (the fresh session already sits at about 43%
occupancy, above the sweet spot). `nextAfterHandoff` (`src/engine/context-policy.ts`) read the note's "Next steps" as
more work even when every line only waited for the operator ("only if the operator wants", "ask the operator before
starting it"). `afterHandoff` (`src/engine/todo-queue.ts`) then queued a continuation at the head of the queue, ran
it, and repeated. The head todo (#1350) was starved, and the result line said "starts now", which was false.
Fix: (1) lines that wait for the operator are no work (`OPERATOR_GATED_RE`); (2) a continuation whose note lists the
same next steps as the note it started from changed nothing, so the chain stops (`nextStepsKey`, event
`todo_continued.nextKey`, new event `todo_continuation_stopped`); (3) the result line says "starts next (a continuation
of this run, if its handoff queues one, runs first)". Tests: `tests/handoff-next.test.ts` (last three tests).
Built on `dev`, not live: needs an operator reload (ADR-0054).

# HANDOFF — 2026-11-13: a held worker transition no longer drops the operator's message

Bug: the operator sent a task while a project's worker was switching sessions and got "⏸ worker transition held — your
message was not delivered". Cause: `src/engine/pipeline.ts` (`deliverToSession` returns `held` when `resumeSession`
returns null: admission wait, context gate held) and the three reply sites (`handleMessage` follow-up, `/open` on an
existing session, `gate.held` on a new order) only printed that line. The words were gone.
Fix: `holdMessage` in `pipeline.ts`. A project's message goes to the todo queue (`interactive`, lane `queue`): durable in
the ledger, first in first out per project, with `todo retry`/`cancel` and the long-wait alert (`todoWaitAlertMs`). The
operator reads "worker is switching sessions — your message is saved and will be sent automatically when it is ready".
The company's message goes to the dispatcher inbox (it reads it with its next wake or message; no idle-company wake
exists, so that path is not instant). With no todo queue the words are quoted back. Chief-of-staff `project_message` is
unchanged. Tests: `tests/pipeline.test.ts` (saved, order, quote-back, company inbox), `tests/todo-wait-recheck.test.ts`
(order across a restart, starts by itself once the transition clears). Engine reply lines are English literals today (no
engine-reply catalogue exists); the Arabic and English console text covers the `todo_wait` alert. Not pushed, not live
until the operator reloads Neo (ADR-0054).

# HANDOFF — 2026-11-12: a queued todo says why it waits, and `todo retry` re-checks it (local on `dev`, restart-gated)

Bug: waselni #1325 (also gold #1324) sat "queued — waits (worker_transition)" after the dirty tree was committed;
`todo retry` refused it. Cause found in code: a refused start left no record. `dispatch.ts` (worker-transition guard,
~1044) returned a generic text, `todo-queue.ts` `release` kept only the code, `retry` accepted only failed/retry todos,
and nothing raised an alert. The heartbeat pump does re-check (tests prove a todo starts once the tree is clean), so
the exact prod trigger of #1325 is NOT proven; the stall was invisible and un-retryable.
Fix: `src/engine/todo-wait.ts` keeps a ledger-meta wait record per todo (`todo-wait:<id>`); the refusal text names the
dirty files; the submit reply, `todo list` and the `sessions` project line show it; `todo retry <id>` on a queued
todo re-checks now (still fails closed on a dirty tree); one `todo_wait` attention item after `todoWaitAlertMs`
(default 10 min, `0` = off; `busy` and `paused` never alert). Tests: `tests/todo-wait-recheck.test.ts`.
Related: the #1316 note (prod-ops stuck "worker_transition") is the same dirty-tree gate. Not pushed, not restarted.

# HANDOFF — 2026-11-08: the world-class roadmap is built on `dev`, not live

W7, W4, W5, W6, console card actions and W2 T31/T32 are committed locally, ledger code v27. The console now has every
Telegram card button on one action path (`src/engine/card-actions.ts`); the first answer wins. A change-set approval
needs the operator's tap: the worker `decision` tool refuses engine cards. After the reload open console tabs need a
fresh page load (the existing session stays valid; a new login sets the `__Host-` cookie on https). Boot closes old open
approvals (2 from October in the live ledger). Not pushed, not restarted. See `WIP.md` for what waits on the operator.
Final gate on `d51dda1`: 7,635 pass, 0 fail, harness 5/5. A push is blocked until the operator decides on 9 false-positive
high findings in a gitignored third-party clone (`WIP.md`).

# HANDOFF — 2026-11-06: plan edits coalesce into one card (ADR-0088, `74163d7`, on dev, restart-gated)

A running worker's plan edits no longer post a Telegram file per save (eticket-v3 reached v36). Mid-run: sent once
when first written; an approval plan's revision at most once per `plans.reviseMinIntervalMinutes` (5); other edits
only redraw the caption; quick/standard orders stream nothing unless held. The run end flushes the newest version
once (also for the watch's own plans git cannot see). Live after the operator's `/reload`. Not pushed.

# HANDOFF — 2026-11-03: Codex writer conflict queue hold (ADR-0082, local source only)

Ownership errors now have a separate non-retryable `session_conflict` outcome. The same todo is
failed and its project queue held atomically; manual holds survive, side jobs cannot bypass it,
and targeted retry preserves the ID and resumes at the head after ownership has been checked.
No live recovery, lock removal, eTicket mutation or daemon restart was performed. #1125/#1146/#1147
remain failed; the final read-only check found #1149 done and no running/queued/retry/waiting
eTicket todos or project pause. This does not prove SDK writer ownership cleared. Request #803
is coordination, not proof of a pause.
Supported owner/session controls are unavailable here. Let the real owner finish, then recover
the original failed work through supported controls. Applying this source fix requires fresh
restart permission and a safe drain; the checkout also contains other unapplied changes, so
review the complete apply set rather than blindly restarting the current checkout.

# HANDOFF — 2026-10-30: a pin's Open lands on the item; plans are read before approval (ADR-0071, on dev, restart-gated)

Open on a pinned item now opens the item itself in one sheet: a decision with its options, picks and a reply
box (answered through the Telegram answer path, `POST /api/decision/answer`); a plan rendered from
`/md-file?view=html` with Download, Approve & build and Drop (the strip says Review); an attention item with
its own buttons and, for a stale reminder, the decision to answer. Approvals stay Allow/Deny on Telegram
(`textAnswerRefusal`, shared with the `decision` tool). Non-GET requests from another site are refused
(Sec-Fetch-Site). Mobile e2e: `tests/console-pins-mobile.e2e.test.ts` (playwright-core dev dep, local
Chromium); manual check: `bun tools/console-demo/serve.ts` (127.0.0.1). Not pushed.

---

# HANDOFF — 2026-10-30: a git push is the operator's call (ADR-0069, on dev, restart-gated)

Every push starts paid CI/CD runs. Workers now get the push rule in the dispatch preamble (commit locally,
push once at the end, after ask_operator); loops are told never to push. The governor makes every `git push`
(any shape the shell reader parses: `git -C`, `cd … &&`, `sh -c`) an operator-only escalation: trust never
approves it, loops and customer work deny it. Committed on dev locally, not pushed (operator rule; the
tool-card fix 16d51e7 also stays local by operator answer).

---

# HANDOFF — 2026-10-30: tool-call cards leave Telegram when the call ends (ADR-0058 amendment, on dev, restart-gated)

The Stop/Background card used to stay after its command ended: the daemon dropped the posted message id.
Now the notice store keeps each card; when the call ends (by itself, Stop or Background, from any surface)
the card is deleted, or its buttons are dropped when Telegram refuses the delete. A stale tap removes the
card quietly. Deletes go through the flood gate; a 429 waits for retry_after
(`src/frontends/telegram-tool-cards.ts`; config `toolControl.cardSweepMs`, `cardRemoveAttempts`). Cards
left at a crash go only when tapped; the drain removes the rest. Committed on dev locally, not pushed (operator rule).

---

# HANDOFF — 2026-10-30: disk guard in the heartbeat (ADR-0068, note #555, on dev, restart-gated)

The disk reached 100 % because Tier A ran only through the `disk-cleanup` loop, which the scheduler skips while
`/home/neo` is busy (19 h skipped). The heartbeat now runs the kit's Tier A below 10 % free and in the daily hour,
and alerts at 80/90/95 % with the hours left (`src/engine/disk-guard*.ts`). Tier A run by hand: 95.4 GB freed.
The kit is already reinstalled from 887d728 (`~/.local/share/neo/disk`, 2026-10-30 08:46); go-live is only the
restart (your permission). Note #555 is resolved with 887d728. Tier B list (approval ids): the last run report;
recommended deletes b-48675d2e, b-6b713509, b-bae04626, b-c952cc71, b-ad4b7d80, b-1f95dfb7, b-829c279a,
b-b0613997, b-3d2ac8c3, b-62efcabc (keep b-1f16f126, b-d809a096): `cleanup.ts delete --ids <ids>`.

---

# HANDOFF — 2026-10-30: task history with hybrid search + snapshot backup (ADR-0067, ledger v17, on dev, restart-gated)

Built and merged into `dev` (plan tasks 1–19 done; task 20 done except the items that need the shared Qdrant).
Two independent reviews and the live verify found 20 defects; all are fixed and tested (full suite 2,925 green).
Guide: `docs/history.md`. Numbers: ADR-0067 "Measured".
Waiting: ops must reissue Neo's shared-Qdrant key (403 InvalidSignature after the ops secret rotation; note
#547). Until then search is keyword-only (a supported mode). Then run: meaning/hybrid eval, the Qwen
comparison, `vectors_down` and drift drills, `verify-clean` (`tools/history/admin.ts`, `tools/history/eval.ts`).
The embedder key is already in the env file; the embedder is stopped, its model volume kept.
Operator steps: (1) `bun tools/history/install.ts` (starts the embedder; the model is cached); (2) restart Neo
(your permission): migration v17 runs after its `.bak-v16` copy, then the backfill starts — the first full
backfill needs about 15–32 h on this host's 4-CPU container limit; (3) decide the ledger backup (ADR-0067,
option A recommended). Open security item for you: a customer-chat brief can still be delivered into a live
operator session (`dispatch.ts` `dispatchToProject`); history now refuses its tools there and keeps its results
out, but the dispatch rule itself needs a change (never deliver customer-chat work into a non-fenced session).

---

# HANDOFF — 2026-10-29: needs you vs housekeeping, pins, tappable todos (ADR-0065, ledger v16, on dev, restart-gated)

ATTENTION now means "something only you can move" (plan cards, decisions, alerts, failed todos, needs-you kinds);
housekeeping is collapsed. A pinned strip sits on every tab; pins are in the ledger (migration v16 at the restart).
Older agent-sdk/dependency items close as superseded. Todo rows open a detail sheet; every button shows busy + a
toast. Screenshots: /home/neo/agent/needs-you-*-2026-10-29.png (EN + AR, 390 px).

---

# HANDOFF — 2026-10-29: workers never run the Telegram channel plugin (ADR-0064, on dev, restart-gated)

The daemon poller's 409 Conflict came from workers loading the user Telegram channel plugin, which polled the
same bot. `sdkOptions` turns that one plugin off (`settings.enabledPlugins`, flag layer) on every run path (7905f66).
After the restart, new workers start no poller. The Stitch key in worker argv is already fixed on dev (ADR-0062).

---

# HANDOFF — 2026-10-29: self-explaining attention items and todos (ADR-0059, ledger v15, on dev, restart-gated)

Attention items carry facts (producers write them; old rows derive them) and render as badge + project + plain
title + reason + links + next step + brief, EN/AR. → todo works for every GitHub/git kind. Todos have a summary
(deterministic, then an accepted haiku line; config `todoSummary`). The restart runs migration v15.
Screenshots: /home/neo/agent/attention-*-2026-10-29.png.

---

# HANDOFF — 2026-10-29: standing rules + planner subagent (ADR-0063, on dev, restart-gated)

Every dispatch/todo/plan-execution brief, loop iteration and consult run now carries the five standing
rules (one text, `src/engine/standing-rules.ts`). Dispatch, project and loop runs get a `planner` subagent
(config `planner`, default the pinned Opus id at effort `max`) for the DESIGN phase and the final review.

---

# HANDOFF — 2026-10-29: `project_message` tool (ADR-0061, on dev, restart-gated)

The chief of staff can speak to a project's open session like the operator ("resume", "status?") through the
same delivery path. Tool card `docs/tools/project-message.md` (scope: agent; picked up by
`bun tools/catalogue/install.ts`). `agent/CLAUDE.md` (local) says when to use it vs dispatch vs notes.

---

# HANDOFF — 2026-10-29: limit-held todos resume with `todo retry` (ADR-0060, on dev, restart-gated)

Built on `dev`: `todo retry` on a running todo held in a limit or API retry wait re-sends its brief into the
same session now (no second run); a turn that goes through sends a pending re-send at once and wakes the
account's other limit holds; `/todo`, the Queue tab and `sessions` show the hold. `agent/CLAUDE.md` (local, untracked)
tells the chief of staff to use `todo retry`, never `/kill`. Held today: eticket-v3 #811, adminli #829,
waselni #833, cpahost #831 — the running build cannot wake them; after the restart, a held run starts fresh
anyway (interrupted orders, ADR-0054).

---

# HANDOFF — 2026-10-29: tools catalogue learns from use (ADR-0044 P3–P5, on dev, restart-gated)

Built on `dev` (operator picked it on decision #4a2a44ca): usage ranking from done orders (ledger
adapter), Skill calls labelled with the skill name, four recipes, the daily skillify producer, the
`tools-enrich` loop definition with `tools/catalogue/misses.ts`, the preamble pointer. ADR-0044
Amendment 2 records the as-built decisions (the loop goal is `misses.ts check`, not the catalogue
test). Operator steps after the merge + restart: `bun tools/catalogue/install.ts` (writes the
`neo-tool-*`/`neo-recipe-*` skills into `~/.claude/skills`), and, when wanted,
`bun tools/create-loop.ts docs/loops/tools-enrich.json` then enable it. Task 13 (ScaleDown pilot) stays
operator-gated.

---

# HANDOFF — gateway Traefik host (2026-10-29, note #455)

`neo-gateway` was recreated from the `dev` compose file with `NEO_API_HOST=neo-api.tech-gate.online`
(set in `gateway/.env`). **Until `dev` is merged to master, do not recreate the gateway from
`/home/neo/gateway`:** master's compose file still has the `neo-api.example.com` placeholder and would
bring back the 400 ACME loop. Use
`docker compose -p gateway -f <dev checkout>/gateway/docker-compose.yml --project-directory /home/neo/gateway up -d neo-gateway`.
`gateway/worker/wrangler.toml` still has the public placeholder `GATEWAY_URL`; the deployed Worker's
own value was not changed (it needs Cloudflare access).

---

# HANDOFF — 2026-10-29: open engine work finished on dev (restart-gated)

Built on `dev` (not live; needs merge to master + restart):
- **ADR-0058 Stop/Background one tool call** — plan `2026-10-28-tool-call-control.md` fully built:
  SDK spike (sdk-notes), tracker + marker (`tool-calls.ts`, governor hook), `proc-tree.ts`,
  `docker-exec.ts`, `tool-control.ts`, `/stop` `/bg` `/list`, company `tool_control`, console strip,
  Telegram notices, plus the security-review fixes. Config `toolControl.*`.
- **Reach plan P0.3–P0.5** — guard SSH keys (re-install the kit: `bun tools/security/install.ts`, an
  operator step), `mcp__neo__` trusted by `mcpServer.source`, constant-time bearers +
  `INBOX_INGEST_SECRET`. The rest of the reach plan waits on its 11 operator decisions.
- Earlier on dev: side lanes (ADR-0057, ledger v14), long checks in the background (ADR-0055), logo +
  splash (ADR-0056). Master is still `b3295df`.

Not built (why):
- Reach plan P0.1/P0.2 spikes, P1–P5, P0.6 host hygiene: production access, deploys and 11 operator
  decisions (§12); outside "dev work".
- ADR-0044 tools catalogue P3–P5: now built on `dev` (see the section at the top).
- Plan-watch misses plans written in a worktree: the plan lives on another branch until merged, so the
  fix needs a design choice (which folder and branch own the card); not a two-line fix.
- Claude-app parity and research P0–P8 plans: product plans awaiting scope approval.

Security triage: the "new" medium findings on `app.ts` (`neo-js-raw-html`) are false positives. Every
dynamic value goes through `esc`/`ltr`/`iso`/`t`; the lines moved, so their fingerprints changed.
The baseline is untouched.

---

# HANDOFF — side lanes (ADR-0057): built on dev, restart-gated

The operator approved the plan `docs/superpowers/plans/2026-10-28-side-lanes.md` (2026-10-28) and it is
built: commits 802a4e1, 81070ac, 53d4057, 96dd789, cddaed4, 8db5f68, fb4f8aa, 77f83d7 (review fixes).
Full `bun test` is green (2,385 pass) and `tsc` is clean. Not live: it needs merge + restart (ledger
v13 → v14).
- The chief of staff's rules are in `agent/CLAUDE.md` ("Side lanes"; untracked, edited in place). Until
  the restart, the running engine ignores `lane`, so briefs just queue.
- Off switch: `lanes.enabled: false` in config.json.
- Known limits (ADR-0057): the Bash text reader does not see interpreters, `$VAR` paths, `make`,
  `npm install`, `curl -o`. A `code` lane cannot run a dockerized stack.
- Engine gap found (not fixed): the plan watcher only registers plans written inside the run's own
  folder (`plan-watch.ts:47`). A plan written in a worktree (`/tmp/...`) gets no card.

---

# HANDOFF — waiting work (ADR-0054): LIVE since 2026-10-27

Released on operator approval #117ff497: master fast-forwarded to d85b638 and booted 2026-10-27 03:51
(`engine_boots` head d85b638, branch master, ledger v13, no faults). The `waiting-sweep` loop is
loaded (hourly). `settle-decisions` was applied on decision #9ee6123d: 38 cards closed, 4bb30cac and
666f1438 kept with the new `--keep` flag (backup `data/ledger.db.bak-settle-2026-10-27T05-41-26-015Z`);
a second dry run closes 0. Plan `2026-10-27-waiting-work-ship-and-settle.md` is fully ticked.

On `dev` after the release (restart-gated, not live; master not moved):
- f281544, 96df985: `settle-decisions --keep <id>,<id>` (tool only; no restart needed to use it).
- 84ad3c5: a loop's judge run counts toward `budgetUsd`; the goal's `timeoutMs` aborts the judge.
  Needs a restart.

Still open (operator):
- /home/neo is on `master` (the approved release). A 2026-10-27 reload note says the operator wants it
  kept on `dev`: confirm which branch the folder should stay on.
- ADR-0050 rollout steps 3–6 (tool skills install, worker env strip, relay, remote branch delete).
- ADR-0044 Phases 3–5 (usage ranking, recipes, skillify, enrichment loop) are not approved.
- Plans awaiting approval: claude-app feature parity, research P0-P8.
- todo #700 duplicates a built plan; 5 stale `chore/agent-sdk-*` branches; the open real questions.
- Many older plans (June–October) still show unticked boxes for work that is built; not audited.

Tests: under load avg 80–220 the full suite gives 2,301–2,304 pass with 3–10 timing failures, each
passing alone or with `--timeout 30000` (one also fails on master under the same load).
---

# HANDOFF — decision threads and closing (ADR-0053): on `dev`, restart-gated

Bugs: (A) the dispatcher filed new work under the last ended turn's thread (`pipeline.ts`
`turnCause`/`runCause` → `lastCauseOf`); (B) a thread's stored state was not re-derived when a
decision closed (`plans.ts` dismissed the old card silently); (C) plan cards closed only through their
buttons, and a todo parked on a card waited forever. Fix in ADR-0053 / spec
`docs/superpowers/specs/2026-10-26-decision-threads-and-closing.md`.
Operator steps after the restart onto `dev`: run `bun tools/threads/settle-decisions.ts
data/ledger.db` (dry run), check the list, then `--apply` (it refuses on a ledger older than the code).
The keep-open list (prod/irreversible questions, awaiting plans) still needs the operator's answers.

---

# HANDOFF — a session held at a big plan takes no brief (ADR-0052): on `dev`, restart-gated

Bug: a todo for a folder whose live session was held at a big plan (ADR-0036) was delivered into it
and marked `done` at once; the worker could only answer STOP (contantme #659/#660/#665/#666/#680).
Fix: `SessionControl.held()` from the plan watch; dispatch refuses (`plan_held`); `projectBusy`
counts a held session busy, so the todo waits `queued` and starts once the hold lifts;
`clearDecisionBlock` keeps a plan hold's block. Needs a daemon restart to go live.
Still open: contantme plan #1645 (master plan) waits for the operator's Approve & build / Drop.

---

# HANDOFF — security kit fixes (ADR-0051): on `dev`, not installed

Two fixes to `tools/security/`, found while turning the kit on in eticket-v3. Commits on `dev`:
`007c038`, `03f8645` and `7dd162a`, plus the docs commit.
- Semgrep runs in parts (`semgrepChunkFiles`, default 200), each under `semgrepTimeoutSec` (default
  1800), per repo in `.security/config.json`. A part with no result is recorded as missing:
  `baseline.json` and reports get an `incomplete` list, and later layers warn against an incomplete
  baseline.
- A recorded chained hook that is missing or not executable exits 1 (it was exit 0). A `.git/hooks`
  chain is found through the common git dir, so it runs from a linked worktree too.
- Checks: `tsc` clean; `bun test` 2255 pass, 0 fail; push scan of the 3 commits: 0 high/critical.

Operator steps: re-install the kit (`bun tools/security/install.ts --host-env dev`, from a `dev`
checkout); in eticket-v3, set `semgrepTimeoutSec`/`semgrepChunkFiles` if needed, re-run
`bun ~/.claude/security/init.ts /home/eticket-v3`, then `bash ~/.claude/security/scan.sh baseline
/home/eticket-v3` and check that `incomplete` is `[]`; re-run `init.ts` on every other repo that has
the kit, so its hooks get the fail-closed template.

---

# Earlier: agent questions + live notes (ADR-0050) and tools catalogue (ADR-0044 P1–P2): on dev, restart-gated

## Done (merged to `dev`; branch `feat/agent-messaging` kept; worktree removed)
- **Tools catalogue (ADR-0044 P1–P2):**
  - cards in `docs/tools/` with a validator test;
  - `tools/catalogue/install.ts` (tool skills);
  - the `tool_api` relay: fail-closed, capped per project, key redacted from replies;
  - `tools_for` and the dispatch tools hint.
- **Worker env scrub** (`src/engine/worker-env.ts`):
  - relay keys are always removed;
  - Neo's env-file key NAMES are recorded once per start as `worker_env_report` (mode `report`);
  - `strip` exists but is off.
- **Follow-up timing** (port of `c12c46f`): `followUp(text, "steer"|"after-turn")`.
  - The operator's words steer at the next step; engine briefs wait for the turn.
  - Verified on SDK 0.3.292 (`docs/sdk-notes.md`).
- **`project_notes ask`:**
  - a question to `main` (the company folder only) or a project;
  - answered by a read-only consult run (`src/engine/consult.ts`) that forks only an idle,
    known-Claude session, has no codebase-memory, can be aborted on a stall, and spends on the
    budget meter.
- **Live notes:** notes from main and late answers reach a running worker at its next step, quoted
  as data. They never wake an idle session.
- **Ledger:** migration v13 adds `answer`, `delivered_at`, `from_session` to `attention_items`.
- **Removed:** the rev. 1 design. A guard test (`tests/no-replaced-mechanisms.test.ts`) stops it
  coming back. ADR-0043 is amended.
- **Checks:**
  - `tsc` is clean. The full `bun test` gave 2246 pass, 0 fail. `liveness-wiring` "NEVER
    stall-aborted…" is a pre-existing flake (it fails 3/5 on plain `dev` under load).
  - Per-task reviews and the final review are clean after their fix rounds.
  - Security review: no findings in the diff.
  - Push scan: 0 critical. It found 2 new HIGH in transitive deps (body-parser 2.3.0, zod 4.4.3),
    the same on `dev` and master. Fixed with `overrides` in `package.json` (body-parser 2.4.0,
    zod 4.6.7). The re-scan has 0 high. The open mediums (fast-uri, hono, ip-address and 3
    semgrep lines) are in code or deps this branch did not change.

## Next steps (operator)
1. Merge `dev` → master and restart (permission needed). Ledger migration: v11 → v13, with
   automatic backups.
2. Install the tool skills: `bun tools/catalogue/install.ts` (it writes `~/.claude/skills`; no
   restart needed).
3. Read the `worker_env_report` key names, set `tools.workerEnv.inherit`, then
   `tools.workerEnv.engineSecrets: "strip"`, then restart.
4. Relay: before `tools.relayEnabled: true`, bound the reply body read and run `findSecret` on
   replies (deferred). Then ScaleDown → `active` (DPA + quota).
5. Decide on `origin/claude/project-thread-n3xiqw`: `c12c46f` is ported. Its other 4 commits are
   typed-answer routing, yes/no answering an Allow/Deny, Telegram line order and api-retry backoff.
6. Known limit (ADR-0050): workers run as root with Bash, so the engine boundary holds at the tool
   level only. A separate worker uid closes it.

---

# Earlier: waiting threads (ADR-0045) + project notes (ADR-0043)

## Goal
Finished threads must leave WAITING. An hourly loop re-checks WAITING threads and reminds the
operator once, only when the list changes.

## Done (on `dev`, restart-gated)
- **Root cause:** a decision closes only through its own card (tap or reply to the card). The
  operator answers elsewhere: a new message (a new thread), a re-ask under a new id, or chat that the
  worker acts on. Nothing closed the original question, so `deriveThreadState`
  (`src/engine/thread-state.ts:18`) kept the thread `waiting`. ADR-0038 (on dev since 10-15, not
  live) would settle only 1 of 20.
- **Fix (ADR-0045):** `src/engine/waiting-sweep.ts` + CLI `tools/threads/sweep.ts`:
  - A decision closes only on evidence the engine checks: a commit or tracked file newer than the
    question.
  - The worker is offered only the decisions whose repository moved.
  - One reminder is sent, only when the list changed.
  - Loops gained `report: "goal"`, and a command goal keeps its output.
  - `supersedeDecision` cancels the todos parked on the decision.
- **Loop:** `docs/loops/waiting-sweep.json`, cron `0 * * * *`. It is NOT loaded yet.
- **Cleanup, applied to the live ledger 2026-10-22:** `tools/oneoff/2026-10-22-close-done-waiting-threads.ts`.
  - Backup: `data/ledger.db.bak-2026-10-22-waiting-sweep-1792684504336`.
  - 14 decisions superseded. 9 threads went to done (m9g0b m74i2 ma18s mae06 m9ygk macay m9pfe
    m9piu m9yn1).
  - Todos #406 #413 #418 cancelled. The SOS plan was marked done.
  - The 14 asks that stay open were seeded as judgements.
  - WAITING threads: 21 → 12. Evidence: `docs/investigations/2026-10-22-waiting-threads.md`.
- Tests: 2010 pass. `tsc` clean. Security review: no findings. Code review: findings fixed.
- Earlier on dev: project notes (ADR-0043), test temp root (ADR-0042).

## Next steps (operator)
1. Merge `dev` → master, then restart neo.service, with the operator's permission. Never restart
   without it.
2. After the restart, run `bun tools/create-loop.ts docs/loops/waiting-sweep.json` (loads the hourly
   loop). Do not run it before: dev code would migrate the live ledger to v12 under the v11 daemon.
3. Rotate the sandbox password that the operator typed in plain text in thread m9ytv. It is stored
   in the ledger.

## Still waiting for the operator (10 + 1 unclear + 1 live approval)
m7hji, m7ijm, m9snq ×2, m9ytv ×2, ma71j, ma8ox (plan), m7wys, maby3, mab0w (2 plans), m8k9f.
Unclear: m7nk8. Live approval: maeue. The asks are in the investigation doc.

## Gotchas
- The sweep CLI writes the ledger from its own process and cannot see live sessions. The daemon
  corrects a thread on its next line.
- Commit messages: write them to a file and use `git commit -F`.
- A worktree needs a `node_modules` symlink. Remove the link before `git worktree remove`.

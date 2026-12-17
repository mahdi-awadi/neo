# Neo Solo implementation and evidence

The tracker has 44 tickets. N01–N12 passed their local acceptance checks. N13 needs a specific dev checkout, eligible subscription terms and spending settings confirmed by its operator. N14–N16 and the final rollout review need real observations. Later software and local rehearsals can be inspected now. They do not grant authority to launch a trial or change production.

The goal is to save active developer time while preserving the existing Claude and ChatGPT subscriptions. The current reference is $200 plus $100 per month, based on the operator's report. No additional subscription was purchased or changed. A faster local benchmark cannot establish lower spend or a tenfold improvement.

## Start with the ten-project demo

Follow the [README](../README.md#try-the-multi-project-workspace) for a temporary loopback session. The [workspace](workspace.md), [mobile companion](mobile.md), [schema checks](solo-learning.md), [service evidence](service-evidence.md), [connection broker](connection-rehearsal.md), [trial recorder](solo-pilot.md) and [recovery utility](solo-operations.md) have separate guides. Keep secrets, evidence and backups outside worker mounts.

## Verification

- Run `bunx tsc --noEmit`, the root Bun test groups and the nested web typecheck. Run the browser files separately with Chromium installed. Set `NEO_SHOTS_DIR` to a private directory for browser evidence. Confirm actual pass counts because browser tests can skip when dependencies are unavailable.
- Run `tools/console-demo/check-container.sh` for the isolated login, bundle, ten-project list, phone pairing and revocation checks. Follow the mobile guide for Node, Expo and the offline container.
- Use the [scheduler lab](../tools/scheduler-lab/README.md), [worker replay](../tools/worker-lab/README.md) and [runtime decision](adr/0133-keep-a-single-scheduler.md) together. Both labs use generated work and no provider transport.
- The local change-set and deployment harnesses are separate opt-in integration tests. They use temporary repositories and disposable infrastructure. Keep real SDK probes disabled in credential-free runs.
- See the [original ticket criteria](superpowers/plans/neo-solo-backlog.json) and [dependency-aware progress](superpowers/plans/neo-solo-progress.json). An open ticket can have useful tested software pending an independent decision or real evidence.

## Remaining tickets and local results

| Ticket | Local state | Result and remaining evidence |
| --- | --- | --- |
| N13 · Approve one private pilot scope | Trial recorder | The private journal refuses incomplete scope, unsupported routes and ambient paid keys. No eligible account or project consent was recorded. See docs/solo-pilot.md. |
| N14 · Try one project in observation mode | Needs observations | The paired stopwatch and evidence journal are available. The blank trial has zero observations. Three matched pairs on one approved project remain. |
| N15 · Expand to three active projects | Needs observations | The review checks cohort continuity, uniqueness, comparable tasks and safety. Nine cumulative real pairs on three approved projects remain. |
| N16 · Decide whether Neo beats direct use | Needs a decision | Thirty pairs on ten projects, at least twenty joint successes, at least 30% lower median active time, comparable verification, no extra spend or safety incidents and an operator decision remain outstanding. |
| N17 · Choose the smallest runtime that wins | Design | ADR 0133 records the runtime and failure boundaries. Keep the existing Bun scheduler active while a real bottleneck and cost case remain unproven. |
| N18 · Build a durable Go queue in isolation | Isolated lab | The Go queue passed race tests, process termination at four boundaries and a PostgreSQL dump, fresh restore and migration replay. No daemon connects to the lab. |
| N19 · Keep the two SDKs behind one contract | Isolated lab | Both scripted SDK transports emitted validated success and cancellation traces. TypeScript and Go reject malformed frames. Provider credentials and real model calls were excluded. |
| N20 · Fence writers, credentials and environments | Isolated lab | The container refused a foreign project, API billing, write access and an expired epoch for both adapters. The PostgreSQL lab rejects replayed grants. Resource limits and independent live isolation review remain unverified. |
| N21 · Compare both schedulers without dispatch | Isolated lab | At ten projects the p90 was 23.52 ms for Bun to a scripted worker, 7.86 ms for Go to a lease and 9.37 ms for a Go lease after reconnect. Different endpoints preclude an end-to-end speed claim. |
| N22 · Rehearse cutover and reversal | Isolated lab | Reversal completed 42 generated jobs across three cohorts with 14 simulated receipts and zero unresolved effects. Shared-database fencing does not establish a safe cross-database transfer. |
| N23 · Choose the pilot runtime | Needs a decision | Bun stays the only scheduler. No pilot migration, operator selection or live rollback window has occurred. |
| N24 · Model products, repositories and environments | Local implementation | The accepted product graph maps exact identities and affected consumers. Ambiguous checkout names, unknown targets and cross-environment identities fail closed. See docs/workspace.md. |
| N25 · Run a multi-repository change safely | Local integration | Six local change-set tests exercised temporary repositories, a failing Android check, scoped replay and an iOS compatibility hold. No user repositories were used. |
| N26 · Prove promotion with immutable artifacts | Rehearsal | The workspace checks manifest identity, image digests and revision-bound verification. Promotion and rollback use synthetic artifacts. Production isolation remains unverified. |
| N27 · Give Neo recurring responsibilities | Partial | Recurring CI goals narrow an existing signed trigger. They deduplicate failed runs, enforce daily limits and emit holds. Specialist routing and independent outcome grading are outside this flow. |
| N28 · Build a shared web workspace | Local implementation | The authenticated React workspace passed English and Arabic phone and desktop browser tests, stale answers, keyboard navigation and automated accessibility checks. Both static JS bundles support gzip. |
| N29 · Refresh technical knowledge only when needed | Local implementation | The local schema checker records source identity, expiry and uncertainty. Repeating an unchanged schema batch required zero schema reads. No remote crawler or continuous model use is enabled. |
| N30 · Learn only from verified corrections | Local implementation | Correction trials compare distinct training and evaluation data, record scoped receipts, reject protected changes and support expiry and reversal. They do not modify live agent policy automatically. |
| N31 · Add connection settings and secret isolation | Local implementation | The connection CLI supports configuration, protected credential input, scoped revisions, rotation and revocation. Grants are owner-only plaintext. Workers need a separate filesystem boundary. See docs/connection-rehearsal.md. |
| N32 · Support project-scoped MCP servers | Partial | The shared broker permits pinned zero-argument read-only HTTPS MCP tools. Loopback TLS checks passed. No stdio servers, streaming tools, writes or live SDK tool injection were enabled. |
| N33 · Support typed APIs and signed events | Local implementation | Typed GET responses and signed-event checks enforce scope, replay protection and bounded output. Live requests are disabled in Solo. No external account was contacted. |
| N34 · Connect code review and CI evidence | Fixture verified | Imported GitHub Actions evidence is associated with a revision and deduplicated. No pipeline was started. Live provider and broader pull request coverage remain unverified. |
| N35 · Connect Google Cloud and Firebase | Fixture verified | Read-only Cloud Run and Firebase App Distribution projections separate the target and environment. No billable polling or cloud connection was tested. |
| N36 · Connect Google Play releases | Fixture verified | Play projections distinguish tracks and rollout state on an existing edit. No edit creation, signing, promotion or store access occurred. |
| N37 · Connect Apple Developer and TestFlight | Fixture verified | App Store Connect and TestFlight projections show release and beta review status. The revision mapping is operator-supplied. No submission or signing occurred. |
| N38 · Connect Meta developer apps | Fixture verified | Meta subscription observations and signature refusal paths use local fixtures. App-to-revision mapping needs operator review. No posting or messaging was enabled. |
| N39 · Link incidents and issue tracking | Fixture verified | Incident evidence supports Sentry and issue export correlation, scoped deduplication and revocation. No live issue or comment was created. See docs/service-evidence.md. |
| N40 · Build the iOS and Android companion | Development build | Expo exported both Hermes bundles. The iOS and Android presets, English and Arabic screens and five in-memory server cases passed. Native builds, physical devices, assistive technology and OS controls remain unverified. |
| N41 · Approve the exact change from a phone | Partial | A short-lived grant permits a single answer to an ordinary non-resuming question. Checkout, revision, proof, expiry, read-only mode and revocation are enforced. Sensitive and release approvals remain unavailable from the phone. |
| N42 · Rehearse operations on one host | Local recovery | A fresh restore recovered all ten generated queue items. Tampering, incorrect scope, unrelated SQLite schemas and existing destinations were refused. Host recovery targets and cost require a real host. See docs/solo-operations.md. |
| N43 · Run a staged release rehearsal | Rehearsal | Six local Docker deployment checks passed, including a severe breach rollback and a forward-only migration hold. Mobile exports are unsigned. Real channel credentials, artifact signing and store rehearsals remain outstanding. |
| N44 · Review the limited rollout and costs | Needs billing evidence | The rollout evaluator reports pending with no measured savings. There is no live cohort, billing cycle, release approval or invoice comparison. Both subscriptions remain unchanged. |

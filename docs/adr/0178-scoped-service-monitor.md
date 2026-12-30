# ADR-0178 · Scoped service monitoring through existing connections

## Decision

Run an opt-in monitor pass through the same provider catalogue, connection store, grant checks, HTTPS client and normalized evidence store as manual captures. Keep the single Bun and SQLite scheduler in [ADR-0133](0133-keep-a-single-scheduler.md). The disabled recipe delegates only the bounded tick to an operator-controlled installation. A protected command accepts one already received signed GitHub event. Both paths use the same observation and checkpoint rules.

Use a bounded document in the existing ledger for due times, failure backoff, transition checkpoints and expiring leases. Publish each normalized transition and its checkpoint in one ledger transaction. The service evidence row bears the lease and exact checkout binding, so a later valid tick can reconcile an interrupted finish. Frequent numeric changes refresh the measured value only. A signed delivery keeps its provider time and has a separate replay identity.

The status graph joins independent live-read facts on approved scope, checkout, revision, identifiers and time window. It reports measured conditions, including the finished deployment job. Causation, the serving revision and release readiness require independent verification. Workspace projections expire monitored evidence on its configured freshness horizon and verify the referenced checkout.

## Execution boundary

Autonomous execution requires a private manifest, known distinct worker UIDs, current revision pins and the existing Solo checks. The account, executable, source, configuration, file stores and any receiver require operator control. Use independent mount and host isolation when a worker can gain host authority, as described in [ADR-0172](0172-codex-workers-without-sandbox.md).

Existing provider approval paths remain separate from monitor configuration. The monitor has a read-only capability and no provider write path. Leave the loop disabled until the operator verifies isolation and explicitly authorizes activation. Local acceptance uses controlled Git, SQLite, DNS and HTTPS fixtures without connecting to providers.

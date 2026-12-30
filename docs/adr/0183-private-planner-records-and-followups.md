# 0183 · Private Planner records and follow-ups

Accepted for local development on 2026-12-30. Extends [ADR 0137](0137-email-and-planner.md) and roadmap issue #14 points 39–40.

## Decision

Keep the existing Planner SQLite database and authenticated Workspace endpoint. Use additive tables for scoped obligations, notices, operation receipts, financial attestations and hands-on intervals. Existing manual company items retain their local-day interpretation and USD/EUR/GBP open balances. The new tables use server UTC dates and exact currency minor units.

Project records carry the canonical development checkout identity from the Workspace portfolio resolver. The authenticated request and the guarded daemon heartbeat check current unambiguous checkout identities. A change of directory identity holds the old scope. Held records remain in the private store. The daemon shares the same store as the web request, and the heartbeat stops using it when the daemon begins draining.

A separately enabled heartbeat step atomically materializes one local inbox notice for each due obligation ID, scope, revision and UTC follow-up date. It accounts for overdue occurrences after downtime. Completion and rescheduling atomically resolve the old notice. The browser only reads this inbox. The journal's synthetic sink seam distinguishes an attempted handoff from an acknowledged one and retries only a known non-delivery. Neo's daemon supplies no sink beyond the SQLite inbox.

Keep dated costs, realized revenue, outstanding obligations and alternative quotes distinct. Save the original draft with an opaque evidence reference and line. Confirmation checks the scope, saved revision and exact content digest, and records the server time. Corrections atomically supersede the earlier amount when confirmed. A reserved evidence line can be reused within its correction chain. A discarded unconfirmed draft releases its claim. Record unrounded minor units using supported currency exponents and bound the amounts and read windows for safe aggregation. A quote can include a separate fee amount in the same currency for the quoted period. Explicit zero is a valid observation.

Record completed operator hands-on intervals only for project scopes. Reject future timestamps, source reuse and overlaps across all project identities. Project reporting uses intervals entirely inside the reporting window.

## Consequences

The database and SQLite sidecars must be private and owned by the daemon user. Planner stays outside project snapshots, Companion, workers, operational logs, the shared ledger and the default history backup. The Planner endpoint keeps admin sessions, same-origin and CSRF checks, bounded request bodies, request receipts, stale-write conflicts and private no-store responses. Currency and window settings are daemon configuration.

Confirmed facts describe the operator's attestation. External verification, account integrations and payment or communications actions require separate scope and authority. The dashboard can derive read-only views from the private scoped facts.

Local tests use disposable stores, injected clocks, a synthetic receipt sink and authenticated Workspace fixtures. They establish migration, restart recovery, scope checks, confirmation and money precision under those conditions. Live notices, actual company figures and ongoing runtime operation require their own authorized evidence.

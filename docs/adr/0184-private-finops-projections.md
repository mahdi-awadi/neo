# 0184 · Private FinOps projections

Accepted for local development on 2026-12-30. Extends
[ADR 0183](0183-private-planner-records-and-followups.md) and
[ADR 0178](0178-scoped-service-monitor.md).

## Decision

Project the scoped portfolio and confirmed financial evidence from the existing Planner
endpoint. Derive delivery, queue and incident facts from existing ledger read surfaces. Keep
finance and hands-on records in the Planner database. The result uses the existing operator
session and transport. Scheduled work, payment and external actions have separate controls.

Sample history belongs to the existing monitor checkpoint transaction. With the optional
review policy enabled, it retains bounded normalized read samples keyed by exact pin, scope,
account, resource and revision. The private dashboard uses a read-only monitor handle and
verifies the latest current checkpoint before using that history. This reuses the service
adapter's provenance and grant checks.

Keep capacity and quote review as a deterministic read projection. Advice includes the
observation window, reasons and expiry. It carries no runnable change. Only exact same-period
and same-currency quotes with confirmed fees contribute a quoted difference.

## Consequences

The sample history is bounded and changing pins starts a new evidence window. The dashboard
shows gaps and preserves unavailable measures. An observed availability ratio covers the
sampled checks. Operator-reviewed grouping and headroom screen candidates for review.
See [FinOps setup and interpretation](../finops.md).

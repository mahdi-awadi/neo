# ADR-0176: Workspace portfolio and due work

**Status:** Implemented for local verification (2026-12-30).

## Context

Workspace activity answers what is running or needs an operator. The operator also needs to rank dated work across projects, record ownership and acceptance, and review one explicit delegation.

## Decision

Store one bounded, versioned roadmap document in existing SQLite metadata per project name and canonical checkout. Independent checkout stamps and revision checks protect saves. Stable task IDs relate milestones, epics, dependencies, and immutable plan or queue contracts. The plan registry keeps approvals. The queue binds its receipt and the roadmap revision atomically before any launch, checks the same assignment during recovery, and transfers the receipt to continuations in the existing continuation transaction.

The authenticated Workspace read builds the portfolio in its existing snapshot and bounds the result with the same project selection. It joins linked tasks directly to exact order, revision, accepted policy and verification facts. It displays public proof references and typed actions, with health read from the project overview. The operator-facing plan and acceptance actions stay in Console and the queue.

The existing heartbeat records durable follow-up transitions, and the attention digest records local daily and weekly cuts from the same portfolio projection. External inclusion requires its own opt-in. Scheduled reports retain delivery outcomes and remain available locally when posting fails.

## Consequences

The design uses the existing SQLite database, project registry, queue, approval actions, read journal and digest cadence. It requires the Workspace flag. Evidence must pass the configured verification and acceptance gates before it can unblock dependencies. Plan-bound tasks without a matching queue profile and acceptance contract stay unverified. Cross-project dependencies continue to use accepted compatibility evidence. Scope changes and local checks do not establish deployment, live delivery, or measured operator savings.

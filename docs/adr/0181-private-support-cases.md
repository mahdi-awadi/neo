# ADR 0181 · Private support cases and exact resolution evidence

## Context

The legacy Inbox is a message and reply drafting interface. The roadmap adds durable customer obligations, confirmed project/customer ownership, independent engineering evidence and optional delegated triage. The existing Workspace and operating evidence already have distinct authority for task admission, verification, release and recovery.

## Decision

Store support cases, source membership, attachments, reply versions, approvals and audit in private Inbox tables, using one SQLite transaction and a case revision for each mutation. Keep previously managed messages fenced from historical Inbox tools. Require explicit human assignment, grouping and classification. Retain protected GitHub observations as scope-bound references.

The case links only to an existing exact Workspace task and freezes its criteria and assignment identity. The case reads current plan, todo, order, verification and current policy evidence to project verified development work. Bugs require observed base assertion failure and matching green head, review and tester evidence. Incident links freeze the operator-confirmed development or production environment. Operational recovery requires an exact observed result for that environment from the isolated operations evidence reader. Unknown scope or evidence holds the case for review. The operator accepts the outcome, then approves each exact recipient-bound draft separately.

A separately enabled staff bearer is hashed, short-lived, revocable and bound to the issuer, employee subject, role and case scope. Staff reads expose only structured metadata. Staff triage and drafts remain proposals until an authenticated operator confirms or stages them. Recheck capability and current scope after streaming a proposal body. All support content and audit metadata remain outside the engineering ledger and agent context.

## Consequences

The gateway can retry a durable receipt and operators can trace each underlying request through a grouped case. Engineering and operations retain their existing policy and approvals. Case approval remains a private record for manual handling. Worker isolation is a prerequisite for using private operator storage with real customer data.

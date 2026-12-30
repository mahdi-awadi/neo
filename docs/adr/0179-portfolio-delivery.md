# ADR-0179 Portfolio delivery profiles and evidence

**Status** Implemented for local verification on 2026-12-30.

## Context

Workspace portfolio already binds tasks to ordinary queue records and reviewed plans. Verification, PR reactions, connection receipts and deployment tracking have separate owners. An operator needs to route a task and understand exactly which delivery step has evidence.

## Decision

Store the optional specialist and requested size on the existing portfolio task. Keep the accountable owner separate. The governed queue receives one brief with the selected scope, deliverable and evidence requirements. Validate the choice against the task's work kind. Keep the operator's criteria as ordered acceptance items and preserve the original profile on queue continuations. The plan registry, provider and worker profiles, policy, budget and verification keep their existing responsibilities. QA and code review work may produce evidence. The established independent tester and reviewer satisfy their own gates.

Bind verifier reuse and durable evidence to the canonical ordered acceptance contract, exact scope and base/head. Recheck the admitted operator criteria at launch. A local delivery pass requires the existing engine evidence for every required gate and an operator pass bound to that verification ID. Fresh verification can replace the prior pass only through the existing operator acceptance path. Verification that depends on captures, browse, tester or held-out evidence rereads that evidence on each run. Cache reuse for revision-bound inputs stays scoped to the verifier owner.

Request quick for documentation, standard for ordinary work and big for migrations. An operator may request a higher size. The existing resolver applies forced sizes and the guard applies sensitive paths and commands. The portfolio defaults to a one-service standard limit using the existing service-marker inventory. Explicit configuration can override the portfolio limit. Existing project rules and exceptions apply.

Attach read-only delivery facts to the linked item in Workspace. Read a bounded set of PR links and PR events, current monitored GitHub receipts bound to the exact checkout and the current scoped Neo deployment record. Match checkout, project, owner, PR identity and checked revision. Select the newest GitHub attempt for each run. Successful monitored workflow runs leave the complete PR checks unconfirmed. Clearance needs a current full checks report on the exact head with no failures and current approval. A durable same-head failed check stays unresolved until such a report supersedes it. Closed and paused links stay at the pull-request evidence check. Confirm changes of revision with separately recorded exact checks for the merge SHA. Verify the release manifest, pinned digests, exact verification, recorded approval timing and current live deploy identity before displaying a recorded release. Keep health samples distinct from task behavior.

## Consequences

The operator can identify the next evidence check from the existing portfolio details. The delivery read adds no execution or approval control. Reports remain unknown when scope, revision, attempt or evidence cannot be confirmed. Historic unbound local receipts and legacy GitHub exports cannot advance delivery. Generic runtime health can inform operations, while observing the agreed task behavior requires its own revision-bound evidence source.

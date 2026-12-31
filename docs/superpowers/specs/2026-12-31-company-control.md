# Company authority and operator corrections

Design checkpoint for Neo engineering todo #2380, awaiting **Approve & build**.
Development only. Task #2379 has ended with `cd7b99e9` preserved. Proposed
decisions are recorded in
[ADR 0186](../../adr/0186-company-authority.md) and
[ADR 0187](../../adr/0187-codex-corrections.md).

## Company and engineering workers

Plain text keeps the company as its default recipient. The company can interpret,
plan, inspect bounded evidence, report and use Neo's management and dispatch
tools. Its role follows the engine's resolved company identity across launch,
resume and automatic wake. Its worker uses governed Claude, with explicit
management-tool permissions. The named project worker owns code implementation.
The canonical Neo project and company folders represent distinct identities.
If provider policy prohibits governed Claude, the company reports a hold and
preserves the configured billing policy and its tool restrictions.

## Operator control messages

Use the existing session control interface to distinguish an operator control
message from ordinary follow-ups. `handleMessage` supplies explicit operator
origin when an operator addresses a busy session. The usual message works
without a new command. Project notes, dispatcher wake, `project_message` and
after-turn traffic cannot claim operator origin. The delivery adapter owns ordering, safe
checkpoint admission and acknowledgement. Stable inputs retain their cause
and owning session, order and todo through resume. Delivery and attribution
advance using the same input identity.

Codex may use its per-turn abort signal once the correction is durable, the
SDK thread is known, and the engine has affirmative evidence that no protected
operation, approval wait, or active or uncertain tool execution blocks it.
Finish the old stream and close its resources before starting the correction in
a fresh turn on the same thread. An outstanding ordinary message stays queued.
Explicit stops and writer conflicts retain their existing handling.

Persist accepted Codex inputs before confirming receipt. The ledger may replay
an input with known non-acceptance, and may recognize delivery by a durable
provider receipt or uniquely identified recorded input. The ledger and SDK
cannot commit together. If the evidence is inconclusive, retain the input in
an operator-visible hold rather than guessing whether to replay it.

## Acceptance criteria

1. A plain message reaches the company, and its real dispatch tool sends the
   named project an order with the original cause and work class.
2. Dispatch to `neo` reaches its engineering worker. Canonical aliases of the
   company folder cannot obtain engineering authority.
3. Company launch, resume and wake deny native shell, edits, writes, helpers
   and foreign tools before project trust. Management, dispatch and bounded
   evidence tools remain available. A policy-prohibited company launch is
   held with an accurate reason and unchanged billing policy.
4. An operator control message takes priority on busy Codex. Ordinary inputs
   and engine-generated messages cannot trigger Codex preemption. Ordinary
   inputs keep after-turn order, and Claude keeps native next-step and after-turn timing.
5. Codex persists the correction before aborting. With a known thread and
   a safe checkpoint, it drains the old turn and starts a fresh turn on the
   same thread without replaying the interrupted prompt.
6. Approval waits, production operations, migrations and active or uncertain
   tool execution defer the interrupt until there is affirmative evidence of
   a safe checkpoint.
7. Priority preserves message and cause identity. Repeated delivery of one
   input ID is deduplicated. Separate IDs with identical text remain separate.
8. Reopening durable state recovers pending inputs under their own task.
   Delivered inputs remain acknowledged. Uncertain acceptance is retained
   in a visible hold until reconciliation can establish a safe action.
9. Notices accurately describe native next-step, safe checkpoint, protected
   hold and after-turn timing. Changed console strings have Arabic and English
   catalogue entries.

# Company authority and operator corrections

Design checkpoint for Neo engineering todo #2380, awaiting **Approve & build**.
Development only. This revision supersedes v1. Before editing files that
overlap task #2379, require independent clean-checkout review and passing
full serial verification for `cd7b99e9` and any follow-up fix. The initial
review and suite found failures, so overlapping edits remain held. Proposed
decisions are recorded in
[ADR 0186](../../adr/0186-company-authority.md) and
[ADR 0187](../../adr/0187-codex-corrections.md).

## Company and engineering workers

Plain text keeps the company as its default recipient. The company can interpret,
plan, inspect bounded evidence, report and use Neo's management and dispatch
tools. Its role follows the engine's resolved company identity across launch,
resume and automatic wake. Claude and Codex are selectable. Those paths
preserve the chosen provider, account and billing mode, and resume only a
compatible thread. A policy or enforcement failure holds that selection and
reports the specific cause and a safe next action. The named project worker owns code implementation.
The canonical Neo project and company folders represent distinct identities.

Claude uses both governor checks and only the allowlisted Neo management tools.
Codex needs a company-only exception to ADR 0172 backed by effective denial
tests on the installed 0.180.0 SDK and CLI. Read-only sandboxing, disabled
shell, an isolated context and a Neo MCP allowlist are a candidate. The proof
must exercise built-in edit refusal, helper denial and ambient access, and
preserve working dispatch. There is no general tool allowlist on which to rely.
The launcher must hold unless these restrictions are verified.

## Operator control messages

Make ordinary Send after-turn for both SDKs, including messages addressed to
a busy session and API requests that omit timing.
Each web composer offers a separate one-message urgent action carried through
`POST /msg`; Telegram uses a clear explicit opt-in where available. Validate
the authenticated operator, target session and stable input identity at
admission. Invalid or stale targets must get an accurate refusal. Project notes,
dispatcher wake, `project_message` and ordinary traffic cannot gain priority.
The delivery adapter owns ordering, checkpoint admission and acknowledgement.
Inputs retain their cause, owning session, order and todo, and staged
attachments through resume. Confirm urgent acceptance only after persistence.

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
2. Both selectable company SDKs can dispatch to the named `neo` engineering
   worker. The company cannot execute project code, and canonical aliases of
   the company folder cannot obtain engineering authority.
3. Company launch, resume and wake retain the selected Claude or Codex account
   and billing mode and deny shell, edits, writes, helpers and ambient or
   foreign tools. Both Claude hooks deny before project trust. The installed
   Codex launcher must prove equivalent denial with working dispatch before
   the company-only exception is enabled. Unsupported-capability holds report
   the specific cause and a safe remediation.
   When a usable Codex manager is selected, Claude rate limits cause zero
   Claude launches and no warning or hold on the Codex manager.
4. An authenticated operator can opt into urgency for one addressed message
   through web and `POST /msg`, or eligible Telegram input. Ordinary sends on
   both SDKs, including omitted API timing, use after-turn delivery. Only
   explicit urgency uses Claude's next-step or a safe Codex checkpoint.
5. Codex persists the correction before aborting. With a known thread and
   a safe checkpoint, it drains the old turn and starts a fresh turn on the
   same thread without replaying the interrupted prompt.
6. Approval waits, production operations, migrations and active or uncertain
   tool execution defer the interrupt until there is affirmative evidence of
   a safe checkpoint.
7. Priority preserves target, message and cause identity. An urgent receipt
   follows durable validation and acceptance. Repeated delivery of one input
   ID is deduplicated. Separate IDs with identical text remain separate.
8. Reopening durable state recovers pending inputs under their own task.
   Delivered inputs remain acknowledged. Uncertain acceptance is retained
   in a visible hold until reconciliation can establish a safe action.
9. Notices accurately describe native next-step, safe checkpoint, protected
   hold and after-turn timing. Changed console strings have Arabic and English
   catalogue entries.

# 0187 · Codex operator corrections resume at a safe checkpoint

Proposed, awaiting **Approve & build** as of 2026-12-31.

## Context

The installed `@openai/codex-sdk` 0.180.0 exports `Thread.run`,
`Thread.runStreamed`, an abort signal and thread resume. Its streaming runner
passes one prompt to `codex exec` and closes stdin. The SDK has no live steering
or delivery idempotency key. App Server exposes a separate protocol.

## Decision

An explicit operator control message can preempt an ordinary Codex turn at
a safe checkpoint. Persist accepted inputs in the existing SQLite ledger
with their identity, originating message and owning work. Drain the interrupted
stream and turn resources, then start a fresh turn in the same SDK thread.
Preserve the relative order of inputs within each priority and the existing
normal after-turn path. Explicitly urgent Claude input uses native next-step delivery.

Make ordinary Send after-turn for both SDKs, including messages addressed to a
busy session and API requests that omit timing.
Use a distinct one-message urgent intent in the web composers and `POST /msg`,
with explicit opt-in on Telegram where available. Authenticate the operator,
validate the selected session and bind the request to a stable input ID.
Project notes, dispatcher wake, `project_message` and ordinary traffic cannot
acquire urgent intent. Confirm acceptance only after durable admission.

The SDK abort signal is allowed only after the control message is durable,
the thread is known and the engine has affirmative evidence that there is no
protected operation, approval wait, active or uncertain tool execution.
Reconcile ambiguous delivery with durable provider evidence of acceptance or
non-acceptance. When the evidence is inconclusive, retain the input and surface
the hold. The SQLite claim and provider acceptance cannot commit atomically.

## Alternatives

Putting the correction at the front of the ordinary queue still waits for
the current turn to finish. Aborting every turn can cut off protected work.
Switching to App Server would replace the current adapter and permission
integration. SQLite already stores work ownership and supports transactional
claims without a new queue service.

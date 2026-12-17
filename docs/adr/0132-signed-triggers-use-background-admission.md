# 0132 · Signed triggers use background admission

## Status

Implemented locally with synthetic events, a stub worker and temporary ledgers.
This changes the delivery and loop admission rules in ADR-0118. Triggers remain off by default.

## Decision

An authenticated event may request only its configured action. The project, prompt,
owner, outcome check, tools and spending limits remain under operator control.
The event cannot clear a queue pause, approve an escalation or switch an observed loop to live.

GitHub signs the raw body. The delivery ID travels separately in a header.
Remember both the ID and a SHA-256 digest of the signed bytes, scoped to the trigger.
A match on either identifies a replay. Keep reading older ID-only receipts and
retain the last 500 deliveries per trigger. Concurrent submissions sharing a ledger
reserve both identifiers while queueing. A pending duplicate receives a retryable
`503`, since the first request might fail. A confirmed duplicate receives `200`.

For time-sensitive GitHub work, set `maxAgeMs` on that trigger. A positive integer
of `900000` allows events younger than 15 minutes. Use the signed
`workflow_run.updated_at`, `comment.created_at` or `issue.updated_at` field for the
respective event. A missing, invalid, future or expired timestamp records
`trigger_ignored` and returns `202` without starting work. Omit the setting to
preserve the existing behavior. The email adapter has no authenticated timestamp,
so an email definition with this setting is rejected.

For a project todo, the main queue reports the retained todo ID directly.
An operator-facing reply may describe a refusal. It cannot prove acceptance.
For a loop, check suspension, native checkout ownership, background holds, active
hook work, conflicting sessions and the loop's daily budget before launching.
Use the scheduled fire controller for observe mode, deterministic gates, checks,
quiet-run alerts and the loop audit row. A loop with a per-fire token limit must
fit the remaining daily allocation. When only a daily limit is set, apply the
remaining amount as the per-fire limit. An admission refusal records
`trigger_failed` and returns `503`, so a sender can retry later.

## Limits and recovery

A successful receipt means Neo accepted the work. Check the todo or loop run for
its actual outcome. Spending checks run between iterations and cannot interrupt
one provider request that exceeds its estimate. Concurrent submissions share the
in-flight guard within one daemon. A process crash between queueing and persisting
the delivery receipt can still require manual reconciliation. Only the remembered
deliveries have durable replay protection.

Use `/loop <name> off` to suspend background launches. The operator can still run
the loop manually. Disable triggers in private configuration for a broader stop.
Run the local tests with `bun --no-env-file test --timeout 30000 ./tests/triggers.test.ts ./tests/trigger-loop.test.ts ./tests/todo-queue.test.ts`.

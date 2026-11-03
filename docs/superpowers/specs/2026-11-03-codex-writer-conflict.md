# Codex writer-conflict recovery — specification

## Evidence and authority

Read-only Neo ledger inspection confirmed #1125, #1146 and #1147 failed on SDK thread
`01a19711-331c-7021-b4ec-a172f8302f05` with `already has an active writer` and `thread/resume`
error -32600. #1146/#1147 have no failure classification; the caught stream error returns no
`apiError`, then default queue continuation drains to the next todo. Other streamed error shapes
can instead become retryable `api:unknown`. Both paths need the same ownership outcome.

An existing #1149 was initially observed running; the final read-only check found it done, with
no running/queued/retry/waiting eTicket todos and no project pause. #1125/#1146/#1147 remain failed.
This does not verify SDK writer ownership or recover those failed todos.
A session start at 11:37:16 has no recorded outcome,
but that is not proof of lock ownership. The SDK rollout metadata was last modified 11:46:47;
host processes are not visible in this worker's PID namespace and systemd D-Bus is denied. Treat
the owner as potentially active, never as a proven stale lock. eTicket's read-only Git snapshot
shows HEAD `d4ea8cc8b7e51eb715686a521defa55ab1a22997`, nine dirty entries (five untracked), newer
than the supplied `66662124d` lead. No eTicket file/index/database/runtime is modified here.

Only local Neo code/tests/docs/commits and supported coordination are authorized. #1142 forbids
push/merge/CI-CD/publication/deploy/restart. No lock deletion, arbitrary process kill, live-ledger
mutation or duplicate brief. Notes #803–805 establish missing controls/ownership, not recovery.

## Interface

One pure matcher `isCodexWriterConflict(message: string): boolean` recognizes the specific thread
active-writer wording, not code -32600 alone. `RunResult.sessionConflict?: boolean` is separate
from API errors and unknown/missing resume IDs. Dispatch emits failure `session_conflict`.
The existing project pause holds a stable todo-specific reason; no new table or writer service.

## Acceptance criteria

- Stream item errors, failed turns, error events and thrown stream/resume/start failures produce
  `ok:false`, the unchanged resume/session ID, `sessionConflict:true`, and no API retry classification.
  A later completion event does not turn the ownership failure into success.
- Generic -32600/other errors retain existing handling. A conflict never starts a fresh thread,
  clears the saved session, interrupts an owner or runs a new brief automatically.
- Dispatch forwards `session_conflict`, including a start rejection before a run result exists;
  it does not schedule API backoff or contaminate sibling-project API cooldown.
- Queue failure preserves the original todo ID/brief/attempt count and local dirty work. It fails
  that todo and pauses only its project before release, even with normal failure policy `continue`
  and no successor currently queued. Future main/side submissions wait; other projects may run.
- Retry only the same conflict-failed ID at the head; clear only its exact conflict-generated
  pause. Preserve a manual or another todo's pause. Generic project resume must direct the user
  to the failed todo rather than release successors. A repeated conflict fails/pauses again.
- Meaningful fake-SDK and real in-memory queue tests fail first, cover all error boundaries,
  verify no retry/duplicate/owner interruption, and retain ordinary error/retry behavior.
- Run relevant tests, typecheck/full suite and final planner/security review; report failures
  truthfully. Commit locally with hooks enabled. Report source-built versus actual live state.

## Safe operational recovery

Supported company `sessions`/`todo` controls are absent from this project worker and its consult.
Request #803 asks for ownership inspection and a safe queue hold; it is not a receipt of action.
When controls are available: inspect the current owner and let it finish; pause further starts if
needed; retry an appropriate original failed todo with `/todo retry <same-id>` only after the
writer clears. Do not replay #1147 or create another brief. Do not disturb #1149 or overwrite its
work. A daemon restart to apply this fix requires fresh operator permission and a safe drain.

Official SDK lifecycle reference: [Codex App Server](https://learn.chatgpt.com/docs/app-server).
The exact ownership error and queue behavior above come from local runtime/source evidence, not
an assumption that the generic -32600 code uniquely identifies this condition.

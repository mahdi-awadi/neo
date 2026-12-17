# The "has not started" alert and the unversioned handoff (bug fix, ADR-0128)

approval: not required (small bug fix, no schema change, no new config).

## Order (operator, verbatim)

"there is issue with neo, it say we have three items not started, there is a bug in neo find it and fix it, do full
investigation use opus until you truly find the issue that making this bug in neo"

## Findings (planner, Opus, read-only on the ledger)

Three cards, three facts: #2061 (aqela) and #2065 (adminli) wait their turn behind a really running todo and must
not alert. #2046 (research) can never start. See ADR-0128 for causes A, B, C.

## Acceptance criteria

- **AC1.** A queued todo waiting on `exclusive_run` in a folder whose session was created by a different order
  than the running todo's order raises **no** alert past `todoWaitAlertMs` while that run is live.
- **AC2.** The same for the wait `finishing a commit` while a live run holds the folder.
- **AC3.** A todo waiting on a holder that is **not** live (dead or missing session) still alerts once. The
  existing `tests/queue-liveness.test.ts` cases stay green.
- **AC4.** The card's "Held by … (running)" line and the quiet rule use the same check (`liveHolderIn`).
- **AC5.** For a folder inside a working git repo that the repo ignores, the git read returns `unversioned`; the handoff
  treats it as safe (no file list, no "git could not be read" wait).
- **AC6.** When the folder is not in any repo (git exit 128), is missing, or git times out, is killed, fails to spawn
  or errors, the read returns `unreadable`, and the handoff is still refused as
  today (fail closed).
- **AC7.** A repo with uncommitted files still lists them and still blocks the handoff as today.

## Seams

- `liveHolderIn(folder)` in `src/engine/todo-queue.ts` (used by `liveRunIn` and `waitHolder`);
  `HOLDER_WAITS` gains `finishing a commit`. Tests in `tests/queue-liveness.test.ts`.
- `gitState(folder)` next to `uncommittedIn` in `src/engine/dispatch-report.ts`; `uncommittedIn` keeps its
  signature for other callers. `src/engine/dispatch.ts` (~1163, ~1175) uses the new state. Tests in
  `tests/dispatch-report.test.ts` and a handoff test.

## Out of scope (follow-ups)

Possible double counting of host slots for a reused session (`queue-main-workspace.ts` `owners()`); the wait's
start time carried across reasons; resetting research's old session by hand.

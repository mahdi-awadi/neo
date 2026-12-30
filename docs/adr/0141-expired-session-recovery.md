# ADR 0141 · Recover a completed session whose transcript expired

Accepted for local development on 2026-12-19.

Amended by ADR-0167: recovery also accepts a transcript that cannot be measured (empty, malformed or not a
regular file), orders that ended badly, and more than one old resume ID in the same chat.

The ledger can retain a resume ID longer than the SDK retains its transcript. Sessions created
before launch tracking can also lack a worker selection. Repeating the same admission check cannot
recover either record. A worker cannot write a handoff when its transcript is gone.

The queue and operator reopen paths share a recovery check at the resume boundary. Keep the
existing worker transition rules. Never infer a worker size from absent measurements. For the
legacy hold only, check that the provider store exists, the expected transcript path is missing,
Git is readable and the folder is idle. Require a single subscription resume ID in the chat and
a completed operator outcome on every associated order. An ambiguous history stays held.

Use the engine handoff writer and verify the saved note before releasing the ID. Recheck the
ledger evidence and commit the scoped retirement and the handoff event together. A failed
transaction leaves the ID available and the queue held. Other chats and providers keep their
resume targets. The next launch reads the pending note through the normal continuation path.

A missing file does not reveal who deleted it. The note records the loss of the transcript and
the limits of what the engine knows. Existing transcripts, malformed records, incomplete work,
active sessions, customer work and unreadable stores remain ineligible.

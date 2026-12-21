# ADR 0158 · Close a handoff session when its single brief settles

Accepted locally on 2026-12-20.

The interruptible runner keeps an input channel open for follow-ups. A handoff
has one brief. Waiting for the session to end while leaving that channel open
can consume the entire handoff timeout even after the model finishes. A timeout
also discards a final reply that could have supplied the continuity note.

Use the same settlement signal as single-brief dispatch. A result can arrive
while Claude still has background work. Wait for settlement, close the handoff's
input exactly once, then await the final result and instruction checks. Handle
a synchronous settlement during startup. Both Claude and Codex retain the
existing interrupt deadline for a run that fails to finish. Clear the deadline
on errors, too.

The existing note checks, writer rules, hold limits and durable retirement of
the old session stay in force. A required handoff still needs a complete note
saved at the canonical path. This change does not close interactive sessions.

The canonical note can be absent or a regular file. A FIFO on that path
could stall every project on the daemon thread, even during recovery. Use
the shared nonblocking reader that refuses symlinks and verifies the open
file. Reject redirected or special notes before instructing a worker to use
them. Keep pending handoffs intact on a read failure. The engine writes a
private temporary file and renames it into place, so another reader sees a
complete note. Include file identity in change detection to recognize
same-size replacements within a single filesystem clock tick.

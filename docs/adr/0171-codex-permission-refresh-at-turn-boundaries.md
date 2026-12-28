# Codex permission refresh uses the existing turn boundary

**Status:** accepted for the design of order #2285's runtime continuation.

Trust controls governor escalation handling, while Codex native permissions are
selected at CLI launch. The runner already starts a fresh CLI for every queued
turn and resumes the same SDK thread. The active process cannot be upgraded by
changing trust. Source fixes also cannot change an older running daemon.

Reuse that boundary: preserve current work, input ordering, thread and task
ownership; apply the running engine's policy on the next natural turn. Correct
misleading trust responses and test this existing invariant. Do not bind Trust
to full-access selection or add another refresh/restart mechanism.

The operator now requires a successful read-only Docker server query from the
affected live worker before closure. Boot ancestry and unit/parser checks alone
do not establish Docker access. A stale build requires the existing specific
activation authorization. Ordinary next-turn delivery needs no additional trust
approval. No current-sandbox escape is authorized by this design.

Rejected alternatives: mutate the current native process (unsupported); kill
and respawn it on trust (risks in-flight commands and accepted inputs); start a
parallel diagnostic worker (does not prove the affected session refreshed);
map trust to full access (conflates separate policies and could bypass opt-outs);
claim success from source/configuration/socket metadata (fails live acceptance).

The existing deferred reload has a maximum wait, so activation must account for
running migrations and queued work rather than assume it can wait safely forever.

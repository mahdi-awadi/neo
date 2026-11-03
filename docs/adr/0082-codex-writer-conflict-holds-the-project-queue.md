# ADR-0082: a Codex writer conflict holds its project queue

Codex can refuse `thread/resume` because that thread already has an active writer. This is an
ownership conflict, not an API outage or a missing thread. Preserve the thread and current owner;
return a dedicated `RunResult.sessionConflict` outcome, and fail/pause the same project's todo
before any successor can launch, regardless of the normal continue-on-failure preference.

Reuse the existing SDK result, dispatch failure and durable project-pause seams, with one pure
Codex error matcher and an exact todo-specific pause marker. A targeted retry of that same failed
todo may clear only its own conflict pause and requeue it at the head after ownership is checked.
Generic resume cannot skip the failed todo; a manual pause is never cleared by retry.

Reject generic API backoff (it repeatedly collides), starting a fresh thread automatically (it
can duplicate work), deleting locks or killing a supposed stale writer (ownership is unproven),
and a second global writer registry (it cannot prove an external SDK owner's lifetime). No schema,
dependency, production data or runtime configuration changes are needed. This source fix needs
separately authorized application/restart; local tests cannot establish live recovery.

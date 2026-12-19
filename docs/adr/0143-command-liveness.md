# ADR 0143 · Use command evidence when assessing silent turns

Accepted for local development on 2026-12-19.

The dispatch stall limit checked for command processes and outstanding background jobs. The
watchdog and operator views used SDK activity alone. That left a silent build eligible for a
kill recommendation even when the stall limit would preserve it. Informational messages also
appeared as stuck sessions in aggregate reports.

The common status reader checks the SDK background list and, only for a turn that would
otherwise be wedged, looks for a process carrying a running call's exact marker. The stall
limit uses the same predicate. Check the process list once per observation and stop on the
first match. A task ID alone carries no evidence. Reading process state never advances either
activity clock, sends a signal or changes ownership of a command.

A silent turn with a live command is quiet. Presence does not establish progress. Keep a
possible stdin prompt visible. A late turn-end notification while a background command owns
the turn does not prove a lost idle. Record informational notices as `session_long_turn` and
keep the fault cooldown separate so a subsequent fault can be sent immediately. Historical
`session_stuck` rows include informational messages. Read their recorded state when comparing
time periods.

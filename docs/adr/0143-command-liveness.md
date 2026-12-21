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

## Separate activity across turns · 21 December 2026

The watchdog saw `waiting` for 69 minutes when a resumed worker had been
active for eight seconds. That label belonged to the previous result. A
new pulse advances the activity clock but deliberately keeps the age of
an unchanged label. The watchdog interpreted that combination as a result
that never reached idle.

Clear the old label and alert cooldown when a registry entry resumes or
an SDK moves from idle to active. Start the new turn's silence interval
there. Keep the actual last output timestamp, open decisions and the
dispatcher's progress checks. Claude can enter a turn when it takes input
or when a background task wakes it. Mid-turn inputs, permission changes
and repeated running events do not begin another turn. Each Codex turn
has its own interval. Input attribution is independent.

Keep the original watchdog thresholds. A new turn with no subsequent
activity can still be wedged. A result that never reaches idle can still
raise the separate lost-idle warning.

## Separate command time from permission waits · 21 December 2026

Two historical records marked the worker as working five to six seconds
after a permission wait. The latest SDK events were under two seconds
old. The activity labels were already over 30 minutes old, including
almost the entire wait. In a replay, treating the label age as time
spent executing immediately raised a long-turn notice. On a queued
run the registry could even report a wedge before the next SDK event.

Both entry points now track each outstanding permission by identity.
Keep the hold until the last outstanding request resolves. Its release
starts a fresh silence interval. Count quiet time and time on a label
from that boundary at the earliest. Preserve the actual turn start,
the original label, the last visible output and the approval outcome.
A late response cannot clear a replacement block. The permission rules,
timeouts and dispatch stall threshold stay the same.

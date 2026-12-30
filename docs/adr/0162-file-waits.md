# ADR-0162. Distinguish an open-ended file check from its producer

Accepted on 21 December 2026. Amends ADR-0055 and ADR-0147.

A worker waited over 45 minutes for a report that already existed. Its
`until ls report-{old,new}*; do sleep 5; done` condition passed two patterns
to `ls`. With default Bash expansion a missing pattern remains a literal
operand. One missing result keeps the exit code nonzero even when another
result exists. A background shell can then hold the session open indefinitely.

The shared Claude permission check refuses a simple unbounded sleep loop
that waits for every one of several wildcard patterns, including brace
alternatives. It recommends checking results once, following the original
job or using a counter for a deliberate multi-file wait. Both permission
callbacks use that check, including the second pass over a marked command.
The guard leaves the producer running and applies no timeout. A bounded
loop, a one-shot check and an ordinary sleep keep their existing policies.

This is a conservative shape check using the shared shell splitter. It
does not interpret arbitrary programs, infer when files should exist,
rewrite commands, or change the Codex sandbox. The tests execute a real
Bash probe with one and then both alternatives present.

Single-pattern loops can be legitimate. Preserve the start time of a
recognized check while its shell is running, including when a tool result
moves it to the SDK background list. Use the existing process marker to
confirm a silent foreground shell. For background work, use the SDK's live
task list, including between turns. Drop the observation on completion.
Status describes the command rather than inferring which line is running.
After the existing silence threshold, issue one informational notice per
wait. Include the age and omit command text in that event. A subsequent
verified input wait or a missing shell can still trigger its own warning.

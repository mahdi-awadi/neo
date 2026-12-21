# ADR 0147 · Unattended input and bounded command observations

Accepted locally on 2026-12-20.

A Bash tool can inherit an open socket on standard input. A later command in a long script
can block there indefinitely even when the visible first line shows a complete heredoc.
The SDK has no operator terminal to answer a prompt.

The Claude worker hook and permission callback supply `exec </dev/null` once at the start
of each Bash script. Bash applies explicit redirection, pipelines and heredocs normally.
Process marking stays per tool call. The governor still checks commands and retains the
same approval boundaries. The Codex worker has its own execution sandbox.

For an already silent turn, check the most recent worker children for the exact marker
before scanning the host. A cached PID must still match. A miss falls back to the full
search. Only Bash receives a process marker. Background tasks remain separate evidence.
Stop and background controls continue to enumerate processes independently.

An unambiguous shell child in a kernel read on the same stdin socket as its marked shell
is evidence of an input wait. This Linux observation is optional. Missing permissions,
another descriptor or uncertain ownership leave progress unknown. One notice names the
single-command control. Silence alone cannot retrigger it. No clock advances, signal is
sent or worker interrupted by the observation. Regular fault reminders remain in force.

The long-lived security scanner containers use Docker's init process on creation. This
reaps orphaned scanner children that would otherwise accumulate under `sleep` and add
work to every host-wide process search. Existing installations pick this up on their
next authorized container recreation.

## One warning per observation during a silent command · 21 December 2026

Two commands on the previous build generated 38 and 10 alerts. In one
case the last label showed a Python heredoc that had already run. A later
reader in the same shell was waiting for input. A partial label can
identify the tool but cannot identify which line is executing.

When a silent turn has a pending Bash call or the last label names Bash,
failure to verify a live process still counts as a fault. Record
`session_stuck` with `shellProcessUnconfirmed` and direct the operator to
`/list` once. Omit the command and any termination advice from that alert.
Use the same rule for Claude and Codex. The process check, the dispatch
stall limit and the controls keep their own evidence requirements.

Remember which findings have been reported since the last SDK activity.
A verified input wait can follow an inconclusive check immediately. A
lost process can still raise a fault after a live observation. A process
table that alternates between readable and unavailable cannot produce
the same warning twice in the same silence. Keep only the finding kinds
and timestamps on the in-memory session. Fresh activity and new turns
are judged again. Other faults keep their configured repeat interval.

## Concurrent background work · 21 December 2026

A live background task can explain a quiet session while a separate
foreground shell waits for input. When exactly one foreground Bash call is
known, check its marked process and the inherited socket even if background
work is present. The same reader and descriptor checks still apply. An
unreadable process table leaves the independent evidence of background
work intact. This check is observational and authorizes no interruption.

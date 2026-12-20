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

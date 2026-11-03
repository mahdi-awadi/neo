# ADR-0081: publication and CI/CD require fresh operator approval

Accepted by explicit operator order, 2026-11-03: "dont ci/cd or publish anything without my
permission everywhere including eticket-v3". This supersedes all earlier standing publication
and deployment permissions in this conversation, including Mirshad #1113, unfinished-work pushes,
branch consolidation and policy-edit publication. Local edits, tests and commits remain allowed.

Reuse the shared standing-rule seam and ADR-0080's fenced shell governor for recognizable Git
pushes, remote merges, Actions launches/retries, image/artifact publication and deployment.
Preserve local builds/tests/commits, status reads, configured protection and independent release
safeguards. Reject inferring authority from a successful test, an old plan/grant, a trusted project
or automatic main-release automation. Reject silently changing remote CI settings to enforce this.

This is defense in depth, not a network firewall. Do not remove configured Docker/local-test
capabilities merely to pretend Codex has a per-command governor: it does not. Opaque scripts,
other clients, already-running processes and pending runtime approvals need supported live
coordination. No daemon restart, live-ledger mutation or abrupt migration interruption is authorized.

Urgent #1142 clarification: fresh permission also covers local Git merges; `git pull` is fenced
because it normally performs a merge/integration. Fetch alone, local edits/tests/builds and commits
remain allowed. Reject using a local merge/pull as an exception to the operator's explicit hold.

The new explicit revocation amends ADR-0080's prompt budgets, retaining every other safeguard:
quick <4,100 characters (<4,750 with long index line), standard <5,500 (<6,150), big <5,850
(<6,500). Before the urgent merge clarification, measured lengths were 4,026/4,691,
5,443/6,108 and 5,793/6,458 respectively; the existing ceilings still hold afterward.

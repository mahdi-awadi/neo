# ADR-0172 — Neo launches Codex workers only with full access

Accepted by operator order on 2026-12-28. Supersedes the scoped Codex launch options in
ADRs 0074, 0078, 0106 and 0170. The turn lifecycle in ADR-0171 stays in place.

## Why

On Linux the managed Codex network proxy can block the Unix socket used by Docker. A
filesystem allowance or a governor trust decision cannot open that connection. Neo's
ordinary Claude worker uses the tool governor and does not enable that Codex sandbox.
The same Adminli SDK thread that failed to query Docker with `workspace-write` returned a
server version after a turn launched with `:danger-full-access`. Both turns used native
approval `never`. Approval policy alone does not determine OS access.

## Decision

Every Neo Codex client gets the built-in `:danger-full-access` profile, managed proxy off,
and native approval `never`. The engine constructs the configuration at client creation.
The private launcher ignores ambient user configuration. Neither legacy SDK sandbox flags
nor workspace settings from a caller can replace this policy. A resumed thread gets the
same check before each new process. Native planners inherit their parent's permissions.

Public read-only work continues through the existing governed Claude route. A customer
brief, an isolated job or a policy that prohibits full access cannot start Codex. Refuse
such a launch before creating the client. Never turn a restriction into an unrestricted
worker or silently switch a billing mode. Solo's independent login and spend checks remain.

An authorized operator worker has the host authority of the service account. Docker
routing pins the local endpoint and clears the inherited context. It does not confine
commands to that endpoint. An explicit Docker opt-out therefore blocks full execution.
Existing approval requirements for external actions, publication and restarts still apply.

## Verification

The SDK test records the actual command arguments for new and resumed threads using an
inert executable. For live verification, check the running build, the affected turn's
native policy and its Docker server-version result. A separate terminal has its own policy.

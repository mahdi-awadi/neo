# ADR 0136. Offer a single scoped MCP status tool to both SDKs

**Status:** superseded in part by [ADR-0172](0172-codex-workers-without-sandbox.md) for Codex status-broker execution; the Claude broker design remains applicable.

The shared Codex status-tool path below is historical. Current status-broker runs
are ineligible for full-access Codex execution and are refused before client creation.
ADR-0172 does not permit upgrading that scoped authority to full access.

## Context

Claude can receive native MCP definitions. Codex reaches Neo's in-process tools
through the authenticated local bridge. Giving workers direct third-party
transports would give them different authority, make revocation hard and
expose raw provider content. The first use case needs only a status or count.

## Decision

Keep the connection store and transport in the host. Use a separate
credential-free store for local stdio worker reads. HTTPS stays available
only to the operator. Default to no worker
access. Let the operator separately grant one zero-argument read for one
connection revision and one dev checkout. Bind the canonical path and
filesystem identity, exact project name and duration to a new grant nonce.
Only the host selects credentials, target, schema, action and tool arguments.
Both SDKs call the same `connection_status` handler with a permitted alias.
Recheck the current grant and revision before protocol steps and before
reporting the result. Offer the tool only to operator-owned interactive
project work. Recheck the original operator message, active session, project
and customer state before sending a frame. Restrict access to a single
operator turn. Disable the tool for a configured Docker socket, restricted
network or read-only authority. Suppress planner and subagent reuse.
Solo keeps live reads disabled.

Use the same initialization, tool-list digest, read-only hint, version,
rate limit and output checks for HTTPS and local stdio. For a local server
use the reviewed immutable Docker image ID as the stdio pin. No host binary,
filesystem binding, shell command, credentials or network are passed to
the image. A single-use container avoids leaking a previous connection's
session into a new project and can be discarded on cancellation. This adds
local launch latency. The same status read has no daemon polling cost.

## Consequences

The operator must isolate the private store and Docker socket from the worker
account. File mode alone cannot isolate two processes with the same UID.
The host must trust the image and verify runtime limits independently. A
host crash can interrupt cleanup. Inspect leftover containers after recovery.
Treat a provider's read-only hint and declared zero charge as claims to
verify. A server can still misreport facts. Generic arguments, mutations,
deployment actions and user-selected transports are outside this grant.
Changing the descriptor or rotating a grant requires a new permit and session.

See [operator setup](../connection-rehearsal.md) and
`tools/connections/check-stdio.sh` for the credential-free local test.

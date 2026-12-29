# Ordinary Codex own-work receives development permissions at the shared launch seam

**Status:** superseded in part by [ADR-0170](0170-codex-own-work-full-execution.md) and [ADR-0172](0172-codex-workers-without-sandbox.md).

Accepted under the operator's 2026-12-28 order; supersedes ADR-0074's
per-project-only Docker default and ADR-0106's managed-proxy default for eligible
ordinary writable Codex development work. Restricted/read-only lineage stays unchanged.

ADR-0170 replaced the workspace-only interpretation below with the native
full-execution built-in and approval `never`, including stale `on-request` input.
ADR-0172 subsequently removed scoped Codex launch alternatives: incompatible
restrictions, including explicit Docker opt-outs, now cause refusal. Local Docker
routing, user-config isolation and publication approvals remain applicable; the
scoped opt-out behavior below is historical.

Repeated Adminli orders stopped because an unconfigured project receives no Docker
grant, and the managed proxy blocks ordinary local development traffic. Apply one
engine-configured own-work policy at the shared Codex launch seam: no routine native
approval prompt, direct development networking, and automatic use of one configured
local Docker socket when available. Preserve explicit project socket overrides,
explicit false, fail-closed invalid configuration, exact filesystem/Git grants and
user-config isolation. A missing automatic socket permits non-Docker work to continue;
a broken explicit project socket keeps its strict launch failure.

Explicit project false or malformed project settings retain managed networking with
no Unix-socket grant and local/private access off. Merely removing the named socket
while keeping direct networking would not enforce that choice: direct mode can reach
other host sockets. Thus this explicit opt-out retains the earlier constrained
network profile too. Ordinary own-work pins the Docker client to the configured local
candidate and clears its context even if that candidate is unavailable, preventing
an inherited remote daemon/context from becoming an accidental fallback. No fake
socket sentinel is introduced.

Docker and local networking are independent, preventing the earlier mistake of
using Docker availability as a network switch. Docker daemon access and direct
networking are privileged: the native filesystem profile cannot constrain daemon
operations. The operator's expanded order authorizes that development capability,
not publication, production changes, other-project writes, or weakened customer
and restricted-worker rules. Host DAC and administrator policies still apply.

Rejected alternatives: editing each project repeats the failure for the next one;
approval `never` alone does not grant Docker; danger-full-access or writable parent
directories grants unrelated filesystem authority; an ad hoc Docker proxy breaks
streaming and duplicates a broad standard protocol; silently deriving a remote
Docker endpoint risks selecting production; a mandatory default socket blocks
hosts doing non-Docker work. No daemon ACL/proxy rollout is included in this order.

New worker processes must use the repaired engine before the capability is live.
This process cannot relax its own managed sandbox. Publication and restart require
their existing specific approval, independently of these repository changes.

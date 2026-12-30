# Codex permissions for ordinary operator work

## Goal and evidence

New ordinary writable Codex workers can run local development commands and use the
host's available Docker daemon across projects without routine SDK approval prompts.
Adminli todos #2278, #2281 and #2283 repeatedly stopped at Docker access; their
results and request #1506 establish the affected workflow. The detailed note belongs
to main and was not readable here; consultations are currently rate-limited.

The source explains the systematic failure: launch sites supply only an optional
per-project `codexDockerSocket`, ADR-0074 defaults it off, and the shared runner uses
`on-request`. Without that socket, the native managed proxy also denies local/private
development connections. The existing socket/profile implementation already supplies
the required mechanism. This order supersedes its per-project-only default.

Use the existing domain terms worker, order, source, project fence, Docker socket
grant and host DAC. This changes their policy, not the domain entities.

## One seam

Add `src/engine/codex-own-work.ts`, a small policy module analogous to worker-network.
It owns `CodexOwnWorkCfg`, `DEFAULT_CODEX_OWN_WORK_CFG`, `readCodexOwnWorkCfg(raw,warn)`,
`configureCodexOwnWork(cfg)` and a pure `codexOwnWorkPolicy(order,deps)` resolver.
Install the copied policy at daemon boot, alongside `configureWorkerNetwork`.
All actual Codex SDK turns consume it at `session-runner.ts`, including direct
callers without a profile, follow-ups and inherited native helper configuration.

Configuration is `codexOwnWork: { enabled: boolean, dockerSocket: string }`.
Absent configuration defaults to `{ enabled: true, dockerSocket: "/var/run/docker.sock" }`
under this operator order. A supplied object requires boolean `enabled`; omitted
`dockerSocket` uses that default, but a supplied socket must be an absolute local
path without control characters. Malformed supplied configuration disables the new
policy with a bounded warning that never echoes the value. No remote Docker URI or
ambient `DOCKER_HOST`/Docker context supplies the automatic grant.

Eligibility requires source `neo`, writable ordinary authority, public own-work
networking, and an ordinary coding path (`dispatch`, `project`, `company`, `loop`,
or no path for a direct caller). Customer/ingress, consult/judge/review/tester,
read-only/restricted/network-disabled, side lanes, Solo, sealed/private workspace,
replay, and sole status-broker runs retain their restrictions. Add a monotone
run-level denial marker where existing lineage lacks a durable representation;
clearing a Docker path must never let the global default reappear.

For eligible runs, three independent results are resolved:

- Native approval policy defaults to `never`; an explicit run policy remains
  authoritative. This suppresses SDK escalation prompts, not Neo's `ask_operator`.
- Native networking is direct (`features.network_proxy=false`, network enabled),
  independently of Docker discovery, so ordinary localhost tests work without
  a Docker installation. Explicit project Docker opt-out or malformed project
  settings retain the existing managed proxy instead, with no Unix grant and
  `allow_local_binding=false`: direct mode cannot enforce a Docker socket opt-out.
  Keep the existing exact workspace/Git filesystem profile.
- Docker: a valid explicit project socket overrides the global candidate and keeps
  today's strict canonicalization/socket/DAC preflight. Extend project and RunDeps
  `codexDockerSocket` to `string | false`: false means the constrained managed-proxy
  profile with Docker off, absent means use
  the global candidate. Malformed supplied project socket or invalid legacy network
  restriction becomes false, never omission that would enable a default.

Automatic Docker discovery uses the configured local candidate only. If absent,
not a socket, or inaccessible, give no Docker grant, emit a bounded factual
diagnostic, and continue ordinary work. An explicitly configured project socket
still fails launch when invalid/inaccessible. Reuse existing canonicalization and
host-DAC checks; do not chmod sockets, join groups, start Docker or infer endpoints
from another project. Ordinary own-work always pins `DOCKER_HOST` to the chosen local
candidate and clears `DOCKER_CONTEXT`, including unavailable automatic sockets and
project false (which uses the global local candidate). Canonicalize it when available;
otherwise retain the configured absolute path. Never select an ambient remote endpoint
or invent a sentinel socket. Global `enabled:false` prevents the new direct-network
and automatic Docker grant, even when a caller supplies a project override.

Keep `--ignore-user-config`, literal socket serialization and the absence of a
competing legacy sandbox option. Add optional direct-network/automatic-socket intent
to the existing workspace preparation options; do not make a second profile builder.
Native helper roles inherit this profile and never receive broader filesystem rules.

## Acceptance criteria

1. Default config enables the new own-work policy; explicit disabled/malformed
   config cannot acquire direct network or Docker through an override.
2. Ordinary Codex workers across projects and direct callers default to native
   approval `never`, with explicit run settings and Neo decision tools preserved.
3. Eligible local development networking works independently of Docker availability;
   exact workspace and Git grants remain, without danger-full-access or parent roots.
4. An available default or custom local socket produces the existing canonical
   Docker grant/env. Explicit false and malformed project settings never fall back
   and retain managed networking; missing automatic sockets cannot select an ambient
   Docker endpoint or context.
5. Missing/inaccessible automatic socket is reported without blocking non-Docker
   work; invalid explicit project socket remains a launch error.
6. Every excluded authority/lineage stays excluded on initial and follow-up turns,
   particularly replay/status-broker paths where clearing a socket is insufficient.
7. Helpers inherit permissions, ambient config cannot replace them, and no existing
   publication/CI/deploy approval or customer/project rule is removed.
8. Focused failing-then-passing tests, typecheck, security checks, local commits and
   final planner review finish; actual activation is reported separately.

## Scope and limits

Docker daemon access is privileged and direct networking reaches host-accessible
services. Exact native filesystem rules do not confine what Docker itself can do.
The operator authorized this development capability; this is not permission to
publish, deploy or write another project's files. No fake guarantee is made that a
Docker socket is a project-isolation boundary. Existing production/publication
decisions and engine gates remain in force.

Use fixture-based tests with injected workspace preparation/socket facts; no real
Docker or model call is required. Existing native harness may verify read-only Docker
version and localhost only on a supported host. The current managed sandbox cannot
upgrade itself. No publication, restart, daemon reconfiguration, Adminli implementation
or Iraq Test alert transmission belongs to this change.

Decision: [ADR-0169](../../adr/0169-codex-own-work-development-permissions.md).
Native semantics: [OpenAI permissions](https://learn.chatgpt.com/docs/permissions)
and [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

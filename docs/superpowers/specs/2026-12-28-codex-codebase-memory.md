# Codex codebase-memory parity

## Goal

Give operator-owned Codex workers in every project the same configured project-index
read capability Claude has. Neo still prepares the project index; workers query it.
This is a small bug fix, not a general external-MCP capability rollout.

## Evidence

- `session-runner.ts` only bridges registered SDK MCP servers; every stdio server,
  including the configured codebase-memory binary, is reported unavailable.
- `dispatch.ts` explicitly skips `ensureIndexed` for Codex and tells it to read files.
- `profileDeps` is the shared worker-launch configuration seam. Direct project
  sessions supply a stdio definition, but dispatched sessions do not supply its bin
  to `neoMcpServers`; merely forwarding that definition would miss dispatches.
- ADR-0075 already chooses native Codex configuration with finite tool manifests.
  ADR-0028 owns index preparation and exact project names.

## Design

Add one trusted `RunDeps.codebaseMemoryBin?: string` value, sourced by `profileDeps`
from the existing `codebaseMemoryBin` config for the operator's `dispatch`,
`project`, `company`, and `loop` paths. Do not copy ambient MCP definitions or
interpret arbitrary `mcpServers` entries as authority.

A small pure resolver in `src/engine/codex-codebase-memory.ts` consumes the trusted
binary and run eligibility and returns the native Codex MCP server fragment or
nothing. This is the single seam for exposure and availability reporting. Native
Codex owns the stdio process, protocol and lifetime; retain the existing authenticated
SDK bridge for Neo tools.

Configure the server as `codebase-memory` with its exact configured executable,
empty arguments, and a finite `enabled_tools` list:
`search_graph`, `search_code`, `get_architecture`, `get_code_snippet`, `trace_path`,
`query_graph`, `detect_changes`. Approve only those named tools using the existing
native per-tool approval configuration. Unknown tools and `index_repository`,
`delete_project`, `manage_adr`, `ingest_traces`, `list_projects`, and `index_status`
are not exposed. Check the installed native parser accepts the configuration.

The capability requires an operator source, an eligible worker path, a configured
binary, and ordinary writable worker authority. Customer/ingress, consult,
read-only/restricted runs and sealed replay must not gain it. Preserve all existing
run-specific exclusions and Solo rules; a shared config must not override them.

When enabled, use the existing `--ignore-user-config` wrapper even when no native
workspace profile would otherwise be needed. This prevents a same-name ambient
server from contributing command arguments, environment or a broader tool list.
Merge the native fragment with registered SDK bridges, never replace Neo tools.
Successive turns and native helper agents receive the same finite manifest through
the existing Codex configuration inheritance.

For eligible Codex dispatches, remove the provider-only indexing skip and call the
existing `ensureIndexed` dependency. Only advertise an exact project index after
that call returns one. Keep the existing best-effort deadline and missing-index
fallback; do not make a second indexer or derive project names from folder names.
Direct project sessions and loops gain the same capability through shared profile
configuration; their launch semantics remain the same as Claude's.

## Acceptance criteria

1. A configured operator Codex dispatch, project, company or loop worker receives
   the codebase-memory stdio server independent of project name or local MCP files.
2. The native server permits exactly the seven listed reads and preserves the Neo
   bridge; a missing/blank binary produces no server or false availability claim.
3. Customer/ingress, consult, read-only/restricted and sealed replay runs do not
   acquire the capability through the shared configuration.
4. Ambient MCP settings cannot replace or widen this server. Other external MCP
   servers remain unavailable, and diagnostics no longer misreport this one.
5. Eligible Codex dispatches call the existing indexer and use its returned exact
   name; failure or absence keeps the direct-file/no-self-index fallback.
6. Follow-up turns and helper-agent configuration retain the finite capability,
   without changing the existing SDK bridge cleanup or session behavior.
7. Claude behavior is preserved. The tool card describes both SDKs and tells workers
   to use the engine-supplied project name rather than listing or indexing projects.
8. Focused regression tests and typecheck pass; the changes are locally committed
   and reviewed. No push, publication, restart, or live-index operation is required.

## Edge cases and scope

Cover a whitespace-only binary, a same-name ambient server, unrelated external MCP,
multiple projects, a resumed turn, an indexer failure, and a denied authority profile.
The index can lag uncommitted changes, which workers must read directly.
Do not install or upgrade the binary, index this checkout manually, expose arbitrary
external servers, change publication policy, or modify another project's files.
No UI, storage migration, dependencies, Docker topology or new test layer is needed.
Use the existing domain terms in `CONTEXT.md`; no new domain concept is introduced.

Decision: [ADR-0168](../../adr/0168-codex-codebase-memory-read-capability.md).

# Select native full execution for ordinary Codex own-work

**Status:** superseded in part by [ADR-0172](0172-codex-workers-without-sandbox.md) for scoped Codex launch alternatives.

Full access, native approval `never`, local Docker routing and publication approval
remain applicable. The scoped alternatives below are historical: ADR-0172 refuses
incompatible restrictions instead of launching a restricted Codex worker.

Accepted under the operator's clarification of order #2285, 2026-12-28.
Supersedes ADR-0169's workspace-only interpretation for eligible ordinary Codex work.

The operator explicitly wants full permissions. Select the native built-in
:danger-full-access directly through default_permissions, force native approval
never on that branch, and retain the ignore-user-config launcher. No legacy SDK
sandbox flag or custom scoped profile may compete with the built-in.

This deliberately removes Codex's local OS sandbox boundary. Project scope and
publication policy remain instructions/engine workflows, not an OS guarantee on
full workers. Host DAC and administrator restrictions still apply. Restricted
lineage and explicit config/project/sandbox opt-outs retain their stricter policies.
Local Docker routing and credential scrubbing remain. Ambient MCP is not restored.

Rejected alternatives: workspace-write contradicts the clarified order; adding
writable roots recreates a partial exception list; extending the full built-in is
unsupported; mixing profiles and legacy SDK sandbox settings can silently choose
the wrong policy; bypassing the current executor changes a separate authority.

Full execution forces native approval never even if an old caller supplies
on-request; deliberately scoped execution retains explicit approval behavior.
Publication and activation still require their existing specific authorization.

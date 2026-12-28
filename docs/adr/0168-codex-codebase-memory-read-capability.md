# Codex receives the configured codebase-memory read capability

**Status:** accepted · 2026-12-28

Codex drops Claude's stdio MCP definition, and dispatch consequently skips preparing
its project index. Give operator project workers the existing configured binary
through native Codex stdio configuration with an exact read-tool allowlist. Select
it at the common worker-profile seam and exclude ambient user configuration. Keep
Neo's existing SDK bridge and engine-owned index preparation. This implements the
codebase-memory part of ADR-0075 without rolling out general external MCP grants.

Rejected alternatives: forwarding every stdio definition grants unrelated external
authority; changing only dispatch misses direct sessions and loops; a new MCP proxy
duplicates protocol/process handling already owned by Codex; granting workers index
tools undermines ADR-0028 and can start uncontrolled repository rebuilds. A finite
native `enabled_tools` list also excludes newly added upstream tools by default.

The host still runs the configured executable, as it does for Claude. This is the
operator's trusted code-index binary, not a new untrusted connection grant under
ADR-0136. The seven read operations are available across operator projects; customer,
restricted and isolated evaluation paths retain their existing exclusions.

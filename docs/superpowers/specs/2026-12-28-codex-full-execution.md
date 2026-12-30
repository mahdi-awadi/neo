# Full Codex execution for ordinary operator work

## Goal

The operator clarified order #2285: “no give neo full permission without asking for
any”. ADR-0169's workspace-limited interpretation is insufficient. New ordinary
operator Codex workers must select supported full native execution permissions and
no native approval prompts across projects, including Docker and local development.
This clarification authorizes the configuration change without another question.
It does not authorize a specific push, deployment, restart or live test.

Use the existing worker, source, order, effective Codex profile and project fence
terms. Full execution deliberately removes Codex's OS filesystem/project boundary.
Assigned-project scope remains a workflow rule, not an OS guarantee. Host DAC and
administrator restrictions still apply.

## Design and seam

The current shared policy grants networking/Docker but retains workspace isolation;
prepareCodexTurn rejects full intent, and codexPermissionProfile always builds the
scoped neo-project profile. Correct that existing shared policy/launch seam.

Keep the existing codexOwnWork configuration and exclusions. Add a fullAccess boolean
policy result. Eligible ordinary work with no explicit narrower sandbox request or
project opt-out defaults to full access. Explicit danger-full-access is allowed only
when the same eligibility permits it. Explicit workspace-write stays scoped;
read-only stays restricted. resolvedRunDeps does not default the raw sandbox field:
distinguish that explicit field from codexSandboxMode's internal workspace fallback.

The full branch selects the native built-in directly:

- default_permissions = ":danger-full-access";
- features.network_proxy = false;
- native approval policy never, even if stale run dependencies contain on-request.

Do not extend the built-in or combine it with neo-project tables, legacy sandbox_mode,
--sandbox, sandbox_workspace_write.network_access or additional-directory grants.
Retain the private --ignore-user-config launcher and codexWorkspaceProfile marker
that suppresses SDK legacy arguments. Each turn, resume and helper inherits one
effective model. The scoped branch retains explicit approval behavior.

Extend the existing workspace preparation sandbox mode to include danger-full-access.
Skip Git-directory discovery for full mode: it needs no Git exemption. Reuse Docker
local routing and strict-versus-optional socket checks. Missing Docker must not
change full filesystem authority. Preserve the post-scrub local DOCKER_HOST and
empty DOCKER_CONTEXT guarantees.

Preserve customer/ingress, consult/judge/review/tester, read-only/restricted/network-
disabled, side-lane, Solo, sealed/private-workspace, replay and sole-status-broker
exclusions. codexOwnWorkDenied, disabled/malformed global config and project false/
malformed opt-outs never select full access, even with inherited full intent.
Reject unauthorized explicit full intent rather than granting it.

Preserve Neo tools and the existing seven codebase-memory reads. If effective full
mode reaches their eligibility checks, narrowly permit the existing read capability
for authorized full execution. No ambient MCP loading, wider tool manifest,
memory-entry review or memory feature is included.

## Acceptance criteria

1. Eligible project/company/dispatch/loop and direct Codex callers default to the
   full built-in and approval never across project identities.
2. Full launches contain no competing legacy sandbox configuration or scoped
   permission tables; ambient user configuration remains excluded.
3. Initial/resumed/helper execution retains full permission and no native prompts,
   including stale on-request input on that branch.
4. Explicit workspace/read-only settings, opt-outs and restricted lineage retain
   scoped behavior; unauthorized explicit full requests are refused.
5. Docker local routing, optional absence, explicit override failures and secret
   scrubbing remain intact; full access is independent of socket availability.
6. Neo decisions, finite codebase-memory reads and publication rules remain intact;
   no generic external-service or memory authority is added.
7. Docs accurately describe full OS access and workflow-only project scope;
   focused regression tests, typecheck, security checks and final review complete.

## Verification and limits

Use fake SDK clients and injected socket/workspace facts. A no-model installed-CLI
parser check may confirm the built-in; never launch a nested full-access shell,
probe real Docker or bypass this session's managed sandbox. The requested profile
does not prove activation on this host; outer/admin restrictions may still deny it.
No publication, restart, other-project edit, Adminli implementation or live alert
belongs to this change. Report source/check completion separately from activation.

Decision: [ADR-0170](../../adr/0170-codex-own-work-full-execution.md).
Native semantics: [OpenAI permissions](https://learn.chatgpt.com/docs/permissions)
and [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

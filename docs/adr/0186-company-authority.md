# 0186 · Company manages work and project workers implement it

Proposed, awaiting **Approve & build** as of 2026-12-31. Extends
[ADR 0172](0172-codex-workers-without-sandbox.md).

## Context

Plain orders go to the company. Its prior full-access Codex launch could execute a
project change itself, occupying the session responsible for managing other work.
Neo's engineering folder has its own identity and queue.

## Decision

The company supports the operator's Claude or Codex selection. Launch, resume
and automatic wake preserve the selected provider, account and billing mode.
Resume also requires a compatible stored thread. A selection that cannot run
under its own restrictions or Solo policy is held with the specific cause
and a safe next action, such as selecting an eligible provider or waiting
for the required capability to be verified.
Changing SDKs, accounts or billing requires the operator's selection.

Both lanes expose only allowlisted engine-owned management tools. Claude
denies ordinary shell, write, edit, helper and foreign tools before project
trust in both `canUseTool` and `PreToolUse`. It loads no ambient tools or plugins.

Allow a company-only exception to ADR 0172 only after an executable test of
the installed Codex SDK 0.180.0 and its CLI proves effective denial of shell,
built-in edits, helpers and ambient access while engine dispatch still works.
Read-only sandboxing, shell disabled, an isolated launch context and a Neo MCP
allowlist are the candidate. A general tool allowlist and a standalone
`apply_patch` disable switch are unverified. Test denial even if edit tools
are exposed, and verify helper features in combination. This lane remains
unproven. Fail closed if enforcement is absent or unverified.

Keep the existing dispatcher as the company's route to implementation. It
resolves the named project, preserves the originating order and applies normal
queue admission. Refuse the company's canonical folder as an engineering
target. The separate `neo` project uses the configured engineering provider
and keeps its normal resume and admission rules.

## Alternatives

A stronger prompt leaves tool authority intact. A text classifier needs to
guess project identity before the company can interpret the order. Mandating
Claude ignores the operator's provider and billing selection. The proposed
Codex exception applies only to proven company launches. Engineering Codex
continues to use ADR 0172.

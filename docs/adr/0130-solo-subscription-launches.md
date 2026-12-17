# 0130 · Solo launches require independent evidence of subscription use

## Status

Implemented locally behind the optional `solo.enabled` setting. Real accounts and live operations are outside the fixture tests.

## Decision

Use the current worker adapters and journal. Preserve the ordinary SDK and explicit credit modes when solo mode is off. When it is on, evaluate these facts separately.

1. The operator confirms that the selected subscription permits the intended use and paid overages are disabled. Record a UTC expiry per provider in private configuration. No confirmation or expired evidence means hold.
2. Require the installed SDK's own CLI to identify a subscription login in the sanitized worker environment before each new SDK process. A failed status check, timeout, unexpected output or provider change means hold. Discard status output. Recheck after the asynchronous probe. A credential is never copied to the ledger.
3. Respect the existing interactive reserve. Hold background activity, including helpers with no class, without fresh subscription measurements. A direct Codex usage window is unavailable. Claude readings cannot authorize background Codex use. A known rejection, exhausted applicable window or overage signal blocks new Claude work even when interactive.
4. Propagate the checks to warm-session inputs and cold retries. Preserve the existing customer firewall. Block customer-linked work, unapproved SDK changes and unmanaged direct evaluation. Disable ambient MCP, delegated SDK helpers, the external tool relay and Stitch in this profile. Neo-managed helper launches still use the same checks as other workers.
5. A saved API choice leaves the worker blocked until an explicit allowed selection. Never silently run a different provider. The console and chat hide API credit choices in this mode.

## Scope and tradeoffs

An absent configuration file retains the original defaults. A present file that cannot be read or parsed as a JSON object stops boot to protect policy settings. Interrupting a worker during its login check prevents launch. A denied live launch resolves as a failed turn so Neo can release its claim.

The extra process launch buys an independent login check. Unsupported CLI status formats fail closed. A Claude account using a managed login method outside the tested schema needs a verified status adapter. Login status does not attest to account limits or overage settings. Raw CLI diagnostics, key material, prompts and credentials do not belong in verification evidence.

This is an admission policy for Neo-managed worker requests. It cannot prevent a separate native CLI, arbitrary user scripts or an external account administrator from changing billing. It cannot revoke an in-flight provider turn. The deployment must keep private configuration and account settings under operator control. No claim of actual savings follows from recorded token counts.

## Check and recovery

Run the solo, solo-worker, budget-solo, plan-usage, golden-loop and existing provider suites. Run the synthetic ten-project browser demo and inspect its counters. Stop pilot intake if any check fails. Revoke approvals in private configuration and drain active sessions before a separately authorized configuration change. Keep the original ledger. No schema migration is needed.

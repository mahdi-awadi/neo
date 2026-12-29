# Codex model selection and stable SDK update

## Goal

Apply the operator's #2309 recommendation: Planner and final review use
`gpt-6.3-astra` at `high`; ordinary execution workers and their inheriting
subagents use `gpt-6.2-sol` at `medium`. Update the Codex SDK to the latest
stable release verified from the official package registry.

## Existing seam

Use the existing **Planner**, **Worker profile** and **Interactive turn** terms
from CONTEXT.md. `profileDeps` reads the four `workerEnv` model/effort settings;
`createCodexPlannerRole` writes a private per-turn native planner role; the
session runner passes the worker model and reasoning effort to the SDK.
Ordinary subagents without an explicit model/effort override inherit the worker.
The same planner role handles design and final review. No second role registry,
custom model resolver or generic execution-agent layer is needed.

Persist this deployment's choices in the existing gitignored `config.json`:

| Setting | Value |
|---|---|
| `workerEnv.NEO_CODEX_MODEL` | `gpt-6.2-sol` |
| `workerEnv.NEO_CODEX_EFFORT` | `medium` |
| `workerEnv.NEO_CODEX_PLANNER_MODEL` | `gpt-6.3-astra` |
| `workerEnv.NEO_CODEX_PLANNER_EFFORT` | `high` |

Preserve unrelated configuration and existing explicit worker-profile precedence.
Check for an effective override instead of claiming the persisted defaults win
every launch. Do not copy machine-local configuration or secrets into Git.
Document these supported values in the tracked example and configuration guide.

The lead verified registry `latest` as `@openai/codex-sdk` **0.180.0** on
2026-12-29, published 2026-12-23, with matching `@openai/codex` 0.180.0.
The current pin is 0.166.0. Pin the verified stable SDK exactly and regenerate
the existing Bun lockfile; exclude 0.181.0 prereleases and unrelated upgrades.
Inspect the new SDK's actual exported types and CLI serialization before adapting
Neo. Preserve full execution, approval `never`, local Docker routing, private
planner lifecycle, MCP isolation and queued same-thread resume.

## Verification and activation

Use existing focused SDK/runner/worker-profile tests. Add a failing test first
only if a real compatibility behavior must change; do not manufacture failures
for dependency pins or configuration values. Typecheck once after integration.
A sanitized effective-config check should show only the four values, resolved
worker/planner model and effort, and installed SDK/CLI versions. It must not
print the complete config, environment, role instructions or credentials.

Persisted settings and installed packages do not update a running daemon's
already loaded configuration or SDK. Report the checked commit and activation
requirement separately. Do not restart, interrupt sessions, launch CI or publish.
Do not claim the new models actually ran from configuration-only evidence.

## Required security remediation discovered after the source commit

Commit `1d225cb1` passed the focused model/SDK checks. Its required deep scan
then reported high dependency findings in the tracked mobile lockfile. Resolve
those genuine findings through the smallest compatible mobile manifest/lockfile
change: a supported fixed node-forge release and, only after compatibility proof,
a temporary parse5 8.1.1 npm override as described in ADR-0173. Do not change test
scripts, expectations, scanner settings, baselines or unrelated dependencies.

Run the relevant existing mobile checks and fixed-version verification. Reuse
the already passing 98 Codex checks and integrated typecheck unless changes
actually affect their inputs. The separate installed-scanner Trivy findings in
untracked research files must be reported as a publication-scope defect under
ADR-0104; do not silently replace shared checks or declare that gate passed.

## Acceptance criteria

1. The existing local configuration contains the four exact requested values;
   unrelated fields and file permissions are preserved.
2. The normal worker resolves `gpt-6.2-sol`/`medium`, and the generated native
   planner resolves `gpt-6.3-astra`/`high` for eligible paths; final review uses
   that same role. Explicit overrides retain their documented precedence.
3. Ordinary execution subagents inherit the configured worker; documentation
   distinguishes that default from explicitly selected models or role settings.
4. Package manifest, lockfile and installed SDK resolve the verified latest
   stable release, with no alpha pin or unrelated dependency churn.
5. Nearby compatibility checks and typecheck pass without weakened tests,
   security gates or launch restrictions; required scans are recorded accurately.
6. Tracked examples/docs explain the settings and activation boundary; no
   unrelated dirty work, other-project writes or machine config enters a commit.
7. Final review and local commits complete; the report separates built/configured
   state from active runtime state and does not claim unauthorized activation.
8. Genuine high mobile dependency findings resolve with supported versions and
   verified compatibility. Any remaining scanner false positives are reported
   explicitly; unresolved required gates keep the overall result blocked.

No new glossary edit: the reversible SDK/configuration maintenance uses
ADR-0077's existing independent worker/planner seam and ADR-0172's launch policy.
The later conditional mobile dependency override is recorded in ADR-0173.
Rejected scope: hardcoded model defaults, extra custom roles, an automatic reload,
live inference probes, benchmarks or broad model replacement in historical tests.

Sources: [SDK](https://learn.chatgpt.com/docs/codex-sdk),
[subagent inheritance](https://learn.chatgpt.com/docs/agent-configuration/subagents),
[official package registry](https://registry.npmjs.org/@openai%2Fcodex-sdk/latest).

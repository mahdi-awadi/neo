# Claude subscription and API credits are explicit authentication modes

Accepted 2026-11-08, operator request: Neo must offer both, with subscription as the default.
Local implementation only; no publication, restart or live billing change is authorized by this ADR.

## Decision

Reuse the existing SDK selector, durable selection and graceful session draining. `/sdk claude` is the
subscription choice; `/sdk claude-api` is the Console API-credit choice. Both keep the same Claude SDK
provider, model profiles, governor and customer firewall. Codex remains independently selectable.

The `claudeAuth` config contains only mode and an environment-variable name. Its default is
`{ mode: "subscription", apiKeyEnv: "NEO_CLAUDE_API_KEY" }`. No key is stored in config, ledger or
settings arguments. The saved SDK choice takes precedence on restart; older `subscription` and `codex`
values still restore correctly. The API choice is stored atomically as `claude-api` in the same key.

At launch, capture the mode. Subscription workers remove ambient API/bearer credentials and cloud
selectors and request the Claude account login method. API workers require the dedicated key, remove
OAuth/bearer credentials and cloud selectors, and request Console authentication. The native endpoint
is pinned in both modes. Settings disable key helpers and override conflicting credential environment
settings without embedding the actual secret. Check the SDK-reported key source at initialization.
Managed policies remain authoritative and may refuse a launch.

A missing API key refuses selection without changing the saved mode. A missing key after restoring an
API choice refuses launch. No billing or credential error changes modes automatically. Helpers share
the parent run's mode. Existing live work drains before switching; new launches use the chosen mode.

## Limits

API authentication consumes the linked Console organization's balance. Neo cannot infer that every
dollar remaining is the subscription's free grant, and this change does not enable paid top-ups.
The Console governs purchased balances and auto-reload. Keep existing budget guards and no speculative
balance/overflow system. Auth events contain only mode and the configured variable name.

## Alternatives rejected

- A second Claude provider: duplicates SDK capabilities and risks divergent customer/governor rules.
- A global `ANTHROPIC_API_KEY`: silently changes ordinary subscription work to API billing.
- Automatic overflow to the other mode: hides the operator's billing choice.
- API credentials on individual native helpers: they share the parent SDK process environment.
- A secret in SDK settings JSON: it can appear in process arguments. Use the subprocess environment.

## Validation

Tests cover credential separation, missing keys, settings without secrets, reported auth mismatch,
both runner entry points, persistence, failed storage, graceful billing switches, commands and console
state. Browser checks exercise the three-choice selector in English and Arabic on a phone viewport.

Local verification: `bunx tsc --noEmit` passed; `bun test` passed 7,789 tests with 18 skipped and
zero failures across 492 files. The isolated browser subprocess runs all six original panel checks.
The final authentication fixture change also passed its ten focused tests. File security scans found
no remaining new high/critical findings; existing console HTML-rendering warnings remain medium.
A tool-free API smoke using the configured key returned the expected response with an estimated
cost of $0.000806. Native authentication status also confirmed the two distinct credential sources.
No daemon restart or live selector change was performed during implementation.

On 2026-11-09 the operator explicitly approved a graceful restart. The new daemon started successfully,
Telegram and the web console came up, and the public console returned HTTP 200 (protected state
correctly returned 401 without authentication). The existing selected SDK was preserved at boot.

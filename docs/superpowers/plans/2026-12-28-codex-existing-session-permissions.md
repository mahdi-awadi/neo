# Codex existing-session permission diagnosis and verification

Use implementer subagents, TDD for changed behavior and one final planner review.
Spec: `docs/superpowers/specs/2026-12-28-codex-existing-session-permissions.md`.
Decision: ADR-0171. Small scope; do not rewrite the existing launch lifecycle.

## Step 1: Truthful trust results

Owner implementer-commands: `src/engine/commands.ts`, `tests/commands.test.ts`,
`src/frontends/web/locales/{en,ar}/console.json`.

- Write failing focused tests for on/off/status responses separating governor
  trust from native Codex permissions. Preserve existing explicit/focused/company
  target tests; ensure the command does not touch worker controls or queue inputs.
- Implement through existing catalogue/translator plumbing. Both language
  catalogues complete; no new translation system or native execution authority.
- Run only changed trust tests and report the red/green commands and results.

## Step 2: Preserve and demonstrate refresh at turn boundaries

Owner implementer-runner-docs: `tests/codex-own-work.test.ts`, `CONTEXT.md`,
`docs/CONFIG.md`. Run in parallel with Step 1; ownership does not overlap.

- Add one deterministic held-turn/backlog regression for current behavior:
  preparation/client once per input, same resumed thread, ordered delivery,
  no overlap and no abort. Use explicit promise barriers, not timing sleeps.
- This invariant should already pass. Do not manufacture a red test or change
  native production code merely to make existing behavior appear new.
- Document Trust versus native launch policy, existing-session refresh and the
  activation/live Docker evidence requirement. No automatic reload feature.
- Run only the focused runner regression and directly adjacent affected tests.

## Lead completion and live step

- Review each diff and reported tests; do not rerun them. Typecheck once after
  integration, commit locally, required scope/security scans and final review.
- Read boot/build facts and the affected worker state through supported tools.
  Keep the live diagnosis separate from local HEAD or declared configuration.
- If stale, prepare exact safe activation and ask for the specific restart and
  downstream actions only after local work is concrete. Do not use timed reload
  to interrupt migrations; preserve existing ownership and accepted messages.
- Once an authorized containing build is live, deliver the read-only local
  Docker server-version check through the affected Adminli session's next turn.
  Record sanitized actual result, identity and time. No other-project edits.
- If activation or affected-worker execution is unavailable, report the exact
  blocked external step. The overall issue remains open; configuration tests
  cannot substitute for the operator's required live Docker result.

No full suite, nested full-access shell, Docker bypass, remote publication,
unapproved restart, Adminli implementation or alert send belongs to this build.

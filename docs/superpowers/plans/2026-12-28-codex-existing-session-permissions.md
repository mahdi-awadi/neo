# Codex existing-session permission diagnosis and verification

## Live result on 2026-12-28

Docker access was verified in the original Adminli SDK thread. The earlier blocked
reports below record the state before activation. All times are UTC.

- The Neo service started at 15:06:08 and recorded build `96a78519` at 15:06:10.
  The build includes `4bd7225d` and `6c82797a`. The next boot at 16:02:35 recorded
  the same build.
- Adminli thread `01a2bca5-87d2` got permission denied querying the Docker server
  at 13:33:28 under `workspace-write`. The same query returned `29.7.2` at 15:07:21
  under `danger-full-access`. Both turns used native approval `never`. Follow-up
  `docker version` checks returned `29.7.2` at 15:51:00 and 15:53:03.
- Neo thread `01a2bca7-66cc` also returned local Docker server version `29.7.2`
  at 15:09:03. These results verify the original fix in the running build.
  The later ADR-0172 change to all launch paths has a separate activation check.

## Original implementation plan

Use implementer subagents, TDD for changed behavior and one final planner review.
Spec: `docs/superpowers/specs/2026-12-28-codex-existing-session-permissions.md`.
Decision: ADR-0171. Small scope; do not rewrite the existing launch lifecycle.

## Step 1: Truthful trust results

Owner implementer-commands: `src/engine/commands.ts`, `tests/commands.test.ts`,
`src/frontends/web/locales/{en,ar}/console.json`.

- [x] Write failing focused tests for on/off/status responses separating governor
  trust from native Codex permissions. Preserve existing explicit/focused/company
  target tests; ensure the command does not touch worker controls or queue inputs.
- [x] Implement through existing catalogue/translator plumbing. Both language
  catalogues complete; no new translation system or native execution authority.
- [x] Run only changed trust tests and report the red/green commands and results.

## Step 2: Preserve and demonstrate refresh at turn boundaries

Owner implementer-runner-docs: `tests/codex-own-work.test.ts`, `CONTEXT.md`,
`docs/CONFIG.md`. Run in parallel with Step 1; ownership does not overlap.

- [x] Add one deterministic held-turn/backlog regression for current behavior:
  preparation/client once per input, same resumed thread, ordered delivery,
  no overlap and no abort. Use explicit promise barriers, not timing sleeps.
- [x] This invariant should already pass. Do not manufacture a red test or change
  native production code merely to make existing behavior appear new.
- [x] Document Trust versus native launch policy, existing-session refresh and the
  activation/live Docker evidence requirement. No automatic reload feature.
- [x] Run only the focused runner regression and directly adjacent affected tests.

## Lead completion and live step

- [x] Review each diff and reported focused tests without rerunning them.
- [x] Typecheck once after integration, commit source locally and obtain the
  source implementation's final planner review.
- [x] Invoke the required scope/security scans and record their skipped result.
- [ ] Complete actual Docker-based security coverage; invocation exit 0 with
  Docker unavailable does not establish scan coverage.
- [x] Read active boot/build facts and the affected worker state through supported tools.
  Keep the live diagnosis separate from local HEAD or declared configuration.
- [x] Prepare the safe activation/verification handback after local work is
  concrete and obtain the operator's host-action decision. The operator chose
  "I'll apply and verify on host"; this is not evidence that activation occurred.
- [x] Verify whether activation is needed from the active build. If stale, apply
  the containing build only through specifically authorized supported controls
  at a confirmed safe boundary. Do not use timed reload to interrupt migrations;
  preserve existing ownership and accepted messages. No restart is authorized
  by this checklist update.
- [x] Once an authorized containing build is live, deliver the read-only local
  Docker server-version check through the affected Adminli session's next turn.
  Record sanitized actual result, identity and time. No other-project edits.
- [x] If activation or affected-worker execution is unavailable, report the exact
  blocked external step. The overall issue remains open; configuration tests
  cannot substitute for the operator's required live Docker result.

No full suite, nested full-access shell, Docker bypass, remote publication,
unapproved restart, Adminli implementation or alert send belongs to this build.

## Local implementation and checks

Both source steps are built. Trust target/storage behavior remains unchanged;
messages use the existing translator and 11 complete EN/AR catalogue keys. No
native process, registry control, queue or permission authority is mutated by trust.
The runner itself was not changed: the barrier-based test demonstrates its existing
fresh sequential preparation, stable thread, FIFO delivery and no overlap/abort.

- Trust regression red: 3 expected failures, then 9 focused tests passed
  (`/tmp/neo-trust-permissions-{red,green}.log`).
- Existing boundary characterization and adjacent follow-up: 2 passed on the first
  run (`/tmp/neo-existing-session-boundary.log`). No artificial failure was introduced.
- `bunx tsc --noEmit`: exit 0, no diagnostics
  (`/tmp/neo-existing-session-typecheck.log`).
- Final planner review approved with no blocking source findings. No checks were
  rerun by the lead and no full suite ran.

Runtime acceptance remains blocked. Read-only boot metadata is
`8a5754b28c2b630f49f7128c2f77dcafd5387866` at 1798006923558; checking whether
4bd7225d is its ancestor returned exit 1. The live PID could not be independently
bound because systemd access is denied. This worker's pinned-local Docker server
version query exited 1 with permission denied. That is not successful verification
from Adminli. Supported live-control/session-delivery tools are absent here; the
main consultation was rate-limited (note #1512). No reload, forced interruption,
duplicate worker, native sandbox bypass or live Docker success was performed.

Commit/scanner results and the exact host activation/verification handback follow.
Do not mark #2285 fixed or ready while the runtime acceptance is unmet.

## Committed result and blocked host action

Source checkpoint: `6c82797a`. Pre-commit security reported zero critical/high
findings and two medium regex warnings in unchanged portions of commands.ts
(lines 1517 and 1979), with no incomplete layers. No baseline or hook was changed.
Post-commit scope and forced-deep scans of `0f7092a8..6c82797a` completed with
exit 0 but skipped because Docker is unavailable to this executor; deep coverage
remains unverified. Logs: `/tmp/neo-existing-session-{scope,security}.log`.

The recorded boot was checked again after the source commit and is still
8a5754b2. This does not independently establish a live PID. No live-control or
host-execution tool is exposed here, and current Docker access is denied.
The remaining action is host-owned: at a confirmed safe idle boundary, authorize
and apply the checked Neo update containing 4bd7225d and 6c82797a through the
supported controls; verify the active build; resume the existing Adminli session
naturally and obtain its successful read-only Docker server-version result with
identity/time. A timed reload must not interrupt active work or database changes.

This is a service activation/verification action, not another request for ordinary
Codex execution permission. CLAUDE.md lines 97–105 retain separate restart and
publication authority. Until the host action and affected-worker check succeed,
the overall issue remains blocked. No push, restart, duplicate worker or alert send
was performed by this run; only pre-existing unrelated untracked files remain.

## Checklist continuation: read-only results

The saved boot remains `8a5754b2`; its active-process identity is still unverified.
A fresh pinned-local Docker server-version query from this Neo worker exited 1
with permission denied. It is not an Adminli worker result. Request #1515 remains
open with the exact next-turn read-only check; the note records coordination and
does not dispatch work. Tool discovery found no exposed live-control path, and
Adminli/main consultations (#1514/#1516) could not answer because their provider's
weekly allowance is exhausted. No test was rerun for this checklist-only edit.
Active build verification, actual activation if needed, affected-worker Docker
success and Docker-based security coverage remain unchecked. Overall #2285 stays
blocked; no restart, publication, other-project write or alert send was performed.

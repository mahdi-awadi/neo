# Codex models and SDK update implementation plan

Use implementer subagents task by task; one owner per file, followed by final
planner review. This small, authorized maintenance change needs no new approval
gate. Preserve the existing dirty permission-plan file and untracked files.

**Goal:** Configure planner/review `gpt-6.3-astra`/`high`, execution
`gpt-6.2-sol`/`medium`, and pin the verified stable Codex SDK.
**Seam:** Existing workerEnv/profile resolution and private native planner role.
**Stack:** Bun, TypeScript, @openai/codex-sdk 0.180.0.
**Spec:** `docs/superpowers/specs/2026-12-29-codex-models-sdk-update.md`.

## Step 1: SDK update

Owner implementer-sdk: `package.json`, `bun.lock`. If the new SDK exposes a
compatibility defect, this owner may change only the necessary adapter in
`src/engine/session-runner.ts` or `src/engine/codex-planner.ts` and its existing
focused test in `tests/session-runner.test.ts`, after identifying the failure.

- [x] Confirm the lead's registry result (latest stable 0.180.0; no prerelease),
  inspect installed/exported SDK surfaces used by Neo and update the exact pin.
- [x] Regenerate the lockfile with the existing package manager; inspect the
  diff for unrelated upgrades and retain frozen-checkout installability.
- [x] Run existing focused Codex runner tests covering model/effort options,
  private planner creation/cleanup, full-access serialization, resumed turns
  and native collaboration events. Include `tests/offline-sdk.test.ts` so the
  compatibility checks retain their offline guard. No real model request.
- [x] Assess compatibility defects: no behavior broke, so no adapter change or
  new failing-test cycle was needed (conditional implementation not applicable).
- [x] Report exact commands/results and installed SDK/CLI versions to the lead.

## Step 2: Deployment model settings and documentation

Owner implementer-models: gitignored `config.json`, `config.example.json`,
`docs/CONFIG.md`, `docs/sdk-notes.md`. This step can run beside Step 1; runtime
compatibility validation waits for Step 1's installation to settle.

- [x] Read only allowlisted model/effort fields and relevant explicit profile
  overrides. Preserve existing file mode and all unrelated config fields.
- [x] Update the four workerEnv values in the spec through the existing local
  configuration. Do not add a new mechanism or write global agent files.
- [x] Add the requested values to the tracked example and explain planner/final
  review versus worker/inherited execution-subagent defaults in the guides.
  Preserve historical real-run verification as history; do not relabel it as
  a successful run of the new models or SDK.
- [x] Check the actual profile/role preparation with a disposable offline
  fixture, outputting only requested/resolved model and effort. Read the
  generated role before cleanup; no permanent role files or credential output.
- [x] Run only the existing affected worker-profile/planner configuration
  tests, coordinating with Step 1 so identical tests are not rerun.
- [x] Report whether any explicit native model/effort overrides prevent the
  requested defaults taking effect; do not silently alter unrelated policies.

## Lead integration and completion

- [x] Review each owned diff and reported checks; preserve unrelated dirty work.
- [x] After installation and both steps settle, run `bunx tsc --noEmit` once;
  delegate the command with its own log. No full test suite or new test layer.
- [x] Obtain final planner review against the spec and resolve concrete findings.
- [x] Commit the owned model/SDK package and documentation checkpoint as
  `1d225cb1`; keep `config.json` gitignored and report it as local state.
  The reviewed mobile security correction is committed as `910cbcca` below.
- [x] Run and report required post-commit scope/security checks on the actual
  change range. Never weaken a hook, baseline or test.
- [ ] Obtain security clearance: nine remaining high Trivy findings in untracked
  research files still block; executing the scan does not clear its gate.
- [x] Record checked commits, exact stable SDK and effective configuration.
  Explain that the running daemon needs the approved normal activation path
  to load changed config/SDK; do not restart or claim the new models are live.

Review focus: explicit model/effort precedence; no alpha dependency; native
planner lifetime across resumed turns; preserved full-access/local Docker
configuration; truthful distinction between stored defaults and live sessions.

## Step 3: Required mobile dependency security remediation

Discovered by the required deep scan after source commit `1d225cb1`. Owner
implementer-mobile-security: `apps/mobile/package.json` and
`apps/mobile/package-lock.json` only. Decision: ADR-0173, conditional on actual
compatibility. Do not change package scripts, test expectations or security checks.

- [x] Confirm advisory-fixed versions and the actual parent dependency chains;
  distinguish these tracked dependency findings from the installed scanner's
  unrelated untracked research-file Trivy findings.
- [x] Validate the fixed parse5/jsdom integration on the supported mobile test
  runtime before choosing the temporary npm override; preserve the existing
  runtime requirement. A disposable Node fixture alone does not close this step.
- [x] Refresh node-forge within its supported parent range and, only if compatible,
  apply the narrow parse5 override. Regenerate only the affected lockfile entries.
- [x] Run relevant existing mobile checks, inspect fixed versions and report
  exact commands/results. No full application suite, scripts or check weakening.
- [x] Have the planner review the dependency changes and compatibility evidence.
- [x] Commit the reviewed mobile correction and its decision record locally as
  `910cbcca`.
- [x] Rescan the committed correction and report the remaining shared-scanner
  scope defect without suppression, rebaselining or unapproved check replacement.
  All three targeted OSV dependency findings are gone; ADR-0173 is accepted.
- [ ] Clear the remaining shared-scanner gate through the authorized process;
  decision `06d84fbe` remains open and note #1551 remains open.

The existing 98 Codex checks and integrated typecheck remain valid unless the
mobile change alters their inputs; do not rerun them as an unrelated test layer.

## Verified build results (2026-12-29)

- Official registry `latest`: `@openai/codex-sdk` 0.180.0, published
  2026-12-23; alpha 0.181.0 is excluded. Manifest, lockfile, installed SDK and
  bundled CLI resolve 0.180.0. Only the Codex dependency chain changed.
- Frozen install: exit 0, no lockfile changes
  (`/tmp/neo-model-sdk-frozen-install.log`).
- Focused Codex runner/offline checks: 46 passed, 0 failed, 308 assertions
  (`/tmp/neo-model-sdk-tests.log`). The offline guard remained in force.
- Installed native configuration-parser check: 1 passed, 0 failed, 2 assertions
  (`/tmp/neo-model-sdk-parser.log`); it executed no worker shell or model request.
- Worker-profile checks: 51 passed, 0 failed, 244 assertions
  (`/tmp/neo-models-worker-profile.log`). Total focused checks: 98 passed.
- One integrated `bunx tsc --noEmit`: exit 0, no diagnostics
  (`/tmp/neo-model-sdk-typecheck.log`). No full application suite ran.
- Disposable offline profile/runner/role preparation verified project, dispatch
  and loop workers use `gpt-6.2-sol`/`medium`, with generated planner/review
  `gpt-6.3-astra`/`high`; all temporary roles were removed
  (`/tmp/neo-models-effective.log`). No live inference was requested.
- Local `config.json` remains gitignored. Atomic replacement preserved its mode
  and all unrelated fields. No explicit local worker model/effort override was
  found; explicit future call-site or custom-role overrides retain precedence.

The model/SDK final review completed and source commit `1d225cb1` exists. The
initial required deep scan reported 12 high findings: three genuine mobile
dependency findings and nine Trivy findings in confirmed untracked research files.
No incomplete layers were reported. The scanner scope defect is recorded in note
#1551; its report is not permission to change shared checks or treat the gate as
passed. The mobile dependency correction is committed as `910cbcca`. The completed
rescan report `.security/reports/push-20261229-190123.json` records zero critical,
nine high, 18 medium and six low findings, with `incomplete: []`. All three
targeted OSV dependency findings are gone. The remaining nine high Trivy findings
in untracked research files still block security clearance.
The configured/installed result is not yet a live activation: the running daemon
must load the new configuration and SDK through its specifically approved normal
reload path at a safe boundary. This update performs no reload or publication.

## Mobile security correction reviewed (2026-12-29)

- The manifest adds only the temporary parse5 8.1.1 override. Lockfile package
  changes are node-forge 1.4.5 to 1.6.0 (inside Expo's existing supported range),
  parse5 7.3.0 to 8.1.1, and its required entities dependency 6.0.1 to 9.0.0.
- A clean npm install materialized the exact corrected lockfile. Compatibility
  ran on checksum-verified official Node 24.24.0, within the unchanged mobile
  runtime requirement `>=24.3.0`; no test scripts or checks were changed.
- Actual installed jsdom 26.1.0/Jest environment lifecycle, DOM parsing,
  fragment serialization, malformed-surrogate handling and certificate
  roundtrip checks passed (`/tmp/neo-model-sdk-mobile-actual.log`).
- Existing scoped iOS device-screen checks: 2 passed; native checks: 3 passed;
  mobile typecheck: exit 0. Logs are `/tmp/neo-model-sdk-mobile-jest-postfix.log`,
  `/tmp/neo-model-sdk-mobile-native-postfix.log` and
  `/tmp/neo-model-sdk-mobile-typecheck-postfix.log`.
- Final dependency review found no blocking compatibility or scope issue.
  The committed rescan confirmed all three targeted OSV findings are gone, so
  ADR-0173 is accepted. This does not establish a passing overall security gate
  or live model/SDK activation.


## Remaining shared-kit decision

Decision `06d84fbe` for shared-kit installation/acceptance is still **open**;
read-only decision inspection confirmed `status: open` and `answered_via: null`.
Note #1551 is also open. An instruction to execute this plan is not an answer to
that specific decision. No repeated operator question, shared-check replacement,
baseline edit or suppression is part of this continuation.

A fresh registry check still identifies `@openai/codex-sdk` 0.180.0 as stable
`latest`; the manifest and installed SDK also resolve 0.180.0. Stored settings
remain `gpt-6.3-astra`/`high` for planning/final review and
`gpt-6.2-sol`/`medium` for workers and default-inherited execution subagents.
The running daemon still needs the specifically approved safe reload to load
the updated configuration/SDK. No reload or publication was performed.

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
- [ ] Commit only the owned tracked package/docs/adapter changes in logical
  checkpoints; keep `config.json` gitignored and report it as local state.
- [ ] Run required post-commit scope/security checks on the actual change range;
  a new high/critical finding blocks. Never weaken a hook, baseline or test.
- [ ] Record checked commit, exact stable SDK and effective configuration.
  Explain that the running daemon needs the approved normal activation path
  to load changed config/SDK; do not restart or claim the new models are live.

Review focus: explicit model/effort precedence; no alpha dependency; native
planner lifetime across resumed turns; preserved full-access/local Docker
configuration; truthful distinction between stored defaults and live sessions.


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

Final planner review, local commit and required security checks remain pending.
The configured/installed result is not yet a live activation: the running daemon
must load the new configuration and SDK through its specifically approved normal
reload path at a safe boundary. This update performs no reload or publication.

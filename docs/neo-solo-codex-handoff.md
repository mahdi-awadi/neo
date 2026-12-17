# Neo Solo handoff for Codex on the operator’s machine

**Start here.** Continue the multi-project platform in `mahdi-awadi/neo`. The operator is Neo, a solo developer using Claude Code and ChatGPT Codex across ten projects. Optimize verified work per dollar and hands-on time. Keep both direct CLIs usable. The reported monthly baseline is USD 200 for Claude plus USD 100 for ChatGPT. No savings or platform-wide 10× improvement has been demonstrated.

**First session goal.** Verify the checkout and the local checks below. Then reproduce and fix the mobile export variation with a regression test. In parallel, prepare the private N13 decision. If an account, device, or operator decision is unavailable, continue the independent offline work. Return tested commits, unresolved gates and the next concrete action.

## 1. Locate the right code

The published implementation is `origin/work` at `9785f029cfb1ae7c30944690d89cff905c5d06e9`. It contains 25 commits since `073dcf6e1175293c58f644ad195c5ae1fb7065bc`, the last observed `main` and `dev`. The handoff adds documentation only. A running daemon can be on a different revision.

Read `AGENTS.md`, `CLAUDE.md`, `docs/release-policy.md` and `docs/solo-implementation.md` in the checkout. Treat historical restart notes in `HANDOFF.md` and `WIP.md` as context. Preserve local edits, queues, settings and any running instance. Check from the repository root.

```sh
git status --short --branch
git branch -vv
git rev-parse HEAD
git merge-base --is-ancestor 9785f029cfb1ae7c30944690d89cff905c5d06e9 HEAD
```

Exit 0 on the last command means the implementation is present. If missing, use the published `work` branch in an isolated development checkout. The optional handoff kit also has an incremental Git bundle and instructions in `OFFLINE.md`. Keep an active deployment on its existing checkout.

The prior push authorization was used. This note grants no permission to pull or merge, push, start CI, restart a service, deploy, publish, access other projects or accounts, spend money or change subscriptions. Get fresh, specific approval for the relevant action and downstream effects. Keep private configuration, evidence and secrets outside Git and worker mounts. Never request tokens in chat.

## 2. Establish a safe baseline

Cloud used Linux x86-64, Bun 1.3.11 and Node 24.22.3. Use a clean development shell with no API keys, inherited provider credentials or live-test flags. `--no-env-file` does not clear inherited values. In particular leave `NEO_SDK_LIVE`, `NEO_LIVE`, `NEO_CHANGESET_HARNESS` and `NEO_DEPLOY_HARNESS` unset. Use the repository’s Docker checks with a local socket. Avoid starting the machine’s daemon for setup.

```sh
bun --no-env-file install --frozen-lockfile
(cd apps/web && bun --no-env-file install --frozen-lockfile --ignore-scripts)
bun --no-env-file run typecheck
(cd apps/web && bun --no-env-file run typecheck)
bun --no-env-file test --timeout 30000 ./tests/solo-pilot*.test.ts ./tests/solo.test.ts ./tests/budget-solo.test.ts ./tests/workspace-operations.test.ts ./tests/service-evidence*.test.ts
bun --no-env-file test --timeout 30000 ./tests/workspace-browser.test.ts
```

Expect 52 focused tests and seven browser tests on this revision. If the browser tests skip, install the matching Chromium with `./node_modules/.bin/playwright-core install chromium` where downloads are available. Run browser files separately. Use `docs/solo-implementation.md` for full regression coverage. Keep tests that assume fixed machine paths in a disposable environment.

For a private ten-project demo use the README command below. Use `ar` in place of `en` to check RTL. Keep the one-use loopback login private and stop the demo with Ctrl+C.

```sh
NEO_WORKSPACE=1 NEO_WORKSPACE_CONNECTIONS=1 NEO_COMPANION=1 NEO_COMPANION_READ_ONLY=1 bun --no-env-file tools/console-demo/serve.ts --solo en
```

## 3. Work that can proceed offline

- **N40–N41, mobile.** In `apps/mobile`, use Node 24.3+ and `npm ci --ignore-scripts --no-audit --no-fund`, then `npm run verify` and `npm run integration`. Read `docs/mobile.md`. Expo produced different executable Hermes bytes depending on which platform finished first. Repeat both orders in fresh output directories. Use the kit’s `mobile/repro.py` with two export directories. It checks the supported Hermes format, including temporary compiler names and checksums. Test separate single-platform exports and verify platform IDs, assets and digests before adopting a fix. Keep exact artifact hashes and preserve the release block. Never use debug signing for release. Android needs the SDK and JDK, iOS needs Xcode on macOS. Check physical devices, screen readers, RTL, storage, biometric unlock, revocation and stale or offline answers. Only routine questions can be answered from a phone.
- **N17–N23, runtime.** Keep Bun and SQLite as the single active scheduler. The Go and PostgreSQL alternative stays in `tools/scheduler-lab`. See ADR 0133, `tools/worker-lab/README.md` and the lab README. Recheck workload parity, CPU and memory limits, ownership fencing, recovery and host cost before proposing a switch. No dual dispatch.
- **N24–N30, workspace.** Preserve exact revisions, cross-repository compatibility, environment isolation, signed CI deduplication and bilingual controls. Verify learning only on independent examples with expiry and rollback. Review the 73 existing raw HTML scanner warnings in `src/frontends/web/app.ts` against the baseline. See `docs/workspace.md` and `docs/solo-learning.md`.
- **N31–N39, connections.** Follow `docs/connection-rehearsal.md` and `docs/service-evidence.md`. Use unique credential references. Verify separate worker identity, filesystem and Docker socket isolation before any host enablement. SDK status tools use approved credential-free images with networking disabled. HTTPS stays operator-only. GitHub, Cloud Run, Firebase, Play, Apple, Meta and incident reports used fixtures. Verify only approved, read-only scopes against live services. Crashlytics, store signing and actual tester outcomes remain separate.
- **N42–N44, recovery and release.** Use `docs/solo-operations.md`, `tools/ops/check-container.sh` and `tools/ops/check-build.sh`. Set actual host retention and recovery targets. Check encrypted recovery on disposable data. Rehearse staging, Play internal and TestFlight using mocks. A real canary needs explicit target, revision, costs, rollback plan and approval. Verify running revision, errors, latency, backlog and quota before considering expansion.

## 4. Unblock the real pilot

`docs/superpowers/plans/neo-solo-backlog.json` has all 44 acceptance criteria and dependencies. `docs/superpowers/plans/neo-solo-progress.json` records N01–N12 verified and N13 blocked. Later tickets have local implementation and rehearsal evidence. Real paired observations are **0 of 30** at handoff.

**N13.** Before reading the first private project, checking an account or starting a provider task, ask Neo to approve one exact, owned development checkout as P01, permitted provider routes, interactive reserve, expiry and stop conditions. Confirm current account eligibility, disabled overages and no paid fallback. Keep customer work off personal subscriptions. The Solo profile is opt-in. See `docs/solo-pilot.md` and ADR 0130 for protected local settings and expiry. The demo flag does not activate the daemon.

To inspect the blank schema without a project or account, run `bun --no-env-file tools/pilot/trial.ts schema consent`. Resume an existing private journal with `status`. Only for a new trial, choose an absent private path outside the repository and all worker mounts.

```sh
umask 077
trial_dir="$HOME/neo-private-trial"
bun --no-env-file tools/pilot/trial.ts init "$trial_dir"
bun --no-env-file tools/pilot/trial.ts draft "$trial_dir"
bun --no-env-file tools/pilot/trial.ts status "$trial_dir"
```

Review the draft privately. Record only real, approved facts with `record`. A successful command can still report pending. The recorder never runs the work. Do not fabricate consent or observations. The 11 live probes in `tests/sdk-live` require separately scoped access and can consume quota. Review each probe before selecting it.

**N14–N16.** Compare direct CLI and Neo on isolated copies with identical baseline, model and independent checks. Alternate order, retain failures and measure active time, elapsed time, verified results, extra spend and incidents. Carry one journal through 1, 3 and 10 projects with at least 3, 9 and 30 cumulative pairs. Each expansion needs its own decision. Require 20 joint successes, at least 30% lower median active time, no quality regression, no extra spend and no safety incidents for the final review. N44 also requires comparable output and actual invoices for full calendar months before and after an authorized canary.

## 5. Evidence and closeout

Prior cloud runs recorded 10,146 passing root tests, 11 skipped authenticated probes, 44 mobile checks and 21 Go race tests. Two real SDK clients resumed sessions against loopback model fixtures. Ten concurrent clients completed 600 scoped reads. Phone answer races accepted one of ten attempts per language. The isolated daemon recovered from a forced stop. A separate encrypted restore recovered 1,000 synthetic tasks. No private trial, signed native release or production deployment was established.

Work in tested local commits. Update the progress JSON and implementation notes when criteria are met. Keep raw trial evidence private. Report the tested commit, commands, pass and skip counts, unresolved decisions and any separately verified running revision. Distinguish measured cost savings from time improvements.

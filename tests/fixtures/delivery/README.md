# Parcel quote delivery fixture

The fixture creates a Git repository under a caller-owned temporary root, using only synthetic data. It requires Bun, local Git and Playwright's installed Chromium. Run `bun --no-env-file test ./tests/delivery-loop.test.ts` with `PLAYWRIGHT_BROWSERS_PATH` pointing to the existing browser cache. The test removes its temporary root and verifies detached worktree cleanup.

1. Call `seed({ root, project, folder, ledger })` with a fresh project directory path directly below the temporary root and an open file-backed Ledger. This seeds the dev repository and accepts its exact check policy.
2. Call `observeBroken(fixture)` before task intake. This starts the checked-out app on loopback, reads its real API response and rendered browser result, saves a screenshot and stops the process.
3. Admit a bug task with `DELIVERY_CRITERIA`. For wizard intake, pass the actual executing plan and admitted todo IDs. Call `repair(fixture, { task, todoId, orderId, planId }, broken)` with the supplied order ID and original observation object. The todo must be queued and unassigned, or running under that exact order with matching start facts and accepted policy. The fixture records supplemental tester items, observes the new regression fail before editing the service, records the cause, commits the repair together with any approved wizard artifacts, and retests the restarted development app.
4. Call `independentlyProbe(fixture, candidate)` with the same candidate and ledger identity. The real hub creates a detached verification checkout. It runs the accepted tests, checks reproduction on base and head, runs the tester and reviewer and stores evidence in the ledger. Only the SDK boundaries are scripted. The tester checks HTTP and uses real Chromium captures. The independent reviewer checks the actual diff and probes a table of expected API results.

The independent receipt includes the exact base and tested head, frozen policy and acceptance digests, verification ID, timestamps, check result hashes and capture hashes. The caller owns task settlement and synthetic operator acceptance. The test opens a second connection to the same file-backed ledger and repeats independent verification on the same candidate. Missing captures, policy substitution and an unrepaired regression never establish verified delivery.

Use `observeCandidate(fixture, head)` for a fresh loopback API and browser observation tied to the exact clean worktree before and after the probe.

## Roadmap checks 43–45

Run from the root of the Neo checkout being verified. Use the existing Bun dependencies, local Git, tar and a matching installed Playwright Chromium on Linux. Set `PLAYWRIGHT_BROWSERS_PATH` to that cache first. Run the two browser suites separately so each can write its receipt. The portfolio suite runs one project in ordinary discovery and extends that run to 3 and 10 only with `NEO_PORTFOLIO_SCALE=1`.

```bash
(
  set -eu
  umask 077
  check_home=$(mktemp -d /tmp/neo-delivery-home.XXXXXX)
  receipt_dir=$(mktemp -d /tmp/neo-delivery-proof.XXXXXX)
  trap 'rm -rf "$check_home"' EXIT
  printf 'Proof directory %s\n' "$receipt_dir"
  git rev-parse HEAD
  git status --short

  run_local() {
    env -i HOME="$check_home" PATH="$PATH" \
      PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:?Set the installed Chromium cache}" \
      NEO_REHEARSAL_DIR="$receipt_dir" "$@"
  }

  run_local bun --no-env-file test --timeout 120000 ./tests/operations-delivery.test.ts
  run_local NEO_PORTFOLIO_SCALE=1 bun --no-env-file test --timeout 120000 ./tests/portfolio-delivery.test.ts
  run_local bun --no-env-file tools/ops/portfolio-recovery.ts
)
```

Check both named browser cases passed with zero skips and the private output directory has two fresh JSON files. Keep the Neo source revision and worktree status with the run record. The receipt commit IDs identify generated parcel quote repositories.

- `operations-delivery.json` links the loopback API and browser observations, incident, bug wizard, approved plan, local repair, detached verification, archived candidate and recovery observation. Readiness is an operator review checkpoint. Rollout and recovery use simulated deployment receipts and an advanced fixture clock. The API probes, Chromium captures, test assertions, Git commits and archived bytes come from the local run.
- `portfolio-delivery.json` records a single ledger expanded by 1, 2 and 7 independent Git projects. Each adds one repair with the same task label and criteria. New tasks are admitted before settlement. In the 3- and 10-project cohorts, the first waits for acceptance while peers settle. Each checkpoint reopens the database, reads the Workspace projection, and checks the exact project, checkout, todo, order, verification and operator pass against local Git and ledger evidence. Missing, superseded and crossed proofs are exercised separately from the ten repairs. Release and behavior remain unknown in the portfolio readout. Local elapsed times include fixture setup, repair, testing, ledger reopen and proof controls. They are wall times from a sequential rehearsal.
- `tools/ops/portfolio-recovery.ts` separately exercises process interruption, archive restore and queue replay at the same three sizes. The portfolio receipt measures delivery and readback after opening SQLite again. Use the recovery drill for scheduler and crash recovery evidence.

The worker, tester, reviewer and operator are scripted. Fixture results measure repeatable functional checks, local evidence binding and project isolation. For a common-input grader comparison, run `bun --no-env-file test --timeout 120000 ./tests/golden-grade.test.ts` on clean baseline and candidate snapshots with identical test and fixture bytes. Compare individual outcomes for a recovered fix, a known bad change and unavailable input. This measures grader behavior on those inputs. The receipts leave real tokens, dollars and human active time unmeasured. A separate approved paired trial using the [Solo recorder](../../../docs/solo-pilot.md) is needed for measured operator-time and spend decisions. These checks supply local synthetic evidence for the roadmap. Live operation remains unverified.

# Parcel quote delivery fixture

The fixture creates a Git repository under a caller-owned temporary root, using only synthetic data. It requires Bun, local Git and Playwright's installed Chromium. Run `bun --no-env-file test ./tests/delivery-loop.test.ts` with `PLAYWRIGHT_BROWSERS_PATH` pointing to the existing browser cache. The test removes its temporary root and verifies detached worktree cleanup.

1. Call `seed({ root, project, folder, ledger })` with a fresh project directory path directly below the temporary root and an open file-backed Ledger. This seeds the dev repository and accepts its exact check policy.
2. Call `observeBroken(fixture)` before task intake. This starts the checked-out app on loopback, reads its real API response and rendered browser result, saves a screenshot and stops the process.
3. Admit a bug task with `DELIVERY_CRITERIA`. For wizard intake, pass the actual executing plan and admitted todo IDs. Call `repair(fixture, { task, todoId, orderId, planId }, broken)` with the supplied order ID. The fixture records supplemental tester items, observes the new regression fail before editing the service, records the cause, commits the repair together with any approved wizard artifacts, and retests the restarted development app.
4. Call `independentlyProbe(fixture, candidate)` with the same candidate and ledger identity. The real hub creates a detached verification checkout. It runs the accepted tests, checks reproduction on base and head, runs the tester and reviewer and stores evidence in the ledger. Only the SDK boundaries are scripted. The tester checks HTTP and uses real Chromium captures. The independent reviewer checks the actual diff and probes a table of expected API results.

The independent receipt includes the exact base and tested head, frozen policy and acceptance digests, verification ID, timestamps, check result hashes and capture hashes. The caller owns task settlement and synthetic operator acceptance. The test opens a second connection to the same file-backed ledger and repeats independent verification on the same candidate. Missing captures, policy substitution and an unrepaired regression never establish verified delivery.

Use `observeCandidate(fixture, head)` for a fresh loopback API and browser observation tied to the exact clean worktree before and after the probe.

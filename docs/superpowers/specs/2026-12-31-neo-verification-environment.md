# Neo verification environment

The starting revision is `db54f3ebfd0a5b777bfffda39261ddcef5bfe024`, which contains the work from #2381 and #2382. This order restores verification and checks whether that work can safely become live.

The existing verification policy is the interface. A clean checkout runs the same frozen install, typecheck and test commands. The root install prepares the independently locked Workspace package using Bun's package lifecycle. The Git launch observation uses the same worktree and HEAD checks when a pager is configured. The mobile dependency lockfile moves affected packages to compatible fixed releases.

## Acceptance criteria

1. Reproduce the seven Workspace failures and two Git observation failures on the exact starting revision. Verify the corrected setup and the pager behavior with the existing focused tests and a regression that retains the Git-routing guard.
2. The frozen root install prepares Workspace from its own lockfile with scripts disabled for the nested install. A failed nested install makes the root install fail. The verification policy, test config and existing assertions are preserved.
3. Record the mobile advisory IDs, affected versions and full dependency paths. Update only the affected compatible lockfile versions and verify the Workspace and mobile builds.
4. Compare the clean baseline and candidate using the same fresh, pinned scanner database. Run the required deep scan and independent security review on the final revision. Record incomplete scans and treat missing results as a blocker.
5. In an isolated copy of the original ledger, repeat plan recovery and confirm stale reviews cannot create duplicate todos. Legitimate new and revised reviews remain actionable. Live cards are inspected read-only.
6. On the exact final commit, run full frozen verification from a clean checkout after the focused checks. Report the revision, all gate results and any blocker.
7. Once all required results are green and the worker has settled, the manager can issue one graceful `/reload` through the operator channel. Confirm health, the exact boot revision and review reconciliation. A failed or missing gate blocks the reload.

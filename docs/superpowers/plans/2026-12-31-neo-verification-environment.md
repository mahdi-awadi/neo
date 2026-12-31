# Neo verification environment implementation plan

The [specification](../specs/2026-12-31-neo-verification-environment.md) covers the verification and rollout criteria. Begin at `db54f3ebfd0a5b777bfffda39261ddcef5bfe024`.

1. Run the unchanged root frozen install in a clean detached baseline. Reproduce the Workspace failures in `tests/planner-browser-finops.test.ts`, `tests/planner-browser.test.ts`, `tests/workspace-wizard-integrated-browser.test.ts` and `tests/workspace.test.ts`. Reproduce the Git failures with an inherited `GIT_PAGER` in `tests/run-heads.test.ts`. Use the documented locked Workspace install and a child process without an inherited pager as controls.
2. Configure the root package lifecycle in `package.json` to install Workspace with the existing frozen lockfile and dependency scripts disabled. Record the choice in ADR-0190. Exercise the focused Workspace tests and typecheck from a clean root install.
3. Add a failing pager regression in `tests/run-heads.test.ts`. Keep the Git routing guard in `src/engine/git-read.ts`, explicitly disable paging for the launch observation and document the distinction in ADR-0156. Run the focused Git tests.
4. Capture the mobile dependency graph with `npm ls ws --all --package-lock-only`. Apply the smallest in-range updates to `apps/mobile/package-lock.json`. Check the package tree using a locked install on supported Node and verify Workspace and both mobile exports.
5. Commit reviewed checkpoints. Compare clean base and candidate with the same fresh scanner database. Capture the scope check, deep scan and independent security review against the final revision.
6. On the final clean checkout, run unchanged frozen install, typecheck and the complete test suite. Reconcile plan reviews on a private copy of the original ledger and verify stale, new and revised behavior with an isolated submission path. Wait for the final planner review.
7. Report the exact revision and evidence to the manager. After a successful verification and worker settlement, the manager uses the supported graceful reload and confirms live status. If a required result is unavailable or fails, return the checkpoint and exact next action.

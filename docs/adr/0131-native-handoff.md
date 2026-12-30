# 0131 · Pause a checkout for Claude Code or Codex

## Status

Implemented locally. The tests use temporary Git repositories, fake checks and local ledgers. They never log in to a provider.

## Decision

Give the operator exclusive use of a canonical checkout for one scoped change. Persist the reservation and queue pause together in the existing ledger. Neo checks it before launching a worker, including through aliases and nested folders. Restarting the daemon or reaching the 24-hour expiry keeps the hold in place.

An admin can hand off an idle operator task that failed verification or awaits acceptance. The completed run must have a ready claim, known revision, clean named branch, no pending decisions and no prior acceptance passes. Customer work, side lanes and managed workspaces are excluded. Close any open session first. Use a project with an accepted verification policy and verification enabled.

## Operator walkthrough

1. In Neo, use `/native take 42 claude src/api.ts tests/api.test.ts`. Substitute `codex` for Codex. List one to 24 exact project-relative files. Spaces, wildcards, dotfiles and sensitive paths are unsupported.
2. From Neo's installation directory on the same machine, run `bun --no-env-file tools/native-handoff.ts /absolute/path/to/project`. The reader opens `data/ledger.db` read-only and prints a JSON brief while the checkout still matches. Review it before sharing. The summary uses the first task line and redacts known credential, approval and injection patterns. Unknown sensitive text can evade these filters. Only public failing check names at the starting revision are included. Chat history, check output, hidden tests, credentials and decision records stay out of the export.
3. In the project directory, start `claude` or `codex` manually under your own login and normal permissions. Share only the reviewed brief. Run local checks and leave one local commit directly on the original revision and branch. Close the native writer. Neo never starts that CLI, transfers permissions or authorizes publication. The operator controls its account, costs and file access.
4. In Neo, use `/native inspect 42`. Neo compares the checkout, branch, parent commit, exact paths and file modes. Only regular non-executable file changes are supported. Review the actual change locally with `git diff --no-ext-diff HEAD^ HEAD` before running checks. An in-scope change can still alter code executed by a test.
5. Use `/verify 42` and wait for a pass. This runs the project's existing checks and any configured reviewers, which may consume subscription allowance. Normal verification rules apply. Enforce mode can update the todo now. Observe mode leaves its status unchanged.
6. Use `/native return 42 <full-commit-sha>` with the SHA from inspection. Neo rechecks the checkout and requires a passing verification recorded after inspection for this exact todo, order, revision and accepted policy. A return releases the reservation and leaves the queue paused. Resolve any remaining decisions independently, then use `/todo resume <project>`.

## Recovery and limits

Keep the work in the native tool and Neo paused if the checkout changes or checks fail. For another attempt, keep a single direct commit, repeat inspection and verify the new SHA. To abandon a handoff, preserve your changes separately, restore the original clean checkout and branch, then use `/native cancel 42`. Cancellation works after expiry. It leaves the queue paused and preserves verification history. Neo never resets, imports, pushes or deploys a commit in this flow.

The reservation coordinates Neo-managed launches on this daemon. It cannot control external editors or authenticate a commit author. A local admin must review and confirm the exact revision. Use trusted repositories with ordinary Git status semantics. Ignored files and work outside Git remain the operator's responsibility.

Run `bun --no-env-file test ./tests/native-handoff.test.ts` to exercise both provider choices, a real verification cycle with a stubbed command, and refusal paths.

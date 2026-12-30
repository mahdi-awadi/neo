# Agent SDK 0.3.356, the 5.6/5.2 model pins, and automatic "always latest"

Order (operator, 23 Dec): update the Claude Agent SDK (installed 0.3.328, latest 0.3.356); workers on `claude-sonnet-5-6`, planner on `claude-opus-5-6`. Local commit only: no push, no merge, no restart. Say when it is ready for a restart.
Operator reply to the first plan: "fable is 5.2 too" and "find a way to do always latest, not to do it manually". This version of the plan includes both.

Neo moved the order to BIG because a test file name matches its "auth" rule (`tests/session-runner-config.test.ts`). Nothing here touches authentication or authorization: it is a package bump, model-id pins and the updater.

## Facts checked

- SDK 0.3.356 (Claude Code 2.1.356) lists `claude-sonnet-5-6`, `claude-opus-5-6`, `claude-fable-5-2` (and `claude-haiku-5-5`) in its model allowlist. Bundle ids are the source of truth for which models exist.
- The model pins are written in one place: `CLAUDE_TIER_MODELS` in `src/engine/model-resolver.ts`. The planner (`DEFAULT_PLANNER.model = "opus"`), implementer and workers (`"sonnet"`) resolve through it. Local `config.json` has `models.default = claude-sonnet-5-5` (a literal, gitignored).
- Scratch install of 0.3.356 changed only `package.json` and `bun.lock`; `bunx tsc --noEmit` is clean.
- Why it is not already automatic: the daily updater (ADR-0009, `update-sdk.ts`) does bump the SDK in its own worktree, gated on tsc and tests, and never touches the live `node_modules`. Two gaps: (1) the running daemon still has `hold breaking: on`, so it held 0.3.353/0.3.354 (the local `config.json` already says `updates.holdBreaking: false`; it applies at the next restart); (2) it only reports new model ids and never moves the pins, so the pins and several tests are edited by hand.

## Change

Part A — this order (pins and SDK)
1. `package.json`, `bun.lock`: SDK `0.3.328` → `0.3.356` (done in the working tree from the scratch install; the live `node_modules` stays untouched until restart).
2. `src/engine/model-resolver.ts` `CLAUDE_TIER_MODELS`: `opus: claude-opus-5-6`, `sonnet: claude-sonnet-5-6`, `fable: claude-fable-5-2`. Haiku stays `claude-haiku-4-5`. Fable stays unused (no-Fable rule); only its pin moves.
3. Tests that follow the pin read `CLAUDE_TIER_MODELS` instead of a literal id (`tests/config.test.ts`, `tests/session-runner-config.test.ts`, `tests/todo-lanes.test.ts`), so the next pin move needs no test edit.
4. Docs that state the pin: `docs/CONFIG.md`, `config.example.json`, `docs/sdk-notes.md`, `CONTEXT.md`; ADR-0005 and ADR-0009 amendments.

Part B — always latest, no manual step
5. `models.default` in `config.json` accepts a tier word (`"sonnet"`) and the loader resolves it to the pinned id of that tier (`aliases.sonnet`). The loaded value is still a real id, so ADR-0005 holds: no bare alias reaches the SDK. Local `config.json` is set to `"sonnet"` and no longer carries a literal id.
6. The updater's `sdk` source (`update-sdk.ts`), after `bun add` in its worktree and before tsc and tests, reads the new bundle's model ids, takes the highest `claude-<tier>-<major>-<minor>` for each tracked tier, and, when it is higher than the pin, rewrites that line of `CLAUDE_TIER_MODELS` in the same worktree and commit. Tracked tiers come from a new config key `updates.trackTiers`, default `["opus","sonnet","fable"]` (haiku is not moved unless the operator adds it). The bump is merged only when tsc and tests are green with the new pins, as today. The result line says which pins moved.
7. A held-for-breaking SDK release is not auto-merged while `holdBreaking` is on. Recommendation: leave the setting as the operator has it in `config.json` (off); the tsc and test gate in the worktree is the safety net. No config change is made by this order.
8. Everything stays restart-gated: the updater never touches the live checkout, and the operator restarts when ready (after `bun install` in the live checkout).

## Tests (test-first)

- Done: `tests/config.test.ts` pin tests changed first and failed (2 fail) before the pin change.
- New: pin extraction (highest id per tier; ignores dated or odd ids), the `CLAUDE_TIER_MODELS` rewrite, `trackTiers` parsing with a bad value keeping the default, `models.default: "sonnet"` resolving to the pinned id, and a `sdkSource` bump test (fake `sys`) that moves a pin and one that leaves a newer-pinned tier alone.
- Full run: typecheck, then the full suite on a scratch copy with SDK 0.3.356. `async checkout discovery` already fails on HEAD without this work.

## Risks

- A restart plus `bun install` is needed; until then the running build keeps SDK 0.3.328 and 5-5 pins. I do not install into the live `node_modules`.
- Auto pin moves change the model every worker uses after a restart. The gate is the worktree tsc plus tests, and each move is a commit with a result line the operator can read and `/updates rollback`. Cost and effort come from the SDK at run time (ADR-0013).
- A tier id the bundle lists but the subscription does not serve yet would fail at first use. Fable 5-2 is listed in the bundle; it is unused.
- Rollback: revert the commit; the lock file returns the SDK to 0.3.328.

## Delivery

Local commits by pathspec (package.json, bun.lock, model-resolver, config loader, updater, tests, docs). The unrelated stale-plan-approval work in the tree (its own order and approval) is left out. No push, merge, CI or restart. The result says when the restart is possible and that `bun install` must run first.

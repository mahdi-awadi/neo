# Held-out worktree cleanup ownership

Source checkpoint `30c3503` is reviewed and locally checked; no runtime activation, publication, live SDK call or network execution.

## Finding

`heldOutProducer` creates a worktree directly and swallows removal errors and false results. The verifier cannot retry or report that cleanup because its existing `extraWts` set never owns the path. A verification can therefore pass while its held-out scratch tree remains.

## Decision

Extend the existing `ProducerCtx` lifetime seam with required synchronous `registerWorktree(path: string): void`. Its engine implementation adds the exact path to the existing `s.extraWts` set. Use that same function in `prepare`; do not create another tracker. Clarify that `release` removes a registered scratch tree and unregisters it only after positive removal.

The held-out producer registers `made.path` immediately after successful `worktreeAdd`, before its first subsequent await, and calls `await ctx.release(made.path)` in its `finally`. Do not swallow its thrown error. A false removal leaves the tree registered for the existing outer cleanup; persistent false or throw makes the final verification unavailable. An initial throw already makes verification unavailable even if the outer cleanup retry succeeds, preserving conservative exception handling. The outer finally awaits all attempts before releasing the canonical repository slot.

Keep held-out root/key, base revision, patch exclusions, overlay and command behavior unchanged. Rejected: `ctx.prepare` (would introduce frozen restoration/setup into held-out behavior); a second cleanup tracker; producer-local best-effort removal; making registration optional. This extends the existing verification ownership design rather than introducing a new resource subsystem.

## Worker ownership and implementation

The worker owns changes to `src/engine/verify.ts`, `src/engine/verify-producers.ts`, `tests/verify-workspace.test.ts` and the minimum required `ProducerCtx` fixture change in `tests/verify-producers.test.ts`. The worker is not alone in the codebase: preserve others' changes and coordinate any additional fixture owner before editing.

1. Add failing full-verifier tests with distinct main and held-out scratch paths. Persistent held-out removal false and throw must yield unavailable, with no engine acceptance passes or pass cache replay.
2. Add a deferred held-out removal test: first verifier stays pending; a second verification sharing canonical policy identity cannot enter its core until cleanup resolves. Include deferred false followed by outer-finally removal to prove tracking and retry under the slot.
3. Add required registration to the existing context, then replace held-out direct removal with context release. Preserve current `release` positive-removal semantics.
4. Prove a successful held-out run still overlays/runs/removes exactly as before; it does not gain setup/restoration. Existing canonical held-out tests remain green. Test a failure before commands (e.g. patch unavailable) also cleans up.
5. Run focused verifier, producer, hub, policy and workspace suites, `git diff --check`, then completed `bunx tsc --noEmit`. Broaden only for an actual affected fixture/test. Final review before local checkpoint.

## Open boundaries

This closes a known producer lifetime defect in the bundle seam. Production source acquisition, sealed reviewer integration, durable consumer finalization and full W8 acceptance remain separate work. No permission for publication or deployment is granted.

Source checkpoint30c3503: approved shared scratch tracking, actual held-out failure/retry/slot tests, and coupled475-test integration/typecheck0. Producer cleanup failures are unavailable; no runtime activation.

# Finish "loosen the big plan": make the test check green

Order (2026-12-29): "Update neo to loosen the big plan, lot of easy task are switched to big plan, fix it".

## Why you see this plan

The fix is finished and committed. While I tried to correct an old test, the running Neo (which still has the
old rule) moved this order to BIG, because `tests/token-diet-searcher.test.ts` has "token" in its name. That
file is about AI usage tokens, not login. This is the same fault the order fixes. By the new code it would not
move: the file is under `tests/`, so its words do not count.

## Done

- Commits `ba3eb767` and `8177d777` on `dev` (ADR-0174). Not pushed. Not live until a reload.

## Left to do after approval

- [x] 1. `tests/token-diet-searcher.test.ts`: change the two expectations `claude-haiku-5-5` to `haiku`. The
  default changed on 23 December (`488ed991`, `docs/CONFIG.md`), and these two tests were missed. They fail now,
  so Neo's test check cannot pass without this. Test: that file passes (11 of 11).
- [ ] 2. Run the sizing and review-voting tests and the type check at the last commit. Commit. Run the security
  scan.
- [ ] 3. Report the order.

No product code changes.

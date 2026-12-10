# Lean instructions and goal briefs (todo #2004, ADR-0126)

approval: required. This is a BIG plan: it changes the brief of every worker and adds one loop.
**Plan:** `docs/superpowers/plans/2026-12-10-lean-instructions-and-goal-briefs.md`. **Decision:** ADR-0126.

## What the operator approves

1. A shorter default standing-rules text with the same rules (Tier A). It is live for every worker after the restart.
2. Three worker rules that move from prose into the governor: no Monitor tool, no `timeout` parameter on a shell
   call, no `git commit`/`git push` with `--no-verify` (or `commit -n`).
3. Two new knobs, both default OFF (today's text): `briefs.rules: "lean"` and `briefs.finalReview: false`.
4. A quarterly "instructions review" loop that writes one report and changes no rule.
5. Edits to `CLAUDE.md` and `AGENTS.md` that remove stale and conflicting text. The 6 dated operator lines stay
   word for word.
6. The decision cards D1-D3 below are separate. This approval does not run a golden comparison or flip a knob.

## The order (operator, todo #2004)

A video gave 7 recommendations: (1) delete excess instructions, (2) reset assumptions every three months, (3) state
goals, not steps, (4) state positive goals and give context for file references, (5) keep the harness thin and
split-test changes, (6) put strict rules into deterministic checks, (7) adjust per model size and family.

## Facts checked (10 Dec)

- The baseline is RED. `/tmp/neo-2004-baseline.log`: 46 pass, 1 fail, in `tests/brief-ceilings.test.ts` (brief
  mode). The test stops at the first size. Measured: quick 4363 > 4100, standard 6231 > 5750, big 6814 > 6100.
  Big with the 514-char codebase-memory line is about 7330 > 6500. Cause: `SCAN_SCOPE_RULE` (3602b4a, 01b06ca)
  and the parallel-implementer sentence in `leadRule` (43e299a). The change gate only warns (mode auto, no
  baseline), so these commits passed.
- Publication text is said three times: `PUSH_RULE` (`standing-rules.ts:15`), `DELIVERY_PARAGRAPH` (:172) and
  `PUBLICATION_PARAGRAPH` (:175). `consult.ts:21,44` and `plannerPrompt` carry the same constants.
- `Monitor` is not in `SAFE_TOOLS` (`governor.ts:185`), so today it escalates (a card on interactive paths). No
  code denies a Bash `timeout` parameter or `--no-verify`. `diff-lint.ts:128` sees `--no-verify` only in file text.
- Codex runs do not use `canUseTool` and the read-only Codex path loads no settings (`session-runner.ts:1966`).
  So a rule that only the governor enforces must stay in the text that Codex reads.
- `CLAUDE.md:11,69-71,162,180` and `AGENTS.md` point at `/home/operant`, which no longer exists. `AGENTS.md` says
  "The engine contains no AI". That conflicts with the core principle "AI decides" (`CLAUDE.md:7`).
- History extract (`history/extract.ts` ~108-124) strips briefs by their anchor lines. Old briefs keep old forms.

## Verdicts

| # | Bullet | Verdict | Evidence or work |
|---|---|---|---|
| 1 | Delete excess instructions | BUILD | Tier A merges and dedupes; lean drops the self-check step; stale `/home/operant` rules go |
| 2 | Reset every three months | BUILD | Quarterly report loop. ALREADY TRUE in part: docs-audit (`loops.ts:304`), memory health (`memory_over_limit`) |
| 3 | Goals, not steps | BUILD | Lean heads: "Goal" and "Done when" in place of numbered steps |
| 4 | Positive goals, file context | BUILD | Lean wording says what to do; each file reference says why to read it |
| 5 | Thin harness, split-test | OPERATOR DECISION (D1, D2) | Machinery ALREADY TRUE: `replay.candidates` (`efficiency-boot.ts:211`), golden compare (`golden-report.ts:86,128`), change gate (`tools/change-gate/surfaces.json`) |
| 6 | Strict rules into code | BUILD (small) | ALREADY TRUE: publication gate `governor.ts:23-26`, `git pull` as merge `github-actions-policy.ts:94-99`, fence, secret guard, fork deny `governor.ts:515`. New: three denials |
| 7 | Per model size and family | ALREADY TRUE | Per-SDK wait line `standing-rules.ts:207-221`, explicit helper prompts :98-121, per-role models `docs/CONFIG.md:121-122,219`. Lean applies to Claude leads only |

## Design

**A. Governor denials (bullet 6).** In `governor.ts`, next to `SELF_WAIT_DENY` (:532,701), on own-work worker
paths: deny `Monitor`; deny `Bash` when `input.timeout` is set; deny `Bash` when a `git commit` or `git push` call
(found with `bash-walk.ts` `gitCall`) has `--no-verify`, or `commit` has `-n`. Each message is positive: it says
what to do instead (run in background and poll; fix the finding or report a false positive). Denials only make a
decision stricter. Not in `disallowedTools`: that edits a watched `session-runner.ts` line and gives no reason.

**B. Tier A, default text (bullet 1).** Same rules, fewer words, for every provider:
- One `PUBLICATION_RULE` paragraph replaces `DELIVERY_PARAGRAPH` + `PUBLICATION_PARAGRAPH`. It keeps every clause
  of ADR-0079, ADR-0080 and ADR-0081. `PUSH_RULE` becomes "Commit locally in checkpoints; publish only under the
  publication rule." `consult.ts` and `plannerPrompt` use the same text. Measured prototype: -361 chars.
- Security and scan scope merged (720 to 620); fence 363 to 331; duplicates out of `bigHead`, `BIG_TAIL` (the plan
  gate enforces the hold list; "Approve & build resumes you." stays) and `CHALLENGE_PARAGRAPH`.
- "No Monitor" leaves the text (Codex has no Monitor tool; A denies it on Claude). `NO_TIMEOUT` stays, because
  Codex has no governor backstop. The "REQUIRED —" labels go, except the codebase-memory line (history anchor).
- `codebaseMemoryLine` (`dispatch.ts:602`) is tightened. Its first words stay.
If these cuts cannot meet every ceiling without dropping meaning, stop and raise a card. Never raise a ceiling.

**C. Lean rules knob (bullets 1, 3, 4, 7).** `briefs.rules: "full" | "lean"`, default `"full"`. A new `RuleOpts`
field `rules?: "lean"`, so `rulesHash` records it (absent = today's text, byte for byte). Lean heads say the goal
and when the order is done; rules say what to do, not what to avoid; each doc or file reference says why. Lean
drops the `NO_TIMEOUT` parameter clause (A enforces it) and the verification-before-completion step (done-when
names the evidence: green tests and a commit). Lean keeps every hard-rule clause and the history anchor lines.
Scope, set where `wait` is set (`dispatch.ts:1286-1289`, `loops.ts:812-821`): Claude own-work dispatch and loop
briefs only. Codex, customer briefs and helper prompts (planner, implementer, searcher) stay byte for byte.

**D. Final review knob (bullet 5).** `briefs.finalReview: true | false`, default true. False removes the "one final
`planner` review" sentence from the big head. A `RuleOpts` field too, so it is in the hash. Same scope as C.

**E. Split test (bullet 5).** No new evaluator. A candidate is a patch in `replay.candidates`, for example
`lean-text: {briefs: {rules: "lean"}}`. `briefs` is already a harness section (`efficiency-boot.ts:187`). The
golden compare decides; "won" = the same or higher pass rate and fewer tokens per verified order.

**F. Instructions review loop (bullet 2).** `docs/loops/instructions-review.json` + `.prompt.md`, cron
`0 6 1 1,4,7,10 *`, one iteration, fresh session. Goal command: `bun tools/instructions/review.ts check`, which
passes when `docs/reviews/instructions-<YYYY>-Q<n>.md` exists for the current quarter. `review.ts inputs` prints
the inputs: repo `CLAUDE.md`, `AGENTS.md`, the rendered standing rules per size, docs-audit and memory-health
findings, `~/.claude/CLAUDE.md` (flag only) and `MEMORY.md` (read only). The report lists each rule to keep,
reword or delete, with the reason. The loop edits no rule: ADR-0094 blocks instruction-file writes on autonomous
paths, and the prompt says it. It commits the report locally (`LOOP_PUSH_RULE`).

**G. Instruction files (bullets 1, 2).** `CLAUDE.md`: remove the `/home/operant` port rules (:11, :69-71, :180),
reword the decision record at :162 to past tense, remove the security bullets that repeat `~/.claude/CLAUDE.md`
but keep the pointer to `docs/security-checks.md`. `AGENTS.md`: point to `CLAUDE.md`, say "AI decides, the engine
enforces", drop the operant line. Lines 7, 98, 111, 143, 145 and 158 stay word for word (operator profile reads
them, `operator-profile.ts:24`). `CLAUDE.md` stays at 200 lines or fewer.

## Acceptance criteria

1. **Default text is shorter with the same rules.** Every size, brief and system carrier, with and without the long
   codebase-memory line, is under every ceiling in `tests/brief-ceilings.test.ts`. No ceiling is raised. A
   clause-inventory test proves each ADR-0024/0030/0079/0080/0081 clause and the baseline are still in the text.
2. **One publication text.** Dispatch, loop rules, `plannerPrompt` and `consult.ts` use one `PUBLICATION_RULE`.
3. **The governor enforces three prose rules.** Monitor, a Bash `timeout` parameter, and `--no-verify`/`commit -n`
   are denied with a message that says what to do. `git commit -m "-n"` and `timeout 5 ls` are not denied.
4. **Lean heads state goals.** With `briefs.rules: "lean"`, each size has "Goal" and "Done when", no numbered
   steps, no all-caps emphasis (REQUIRED, NEVER, ONLY, Do NOT), and a reason for each file reference. A
   remaining "never" belongs to a clause in the hard-rule inventory.
5. **Lean is shorter.** *(Amended 10 Dec 2026 during the build.)* The 85% bar needs a hard-rule clause to go
   (measured floor with every clause kept: quick 3709, standard 5274, big 5375, 7-12% below full), so lean ceilings
   sit at the measured floor: plain quick 3750, standard 5300, big 5400; with the line quick 4150, standard 5700,
   big 5800. Each lean size is also strictly shorter than its full size. Whether lean wins is for D1 to decide.
6. **Lean scope.** Codex, customer briefs and helper prompts are byte for byte the same with lean on.
7. **Final review knob.** `briefs.finalReview: false` removes only the final-review sentence; true is today's text.
8. **Recorded and split-testable.** Each knob changes `rulesHash`; a `replay.candidates` patch sets it; both rows
   are in `docs/CONFIG.md` in the same commit (`Replay-Exempt: behind-knob <key>`).
9. **Couplings hold.** In full and lean, a loop brief has `LOOP_PUSH_RULE` and not the dispatch push rule; history
   extract strips old and new brief forms.
10. **Review loop and instruction files.** The loop loads through `validateLoopInput`; `review.ts check` is right at
    quarter edges; `CLAUDE.md`/`AGENTS.md` have no `/home/operant` rule, no "contains no AI", the 6 stamps verbatim,
    and at most 200 lines.

## Edge cases

- A Codex own-work run keeps `NO_TIMEOUT` and the full text, because the governor does not see Codex tools.
- A run with the `system` carrier puts the lean block in the cached system prompt; its hash differs, so the cache
  splits once per variant, not per run.
- An old brief in history (old heads) is still stripped; a lean brief is stripped too.
- `--no-verify` inside a commit message, a file or an `echo` is not a flag of a git call: not denied.
- The quarter check uses UTC; 1 Jan 06:00 is Q1 of the new year.
- A replay session reads candidate config only; the live default stays `"full"` until the operator flips it.
- The review loop finds an issue in `~/.claude/CLAUDE.md`: it reports it; nobody edits that file from this loop.

## Operator decisions (one card each)

- **D1. Measure the lean text.** Run the golden comparison of today's text against `lean-text`. It costs tokens (the
  v3 plan estimates about 107M tokens, $29, for a 2-run A/B). If lean wins, make it the default. Recommend: yes.
- **D2. Drop extra review passes.** Turn off the final planner review (`briefs.finalReview: false`), and the advisor
  for all workers (set in `~/.claude/settings.json`, outside this repo; noted as 3-6x cost). Recommend: measure
  each in the same golden run first, then decide.
- **D3. Global rules file.** `~/.claude/CLAUDE.md` is outside the repo. The review flags items there; you decide
  each edit. Recommend: yes, flag only.

## Out of scope (follow-ups)

Shortening `MEMORY.md` index lines (it is 205 lines, 27.2 KB; no fact is deleted); other projects' `CLAUDE.md`
files; a per-model text matrix; a new evaluator; raising any ceiling.

## Plan (TDD; one owner per file; approved by the operator, 10 Dec)

1. [x] **Governor denials (A, AC 3).** Owner: `src/engine/governor.ts`; new `tests/governor-worker-rules.test.ts`.
2. [x] **Tier A default text (B, AC 1, 2).** Owner: `src/engine/standing-rules.ts`, `src/engine/consult.ts`, the
   codebase-memory line in `src/engine/dispatch.ts:602`, and the pinned tests it changes (`brief-sections`,
   `size-briefs`, `standing-rules`; `brief-ceilings` keeps every ceiling). Clause-inventory test. Runs before step 3.
3. [x] **Lean knob and final-review knob (C, D, E; AC 4-9).** Owner: `standing-rules.ts` (after 2), `efficiency-cfg.ts`,
   `dispatch.ts:1286`, `loops.ts:788,812`, `docs/CONFIG.md`; new `tests/lean-rules.test.ts`; lean ceilings.
4. [x] **Instructions review loop (F, AC 10).** Owner: `tools/instructions/review.ts`,
   `docs/loops/instructions-review.{json,prompt.md}`, one new test. Parallel with 1-3.
5. [x] **Instruction files (G, AC 10).** Owner: `CLAUDE.md`, `AGENTS.md`. Parallel with 1-4.
6. [x] **Docs.** Owner: `docs/adr/0126-*.md` (decisions A-G with rejected options), `CONTEXT.md` terms "Lean rules",
   "Instructions review". Parallel with 1-5.
7. [ ] **Verify and review.** Typecheck, the near tests, `scan.sh scope`, one final `planner` review, local commit,
   `report`. No push, no restart, no golden run (D1-D3 are separate cards).

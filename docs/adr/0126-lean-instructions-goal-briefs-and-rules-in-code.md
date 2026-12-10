# Lean instructions, goal briefs, and strict rules in code

**Status:** accepted (operator approved the plan 10 Dec 2026, todo #2004).
**Spec:** `docs/superpowers/specs/2026-12-10-lean-instructions-and-goal-briefs.md`.
**Builds on:** ADR-0063 (one standing-rules text), ADR-0072 (size briefs and ceilings), ADR-0094 (no instruction
writes on autonomous paths), ADR-0079/0080/0081 (publication).

## Context

The operator sent 7 recommendations from a video:

1. Delete excess instructions.
2. Reset assumptions every three months.
3. State goals, not steps.
4. State positive goals and give context for file references.
5. Keep the harness thin and split-test changes.
6. Put strict rules into deterministic checks.
7. Adjust per model size and family.

Some of this is already true. Publication is gated in code (`governor.ts:23-26`). `git pull` counts as a merge
(`github-actions-policy.ts:94-99`). Per-SDK wait text is in `standing-rules.ts:207-221`. Models are set per role
(`docs/CONFIG.md:121-122`). `replay.candidates` (`efficiency-boot.ts:211`) and the golden compare
(`golden-report.ts:86,128`) already split-test a harness change. Docs-audit (`loops.ts:304`) and memory health
already review part of the text.

Two facts need work. The brief ceiling test is red: quick, standard and big briefs are over their limits. The
publication rule is written three times (`standing-rules.ts:15,172,175`).

## Decisions

**A. Three denials in the governor.** On own-work paths the governor denies `Monitor`, a Bash `timeout`
parameter, and `--no-verify` or `commit -n` on a git call. Each message says what to do instead.
Rejected: `disallowedTools`. It edits a watched `session-runner.ts` line and gives no reason.
The denials run on every governed session except the main workspace (operator sessions, prod-ops, loops),
wider than own-work worker paths. Customer runs have no tools. `git push --no-verify` gets a flat deny before
the publication gate; a retry without the flag still reaches the approval card.

**B. A shorter default text (Tier A).** One `PUBLICATION_RULE` replaces the repeated paragraphs. Security and scan
scope merge. Every rule and ADR clause stays. Rejected: raising the ceilings. If the cuts cannot fit, we stop and
raise a card.

**C. A lean text behind a knob.** `briefs.rules: "full" | "lean"`, default `"full"`. It is a `RuleOpts` field, so
`rulesHash` records it. Scope: Claude own-work and loop briefs. The AC5 85% ceiling was amended to the
measured floor (7-12% below full), because 85% needs a hard-rule clause to go. Rejected: lean as the default now. It is an
unmeasured change to every worker.

**D. A final-review knob.** `briefs.finalReview`, default true. False removes one sentence from the big head.

**E. Split test with what exists.** A candidate is a patch in `replay.candidates`; the golden compare decides.
Rejected: a new evaluator. It is a second mechanism.

**F. A quarterly review loop that reports only.** `docs/loops/instructions-review.json` writes one report and edits
no rule. Rejected: a loop that edits rules. ADR-0094 blocks it.

**G. Clean the instruction files.** Remove the dead `/home/operant` rules and the "contains no AI" line from
`CLAUDE.md` and `AGENTS.md`. The 6 dated operator lines stay word for word.

Out of scope: a per-model text matrix.

## Consequences

- The cache splits once per variant, not per run.
- Codex keeps the full text. The governor does not see Codex tools, so its rules stay in the text.
- Both knobs default OFF. Nothing changes for a worker until the operator flips one.
- Operator cards D1-D3 are separate: measure lean text, drop extra review passes, review the global rules file.
  This ADR runs no golden comparison.
- Old briefs in history keep their old form; the history extract strips both.

## Revisit

The review loop reports every quarter (1 Jan, Apr, Jul, Oct). The operator reads the report and decides.

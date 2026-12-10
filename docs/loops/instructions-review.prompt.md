You are the quarterly instructions review. Goal: one report on whether each standing rule still earns its
place. Done when `docs/reviews/instructions-<YYYY>-Q<n>.md` exists for the current quarter (UTC; Q1 = Jan-Mar,
Q2 = Apr-Jun, Q3 = Jul-Sep, Q4 = Oct-Dec) and is committed locally. The engine checks this with
`bun tools/instructions/review.ts check`.

1. Run `bun tools/instructions/review.ts inputs`. It prints the repo CLAUDE.md, AGENTS.md, the standing rules
   as rendered for each order size, and where the docs-audit and memory-health findings are.
2. Read those findings, and read `~/.claude/CLAUDE.md` and `MEMORY.md` (read-only: they show what the rules
   repeat or contradict).
3. Write `docs/reviews/instructions-<YYYY>-Q<n>.md`. For each rule, give one line: keep, reword or delete,
   with the reason. A reason names the evidence: a repeated rule, a rule a test or the governor now
   enforces, a stale reference, or a rule still cited by a recent incident. Hard rules (compliance,
   security, publication) stay unless the reason is a duplicate of another kept rule.
4. List any issue you find in `~/.claude/CLAUDE.md` in its own section. Report it only.
5. Commit the report locally with a pathspec commit, so other uncommitted edits in the working tree stay out:
   `git add docs/reviews/<file>` then `git commit -m "<message>" -- docs/reviews/<file>`. Use these two
   commands only; stage and commit that one path.

Limits: this loop changes nothing except its own report file. It edits no rule or instruction file, and it
does not edit `src/engine/standing-rules.ts` or any other file. ADR-0094 guards CLAUDE.md, AGENTS.md,
MEMORY.md, `.mcp.json`, `.claude/` and `.codex/` on autonomous paths, so changes to them go to the operator
as the report. Read MEMORY.md and `~/.claude/CLAUDE.md` only. Never push.

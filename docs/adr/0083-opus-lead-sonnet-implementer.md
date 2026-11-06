# The Opus lead plans and verifies; a Sonnet `implementer` subagent builds each step

**Status:** accepted (2026-11-05; built on branch `feat/sonnet-implementer`, restart-gated). Related: ADR-0005
(pinned models), ADR-0063 (planner subagent, standing rules), ADR-0072 (order sizes), ADR-0079 (preamble budget).

## Context

Operator, 2026-11-05: Neo uses too many tokens. Planning and thinking must stay on Opus, the main worker's own
task must be as small as possible, and the subagent tasks must run on Sonnet.

Before this ADR, every dispatch, project and loop worker ran on `models.default` (Opus, 1M context) and wrote
all of the code itself. The only engine-defined subagent was `planner` (Opus, effort `max`). Any other subagent
inherited the main worker's model, so all the code-writing tokens were Opus tokens, and every file the worker
read stayed in its long context.

## Decision

1. **A second engine subagent, `implementer`.** `profileDeps` gives every `dispatch`, `project` and `loop`
   run on the Claude SDK an `implementer` next to `planner`. Its model and effort come from config
   `implementer` (default `{ model: "sonnet", effort: "medium" }`), pinned through `models.aliases`. A bad
   value keeps the default. Not on Codex (no agents), company, consult, judge or ingress.
2. **The implementer does one small step.** Its prompt: do only the brief's step, test first, reuse the
   project's code, run the typecheck and nearby tests, do NOT commit or push, return a short report.
3. **The main worker is the lead.** `LEAD_RULE` (in `standing-rules.ts`) goes into the standard and big
   preambles (in BUILD) and into every loop brief: plan, decide, verify and commit yourself; keep your context
   small; hand each build step to `implementer` as a small brief (paths, not pasted files); check its diff and
   tests; use `Explore` for broad searches. A quick order does not get it: a one-file fix costs less inline
   than a subagent hand-off.
4. **Preamble budget.** The big preamble grows by about 250 characters. The ceilings move from 5000/5650 to
   5250/5900 (big) and from 4650/5300 to 4900/5550 (standard). The characterization test keeps the earlier
   hash: the big preamble without `LEAD_RULE` is byte-for-byte the ADR-0079 preamble.

## Quality guard

The lead (Opus) still owns the plan, reviews each step's diff and test output, and commits. Big orders still
get the Opus `planner` for DESIGN and the final review. If quality drops, move `implementer.model` back to
`opus` in `config.json` (a config flip, no code change).

## Alternatives rejected

- **`CLAUDE_CODE_SUBAGENT_MODEL=sonnet` in `workerEnv`.** One env var for every subagent. It could also move
  the `planner` to Sonnet, which the operator does not want. It does not tell the main worker to delegate, so
  the main worker would still write most of the code on Opus.
- **Run the main worker on Sonnet.** This would save more, but planning and thinking must stay on Opus.
- **Override the built-in `general-purpose` agent with a Sonnet copy.** It is a hidden change to a built-in
  agent and it is less clear than a named agent with its own prompt.

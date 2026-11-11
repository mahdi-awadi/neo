# Worker skill sets keep each project's own skills

**Status:** accepted 2026-11-11 (operator order: "make Neo as efficient as possible"). Built on dev; restart-gated.

## Context

Workers launch with `skills: "all"`. Every enabled skill's name and description is then in the
model's listing on every call. The 2026-11-10 preload inventory (ADR-0108, `docs/claude-efficiency.md`)
measured about 15.6k heuristic tokens of skill metadata, and proposed smaller per-project sets.

The SDK `skills: string[]` option is a context filter: unlisted skills are hidden from the listing
and the Skill tool refuses them (`sdk.d.ts`, SDK 0.3.316). `workers.<path>.skills` already forwards a
list. But a single list per path would also hide a project's own `.claude/skills/` (for example
eticket-v3 `run-tests`, `migrate`), which are part of that project's definition.

## Decision

1. `workers.<path>.skills` stays the one switch (no new config key).
2. When the list is non-empty, the runner adds the directory names under the worker folder's
   `.claude/skills/` at launch (`src/engine/skill-set.ts`, both SDK launch sites). An empty list
   (the read-only facade) and `"all"` pass through unchanged.
3. This host's `config.json` sets one curated list for `dispatch`, `project` and `loop`: the
   superpowers process skills, karpathy-guidelines, simple-english, taste-skill, codebase-design,
   domain-modeling, security-scan/security-review/code-review/simplify, coolify-release, claude-api
   and the core frontend/UI skills. `company` and the other paths keep `"all"`.

## Consequences

- Fewer skill descriptions on every worker call. Savings are not measured yet; compare with
  `tools/claude-token-audit.ts` after the reload.
- A skill missing from the list is hidden. Rollback: delete the path's `skills` entry in
  `config.json` (restart-gated). Helper subagents are not changed by this.

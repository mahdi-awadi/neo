# Leads stay under 200k, and Sonnet leads get a capped advisor

**Status:** accepted for build (plan P2 rows 2.2, 2.5, 2.9, 2.12, 2.13; plan v2 M.1; 2026-11-19). Built on branch
`track-mb1`. Every part is behind a `leads.*` or `usage.alerts.*` knob that defaults to today's behaviour. No gain is
claimed before a golden-set replay table (ADR-0114, plan v2 §3 rule 4).
Plans: `docs/superpowers/plans/2026-11-12-best-in-class-super-agent.md` P2, and
`docs/superpowers/plans/2026-11-19-neo-beyond-claude-code-and-hermes.md` §5 M.1.
Related: ADR-0108 §3 (amended below), ADR-0021 (context checkpoints), ADR-0063 (planner), ADR-0072 (sizes, risk
rules), ADR-0090 (subagent cache TTL), ADR-0113 (usage alerts), ADR-0120 (risk rules for best of N).

## Context

- 373 lead calls above 200k used 89M tokens (18%). 12 big launches ran at 1M. The planner used 79M (16%) at `xhigh`/`max`.
  Opus is 81% of the cost. Cache writes are 33% of the cost.
- `workerContext.bigTokens: 200000` can already put every big order at 200k. Nothing could give one order 1M.
- `contextPolicy.checkpointTokens` (default 200000) already hands a session off at a safe checkpoint by token count.
- `subagents.planner.maxTurns` already caps the planner. `workers.<path>.subagentCacheTtl` already exists (ADR-0090).
- `~/.claude/settings.json` has `advisorModel: "fable"`. Workers load user settings, so every worker with a supported
  main model may already call a Fable advisor today (research note 2026-11-18: 3-6x cost on a small task). Claude Code
  has no setting that caps advisor calls; a call is a `server_tool_use` block named `advisor` in the stream (checked in a
  local transcript on 2026-11-19).

## Decision

1. **1M for one order (2.2).** With `leads.longContext.enabled`, the company's `long_context` tool argument or the
   operator's phrase (`/1m`, read in code from the operator's own message, like the size override) flags an order. The
   flag is stored in the `todo_size_set` provenance, so a queued start, a retry and a continuation keep it. It counts only
   for a big order and never on a customer chat. The flag itself is an explicit choice of big, so an order with no size
   (big by default, otherwise untrusted for 1M) that carries it is trusted for 1M. A flagged order runs at 1M even with `bigTokens: 200000`, and the
   absolute `checkpointTokens` trigger does not hand it off (that would end the window at 150k-200k); the ratio rules still
   apply. The recommended "leads under 200k" setting is `workerContext.bigTokens: 200000` plus a trial of
   `contextPolicy.checkpointTokens: 150000` on the golden set; no default changes here.
2. **Planner limit (2.5).** `leads.planner.effortUnlessRisk` (recommended `high`) applies unless a rule in
   `leads.planner.riskRules` fired before launch. At launch the facts are the todo's size-up rule (as
   `riskHitsBeforeLaunch` reads it) and a `migration` work kind; the plan's paths are not known yet. Unknown (no todo, a
   loop, a project session) keeps `planner.effort`. Turns stay on `subagents.planner.maxTurns`.
3. **Context pack (2.9).** With `leads.contextPack.enabled`, a fresh own-work dispatch writes
   `.neo/scratch/context-pack.md` in the run folder: files past orders on the topic touched (task-history keyword search
   with the new `meaning: false` query option, so nothing is embedded, then `git show` of their commits), the last commits
   there, the notes block the brief already carries, and the `.neo/checks.json` checks. No model call. The folder goes into
   the local exclude file first; if that fails, there is no pack. A failure never blocks a launch. The brief and the
   planner prompt name the pack. Codebase-memory symbols are left out: that server is main-session only.
4. **Cache hygiene (2.12).** `usage.alerts.cacheWriteShare` (0 = off) raises one `usage_cache_write` item per run whose
   cache writes pass that share of its input-side tokens, after `cacheWriteMinTokens`. `excludeDynamicSections` is not
   switched here. The subagent cache TTL knob already exists.
5. **Advisor for Sonnet leads (M.1).** With `leads.advisor.enabled`, a dispatch lead whose model is Sonnet gets
   `advisorModel` (default Opus) in its flag settings, which outrank the user setting, and a brief line that allows at most
   `leads.advisor.maxCalls` (3) calls: after the plan, before the final commit, after a failed check. The engine records
   each call as an `advisor_call` event and marks the ones over the count. **The cap is not enforced**: the SDK has no
   option for it, and a mid-run detach (`applyFlagSettings`) is not proven. An Opus lead and every other path get nothing
   from the engine. With the knob off the engine passes nothing, so the user setting applies as today; this ADR does not
   change user settings.
6. **Model ladder (2.13).** `leads.ladder.bigLead: "sonnet"` makes the shipped big dispatch lead Sonnet. The lead rule
   already tells standard and big leads to plan, delegate and verify; the planner and the reviewer keep their own models.
   A configured `workers.dispatch` model or `bySize.big.model` still wins. Try it only by replay on the 8 big golden orders.

## Rejected alternatives

- A second checkpoint threshold for 2.2: `checkpointTokens` already is that knob.
- Forcing the advisor off when the knob is off: it would change today's behaviour without the operator's order.
- A new risk classifier for the planner: the size-up rule and the work kind are the facts the engine already trusts.
- Embedding the topic for the pack: the plan asks for no model call; keyword search is enough for a starting map.

## Consequences

- All knobs are off; a live build behaves as before until the operator sets them. Each one needs its replay result.
- The advisor count is visible in the events, not enforced. If the counts show leads ignore the brief line, a later step
  can try a proven detach.

# Wave 2 — Economy: cut the largest waste: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Each task has a checkbox (`- [ ]`).

**Goal:** a big order costs much less, with the same result. The first target is the planner helper, which spent
most of the tokens of the most expensive orders of the week.

**Architecture:** a helper watch reads the transcript of each running helper (calls, compactions, tokens). A guard
stops a helper after 2 compactions and makes it return what is open. The lead then plans in sections, and
searches go to cheap searcher helpers. A tool shows the cost anatomy of any order, so each later cut starts from
a measurement. Each change of worker behaviour sits behind a knob and goes through a rollout (wave 0 T8).

**Tech stack:** Bun 1.3.11, TypeScript, the Claude Agent SDK 0.3.328 (helper definitions, `maxTurns`, the
`PreToolUse` hook input `agent_id`, the helper transcripts, `fallbackModel`, the helper depth limit). No new dependency.

**Spec:** [`2026-11-19-neo-super-agent-v3.md`](2026-11-19-neo-super-agent-v3.md), section 3.2 and decisions D15, D16.
Evidence: [`cost-anatomy-1437.md`](../../research/2026-11-19-v3/cost-anatomy-1437.md) and
[`r1-claude-platform.md`](../../research/2026-11-19-v3/r1-claude-platform.md). Line numbers are from commit `2129c6a`.
A fresh reviewer checked this plan against the code on 19 Nov; its corrections are in the text.

## Global constraints

- Write the failing test first. `bunx tsc --noEmit` is clean. Run only the test files of the task plus
  `tests/brief-ceilings.test.ts` and `tests/history-firewall.test.ts`: `bun --no-env-file test --timeout 30000 <files>`.
- Each change of worker behaviour sits behind a knob whose default is today's behaviour. The commit carries
  `Replay-Exempt: behind-knob <key>`. With the knob off, each prompt is byte for byte the same (a test proves it).
- A live probe is a test under `tests/sdk-live/`, skipped unless `NEO_SDK_LIVE=1` (`SKIP_LIVE` in
  `tests/sdk-live/probe-kit.ts`). It prints its token use. Its result goes into `docs/sdk-notes.md`.
- No knob in this wave is switched on by a task. A knob goes on through a rollout or by your order.
- A limit and a card of this wave use tokens. No operator screen shows dollars (ADR-0090 §6).
- No push, merge, CI or deploy. No restart inside a task.

## Review focus

1. The guard stops a helper that works well and long. Expected: it acts only after 2 compactions. In the week of
   12 to 19 Nov, 12 of 280 helper runs compacted at all, and 7 had 3 or more compactions. Test in E1.
2. A stopped planner loses its work. Expected: the tool call in flight ends, one Write or Edit of the plan file is
   still allowed, and the lead gets "what is open". Probe and test in E1.
3. The lead starts a new planner again and again. Expected: `subagents.planner.maxRunsPerOrder` stops it, and the
   rollout report counts planner runs for each order. Tests in E1 and E5.
4. The helper watch reads nothing after an SDK update and the guard is silently off. Expected: one attention item
   when a helper has made 50 tool calls and the watch has read no record. Test in E1.
5. A budget card stops an order without your tap. Expected: the order continues unless you tap Stop. Test in E5.

## Known risks

- **The transcript layout is not a documented interface.** `<session>/subagents/agent-<id>.jsonl` with `api-request`
  and `compact_boundary` records was read on this host on 19 Nov. An SDK update can change it. The net is the
  attention item of review focus 4, and the probe of E1 is in the SDK update check list.
- **The cost can move.** A stopped planner is replaced by a new one that loads the code again. Sections (E2)
  also raise the count of planner runs. The measure is the tokens and calls for each plan task, not for each run.
- **The 40% target of the spec is an estimate.** About 11 big todos end in eticket-v3 in a week. A rollout shows
  counts and "no harm" in about 2 weeks. It cannot prove a token saving by 17 Dec (spec section 3.1).

---

### E1 — The helper watch and the compaction guard (standard) · behind knobs · evidence E2 · D15 · reload: yes

- [ ] **Goal:** the engine sees each running helper. A helper never runs in a compaction loop: after 2
  compactions it saves its work and returns what is open.
- **Facts (cost anatomy):** the planner runs of #1437 compacted 46, 117 and 57 times. The first compaction comes
  after 11 to 46 calls, and one more about every 18 calls. A healthy planner run has a median of 87 calls, so a
  turn limit alone cannot hold 2 compactions. `plannerPrompt()` has no sentence about a limit
  (`standing-rules.ts:82-95`). The `PreToolUse` hook input names the helper (`agent_id`, `session-runner.ts:818`,
  `:825`). A helper's transcript is `<session>/subagents/agent-<id>.jsonl`; it holds one `api-request` record for
  each call and one `compact_boundary` record for each compaction. The spend book writes a row only when a lead
  turn ends, so a helper that runs during a long turn or a wait is not booked until then (cost anatomy §6).
  Update of 20 Nov: the third run reached 229 compactions, 4,244 calls and 606.8M tokens in 20.5 hours and wrote
  nothing to the plan. That planner ran in the background: the lead ended its turn and made no call for 19.6 hours.
- **Step 1, probe** (`tests/sdk-live/helper-limits.live.test.ts`): a) the `agent_id` of the hook input is the id in
  the transcript file name; b) `PreToolUse` fires for every tool call of a helper; c) what the lead receives when
  each tool call of a helper is denied, and when a helper reaches `maxTurns` (a toy helper); d) a denied helper can
  still write one file before it returns; e) `PreToolUse` fires, with the `agent_id`, for a helper that the lead
  launched in the background; f) the lead is woken when such a helper returns. Write the answers into `docs/sdk-notes.md`.
- **Step 2, the helper watch:** new `src/engine/helper-watch.ts`. On a `PreToolUse` of a helper, at most once in
  30 seconds for each helper, read the new bytes of its transcript and update `{ calls, compactions, tokens, lastAt }`.
  `scanHelperChunk(text): { calls: number; compactions: number; tokens: number }` is pure. `helperStats(sessionId)`
  returns the live numbers. The watch runs only when a knob that reads it is on. When a helper has made 50 hooked
  tool calls and the watch has read no record, it raises one attention item `helper_watch_blind`.
- **Step 3, the guard:** knob `subagents.<name>.maxCompactions` (default 0 = off; value for the rollout: 2 for the
  planner). When a helper reaches the limit, the tool call in flight ends normally. Then the engine denies its next
  tool calls, except one Write or Edit under `docs/superpowers/`, with: "Your context was compacted N times. Save
  your work to the plan or spec file now. Then return: what is done, what is open, and the next section to write."
  With the knob above 0, the planner prompt carries the same rule in one sentence. The guard does not depend on
  how the helper was launched. If probe f) shows that an idle lead is not woken, the engine sends the lead one
  message through `project_message` when the guard stops its helper.
- **Step 4, a limit on replacements:** knob `subagents.planner.maxRunsPerOrder` (default 0 = off; value for the
  rollout: 8). At the limit, a new planner start is denied with: "This order used N planner runs. Continue with
  the plan as it is, or ask the operator."
- **Step 5, the measure:** one event `helper_compaction` for each compaction and one `helper_guard` for each stop,
  with the order, the helper type and the counts. The scorecard and the rollout report (wave 0 T8) read them.
- **A second net:** `subagents.planner.maxTurns` 400 in the same bundle. It is not the guard.
- **Owns:** new `src/engine/helper-watch.ts`, `src/engine/session-runner.ts` (the hook), `src/engine/governor.ts`
  (the denies), `src/engine/standing-rules.ts`, `src/engine/worker-profile.ts`, `src/engine/efficiency-cfg.ts`,
  the console locales (one attention kind), `docs/sdk-notes.md`, `tests/helper-watch.test.ts`,
  `tests/token-diet-planner.test.ts`, `tests/sdk-live/helper-limits.live.test.ts`.
- **Tests first:** `scanHelperChunk counts calls, compactions and tokens of a fixture`;
  `a half-written last line is read again on the next pass`; `the guard denies after 2 compactions for that helper only`;
  `the lead and the other helpers are not denied`; `one Write under docs/superpowers/ is allowed after the stop`;
  `the guard acts on a helper that was launched in the background`;
  `the ninth planner start of an order is denied at a limit of 8`; `helper_watch_blind is raised once`;
  `the planner prompt is byte for byte the same with the knob at 0`; `no transcript is read with every knob off`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/helper-watch.test.ts tests/token-diet-*.test.ts tests/worker-profile*.test.ts tests/governor*.test.ts tests/brief-ceilings.test.ts tests/catalog-sync.test.ts`

### E2 — Plans in sections, searches by searchers (standard) · behind knobs · evidence E2 · D16 · reload: yes

- [ ] **Goal:** one planner run writes one section of a plan in one context. A wide search does not fill the
  planner's context.
- **Facts:** the planner brief of #1437 asked for tasks T4 to T12 in one run. That run made 1,527 Bash calls, most
  of them `cd … && grep`. The searcher helper (Haiku 5.5, 100k window) exists and is off (`subagents.searcher.enabled`).
  The context pack exists and is off (`leads.contextPack.enabled`). The read guard gives a hint for `grep`, `find`
  and `ls` in Bash when `workerToolOutput.reads` is on. A lead line that depends on a knob is added in
  `dispatch.ts:1704-1713`. `subagents.planner.denyAgent` would stop the planner from starting a searcher
  (`agent-teams.ts:23-24`).
- **Owns:** `src/engine/dispatch.ts` (the lead-line block), `src/engine/standing-rules.ts` (the planner line),
  `src/engine/leads-cfg.ts`, `tests/token-diet-plan-sections.test.ts`, `tests/brief-ceilings.test.ts`.
- **Adds:** knob `leads.planSections` (default false). When it is true, the lead brief adds: "Give the planner one
  section of a plan at a time, at most 3 tasks. Give it the paths of the spec, the plan and the context pack. A
  new section is a new planner run." When the searcher is on, the planner prompt adds: "For a search across many
  files, use the `searcher` helper or the codebase-memory tools. Do not walk the tree with `grep`, `find`, `ls`
  or `sed -n` in Bash."
- **Measures for the rollout:** planner calls and tokens for each plan task; Bash search calls for each planner run;
  plan tasks that the build later changed (a sign of a weaker plan).
- **Tests first:** `both lines are absent with the knobs off`; `the lead line is present with leads.planSections`;
  `the planner line needs the searcher`; `the planner may start the searcher with the depth limit of E6 on`;
  `the brief ceilings hold with the knobs off`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/token-diet-*.test.ts tests/brief-*.test.ts tests/leads.test.ts`

### E3 — The advisor: measure it, then decide (standard) · E1, then E3 · reload: yes

- [ ] **Goal:** the advisor's real cost by role is a number. A change of the advisor has a golden result.
- **Facts (R1 §1):** the SDK has no setting that caps advisor calls; Neo's `advisorMaxCalls` is a prompt line and an
  event (`session-runner.ts:1199`). Each advisor call reads the whole transcript again with no cache. Helpers
  inherit the advisor. `advisorModel` exists only in settings (`sdk.d.ts:9852-9854`); a helper definition has no
  advisor field. Your user settings give every worker a Fable advisor. Anthropic's own coding test gave +1.7
  points for about 2.1 times the cost.
- **Step 1 (E1, no tokens):** new `tools/usage/advisor.ts report --days 7` reads the worker transcripts and prints,
  for each role (lead, planner, implementer, other): advisor calls, the tokens of each call, and the share of the
  order's cost.
- **Step 2:** find, in `sdk.d.ts` and with one probe, whether the run's own settings can switch the advisor off
  for the whole run. If they can: knob `leads.advisor.mode`: `"inherit"` (default, today) or `"off"`. A setting for
  helpers only does not exist; if the report of step 1 shows that helpers make most advisor calls, report that
  and stop.
- **Owns:** new `tools/usage/advisor.ts`, `src/engine/leads-cfg.ts`, `src/engine/session-runner.ts`,
  `tests/usage-advisor.test.ts`, `tests/token-diet-advisor.test.ts`.
- **Tests first:** `the report counts advisor calls of a fixture transcript by role`;
  `with "off", the run settings carry no advisor`; `with "inherit", nothing changes`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/usage-advisor.test.ts tests/token-diet-*.test.ts tests/leads.test.ts`

### E4 — The cost anatomy as a tool, and two cache probes (standard) · E1 · reload: no

- [ ] **Goal:** the table of `cost-anatomy-1437.md` is one command for any order. Two cache settings are measured.
- **Owns:** new `tools/usage/anatomy.ts`, `src/engine/daily-brief.ts` (a Monday section), `docs/sdk-notes.md`,
  `tests/usage-anatomy.test.ts`, `tests/sdk-live/cache-probes.live.test.ts`.
- **Adds:** `tools/usage/anatomy.ts <orderId | #todo>` prints: who spent (lead and each helper), model, calls,
  context for each call (median and largest), compactions, large cache writes with their cause (after a compaction,
  after a gap over 5 minutes, other), and search calls in Bash. On Monday the brief lists the 5 most expensive
  orders of the week with their largest spender, in tokens.
- **Probes (manual, `NEO_SDK_LIVE=1`):** a) `snapshot: true` against `snapshot: false` on one resumed session: compare
  cache writes (`session-runner.ts:957` sends `false`; the SDK types recommend `true`, R1 §2). b) In API-credit
  mode, the main conversation with and without `promptCacheTtl: "1h"` (R1 §3).
- **Then:** if probe a) saves 10% of cache writes or more, add knob `workers.<path>.promptSnapshot` and a bundle.
- **Tests first:** `the anatomy of a fixture session matches known counts`; `a compaction is counted from compact_boundary`;
  `the Monday section shows only when the week has orders`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/usage-anatomy.test.ts tests/daily-brief.test.ts`

### E5 — An order budget with one card (standard) · E0 · reload: yes

- [ ] **Goal:** you see an expensive order while it runs, with its cause, and you decide.
- **Facts:** #1437 used 527M booked tokens in one day and raised no alert. The spend book writes a row only when
  a lead turn ends: in the third run it showed 19M tokens for 19.6 hours while the planner used more than 600M
  (cost anatomy §6). The SDK's
  `maxBudgetUsd` stops helpers hard. Done todos of the week cost at most 2.4M (quick), 22.3M (standard) and 149.3M
  (big) tokens (cost anatomy §4).
- **Depends:** E1 step 2 (the live helper numbers).
- **Owns:** new `src/engine/order-budget.ts`, `src/engine/spend-book.ts` (a read), `src/engine/attention-actions.ts`,
  both console locales, `src/config.ts`, `tests/order-budget.test.ts`.
- **Adds:** knobs `budget.order.quickTokens`, `standardTokens`, `bigTokens` (default 0 = off; proposed 5000000,
  30000000, 150000000). The number of an order is its booked tokens plus the live tokens of its running helpers
  (`helperStats`). When it passes the limit: one card "#N passed X tokens (the limit for a big order). Largest
  spender: <role>, <calls> calls, <compactions> compactions." Taps: Continue; Continue to 2 times; Stop at the next
  checkpoint. The order continues unless you tap Stop. A second card comes only at 2 times the limit. No SDK kill is used.
- **Tests first:** `one card at the limit and one at 2 times`; `no card with a limit of 0`;
  `live helper tokens count before the helper returns`; `Stop lands at the next safe point and not before`;
  `the card text exists in Arabic and English with left-to-right numbers`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/order-budget.test.ts tests/catalog-sync.test.ts tests/console-i18n.test.ts`

### E6 — Helper depth and a fallback model, enforced by the SDK (quick) · behind knobs · E2 · reload: yes

- [ ] **Goal:** the depth of helpers is enforced by the SDK, not by a deny entry only.
- **Facts (R1 §4):** `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` limits helper depth. `fallbackModel` exists in the
  options (`sdk.d.ts:1819`). Today the rule is a deny entry that helper definitions get with `denyAgent`
  (`agent-teams.ts:23-24`).
- **Owns:** `src/engine/session-runner.ts`, `src/engine/efficiency-cfg.ts`, `tests/session-runner*.test.ts`.
- **Adds:** knobs `subagents.maxDepth` (unset = today) and `workers.<path>.fallbackModel` (unset = today). The value
  for the rollout: depth 2 when `subagents.searcher.enabled` is on (the planner starts a searcher), else 1.
- **Tests first:** `the environment value is set only with the knob`; `fallbackModel is passed only with the knob`;
  `with the searcher on and depth 2, a planner may start a searcher and a searcher may start nothing`.
- **Accept:** `bunx tsc --noEmit && bun --no-env-file test --timeout 30000 tests/session-runner*.test.ts tests/token-diet-*.test.ts`

### E7 — Models and effort by evidence (standard) · E3 · reload: per bundle

- [ ] **Goal:** each model or effort change has a number before it becomes the default.
- **Bundles for the conductor queue (wave 0 T9), after its first queue, in this order:**
  1. `planner-effort`: `leads.planner.effortUnlessRisk: "high"` (built in plan v2, off).
  2. `sonnet-big-lead`: `leads.ladder.bigLead: "sonnet"` with the Opus planner and reviewer (built in plan v2, off).
     Anthropic's own test: a lead on Opus with helpers on Sonnet cost about one third less at the same score (R1 §10).
  3. `effort-by-role`: one step lower effort for the implementer and the reviewer.
- **Rule for Fable 5.2:** it stays the recorded step up after two failed gates, or your order (plan v2, track M).
  A wider use needs a fast-tier result first. Its list price is 2 times Opus 5.5.
- **Owns:** `docs/rollouts/queue.json` only. No code.
- **Depends:** wave 0 T4 (`leads` becomes patchable) and T9.

### E8 — Loops that waste (quick, your numbers) · E0 · reload: yes

- [ ] **Goal:** no loop spends over its budget day after day.
- **Facts (D2 §6):** `waselni-store-readiness` used 121.8M tokens in 7 days; 4 of its 7 runs ended over budget. The
  `secretary` loop ended on max-iterations in 28 of 29 runs. `loops.dailyTokenCaps` exists (plan v2 step 2.14) and is `{}`.
- **Steps:** 1) You give a daily cap for `waselni-store-readiness`; set it in `loops.dailyTokenCaps`. 2) One neo order:
  find why the secretary's goal is never met in one iteration, and correct the goal or the limit.
- **Accept:** in the next 7 days, 0 runs of the capped loop end over budget, and the secretary ends on "goal met"
  in at least 9 of 10 runs.

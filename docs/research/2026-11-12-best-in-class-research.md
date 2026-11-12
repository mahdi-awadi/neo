# Research (2026-11-12): what Neo needs to be best in class

This file is the evidence for the plan
[`2026-11-12-best-in-class-super-agent.md`](../superpowers/plans/2026-11-12-best-in-class-super-agent.md).
It changes no code and no config.

**Method.** Five read-only studies ran in parallel on 12 Nov 2026: Claude platform facts, the best agent
systems, token-efficiency methods, a token audit of Neo, and an audit of what is switched on. I then
checked the main numbers again in the ledger and the transcripts.

**Labels.** "Measured" = I ran the query or script myself. "Audit" = a number from one of the read-only
studies that I did not run again. "Docs" = an official page, with its link. "Vendor" = a number that only
its seller reports.

**State at the check** (measured, 12 Nov 2026, about 21:00 UTC): running build `06f0132`, booted
11 Nov 15:37 UTC. `dev` is at `410efa8`, 3 commits ahead. Ledger version 30. Agent SDK 0.3.316.
Worker provider: `subscription` (Claude).

---

## 1. Where the Claude allowance goes

Source: all local Claude transcripts (`~/.claude/projects`), counters only, each model response counted
once. Same rules as `tools/claude-token-audit.ts`. "Input side" = fresh input + cache read + cache write.
The `entrypoint` field of each transcript separates Neo's workers (`sdk-ts`) from direct Claude Code
sessions (`cli`).

### 1.1 The week, by day (measured)

Week window of the plan: 5 Nov 23:00 UTC to 12 Nov 23:00 UTC. Total by 12 Nov 21:08: **9,208M** tokens.

| Day | Neo workers (`sdk-ts`) | Share above 200k context | Direct sessions (`cli`) | Share above 200k |
|---|---:|---:|---:|---:|
| 5 Nov (1 hour) | 181M | 80% | 0 | |
| 6 Nov | 2,054M | 72% | 0 | |
| 7 Nov | 2,569M | 69% | 0 | |
| 8 Nov | 1,274M | 65% | 0 | |
| 9 Nov | 176M | 61% | 0 | |
| 10 Nov | 191M | 77% | 0 | |
| 11 Nov | 82M | 5% | 159M | 68% |
| 12 Nov | 479M | 19% | 2,043M | 83% |

- The weekly limit reached 99% on 8 Nov 14:43 UTC. The plan refused requests from 8 Nov 16:04 to at least
  9 Nov 19:33. (Measured: `rate_limit_sample` events.)
- 9 to 11 Nov are low for two reasons: the limit, and work that moved to Codex.
- The efficiency release (#1298) went live on 11 Nov. After it, 5% to 19% of worker input is above 200k.
  Before it, 61% to 80% was.
- On 12 Nov, direct sessions are 81% of all traffic.

### 1.2 The week, by model and helper kind (measured)

| Entry point and model | Input side | Above 200k | API-equivalent cost (approximate) |
|---|---:|---:|---:|
| Neo workers, Opus 5.5 | 5,316M | 79% | $2,015 |
| Neo workers, Sonnet 5.5 | 1,688M | 22% | $457 |
| Direct, Fable 5.2 | 1,271M | 98% | $681 |
| Direct, Opus 5.5 | 924M | 62% | $355 |

| Entry point and kind | Input side | Note |
|---|---:|---|
| Neo workers, helpers with a fresh context | 3,516M | implementer, planner, Explore |
| Neo workers, main sessions | 3,436M | 81% above 200k over the week |
| Direct, **fork** helpers | 890M | 100% above 200k: a fork copies the full parent context |
| Direct, helpers with a fresh context | 800M | |
| Direct, main sessions | 512M | 87% above 200k |
| Neo workers, fork helpers | 54M | |

The cost column uses API list prices. Output counts in transcripts can be placeholders, so the output
part is approximate. The subscription does not bill in dollars. The column only compares weights.

### 1.3 Two direct sessions on 12 Nov (measured)

| Session | What ran | Tokens | Time |
|---|---|---:|---|
| eticket-v3, Fable 5.2 | 17 **fork** helpers, each started at 564k context, median 650k to 735k, to draft plans | 795M | about 45 minutes, in parallel |
| the same session | 7 `Explore` helpers on Opus | 108M | |
| the same session | the main thread, median context 538k | 108M | 14 hours |
| adminli, Fable 5.2 main | 32 `general-purpose` helpers on Opus, each about 120 calls, context from 45k to 200k–450k | 642M | 1 h 45 min |
| aqela, Fable 5.2 | main 71M + helpers 105M, context about 500k | 176M | |
| prod-ops, Fable 5.2 | main thread, median context 301k | 85M | 8 hours |

These sessions run on the global defaults in `~/.claude/settings.json`: model `fable`, effort `xhigh`
(`high` for Fable), and `skipWorkflowUsageWarning: true`. Neo's ledger does not see them. They have no
budget, no context policy and no alert.

### 1.4 What 1% of the week cost (measured, first calibration)

| Window | Utilization | Input side | API-equivalent | Per 1% |
|---|---|---:|---:|---:|
| 5 Nov 23:00 → 6 Nov 16:04 | 0 → 30% | 1,776M | about $577 | about $19 |
| 6 Nov 16:04 → 8 Nov 14:43 | 30% → 99% | 4,295M | about $1,465 | about $21 |

So one week was about **$2,000 API-equivalent**, or about 6 billion input-side tokens of that mix.
Limits: the numbers cover local transcripts only. The plan level at that time is not known. The mix was
Opus and Sonnet only. The SDK reports utilization only at the warning level: all 71 samples with a number have the status
`allowed_warning`, and the other 59 samples have no number.

By this calibration, the 45-minute fork job of 1.3 (about $400 API-equivalent) is about one fifth of a
week. The separate weekly Fable limit is not measured.

This calibration is analysis for this research only. ADR-0090 §6 keeps the engine to reported shares and
tokens: it never estimates the size of a window and never reports dollars. The plan obeys that rule.

### 1.5 Cost anatomy inside Neo since the 11 Nov release (measured)

Ledger `spend`, provider `claude`, 11 Nov 15:37 to 12 Nov 20:10 UTC: 505M tokens (489M cache read, 13.4M
cache write, 2.6M output). API-equivalent $193.

| Part | Share of the API-equivalent cost |
|---|---:|
| Cache reads | 44% |
| Cache writes | 33% |
| Output (with thinking) | 23% |
| Fresh input | 0.5% |

Opus is 81% of the cost and Sonnet 19%. The ledger costs match the list prices to the cent (Opus 5.5:
$4 in, $20 out, $0.20 cache read, $5 and $8 cache write. Sonnet 5.5: $2, $10, $0.10, $2.50 and $4).
Cache reads are 97% of the tokens, but only 44% of the cost. Cache writes and output are the other half.

By source: fresh dispatches 298M (19 results, 1,207 lead calls and 1,098 helper calls), continued
dispatches 144M, handoffs 24M, the company session 15M, loops 7.5M. The project gold is 381M of the 505M.

---

## 2. Inside Neo: the token sinks since the 11 Nov release

The rows overlap. Do not add them. Base: 505M tokens.

| # | Sink | Size | Label | Cause |
|---|---|---:|---|---|
| 1 | The implementer helper | 29 runs, 1,158 calls, 100M (20%) | measured | Sonnet at medium effort. The largest run is 16M. No turn limit |
| 2 | Lead calls above 200k context | 373 calls, 89M (18%) | audit | Big orders launch with a 1M window (12 launches, measured). In the three largest orders the lead passed 200k and the checkpoint armed 38, 60 and 66 minutes later |
| 3 | Polling (`until … sleep` loops) | 549 calls, about 83M (16%) | audit | The standing rule says "POLL in FOREGROUND steps under 90 s. No Monitor" (`src/engine/standing-rules.ts:139-142`, measured) |
| 4 | The planner helper | 6 runs, 721 calls, 79M (16%) | measured | Opus at `xhigh`. Median 139 calls and 25 minutes per run (audit) |
| 5 | Search helpers on the strongest setting | `Explore` 221 calls 20M, `fork` 97 calls 11M, `general-purpose` 50 calls 4.8M | measured | All on Opus. `Explore` and `fork` run at `xhigh`: workers load the user settings (`session-runner.ts:884`), and the global effort is `xhigh` |
| 6 | Tool schemas nobody uses | 14 built-in tools = 51k characters per main call. `Workflow` alone is 22k characters with 0 uses | audit | No `disallowedTools` entry on worker paths |
| 7 | The skill list in helpers | 97 skills, about 30k characters, on each of 1,879 helper calls | audit | The 28-skill filter covers the main thread only (ADR-0112). The `skills` field of an agent definition preloads skills. It does not filter the list (`sdk.d.ts:65-67`, measured) |
| 8 | Large instruction files | waselni `CLAUDE.md` 1,245 lines. mirshad 339, prod-ops 256, eticket-v3 251, agent 251 | measured | The file loads on every call of every session in that folder |
| 9 | Handoffs | 31 results, 24M (5%) | measured | A handoff resumes the large session to write a note. Two resumed sessions of 401k and 565k (audit) |
| 10 | The company session | 248 calls at about 68k, 17M (3%) | audit | Opus. It needs 16 ToolSearch calls to load Neo's own tools. Most turns use no tool |

More measured or audited facts:

- Tool output trimming covers Bash, PowerShell and MCP results only (`worker-tool-output.ts:64,75`,
  measured). Read is not trimmed: 153 results above 8k characters, the largest 60.8k. One order read its
  plan file 18 times (audit).
- The lead ran 165 `grep`, `find` and `ls` calls through Bash in the three largest orders (audit).
- Little work repeats after the last commit: 1.3% to 2.9% of the tokens of those orders (audit).
- Startup context, first call: company 51k–56k, leads about 50k, implementer about 29k, planner about 32k
  (audit).
- Helper cache: of 33 gaps between helper starts, 18 are under 5 minutes and 15 are 5 to 60 minutes
  (audit). Helpers use the 5-minute cache.
- The engine already has knobs for most fixes: `workers.<path>.maxConcurrentSubagents`,
  `workers.<path>.subagentCacheTtl`, `workers.<path>.taskBudgetTokens`, `disallowedTools`, `maxTurns`,
  `systemPrompt.excludeDynamicSections` (`session-runner.ts:262-299`, measured). Most are not set.
- A parked session wakes when a background task ends (`docs/sdk-notes.md` K.3). The engine now keeps a run
  open while a background task lives (`session-runner.ts:2071`, measured), up to `workerShell.bgWaitCeilingMs`
  (0 = no limit). So Claude workers no longer need the polling rule for liveness. Codex has no such wake.
- Loops, last 7 days (measured): `waselni-store-readiness` 30M tokens in 2 runs, both at max iterations.
  `docs-sweep` 13M in 3 runs. `secretary` 21 runs, all at max iterations.

---

## 3. Quality gates: built and running, mostly off

All W0 to W8 commits are in the running build (audit: ancestry of 16 named commits). Use is thin.

| Feature | Switched on | Use in the ledger |
|---|---|---|
| W1 verified done | neo only, `observe`. `.neo/checks.json` exists only in `/home/neo` | 5 verifications, **0 passed** (measured): 3 "policy not accepted", 1 "unavailable", 1 real run that failed after 908 s |
| Claims and verdicts | | 14 days, 668 outcomes: 653 carry no claim and no verdict, 5 "unreported". Of 4 `ready` claims the engine confirmed 0 (measured) |
| W2 bug flow, incidents, `what_changed`, telemetry | off (`bisect.guard` on) | causes 0, incidents 0 |
| W3 PR links and reactions | off | 0 rows |
| W4 replay, transcript archive, `system` carrier | off. `spend.windowGuard` = `observe` | replay runs 0 (2 entries) |
| W5 hosts and deploy tools | off | 0 rows. Prod work runs through the prod-ops project over ssh |
| W6 change-sets | off | 0 rows |
| W7 corrections, memory tidy | record on, review loops off | corrections 1, `policy_rules` 0 |
| History search | on, **keyword-only** | 110 of 133 searches ran with the embedder down (measured) |
| W8 parallel slots and batches | dormant | 0 rows |

One blocker is small: an empty folder `/tmp/.git` (created 8 Nov, measured) makes Neo's own tests fail on
this host.

---

## 4. Operator load and reliability (last 14 days)

| Fact | Number | Label |
|---|---|---|
| Done todos by size | 391: 348 big, 32 standard, 11 quick. 245 of the big ones had no recorded sizer | measured |
| Todos created since 11 Nov | 28, each with a size from the company or the engine | measured |
| Plan cards | 515 cards for 206 plans. 59 approved, 105 dropped, 161 held, 45 "busy" refusals | audit |
| Open decisions | 11. The oldest is from 22 Oct with 24 reminders | audit |
| Open notes | 192 (81 FYI, 78 requests, 33 findings) | audit |
| `session_stuck` | 133 (65 on neo) | audit |
| `api_giveup` | 57 (25 rate limit) | audit |
| `dispatch_spinning` / `dispatch_abort` | 23 / 13 | audit |
| `github_scan_error` | 321 (319 from one repository with no upstream) | audit |
| Risky shell calls passed by trust | 7,106 with no human | measured |
| Loops that did not run | secretary and waiting-sweep did not run after 04:00 on 12 Nov. The cause is not known. A busy skip is recorded. A throttle skip leaves no trace (`scheduler.ts:88`) | audit, code measured |
| Project memory index for `/home/neo` | 156 lines, 21 KB (limit 200 lines, 25 KB), 288 files, several stale lines | measured |

---

## 5. Breadth: what a worker can do today (audit, part measured)

| Task type | State | Note |
|---|---|---|
| Code in project folders | works | 391 todos done in 14 days |
| Browser automation | works | Playwright MCP and the shared browser |
| Web research | partial | WebSearch passes. WebFetch escalates. No research mode |
| Documents, slides, sheets | partial | `send_file` works. The 28-skill worker list has no pdf, docx, xlsx or pptx skill (measured) |
| Data analysis | partial | database MCP servers per project |
| Design and images | partial | Stitch MCP and the taste skill. No image generation |
| Deployments | partial | W5 tools off |
| Customer email and WhatsApp | not live | 0 customer orders in the ledger. Parked by decision #d26e6934 |
| Finance and board | not started | needs a product spec |

---

## 6. Platform facts (Nov 2026)

| Fact | Label and link |
|---|---|
| Plans: Pro, Max (5× Pro) and **Ultra** ($200 per month, 10× Pro per week). Ultra has a separate weekly Fable limit. Verified Ultra accounts have no 5-hour limit | docs: [Ultra plan](https://support.claude.com/en/articles/17728952), [pricing](https://claude.com/pricing) |
| The weight of cache reads and of each model in the plan meter is not published | docs: [usage limits](https://support.claude.com/en/articles/11647753-usage-and-length-limits) |
| API list prices per million tokens. Fable 5.2: $8 in, $40 out, $0.20 cache read, $10 and $16 cache write. Opus 5.5: $4, $20, $0.20, $5, $8. Sonnet 5.5: $2, $10, $0.10, $2.50, $4. Haiku 5.5: $0.10 in and $0.50 out up to a 100k prompt, 5× above it | docs: [pricing](https://platform.claude.com/docs/en/about-claude/pricing). Opus and Sonnet also measured in the ledger |
| No price premium for the 1M window. Each call still carries the larger context | docs: pricing |
| Fast mode on a subscription bills to usage credits, not the plan | docs: [fast mode](https://code.claude.com/docs/en/fast-mode.md) |
| Anthropic's advice: start with Opus 5.5, go to Fable 5.2 only when Opus at a higher effort is not enough | docs: [choosing a model](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model) |
| An Opus 5.5 lead with Sonnet 5.5 helpers cost about one third less on a large fan-out with similar scores | docs: [cost and intelligence](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence) |
| Main sessions on a subscription get a 1-hour cache. Helpers get 5 minutes unless `subagentPromptCacheTtl` is set | docs: [prompt caching](https://code.claude.com/docs/en/prompt-caching.md) |
| The cache breaks on: a model switch, a fast-mode switch, an MCP server change (unless tool search defers it), compaction, a system prompt change, a Claude Code upgrade. An effort change keeps the cache on the 5.5 models | docs: prompt caching |
| The SDK has: `rate_limit_event` types `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage`. An experimental usage request (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`) returns the plan windows with a percent, the per-model windows (for example Fable), extra usage and the subscription type, with no model call. `accountInfo()` | measured in `sdk.d.ts` 0.3.316 (lines 3131-3150, 3218, 4407-4500, 5934) |
| Agent definitions accept: `model`, `effort`, `tools`, `disallowedTools`, `skills` (preload, not a filter), `mcpServers`, `maxTurns`, `autoCompactWindow`, `omitClaudeMd`, `memory`, `background` | audit of `sdk.d.ts` |
| Also in the SDK: `advisorModel`, `fallbackModel`, `outputFormat` with a JSON schema, `taskBudget` (alpha), file checkpoints, `ENABLE_TOOL_SEARCH`, the `Workflow` tool, permission mode `auto` | docs: [subagents](https://code.claude.com/docs/en/agent-sdk/subagents.md), [advisor](https://code.claude.com/docs/en/advisor.md) |
| The docs name a deny form `Agent(fork)`. It is not in `sdk.d.ts` 0.3.316. A governor rule on `subagent_type` is the safe way | docs claim, not verified in the SDK |
| SDK pin 0.3.316. npm had 0.3.322 at my check. 0.3.321 fixes a lost PreToolUse `ask` and dropped hooks | measured (`npm view`), [changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md) |

---

## 7. What the best systems do that Neo does not do yet

Ranked by value for Neo. Each row has its source.

| # | Practice | Evidence |
|---|---|---|
| 1 | **A fixed set of real tasks, replayed.** 20 to 50 real past orders, 3 runs each. Report "one of k passes" and "all k pass". Every harness change passes it first | Anthropic: 75% per run is only 42% for 3 of 3 ([evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)). Claude Code lost quality to a lower default effort and a short-answer rule. The fix was ablations and evals per model ([postmortem](https://www.anthropic.com/research/april-23-postmortem)) |
| 2 | **The verdict switched on, plus a tester that uses the running app** | Anthropic's QA agent found real gaps in every round ([harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps)). "Make the verifier nearly perfect" ([C compiler](https://www.anthropic.com/research/building-c-compiler)) |
| 3 | **Agree on "done" before the code** (acceptance items and how each is checked) | Sprint contracts in the same Anthropic post |
| 4 | **Several review runs with a vote, and a measured fix rate** | Bugbot: 8 runs, majority vote, fix rate 52% → 78% (vendor) ([Cursor](https://cursor.com/blog/building-bugbot)). Best when the reviewer shares no context with the coder ([Cognition](https://cognition.com/blog/multi-agents-working)) |
| 5 | **Memory cleaned offline.** Check notes against transcripts, fix wrong notes, keep the always-loaded part small | Wiki plus search 61% against 53% for search alone. A fixed wrong note unblocked a run. Longer instruction files lower rule adherence ([memory study, Nov 2026](https://www.anthropic.com/research/components-of-agent-memory)) |
| 6 | **Watch the cache.** Stable prefix, append-only context, an alert when the hit rate drops | Manus calls the hit rate the most important metric ([Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)). A Claude Code cache bug drained usage limits (postmortem) |
| 7 | **Tools loaded on demand, and tools called from code** | Tool search: about 85% fewer tool tokens. Tools from code: 37% fewer tokens ([advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use)). One case 150k → 2k ([code execution](https://www.anthropic.com/engineering/code-execution-with-mcp)) |
| 8 | **Projects made easy for agents.** One start script with a smoke test, short test output, a fast test mode | [long-running harness](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), C compiler post |
| 9 | **The harness improved from its own traces**, each change gated by row 1 | Terminal-Bench 2: 69.7% → 77.0% with the same model ([paper](https://arxiv.org/abs/2604.25850)) |
| 10 | **A stronger model on request.** A Sonnet lead asks Opus at decision points | Sonnet with an Opus advisor: +2.7 points at 11.9% lower cost ([advisor](https://claude.com/blog/the-advisor-strategy)). Each advisor call reads the full transcript without the cache ([docs](https://code.claude.com/docs/en/advisor)) |
| 11 | **Only curated and tested skills go live** | Curated skills +16.2 points. Skills a model wrote for itself −1.3 points ([SkillsBench](https://arxiv.org/abs/2602.12670)) |
| 12 | **Several attempts and a selection, for hard orders only** | SWE-bench Verified 72.5% → 79.4% ([Claude 4](https://www.anthropic.com/news/claude-4)). Costs N times more |
| 13 | **Effort set per role** | Opus 5.5 at `medium` matches or beats Opus 5 at `high`. `max` tends to overthink ([model config](https://code.claude.com/docs/en/model-config), [effort](https://platform.claude.com/docs/en/build-with-claude/effort)) |

The harness matters. With the same model on Terminal-Bench 2.0, harness scores ran from 58% to above 70%
(secondary source). Part of the top was later struck for cheating
([integrity note](https://www.tbench.ai/news/leaderboard-integrity-update)). Machine noise alone moves
scores by up to 6 points ([Anthropic](https://www.anthropic.com/research/infrastructure-noise)).

**"Any task" abilities, by evidence of value:**

1. Files people use (docx, xlsx, pptx, pdf) with a render-and-check step ([GDPval](https://arxiv.org/abs/2510.04374)).
2. A research mode: parallel searchers that each return a short summary with sources. It beat a single
   agent by 90% and costs about 15 times a chat
   ([multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system)).
3. Sessions that sleep and wake ([Cognition](https://cognition.com/blog/what-we-learned-building-cloud-agents)).
4. Browser use on the operator's accounts, with a confirmation before publish, pay or send. Injection
   attacks still passed 11.2% of the time ([Claude for Chrome](https://www.anthropic.com/news/claude-for-chrome)).
5. Graded checks for work that is not code: one judge per dimension, each can answer "unknown" (evals post).

---

## 8. What the evidence says not to do

1. **Fork a large session.** Measured here: 890M tokens in one day (1.2 and 1.3).
2. **Many agents that write the same code.** 20 agents gave the output of 1 to 3
   ([Cursor](https://cursor.com/blog/self-driving-codebases)). 16 agents on one bug overwrote each other
   (C compiler post). Parallel work is for independent tasks.
3. **Large or generated instruction files.** No gain and more than 20% extra cost
   ([paper](https://arxiv.org/abs/2602.11988)).
4. **Self-review in the same context, counted as a check** ([paper](https://arxiv.org/abs/2310.01798)).
5. **Lower effort or forced short answers without an eval** (postmortem above).
6. **Skills that the agent writes for itself, with no curation** (SkillsBench above).
7. **Heavy spec flows for small changes** ([Fowler](https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html)).
   Neo's three sizes already match this.
8. **Fast mode, `max` effort by default, the advisor on every turn, Haiku above a 100k prompt.**
9. **Leaderboards as a target.** Judge each change on Neo's own replay set.

---

## 9. Limits of this research

- The plan meter's weights are not published. All cost numbers are API-equivalent.
- Output tokens of direct sessions come from transcripts and can be low.
- Rows marked "audit" were not run a second time. The audit scripts were temporary.
- The effective config of the running process was not read. The numbers come from `config.json`, the
  ledger and transcripts.
- The plan level before 11 Nov is not known. The weekly limit went from "rejected" (9 Nov) to "allowed"
  (11 Nov) inside one weekly window.
- The quality effect of each proposed change is not measured. That is the reason for the golden set.
- Not checked: whether tests run in projects other than neo, and the size of the weekly Fable limit.

## 10. More sources

- Claude Code: [costs](https://code.claude.com/docs/en/costs), [monitoring](https://code.claude.com/docs/en/monitoring-usage),
  [workflows](https://code.claude.com/docs/en/workflows.md), [permission modes](https://code.claude.com/docs/en/permission-modes.md)
- Agent SDK: [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking),
  [system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)
- Anthropic: [context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents),
  [tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents),
  [managed agents](https://www.anthropic.com/research/managed-agents),
  [auto mode](https://www.anthropic.com/research/claude-code-auto-mode),
  [context management](https://claude.com/blog/context-management)
- Papers: [sleep-time compute](https://arxiv.org/abs/2504.13171), [ACE](https://arxiv.org/abs/2510.04618),
  [why multi-agent systems fail](https://arxiv.org/abs/2503.13657), [HAL](https://arxiv.org/abs/2510.11977),
  [agent reliability](https://arxiv.org/abs/2602.16666)
- Earlier Neo research: [`claude-efficiency.md`](../claude-efficiency.md),
  [`reports/Neo world class coding agent.md`](reports/Neo%20world%20class%20coding%20agent.md),
  [`2026-11-02-dsh-superagent-and-neo-improvements.md`](2026-11-02-dsh-superagent-and-neo-improvements.md)

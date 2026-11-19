# R4: Self-measurement and safe self-improvement (plan v3)

Date: 19 Nov 2026. Labels: **V** = verified today (URL or file:line), **VC** = vendor claim (read today, from the vendor),
**C** = computed by me (assumptions stated), **NV** = not verified.

Host facts (V): `replay_entries` has 13 rows. `replay_runs` has **0 rows**. Its columns include `tokens`,
`fresh_cache_read`, `fresh_input_side`, `minutes`, `verdict` and `grade` (ledger read-only, 19 Nov). So no run-to-run
variance exists yet. Every sample size below uses an assumed spread.
Budget: 200-300M tokens a week at 4-22M a run gives about 20 runs a week. **One full paired arm (13 entries) costs
about 13 runs, so 1-2 new settings fit in a week. Testing 30 settings one at a time takes about 20 weeks.**

## Q1. Statistics for small paired agent evaluations

What the primary sources say:
| Source | Recommendation | Label |
|---|---|---|
| Miller, "Adding Error Bars to Evals" (arXiv 2411.00640 v1; Anthropic post) | Report SEM. Cluster SEs on the unit of randomisation (clusters can make SEs 3x larger). Resample K answers per question and average them. Compare models with **paired differences**: SE_paired = sqrt(SE_A²+SE_B²-2·SE_A·SE_B·corr). Power: n = (z_α/2+z_β)²(ω²+σ_A²/K_A+σ_B²/K_B)/δ² (Eq. 9). Do not lower the temperature to cut variance. | V https://arxiv.org/html/2411.00640 |
| Bowyer, Aitchison, Ivanova, "Don't Use the CLT in LLM Evals With Fewer Than a Few Hundred Datapoints" (ICML 2025 spotlight position paper) | CLT intervals fail on small benchmarks. Use other frequentist or Bayesian methods. Library: github.com/sambowyer/bayes_evals | V https://arxiv.org/abs/2503.01747 (I did not read which exact methods it recommends) |
| Johari, Pekelis, Walsh, "Always Valid Inference" (mSPRT) | Use always-valid p-values when you look at results while the test runs. | V abstract only, https://arxiv.org/abs/1512.04922 |

What this means for 13 tasks:
- n is the number of **tasks** (13). Repeats (K) only cut within-task noise. They never make n larger than 13 (Miller Eq. 9).
  Miller's z-formula assumes large n, so below about 15 tasks use exact or t-based tests (Bowyer).
- **Pass rate has almost no power.** Exact sign test on 13 pairs: 11/13 gives p=0.022 and 10/13 gives p=0.092 (C).
  McNemar test on discordant tasks: 6 of 6 the same way gives p=0.031 (C).
  To detect a 10-point pass-rate change at α=0.05 and 80% power, you need **115-233 paired tasks** for a discordance
  rate of 0.15-0.30 (C, McNemar). That is about 10 weeks of budget for one setting. Do not try this.
- **Paired log token ratio has high power.** Use d_i = ln(tokens_B,i / tokens_A,i) and a paired t-test or a
  Wilcoxon test on the 13 values. To detect a 20% cut (ln 1.25 = 0.223), you need n = ((1.96+0.84)·σ_d/0.223)² tasks
  (C): 6 tasks if σ_d=0.2, 14 if σ_d=0.3, 39 if σ_d=0.5. The 4-22M spread between tasks drops out of the paired
  difference. Only the spread between runs of the same task remains, and it is **unknown** (no runs yet).
  A 20% increase (ln 1.2 = 0.182) needs about 1.5x more tasks than a 20% cut.
- **Time (minutes):** use the same log-paired method. It is likely noisier because of queueing and host load (NV).
- **Which tokens:** the totals include cache reads, which are large and cheap. Make the primary cost metric
  fresh input plus output (the `fresh_input_side` column exists) or a price-weighted cost. Report the total as a
  secondary metric.
- **Non-inferiority ("saves tokens, quality not worse"):** a formal margin test on pass rate cannot be done with 13 tasks
  (the margin would be wider than about 30 points; C). A one-sided non-inferiority test on tokens works:
  5 tasks at σ_d=0.2, 11 at 0.3 (C, one-sided α=0.05).
  Use a **decision rule** for quality, not a test: (a) zero new failures on tasks the baseline passes, and
  (b) the grade or verdict is not lower on any task. Record that this rule only catches large regressions.
  Then watch live outcomes after the change ships.
- **Sequential stopping:** run entries in a fixed random order. Look after each pair with an always-valid test
  (mSPRT, Johari) or a simple pre-set rule: stop for futility if the first 6 pairs show no token gain, and stop
  for harm at the first new failure. Stopping early is where most of the saving comes from.
- **Multiplicity:** 30 settings at α=0.05 gives about 1.5 false wins (C). Re-run every winner once on fresh
  repeats before it becomes the default, or use Holm/Bonferroni across the batch.
- **First spend:** an A/A run (the baseline twice on 6-13 entries) to measure σ_d for tokens and the flip rate for
  pass/fail. Without it, no sample size here is real.

## Q2. Testing many settings with few runs

| Design | Evidence for LLM or agent systems | Label | Fit for Neo |
|---|---|---|---|
| Fixed-budget best-arm identification (bandits) | TRIPLE (NeurIPS 2024): prompt selection as fixed-budget BAI. The abstract reports gains over baselines within budget, but I did not read the numbers. | V https://arxiv.org/abs/2402.09723 | Good for choosing among k prompt variants. Each arm still needs several tasks. |
| Successive halving | Well-known BAI-FB method. Not confirmed in the TRIPLE abstract. | NV | Run all candidates on 3-4 cheap entries, then keep the best half and add entries. |
| Bundles, bisect on failure (group testing) | **No primary source read** for LLM harnesses. | NV | Logic is sound when most settings are neutral or helpful and their effects are about independent. Interactions break it. |
| Fractional factorial | arXiv 2512.17113 is about LLMs *building* factorial designs, not testing systems with them. TCARD (arXiv 2605.21408) claims an application to prompt engineering, but I did not open it. | NV | **No evidence found** for agent harnesses. Each factorial cell still needs many tasks for pass-rate effects. |
| GEPA Pareto-on-validation selection | See Q3. | V | Too costly on the golden set. |

Recommendation: (1) Screen settings first on **cheap signals**: tokens and minutes from live orders and the replay
of the 4-6 cheapest entries. (2) Bundle the settings expected to save tokens that do not touch the same code path.
Bisect only when a bundle shows a regression. (3) Use successive halving when there are several variants of one
setting. Treat all three as engineering choices without published agent evidence.

## Q3. Automatic prompt and harness optimisation with an expensive metric

| Tool | Version, licence | Metric calls and data | Coding-agent result | Label |
|---|---|---|---|---|
| GEPA | `gepa` 0.1.4 (PyPI, 15 Jul 2026), MIT. Paper ICLR 2026 oral (v2, 14 Feb 2026). | Examples use `max_metric_calls` 100-150. Repo says 100-500 evaluations (vs 5k-25k+ for GRPO). Paper: up to 35x fewer rollouts than GRPO, >10% over MIPROv2. Train minibatches drive reflection; candidates go onto a **Pareto validation set**. `optimize_anything` optimises any text artifact (code, configs). | Repo: Jinja resolve rate 55%→82% with auto-learned skills. TerminalBench adapter for the Terminus system prompt (no score given). | V https://github.com/gepa-ai/gepa, https://arxiv.org/abs/2507.19457, PyPI; results VC |
| DSPy `dspy.GEPA` | DSPy 3.5.0, MIT | The metric returns score plus text feedback (`dspy.Prediction(score, feedback)`). Valset = Pareto set. | none | V https://dspy.ai/current/api/optimizers/GEPA/overview/, PyPI |
| ACE (Agentic Context Engineering) | arXiv 2510.04618; repo ace-agent/ace, Apache-2.0, early (12 commits) | Generator/Reflector/Curator. Delta updates to a "playbook" with helpful/harmful counters. Offline mode uses train/val/test splits; online mode updates every N (default 15). No labels needed. | +10.6% on agent benchmarks (AppWorld), not coding | V abstract + repo; numbers VC |
| Arize "prompt learning" on Claude Code | Vendor blog | Meta-prompt rewrites CLAUDE.md / appended rules from failure critiques. Split by repo (6 train / 6 test repos) and in-repo by time. | SWE-bench Lite: +5.19% by-repo, +10.87% in-repo (Sonnet 4.5). | VC https://arize.com/blog/claude-md-best-practices-learned-from-optimizing-claude-code-with-prompt-learning/ |
| OpenEvolve | Apache-2.0, no version shown | Evolutionary code search; prompt example exists. Examples use 50-100 iterations. | none quantified | V https://github.com/algorithmicsuperintelligence/openevolve |
| MIPROv2, TextGrad | — | — | — | NV (no primary source read) |

Fit: 100-500 metric calls at 4-22M tokens each is **2-55 weeks of budget**. GEPA on the golden set does not fit.
Use it where the metric is cheap: (a) a judge or grader prompt, scored on recorded transcripts; (b) one narrow
sub-prompt (for example the planner brief) with a short, cheap task; (c) offline on recorded failures, where the
reflection step reads stored traces and only finalists get one golden confirmation run. The golden set should be
the held-out **final gate**, never the optimiser's training data. Otherwise the 13 entries get overfit.

## Q4. Public benchmarks you can run on your own harness

| Benchmark | Facts | Custom-agent path | Label |
|---|---|---|---|
| Terminal-Bench 2.0 | **89 tasks** (paper arXiv 2601.11868; 89 folders in repo). Repo Apache-2.0. Frontier < 65%. Run with Harbor (Apache-2.0) in local Docker: `harbor run --dataset terminal-bench@2.0 --agent ... -n 4`. | Python class `BaseInstalledAgent` (install + run inside the task container) or `BaseAgent`, passed as `-a module.path:Class`. Flags: `-l` max tasks, `-i` include glob, `-x` exclude, `-k` attempts, `-n` concurrency, `-e` sandbox. | V https://github.com/laude-institute/terminal-bench-2, https://docs.harborframework.com/agents/custom-agents.md, .../jobs/run-a-job.md |
| Harbor built-in Claude Code | `--agent claude-code` shown with `ANTHROPIC_API_KEY`. | That means API-key billing. Check it against Neo's billing-mode rule before any use. | V (repo README) |
| SWE-bench Pro | Public V2 split: **642 tasks, 11 repos** (v1: 731). MIT. Images public on GHCR (`ghcr.io/scaleapi/swe-bench_pro-v2:<id>`). Modal recommended; local Docker is beta (`--use_local_docker`). | Any agent produces patches; `swe_bench_pro_eval.py` grades them. | V https://github.com/scaleapi/SWE-bench_Pro-os |
| mini-SWE-agent (for SWE-bench Verified) | MIT, >74% on Verified (vendor). Runs locally or in Docker. | Reference scaffold; grading via sb-cli or the harness. | V repo; score VC |

Not known: cost and time per Terminal-Bench task, the Harbor version, and a random-sample flag (Harbor documents none).
For a valid small slice: draw a **seeded random task list** yourself and pass it with `-i`. Report it as a sample
(exact or Bayesian interval, Bowyer). Use the same slice for both arms (paired). A 20-30 task slice has the same
power limits as Q1. These benchmarks measure the worker plus scaffold, not Neo's governance or project memory.
Neo is a Bun daemon, so integration needs a Python adapter that calls Neo's dispatch inside the container. Effort is
medium. Risk: Docker load on a shared host.

## Q5. Agent memory and skill learning: evidence

| System | What it does | Evidence | Label |
|---|---|---|---|
| Hermes Agent skills | Prompt-based judgment: save a skill after a multi-step workflow, after errors that led to a working path, or after user corrections. A background review after a turn can stage changes. Prefers `patch` over rewrite. Advisory linter. Optional write-approval gate (`skills.write_approval`). Curator merges skills. | **No published evaluation** of skill quality on the docs page. No counter or threshold trigger. | V https://hermes-agent.nousresearch.com/docs/user-guide/features/skills |
| Anthropic memory tool | `memory_20250818`, client-side `/memories` files, stable, all Claude 4+ models. Pairs with context editing and compaction. | Memory + context editing: +39% over baseline. Context editing alone: +29%. 84% fewer tokens on a 100-turn web search eval. All internal evals, not coding. | V docs; numbers VC https://claude.com/blog/context-management |
| Letta | Filesystem agent (gpt-4o-mini) scored 74.0% on LoCoMo vs Mem0 graph 68.5%. Conclusion: tool use and context management matter more than the retrieval mechanism. | Self-reported | VC https://www.letta.com/blog/benchmarking-ai-agent-memory |
| Mem0 | +26% relative vs OpenAI memory (LLM judge); 91% lower p95 latency and >90% fewer tokens than full context. | Paper abstract | VC https://arxiv.org/abs/2504.19413 |
| Zep / Graphiti | DMR 94.8% vs MemGPT 93.4%; up to +18.5% on LongMemEval. Rebuttal: Mem0 ran Zep wrongly; corrected 75.14%; **full-context baseline 72.90% beat Mem0 (68.44%)**; LoCoMo is too short and has data errors. | Paper + vendor blog | VC https://arxiv.org/abs/2501.13956, getzep.com blog |

Reading: the memory benchmarks are chat-recall tests (LoCoMo, LongMemEval), not coding. The vendors dispute each
other's numbers, and a full-context or plain-file baseline is about as good. **I found no primary source showing that
a learned memory or skill store raises coding-agent task success**, except vendor claims: GEPA's Jinja skills
(55%→82%) and Arize's rules (+5-11%). Both learned from task outcomes on a held-out split, not from chat memory.
For Neo: keep plain files (Neo already has project notes and skills). Add a skill only with outcome evidence:
staged, approved, and tagged so the golden or live data can show whether runs that used it did better.

## Q6. Observability

- **OTel GenAI semantic conventions** moved to github.com/open-telemetry/semantic-conventions-genai. The agent-span doc
  is status **Development**. Operations are `create_agent`, `invoke_agent`, `invoke_workflow`, `plan` and `execute_tool`.
  The required attribute is `gen_ai.operation.name`. Content attributes (`gen_ai.input.messages` and others) are
  opt-in. That repo has no release yet. V (raw doc in that repo). The value of `OTEL_SEMCONV_STABILITY_OPT_IN` was
  not found (NV).
- **Claude Code / Agent SDK native telemetry** (V https://code.claude.com/docs/en/monitoring-usage):
  - Turn it on with `CLAUDE_CODE_ENABLE_TELEMETRY=1`. Set `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER` and the
    `OTEL_EXPORTER_OTLP_*` endpoint, protocol and headers.
  - Metrics: `claude_code.token.usage` (input, output, cacheRead, cacheCreation), `cost.usage`, `session.count`,
    `lines_of_code.count`, `commit.count`, `code_edit_tool.decision` and `active_time.total`.
  - Events: `user_prompt`, `assistant_response`, `tool_result` (duration, success), `tool_decision`, `api_request`
    (cost, tokens), `api_error` and others.
  - **Traces are beta**: set `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1` and `OTEL_TRACES_EXPORTER=otlp`. Spans are
    `claude_code.interaction` > `llm_request`, `tool` (> `execution`, `blocked_on_user`, subagent spans).
  - In SDK sessions, an inbound `TRACEPARENT` makes the interaction span a child of the caller's span.
  - Content is redacted by default (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_TOOL_DETAILS` and `OTEL_LOG_RAW_API_BODIES`
    are off).
  - These variable names are in the installed SDK 0.3.328: `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`
    contains `CLAUDE_CODE_ENABLE_TELEMETRY`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` and `OTEL_TRACES_EXPORTER` (V grep).
- **Viewers:**
  - Langfuse is MIT except the `ee/` folders. A self-host needs Postgres, ClickHouse, Redis and S3 plus web and worker
    containers (V LICENSE, /self-hosting).
  - Phoenix (Arize) is Elastic License 2.0 and OTel/OpenInference based (V repo). Its storage needs were not read (NV).
- **Value for one operator:** the ledger already records tokens, minutes and verdicts per run. The cheapest gain is
  to set `TRACEPARENT` per order and send Claude Code metrics and logs to a local OTLP collector (127.0.0.1 only,
  content flags off). Then join `api_request` cost and `tool_result` durations to orders in the ledger.
  A Langfuse stack (4 stores) is heavy for one operator. Phoenix is lighter, but check whether ELv2 is acceptable.
  Defer a full viewer until a real question needs span trees.

## Q7. Cross-family review and routing

- **Same-family vs cross-family reviewer, direct study: none found.**
  - Panickssery et al. (NeurIPS 2024): self-preference tracks self-recognition (V search snippets of arXiv 2404.13076
    only; NV in full).
  - "Great Models Think Alike" (arXiv 2502.04313): LLM judges favour models similar to themselves, and the mistakes of
    stronger models are becoming more similar (V abstract).
  - "Correlated Errors in LLMs" (ICML 2025, arXiv 2506.07962): more than 350 LLMs. Models agree about 60% of the time
    when both are wrong. A shared provider or architecture raises the correlation, **but large accurate models are
    highly correlated even across providers** (V abstract). So a different family helps less as models get stronger.
  - Stone, Zenodo preprint (Jun 2026): single author, single organisation, 18 artifacts, 154 issues, 8 models from
    5 providers. No model had more than about 64% recall. 56.5% of defects were found by one model only. A second
    provider raised coverage from 33.6% to 57.1%. **It has no same-family arm**, so it shows that "more reviewers"
    help, not that "another family" helps (V https://zenodo.org/records/20519585).
- **Routing and cascades:**
  - RouteLLM (ICLR 2025): cost cut "by over 2 times in certain cases" with no quality loss (V abstract,
    https://arxiv.org/abs/2406.18665).
  - FrugalGPT: "up to 98%" saving against the best single model (NV, search snippet only).
  - Both are chat or QA benchmarks, not agentic coding.
- For Neo: a second-family reviewer is a reasonable **cheap probe**, not a proven gain. Measure it on the golden set
  diffs that are already graded: run the reviewer on recorded diffs (no worker rerun, so it is cheap) and count the
  real defects it finds that a same-family reviewer misses. Routing needs a per-order-size A/B with the token metric
  from Q1.

## Not verified
TRIPLE numeric results and whether it uses successive halving. Bundle-and-bisect evidence. The TCARD paper. MIPROv2 and
TextGrad. FrugalGPT 98% (snippet only). Panickssery full paper. Harbor version and a random-sampling flag.
Terminal-Bench cost and time per task. SWE-bench Verified size and the sb-cli path. Phoenix storage. The value of
`OTEL_SEMCONV_STABILITY_OPT_IN`. Bowyer's specific recommended methods. All sample sizes are computed from **assumed**
σ_d and discordance rates. An A/A run is needed to make them real.

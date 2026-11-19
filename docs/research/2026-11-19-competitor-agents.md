# Competitor agents: feature comparison (2026-11-19)

Read-only web research. Labels: **docs** = official page (URL given), **vendor** = only the seller says it, **third-party** = outside source (URL given), **unverified** = could not confirm.

Honest limits of this pass:
- Several official sites (tbench.ai, OpenAI Codex changelog, Cursor, Devin, Factory, Jules docs) were not fetched directly. Many claims for them come from aggregator or blog pages. They are labelled third-party.
- Model names in sources (Opus 5.5, Fable 5.2, GPT-5.5/5.6) conflict across pages. Benchmark numbers below are as the source states them. None is a verified November 2026 official leaderboard read.
- Claude Code changelog read only for v2.1.325-2.1.328 (13-19 Nov 2026). Older release notes were not read.

---

## 1. Claude Code (CLI, desktop, web, Agent SDK)

| Area | What it does now | Label / source |
|---|---|---|
| Core | CLI, VS Code, web (claude.ai/code), Agent SDK (TS and Python), headless mode | docs: https://code.claude.com/docs/llms.txt |
| Parallel work | Subagents, agent view, agent teams (shared tasks, inter-agent messaging), dynamic workflows (orchestrate subagents at scale, resumable), Code Mode (Claude writes JS that batches tool calls) | docs: https://code.claude.com/docs/en/agents.md , https://code.claude.com/docs/en/workflows.md , https://code.claude.com/docs/en/code-mode.md |
| Memory | CLAUDE.md or AGENTS.md (you write) plus auto memory (Claude writes; first 200 lines or 25 KB loaded each session; shared across worktrees; machine-local). Subagents can have their own memory dir. | docs: https://code.claude.com/docs/en/memory |
| Self-improvement | Auto memory from corrections. No self-authored skills loop found in the pages I read. | docs (same) |
| Channels | Terminal, IDE, web, mobile app, Remote Control (continue local session from phone), Slack (Claude Tag, per the docs index agent description) | docs: https://code.claude.com/docs/en/remote-control.md |
| Scheduling | Cloud scheduled tasks (formerly routines): schedule, API (HTTP POST with bearer token), GitHub event triggers. Runs on Anthropic cloud or self-hosted runner, with laptop closed. Research preview. Also `/loop` and cron tools locally. `/goal` keeps Claude working to a goal. | docs: https://code.claude.com/docs/en/routines.md , https://code.claude.com/docs/en/goal.md |
| Verification | Hooks (PreToolUse etc. block actions deterministically; docs say CLAUDE.md is advice, hooks enforce). Checkpointing / rewind. Advisor tool: stronger model consulted at key moments. | docs: https://code.claude.com/docs/en/hooks-guide.md , https://code.claude.com/docs/en/checkpointing.md , https://code.claude.com/docs/en/advisor.md |
| Cost controls | Cost docs, SDK cost tracking, prompt caching docs, auto-mode classifier billing page | docs: https://code.claude.com/docs/en/costs.md |
| Security | Permission modes; auto mode (classifier decides; org policy via `auto-mode-config`; on by default for unset-mode sessions from 2.1.328, 19 Nov 2026); sandboxed Bash with `autoAllowBashIfSandboxed`; managed-settings plugins; cloud env default is Limited network with allowlist | docs: https://code.claude.com/docs/en/changelog , https://code.claude.com/docs/en/permission-modes.md , https://code.claude.com/docs/en/sandboxing.md |
| Artifacts | Published pages from sessions, with org approval policy | docs: changelog 2.1.326/2.1.327 |
| Plugins | Plugins with marketplace, MCP bundles, managed policy | docs: changelog 2.1.325-2.1.328 |
| Benchmarks | Claude models: BenchLM page (12 Nov 2026) lists "Claude Fable 5.2" 93% and Opus 5.5 89.9% on SWE-bench Pro. Vendor-reported scores on own scaffolds, not the Scale standard set. Factory's own table (Dec 2025) put Claude Code at 40.1% on Terminal-Bench. | third-party: https://benchlm.ai/benchmarks/swe-bench-pro ; vendor (Factory): https://docs.factory.ai/benchmarks/terminal-bench |
| Does best | Deterministic hooks + permission/auto mode classifier; cloud scheduled tasks with three trigger types; resumable workflows. | docs |

## 2. Hermes Agent (Nous Research, MIT)

| Area | Facts | Label / source |
|---|---|---|
| Core | Self-hosted agent, MIT, released Feb 2026. Subagents for parallel work; `execute_code` programmatic tool calling; MCP client with tool filtering. | docs: https://github.com/NousResearch/hermes-agent , https://hermes-agent.nousresearch.com/docs |
| Learning loop | Agent curates its own memory with periodic nudges; creates skills after complex tasks; improves them in use. Skills follow the agentskills.io open standard; Skills Hub. | docs (same) |
| Memory | MEMORY.md and USER.md; FTS5 session search with LLM summaries; Honcho dialectic user model | docs (same) |
| Channels | One gateway: Telegram, Discord, Slack, WhatsApp, Signal, Email, CLI; voice memo transcription; cross-platform continuity. Third-party lists also Matrix, SMS, Home Assistant and more. | docs; third-party: https://jimmysong.io/ai/hermes-agent |
| Scheduling | Built-in cron in natural language, delivers to any platform | docs |
| Sandboxes | Backends: local, Docker, SSH, Modal, Daytona, Vercel Sandbox; Daytona/Modal hibernate when idle | docs |
| Model routing | Many providers (Nous Portal 300+ models, OpenRouter, OpenAI, custom); `hermes model` | docs |
| Verification | Not described in the pages read. | unverified |
| Cost controls | Not described in the pages read. | unverified |
| Security | Command approval, DM pairing, container isolation (docs list, no detail). Third-party summary: policy says nothing inside the agent process (approval gate, scanners) is containment; default terminal backend runs on host. CVEs reported on NVD via third party: CVE-2026-10220 (skills tool injection), CVE-2026-10223 (memory tool injection), CVE-2026-14625 (TUI gateway shell). | third-party: https://rubinlake.com/es/technology-radar/ai-and-data-engineering/hermes-agent (NVD IDs not checked by me: unverified) |
| Benchmarks | None in official README or docs. A "40% research speedup" is a community figure. | docs (none); unverified for the 40% |
| Scale | About 250k GitHub stars at 30 Sep 2026, weekly releases | third-party (same Rubin Lake page) |
| Does best | Agent writes and refines its own skills; one gateway across many chat apps plus serverless sandboxes; model-agnostic. | docs |

## 3. OpenClaw (was Clawdbot / Moltbot)

| Area | Facts | Label / source |
|---|---|---|
| Core | Personal agent gateway on your hardware; Node 24+ (npm `openclaw@latest`). About 394.8k stars. | docs: https://github.com/openclaw/openclaw |
| Channels | Discord, iMessage, Slack, Teams, Telegram, WhatsApp, Google Chat, Signal, "20+ more"; native apps for macOS, iOS, Android, Windows, Linux | docs (same) |
| Skills | Skills via ClawHub; plugins via a plugin SDK | docs (same) |
| Heartbeat | Old heartbeat is now ordinary automation jobs. Default "Proactive check" job every 30 min to owner DM; active-hours limits, run-when-idle, `NO_REPLY` to stay quiet; per-job scratch in state DB. `HEARTBEAT.md` is legacy. | docs: https://docs.openclaw.ai/gateway/heartbeat |
| Scheduling | Cron-backed automation jobs, each with own schedule, prompt, model, session, delivery | docs (same) |
| Memory | State and memory kept locally; details not read | docs (thin) |
| Security model | Inbound messages untrusted; unknown DM senders must pair; "trusted gateway, untrusted execution"; tools run on host for main session unless sandboxing is configured | docs: GitHub README |
| Incidents | ClawHub malicious skills (ClawHavoc campaign, from 27-29 Jan 2026). Counts conflict: 14, 230+, 341 (13 Feb), 800+ (June). Stealer malware (AMOS). CVE-2026-25253 one-click RCE, fixed in 2026.1.29 (30 Jan). One report says 245,000 instances exposed. ClawHub rank manipulation reported. | third-party: https://aviatrix.ai/threat-research-center/openclaw-2026-clawhub-malicious-skills/ , https://www.bitdoze.com/openclaw-security-guide/ , https://aiweekly.co/alerts/openclaw-cve-chain-leaves-245000-ai-agent-instances-exposed , https://incidentdatabase.ai/entities/clawhub/ . Counts: unverified |
| Benchmarks | None found | unverified |
| Does best | Widest channel reach and native apps; proactive "check in on me" jobs with quiet-by-default delivery. Lesson: an open skills hub is a supply-chain risk. | docs / third-party |

## 4. OpenAI Codex (CLI, cloud, SDK) and ChatGPT agent

| Area | Facts | Label / source |
|---|---|---|
| Core | CLI, app, IDE, cloud tasks, Python SDK with sandbox presets; `codex exec resume --output-schema` for structured output in automations; `codex doctor`; Goal Mode (May 2026 roundup) | third-party: https://www.gradually.ai/en/changelogs/codex-cli/ , https://codersera.com/blog/openai-may-2026-updates-roundup/ (versions conflict across mirrors: v0.144 to v0.155: unverified) |
| Sandbox / security | Approvals decide when to pause; sandbox decides file/network reach. Local default workspace-write with network off. Cloud runs in isolated containers; setup phase has network, agent phase offline by default unless internet or a domain allowlist is enabled. | docs: https://developers.openai.com/codex/agent-approvals-security |
| Model churn | A mirror says GPT-5.5 retires from ChatGPT/Codex 14 Oct 2026 and names conflicting replacements (gpt-5.6-sol vs gpt-6.1-sol) | third-party; conflicting: unverified |
| Scheduling, memory, cost | Scheduled tasks mentioned in retirement notes. Memory and cost controls not confirmed in this pass. ChatGPT agent not researched in detail. | unverified |
| Benchmarks | Terminal-Bench 2.0: Codex on GPT-5.5 82.0% (Codesota, drawn from tbench.ai); BenchLM 29 Oct 2026 same, then GPT-5.3 Codex 77.3%, GPT-5.4 75.1%. OpenHands best open harness 51.9%. BenchLM notes Terminal-Bench 4.0 is the current release, not comparable. | third-party: https://www.codesota.com/benchmark/terminal-bench , https://benchlm.ai/benchmarks/terminalBench2 . tbench.ai not read: unverified |
| Does best | Strong sandbox/approval split; leads Terminal-Bench 2.0 per aggregators; structured-output resume for automations. | third-party / docs |

## 5. Others

| Product | Key facts | Label / source |
|---|---|---|
| Devin (Cognition) | Interactive Planning (plan shown before compute is spent), Devin Search/Wiki/Review. Pricing changed in 2026 (sources conflict; Enterprise on ACUs, one ACU about 15 min). Devin Fusion: frontier model + cheaper sidekick; Cognition claims 35% then up to 60% lower cost on its FrontierCode. SWE-1.7 42.3% on FrontierCode 1.1 Main vs GPT-5.5 43.0%, Opus 4.8 46.5%. | vendor + third-party: https://pensero.ai/blog/devin-pricing , https://www.eesel.ai/blog/devin-fusion-pricing . Not checked on cognition.ai: unverified |
| Cursor | Cloud agents in isolated VMs (up to 52 h claimed), launch from desktop, web, iOS, Slack, Linear, GitHub, API; computer use; agents record demos and open PRs with artifacts (24 Feb 2026). Automations (5 Mar 2026): triggers from commits, Slack, PagerDuty; cloud sandbox per run; agent verifies output; memory tool learns from past runs. Bugbot reviews and fixes PRs in a VM; June 2026 "3x faster, 22% cheaper, 10% more bugs". Team-wide MCP, rules, skills. | third-party: https://noqta.tn/en/blog/cursor-automations-always-on-ai-coding-agents-2026 , https://www.gradually.ai/en/changelogs/cursor/ . Dates conflict between blogs: unverified. cursor.com not read. |
| Factory Droids | Droid reported 58.8% (Sep 2025) and 63.1% (Dec 2025) on Terminal-Bench, vs Codex CLI 60.4%, Claude Code 40.1% in its own table. No 2026 data found. | vendor: https://docs.factory.ai/benchmarks/terminal-bench |
| Google Jules / Gemini CLI / Antigravity | Antigravity 2.0 (I/O, 19 May 2026): dynamic subagents, scheduled tasks on cron, Go CLI, SDK, voice. Gemini CLI is moving to Antigravity CLI (skills, hooks, subagents, extensions kept; no 1:1 parity; deadline date conflicts around 18 Jun 2026). Jules has scheduled tasks and proactive "surfaces work on its own" (AI Pro/Ultra). | docs: https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ; third-party: https://www.analyticsvidhya.com/blog/2026/05/google-antigravity-2-0/ , https://sia.hackernoon.com/googles-jules-starts-surfacing-work-on-its-own-signaling-a-shift-in-ai-coding-assistants |
| Amp | Now independent (Amp Inc, since Dec 2025). Effort modes low/medium/high/ultra, remote agents, Sourcegraph code graph, MCP. Editor extensions shut down Mar 2026. Details conflict. | third-party: https://rywalker.com/research/amp-sourcegraph : unverified |
| Manus | Desktop app "My Computer" (Mar 2026), Manus Agents on Telegram (16 Feb 2026). Meta deal reported blocked by China's NDRC (27 Apr 2026) and Manus independent in Singapore again (11 Aug 2026). | third-party: https://codersera.com/blog/manus-ai-2026-status-meta-block-desktop-app/ : unverified |
| OpenHands | Best open-harness Terminal-Bench 2.0 entry, 51.9% | third-party: Codesota (above) |

### Public benchmark snapshot (all non-official reads)

| Benchmark | Reading | Source / label |
|---|---|---|
| Terminal-Bench 2.0 | Codex + GPT-5.5 82.0% (29 Oct 2026 snapshot) | third-party BenchLM, Codesota. A Vals mirror shows GPT-5.5 73.2% under another setup. Harness changes the score. |
| SWE-bench Pro | BenchLM 12 Nov 2026: Fable 5.2 93%, Opus 5.5 89.9%, Sonnet 5.5 81.3% (vendor-reported, own scaffolds). Scale standardized public set, Sep 2026: Muse Spark 1.1 61.5%; private set 51.5%. | third-party: https://benchlm.ai/benchmarks/swe-bench-pro , https://www.morphllm.com/swe-bench-pro. Not comparable with each other. |
| GDPval | Sep 2026: Seed 2.1 Pro 87.9%, GPT-5.5 84.9%. GDPval-AA Elo (v2): Claude Fable 5.1 1,764. No November snapshot found. | third-party: https://llm-stats.com/benchmarks/gdpval , https://capitalandcompute.net/ai-benchmarks/gdpval/ : unverified |
| SWE-bench Verified | Not looked up (saturated; Pro is the current focus) | unverified |

Note: these benchmarks mostly score the model plus harness, not the "agent product". They say little about reliability over weeks.

---

## 6. Abilities that appear in the best agents

| # | Ability | Who has it | Source |
|---|---|---|---|
| 1 | Hooks / deterministic pre-tool enforcement | Claude Code | https://code.claude.com/docs/en/hooks-guide.md |
| 2 | Classifier-based "auto mode" approval (fewer prompts) | Claude Code | https://code.claude.com/docs/en/changelog |
| 3 | Approval vs sandbox split (two separate dials) | Codex | https://developers.openai.com/codex/agent-approvals-security |
| 4 | OS/container sandbox per run, network allowlist | Claude Code cloud, Codex cloud, Cursor, Hermes | docs links above |
| 5 | Cloud scheduled runs with schedule + API + GitHub triggers | Claude Code, Cursor Automations, Antigravity, Jules | https://code.claude.com/docs/en/routines.md ; Cursor/Google third-party links |
| 6 | Event triggers from outside tools (Slack, PagerDuty, Linear, commits) | Cursor, Claude Code (GitHub) | https://noqta.tn/en/blog/cursor-automations-always-on-ai-coding-agents-2026 |
| 7 | Agent self-writes and refines skills | Hermes | https://github.com/NousResearch/hermes-agent |
| 8 | Agent-written auto memory, scoped per repo | Claude Code, Hermes, Cursor (memory tool) | https://code.claude.com/docs/en/memory |
| 9 | Cross-session search with LLM summaries (FTS5) | Hermes | docs README |
| 10 | User model across sessions (Honcho) | Hermes | docs README |
| 11 | Open skill standard (agentskills.io, SKILL.md) | Hermes, Claude Code, Antigravity | docs links above |
| 12 | Plugin/marketplace with managed policy | Claude Code, Cursor team marketplace, OpenClaw ClawHub (with incidents) | changelog; ClawHub: Aviatrix link |
| 13 | Many chat channels from one gateway, with DM pairing | Hermes, OpenClaw, Manus (Telegram) | https://github.com/openclaw/openclaw |
| 14 | Proactive check-ins with quiet-by-default delivery | OpenClaw, Jules | https://docs.openclaw.ai/gateway/heartbeat |
| 15 | Remote control of a local session from phone | Claude Code | https://code.claude.com/docs/en/remote-control.md |
| 16 | Parallel subagents and agent teams with shared task list | Claude Code, Hermes, Antigravity, Cursor cloud subagents | docs links above |
| 17 | Resumable multi-agent workflows (reuse finished results) | Claude Code | changelog 2.1.326 |
| 18 | Advisor: stronger model consulted at key moments | Claude Code; Devin Fusion pairs main + cheaper sidekick (reverse shape) | https://code.claude.com/docs/en/advisor.md |
| 19 | Plan shown before compute spent | Devin; Claude Code plan mode | Devin third-party link |
| 20 | Checkpoints / rewind of files and chat | Claude Code | https://code.claude.com/docs/en/checkpointing.md |
| 21 | Goal mode: keep working until a goal is met | Claude Code `/goal`, Codex Goal Mode | https://code.claude.com/docs/en/goal.md ; Codersera (third-party) |
| 22 | Agent runs and records its own tests (computer use, demo, PR with artifacts) | Cursor cloud agents | Cursor third-party link |
| 23 | Automated PR review and auto-fix | Cursor Bugbot, Devin Review | Cursor/Devin third-party links |
| 24 | Structured output for automations (`--output-schema` on resume) | Codex | gradually.ai link |
| 25 | Cost-routing: cheap model for easy steps | Devin Fusion (vendor claim 35-60%), Hermes model routing, Claude Code subagent models | Devin vendor/third-party; Hermes docs |
| 26 | Serverless sandbox that hibernates when idle | Hermes (Daytona, Modal) | Hermes README |
| 27 | Run on own hardware / self-hosted runner | Claude Code self-hosted runners, Hermes, OpenClaw | changelog 2.1.328 |
| 28 | Prompt-cache and cost-tracking docs/APIs | Claude Code, Agent SDK | https://code.claude.com/docs/en/costs.md |
| 29 | Injection-safe handling of inbound messages (untrusted, pairing) | OpenClaw, Hermes | OpenClaw README |
| 30 | Own benchmark/eval harness published | Factory, Cognition (vendor claims only) | vendor links above |

## 7. Gaps in this research (do not treat as findings)

- No first-party read of Codex changelog, Cursor, Devin, Factory, Jules docs, tbench.ai, Scale or GDPval leaderboards.
- ChatGPT agent, Factory 2026 features, Manus verification model not covered.
- Claude Code features older than 2.1.325 (hooks list, skills details, plugins) come from the docs index only, not full reads.
- Hermes CVE numbers and OpenClaw incident counts come from third-party summaries.

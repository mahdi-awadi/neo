# R1 - Claude platform features Neo could use (read 19 Nov 2026)

Scope: SDK `@anthropic-ai/claude-agent-sdk` 0.3.328 (`node_modules/.../sdk.d.ts`, 10,876 lines). The package has **no CHANGELOG file**
(`ls` shows none); the docs link the GitHub CHANGELOG, not read here. Neo usage = `grep` over `src/` without `*.test.ts`.
Labels: **V** = verified (file:line or URL read today), **VC** = vendor claim (official doc text, behaviour not probed),
**S** = from a small-model summary of a page cut at 100k chars, **NV** = not verified.
Docs base: CC = https://code.claude.com/docs/en/ , API = https://platform.claude.com/docs/en/

## Q1. SDK surface vs Neo's code

### Options (`sdk.d.ts:1660-2657`) - V
| Field | What it does (sdk.d.ts) | Neo today |
|---|---|---|
| `agents` / `agent` | per-run helper defs / main-thread agent | `agents` yes (`worker-profile.ts:192-196`); `agent` no |
| `fallbackModel` | comma list; primary retried each user turn (1819-1824) | **no** |
| `enableFileCheckpointing` + `rewindFiles()` | backups before Write/Edit/NotebookEdit (1826-1833, 3484) | **no** |
| `outputFormat` (json_schema) | structured final output (2135-2146) | **no** |
| `taskBudget {total}` | API task budget, beta `task-budgets-2026-03-13`, @alpha (2073-2082) | yes (`session-runner.ts:969`) |
| `maxBudgetUsd` | USD cap; also refuses new subagents, stops background ones (CC agent-sdk/subagents) | **no** |
| `thinking` | adaptive/enabled/disabled (2034-2046) | no (thinking cannot be turned off on 5.5/Fable, CC costs - VC) |
| `effort` | low..max (760, 2053) | yes (`session-runner.ts:1805`) |
| `betas` | only `context-1m-2025-08-07`, "Sonnet 4/4.5 only" (1851-1856, 4039) | no; not needed for 5.x (see Q3) |
| `resume` / `forkSession` / `sessionId` | resume, fork | yes (`session-runner.ts:1804,1815`) |
| `resumeSessionAt` + `resumeDropsTurn` | truncating resume, validated (2273-2331) | **no** |
| `persistSession` / `sessionStore` (+Flush, `loadTimeoutMs`) | no disk transcript / mirror to external store, @alpha (1950-1987) | **no** |
| `includePartialMessages` | stream events | yes (`session-runner.ts:962`) |
| `includeHookEvents` | hook_started/progress/response in stream (1988-1997) | no |
| `forwardSubagentText` | full subagent transcript in stream (2003-2009) | no |
| `agentProgressSummaries` | ~30 s AI summary per subagent on `task_progress` (2244-2261) | no |
| `promptSuggestions` | next-prompt guess after result (2227-2243) | no (not useful for workers) |
| `verbatimPrompts` | no `@path`/slash expansion; also skips turn-start attachments (2010-2033) | no |
| `perTaskStopAffordance` | interrupt spares background tasks (1928-1947) | no |
| `permissionMode` | incl. `auto`, `dontAsk` (2151-2165, 2696) | pinned `"default"` (`session-runner.ts:966`) |
| `permissionPrompts: 'none'` | deny instead of asking, canUseTool never called (2183-2191) | no |
| `planModeInstructions` | custom plan-mode body (2166-2172) | no |
| `onElicitation` / `onUserDialog` + `supportedDialogKinds` | MCP elicitation; refusal-fallback dialogs (1871-1927) | **no** (elicitations auto-declined) |
| `toolAliases` | redirect `Bash` -> MCP tool (1744-1769) | no |
| `projectConfigRoot` | worktree reads settings/.mcp from trusted root (1671-1680) | no |
| `mcpServersDelivery` / `pluginDelivery: 'initialize'` | keep MCP env/headers off argv (2101-2128, 2207-2221) | **no** (default `argv`, deprecated; sdk-notes says "later step") |
| `plugins`, `skills`, `settingSources`, `strictMcpConfig`, `tools`, `disallowedTools`, `env`, `cwd` | | yes (`session-runner.ts:950-955,1806-1819`) |
| `sandbox` | OS sandbox | yes, customer/autonomous only (`session-runner.ts:970`) |
| `settings` (flag tier) / `managedSettings` | | `settings` yes (`:968`); `managedSettings` no |
| `systemPrompt` preset + `append`/`excludeDynamicSections`/`snapshot`; `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` | (2615-2625, 10564) | preset yes; **`snapshot: false` hard-coded** whenever `append` is set (`session-runner.ts:957`) |
| `spawnClaudeCodeProcess`, `prewarm()`/`claim()` (3049) | custom spawn; pre-started CLI | no |

### AgentDefinition (`sdk.d.ts:40-114`) - V
Neo sets `description, prompt, model, effort, autoCompactWindow, omitClaudeMd, tools, disallowedTools` (`worker-profile.ts:193-196,229-235`,
`work-kinds.ts:160-162`) and `maxTurns` via `agentCaps` (`agent-teams.ts:18-26`). **Not used:** `memory` ('user'|'project'|'local'
agent-memory dir), `skills` (preload), `mcpServers` (per-helper MCP), `background`, `permissionMode`, `initialPrompt`, `observer` /
`observerMessage` (read-only background observer with digests), `criticalSystemReminder_EXPERIMENTAL`.

### Hook events (`HOOK_EVENTS`, `sdk.d.ts:1034`) - V
Neo registers `PreToolUse, PostToolUse, PreCompact, SessionStart, Stop` (`session-runner.ts:974-981`). **Not used:** `PostToolUseFailure`,
`PostToolBatch`, `StopFailure`, `SubagentStart/Stop`, `PostCompact`, `Pre/PostModelSwitch`, `PermissionRequest/Denied`, `TaskCreated/
Completed`, `TeammateIdle`, `Elicitation(Result)`, `InstructionsLoaded`, `FileChanged`, `CwdChanged`, `WorktreeCreate/Remove`,
`ConfigChange`, `UserPromptSubmit`, `SessionEnd`, `Notification`, `MessageDisplay`, `Setup`, `DirectoryAdded`.
Note: `PermissionDenied` output has `retry?` (sdk.d.ts:1030-1031); `SubagentStop` and `TaskCompleted` are the native "done" signals.

### Query control methods (`sdk.d.ts:3176-3609`) - V
Used: `interrupt`, `streamInput` (channel), `stopTask` (`session-runner.ts:2317`), `backgroundTasks` (`:2299,2309`), `getContextUsage`
(`:2286`), `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` (`plan-usage.ts:9`). **Not used:** `setModel`, `setPermissionMode`,
`setMaxThinkingTokens`, `applyFlagSettings` (e.g. fastMode/effort mid-run), `rewindFiles`, `setMcpServers`, `toggleMcpServer`,
`reconnectMcpServer`, `mcpServerStatus`, `supportedModels`, `supportedAgents`, `accountInfo`, `reloadSkills/Plugins`, `seedReadState`.
Session helpers not used: `listSessions`, `getSessionMessages`, `getSubagentMessages`, `listSubagents`, `forkSession()`, `tagSession`,
`renameSession`, `importSessionToStore`.

### Settings keys reachable through `settings` - V (types), VC (behaviour)
`advisorModel` (9854) used (`session-runner.ts:1831`); `subagentPromptCacheTtl` (9810) used (`session-runner.ts:579`);
`bashOutputMaxChars` used (`:968`). Not used: `promptCacheTtl` (9806), `fastMode` (9858), `ultracode` (9846), `idleCompaction` (10102),
`autoContinueAtUsageLimit` (10110), `disableWorkflows` (8008), `workflowSizeGuideline` (8024), `disableAutoMode` (10015).
Env knobs used: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (`worker-env.ts:88`), `CLAUDE_CODE_DISABLE_1M_CONTEXT` (`session-runner.ts:1834`).
Not used: `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` (default 3; CC agent-sdk/subagents - VC). MCP `alwaysLoad` used for Neo's own server
(`dispatch.ts:4109`, company session only, off by default `pipeline.ts:958`).

### Stream events Neo already reads
`rate_limit_event` (`session-runner.ts:1250`; type `sdk.d.ts:6201-6235`: `status`, `rateLimitType` five_hour/seven_day/..., `utilization`
only near the limit per sdk-notes P2). `USAGE_LIMIT_ERROR_PREFIXES` includes "Fable 5 requires usage credits" (`sdk.d.ts:10748`).

## Q2. Product features: headless SDK daemon vs interactive CLI vs Anthropic cloud

| Feature | Works in Agent SDK? | Documented limits | Src |
|---|---|---|---|
| Dynamic workflows (`Workflow` tool, `/deep-research`) | **Yes**: "available in ... `claude -p`, and the Agent SDK"; no approval prompt in SDK, goes through normal permission eval (canUseTool / hook / allow rule `Workflow(<name>)`) | 16 concurrent agents default (env up to 256), 4,096 items per `parallel()`, 1,000 agents per run, no mid-run input, no fs/shell in script, `Date.now()`/`Math.random()` throw. **Usage-limit pause does NOT happen in -p/SDK** (agents fail instead). `ultracode` keyword does not trigger from SDK unless message `origin` is `{kind:"human"}`. Workflow agents get 5-min cache unless `subagentPromptCacheTtl: 1h`. | CC workflows.md, VC |
| Code Mode (JS calling tools, `REPL` tool) | **No**: "doesn't work with `-p`, the Agent SDK, ... Desktop, or cloud sessions"; experimental, env `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`, needs telemetry/feature flags on | 10 min foreground, 2 h background; auto-mode classifier sees code not each call | CC code-mode.md, VC |
| Agent teams | **No teammates in SDK**: "In non-interactive mode with `-p`, including Agent SDK sessions, Claude doesn't spawn teammates" | experimental; one team/session; no nesting; no resume of in-process teammates; ~7x tokens in plan mode | CC agent-teams.md, costs.md, VC |
| Cloud scheduled tasks (ex-routines) | Runs on Anthropic cloud (or org self-hosted env); **cannot see this host's files**; trigger via API `/fire` (beta `experimental-cc-routine-2026-04-01`) | Pro/Max/Ultra/Team/Ent; min interval 1 h; 100 scheduled runs/h/account; 30 run-now+API fires/h/task; counts against plan usage; research preview | CC routines.md, VC |
| Self-hosted environments (runners) | Cloud-session runner on own infra, control plane at Anthropic | **Team and Enterprise only**, public beta; session content still goes to api.anthropic.com | CC self-hosted-environments.md, VC |
| Remote Control | CLI `claude remote-control` server mode; Agent SDK-hosted sessions: fork is declined ("hosted by ... another app built on the Agent SDK"); attaching an SDK session not documented | Pro/Max/Ultra ok; no API keys; capacity 32 sessions | CC remote-control.md, VC; SDK attach NV |
| `/goal` | **Yes**: "works in non-interactive mode"; it is a session-scoped prompt Stop hook judged by the small fast model (Haiku) | condition <= 4,000 chars; evaluator sees only transcript, runs no tools; clears on auth/credit/context errors; check-ins only at turn end in -p | CC goal.md, VC |
| Checkpoints / rewind | SDK: `enableFileCheckpointing` + `rewindFiles` + `extraArgs {'replay-user-messages': null}` | **Bash edits and subagent edits are not tracked**; same session only; no dirs | CC agent-sdk/file-checkpointing.md, VC |
| Advisor tool | **Yes**: `advisorModel` setting; `/advisor` works in -p/SDK (v2.1.260+) | **"There is no setting to cap or force advisor calls"**; each call re-reads full transcript uncached; **subagents inherit the advisor**; pairing must rank >= main; Fable advisor bills usage credits where Fable does; needs feature-flag fetch (off with `DISABLE_TELEMETRY`) | CC advisor.md, VC |
| Auto mode | **Yes**: `permissionMode: "auto"`; SDK with no mode starts Manual from v2.1.302 | classifier = Sonnet 5 by default (`CLAUDE_CODE_AUTO_MODE_MODEL`); falls back after 3 blocks in a row / 20 total; in -p "the action doesn't run and Claude keeps working"; classifier calls count on Enterprise/API accounts (Max: NV); prompts via canUseTool when it cannot decide (sdk.d.ts:2163) | CC permission-modes.md (S) |
| Fast mode | Yes via `settings: {fastMode: true}` (`-p --settings` form documented) | Fable 5.2 / Opus 5.5 only; ~2.5x faster; $16/$80 and $8/$40 per MTok; **subscriptions: usage credits only, never plan limits**; separate cache | CC fast-mode.md, VC |

## Q3. Models, roles, subscription

| Model (API id) | Context | Max out | $/MTok in/out | Cache read | Effort default (API / CC) | Fast mode |
|---|---|---|---|---|---|---|
| Fable 5.2 `claude-fable-5-2` | 1M | 128K | 8 / 40 | 2.5% | high / medium | yes |
| Opus 5.5 `claude-opus-5-5` | 1M | 128K | 4 / 20 | 5% | medium / medium | yes |
| Sonnet 5.5 `claude-sonnet-5-5` | 1M | 128K | 2 / 10 | 5% | high / medium | no |
| Haiku 5.5 `claude-haiku-5-5` | 1M | 128K | from 0.10 / 0.50 (more above 100K prompt, CC S) | 10% | medium / medium | no |
Source: API models/overview (V); CC model-config (S) for CC defaults. All four: levels low..max; thinking always adaptive, cannot be
disabled on 5.5/Fable (CC costs, VC). CC: "Fable models, Sonnet 5 and later, Haiku 5.5, and Opus 4.7 and later run with the 1M
window by default" (S). 1M inclusion on Max for 5.x models: only the 4.6 table was given - **NV**. Opus/Sonnet/Haiku 5.5 keep the
cache across effort changes on API key/subscription (CC prompt-caching, VC).

**Anthropic role guidance (VC):**
- Default: "start with Claude Opus 5.5 for most workloads"; Fable 5.2 when evals at `xhigh`/`max` still fall short (API choosing-a-model).
- Haiku 5.5 listed for "subagent tasks"; Sonnet 5.5 for "everyday coding" (selection matrix).
- Orchestrator: "Opus 5.5 with Sonnet 5.5 subagents cost about a third less than one Opus 5.5 session ... scored about the same" (defect
  search). Fable 5.2 as orchestrator: +19% cost, same score. Opus 5.5 `medium` + Haiku workers: -32% cost, -4 pts pass rate; called "an
  alternative to lowering effort, not better". For one dependent chain, "the orchestrator's model alone at lower effort came out ahead in
  every case measured" (API optimizing-for-cost-and-intelligence, S).
- Advisor: Opus 5.5 `high` + Fable 5.1 advisor = +1.7 pts "at the edge of run-to-run noise", ~2.1x cost; Sonnet/Haiku + Opus advisor on
  GPQA: advisor consulted 0 of 198 times; tool def adds ~1,000 tokens/request even unused (same page, S).
- Effort: "Tuning effort is often a better lever than switching models" (choosing-a-model, V). `max` "prone to overthinking" (CC S).
- Teams: "Use Sonnet for teammates" (CC costs, VC). Reviewers/planners: no explicit role table found (CC model-config says none, S).

**Subscription rule (quote only, VC):** CC legal-and-compliance: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary,
individual usage of Claude Code and the Agent SDK." and "Developers building products or services ... including those using the Agent
SDK, should use API key authentication ... Anthropic does not permit third-party developers to offer Claude.ai login into their own
applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." Agent SDK overview: "Unless
previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products". (Neo's
own CLAUDE.md records a 2026-06-20 support answer; not re-litigated here.) Fable in -p/SDK: "When a Fable request there would bill to usage
credits, Claude Code bills it without asking" (CC model-config, S).

**Reading plan limits (V/VC):** (1) `usage_EXPERIMENTAL_...` control call (sdk.d.ts:3377-3394, 4593-4700): five_hour, seven_day, per-model,
extra usage; marked "do not rely on it yet" - Neo uses it (`plan-usage.ts`). (2) `rate_limit_event` stream message (sdk.d.ts:6201).
(3) status line input `rate_limits.five_hour/seven_day` (CC statusline; Neo reader built, off). (4) `/usage` command text. No public REST
endpoint for plan windows found.

## Q4. API features that cut harness cost or raise quality

| Feature | Reachable via Agent SDK today? | How / evidence |
|---|---|---|
| Prompt cache 1 h TTL | **Yes** | Subscription within plan: main conversation already 1 h; subagents/workflows/forks/compaction 5 min. API key or usage credits: main 5 min. Controls: `promptCacheTtl`, `subagentPromptCacheTtl`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`, `FORCE_PROMPT_CACHING_5M` (CC prompt-caching, VC). 1 h writes cost more. |
| Cross-session cache sharing | Yes | `excludeDynamicSections: true`, `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` (CC modifying-system-prompts, VC). Neo uses `excludeDynamicSections` on some paths (`loops.ts:887`). |
| `snapshot` (recorded system prompt) | Yes | Docs: "Recommended: `snapshot: true`" - keeps cache prefix and earlier thinking stable; `false` = re-render each request (sdk.d.ts:2571-2599). Neo sends `false` with every `append` (`session-runner.ts:957`). Trade-off: Neo can change the append on resume. |
| Tool search (deferred tools) | Yes, default in CLI | "the default on supported models"; `alwaysLoad` per server/tool to opt out (sdk.d.ts:1304-1306; CC prompt-caching, VC). |
| Context editing (`clear_tool_uses`) | Not as an option | No SDK field. CC `/usage` counts "tool-result clearing" as an expected cache rebuild (CC costs, VC), so the CLI clears old results itself; mechanism (API beta `context-management-2025-06-27` or client) **NV**. |
| Server-side compaction (`compact-2026-09-04`) | Not as an option | SDK exposes only `autoCompactWindow`, PreCompact/PostCompact hooks, `/compact`. Whether the CLI uses the API compaction **NV**. |
| Memory tool (`memory_20250818`) | No direct option | SDK has auto memory and `AgentDefinition.memory` dirs (sdk.d.ts:94-97) instead. API memory tool in CLI: **NV** (page not read). |
| Programmatic tool calling | **No** | API feature needs code-execution container `code_execution_20260120+`; claims -24% input tokens on search, ~-38% on a 75-tool agent (API programmatic-tool-calling, VC). Nearest SDK analogue: Code Mode (not in SDK) or `Workflow` scripts. |
| Task budgets | Yes | `taskBudget` (Neo uses). |
| Structured output | Yes | `outputFormat` json_schema; also per-`agent()` `schema` inside workflows (VC). |
| Advisor (server tool) | Yes | settings `advisorModel`; not cache-breaking when toggled (CC advisor, VC). |
| Fast mode | Yes | settings `fastMode`; credits only on subscription. |
| Batch API (-50%) | No | Not reachable through the SDK loop. |

## Q5. Summary table

| Feature | Source | Usable by Neo now | What it would replace or improve in Neo | Effort |
|---|---|---|---|---|
| `fallbackModel` | sdk.d.ts:1819 | yes | survive overload/model-unavailable without a failed run; today none | quick |
| `maxBudgetUsd` (stops subagents too) | sdk.d.ts:2072; CC agent-sdk/subagents | yes (API-credit mode most) | hard USD cap per order in `claude-api` mode next to `taskBudget` | quick |
| `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` | CC agent-sdk/subagents | yes | engine-enforced no-nested-helpers, beside `agentCaps.denyAgent` prompt-level rule | quick |
| `snapshot: true` with `append` | sdk.d.ts:2571-2614 | yes | stable cache prefix + kept thinking on resume; must move per-resume text to user msg/hook | standard |
| `promptCacheTtl: '1h'` in `claude-api` mode | CC prompt-caching | yes | API mode main conversation is 5 min by default; Neo's resume gate falls back to 1 h (`config.ts:724`) - billing-mode split not checked | quick |
| `mcpServersDelivery: 'initialize'` | sdk.d.ts:2101-2128 | yes | keep MCP env/headers off argv (ADR-0062 goal); argv default deprecated | quick |
| `SubagentStop`/`PostToolUseFailure`/`StopFailure`/`PermissionDenied` hooks | sdk.d.ts:1034 | yes | native signals for helper done, failed-tool output cap gap (sdk-notes "PostToolUseFailure"), API-error ends | standard |
| `agentProgressSummaries` / `forwardSubagentText` | sdk.d.ts:2003-2009, 2244 | yes | Telegram progress for helpers without Neo-side summarising; costs extra model calls | quick |
| `enableFileCheckpointing` + `rewindFiles` | CC agent-sdk/file-checkpointing | partly | undo for lead's own edits; **misses Bash and helper edits**, so git stays the real rollback | standard |
| `outputFormat` json_schema | sdk.d.ts:2146 | yes | typed results for judge/consult/verify runs instead of text parsing | standard |
| Dynamic workflows (`Workflow` tool) | CC workflows.md | yes (governor default-escalates unknown tools, `governor.ts:2`) | big fan-out audits/research in one script; no usage-limit pause headless; needs allow rule + caps | big |
| `/goal` | CC goal.md | yes | condition-driven loop with Haiku judge; overlaps Neo loops/Stop hook | standard |
| Advisor tuning | CC advisor.md | partly (in use) | no call cap exists; subagents inherit it; measure consult rate per role before keeping it on all workers | quick |
| `AgentDefinition.memory` / `observer` / `skills` / per-agent `mcpServers` | sdk.d.ts:40-114 | yes | per-helper memory dirs; an observer helper as live reviewer; tighter helper context | standard |
| `onElicitation` | sdk.d.ts:1891 | yes | route MCP auth/form requests to Telegram instead of auto-decline | standard |
| `persistSession:false` / `sessionStore` (@alpha) | sdk.d.ts:1950-1987 | partly | ledger-backed transcripts for side runs; alpha | big |
| `resumeSessionAt` + `resumeDropsTurn` | sdk.d.ts:2273-2331 | yes | clean retry of a bad turn without a full fork | standard |
| Auto mode | CC permission-modes (S) | partly | could pre-filter before the governor; must not replace code enforcement; classifier billing on Max NV | standard |
| Fast mode | CC fast-mode.md | yes, credits only | latency for interactive company chat; never for background (cost) | quick |
| Model mix per guidance | API docs above | yes | Opus 5.5 lead + Sonnet 5.5 workers measured ~1/3 cheaper; Haiku workers trade 4 pts | standard |
| Code Mode, agent teams teammates | CC code-mode, agent-teams | **no** (interactive only) | - | - |
| Cloud scheduled tasks, self-hosted runners | CC routines, self-hosted-environments | **no** (cloud / Team+Ent; no host files) | - | - |
| Programmatic tool calling, Batch API, server compaction, context editing as options | API docs | **no** via SDK | - | - |

## Could not verify
- Package CHANGELOG (absent in the tarball); GitHub CHANGELOG not read.
- Whether the CLI uses API context editing, server-side compaction or the API memory tool.
- 1M context inclusion on Max for 5.x models; Haiku 5.5 long-prompt price detail (summary only).
- Auto-mode classifier billing on Max; full `permission-modes` page (summary, cut at 100k).
- Remote Control attach for an SDK-hosted session.
- Whether `cacheTtlFallbackMs` differs between subscription and `claude-api` mode in Neo.
- Whether workflow agents' tool calls reach Neo's PreToolUse hook and canUseTool (docs say permission rules apply - VC, not probed).
- Whether Fable bills usage credits on this Max account (P0 probe shows a Fable plan window in `docs/sdk-notes.md`, which suggests plan limits).

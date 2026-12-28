// The execution core: opens a project folder as a headless coding-agent worker and streams its
// work back to the engine. The public boundary (`runOrder` / `startOrder`) is provider-neutral;
// adapters behind it target Claude Agent SDK (default) or OpenAI Codex SDK. Replaces operant's
// tmux + shim + Ink-scraping entirely.
//
// Two entry points:
//   runOrder   — single-shot: open the folder, run one task to completion (Phase-1 path).
//   startOrder — live session: keep the worker warm on a streaming input channel so the
//                engine can push follow-up messages mid-run, then interrupt / idle-close it.
//
// Verified SDK surface (docs/sdk-notes.md): query({ prompt, options }) -> async generator.
//   options: cwd, settingSources:["user","project"], systemPrompt preset, permissionMode, canUseTool.
//
// ASSUMED (build-then-verify, isolated here): `prompt` may be an AsyncIterable<SDKUserMessage>
// for streaming input, the returned Query exposes interrupt(), and options.resume resumes a
// prior session id. These are reconciled against a real run before Phase 2 ships.
//
// SPIKE FINDING (docs/sdk-notes.md): the canUseTool ALLOW decision MUST echo `updatedInput`.
//
// Auth: Claude uses the selected subscription/API-credit mode; Codex uses SDK/CLI auth (e.g.
// CODEX_API_KEY or saved local auth). See README + docs/CONFIG.md.
import { nativeHold } from "./native-lock";
import { createSleepPollWatch, type SleepPollWatch } from "./sleep-poll";
import { createReadWatch, type ReadWatch } from "./read-guard";
import { MAX_TIMER_MS, engineTimeouts, limitMs, startLimitTimer, stopHookTimeoutS } from "./limits";
import { randomUUID } from "node:crypto";
import { SoloHold, assertSoloWorker, soloDeniedKeys, soloEnabled, soloRateLimitSink, verifySoloLaunch } from "./solo-worker";
import { assertClaudeAuthSource, ClaudeAuthMismatch, currentClaudeAuth, prepareClaudeAuth, type ClaudeAuthCfg, type ClaudeBillingMode } from "./claude-auth";
import { codexReading, createStreamTally, modelUsageReading, partialDelta, spendDelta, sumReadings, type Delta, type Reading, type SpendRule, type StreamTally, type TallySpan } from "./spend";
import { dayKey } from "./local-day";
import { rateLimitSampleSink, spendSink, type SpendLabels, type SpendSink } from "./spend-sink";
import { claimPlanUsage, planUsageTimeoutMs, readPlanUsage, type PlanUsageQuery } from "./plan-usage";
import { codexBinaryPath, codexMcpDisableOverrides, discoverCodexMcpServers, registeredCodexMcpTools, startCodexMcpBridge } from "./codex-mcp-bridge";
import { codexCodebaseMemory } from "./codex-codebase-memory";
import { codexOwnWorkPolicy } from "./codex-own-work";
import { createCodexIgnoreUserConfigWrapper, prepareCodexWorkspace, type CodexWorkspace, type CodexWorkspaceOptions } from "./codex-workspace";
import { effectiveWorkerNetwork, effectiveWorkerProvider, requiresReadOnlyWorker } from "./worker-network";
import { createCodexPlannerRole } from "./codex-planner";
import { isCodexWriterConflict } from "./codex-session-conflict";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { createToolCalls, markCommand } from "./tool-calls";
import { createWorkerToolOutputHook, parseWorkerToolOutputCfg, prepareTestCommand, type WorkerToolOutputCfg } from "./worker-tool-output";
import type { SessionLane } from "./lanes";
import { basename, resolve } from "node:path";
import { homedir } from "node:os";
import { autoMemoryDir } from "./memory-dir";
import { withProjectSkills } from "./skill-set";
import { assertMainWorkspaceLaunch, mainWorkspaceOutputOptions, sealMainWorkspaceDeps, workspaceSdkEnv, type MainWorkspaceRunContext } from "./main-workspace-profile";
import { mainWorktreeOf } from "./plan-execute";
import { createShellFolderLog, type ShellFolderLog } from "./shell-folder";
import { instructionChanges, instructionTargets, realSnapshotFs, snapshotInstructions, type InstructionGuard, type SnapshotFs } from "./instruction-files";
import { query as realQuery, type AgentDefinition, type HookInput, type SdkPluginConfig } from "@anthropic-ai/claude-agent-sdk";
import {
  Codex,
  type ApprovalMode as CodexApprovalMode,
  type CodexOptions,
  type ModelReasoningEffort as CodexReasoningEffort,
  type SandboxMode as CodexSandboxMode,
  type ThreadEvent as CodexThreadEvent,
  type ThreadOptions as CodexThreadOptions,
  type WebSearchMode as CodexWebSearchMode,
} from "@openai/codex-sdk";
import type { Order, OrderSource, Provider, SessionControl } from "../types";
import { strongerStop, type RunStop } from "./run-stop";
import { TURN_IDLE_GRACE_MS_DEFAULT } from "./liveness";
import type { RateLimitInfo } from "./usage";
import { decide, type GovernorCtx, type OutOfFolderWrites, ProjectFence } from "./governor";
import type { CauseGateCtx } from "./cause";
import { efficiencyEnv, mcpEnvRefs, scrubWorkerEnv, shellTimeoutEnv, type EnvScrubOptions } from "./worker-env";
import { DEFAULT_VERIFY_CFG } from "./verify-cfg";
import {
  filterSdkEnv,
  sdkProvider,
  governedClaudeModel,
  DEFAULT_MODELS,
  READ_ONLY_DENY_TOOLS,
  readOnlySandboxRequested,
  resolveModelSelection,
  supportedRunConfigFields,
  unsupportedRunFields,
  type RunConfigField,
  type WorkerModelProvider,
} from "./model-resolver";

// High-frequency, low-signal read/navigation tools — surfacing every one would spam the operator,
// so the stream stays quiet for these (the worker's assistant text + the milestones below carry it).
const QUIET_TOOLS = new Set(["Read", "Glob", "Grep", "TodoWrite", "NotebookRead", "ListMcpResources"]);

// Tools whose RESULT is surfaced back to the operator (a concise "↳ output" preview after the
// milestone) — Bash + web/MCP/Task calls, whose output is the actual answer the operator wants to
// see. The QUIET navigation tools plus the boring "file updated" writers stay result-silent so the
// stream doesn't turn into a firehose; their outcome shows in the worker's own summary text instead.
const RESULT_SILENT_TOOLS = new Set([...QUIET_TOOLS, "Write", "Edit", "MultiEdit", "NotebookEdit"]);

// Max chars of a tool result to echo to the operator — a preview, not the whole payload (the SDK
// hands the full output to the model regardless). Kept small so many commands don't flood the chat.
const RESULT_PREVIEW_MAX = 600;

/** A concise, operator-facing preview of a tool_result payload (string, or the SDK's content-block
 *  array), without surrounding blank lines, truncated. Empty string => nothing worth surfacing. */
function toolResultPreview(content: unknown): string {
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = (content as Array<{ type?: string; text?: string }>)
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
  }
  // Drop blank lines around the output, never the first line's indentation: aligned output (a
  // ClickHouse box table, `column -t`, YAML) would lose its first column's alignment.
  text = text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  if (!text.trim()) return "";
  return text.length > RESULT_PREVIEW_MAX ? `${text.slice(0, RESULT_PREVIEW_MAX - 1)}…` : text;
}

/** A short, human target for a tool call, drawn from whichever common input field is present. */
function toolDetail(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const i = input as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const trunc = (s: string) => (s.length > 60 ? s.slice(0, 57) + "…" : s);
  if (str(i.file_path)) return basename(str(i.file_path));
  if (str(i.path)) return basename(str(i.path));
  if (str(i.command)) return trunc(str(i.command));
  if (str(i.pattern)) return trunc(str(i.pattern));
  if (str(i.url)) return trunc(str(i.url));
  if (str(i.project)) return str(i.project);
  if (str(i.skill)) return trunc(str(i.skill)); // the Skill tool: which skill (the tools catalogue counts it, ADR-0044)
  if (str(i.description)) return trunc(str(i.description));
  return "";
}

/** The short activity label of a tool call — "Tool: target", MCP names shortened to the bare tool.
 *  The one label for both the activity line and a recorded tool action (never the full input). */
export function activityLabel(name: string, input: unknown): string {
  const short = name.startsWith("mcp__") ? name.split("__").pop() ?? name : name;
  const detail = toolDetail(input);
  return `${short}${detail ? `: ${detail}` : ""}`;
}

/** Turn a tool_use block into a concise "🔧 Tool: target" milestone, or undefined to stay quiet.
 *  MCP tool names (mcp__server__tool) are shortened to the bare tool name. */
function toolMilestone(name: string, input: unknown): string | undefined {
  const short = name.startsWith("mcp__") ? name.split("__").pop() ?? name : name;
  if (QUIET_TOOLS.has(short)) return undefined;
  const detail = toolDetail(input);
  return `🔧 ${short}${detail ? `: ${detail}` : ""}`;
}

export interface RunHandlers {
  /** Stream a human-readable line from the worker back to the channel. `kind` says whether it is
   *  the worker's own prose (`text`) or an engine-rendered tool line (`tool`: a milestone or a
   *  result preview), so a caller can keep "the latest note" free of tool noise. */
  onMessage: (text: string, kind?: "text" | "tool") => void;
  /** Ask the human to approve a risky tool; resolves with their decision. */
  /** `signal` is the SDK's per-call abort (the run was killed/aborted): stop waiting on it. */
  /** `call` names the tool call being escalated (a pointer for the corrections record, W7). */
  onEscalation: (reason: string, signal?: AbortSignal, call?: { tool: string; input: Record<string, unknown> }) => Promise<"allow" | "deny">;
  /** Reported the SDK's running cost (`total_cost_usd`) as each turn completes. */
  onCost?: (usd: number) => void;
  /** Reported subscription rate-limit info from the SDK's rate_limit_event. */
  onRateLimit?: (info: RateLimitInfo) => void;
  /** When true (read per escalation), risky tools auto-approve instead of escalating. Never
   *  consulted for a fence escalation or a customer-sourced order (ADR-0011). */
  autoApprove?: () => boolean;
  /** Called with the escalation reason when trust auto-approves it (for audit/FYI). */
  onAutoApprove?: (reason: string) => void;
  /** Reports what the worker is doing (each tool_use as "Tool: detail", each text as "replying"). */
  onActivity?: (label: string) => void;
  /** The governor decided one tool call (spec §3.4), reported once per call from canUseTool: `allow`
   *  (the governor allowed it), `deny` (refused outright), `auto` (a trusted project auto-approved an
   *  escalation) or `escalate` (sent to the operator — their answer is recorded as the approval line).
   *  `label` is the activity label (`activityLabel`), never the full input. Calls the SDK allows
   *  without asking canUseTool are not seen here. Claude only. */
  onToolVerdict?: (tool: string, label: string, verdict: "allow" | "auto" | "escalate" | "deny") => void;
  /** Liveness pulse: fires on EVERY streamed SDK event (partial deltas, tool_use, tool_result,
   *  system, result), regardless of whether it produces an operator message. The dispatch stall
   *  monitor bumps its last-activity clock here so a worker mid-generation (e.g. writing a huge
   *  file — one long turn with no completed message) is never counted as silent (BUG 1). */
  onHeartbeat?: (progress?: boolean) => void;
  /** Reports the context window the SDK gives for each model at a result (ADR-0013), keyed by the
   *  canonical model id — the id the transcript names. The engine wires it to the ledger. */
  onContextWindow?: (model: string, tokens: number, sessionId?: string) => void;
  /** Group the synchronous window facts and activity events for one result.
   *  No other callbacks, SDK work or spend booking run inside this boundary. */
  withWindowBatch?: (record: () => void) => void;
  /** Fires at each SDK "result" message (turn boundary) with that turn's result. A single-brief
   *  caller (dispatch) uses this to detect completion — the stream itself stays open. */
  onTurnComplete?: (result: RunResult) => void;
  /** Fires when the session is SETTLED — at rest with no background agent or task still running
   *  (ADR-0007). With the CLI's session-state events this is `session_state_changed: idle`, which
   *  the SDK sends only after its background-agent loop exits; a `result` while background work runs
   *  is a turn boundary, not the end of the brief. A CLI without those events (and Codex) is settled
   *  at every turn boundary. A single-brief caller (dispatch) closes the run here. */
  onSettled?: () => void;
  /** The Claude Stop hook (WCCA W1, spec §3.11): consulted when the model is about to stop its turn. A returned
   *  string blocks the stop and becomes the model's next instruction; undefined lets it stop. Claude only
   *  (Codex ignores it). A throw is treated as undefined. */
  onStop?: (i: { backgroundTasks: number; stopHookActive: boolean }) => Promise<string | undefined>;
  /** The Stop hook's timeout in seconds (spec: ceil(verify.totalTimeoutMs / 1000) + 60; no budget = the largest timer delay, `stopHookTimeoutS`). Default from the verify defaults. */
  stopHookTimeoutS?: number;
  /** Fires when the runner considers a turn over — the same moments its in-turn flag (`active()`)
   *  clears: a `result` (or the CLI's `idle`, when it sends session-state events), each Codex turn,
   *  and the end of the run. The pipeline answers every cause delivered during the turn here
   *  (spec §4.2). May fire with no turn open (the run's end); callers treat that as a no-op. */
  onTurnEnd?: () => void;
  /** The Claude SDK pulled the initial prompt. Independent of turn attribution
   *  because it may pull further messages while the first turn is still active. */
  onFirstInput?: () => void;
  /** A worker changed from between turns to active. This carries no attribution.
   * Eager input pulls and permission state changes during a turn do not fire it. */
  onTurnActive?: () => void;
  /** A turn started and consumed `consumed` queued inputs — reported only where the runner knows it:
   *  the Codex loop takes exactly one input per turn. The Claude SDK pulls queued input eagerly, so
   *  a Claude turn consumes everything delivered before its end and this never fires (spec §4.2). */
  onTurnStart?: (consumed: number) => void;
  /** The CLI's session state (`session_state_changed`): running / idle / requires_action. Internal
   *  plumbing for `active()` + `onSettled`; callers normally want `onSettled`. */
  onSessionState?: (state: string) => void;
  /** Raw stream facts for the context checkpoint watch (ADR-0021): each assistant message's model +
   *  usage, each tool call, and each tool result. Observers only — never change the run. */
  onUsage?: (model: string | undefined, usage: Record<string, number>, mainThread?: boolean) => void;
  /** `shellFolder`: the folder the call's shell was in (ADR-0092); the project folder when the CLI did not say. */
  onToolUse?: (id: string | undefined, name: string, input: unknown, shellFolder?: string, mainThread?: boolean) => void;
  onToolResult?: (id: string | undefined, isError: boolean, text?: string, mainThread?: boolean) => void;
  /** An SDK `task_*` system message (ADR-0058): the task the CLI runs a tool call as. */
  onTask?: (m: Record<string, unknown>) => void;
  /** Consulted by the governor hook BEFORE the governor: a returned reason DENIES the tool call with
   *  that reason (an armed context checkpoint, ADR-0021); undefined = no opinion. Claude only. */
  contextSteer?: (toolName: string, input: unknown, call?: { id?: string; shellFolder: string }) => string | undefined;
  /** Structured diagnostic events (session lifecycle). The engine wires this to ledger.recordEvent;
   *  a bare worker leaves it unset. NEVER carries message bodies — kinds + small metadata only. */
  onEvent?: (kind: string, data?: Record<string, unknown>) => void;
  /** True when this run has the `ask_operator` tool (an operator surface — the same firewall gate:
   *  the customer/ingress path leaves it unset). Then the native AskUserQuestion is redirected to
   *  ask_operator (ADR-0049); absent → the governor's plain-text steer. */
  askOperator?: boolean;
  /** The Claude PreCompact hook (W4, spec §3.3): the transcript is still whole when this runs, so a caller can copy it
   *  first. Awaited by the hook, bounded by `engineTimeouts().archiveHookMs`. A throw is swallowed; the compaction
   *  always goes on. Claude only. */
  onPreCompact?: (i: { sessionId: string; transcriptPath: string; trigger: "auto" | "manual" }) => Promise<void>;
  /** The CLI's `compact_boundary`: a compaction finished. Observer only. Claude only. */
  onCompacted?: (m: { sessionId: string; trigger: string; preTokens: number; postTokens?: number; durationMs?: number }) => void;
  /** The Claude SessionStart hook with source `compact`: text to add as `additionalContext` (spec §6.5). Claude only. */
  onSessionStartCompact?: (sessionId: string) => string | undefined;
}

/** Reasoning effort: "low" = minimal thinking / fastest responses … "max" = deepest. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/** Per-run dependencies/config: an injectable query (tests) and optional SDK options. */
export interface RunDeps {
  /** Trusted engine config for the finite native Codex project-index read capability (ADR-0168). */
  codebaseMemoryBin?: string;
  /** Drain engine-owned operations and refresh confined facts after the SDK ends, before final observation. */
  beforeInstructionEnd?: () => Promise<void>;
  /** Engine-owned sealed execution binding; never read from model tool arguments. */
  mainWorkspace?: MainWorkspaceRunContext;
  /** SDK native tool selection; the sealed main profile forces an empty list. Claude only. */
  tools?: string[];
  plugins?: SdkPluginConfig[];
  strictMcpConfig?: boolean;
  /** Confined instruction snapshots supply their memory location without private-repository Git. */
  instructionMemoryDir?: string | false;
  /** Trusted explicit/classified size, never the workflow's legacy fallback to big. */
  orderSize?: "quick" | "standard" | "big";
  /** Claude capability selected by worker policy; only an explicit big order may use 1M. */
  contextTokens?: 200000 | 1000000;
  /** Claude authentication captured for this run; absent uses the engine's selected mode. */
  claudeAuth?: ClaudeAuthCfg;
  /** Worker SDK/provider to use. Default "subscription" = Claude Agent SDK; "codex" = Codex SDK. */
  provider?: Provider;
  /** Original engine-owned SDK request, retained across an early capability selection. */
  requestedProvider?: Provider;
  /** Claude-compatible model/environment saved before a requested Codex profile is filtered. */
  governedFallback?: { model?: string; env?: Record<string, string> };
  /** What the run is for, and where its spend is booked (W4, ADR-0090). Engine-side only — never sent to the SDK.
   *  Absent: the boot sink (`spendSink()`) and the `unlabelled` labels. */
  spend?: { labels: SpendLabels; sink?: SpendSink };
  /** The rules as a system-prompt append (spec §5.3). Absent: today's preset object, byte for byte. Claude only. */
  systemPrompt?: { append: string; excludeDynamicSections: boolean };
  /** Helper-agent prompt-cache lifetime (SDK setting `subagentPromptCacheTtl`). Absent: not sent. */
  subagentCacheTtl?: "5m" | "1h";
  /** Plan P2 2.2 (ADR-0122): this big order was flagged "1M for this order" at launch (profileDeps keeps it only when the
   *  knob is on). The absolute token checkpoint does not apply to it. */
  longContext?: boolean;
  /** Plan P2 2.5: true = a risk rule fired before launch; false = none fired; absent = unknown (today's planner effort). */
  plannerRisk?: boolean;
  /** Plan v2 M.1: the advisor model passed in the run's flag settings (outranks the user setting). Absent = nothing passed. */
  advisorModel?: string;
  /** Plan v2 M.1: the advisor calls the brief allows; the runner records an `advisor_call` event per call and marks the ones
   *  over this count. The SDK has no cap, so this is a count, not a block. */
  advisorMaxCalls?: number;
  /** Cap on helper agents at once (env `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`): 0 = no limit; absent = the CLI's own. */
  maxConcurrentSubagents?: number;
  /** The SDK's `taskBudget: { total }` in tokens (> 0). Claude only; Codex drops it with a compatibility warning. */
  taskBudgetTokens?: number;
  /** The `workers.<path>` this run's profile came from (set by `profileDeps`); names the knob in the budget-stop line. */
  workerPath?: string;
  /** Sets `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1` (only on archived paths, spec §6.4). */
  transcriptGc?: boolean;
  query?: QueryFn;
  /** Injectable Codex client factory for tests; default constructs `new Codex(...)`. */
  codexFactory?: CodexFactory;
  /** Resume a prior SDK session id (idle-close → resume). */
  resume?: string;
  /** With `resume`: fork that session — the run answers from its history under a NEW session id and
   *  the parent never sees it (SDK `forkSession`; docs/sdk-notes.md). Consult runs only (ADR-0050). */
  forkSession?: boolean;
  /** Reasoning effort for this session (the chief-of-staff runs "low" for fast routing). */
  effort?: EffortLevel;
  /** Extra in-process MCP servers/tools (e.g. the default project's `dispatch` tool). Claude-only;
   *  Codex records a compatibility warning because its SDK wrapper doesn't accept this shape. */
  mcpServers?: Record<string, unknown>;
  /** Tools the worker must NOT use (e.g. read-only judge runs deny Write/Edit/Bash). Codex maps
   *  the standard read-only deny-list to sandboxMode:"read-only"; arbitrary deny-lists warn. */
  disallowedTools?: string[];
  /** Plan P2 2.3: the governor refuses a `fork` helper on this run (config `subagents.denyForks`). Claude only. */
  denyForks?: boolean;
  /** ADR-0121: a research-kind order may use WebFetch without a card (its links are checked by the engine). Claude only. */
  webFetch?: boolean;
  /** ADR-0121: a browser-kind order: browser reads are allowed; publish, pay and send ask the operator (governor). */
  browserTask?: boolean;
  /** Plan P2 2.1: hint on every Nth `sleep` poll in a row (config `briefs.sleepPollHintAfter` with `waitRule: "per-provider"`). Claude only. */
  sleepPollHintAfter?: number;
  /** SDK model override for this run. Resolved through the SDK table: Claude tier aliases
   *  ("haiku" | "sonnet" | "opus") stay Claude aliases on subscription and become Codex effort
   *  tiers on Codex. Unset = inherit. */
  model?: string;
  /** Skills visible to a Claude worker: "all" or an explicit allowlist ([] = none). Unset = "all". */
  skills?: "all" | string[];
  /** Claude SDK cap on agentic turns for one run. Unset = uncapped. */
  maxTurns?: number;
  /** Which settings the run loads (default `["user", "project"]`). `[]` for an inert one-shot (ADR-0059: the
   *  todo summary) — no user-scope MCP servers, plugins or project config are started for it. */
  settingSources?: Array<"user" | "project" | "local">;
  /** Named Claude subagents for an opt-in, lead-orchestrated team run (SDK `agents`). Each is a
   *  governed subagent whose tool calls re-enter this session's `canUseTool`, so the path-fence
   *  still holds for their writes (verified — spike/agent-team-spike-findings.md). Unset = a normal
   *  single worker (default; behaviour byte-for-byte unchanged). */
  agents?: Record<string, AgentDefinition>;
  /** Extra env for the spawned worker, merged over process.env after SDK-specific filtering. */
  env?: Record<string, string>;
  /** Removes engine-held keys from the worker env (ADR-0050 §7). Absent = the daemon's default. */
  envScrub?: EnvScrubOptions;
  /** Worker shell timeouts (config `workerShell`), ms; 0 = no limit. Absent = no limit. */
  workerShell?: { defaultTimeoutMs: number; maxTimeoutMs: number; bgWaitCeilingMs?: number; turnIdleGraceMs?: number };
  /** Model-facing tool output policy; preserves full private artifacts before bounded replacement. */
  workerToolOutput?: WorkerToolOutputCfg;
  /** `governor.outOfFolderWrites` for this run (ADR-0012). Engine-side only — never sent to the
   *  SDK. Absent = "ask"; a customer-sourced order is always "ask". */
  outOfFolderWrites?: OutOfFolderWrites;
  /** A customer run (ADR-0093): the SDK gets `permissions.blockWritesOutsideWorkingDirectories`, so the CLI
   *  itself refuses file-tool writes outside the folder and to Claude settings files. */
  blockOutsideWrites?: boolean;
  /** A customer run (ADR-0093): the SDK `sandbox` option (shell commands in the OS sandbox). Absent for operator runs. */
  sandbox?: Record<string, unknown>;
  /** The project fence (ADR-0031): set by profileDeps for dispatch and loop workers. Engine-side only. */
  projectFence?: ProjectFence;
  /** A side-lane run (ADR-0057): the governor denies what its kind may not do. Engine-side only. */
  lane?: SessionLane;
  /** The cause gate of a bug-flow run (ADR-0086). Engine-side only — never sent to the SDK. */
  causeGate?: CauseGateCtx;
  /** Instruction and memory files on an unattended path (ADR-0094): `null` = an operator path (no guard);
   *  `undefined` = take the launch path's default (profileDeps). Engine-side only. */
  instructionFiles?: InstructionGuard | null;
  /** Instruction files the operator approved during this run; the check does not report them. The run makes one if absent. */
  approvedInstructions?: Set<string>;
  /** Test seam: the file system the instruction check reads. */
  instructionFs?: SnapshotFs;
  /** Ends a single-shot run from outside (`runOrder` only): the Claude SDK's `abortController`
   *  option, the Codex turn's `signal`. Engine-side; consult runs abort on stall (ADR-0050). */
  abortController?: AbortController;
  /** Codex SDK controls. These are ignored by the Claude adapter. */
  codexSandboxMode?: CodexSandboxMode;
  codexApprovalPolicy?: CodexApprovalMode;
  codexSkipGitRepoCheck?: boolean;
  codexNetworkAccessEnabled?: boolean;
  /** Named project opt-in to exact hosts through Codex managed networking; independent of Docker. */
  codexNetworkDomains?: string[];
  /** Sticky customer/tainted provenance, including a handoff whose new order source is Neo. */
  restrictedWorkerNetwork?: boolean;
  codexWebSearchMode?: CodexWebSearchMode;
  /** Native Codex planner role for this project worker; absent on company and restricted paths. */
  codexPlanner?: { model: string; effort: CodexReasoningEffort; instructions: string };
  /** Native role overrides, created and removed with one Codex CLI process. */
  codexPlannerConfig?: NonNullable<CodexOptions["config"]>;
  /** Named-project local Docker override; false retains managed networking/no Docker grant.
   * Absence selects the configured own-work candidate only on eligible turns (ADR-0169). */
  codexDockerSocket?: string | false;
  /** Monotone engine-selected denial, including replay/private/status-broker lineage. */
  codexOwnWorkDenied?: boolean;
  /** Turn-derived local Docker routing, reapplied after credential/environment scrubbing. */
  codexDockerEnv?: { DOCKER_HOST: string; DOCKER_CONTEXT: "" };
  /** Test seam around the turn-scoped Git/Docker capability (ADR-0074). */
  codexWorkspaceFactory?: (folder: string, dockerSocket?: string, networkDomains?: readonly string[], options?: CodexWorkspaceOptions) => Promise<CodexWorkspace>;
  /** Internal native Codex permission-profile overlay for one CLI process. */
  codexWorkspaceConfig?: NonNullable<CodexOptions["config"]>;
  /** Suppresses `--sandbox workspace-write`: the native profile extends workspace permissions. */
  codexWorkspaceProfile?: boolean;
  /** Internal per-turn launcher that adds `codex exec --ignore-user-config`. */
  codexPathOverride?: string;
}

/** Why an API call failed, as the SDK reports it (SDKAssistantMessageError). "rate_limit" and
 *  "overloaded" are the server-side throttles that produce the operator-visible
 *  "API Error: Server is temporarily limiting requests" line. */
export type ApiErrorKind =
  | "rate_limit"
  | "overloaded"
  | "server_error"
  | "authentication_failed"
  | "oauth_org_not_allowed"
  | "account_on_hold"
  | "verification_required"
  | "cloud_credential_error"
  | "billing_error"
  | "invalid_request"
  | "model_not_found"
  | "max_output_tokens"
  | "unknown";

/** Map the result's HTTP status to an error kind, for when no assistant error field arrived. */
function apiErrorFromStatus(status: number | null | undefined): ApiErrorKind | undefined {
  if (status === 429) return "rate_limit";
  if (status === 529) return "overloaded";
  if (status === 401 || status === 403) return "authentication_failed";
  if (typeof status === "number" && status >= 500) return "server_error";
  return undefined;
}

function apiErrorFromMessage(message: string): ApiErrorKind | undefined {
  const lower = message.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("rate limited") || lower.includes("temporarily limiting requests") || lower.includes("429")) {
    return "rate_limit";
  }
  if (lower.includes("overloaded") || lower.includes("529")) return "overloaded";
  if (lower.includes("401") || lower.includes("403") || lower.includes("authentication")) return "authentication_failed";
  if (lower.includes("billing")) return "billing_error";
  if (lower.includes("invalid request")) return "invalid_request";
  if (lower.includes("model") && lower.includes("not found")) return "model_not_found";
  if (lower.includes("max output")) return "max_output_tokens";
  return undefined;
}

/** The SDK refusing a `resume` id it has no conversation for. NOT an API failure — nothing was
 *  sent to Anthropic (0 turns, $0, no HTTP status) — so it must never be reported as one, and it
 *  clears by starting fresh rather than by waiting. Seen whenever the id belongs to another SDK
 *  (a Codex thread id after `/sdk claude`) or its transcript was pruned/deleted. */
const RESUME_MISSING_RE = /no conversation found with session id/i;

/** The failure text the SDK reports out-of-band: an is_error result carries `errors[]` and no
 *  `result` string, so without this the summary is empty and the cause is invisible. */
function resultErrorText(msg: SdkMessage): string {
  const errors = msg.errors;
  if (!Array.isArray(errors)) return "";
  return errors.filter((e): e is string => typeof e === "string" && e.trim() !== "").join("; ");
}

export interface RunResult {
  /** The stop that was requested for this run (ADR-0167). Set only from `interrupt(stop)`; `ok` is unchanged. */
  stopped?: RunStop;
  /** Final engine facts could not be refreshed. This is not a provider/API failure. */
  instructionObservation?: "unavailable";
  /** The Claude billing mode actually captured for this run. */
  claudeBilling?: ClaudeBillingMode;
  /** The SDK that actually executed this run, including a governed capability fallback. */
  provider?: Provider;
  ok: boolean;
  /** SDK session id, for resume/fork. */
  sessionId: string;
  summary: string;
  costUsd: number;
  /** Set when the turn ended on an API failure rather than the worker finishing. The SDK reports
   *  this as subtype:"success" WITH is_error:true, so reading the subtype alone recorded a
   *  throttled turn as done and silently dropped the brief. */
  apiError?: ApiErrorKind;
  /** The resume id was rejected as unknown by this SDK (see RESUME_MISSING_RE). The engine retries
   *  once from scratch; the flag stays on the result so callers never treat it as an API failure. */
  resumeMissing?: boolean;
  /** Another writer owns this saved Codex thread. Never retry as an API outage or start fresh. */
  sessionConflict?: boolean;
  /** The run's OWN spend (ADR-0090): the sum of what its entries booked, not the session's cumulative total.
   *  Absent when nothing was booked or computed. */
  tokens?: RunTokens;
  /** Tools the governor or a rule refused during the run (names only, never inputs). Claude only. */
  permissionDenials?: Array<{ tool: string }>;
  /** The first main-thread call of the query (fresh or resumed): its input side and model (W4 §4.2). */
  firstCall?: TallySpan["firstCall"];
  /** The rule of the run's first spend entry (ADR-0090). */
  spendRule?: SpendRule;
}

/** Token counts for a run. The metric the plan reports in (W0.7) — never dollars. */
export interface RunTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/** Add two token totals; either side may be absent. */
export function addTokens(a: RunTokens | undefined, b: RunTokens | undefined): RunTokens | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreation: a.cacheCreation + b.cacheCreation,
  };
}

/** One number for a token total: input + output + cache read + cache creation (W1 spec §6.9). Every
 *  token metric (verify-metrics, the metrics snapshot) uses this sum. Absent = 0. */
export function totalTokens(t: RunTokens | undefined): number {
  return t ? t.input + t.output + t.cacheRead + t.cacheCreation : 0;
}

/** The default gap between two `rate_limit_sample` events of one window type, when nothing changed. */
export const rateLimitSampleEveryMs = 15 * 60_000;
let sampleEveryMs = rateLimitSampleEveryMs;
/** The daemon sets `spend.rateLimitSampleEveryMs` once at boot (like `setEngineTimeouts`). */
export function setRateLimitSampleEveryMs(ms: number): void {
  sampleEveryMs = Number.isFinite(ms) && ms >= 1 ? Math.min(Math.floor(ms), MAX_TIMER_MS) : rateLimitSampleEveryMs;
}
export function getRateLimitSampleEveryMs(): number {
  return sampleEveryMs;
}
const lastRateLimitSample = new Map<string, { at: number; status?: string; resetsAt?: number }>();

/** True when this window type is due a sample: its status or `resetsAt` differs from the last sample, or `everyMs`
 *  has passed. Records the sample when it is due. A bare type string has no status to compare (interval only). */
export function takeRateLimitSample(info: RateLimitInfo | string, now: number, everyMs: number = sampleEveryMs): boolean {
  const i: RateLimitInfo = typeof info === "string" ? { rateLimitType: info } : info;
  const type = i.rateLimitType ?? "unknown";
  const last = lastRateLimitSample.get(type);
  const changed = !!last && (last.status !== i.status || last.resetsAt !== i.resetsAt);
  if (last && !changed && now - last.at < everyMs) return false;
  lastRateLimitSample.set(type, { at: now, status: i.status, resetsAt: i.resetsAt });
  return true;
}

/** Test seam: forget the sample times. */
export function resetRateLimitSamples(): void {
  lastRateLimitSample.clear();
}

/** The live context window of a session (W4, spec §3.6): what `getContextUsage` says, reduced to the fields the engine reads. */
export type { LiveContext } from "./context-meter";
import type { LiveContext } from "./context-meter";

/** Map the SDK's `getContextUsage` answer to a `LiveContext`; undefined for a shape that does not fit. Categories are
 *  keyed by `id`, for `kind: "used"` rows (the deferred and free rows are not in the window). */
function toLiveContext(raw: unknown): LiveContext | undefined {
  const r = raw as { totalTokens?: unknown; maxTokens?: unknown; percentage?: unknown; model?: unknown; categories?: unknown } | null;
  if (!r || typeof r.totalTokens !== "number" || typeof r.maxTokens !== "number" || typeof r.percentage !== "number" || typeof r.model !== "string") return undefined;
  const categories: Partial<Record<string, number>> = {};
  if (Array.isArray(r.categories)) {
    for (const c of r.categories as Array<{ id?: unknown; tokens?: unknown; kind?: unknown }>) {
      if (c?.kind === "used" && typeof c.id === "string" && typeof c.tokens === "number") categories[c.id] = c.tokens;
    }
  }
  return { totalTokens: r.totalTokens, maxTokens: r.maxTokens, percentage: r.percentage, model: r.model, categories };
}

/** A live, long-running session: push follow-ups, interrupt, await the final result. */
export interface SessionRun extends SessionControl {
  /** Resolves when the session ends (interrupt / idle-close / worker completion). */
  done: Promise<RunResult>;
  /** Follow-ups waiting behind the in-flight turn. */
  queued(): number;
  /** True while a turn is being processed right now (false when the session is idle between turns). */
  active(): boolean;
  /** Graceful close: end the input channel WITHOUT interrupting the SDK — the stream drains and
   *  `done` resolves with the last turn's result. The session stays resumable. */
  close(): void;
  /** True once close() or interrupt() ended the input channel — a follow-up now would be dropped. */
  closed(): boolean;
  /** The session's live context (Claude only), bounded by `engineTimeouts().contextUsageMs`. Undefined on any error,
   *  a timeout, a closed session or a CLI without the call. */
  contextUsage?(): Promise<LiveContext | undefined>;
}

/** Env switch that makes the CLI emit `session_state_changed` (it is off by default). Its `idle` is
 *  the SDK's documented "authoritative turn-over signal" — see RunHandlers.onSettled. */
export const SESSION_STATE_EVENTS_ENV = "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS";
/** Set in every worker's environment (resolvedRunDeps). */
export const WORKER_ENV = { NEO_WORKER: "1" } as const;
/** Settings every worker runs with, at the SDK's flag layer (it outranks user and project settings).
 *  The operator's user plugins include the Telegram channel plugin, which long-polls the same bot as
 *  the daemon: two pollers make the bot answer 409 Conflict. Only that plugin goes off; every other
 *  user plugin and skill stays on (ADR-0064). */
export const WORKER_SETTINGS = { enabledPlugins: { "telegram@claude-plugins-official": false } } as const;
/** The settings a run passes to the SDK. A customer run (ADR-0093) also turns on the CLI's own write block:
 *  file-tool writes outside the working folder and to Claude settings files are refused by the CLI before
 *  any permission check (probe: docs/sdk-notes.md, "honoured: yes"). */
export function workerSettings(blockOutsideWrites: boolean, subagentCacheTtl?: "5m" | "1h"): Record<string, unknown> {
  const base: Record<string, unknown> = blockOutsideWrites
    ? { ...WORKER_SETTINGS, permissions: { blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true } } : { ...WORKER_SETTINGS };
  return subagentCacheTtl ? { ...base, subagentPromptCacheTtl: subagentCacheTtl } : base;
}

// Loosely-typed view of the SDK so the runner is testable with an injected fake.
type SdkMessage = { type: string; [k: string]: unknown };
// Shape matches the SDK's SDKUserMessage (sdk.d.ts): parent_tool_use_id is REQUIRED.
type SdkUserMessage = {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: string | null;
  /** CLI command-queue priority. "next" = attach at the next tool boundary of the running turn
   *  (steer mid-turn); "later" = wait for the turn to end (docs/sdk-notes.md, mid-turn priority). */
  priority?: "next" | "later";
};
type QueryObject = AsyncIterable<SdkMessage> & {
  interrupt?: () => Promise<void>;
  /** ADR-0058: the SDK's Ctrl+B for one call, and stop of a background task (docs/sdk-notes.md). */
  backgroundTasks?: (toolUseId?: string) => Promise<boolean>;
  stopTask?: (taskId: string) => Promise<void>;
  /** The live context window (SDK `getContextUsage`; docs/sdk-notes.md K.7). */
  getContextUsage?: (opts?: { detail?: "summary" | "full" }) => Promise<unknown>;
} & PlanUsageQuery;
type QueryFn = (args: {
  prompt: string | AsyncIterable<SdkUserMessage>;
  options: Record<string, unknown>;
}) => QueryObject;
type CodexStreamedTurn = { events: AsyncGenerator<CodexThreadEvent> };
type CodexThreadLike = {
  readonly id: string | null;
  runStreamed(input: string, turnOptions?: { signal?: AbortSignal }): Promise<CodexStreamedTurn>;
};
type CodexClientLike = {
  startThread(options?: CodexThreadOptions): CodexThreadLike;
  resumeThread(id: string, options?: CodexThreadOptions): CodexThreadLike;
};
export type CodexFactory = (options: CodexOptions) => CodexClientLike | Promise<CodexClientLike>;

function userMessage(text: string, priority?: SdkUserMessage["priority"]): SdkUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...(priority ? { priority } : {}) };
}

/** What the worker is told when it calls the native AskUserQuestion on an operator surface (ADR-0049):
 *  that tool cannot carry the context and recommendation a decision card needs, so the worker must
 *  raise it through ask_operator. Nothing is raised by the native call. */
export const NATIVE_ASK_STEER =
  "Not sent: AskUserQuestion cannot carry what the operator needs to decide. Raise this decision with the ask_operator tool instead, written for a non-technical reader: a plain title, a context (what is happening and why a choice is needed), 2–5 options each with a short label and an explanation of what happens if it is picked, and the recommended option with a one-line reason. One decision per call; then check-point and STOP.";

/** The one place a governor context is built, so the hook and canUseTool judge alike. Undefined fields are omitted. */
export function governorCtxFor(o: { folder: string; outOfFolderWrites: OutOfFolderWrites; projectFence?: ProjectFence; lane?: SessionLane; mcpSource?: string; causeGate?: CauseGateCtx; shellFolder?: string; instructionFiles?: InstructionGuard; mainWorkspace?: MainWorkspaceRunContext; denyForks?: boolean; webFetch?: boolean; browserTask?: boolean }): GovernorCtx {
  return {
    folder: o.folder,
    ...(o.mainWorkspace ? { mainWorkspace: o.mainWorkspace } : {}),
    outOfFolderWrites: o.outOfFolderWrites,
    ...(o.projectFence ? { projectFence: o.projectFence } : {}),
    ...(o.lane ? { lane: o.lane } : {}),
    ...(o.mcpSource ? { mcpSource: o.mcpSource } : {}),
    ...(o.causeGate ? { causeGate: o.causeGate } : {}),
    ...(o.shellFolder ? { shellFolder: o.shellFolder } : {}),
    ...(o.instructionFiles ? { instructionFiles: o.instructionFiles } : {}),
    ...(o.denyForks ? { denyForks: true } : {}),
    ...(o.webFetch ? { webFetch: true } : {}),
    ...(o.browserTask ? { browserTask: true } : {}),
  };
}

/** Per-query call facts the hook and canUseTool share (ADR-0092): where each call's shell stood. */
export interface CallGovernance {
  mainWorkspace?: MainWorkspaceRunContext;
  shells?: ShellFolderLog;
  /** A customer run (ADR-0093): the CLI refuses writes outside the working folder. */
  blockOutsideWrites?: boolean;
  /** A customer run (ADR-0093): the OS sandbox for its shell commands. */
  sandbox?: Record<string, unknown>;
  /** An autonomous path (ADR-0094): instruction-file writes are denied or asked. Absent = an operator path. */
  instructionFiles?: InstructionGuard;
  /** Instruction files the operator approved during this run (filled by canUseTool; read by the instruction check). */
  approvedInstructions?: Set<string>;
  /** W4: the system prompt append, the helper-agent cache lifetime and the task budget of this run. */
  systemPrompt?: RunDeps["systemPrompt"];
  subagentCacheTtl?: RunDeps["subagentCacheTtl"];
  taskBudgetTokens?: number;
  workerToolOutput?: WorkerToolOutputCfg;
  /** Plan P2 2.3: the governor refuses a `fork` helper on this run. */
  denyForks?: boolean;
  /** ADR-0121: WebFetch is allowed on this run (a research-kind order). */
  webFetch?: boolean;
  /** ADR-0121: the browser-task rule is on for this run (a browser-kind order). */
  browserTask?: boolean;
  /** Plan P2 2.1: the hint threshold for this run; `sdkOptions` makes one watch per query from it. */
  sleepPollHintAfter?: number;
  /** Plan P2 2.1: this query's sleep-poll watch (the hook adds its hint as context, never as a verdict). */
  sleepPolls?: SleepPollWatch;
  /** Plan P2 2.8: this query's read watch (`workerToolOutput.reads`); it answers allowed calls only. */
  readWatch?: ReadWatch;
}

// The governance hook: governor decides; risky tools escalate to the human. The allow
// decision MUST echo updatedInput (docs/sdk-notes.md) — a bare allow is a ZodError.
// Exported for direct unit testing of the fail-safe/self-heal contract (approval-resilience.test.ts).
export function buildCanUseTool(
  handlers: RunHandlers,
  folder: string,
  source: OrderSource,
  outOfFolderWrites: OutOfFolderWrites = "ask",
  projectFence?: ProjectFence,
  lane?: SessionLane,
  causeGate?: CauseGateCtx,
  more?: CallGovernance,
) {
  let unknownReported = false; // shell_folder_unknown: once per run
  // Customer work never gets the operator's standing write approval (ADR-0012).
  const writes: OutOfFolderWrites = source === "customer" ? "ask" : outOfFolderWrites;
  return async (tool: string, input: Record<string, unknown>, sdk?: { signal?: AbortSignal; mcpServer?: { name?: string; source?: string }; toolUseID?: string; agentID?: string }) => {
    const allowedInput = (approved: Record<string, unknown>) =>
      markedBash(tool, approved, sdk?.toolUseID)?.hookSpecificOutput.updatedInput ?? approved;
    // An observer: a throwing handler must never change the decision.
    const report = (verdict: "allow" | "auto" | "escalate" | "deny"): void => {
      try {
        handlers.onToolVerdict?.(tool, activityLabel(tool, input), verdict);
      } catch {
        /* observer only */
      }
    };
    // The whole decision path is wrapped so this callback can NEVER reject. A rejected canUseTool is
    // turned by the SDK into an ungoverned permission failure with no recovery — the worker surfaces
    // it as `Tool permission request failed: Error: …` and, because the callback keeps rejecting,
    // every subsequent risky tool fails identically (the "approval channel dead without recovery"
    // the operator saw when the escalation round-trip broke mid-session during MCP reconnect churn).
    // Any failure here — onEscalation rejecting on a closed stream, or an unexpected throw — FAILS
    // SAFE to a governed deny per default-escalate policy: never a thrown/hung callback, and never a
    // silent auto-approve (a broken channel must not open a hole). The wrapper holds no state across
    // calls, so the moment the channel is healthy again the next tool call escalates normally
    // (self-heal — a transient break can't permanently wedge tool approvals).
    try {
      // ADR-0049: the native structured-question tool cannot carry a decision card's context and
      // recommendation. Where ask_operator is attached, steer the worker to it; nothing is raised here.
      if (tool === "AskUserQuestion" && handlers.askOperator) {
        report("deny");
        return { behavior: "deny", message: NATIVE_ASK_STEER };
      }
      const mcpSource = sdk?.mcpServer?.source;
      const at = more?.shells?.of(sdk?.toolUseID, sdk?.agentID);
      if (tool === "Bash" && !at && more?.shells && !unknownReported) {
        unknownReported = true;
        handlers.onEvent?.("shell_folder_unknown", { tool });
      }
      const verdict = decide(tool, input, governorCtxFor({ folder, outOfFolderWrites: writes, projectFence, lane, mcpSource, causeGate, shellFolder: at, instructionFiles: more?.instructionFiles, mainWorkspace: more?.mainWorkspace, denyForks: more?.denyForks, webFetch: more?.webFetch, browserTask: more?.browserTask }));
      if ("allow" in verdict) {
        report("allow");
        return { behavior: "allow", updatedInput: allowedInput(verdict.updatedInput ?? input) };
      }
      // deny verdict — refuse outright (never escalate, never auto-approve); the message reaches
      // the worker as the tool result, steering it (e.g. AskUserQuestion → ask in plain text).
      if ("deny" in verdict) {
        report("deny");
        return { behavior: "deny", message: verdict.deny };
      }
      // escalate verdict — auto-approve if this project is trusted (read the thunk NOW, not at start).
      // Trust never lifts a fence escalation and never applies to customer work (ADR-0011).
      if (!verdict.fenced && source !== "customer" && handlers.autoApprove?.()) {
        report("auto");
        handlers.onAutoApprove?.(verdict.escalate);
        return { behavior: "allow", updatedInput: allowedInput(input) };
      }
      report("escalate");
      const decision = await handlers.onEscalation(verdict.escalate, sdk?.signal, { tool, input });
      if (decision === "allow") {
        // The operator approved an instruction-file write: the run's instruction check must not report it (ADR-0094).
        if (more?.instructionFiles && more.approvedInstructions) {
          for (const p of instructionTargets(tool, input, { folder, start: at ?? folder }, more.instructionFiles.cfg)) more.approvedInstructions.add(p);
        }
        return { behavior: "allow", updatedInput: allowedInput(input) };
      }
      return { behavior: "deny", message: `denied by Neo: ${verdict.escalate}` };
    } catch (err) {
      // The approval bridge itself failed (e.g. the operator/approval channel closed mid-escalation
      // — "Stream closed"). Fail safe: deny, and surface it so a genuinely dead channel is visible
      // in the event log; the next call re-attempts against a possibly-recovered channel.
      const reason = err instanceof Error ? err.message : String(err);
      handlers.onEvent?.("approval_error", { tool, error: reason });
      return {
        behavior: "deny",
        message: `denied by Neo: approval channel unavailable (${reason}); retry once it recovers`,
      };
    }
  };
}

/** The SDK hook result: no opinion, force the call into the permission flow (= canUseTool), or deny
 *  it outright (an armed context checkpoint only). */
type GovernorHookOutput = Record<string, never> | {
  hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision?: "ask" | "deny"; permissionDecisionReason?: string; updatedInput?: Record<string, unknown>; additionalContext?: string };
};

/** The hook output that marks a Bash call with its tool-use id (ADR-0058), else undefined. */
function markedBash(tool: string, input: unknown, toolUseId: string | undefined, output?: WorkerToolOutputCfg): { hookSpecificOutput: { hookEventName: "PreToolUse"; updatedInput: Record<string, unknown> } } | undefined {
  const i = input as Record<string, unknown> | undefined;
  if (tool !== "Bash" || typeof i?.command !== "string") return undefined;
  const prepared = output ? prepareTestCommand(i.command, output) : i.command;
  const command = markCommand(toolUseId, prepared);
  return command === i.command ? undefined : { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...i, command } } };
}

// The governor as an SDK PreToolUse hook. A settings allow rule (e.g. `Bash(git:*)` in a trusted
// project's .claude/settings.json) approves a tool BEFORE canUseTool runs, so canUseTool alone let
// `git push` skip the governor (proven live — spike/governor-bypass-probe.ts). Hooks run before the
// allow rules. The hook runs the SAME `decide()` and never resolves an escalation itself: any
// non-allow verdict becomes "ask", which forces the call into canUseTool (verified: "ask" reaches
// canUseTool even when an allow rule matches), so trust, AskUserQuestion and the fail-safe deny stay
// in one place. It is synchronous on purpose — the SDK FAILS OPEN when a hook throws (verified), and
// presumably on a hook timeout, so it never awaits the operator and any error also returns "ask".
// An allow verdict returns no opinion, so settings deny rules still apply.
//
// An armed context checkpoint (ADR-0021) speaks first, through `steer`: its reason DENIES the call,
// telling the worker to write its handoff note and end the turn. A throwing steer has no opinion.
export function buildGovernorHook(folder: string, outOfFolderWrites: OutOfFolderWrites = "ask", steer?: RunHandlers["contextSteer"], projectFence?: ProjectFence, lane?: SessionLane, causeGate?: CauseGateCtx, more?: CallGovernance) {
  return async (input: HookInput, toolUseId: string | undefined, _opts: { signal: AbortSignal }): Promise<GovernorHookOutput> => {
    if (input.hook_event_name !== "PreToolUse") return {};
    toolUseId ??= (input as { tool_use_id?: string }).tool_use_id;
    let at: string | undefined;
    try {
      at = more?.shells?.note(toolUseId, (input as { cwd?: unknown }).cwd, (input as { agent_id?: string }).agent_id);
    } catch {
      at = undefined;
    }
    let steered: string | undefined;
    try {
      steered = steer?.(input.tool_name, input.tool_input, { id: toolUseId, shellFolder: at ?? folder });
    } catch {
      steered = undefined;
    }
    if (steered) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: steered } };
    let reason: string;
    try {
      const mcpSource = (input as { mcp_server?: { source?: string } }).mcp_server?.source;
      const verdict = decide(input.tool_name, input.tool_input as Record<string, unknown>, governorCtxFor({ folder, outOfFolderWrites, projectFence, lane, mcpSource, causeGate, shellFolder: at, instructionFiles: more?.instructionFiles, mainWorkspace: more?.mainWorkspace, denyForks: more?.denyForks, webFetch: more?.webFetch, browserTask: more?.browserTask }));
      // ADR-0058: every host process of a Bash call carries its tool-use id, so /stop can find exactly that
      // call's processes. The hook's updatedInput applies even when a settings rule skips canUseTool.
      // Plan P2 2.1: count every main-thread call (an escalated one too resets the run of polls). Helpers are not
      // counted: the wake is proven for a main session only (docs/sdk-notes.md K.3). The hint never changes a verdict.
      let hint: string | undefined;
      try {
        if ((input as { agent_id?: string }).agent_id === undefined) hint = more?.sleepPolls?.onCall("main", input.tool_name, input.tool_input);
      } catch {
        hint = undefined;
      }
      if ("allow" in verdict) {
        // Plan P2 2.8: an allowed Read may be answered with an outline or "unchanged"; a shell search gets a hint.
        // The watch never throws (any error = no opinion) and never changes a governor deny or ask.
        const read = more?.readWatch?.onCall((input as { agent_id?: string }).agent_id ?? "main", input.tool_name, input.tool_input, (input as { cwd?: string }).cwd ?? at ?? folder, folder);
        if (read?.deny) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: read.deny } };
        if (read?.hint) hint = hint ? `${hint}\n${read.hint}` : read.hint;
        const marked = markedBash(input.tool_name, input.tool_input, toolUseId, more?.workerToolOutput);
        if (!hint) return marked ?? {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse", ...(marked ? { updatedInput: marked.hookSpecificOutput.updatedInput } : {}), additionalContext: hint } };
      }
      if (more?.mainWorkspace && "deny" in verdict) {
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.deny } };
      }
      reason = "deny" in verdict ? verdict.deny : verdict.escalate;
    } catch (err) {
      reason = `governor error: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (more?.mainWorkspace) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
    const marked = markedBash(input.tool_name, input.tool_input, toolUseId)?.hookSpecificOutput.updatedInput;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason, ...(marked ? { updatedInput: marked } : {}) } };
  };
}

/** The W4 per-run facts `sdkOptions` needs from the deps. */
function runExtras(d: RunDeps): Pick<CallGovernance, "systemPrompt" | "subagentCacheTtl" | "taskBudgetTokens" | "workerToolOutput" | "mainWorkspace" | "denyForks" | "webFetch" | "browserTask" | "sleepPollHintAfter"> {
  return {
    ...(d.denyForks ? { denyForks: true } : {}),
    ...(d.webFetch ? { webFetch: true } : {}),
    ...(d.browserTask ? { browserTask: true } : {}),
    ...(typeof d.sleepPollHintAfter === "number" && d.sleepPollHintAfter > 0 ? { sleepPollHintAfter: d.sleepPollHintAfter } : {}),
    ...(d.mainWorkspace ? { mainWorkspace: d.mainWorkspace } : {}),
    ...(d.systemPrompt ? { systemPrompt: d.systemPrompt } : {}),
    ...(d.workerToolOutput ? { workerToolOutput: d.workerToolOutput } : {}),
    ...(d.subagentCacheTtl ? { subagentCacheTtl: d.subagentCacheTtl } : {}),
    ...(typeof d.taskBudgetTokens === "number" && d.taskBudgetTokens > 0 ? { taskBudgetTokens: d.taskBudgetTokens } : {}),
  };
}

/** A Claude Code hook timeout in whole seconds for an engine limit in ms: rounded up; no limit = the largest timer delay. */
function hookTimeoutS(ms: number | undefined): number {
  return Math.ceil((limitMs(ms) ?? MAX_TIMER_MS) / 1000);
}

/** The PreCompact hook: awaits `onPreCompact` (the transcript is still whole), swallows every error, always lets the compaction go on. */
function buildPreCompactHook(onPreCompact: NonNullable<RunHandlers["onPreCompact"]>) {
  return async (input: { hook_event_name?: string; session_id?: string; transcript_path?: string; trigger?: string } | null): Promise<Record<string, unknown>> => {
    try {
      if (input?.hook_event_name !== "PreCompact" || typeof input.session_id !== "string" || typeof input.transcript_path !== "string") return {};
      await onPreCompact({ sessionId: input.session_id, transcriptPath: input.transcript_path, trigger: input.trigger === "auto" ? "auto" : "manual" });
    } catch {
      // an archive that fails must never stop a compaction
    }
    return {};
  };
}

/** The SessionStart hook: after a compaction (source `compact`) the handler's text goes back as `additionalContext`. */
function buildSessionStartHook(onSessionStartCompact: NonNullable<RunHandlers["onSessionStartCompact"]>) {
  return async (input: { hook_event_name?: string; source?: string; session_id?: string } | null): Promise<Record<string, unknown>> => {
    try {
      if (input?.hook_event_name !== "SessionStart" || input.source !== "compact" || typeof input.session_id !== "string") return {};
      const text = onSessionStartCompact(input.session_id);
      return typeof text === "string" && text !== "" ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } } : {};
    } catch {
      return {};
    }
  };
}

const DEFAULT_STOP_TIMEOUT_S = stopHookTimeoutS(DEFAULT_VERIFY_CFG.totalTimeoutMs);

/** The Stop hook: a string from `onStop` blocks the stop with that reason; anything else, and any throw, lets it stop. */
function buildStopHook(onStop: NonNullable<RunHandlers["onStop"]>) {
  return async (input: { hook_event_name?: string; stop_hook_active?: boolean; background_tasks?: unknown[] }): Promise<Record<string, unknown>> => {
    if (input.hook_event_name !== "Stop") return {};
    try {
      const reason = await onStop({
        backgroundTasks: Array.isArray(input.background_tasks) ? input.background_tasks.length : 0,
        stopHookActive: input.stop_hook_active === true,
      });
      return typeof reason === "string" && reason !== "" ? { decision: "block", reason } : {};
    } catch {
      return {};
    }
  };
}

/** Network policy is orthogonal to the supplied filesystem sandbox and tool governor. */
function claudeWorkerSandbox(order: Order, deps: RunDeps): Record<string, unknown> | undefined {
  const policy = effectiveWorkerNetwork(order, deps);
  const sandbox = deps.sandbox;
  if (policy === "restricted") return sandbox;
  const network = sandbox?.network && typeof sandbox.network === "object" && !Array.isArray(sandbox.network)
    ? sandbox.network as Record<string, unknown> : {};
  if (policy === "public") return { ...sandbox, network: { ...network, allowedDomains: ["*"] } };
  if (sandbox?.enabled !== true) throw new Error("Disabled worker networking requires an enabled Claude sandbox; refusing to start unsandboxed");
  const denied = Array.isArray(network.deniedDomains) ? network.deniedDomains : [];
  return { ...sandbox, failIfUnavailable: true, allowUnsandboxedCommands: false,
    network: { ...network, allowedDomains: [], strictAllowlist: true, deniedDomains: [...new Set([...denied, "*"])] } };
}

function sdkOptions(
  order: Order,
  handlers: RunHandlers,
  extra: Record<string, unknown> = {},
  outOfFolderWrites: OutOfFolderWrites = "ask",
  projectFence?: ProjectFence,
  lane?: SessionLane,
  causeGate?: CauseGateCtx,
  more?: CallGovernance,
): Record<string, unknown> {
  // The hook and canUseTool must judge alike, so the customer rule is applied once, here too.
  const writes: OutOfFolderWrites = order.source === "customer" ? "ask" : outOfFolderWrites;
  // Validate once per query. Keep this engine policy outside the SDK option object.
  const output = parseWorkerToolOutputCfg(more?.workerToolOutput);
  const governance = {
    ...more, workerToolOutput: output,
    ...(more?.sleepPollHintAfter && !more.sleepPolls ? { sleepPolls: createSleepPollWatch(more.sleepPollHintAfter) } : {}),
    ...(output.reads?.enabled && !more?.readWatch ? { readWatch: createReadWatch(output.reads) } : {}),
  };
  const readWatch = governance.readWatch;
  // Plan P2 2.8: a compaction removes earlier Read results, so the read watch forgets them.
  const preCompact = [
    ...(handlers.onPreCompact ? [{ hooks: [buildPreCompactHook(handlers.onPreCompact)], timeout: hookTimeoutS(engineTimeouts().archiveHookMs) }] : []),
    ...(readWatch ? [{ hooks: [async () => { readWatch.reset(); return {}; }] }] : []),
  ];
  return {
    cwd: more?.mainWorkspace?.sdkCwd ?? order.folder,
    // "user" loads ~/.claude enabledPlugins (superpowers + workflow skills); "project" loads the folder's CLAUDE.md/.claude/.mcp.
    settingSources: ["user", "project"],
    // Explicitly enable every discovered skill. Omitting this leaves skills to ambient CLI
    // defaults (fragile across hosts); "all" makes superpowers + workflow skills always ready
    // for the worker, in any project folder. (SDK: the single switch to turn skills on.)
    skills: "all",
    systemPrompt: more?.systemPrompt
      ? { type: "preset", preset: "claude_code", append: more.systemPrompt.append, excludeDynamicSections: more.systemPrompt.excludeDynamicSections, snapshot: false }
      : { type: "preset", preset: "claude_code" },
    // Stream partial/streaming message events (SDKPartialAssistantMessage, type "stream_event")
    // during generation, so a single long turn keeps producing SDK events instead of going quiet
    // for minutes — that steady drip is what keeps the dispatch stall monitor alive (BUG 1).
    includePartialMessages: true,
    ...extra,
    // Governance goes LAST so no per-run field can replace it. permissionMode is explicit: from SDK
    // 0.3.286 an unset mode can start the session in auto mode, which skips canUseTool.
    permissionMode: "default",
    // A worker never starts a second Telegram poller on the daemon's bot (ADR-0064).
    settings: { ...workerSettings(more?.blockOutsideWrites === true, more?.subagentCacheTtl), ...(extra.settings as Record<string, unknown> | undefined), ...(output.enabled ? { bashOutputMaxChars: output.maxChars } : {}) },
    ...(typeof more?.taskBudgetTokens === "number" && more.taskBudgetTokens > 0 ? { taskBudget: { total: more.taskBudgetTokens } } : {}),
    ...(more?.sandbox ? { sandbox: more.sandbox } : {}),
    canUseTool: buildCanUseTool(handlers, order.folder, order.source, writes, projectFence, lane, causeGate, governance),
    // No matcher: the hook sees every tool, including subagent (team) and MCP tool calls — so the
    // project fence (ADR-0031) holds for a worker's helper agents too.
    hooks: {
      PreToolUse: [{ hooks: [buildGovernorHook(order.folder, writes, handlers.contextSteer, projectFence, lane, causeGate, governance)] }],
      ...(output.enabled ? { PostToolUse: [{ matcher: "^(Bash|PowerShell|mcp__[^_].*__.+)$", hooks: [createWorkerToolOutputHook(output, more?.mainWorkspace ? mainWorkspaceOutputOptions(more.mainWorkspace) : { cwd: order.folder })] }] } : {}),
      ...(preCompact.length ? { PreCompact: preCompact } : {}),
      ...(handlers.onSessionStartCompact ? { SessionStart: [{ hooks: [buildSessionStartHook(handlers.onSessionStartCompact)] }] } : {}),
      ...(handlers.onStop ? { Stop: [{ hooks: [buildStopHook(handlers.onStop)], timeout: handlers.stopHookTimeoutS ?? DEFAULT_STOP_TIMEOUT_S }] } : {}),
    },
  };
}

/** The handlers with the stream observers told each call's shell folder, and the record dropped on the result. */
function withShellFolders(handlers: RunHandlers, shells: ShellFolderLog, projectFolder: string): RunHandlers {
  return {
    ...handlers,
    onToolUse: (id, name, input, _shellFolder, mainThread) => handlers.onToolUse?.(id, name, input, shells.of(id) ?? projectFolder, mainThread),
    onToolResult: (id, isError, text, mainThread) => {
      handlers.onToolResult?.(id, isError, text, mainThread);
      shells.drop(id);
    },
  };
}

/** Run an observer callback; an observer's throw never breaks the stream. */
function observe(fn: () => void): void {
  try {
    fn();
  } catch {
    // observers only
  }
}

/** At most three content-free observations on the initial turn of each SDK launch.
 * The ledger stamps arrival time. A tool request says nothing about approval or execution. */
function startupObserver(handlers: RunHandlers) {
  if (!handlers.onEvent) return;
  const seen = new Set<string>();
  return (phase: "ready" | "text" | "tool") => {
    if (seen.has(phase)) return;
    seen.add(phase);
    observe(() => handlers.onEvent?.("worker_startup", { phase }));
  };
}

/** Queue to SDK handoff. Claude can drain inputs ahead of a tool boundary, whereas a
 * Codex input waits for its own turn. Never attach timing data to the SDK payload. */
function followupTiming(handlers: RunHandlers, priority: "next" | "later" | "turn", queuedAt: number) {
  const waitMs = Math.round(performance.now() - queuedAt);
  observe(() => handlers.onEvent?.("worker_followup", { provider: priority === "turn" ? "codex" : "claude", priority, waitMs }));
}

/** ADR-0113 §4: after a result of a Claude run on subscription auth, at most once per `usage.plan.everyMs` engine-wide,
 *  read the plan windows without awaiting the stream (probe P3: the call must start before the query closes). Each
 *  window is one `rate_limit_sample` (`via: "usage"`) and one `onRateLimit`. API-key auth never reads. */
function readPlanAfterResult(queryObj: QueryObject, handlers: RunHandlers, deps: RunDeps): void {
  if (deps.claudeAuth?.mode !== "subscription") return;
  const now = Date.now();
  if (!claimPlanUsage(now)) return;
  void readPlanUsage(queryObj, planUsageTimeoutMs()).then((windows) => {
    for (const w of windows ?? []) {
      const sample = { type: w.type, utilization: w.utilization, resetsAt: w.resetsAt, status: null, via: "usage" as const };
      const toLedger = rateLimitSampleSink();
      observe(() => (toLedger ? toLedger(sample) : handlers.onEvent?.("rate_limit_sample", sample)));
      observe(() => handlers.onRateLimit?.({
        rateLimitType: w.type, sampledAt: now,
        ...(w.overageEnabled !== undefined ? { overageEnabled: w.overageEnabled } : {}),
        ...(w.utilization !== null ? { utilization: w.utilization } : {}), ...(w.resetsAt !== null ? { resetsAt: w.resetsAt } : {}),
      }));
    }
  }, () => undefined);
}

/** The CLI's refusal of a helper spawn over its concurrency cap (verified, docs/sdk-notes.md). */
export const SUBAGENT_REFUSED_PREFIX = "Concurrent subagent limit reached";
/** The tools whose spawn the CLI can refuse. */
const HELPER_SPAWN_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** The labels of a run launched with none (spec §4.4 point 7). */
const UNLABELLED: SpendLabels = { source: "unlabelled", workClass: "background" };
/** One `spend_unlabelled` event per (source, local day): the keys already recorded in this process. */
const unlabelledNoted = new Set<string>();
export function resetSpendUnlabelledNotes(): void {
  unlabelledNoted.clear();
}

/** The text of a tool_result's content (a string, or an array of text blocks). */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("");
}

/** One run's spend accounting (W4 §4.4, ADR-0090): books one entry per Claude result, Codex turn or partial span,
 *  and keeps the run's own spend. Never throws: a sink that throws is reported once and the delta is computed here. */
interface SpendRun {
  tally: StreamTally;
  /** A Claude `result`: its reading (undefined when `modelUsage` was unusable) and the streamed span since the last one. */
  result(sessionId: string, reading: Reading | undefined): void;
  /** A Codex `turn.completed`. */
  turn(sessionId: string, usage: unknown): void;
  /** Streamed usage that no result closed (an interrupt, a crash, or messages after the last result). */
  flushPartial(sessionId: string): void;
  tokens(): RunTokens | undefined;
  costUsd(): number | undefined;
  /** The optional RunResult fields; only those with a value. */
  fields(): Pick<RunResult, "tokens" | "firstCall" | "spendRule">;
}

function createSpendRun(provider: "claude" | "codex", deps: RunDeps, handlers: RunHandlers): SpendRun {
  const sink = deps.spend?.sink ?? spendSink();
  const labels = deps.spend?.labels ?? UNLABELLED;
  const runKey = randomUUID();
  const tally = createStreamTally();
  let seq = 0;
  let previous: Reading | undefined;
  let own: Reading | undefined;
  let firstCall: TallySpan["firstCall"];
  let spendRule: SpendRule | undefined;
  let faultReported = false;

  const noteUnlabelled = (at: number): void => {
    if (deps.spend) return;
    const key = `${labels.source}|${dayKey(at)}`;
    if (unlabelledNoted.has(key)) return;
    unlabelledNoted.add(key);
    observe(() => handlers.onEvent?.("spend_unlabelled", { source: labels.source, day: dayKey(at) }));
  };

  const book = (sessionId: string, reading: Reading | undefined, span: TallySpan, completed = false): void => {
    seq++;
    const first = seq === 1;
    const prev = first ? undefined : previous;
    if (span.firstCall && !firstCall) firstCall = span.firstCall;
    const compute = (): Delta =>
      reading
        ? spendDelta({ provider, reading, streamed: span.streamed, first, resumed: !!deps.resume, previous: prev })
        : partialDelta(prev, span.streamed, completed);
    let delta: Delta;
    if (sink) {
      const at = Date.now();
      noteUnlabelled(at);
      try {
        delta = sink.book({
          provider, sessionId, runKey, seq, at, span, first, labels,
          ...(deps.resume ? { resumedFrom: deps.resume } : {}),
          ...(reading ? { reading } : {}),
          ...(completed ? { completed } : {}),
          ...(prev ? { previous: prev } : {}),
        });
      } catch (err) {
        if (!faultReported) {
          faultReported = true;
          observe(() => handlers.onEvent?.("spend_sink_error", { error: err instanceof Error ? err.message : String(err) }));
        }
        delta = compute();
      }
    } else {
      delta = compute();
    }
    own = sumReadings(own, delta.spent);
    previous = delta.booked;
    spendRule ??= delta.rule;
  };

  const tokens = (): RunTokens | undefined =>
    own ? { input: own.input, output: own.output, cacheRead: own.cacheRead, cacheCreation: own.cacheCreation } : undefined;

  return {
    tally,
    result(sessionId, reading) {
      const span = tally.take();
      if (reading) book(sessionId, reading, span);
      // A result with no usable modelUsage still closes a span that was streamed: book it as a partial (review 19).
      else if (span.apiCalls + span.subagentCalls > 0) book(sessionId, undefined, span, true);
      else if (span.firstCall && !firstCall) firstCall = span.firstCall;
    },
    turn(sessionId, usage) {
      const reading = codexReading(usage);
      if (reading) book(sessionId, reading, { streamed: reading, apiCalls: 0, subagentCalls: 0 });
    },
    flushPartial(sessionId) {
      if (tally.pending()) book(sessionId, undefined, tally.take());
    },
    tokens,
    costUsd: () => own?.costUsd,
    fields() {
      const t = tokens();
      return { ...(t ? { tokens: t } : {}), ...(firstCall ? { firstCall } : {}), ...(spendRule ? { spendRule } : {}) };
    },
  };
}

// Drain the SDK message stream into a RunResult, forwarding assistant text to the channel.
async function consumeStream(queryObj: QueryObject, handlers: RunHandlers, deps: RunDeps = {}): Promise<RunResult> {
  let ok = false;
  let sessionId = "";
  let summary = "";
  let costUsd = 0;
  let apiError: ApiErrorKind | undefined; // set by the assistant fallback message / the result's status
  let advisorCalls = 0; // plan v2 M.1: server-side advisor calls seen in this query
  let lastApiError: ApiErrorKind | undefined; // the error of the LAST turn only (for the final return)
  let resumeMissing = false; // the SDK rejected our resume id — recoverable by starting fresh
  const toolShortById = new Map<string, string>(); // tool_use id -> short name, to gate its later result
  // modelUsage on a Claude result is CUMULATIVE for this query() (SDK: "read the latest result rather than
  // summing"), like total_cost_usd. Each result is booked as a delta (ADR-0090); the run's own spend is the sum.
  const spend = createSpendRun("claude", deps, handlers);
  let permissionDenials: Array<{ tool: string }> | undefined;
  let launchReported = false;
  let startup = startupObserver(handlers);

  try {
    for await (const msg of queryObj) {
      // Liveness first: ANY streamed event proves the worker is alive and producing — reset the
      // stall clock before dispatching on type, so a long single generation (partial deltas only,
      // no completed turn) or a long tool execution never reads as silence (BUG 1).
      // `tool_progress` proves the process is alive, not that the worker moves on (ADR-0167).
      handlers.onHeartbeat?.(msg.type !== "tool_progress");
      if (typeof msg.session_id === "string") sessionId = msg.session_id;
      if (sessionId && !launchReported) {
        launchReported = true;
        const big = deps.orderSize === "big" && deps.contextTokens === 1000000;
        handlers.onEvent?.("worker_context_launch", { sdkSessionId: sessionId, provider: deps.provider ?? "subscription", model: deps.model, effort: deps.effort, orderSize: big ? "big" : "ordinary", contextTokens: big ? 1000000 : 200000 });
      }

      if (msg.type === "system" && msg.subtype === "init" && deps.claudeAuth && typeof msg.apiKeySource === "string") {
        try { assertClaudeAuthSource(deps.claudeAuth.mode, msg.apiKeySource); }
        catch (e) { try { await queryObj.interrupt?.(); } catch { /* preserve the mode mismatch */ } throw e; }
      }

      if (msg.type === "system" && msg.subtype === "init") startup?.("ready");
      if (msg.type === "assistant") {
        // The API-error fallback: the CLI gives up after its own retries and emits an assistant
        // message carrying the error kind. Remember it — the result that follows only has a status.
        if (typeof msg.error === "string") apiError = msg.error as ApiErrorKind;
        const message = msg.message as { id?: string; content?: unknown; usage?: Record<string, number>; model?: string } | undefined;
        const mainThread = typeof msg.parent_tool_use_id !== "string"; // the SDK sets it on helper frames
        const initial = mainThread && typeof msg.error !== "string" ? startup : undefined;
        if (message?.usage) {
          observe(() => spend.tally.add({ id: message.id, model: message.model, mainThread, usage: message.usage! }));
          observe(() => handlers.onUsage?.(message.model, message.usage!, mainThread));
        }
        const content = message?.content;
        if (Array.isArray(content)) {
          for (const b of content as Array<{ type?: string; text?: string; name?: string; input?: unknown; id?: string }>) {
            if (b?.type === "text" && b.text?.trim()) {
              initial?.("text");
              handlers.onActivity?.("replying");
              handlers.onMessage(b.text.trim(), "text");
            } else if (b?.type === "server_tool_use" && b.name === "advisor") {
              // Plan v2 M.1: a server-side advisor call (any thread: helpers inherit the advisor). Counted, never blocked.
              advisorCalls++;
              const over = typeof deps.advisorMaxCalls === "number" && advisorCalls > deps.advisorMaxCalls;
              observe(() => handlers.onEvent?.("advisor_call", { count: advisorCalls, ...(deps.advisorMaxCalls ? { max: deps.advisorMaxCalls } : {}), ...(over ? { overCap: true } : {}) }));
            } else if (b?.type === "tool_use" && typeof b.name === "string") {
              initial?.("tool");
              const name = b.name;
              observe(() => handlers.onToolUse?.(b.id, name, b.input, undefined, mainThread));
              const short = b.name.startsWith("mcp__") ? b.name.split("__").pop() ?? b.name : b.name;
              if (typeof b.id === "string") toolShortById.set(b.id, short);
              handlers.onActivity?.(activityLabel(name, b.input));
              const line = toolMilestone(b.name, b.input);
              if (line) handlers.onMessage(line, "tool");
            }
          }
        }
      } else if (msg.type === "user") {
        // tool_result blocks come back as a `user` message. Surface a concise output preview for the
        // meaningful tools (Bash/web/MCP/Task) so the operator sees the RESULT of a command, not just
        // the "🔧 Bash: …" milestone — navigation + boring writers stay quiet (RESULT_SILENT_TOOLS).
        const content = (msg.message as { content?: unknown } | undefined)?.content;
        if (Array.isArray(content)) {
          for (const b of content as Array<{ type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
            if (b?.type !== "tool_result") continue;
            observe(() => handlers.onToolResult?.(b.tool_use_id, b.is_error === true, typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""), typeof msg.parent_tool_use_id !== "string"));
            const short = b.tool_use_id ? toolShortById.get(b.tool_use_id) : undefined;
            if (short && HELPER_SPAWN_TOOLS.has(short) && toolResultText(b.content).startsWith(SUBAGENT_REFUSED_PREFIX)) {
              observe(() => handlers.onEvent?.("subagent_refused", { tool: short }));
            }
            if (!short || RESULT_SILENT_TOOLS.has(short)) continue; // unknown or low-signal → stay quiet
            const preview = toolResultPreview(b.content);
            if (preview) handlers.onMessage(`${b.is_error ? "⚠️ ↳" : "↳"} ${preview}`, "tool");
          }
        }
      } else if (msg.type === "system" && (msg.subtype === "task_started" || msg.subtype === "task_notification" || msg.subtype === "background_tasks_changed")) {
        observe(() => handlers.onTask?.(msg));
      } else if (msg.type === "system" && msg.subtype === "compact_boundary") {
        const m = msg.compact_metadata as { trigger?: unknown; pre_tokens?: unknown; post_tokens?: unknown; duration_ms?: unknown } | undefined;
        if (m && typeof m.pre_tokens === "number") {
          observe(() => handlers.onCompacted?.({
            sessionId,
            trigger: typeof m.trigger === "string" ? m.trigger : "unknown",
            preTokens: m.pre_tokens as number,
            ...(typeof m.post_tokens === "number" ? { postTokens: m.post_tokens } : {}),
            ...(typeof m.duration_ms === "number" ? { durationMs: m.duration_ms } : {}),
          }));
        }
      } else if (msg.type === "system" && msg.subtype === "api_retry") {
        // The SDK is retrying a retryable API failure itself (its own backoff). Not a failure yet —
        // surface it as activity so the watchdog counts it as liveness and /status shows the wait.
        handlers.onActivity?.(`api retry ${msg.attempt ?? "?"}/${msg.max_retries ?? "?"}`);
        handlers.onEvent?.("sdk_api_retry", { attempt: msg.attempt ?? null, max: msg.max_retries ?? null });
      } else if (msg.type === "system" && msg.subtype === "session_state_changed" && typeof msg.state === "string") {
        handlers.onSessionState?.(msg.state);
      } else if (msg.type === "rate_limit_event") {
        const info = msg.rate_limit_info as RateLimitInfo | undefined;
        if (info) {
          handlers.onRateLimit?.(info);
          const type = info.rateLimitType ?? "unknown";
          if (takeRateLimitSample(info, Date.now())) {
            const sample = { type, utilization: info.utilization ?? null, resetsAt: info.resetsAt ?? null, status: info.status ?? null };
            // The boot sink records it for every kind of run; without one the run's own event handler does (review 15).
            const toLedger = rateLimitSampleSink();
            observe(() => (toLedger ? toLedger(sample) : handlers.onEvent?.("rate_limit_sample", sample)));
          }
        }
      } else if (msg.type === "result") {
        startup = undefined;
        readPlanAfterResult(queryObj, handlers, deps);
        // is_error marks an API failure that the SDK could not recover from — the subtype is still
        // "success", so it MUST be read too or a throttled turn passes as a completed one.
        const failed = msg.is_error === true;
        ok = msg.subtype === "success" && !failed;
        // Only surface an API error when THIS turn actually failed. `apiError` may have been set by an
        // assistant fallback earlier in the SAME session (a prior throttled turn that then recovered on
        // a retry); a later successful turn must NOT inherit it, or the engine falsely reports "work is
        // NOT done" on completed work (the leak-across-turns bug).
        // An is_error result reports its cause in `errors[]`, NOT in `result` — fall back to it so
        // the summary names the real failure instead of being empty (which classified as "unknown").
        summary = typeof msg.result === "string" ? msg.result : resultErrorText(msg);
        // A rejected resume id is a local precondition failure, not an API failure: nothing was
        // sent, so blaming the API ("the API failed (unknown)") is both wrong and unactionable.
        if (failed && RESUME_MISSING_RE.test(summary)) resumeMissing = true;
        if (msg.terminal_reason === "budget_exhausted" && typeof deps.taskBudgetTokens === "number" && deps.taskBudgetTokens > 0) {
          summary = `${summary}${summary ? "\n\n" : ""}stopped at its token budget (${taskBudgetKnob(deps)} = ${deps.taskBudgetTokens})`;
        }
        // An API failure is a `success` result marked is_error, or one that carries an HTTP status or an
        // assistant error field. error_max_turns / error_during_execution (a turn cap, an interrupt) are
        // the run ending, not the API failing — they get no API kind (ADR-0027: no false "transient").
        const apiShaped = msg.subtype === "success" || apiError !== undefined || typeof msg.api_error_status === "number";
        const turnError =
          failed && !resumeMissing && apiShaped
            ? (apiError ?? apiErrorFromStatus(msg.api_error_status as number | null) ?? apiErrorFromMessage(summary) ?? "unknown")
            : undefined;
        costUsd = typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : 0;
        handlers.onCost?.(costUsd);
        const windows = () => reportContextWindows(msg.modelUsage, (model, tokens) => {
          handlers.onContextWindow?.(model, tokens, sessionId);
          handlers.onEvent?.("worker_context_window", { sdkSessionId: sessionId, model, tokens });
        });
        if (handlers.withWindowBatch && msg.modelUsage) handlers.withWindowBatch(windows);
        else windows();
        spend.result(sessionId, modelUsageReading(msg.modelUsage, msg.total_cost_usd));
        permissionDenials = deniedTools(msg.permission_denials) ?? permissionDenials;
        // Turn boundary: the worker is waiting for the next input, not mid-turn — the
        // watchdog must not treat this as silence or a grinding activity (F1).
        handlers.onActivity?.("waiting");
        handlers.onTurnComplete?.({ ok, sessionId, summary, costUsd: spend.costUsd() ?? 0, apiError: turnError });
        lastApiError = turnError;
        apiError = undefined; // reset per-turn so this turn's throttle can't taint the next turn
      }
    }
  } catch (err) {
    // The SDK throws from readMessages when a turn is interrupted mid-tool-use
    // (idle-close / kill — verified via the P2 spike). Treat it as the session ending,
    // not a crash, so `done` resolves and the pipeline's supervise/cleanup still runs.
    // A rejected resume id also surfaces as a throw (right after the is_error result); that is a
    // retryable precondition failure, not an interruption, so it must not be reported as one.
    if (RESUME_MISSING_RE.test(String((err as Error)?.message ?? err))) resumeMissing = true;
    if (err instanceof ClaudeAuthMismatch) {
      ok = false;
      summary = err.message;
      lastApiError = "authentication_failed";
    } else if (!resumeMissing) {
      if (!summary) summary = "interrupted";
      handlers.onEvent?.("session_interrupted");
    }
  }

  // Streamed usage no result closed (an interrupt, a crash, or messages after the last result): one partial entry.
  spend.flushPartial(sessionId);
  // The run's cost is what it booked. The SDK's running total is cumulative over the whole session, so it is never a
  // fallback; when it was seen but nothing was booked for this run, the run reports 0 and says so (review 19).
  const ownCost = spend.costUsd() ?? 0;
  if (costUsd > 0 && ownCost === 0) observe(() => handlers.onEvent?.("spend_cost_unbooked", { sdkTotalCostUsd: costUsd }));
  return { ok, sessionId, summary, costUsd: ownCost, apiError: lastApiError, resumeMissing: resumeMissing || undefined, ...spend.fields(), ...(permissionDenials ? { permissionDenials } : {}) };
}

/** Tool names from a result's `permission_denials`; undefined when none has a string `tool_name`. */
function deniedTools(raw: unknown): Array<{ tool: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.flatMap((d) => (typeof (d as { tool_name?: unknown } | null)?.tool_name === "string" ? [{ tool: (d as { tool_name: string }).tool_name }] : []));
  return out.length ? out : undefined;
}

/** Report each `modelUsage` entry's `contextWindow` under its canonical model id. The key is the
 *  requested id and may carry the `[1m]` tag; the transcript never does, so the tag is dropped.
 *  Entries without a positive window are skipped. */
function reportContextWindows(modelUsage: unknown, report?: (model: string, tokens: number) => void): void {
  if (!report || !modelUsage || typeof modelUsage !== "object") return;
  for (const [key, u] of Object.entries(modelUsage as Record<string, { contextWindow?: unknown; canonicalModel?: unknown }>)) {
    const tokens = u?.contextWindow;
    if (typeof tokens !== "number" || !(tokens > 0)) continue;
    // The transcript names the model by `message.model`; report under the canonical id AND the
    // de-tagged key, so a lookup matches whichever of the two the transcript uses.
    const bare = key.replace(/\[1m\]$/i, "");
    const canonical = typeof u.canonicalModel === "string" && u.canonicalModel ? u.canonicalModel : bare;
    report(canonical, tokens);
    if (bare !== canonical) report(bare, tokens);
  }
}

// A pushable async-iterable input channel: yields queued user messages, parks until the
// next push, and ends once closed and drained (graceful close lets the in-flight turn finish).
// `onDeliver` fires the instant a message is handed to the SDK (pulled from the queue) — the start
// of a turn — so the caller can track whether a turn is in flight (delivered vs. completed).
function createInputChannel(first: SdkUserMessage, onDeliver?: (msg: SdkUserMessage) => void) {
  const queue: SdkUserMessage[] = [first];
  let wake: (() => void) | null = null;
  let closed = false;
  // Everything pushed so far, kept ONLY until the session is known to have started (see
  // stopRecording). A start that dies on a rejected resume id completes zero turns, so replaying
  // the whole history into the replacement channel is exactly the work still owed — draining the
  // undelivered tail alone would drop a brief the dead session had already pulled but never ran.
  let history: SdkUserMessage[] | null = [first];

  const iterator = (async function* () {
    while (true) {
      while (queue.length > 0) {
        const msg = queue.shift()!;
        onDeliver?.(msg);
        yield msg;
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  })();

  return {
    iterator,
    push(msg: SdkUserMessage) {
      if (closed) return;
      queue.push(msg);
      history?.push(msg);
      wake?.();
      wake = null;
    },
    close() {
      closed = true;
      wake?.();
      wake = null;
    },
    /** Drop what the SDK has not pulled yet: a requested stop must not run it. */
    discard() {
      queue.length = 0;
    },
    queued() {
      return queue.length;
    },
    /** Every message this channel was given, for replay into a replacement channel when the
     *  session has to be restarted from scratch (see startClaudeOrder). */
    history(): SdkUserMessage[] {
      return history ? [...history] : [];
    },
    /** Drop the replay buffer once a restart is no longer possible — a live session must not hold
     *  its whole conversation in memory. */
    stopRecording() {
      history = null;
    },
  };
}

function codexEffort(effort: EffortLevel | undefined): CodexReasoningEffort | undefined {
  if (!effort) return undefined;
  if (effort === "max") return "xhigh";
  return effort;
}

function codexThreadOptions(order: Order, deps: RunDeps): CodexThreadOptions {
  const model = resolveModelSelection("codex", deps);
  const sideReadOnly = codexSandboxMode(deps) === "read-only";
  const ownWork = codexOwnWorkPolicy(order, deps);
  const c: CodexThreadOptions = {
    workingDirectory: order.folder,
    approvalPolicy: sideReadOnly || ownWork.fullAccess ? "never" : deps.codexApprovalPolicy ?? ownWork.approvalPolicy ?? "on-request",
    skipGitRepoCheck: deps.codexSkipGitRepoCheck ?? true,
  };
  if (!deps.codexWorkspaceProfile) c.sandboxMode = codexSandboxMode(deps);
  const configuredModel = deps.env?.NEO_CODEX_MODEL ?? process.env.NEO_CODEX_MODEL;
  const selectedModel = model.model || configuredModel?.trim();
  if (selectedModel) c.model = selectedModel;
  const configuredEffort = (deps.env?.NEO_CODEX_EFFORT ?? process.env.NEO_CODEX_EFFORT)?.trim();
  const defaultEffort = configuredEffort && ["minimal", "low", "medium", "high", "xhigh"].includes(configuredEffort)
    ? configuredEffort as CodexReasoningEffort : undefined;
  const effort = codexEffort(model.effort) ?? defaultEffort;
  if (effort) c.modelReasoningEffort = effort;
  // A native permission profile owns network policy. The SDK's legacy workspace-write network
  // setting serializes a competing sandbox policy and may replace the exact socket allowlist.
  if (sideReadOnly) {
    if (!deps.codexWorkspaceProfile) c.networkAccessEnabled = false;
    c.webSearchMode = "disabled";
  } else {
    if (!deps.codexWorkspaceProfile && deps.codexNetworkAccessEnabled !== undefined) c.networkAccessEnabled = deps.codexNetworkAccessEnabled;
    if (deps.codexWebSearchMode) c.webSearchMode = deps.codexWebSearchMode;
  }
  return c;
}

function codexSandboxMode(deps: RunDeps): CodexSandboxMode {
  if (deps.lane?.kind === "read-only") return "read-only";
  return deps.codexSandboxMode ?? (readOnlySandboxRequested(deps.disallowedTools) ? "read-only" : "workspace-write");
}

function assertCodexLane(deps: RunDeps): void {
  if (deps.lane && deps.lane.kind !== "read-only") throw new Error("Codex only supports read-only side lanes");
  if (deps.lane?.kind === "read-only" && Object.keys(deps.mcpServers ?? {}).length) {
    // MCP handlers run outside the sandbox. Even a read tool can initialize an on-disk index.
    throw new Error("Codex read-only side lanes cannot attach MCP tools");
  }
}

/** Prepare the capabilities one Codex CLI process needs. Each live-session follow-up starts a new
 * process, so this capability is intentionally not shared across turns. */
function hasStatusBroker(deps: RunDeps) {
  const neo = deps.mcpServers?.neo as McpSdkServerConfigWithInstance | undefined;
  return !!neo && registeredCodexMcpTools(neo)?.includes("connection_status") === true;
}

async function prepareCodexTurn(order: Order, deps: RunDeps, handlers: RunHandlers): Promise<{ deps: RunDeps; close(): Promise<void> }> {
  const ownWork = codexOwnWorkPolicy(order, deps);
  if (deps.codexSandboxMode === "danger-full-access" && !ownWork.fullAccess) throw new Error("Full Codex execution is not authorized for this worker");
  const sandboxMode = ownWork.fullAccess ? "danger-full-access" : codexSandboxMode(deps);
  if (sandboxMode !== "workspace-write" && sandboxMode !== "read-only" && sandboxMode !== "danger-full-access") throw new Error("Invalid Codex worker sandbox mode");
  const network = effectiveWorkerNetwork(order, deps);
  const readOnly = sandboxMode === "read-only";
  if (readOnly) deps = { ...deps, codexWorkspaceConfig: undefined, codexWorkspaceProfile: false,
    codexPathOverride: undefined, codexPlannerConfig: undefined, codexDockerSocket: undefined };
  const prepare = deps.codexWorkspaceFactory ?? prepareCodexWorkspace;
  const workspace = await prepare(order.folder, ownWork.dockerSocket, deps.codexNetworkDomains, { sandboxMode, network,
    directNetwork: ownWork.directNetwork, optionalDockerSocket: ownWork.optionalDockerSocket });
  for (const diagnostic of workspace.diagnostics ?? []) {
    handlers.onEvent?.("worker_capability_unavailable", { provider: "codex", capability: "docker", reason: diagnostic });
    observe(() => handlers.onMessage(`Codex: automatic Docker socket unavailable (${diagnostic}); continuing local development work.`, "tool"));
  }
  const role = !readOnly && network !== "restricted" && deps.codexPlanner ? createCodexPlannerRole(deps.codexPlanner) : undefined;
  try {
    const dockerEnv = ownWork.dockerRoutingSocket ? {
      DOCKER_HOST: workspace.env.DOCKER_HOST ?? `unix://${ownWork.dockerRoutingSocket}`, DOCKER_CONTEXT: "" as const,
    } : undefined;
    const withWorkspaceEnv: RunDeps = {
      ...deps,
      env: { ...(deps.env ?? {}), ...dockerEnv, ...workspace.env },
      codexDockerEnv: dockerEnv,
      ...(role ? { codexPlannerConfig: role.config } : {}),
    };
    if (!workspace.config && !ownWork.fullAccess && !soloEnabled() && !hasStatusBroker(deps) && !codexCodebaseMemory(order, deps)) return { deps: withWorkspaceEnv, close: async () => { await role?.close(); } };
    if (deps.codexFactory) return {
      deps: { ...withWorkspaceEnv, codexWorkspaceConfig: workspace.config, codexWorkspaceProfile: true },
      close: async () => { await role?.close(); },
    };
    const wrapper = createCodexIgnoreUserConfigWrapper(codexBinaryPath(), workspace.config);
    return {
      deps: { ...withWorkspaceEnv, codexWorkspaceConfig: workspace.config, codexWorkspaceProfile: true, codexPathOverride: wrapper.path },
      close: async () => { try { await wrapper.close(); } finally { await role?.close(); } },
    };
  } catch (error) {
    await role?.close();
    throw error;
  }
}

/** Scrub options for every worker env (ADR-0050 §7). The daemon sets the default once; a
 *  RunDeps value overrides it. Absent = no scrub. */
let defaultEnvScrub: EnvScrubOptions | undefined;
export function setDefaultEnvScrub(o: EnvScrubOptions | undefined): void { defaultEnvScrub = o; }

export function mergedSdkEnv(
  provider: Provider,
  env: Record<string, string>,
  scrub: EnvScrubOptions | undefined = defaultEnvScrub,
  /** Names the run's MCP server configs reference (ADR-0062): kept through the scrub, never relay keys. */
  keep: readonly string[] = [],
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  const filtered = filterSdkEnv(provider, { ...merged, ...env });
  delete filtered.NEO_CONNECTION_BROKER_DIR;
  if (soloEnabled()) {
    for (const key of soloDeniedKeys(currentClaudeAuth().apiKeyEnv)) delete filtered[key];
  }
  if (provider === "codex") {
    delete filtered.NEO_CLAUDE_API_KEY;
    delete filtered[currentClaudeAuth().apiKeyEnv];
  }
  if (!scrub) return filtered;
  return scrubWorkerEnv(filtered, keep.length ? { ...scrub, inherit: new Set([...scrub.inherit, ...keep]) } : scrub).env;
}

function codexClientOptions(deps: RunDeps): CodexOptions {
  const c: CodexOptions = {};
  if (deps.env) c.env = mergedSdkEnv("codex", deps.env, deps.envScrub);
  return c;
}

async function makeCodexClient(deps: RunDeps, order: Order, handlers: RunHandlers, bridges: Array<Awaited<ReturnType<typeof startCodexMcpBridge>>> = [], interrupted?: () => boolean): Promise<CodexClientLike> {
  const cwd = order.folder;
  const factory = deps.codexFactory ?? ((options: CodexOptions) => new Codex(options));
  const options = codexClientOptions(deps);
  const servers = Object.assign({}, codexCodebaseMemory(order, deps), ...bridges.map((bridge) => bridge.codexConfig.mcp_servers));
  const env = { ...mergedSdkEnv("codex", deps.env ?? {}, deps.envScrub), ...deps.codexDockerEnv, ...Object.assign({}, ...bridges.map((bridge) => bridge.env)) };
  let disabled: Record<string, string | boolean> = {};
  if (!deps.codexFactory) {
    const binary = deps.codexPathOverride ?? codexBinaryPath();
    // A profile-backed turn starts with `--ignore-user-config`, so ambient MCP servers cannot load
    // in the first place. Asking the one-purpose launcher to run `mcp list` would both fail and
    // reintroduce the configuration layer we deliberately excluded.
    if (!deps.codexWorkspaceProfile) {
      const ambientNames = await discoverCodexMcpServers(binary, cwd, env);
      disabled = codexMcpDisableOverrides(ambientNames, Object.keys(servers));
      const unavailable = ambientNames.filter((server) => !Object.hasOwn(servers, server.name)).map((server) => server.name);
      if (unavailable.length) {
        handlers.onEvent?.("worker_mcp_unavailable", { provider: "codex", servers: unavailable });
        observe(() => handlers.onMessage(`Codex: external tools unavailable: ${unavailable.join(", ")}.`, "tool"));
      }
    }
    options.codexPathOverride = binary;
  }
  const workspaceConfig = deps.codexPathOverride
    ? Object.fromEntries(Object.entries(deps.codexWorkspaceConfig ?? {}).filter(([key]) =>
        !key.startsWith("permissions.neo-project.filesystem.") && !key.startsWith("permissions.neo-project.network.unix_sockets.") &&
        !key.startsWith("permissions.neo-project.network.domains.")))
    : deps.codexWorkspaceConfig ?? {};
  const sideRestrictions: NonNullable<CodexOptions["config"]> = deps.lane?.kind === "read-only" || hasStatusBroker(deps)
    ? { "features.hooks": false, "features.plugins": false, "features.multi_agent": false }
    : {};
  options.config = { ...workspaceConfig, ...disabled, ...(deps.codexPlannerConfig ?? {}), ...sideRestrictions, ...(Object.keys(servers).length ? { mcp_servers: servers } : {}) };
  if (soloEnabled()) {
    options.config = { ...options.config, forced_login_method: "chatgpt", model_provider: "openai",
      "features.multi_agent": false, "features.plugins": false, "features.hooks": false };
    await verifySoloLaunch(order, deps, env);
    if (interrupted?.() || deps.abortController?.signal.aborted) throw new SoloHold("interrupted");
  }
  if (bridges.length || options.env || soloEnabled()) options.env = env;
  return factory(options);
}

function codexUnsupportedFields(order: Order, deps: RunDeps): string[] {
  const unsupported = unsupportedRunFields("codex", deps);
  const native = codexCodebaseMemory(order, deps);
  const allBridged = Object.entries(deps.mcpServers ?? {}).every(([name, value]) => {
    if (native && Object.hasOwn(native, name)) return true;
    const server = value as McpSdkServerConfigWithInstance | undefined;
    return !!server && server.type === "sdk" && !!registeredCodexMcpTools(server);
  });
  const kept = allBridged ? unsupported.filter((name) => name !== "mcpServers") : unsupported;
  return typeof deps.taskBudgetTokens === "number" && deps.taskBudgetTokens > 0 ? [...kept, "taskBudgetTokens"] : kept;
}

function reportCodexExternalMcp(order: Order, deps: RunDeps, handlers: RunHandlers): void {
  const native = codexCodebaseMemory(order, deps);
  const unavailable = Object.entries(deps.mcpServers ?? {})
    .filter(([name, config]) => !(native && Object.hasOwn(native, name)) && !!config && typeof config === "object" && (config as { type?: string }).type !== "sdk")
    .map(([name]) => name.replace(/[^a-zA-Z0-9_.-]/g, "?"));
  if (unavailable.length) {
    handlers.onEvent?.("worker_mcp_unavailable", { provider: "codex", servers: unavailable });
    observe(() => handlers.onMessage(`Codex: external tools unavailable: ${unavailable.join(", ")}.`, "tool"));
  }
}

async function codexMcpBridges(deps: RunDeps) {
  const bridges: Array<Awaited<ReturnType<typeof startCodexMcpBridge>>> = [];
  try {
    const tokenNames = new Set<string>();
    for (const [name, candidate] of Object.entries(deps.mcpServers ?? {})) {
      const server = candidate as McpSdkServerConfigWithInstance | undefined;
      if (!server || server.type !== "sdk") continue;
      const tokenName = name.toUpperCase();
      if (tokenNames.has(tokenName)) throw new Error("Codex MCP server names collide");
      tokenNames.add(tokenName);
      const names = registeredCodexMcpTools(server);
      if (!names) throw new Error(`Codex MCP server ${name} is unavailable: its tool scope was not registered`);
      bridges.push(await startCodexMcpBridge(server, names, name));
    }
    return bridges;
  } catch (error) {
    await Promise.all(bridges.map((bridge) => bridge.close()));
    throw error;
  }
}

function apiErrorFromCodexMessage(message: string): ApiErrorKind | undefined {
  const lower = message.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429")) return "rate_limit";
  if (lower.includes("overloaded") || lower.includes("529")) return "overloaded";
  if (lower.includes("401") || lower.includes("403") || lower.includes("authentication")) return "authentication_failed";
  if (lower.includes("billing")) return "billing_error";
  if (lower.includes("model") && lower.includes("not found")) return "model_not_found";
  return undefined;
}

function codexItemMilestone(item: { type?: string; [k: string]: unknown }): string | undefined {
  if (item.type === "collab_tool_call" && typeof item.tool === "string") {
    return `🔧 Agent: ${item.tool}`;
  }
  if (item.type === "command_execution" && typeof item.command === "string") {
    return toolMilestone("Bash", { command: item.command });
  }
  if (item.type === "file_change" && Array.isArray(item.changes)) {
    const first = item.changes.find((c) => c && typeof c === "object") as { path?: unknown } | undefined;
    return toolMilestone("Edit", { path: typeof first?.path === "string" ? first.path : undefined });
  }
  if (item.type === "mcp_tool_call" && typeof item.tool === "string") {
    return toolMilestone(String(item.tool), item.arguments);
  }
  return undefined;
}

function codexItemActivity(item: { type?: string; [k: string]: unknown }): string | undefined {
  if (item.type === "collab_tool_call" && typeof item.tool === "string") return `Agent: ${item.tool}`;
  if (item.type === "command_execution" && typeof item.command === "string") {
    return `Bash${item.command ? `: ${toolDetail({ command: item.command })}` : ""}`;
  }
  if (item.type === "file_change" && Array.isArray(item.changes)) {
    const first = item.changes.find((c) => c && typeof c === "object") as { path?: unknown } | undefined;
    const path = typeof first?.path === "string" ? first.path : "";
    return `Edit${path ? `: ${toolDetail({ path })}` : ""}`;
  }
  if (item.type === "mcp_tool_call" && typeof item.tool === "string") {
    const detail = toolDetail(item.arguments);
    return `${item.tool}${detail ? `: ${detail}` : ""}`;
  }
  return undefined;
}

/** A user-level request is required by Codex's multi-agent policy. The operator configured this
 * role for project work; keep the original brief intact and respect a more specific instruction. */
function codexTurnInput(input: string, deps: RunDeps): string {
  if (!deps.codexPlannerConfig) return input;
  return "For design, features, implementation, debugging, and architecture review, delegate planning to the planner agent and wait for its result; after implementation, delegate final review and wait. For simple status checks and small edits, work directly. Follow any more specific instruction in the request below.\n\n" + input;
}

/** The `workers.<path>` names of config (the spend sources that are also worker paths). */
const WORKER_PATH_NAMES: ReadonlySet<string> = new Set(["company", "project", "dispatch", "loop", "judge", "ingress", "handoff", "secretary", "consult", "review", "tester", "review-vote"]);

/** The config key that set this run's token budget: `workers.<path>.taskBudgetTokens`, the path from the run's own
 *  `workerPath` or, failing that, its spend label when that names a worker path. */
function taskBudgetKnob(deps: RunDeps): string {
  const source = deps.spend?.labels.source;
  const path = deps.workerPath ?? (source && WORKER_PATH_NAMES.has(source) ? source : undefined);
  return path ? `workers.${path}.taskBudgetTokens` : "workers.<path>.taskBudgetTokens";
}

/** The result-line note for a Codex turn that ended without `turn.completed`. */
export const CODEX_CUT_TURN_NOTE = "(this Codex turn ended before it finished: its tokens are not counted, because Codex reports usage only when a turn completes)";

async function consumeCodexTurn(
  thread: CodexThreadLike,
  input: string,
  handlers: RunHandlers,
  spend: SpendRun,
  signal?: AbortSignal,
  initialTurn = true,
  onAborted?: () => void,
): Promise<RunResult> {
  const startup = initialTurn ? startupObserver(handlers) : undefined;
  let ok = false;
  let sessionId = thread.id ?? "";
  let summary = "";
  let apiError: ApiErrorKind | undefined;
  let sessionConflict = false;
  let turnCompleted = false;

  try {
    const { events } = await thread.runStreamed(input, signal ? { signal } : undefined);
    for await (const event of events) {
      handlers.onHeartbeat?.(true);
      if (event.type === "thread.started") {
        sessionId = event.thread_id;
        startup?.("ready");
      } else if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
        const item = event.item as { type?: string; text?: string; message?: string; [k: string]: unknown };
        if (event.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
          if (!sessionConflict) {
            summary = item.text.trim();
            startup?.("text");
            handlers.onActivity?.("replying");
            handlers.onMessage(summary, "text");
          }
        } else if (event.type === "item.completed" && item.type === "error" && typeof item.message === "string") {
          if (!sessionConflict) summary = item.message;
          sessionConflict ||= isCodexWriterConflict(item.message);
          apiError = sessionConflict ? undefined : apiErrorFromCodexMessage(summary);
        } else {
          const label = codexItemActivity(item);
          if (!sessionConflict && (label || item.type === "web_search")) startup?.("tool");
          if (label) handlers.onActivity?.(label);
          if (event.type === "item.completed") {
            const line = codexItemMilestone(item);
            if (line) handlers.onMessage(line, "tool");
          }
        }
      } else if (event.type === "turn.completed") {
        turnCompleted = true;
        spend.turn(sessionId || thread.id || "", event.usage); // one `turn` entry per turn (ADR-0090)
        ok = !sessionConflict;
        handlers.onActivity?.("waiting");
        const result = { ok, sessionId: sessionId || thread.id || "", summary, costUsd: 0, apiError, ...(sessionConflict ? { sessionConflict: true } : {}) };
        handlers.onTurnComplete?.(result);
        if (!sessionConflict) handlers.onSettled?.(); // no context handoff against another writer
      } else if (event.type === "turn.failed") {
        ok = false;
        if (!sessionConflict) summary = event.error.message;
        sessionConflict ||= isCodexWriterConflict(event.error.message);
        apiError = sessionConflict ? undefined : apiErrorFromCodexMessage(summary) ?? "unknown";
        const result = { ok, sessionId: sessionId || thread.id || "", summary, costUsd: 0, apiError, ...(sessionConflict ? { sessionConflict: true } : {}) };
        handlers.onTurnComplete?.(result);
        if (!sessionConflict) handlers.onSettled?.();
      } else if (event.type === "error") {
        ok = false;
        if (!sessionConflict) summary = event.message;
        sessionConflict ||= isCodexWriterConflict(event.message);
        apiError = sessionConflict ? undefined : apiErrorFromCodexMessage(summary) ?? "unknown";
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const conflict = isCodexWriterConflict(reason);
    // A concurrent permission error or writer conflict is not proof of a
    // cancelled turn. Continue only on the current controller's own abort.
    if (signal?.aborted && !turnCompleted && !sessionConflict && !conflict && !apiError &&
        (err === signal.reason || (err instanceof Error && (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR")))) {
      onAborted?.();
    }
    summary = conflict && !sessionConflict ? reason : summary || reason || "interrupted";
    sessionConflict ||= conflict;
    apiError = sessionConflict ? undefined : apiErrorFromCodexMessage(summary);
    if (signal?.aborted) handlers.onEvent?.("session_interrupted");
    else handlers.onEvent?.("worker_error", { provider: "codex", error: reason });
  }

  // A turn cut before `turn.completed` is not booked: Codex sends no usage per message (spec §4.3). Say so in the result line.
  if (!turnCompleted && !sessionConflict) summary = `${summary}${summary ? "\n\n" : ""}${CODEX_CUT_TURN_NOTE}`;
  return { ok: ok && !sessionConflict, sessionId: sessionId || thread.id || "", summary, costUsd: 0, apiError, ...(sessionConflict ? { sessionConflict: true } : {}), ...spend.fields() };
}

function createTextTurnQueue(first: string) {
  const queue: { text: string; queuedAt?: number }[] = [{ text: first }];
  let wake: (() => void) | null = null;
  let closed = false;

  return {
    push(text: string) {
      if (closed) return;
      queue.push({ text, queuedAt: performance.now() });
      wake?.();
      wake = null;
    },
    close() {
      closed = true;
      wake?.();
      wake = null;
    },
    queued() {
      return queue.length;
    },
    async next() {
      while (queue.length === 0) {
        if (closed) return undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      return queue.shift();
    },
  };
}

function resolvedRunDeps(deps: RunDeps, provider: WorkerModelProvider, handlers?: RunHandlers): RunDeps {
  const model = resolveModelSelection(provider, deps);
  if (model.changed) {
    handlers?.onEvent?.("worker_model_resolve", {
      provider,
      from: model.originalModel,
      model: model.model ?? null,
      effort: model.effort ?? null,
      reason: model.reason,
    });
  }
  // Every worker is marked, so a Claude Code hook can tell it from the operator's own session: the
  // security guard blocks a worker from secret files but only warns the operator (ADR-0024).
  return { ...deps, ...(provider === "subscription" ? { claudeAuth: { ...(deps.claudeAuth ?? currentClaudeAuth()) } } : {}), model: model.model, effort: model.effort, env: { ...(deps.env ?? {}), ...WORKER_ENV, ...shellTimeoutEnv(deps.workerShell), ...(provider === "subscription" ? efficiencyEnv(deps) : {}) } };
}

/** A configured skill list keeps the worker folder's own project skills (ADR-0112). */
function withLaunchSkills(config: Record<string, unknown>, cwd: string): Record<string, unknown> {
  return Array.isArray(config.skills) ? { ...config, skills: withProjectSkills(config.skills as string[], cwd) } : config;
}

// Only-defined keys survive into the SDK options (so absent fields aren't sent as undefined).
export function runConfig(deps: RunDeps, provider: Provider = deps.provider ?? "subscription"): Record<string, unknown> {
  const resolved = resolveModelSelection(provider, deps);
  const c: Record<string, unknown> = {};
  const values: Record<RunConfigField, unknown> = {
    resume: deps.resume || undefined,
    effort: resolved.effort,
    mcpServers: deps.mcpServers,
    disallowedTools: deps.disallowedTools,
    model: resolved.model,
    skills: deps.skills,
    maxTurns: deps.maxTurns || undefined,
    agents: deps.agents,
    // The keys this run's MCP server configs reference by `${NAME}` stay in the env (ADR-0062).
    env: deps.env ? mergedSdkEnv(provider, deps.env, deps.envScrub, [...mcpEnvRefs(deps.mcpServers), ...Object.keys(shellTimeoutEnv()), ...(provider === "subscription" ? Object.keys(efficiencyEnv(deps)) : []), ...(deps.claudeAuth?.mode === "api" ? [deps.claudeAuth.apiKeyEnv] : [])]) : undefined,
    // A fork needs a session to fork from: never sent without `resume`.
    forkSession: deps.forkSession && deps.resume ? true : undefined,
    settingSources: deps.settingSources,
    tools: deps.tools,
    plugins: deps.plugins,
    strictMcpConfig: deps.strictMcpConfig,
  };
  for (const field of supportedRunConfigFields(provider)) {
    const value = values[field];
    if (value !== undefined) c[field] = value;
  }
  if (provider !== "codex" && deps.claudeAuth) {
    const auth = prepareClaudeAuth((c.env ?? mergedSdkEnv(provider, {}, deps.envScrub)) as Record<string, string>, deps.claudeAuth ?? currentClaudeAuth());
    c.env = auth.env;
    c.settings = auth.settings;
  }
  if (sdkProvider(provider) === "subscription") {
    if (deps.advisorModel) c.settings = { ...((c.settings as Record<string, unknown> | undefined) ?? {}), advisorModel: deps.advisorModel };
    const big = deps.orderSize === "big" && deps.contextTokens === 1000000;
    // Last writer after ambient env, scrub, workspace and billing: this controls the actual CLI.
    c.env = { ...((c.env ?? mergedSdkEnv(provider, {}, deps.envScrub)) as Record<string, string>), CLAUDE_CODE_DISABLE_1M_CONTEXT: big ? "0" : "1" };
    if (!big && typeof c.model === "string") c.model = c.model.replace(/\[1m\]$/i, "");
    if (deps.agents) c.agents = Object.fromEntries(Object.entries(deps.agents).map(([name, agent]) => {
      // A big parent grants the planner exception only; team/custom helpers keep the ordinary
      // target. This also protects direct callers that bypass profileDeps.
      const target = big && name === "planner" ? 1000000 : 200000;
      const configured = typeof agent.autoCompactWindow === "number" && Number.isInteger(agent.autoCompactWindow) && agent.autoCompactWindow > 0 ? agent.autoCompactWindow : 200000;
      return [name, {
        ...agent,
        effort: agent.effort ?? (name === "planner" ? "max" : "high"),
        ...((!big || name !== "planner") && agent.model ? { model: agent.model.replace(/\[1m\]$/i, "") } : {}),
        autoCompactWindow: Math.min(configured, target),
      }];
    }));
  }
  if (deps.mainWorkspace && c.env) c.env = workspaceSdkEnv(c.env as Record<string, string>, deps.mainWorkspace);
  return c;
}

/** The instruction check around one guarded run (ADR-0094 spec 6): hash the instruction files before, compare when the
 *  run ends, report what changed and the operator did not approve. A run with no guard reads nothing. It is an
 *  observer for ordinary runs. Sealed workspace runs require available baseline and final facts. */
function beginInstructionCheck(order: Order, handlers: RunHandlers, deps: RunDeps): { deps: RunDeps; end(available?: boolean): boolean } {
  // Every run in a folder is counted, guarded or not: a change made while another session was live in the same
  // folder (the operator's own auto-memory, a second run) may not be this run's (the event records the overlap).
  // An observer never breaks a run: an order with no folder is not counted (and has nothing to hash).
  const me: Pick<LiveRun, "startedAt" | "overlap" | "leave"> = typeof order.folder === "string" && order.folder
    ? enterFolder(order.folder)
    : { startedAt: Date.now(), overlap: new Set<LiveRun>(), leave: () => {} };
  const guard = deps.instructionFiles;
  const required = deps.mainWorkspace !== undefined;
  if (!guard || !guard.cfg.check.enabled) return { deps, end: () => { me.leave(); return !required; } };
  const approved = deps.approvedInstructions ?? new Set<string>();
  const fs = deps.instructionFs ?? realSnapshotFs;
  // A run with Claude Code auto-memory off (customer and tainted runs) cannot write the operator's memory folder.
  // The folder is the one the CLI writes: autoMemoryDir (CLAUDE_CONFIG_DIR, the main repository of a worktree run).
  const runEnv = { ...process.env, ...deps.env };
  let memoryDir: string | false = false;
  try {
    memoryDir = deps.instructionMemoryDir !== undefined ? deps.instructionMemoryDir
      : autoMemoryDir(order.folder, { env: runEnv, home: homedir(), gitCommonRoot: (f) => mainWorktreeOf(f) }) ?? false;
  } catch { /* an observer: the memory folder is then not looked at */ }
  let before: ReturnType<typeof snapshotInstructions> | undefined;
  try {
    before = snapshotInstructions(order.folder, guard.cfg, fs, undefined, { memoryDir });
  } catch {
    before = undefined;
  }
  return {
    deps: { ...deps, approvedInstructions: approved },
    end(available = true) {
      me.leave();
      if (!available) return false;
      if (!before) {
        if (required) observe(() => handlers.onEvent?.("instruction_observation_unavailable", { stage: "baseline_snapshot" }));
        return !required;
      }
      try {
        const after = snapshotInstructions(order.folder, guard.cfg, fs, undefined, { memoryDir });
        const c = instructionChanges(before, after);
        const paths = [...c.changed, ...c.added, ...c.removed].filter((p) => !approved.has(p)).sort();
        if (paths.length === 0) return true;
        handlers.onEvent?.("instruction_files_changed", {
          project: basename(order.folder),
          folder: order.folder,
          launch: guard.launch ?? guard.mode,
          paths: paths.slice(0, INSTRUCTION_EVENT_PATHS),
          count: paths.length,
          truncated: before.truncated || after.truncated,
          startedAt: me.startedAt,
          overlap: me.overlap.size,
        });
        return true;
      } catch {
        if (required) observe(() => handlers.onEvent?.("instruction_observation_unavailable", { stage: "final_snapshot" }));
        return !required;
      }
    },
  };
}

/** The runs live in each folder right now. Two runs whose lives overlap see each other (`overlap`). */
interface LiveRun { startedAt: number; overlap: Set<LiveRun>; leave(): void }
const liveRuns = new Map<string, Set<LiveRun>>();
export function liveWorkerFolders(): string[] { return [...liveRuns.keys()]; }
function enterFolder(folder: string): LiveRun {
  const key = resolve(folder);
  const set = liveRuns.get(key) ?? new Set<LiveRun>();
  liveRuns.set(key, set);
  const me: LiveRun = {
    startedAt: Date.now(),
    overlap: new Set(),
    leave() {
      set.delete(me);
      if (set.size === 0 && liveRuns.get(key) === set) liveRuns.delete(key);
    },
  };
  for (const other of set) {
    other.overlap.add(me);
    me.overlap.add(other);
  }
  set.add(me);
  return me;
}
const INSTRUCTION_EVENT_PATHS = 20;

/** Public read-only sessions need the existing command governor, not only filesystem isolation. */
function governedRunDeps(order: Order, deps: RunDeps, handlers: RunHandlers): RunDeps {
  const requested = deps.requestedProvider ?? deps.provider ?? "subscription";
  const provider = effectiveWorkerProvider(order, deps);
  const d: RunDeps = { ...deps, provider };
  if (soloEnabled()) {
    assertSoloWorker(order, { ...d, requestedProvider: requested });
    // Only Neo's in-process tools and individually admitted helper runs are eligible.
    d.mcpServers = Object.fromEntries(Object.entries(d.mcpServers ?? {}).filter(([, server]) =>
      (server as { type?: string } | null)?.type === "sdk"));
    delete d.codexPlanner;
    if (provider === "subscription") {
      d.settingSources = [];
      d.strictMcpConfig = true;
      d.plugins = [];
      d.disallowedTools = [...new Set([...(d.disallowedTools ?? []), "Agent", "Task"])];
      delete d.agents;
      delete d.advisorModel;
    }
  }
  // The worker gets a single host-owned broker, never an ambient MCP transport.
  // Codex applies its existing per-server disable overrides in makeCodexClient.
  if (hasStatusBroker(d)) {
    d.codexOwnWorkDenied = true;
    delete d.codebaseMemoryBin;
    const blocked = d.codexDockerSocket || effectiveWorkerNetwork(order, d) !== "public" || requiresReadOnlyWorker(d) || d.lane || d.mainWorkspace ||
      order.source !== "neo" || d.workerPath === "ingress" || d.spend?.labels.workClass === "background";
    d.mcpServers = blocked ? {} : { neo:d.mcpServers!.neo };
    d.env ??= {};
    delete d.codexPlanner;
    delete d.codexPlannerConfig;
    delete d.codexDockerSocket;
    delete d.agents;
    delete d.advisorModel;
    if (provider === "subscription") {
      d.disallowedTools = [...new Set([...(d.disallowedTools ?? []), "Agent", "Task"])];
      d.skills = [];
      d.strictMcpConfig = true;
      d.settingSources = [];
      d.plugins = [];
    }
  }
  const previous = deps.provider ?? "subscription";
  if (requested !== provider || previous !== provider) handlers.onEvent?.("worker_provider_route", { requested, previous, provider, reason: "worker-network-capability" });
  if (requested === "codex" && provider === "subscription") {
    const fallback = governedClaudeModel(deps.governedFallback?.model, DEFAULT_MODELS.default);
    d.model = governedClaudeModel(deps.model, fallback);
  }
  if (previous === "codex" && provider === "subscription") {
    d.env = { ...(deps.env ?? {}), ...(deps.governedFallback?.env ?? {}) };
    delete d.resume;
    delete d.forkSession;
  } else if (previous !== provider) {
    // A late restrictive order reverses an early selection; never forward another SDK's id.
    delete d.resume;
    delete d.forkSession;
  }
  if (provider === "subscription" && requiresReadOnlyWorker(d) && !d.lane) {
    d.disallowedTools = [...new Set([...(d.disallowedTools ?? []), ...READ_ONLY_DENY_TOOLS])];
  }
  if (requested === "codex" && provider === "subscription" && requiresReadOnlyWorker(d)) {
    // Preserve the former native read-only worker's lack of ambient hooks, plugins, MCP and helpers.
    // Neo's own canUseTool/PreToolUse governor is installed separately in sdkOptions.
    d.disallowedTools = [...new Set([...(d.disallowedTools ?? []), ...READ_ONLY_DENY_TOOLS, "Agent", "Task", "SlashCommand", "Skill"])];
    d.settingSources = [];
    d.skills = [];
    d.mcpServers = {};
    delete d.agents;
  }
  if (requested === "codex" && d.codexSandboxMode === "danger-full-access" && !codexOwnWorkPolicy(order, d).fullAccess) {
    throw new Error("Full Codex execution is not authorized for this worker");
  }
  return d;
}

/** Single-shot: open `order.folder` and run one task to completion. */
export async function runOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): Promise<RunResult> {
  assertMainWorkspaceLaunch(order, deps);
  const hold = nativeHold(order.folder);
  if (hold) return { ok: false, sessionId: "", summary: hold, costUsd: 0 };
  if (soloEnabled() && !handlers.onRateLimit) handlers = { ...handlers, onRateLimit: soloRateLimitSink() };
  deps = sealMainWorkspaceDeps(governedRunDeps(order, deps, handlers));
  const provider = deps.provider === "codex" ? "codex" : "subscription";
  if (provider === "subscription") deps = captureClaudeAuth(deps);
  const check = beginInstructionCheck(order, handlers, deps);
  return finishInstructionObservation(
    async () => {
      const result = provider === "codex" ? await runCodexOrder(order, handlers, check.deps) : await runClaudeOrder(order, handlers, check.deps);
      return { ...result, provider, ...(provider === "subscription" ? { claudeBilling: (deps.claudeAuth ?? currentClaudeAuth()).mode } : {}) };
    }, check, handlers,
  );
}

async function runClaudeOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): Promise<RunResult> {
  deps = resolvedRunDeps(deps, "subscription", handlers);
  const query: QueryFn = deps.query ?? (realQuery as unknown as QueryFn);
  const run = async (d: RunDeps) => {
    if (d.claudeAuth?.mode === "api") handlers.onEvent?.("worker_claude_auth", { mode: "api", apiKeyEnv: d.claudeAuth.apiKeyEnv });
    handlers.onEvent?.("session_start", { folder: order.folder, resume: !!d.resume });
    const shells = createShellFolderLog();
    const h = withShellFolders(handlers, shells, order.folder);
    const options = sdkOptions(order, h, withLaunchSkills(runConfig(d), d.mainWorkspace?.sdkCwd ?? order.folder),d.outOfFolderWrites, d.projectFence, d.lane, d.causeGate, { shells, blockOutsideWrites: d.blockOutsideWrites, sandbox: claudeWorkerSandbox(order, d), ...runExtras(d), ...(d.instructionFiles ? { instructionFiles: d.instructionFiles, approvedInstructions: d.approvedInstructions } : {}) });
    if (d.abortController) options.abortController = d.abortController;
    if (soloEnabled()) await verifySoloLaunch(order, d, options.env as Record<string, string>);
    if (soloEnabled() && d.abortController?.signal.aborted) throw new SoloHold("interrupted");
    return consumeStream(query({ prompt: order.task, options }), h, d);
  };
  const first = await run(deps);
  if (!first.resumeMissing || !deps.resume) return first;
  // The stale id is unusable and re-sending it would fail identically forever — start fresh ONCE
  // so the brief still runs (and mints a live id that replaces the dead one).
  noteResumeMissing(handlers, order, deps.resume);
  return run({ ...deps, resume: undefined });
}

/** Tell the operator's log why a session restarted cold; the reply itself stays quiet because the
 *  retry runs the brief normally — there is nothing for them to redo. */
function noteResumeMissing(handlers: RunHandlers, order: Order, resume: string): void {
  handlers.onEvent?.("resume_missing", { folder: order.folder, resume });
  handlers.onActivity?.("starting fresh");
}

async function runCodexOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): Promise<RunResult> {
  assertCodexLane(deps);
  deps = resolvedRunDeps(deps, "codex", handlers);
  handlers.onEvent?.("session_start", { folder: order.folder, resume: !!deps.resume, provider: "codex" });
  const unsupported = codexUnsupportedFields(order, deps);
  if (unsupported.length) handlers.onEvent?.("worker_compat_warning", { provider: "codex", unsupported });
  reportCodexExternalMcp(order, deps, handlers);
  const turn = await prepareCodexTurn(order, deps, handlers);
  try {
    const bridges = await codexMcpBridges(turn.deps);
    try {
      const client = await makeCodexClient(turn.deps, order, handlers, bridges);
      const options = codexThreadOptions(order, turn.deps);
      const thread = turn.deps.resume ? client.resumeThread(turn.deps.resume, options) : client.startThread(options);
      return await consumeCodexTurn(thread, codexTurnInput(order.task, turn.deps), handlers, createSpendRun("codex", turn.deps, handlers), turn.deps.abortController?.signal);
    } finally {
      await Promise.all(bridges.map((bridge) => bridge.close()));
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!isCodexWriterConflict(reason)) throw error;
    return { ok: false, sessionId: deps.resume ?? "", summary: reason, costUsd: 0, sessionConflict: true };
  } finally {
    await turn.close();
  }
}

// Live callers release the project admission, registry control and pending turn when
// done resolves. An authorization hold has the same lifecycle as a failed turn.
function heldResult(summary: string): RunResult {
  return { ok: false, sessionId: "", summary, costUsd: 0 };
}
function heldSession(summary: string): SessionRun {
  const result = heldResult(summary);
  return {
    followUp: () => {}, close: () => {},
    interrupt: async (stop) => { if (stop) result.stopped = strongerStop(result.stopped, stop); },
    queued: () => 0, active: () => false, closed: () => true,
    done: Promise.resolve(result),
  };
}

/** Live session: open `order.folder` and keep it warm for streamed follow-ups. */
export function startOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): SessionRun {
  assertMainWorkspaceLaunch(order, deps);
  const hold = nativeHold(order.folder);
  if (hold) return heldSession(hold);
  if (soloEnabled() && !handlers.onRateLimit) handlers = { ...handlers, onRateLimit: soloRateLimitSink() };
  try {
    deps = sealMainWorkspaceDeps(governedRunDeps(order, deps, handlers));
  } catch (err) {
    if (err instanceof SoloHold) return heldSession(err.message);
    throw err;
  }
  const provider: Provider = deps.provider === "codex" ? "codex" : "subscription";
  if (provider === "subscription") deps = captureClaudeAuth(deps);
  const tracked = { ...handlers, onTurnComplete: (result: RunResult) => handlers.onTurnComplete?.({ ...result, provider }) };
  const check = beginInstructionCheck(order, tracked, deps);
  let run: SessionRun;
  try {
    run = provider === "codex" ? startCodexOrder(order, tracked, check.deps) : startClaudeOrder(order, tracked, check.deps);
  } catch (error) {
    // Preserve synchronous startup refusals for existing callers. With asynchronous engine cleanup,
    // the closed handle's done must own the refusal until final observation has settled.
    if (!check.deps.beforeInstructionEnd) {
      check.end();
      throw error;
    }
    return {
      followUp: () => {}, interrupt: async () => {}, close: () => {},
      queued: () => 0, active: () => false, closed: () => true,
      done: finishInstructionObservation(async () => { throw error; }, check, tracked),
    };
  }
  return { ...run, done: finishInstructionObservation(
    async () => ({ ...await run.done, provider, ...(run.claudeBilling ? { claudeBilling: run.claudeBilling } : {}) }), check, tracked,
  ) };
}

/** Await final engine cleanup on both success and failure without replacing an SDK error. */
async function finishInstructionObservation(
  source: () => Promise<RunResult>,
  check: ReturnType<typeof beginInstructionCheck>,
  handlers: RunHandlers,
): Promise<RunResult> {
  let result: RunResult;
  try {
    result = await source();
  } catch (error) {
    await finish();
    throw error;
  }
  return await finish() ? result : { ...result, ok: false, instructionObservation: "unavailable" };

  async function finish(): Promise<boolean> {
    let available = true;
    try {
      await check.deps.beforeInstructionEnd?.();
    } catch {
      available = false;
      // Fixed metadata only: cleanup errors may contain private paths or model/tool inputs.
      observe(() => handlers.onEvent?.("instruction_observation_unavailable", { stage: "before_instruction_end" }));
    }
    return check.end(available) && available;
  }
}

/** Pin the choice before starting any work. No-key API runs fail before query() or instruction checks. */
function captureClaudeAuth(deps: RunDeps): RunDeps {
  const claudeAuth = { ...(deps.claudeAuth ?? currentClaudeAuth()) };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  prepareClaudeAuth({ ...env, ...(deps.env ?? {}) }, claudeAuth);
  return { ...deps, claudeAuth };
}

function startClaudeOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): SessionRun {
  deps = resolvedRunDeps(deps, "subscription", handlers);
  if (deps.claudeAuth?.mode === "api") handlers.onEvent?.("worker_claude_auth", { mode: "api", apiKeyEnv: deps.claudeAuth.apiKeyEnv });
  const query: QueryFn = deps.query ?? (realQuery as unknown as QueryFn);
  // Turn tracking: a turn is in flight from the instant the SDK is handed a message (delivered)
  // until that turn's `result` arrives. `active()` reports it, so a caller can tell a worker
  // mid-turn from one sitting idle between turns — which the registry `status` cannot, since a live
  // session stays "running" its whole life.
  //
  // A FLAG, deliberately not a `delivered > completed` counter difference (the shape this used to
  // have): a turn that ends without an SDK `result` — an interrupt, a stream error, the
  // resume-missing restart below — bumped `delivered` only and left the session reporting busy
  // FOREVER, which is how dispatch came to refuse healthy projects with "busy — queued". The flag
  // is cleared at every turn boundary AND when the run ends, so it cannot drift. It lives in this
  // scope so it survives the restart, which recreates the channel.
  //
  // With the CLI's session-state events (SESSION_STATE_EVENTS_ENV, ADR-0007) the flag follows the
  // CLI's own state instead: a `result` while background agents still work is only a turn boundary,
  // and the session stays busy until `session_state_changed: idle`. A CLI that never sends those
  // events keeps the per-`result` rule — `stateEvents` stays false.
  let inTurn = false;
  let stateEvents = false;
  // A turn the engine closed itself (idle grace, below): a late CLI `idle` for it must not settle twice.
  let inferredIdle = false;
  const followups = new WeakMap<SdkUserMessage, number>();
  const activateTurn = () => {
    inferredIdle = false;
    if (inTurn) return;
    inTurn = true;
    observe(() => handlers.onTurnActive?.());
  };
  let firstInput = true;
  const onDeliver = (msg: SdkUserMessage) => {
    clearIdleGrace();
    clearBgWait();
    if (firstInput) {
      firstInput = false;
      observe(() => handlers.onFirstInput?.());
    }
    activateTurn();
    const queuedAt = followups.get(msg);
    if (queuedAt !== undefined && msg.priority) {
      followups.delete(msg); // a rejected resume may replay this same message
      followupTiming(handlers, msg.priority, queuedAt);
    }
  };
  // Wraps (never replaces) the caller's own handlers.
  // The running tool calls and their SDK tasks (ADR-0058): /stop, /bg and the console strip act on them.
  let toolCalls = createToolCalls();
  let shells = createShellFolderLog(); // one per query(): a restart starts a new one
  // K.3: the first `idle` comes right after the turn that started a background shell task, before the task's
  // notification wakes the session. Settle only when no backgrounded call is live; the woken turn's idle settles.
  // A task that never ends is bounded by the worker shell's background wait ceiling (`bgWaitCeilingMs`, 0 = no bound).
  let bgWait: ReturnType<typeof setTimeout> | undefined;
  const clearBgWait = () => {
    if (bgWait) clearTimeout(bgWait);
    bgWait = undefined;
  };
  const settleUnlessBackground = () => {
    clearBgWait();
    clearIdleGrace();
    if (toolCalls.liveBackground().length === 0) {
      handlers.onSettled?.();
      return;
    }
    // The usual next signal is a new turn. If the last task disappears
    // and that wake never comes, allow the same idle grace as a lost idle.
    startIdleGrace("background");
    const ceiling = deps.workerShell?.bgWaitCeilingMs ?? 0;
    if (ceiling > 0) {
      bgWait = setTimeout(() => {
        bgWait = undefined;
        clearIdleGrace();
        handlers.onSettled?.();
      }, Math.min(ceiling, 2_147_483_647));
      bgWait.unref?.();
    }
  };
  // Lost-idle guard (3 Dec 2026, eticket-v3 #1850): with session-state events only the CLI's `idle` ends a
  // turn. When the turn's `result` came, nothing runs (no tool call, no SDK task) and no input is queued, a
  // missing `idle` must not hold the session "in turn" for ever: after `turnIdleGraceMs` the engine ends the
  // turn itself, from those facts. Any later state change or delivery cancels the wait.
  let idleGrace: ReturnType<typeof setTimeout> | undefined;
  let deferred: "result" | "background" | undefined;
  const clearIdleGrace = () => {
    if (idleGrace) clearTimeout(idleGrace);
    idleGrace = undefined;
    deferred = undefined;
  };
  const nothingRunning = () => toolCalls.running().length === 0 && toolCalls.liveTasks() === 0 && channel.queued() === 0;
  const checkIdleGrace = () => {
    if (!deferred) return;
    const graceMs = deps.workerShell?.turnIdleGraceMs ?? TURN_IDLE_GRACE_MS_DEFAULT;
    if (!(graceMs > 0)) return;
    if (!nothingRunning()) {
      if (idleGrace) clearTimeout(idleGrace);
      idleGrace = undefined;
      return;
    }
    if (idleGrace) return;
    idleGrace = setTimeout(() => {
      idleGrace = undefined;
      if (!deferred || ended || !nothingRunning()) return;
      const afterBackground = deferred === "background";
      deferred = undefined;
      if (afterBackground) {
        if (inTurn) return;
        // The original idle already ended the turn. Only settlement was
        // withheld. Do not send a second onTurnEnd or race a late wake.
        inferredIdle = true;
        clearBgWait();
        observe(() => handlers.onEvent?.("session_background_settled", { graceMs }));
        handlers.onSettled?.();
        return;
      }
      if (!inTurn) return;
      observe(() => handlers.onEvent?.("session_idle_inferred", { graceMs }));
      inTurn = false;
      inferredIdle = true;
      observe(() => handlers.onTurnEnd?.());
      settleUnlessBackground();
    }, Math.min(graceMs, 2_147_483_647));
    idleGrace.unref?.();
  };
  const startIdleGrace = (reason: "result" | "background") => {
    clearIdleGrace();
    deferred = reason;
    checkIdleGrace();
  };
  const tracked: RunHandlers = {
    ...handlers,
    // New turn content after a `result` (a queued message the CLI ran with no state change) is work: it
    // cancels the idle grace; that turn's own `result` starts a new one. Stream pulses never cancel it.
    onMessage: (text, kind) => {
      clearIdleGrace();
      handlers.onMessage(text, kind);
    },
    onToolUse: (id, name, input, _shellFolder, mainThread) => {
      clearIdleGrace();
      toolCalls.onToolUse(id, name, input);
      handlers.onToolUse?.(id, name, input, shells.of(id) ?? order.folder, mainThread);
    },
    onToolResult: (id, isError, text, mainThread) => {
      toolCalls.onToolResult(id, text);
      checkIdleGrace();
      handlers.onToolResult?.(id, isError, text, mainThread);
      shells.drop(id);
    },
    onTask: (m) => {
      toolCalls.onTask(m);
      checkIdleGrace();
      if (m.subtype !== "background_tasks_changed") handlers.onTask?.(m);
    },
    onTurnComplete: (result) => {
      if (!stateEvents) inTurn = false;
      handlers.onTurnComplete?.(result);
      if (!stateEvents) {
        observe(() => handlers.onTurnEnd?.());
        settleUnlessBackground();
      } else if (inTurn) {
        startIdleGrace("result");
      }
    },
    onSessionState: (state) => {
      stateEvents = true;
      clearIdleGrace();
      observe(() => handlers.onEvent?.("session_state", { state }));
      handlers.onSessionState?.(state);
      if (state === "idle") {
        if (inferredIdle && !inTurn) {
          inferredIdle = false; // the engine already ended this turn; the CLI's late idle only confirms it
          return;
        }
        inTurn = false;
        observe(() => handlers.onTurnEnd?.());
        settleUnlessBackground();
      } else {
        clearBgWait(); // a woken turn: the task's notification arrived
        activateTurn(); // running, or requires_action (mid-turn, waiting on a permission)
      }
    },
  };
  // The live handle stays valid across a restart (below), so it must always address the CURRENT
  // channel/query — never the dead first pair.
  let channel = createInputChannel(userMessage(order.task), onDeliver);
  let queryObj: QueryObject;
  let closeRequested = false;
  let ended = false; // the run is over: its query has no session left to ask
  let stopped: RunStop | undefined; // set only by interrupt(stop), ADR-0167
  const withStop = (result: RunResult): RunResult => (stopped ? { ...result, stopped } : result);

  const open = async (d: RunDeps) => {
    handlers.onEvent?.("session_start", { folder: order.folder, resume: !!d.resume });
    // Long-running sessions need the CLI's settled signal (see tracked.onSessionState above).
    const withState: RunDeps = { ...d, env: { ...(d.env ?? {}), [SESSION_STATE_EVENTS_ENV]: "1" } };
    shells = createShellFolderLog();
    const options = sdkOptions(order, tracked, withLaunchSkills(runConfig(withState), withState.mainWorkspace?.sdkCwd ?? order.folder), withState.outOfFolderWrites, withState.projectFence, withState.lane, withState.causeGate, { shells, blockOutsideWrites: withState.blockOutsideWrites, sandbox: claudeWorkerSandbox(order, withState), ...runExtras(withState), ...(withState.instructionFiles ? { instructionFiles: withState.instructionFiles, approvedInstructions: withState.approvedInstructions } : {}) });
    if (soloEnabled()) {
      try { await verifySoloLaunch(order, d, options.env as Record<string, string>); }
      catch (err) {
        if (!(err instanceof SoloHold)) throw err;
        closeRequested = true;
        channel.close();
        return heldResult(err.message);
      }
      if (closeRequested) return heldResult("interrupted");
    }
    queryObj = query({ prompt: channel.iterator, options });
    return consumeStream(queryObj, { ...tracked, onTurnComplete: (result) => tracked.onTurnComplete?.(withStop(result)) }, d);
  };

  const done = (async () => {
    const first = await open(deps);
    if (!first.resumeMissing || !deps.resume) {
      channel.stopRecording();
      return first;
    }
    // The resume id is dead (another SDK's, or a pruned transcript). Replay every message this
    // session was given into a fresh channel and start cold ONCE — otherwise each new message
    // resumes the same dead id and the project can never be reached again.
    noteResumeMissing(handlers, order, deps.resume);
    // A stopped run is not started again.
    if (stopped) return { ...first, resumeMissing: undefined };
    const replay = channel.history();
    const [head, ...rest] = replay.length > 0 ? replay : [userMessage(order.task)];
    channel = createInputChannel(head!, onDeliver);
    for (const msg of rest) channel.push(msg);
    channel.stopRecording(); // one restart only
    if (closeRequested) channel.close();
    // Both the SDK's background membership and command handles belong
    // exclusively to the previous CLI process.
    clearIdleGrace();
    clearBgWait();
    toolCalls = createToolCalls();
    return open({ ...deps, resume: undefined });
  })().finally(() => {
    inTurn = false; // the run is over — it cannot still be processing a turn
    clearBgWait();
    clearIdleGrace();
    ended = true;
    observe(() => handlers.onTurnEnd?.());
  }).then(withStop);

  return {
    // The SDK drains this channel eagerly, so a follow-up reaches the CLI as soon as it is pushed.
    claudeBilling: deps.claudeAuth!.mode,
    // "steer" → priority "next" (attached at the running turn's next tool boundary); "after-turn" →
    // "later". The replay path above re-pushes these same messages, priority included.
    followUp: (text, timing) => {
      assertSoloWorker(order, deps);
      const msg = userMessage(text, timing === "steer" ? "next" : "later");
      if (handlers.onEvent) followups.set(msg, performance.now());
      channel.push(msg);
    },
    steersMidTurn: true,
    interrupt: async (stop) => {
      stopped = strongerStop(stopped, stop);
      closeRequested = true;
      if (stop) channel.discard(); // a plain interrupt still drains what was accepted
      channel.close();
      try {
        await queryObj?.interrupt?.();
      } catch {
        // best-effort — the worker may already be ending
      }
    },
    queued: () => channel.queued(),
    active: () => inTurn,
    close: () => {
      closeRequested = true;
      channel.close();
    },
    closed: () => closeRequested || ended,
    contextUsage: async () => {
      const q = queryObj;
      if (!q?.getContextUsage || ended) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<undefined>((resolve) => {
          timer = startLimitTimer(engineTimeouts().contextUsageMs, () => resolve(undefined));
        });
        return toLiveContext(await Promise.race([q.getContextUsage({ detail: "summary" }), timeout]));
      } catch {
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    tools: {
      provider: "claude",
      running: () => toolCalls.running(),
      background: async (toolUseId) => {
        if (!toolCalls.running().some((c) => c.toolUseId === toolUseId)) return { ok: false, reason: "not_running" };
        try {
          const ok = (await queryObj?.backgroundTasks?.(toolUseId)) === true;
          return ok ? { ok, taskId: toolCalls.taskOf(toolUseId) } : { ok, reason: "not_running" };
        } catch (e) {
          return { ok: false, reason: `background tasks are off for this session: ${e instanceof Error ? e.message : String(e)}` };
        }
      },
      // Stop = background the call, then stop its task (the tested SDK path). The task's grandchildren
      // survive stopTask; tool-control.ts sweeps them by the call's marker.
      stop: async (toolUseId) => {
        const wasRunning = toolCalls.running().some((c) => c.toolUseId === toolUseId);
        if (wasRunning) await queryObj?.backgroundTasks?.(toolUseId).catch(() => false);
        let taskId = toolCalls.taskOf(toolUseId);
        for (let i = 0; i < 20 && !taskId; i++) {
          await new Promise((r) => setTimeout(r, 100)); // task_started trails the tool_use briefly
          taskId = toolCalls.taskOf(toolUseId);
        }
        if (!taskId) return { ok: false, reason: wasRunning ? "no SDK task for this call" : "not_running" };
        try {
          await queryObj?.stopTask?.(taskId);
          return { ok: true, taskId };
        } catch (e) {
          return { ok: false, taskId, reason: e instanceof Error ? e.message : String(e) };
        }
      },
      logOf: (toolUseId) => toolCalls.logOf(toolUseId),
      liveBackground: () => toolCalls.liveBackground(),
      taskLogs: () => toolCalls.taskLogs(),
      liveTasks: () => toolCalls.liveTasks(),
    },
    done,
  };
}

function startCodexOrder(
  order: Order,
  handlers: RunHandlers,
  deps: RunDeps = {},
): SessionRun {
  assertCodexLane(deps);
  deps = resolvedRunDeps(deps, "codex", handlers);
  const queue = createTextTurnQueue(order.task);
  let currentAbort: AbortController | undefined;
  let turnSince = 0;
  let interruptRequested = false;
  let closeRequested = false;
  let stopped: RunStop | undefined; // set only by interrupt(stop), ADR-0167
  // A turn is in flight only while consumeCodexTurn runs (Codex processes one turn at a time); idle
  // otherwise. Same `active()` contract as the Claude path so dispatch's busy/idle decision is
  // provider-neutral.
  let turnActive = false;
  const closeQueue = () => {
    closeRequested = true;
    queue.close();
  };

  const done = (async () => {
    handlers.onEvent?.("session_start", { folder: order.folder, resume: !!deps.resume, provider: "codex" });
    const unsupported = codexUnsupportedFields(order, deps);
    if (unsupported.length) handlers.onEvent?.("worker_compat_warning", { provider: "codex", unsupported });
    reportCodexExternalMcp(order, deps, handlers);
    let final: RunResult = { ok: false, sessionId: deps.resume ?? "", summary: "", costUsd: 0 };
    let threadId = deps.resume;
    const spend = createSpendRun("codex", deps, handlers); // one run across the session's turns
    let initialTurn = true;
    let preparingFollowUp = false;
    try {
      for (;;) {
        const next = await queue.next();
        if (next === undefined || interruptRequested) break;
        preparingFollowUp = next.queuedAt !== undefined;
        // The Codex SDK starts a new CLI process for every turn. Each process initializes a new
        // MCP session, so its run-scoped servers need a fresh transport and capability each time.
        const turnDeps = await prepareCodexTurn(order, deps, handlers);
        try {
          const bridges = await codexMcpBridges(turnDeps.deps);
          try {
            const client = await makeCodexClient(turnDeps.deps, order, handlers, bridges, () => interruptRequested);
            if (interruptRequested) break;
            const options = codexThreadOptions(order, turnDeps.deps);
            const thread = threadId ? client.resumeThread(threadId, options) : client.startThread(options);
            const input = codexTurnInput(next.text, turnDeps.deps);
            currentAbort = new AbortController();
            turnSince = Date.now();
            turnActive = true;
            observe(() => handlers.onTurnActive?.());
            observe(() => handlers.onTurnStart?.(1));
            if (next.queuedAt !== undefined) followupTiming(handlers, "turn", next.queuedAt);
            let aborted = false;
            preparingFollowUp = false;
            const turn = await consumeCodexTurn(thread, input, handlers, spend, currentAbort.signal, initialTurn, () => { aborted = true; });
            initialTurn = false;
            final = { ...turn, sessionId: turn.sessionId || threadId || "" };
            if (turn.sessionId) threadId = turn.sessionId;
            turnActive = false;
            observe(() => handlers.onTurnEnd?.());
            currentAbort = undefined;
            // /stop targets only this turn. Never retry its prompt or start
            // another thread. A whole-run interrupt also cancels the backlog.
            const continueStopped = aborted && !!threadId && !turn.sessionConflict && !turn.apiError && queue.queued() > 0;
            if (interruptRequested || (!final.ok && !continueStopped)) {
              closeQueue();
              break;
            }
          } finally {
            await Promise.all(bridges.map((bridge) => bridge.close()));
          }
        } finally {
          await turnDeps.close();
        }
      }
    } catch (err) {
      closeQueue();
      if (turnActive) observe(() => handlers.onTurnEnd?.());
      turnActive = false;
      const reason = err instanceof Error ? err.message : String(err);
      const sessionConflict = isCodexWriterConflict(reason);
      final = { ok: false, sessionId: final.sessionId, summary: reason, costUsd: 0,
        apiError: sessionConflict ? undefined : apiErrorFromCodexMessage(reason),
        ...(sessionConflict ? { sessionConflict: true } : {}),
      };
    }
    if (!interruptRequested && !final.ok) {
      const count = queue.queued() + Number(preparingFollowUp);
      if (count) {
        const notice = `${count} queued ${count === 1 ? "message" : "messages"} did not run. Check progress before resending.`;
        final = { ...final, summary: [final.summary, notice].filter(Boolean).join("\n\n") };
        observe(() => handlers.onEvent?.("worker_followup_undelivered", { provider: "codex", count }));
      }
    }
    if (interruptRequested && !final.summary) {
      handlers.onEvent?.("session_interrupted");
      return { ...final, summary: "interrupted" };
    }
    return final;
  })().finally(closeQueue).then((result): RunResult => (stopped ? { ...result, stopped } : result));

  return {
    followUp: (text) => { assertSoloWorker(order, deps); queue.push(text); }, // Codex runs one turn per input: the timing does not apply
    interrupt: async (stop) => {
      stopped = strongerStop(stopped, stop);
      interruptRequested = true;
      closeQueue();
      currentAbort?.abort();
    },
    queued: () => queue.queued(),
    active: () => turnActive,
    close: closeQueue,
    closed: () => closeRequested,
    // ADR-0058: Codex has no per-command control. Its one "running call" is the current turn; stop ends
    // that turn (the session stays and takes the next input); background is refused.
    tools: {
      provider: "codex",
      running: () => (turnActive ? [{ toolUseId: CODEX_TURN, tool: "turn", summary: "the current Codex turn", since: turnSince }] : []),
      background: async () => ({ ok: false, reason: "Codex workers cannot move a command to the background" }),
      stop: async (toolUseId) => {
        if (toolUseId !== CODEX_TURN || !turnActive || !currentAbort) return { ok: false, reason: "not_running" };
        currentAbort.abort();
        return { ok: true };
      },
    },
    done,
  };
}

/** The pseudo tool-use id of a Codex session's current turn (ADR-0058). */
export const CODEX_TURN = "codex-turn";

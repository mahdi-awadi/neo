// Configuration: .env (secrets) + config.json (structured settings). Env wins.
// Mirrors operant's precedence (env > config.json > defaults) but trimmed.
import { readLeadsCfg, type LeadsCfg } from "./engine/leads-cfg";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Provider } from "./types";
import { DEFAULT_WORKER_TOOL_OUTPUT, parseWorkerToolOutputCfg, type WorkerToolOutputCfg } from "./engine/worker-tool-output";
import { readSoloConfig, type SoloConfig } from "./engine/solo";
import { DEFAULT_CLAUDE_AUTH, readClaudeAuthCfg } from "./engine/claude-auth";
import { type ContextPolicyCfg, CACHE_OBS_WINDOW } from "./engine/context-policy";
import { type AnswersCfg, readAnswersCfg } from "./engine/answer-pins";
import { DEFAULT_LIVENESS_THRESHOLDS, TURN_IDLE_GRACE_MS_DEFAULT, type LivenessThresholds } from "./engine/liveness";
import { CLAUDE_TIER_MODELS, DEFAULT_MODELS } from "./engine/model-resolver";
export { DEFAULT_MODELS } from "./engine/model-resolver";
import type { UpdatesCfg } from "./engine/updater";
import type { FaultCfg } from "./engine/fault";
import type { HealthCfg } from "./engine/health";
import { DEFAULT_SQLITE_BUSY_TIMEOUT_MS } from "./engine/sqlite";
import { DEFAULT_GOVERNOR_CFG, type GovernorCfg } from "./engine/governor";
import { readInstructionFilesCfg, type InstructionFilesCfg } from "./engine/instruction-files";
import { readPlansCfg, type PlansCfg } from "./engine/plans";
import { readCommitFinishCfg, type CommitFinishCfg } from "./engine/commit-finish";
import { readDecisionSettleCfg, type DecisionSettleCfg } from "./engine/decision-settle";
import { readAttentionCfg, type AttentionCfg } from "./engine/producers/engine";
import { readNotesCfg, type NotesCfg } from "./engine/project-notes";
import { readLanesCfg, type LanesCfg } from "./engine/lanes";
import { readPrCfg, type PrCfg } from "./engine/pr-cfg";
import { readProofCfg, type PrReviewCfg, type ResultEvidenceCfg } from "./engine/proof-cfg";
import type { BestOfNCfg } from "./engine/best-of-n";
import { readCustomerSessionsCfg, type CustomerSessionsCfg } from "./engine/customer-session";
import { readSizesCfg, type SizesCfg } from "./engine/order-size";
import { readToolControlCfg, type ToolControlCfg } from "./engine/tool-control";
import { readToolsCfg, type ToolsCfg } from "./engine/tools-catalogue";
import { readProjectMessageCfg, type ProjectMessageCfg } from "./engine/project-message-cfg";
import { readTodoSummaryCfg, type TodoSummaryCfg } from "./engine/todo-summary-cfg";
import { readHistoryCfg } from "./engine/history/cfg";
import { readDeployCfg, readHostsCfg, readNeoEnvCfg, readPolicyCfg, type DeployCfg, type NeoEnvCfg, type PolicyCfg, type RawHost } from "./engine/deploy-cfg";
import { readAutoMemoryCfg, readCorrectionsCfg, readLearnCfg, retiredMemoryKeys, type AutoMemoryCfg, type CorrectionsCfg, type LearnCfg } from "./engine/learn-cfg";
import { readBackupCfg, type BackupCfg } from "./engine/backup/cfg";
import type { HistoryCfg } from "./engine/history/defaults";
import { readWaitingSweepCfg, type WaitingSweepCfg } from "./engine/waiting-sweep";
import { readQuietHoursCfg, type QuietHoursCfg } from "./engine/quiet-hours";
import { readBriefCfg, type BriefCfg } from "./engine/daily-brief";
import { readGoalModeCfg, type GoalModeCfg } from "./engine/goal-mode";
import { readTriggersCfg, type TriggersCfg } from "./engine/triggers";
import { readKindsCfg, type KindsCfg } from "./engine/work-kinds";
import { readMdFilesCfg, type MdFilesCfg } from "./engine/md-file";
import { readRestartCfg, type RestartCfg } from "./engine/producers/restart";
import { readLoopsCfg, type LoopsCfg } from "./engine/loop-cfg";
import {
  readWhatChangedCfg, readIncidentsCfg, readObservabilityCfg, readBisectCfg,
  type WhatChangedCfg, type IncidentsCfg, type ObservabilityCfg, type BisectCfg,
} from "./engine/diagnose-cfg";
import { readCatalogCfg, readChangesetsCfg, type CatalogCfg, type ChangesetsCfg } from "./engine/changeset-cfg";
import { readParallelCfg, readParallelSlots, readDispatchManyCfg, type ParallelCfg, type DispatchManyCfg } from "./engine/parallel-cfg";
import { readVerifyCfg, readNoProgressCfg, readVerbatimOrderCfg, type VerifyCfg, type NoProgressCfg, type VerbatimOrderCfg } from "./engine/verify-cfg";
import {
  readSpendCfg, readBriefsCfg, readContextCfg, readTranscriptsCfg, readSubagentsCfg, readDocsAuditCfg, readReplayCfg, readChangeGateCfg, readWorkerEfficiency,
  type SpendCfg, type BriefsCfg, type ContextCfg, type TranscriptsCfg, type SubagentsCfg, type DocsAuditCfg, type ReplayCfg,
  type SubagentCacheTtl,
} from "./engine/efficiency-cfg";
import { readUsageCfg, type UsageCfg } from "./engine/usage-cfg";
import { DEFAULT_ENGINE_TIMEOUTS, DEFAULT_UPDATE_TIMEOUTS, nonNegMs, readEngineTimeoutsCfg, readUpdateTimeoutsCfg, type EngineTimeoutsCfg, type UpdateTimeoutsCfg } from "./engine/limits";
import { DEFAULT_RUN_COMMAND_CFG, readRunCommandCfg, type RunCommandCfg } from "./engine/run-command";
import { DEFAULT_WORKER_NETWORK_CFG, readWorkerNetworkCfg, type WorkerNetworkCfg } from "./engine/worker-network";
import { DEFAULT_CODEX_OWN_WORK_CFG, readCodexOwnWorkCfg, type CodexOwnWorkCfg } from "./engine/codex-own-work";
import { readSandboxCfg, type SandboxCfg } from "./engine/autonomous-sandbox";
import { readUnknownToolJudgeCfg, type UnknownToolJudgeCfg } from "./engine/unknown-tool-judge";
import { readGithubCfg, type GithubCfg } from "./engine/producers/github";
import { readProjectsCfg, type ProjectCfg } from "./engine/producers/git";
import { DISPATCH_SPIN_DIGESTS_DEFAULT, TOOL_LOOP_EXEMPT_DEFAULT, TOOL_LOOP_LIMIT_DEFAULT } from "./engine/dispatch-report";
import { isLang, type Lang } from "./frontends/web/langs";
import type { EffortLevel } from "./engine/session-runner";

/** What a bad end does to the rest of a project's todo queue (ADR-0008). */
export type TodoFailurePolicy = "continue" | "pause";
export const TODO_FAILURE_POLICIES: readonly TodoFailurePolicy[] = ["continue", "pause"];
/** Default todo retry backoff (ADR-0027): 15 min, 1 h, 4 h, 12 h — four automatic retries spread over
 *  about 17 hours, long enough to outlast an account or API outage. */
export const TODO_RETRY_BACKOFF_MS_DEFAULT: readonly number[] = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 12 * 60 * 60_000];

/** Reasoning-effort levels accepted by the SDK. */
export type WorkerEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Per-query Claude capability and bounded helper targets (ADR-0108). */
export interface WorkerContextCfg {
  defaultTokens: 200000;
  bigTokens: 200000 | 1000000;
  plannerTokens: 200000 | 1000000;
}
export const DEFAULT_WORKER_CONTEXT: WorkerContextCfg = { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 };
/** Invalid explicit capability values fail closed to 200k. Ordinary work can never opt into 1M. */
export function readWorkerContextCfg(raw: unknown): WorkerContextCfg {
  if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
    return { defaultTokens: 200000, bigTokens: 200000, plannerTokens: 200000 };
  }
  const r = (raw ?? {}) as Record<string, unknown>;
  const capability = (v: unknown, fallback: 200000 | 1000000): 200000 | 1000000 => v === undefined ? fallback : v === 1000000 ? 1000000 : 200000;
  return { defaultTokens: 200000, bigTokens: capability(r.bigTokens, DEFAULT_WORKER_CONTEXT.bigTokens), plannerTokens: capability(r.plannerTokens, DEFAULT_WORKER_CONTEXT.plannerTokens) };
}

/** Per-path worker launch profile. Unset Claude cost fields use explicit role/size defaults.
 *  Fields are applied through the SDK compatibility table; Codex ignores Claude-only controls such
 *  as `skills` and `maxTurns`. */
export interface WorkerProfile {
  model?: string;
  effort?: WorkerEffort;
  /** Claude-only field overrides for a trusted order size; omitted fields retain path precedence. */
  bySize?: Partial<Record<"quick" | "standard" | "big", { model?: string; effort?: WorkerEffort }>>;
  skills?: "all" | string[];
  maxTurns?: number;
  /** W4 (ADR-0090): the cache lifetime of helper-agent prompts; unset = the CLI's own. */
  subagentCacheTtl?: SubagentCacheTtl;
  /** W4: kept limit on helper agents running at once; 0 = no limit, unset = the CLI's own cap. */
  maxConcurrentSubagents?: number;
  /** W4: a whole-number token budget for one task; unset = none. */
  taskBudgetTokens?: number;
  /** Plan P2 2.7: tools this path's Claude workers never get (joined into `disallowedTools`); unset = none. */
  denyTools?: string[];
  /** Plan P2 2.11: read on `workers.company` only — Neo's own MCP tools always loaded (no ToolSearch). Only `true` counts. */
  alwaysLoadNeoTools?: boolean;
}

/** Which model workers run. OPERATOR CHOICE, stated once: before this existed no key set a model
 *  anywhere, so every worker silently took whatever the subscription defaulted to — a cost and
 *  capability change with no config edit and no record. See ADR-0005. */
export interface ModelsCfg {
  /** Fallback for unsized work; configured path/size choices and shipped size/role defaults win.
   *  A real id avoids release-dependent tier aliases. */
  default: string;
  /** Tier word → pinned model id. Lets a profile or a brief keep writing `opus`, while the engine
   *  still sends an id. Per-tier entries merge over the built-in pins, so overriding one tier
   *  leaves the others alone. */
  aliases: Record<string, string>;
}

/** `governor` read with a per-key merge: setting one key keeps the defaults of the others; `instructionFiles` is
 *  validated by its own reader (ADR-0094). */
export function readGovernorCfg(raw: unknown): GovernorCfg & { instructionFiles: InstructionFilesCfg } {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const { instructionFiles, ...rest } = o;
  return { ...DEFAULT_GOVERNOR_CFG, ...(rest as Partial<GovernorCfg>), instructionFiles: readInstructionFilesCfg(instructionFiles) };
}

export type WorkerPathName =
  | "company" | "project" | "dispatch" | "loop" | "judge" | "ingress" | "handoff" | "secretary" | "consult" | "review" | "tester" | "review-vote";

/** Worker shell timeouts in ms; 0 = no limit. `bgWaitCeilingMs` is Claude Code's
 *  `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (how long a print-mode run waits for background tasks); 0 = wait indefinitely. */
export interface WorkerShellCfg {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  bgWaitCeilingMs: number;
  /** After a turn's `result` with no live tool call, no live task and no queued input, how long the engine
   *  waits for the CLI's `idle` before it treats the turn as ended itself (eticket-v3 #1850, 3 Dec 2026:
   *  a lost idle held a finished session "in turn" for 16 h). 0 = off. Absent = 180000. */
  turnIdleGraceMs?: number;
}

/** No limit for either Claude Code shell timeout, and no ceiling on waiting for background tasks. */
export const DEFAULT_WORKER_SHELL: WorkerShellCfg = { defaultTimeoutMs: 0, maxTimeoutMs: 0, bgWaitCeilingMs: 0 };

/** The customer/ingress path (customer-driven work must not run unbounded; the operator has not decided its
 *  limits): its own shell bounds (the Claude CLI's stock 2 min / 10 min, and a 10 min background wait) and a stall bound. */
export interface IngressCfg {
  workerShell: WorkerShellCfg;
  stallMs: number;
}

export const DEFAULT_INGRESS: IngressCfg = {
  workerShell: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000, bgWaitCeilingMs: 600_000 },
  stallMs: 300_000,
};

export interface NeoConfig {
  /** Claude defaults to the subscription; API credits are an explicit operator choice. No secrets here. */
  solo?: SoloConfig;
  claudeAuth?: import("./engine/claude-auth").ClaudeAuthCfg;
  telegramToken: string;
  telegramAllowFrom: number[];
  geminiApiKey: string;
  geminiEmailModel?: string;
  /** The bot's @username (no leading @) — required by the web console's Telegram Login Widget.
   *  From BOT_USERNAME env; when empty the daemon resolves it via getMe at startup. */
  botUsername: string;
  /** OPERATOR CHOICE — the high-priority "Decisions" Telegram chat/group the operator keeps
   *  UNMUTED. DECISION/ALERT lines (blocking questions, escalations, failures) route here while the
   *  normal DM stays a muted firehose for PROGRESS/DONE. From DECISIONS_CHAT_ID env, then config.json.
   *  Unset → decisions still get tagged, persisted, and reminded, but they post to the admin DM
   *  (today's behavior). See docs/superpowers/specs/2026-09-03-priority-decisions-secretary-design.md. */
  decisionsChatId?: number;
  /** Interface the web operator console binds. Default 127.0.0.1 (localhost only — put a reverse
   *  proxy / TLS front door like Traefik in front). Set WEB_HOST to a bridge IP to expose it. */
  webHost: string;
  /** Port the web operator console listens on (WEB_PORT env). Default 3003. */
  webPort: number;
  /** When the web console cannot bind (e.g. its Docker bridge IP is not up yet after a reboot), retry
   *  this often instead of exiting — Telegram keeps working meanwhile. Default 15s. */
  webBindRetryMs: number;
  /** Public HTTPS base URL the console is reached at (e.g. https://neo.example.com), used for the
   *  startup hint only. From PUBLIC_URL env; empty → no public URL is advertised. */
  publicUrl: string;
  /**
   * Provider routing, kept in config so the operator can choose the worker SDK without
   * a code rewrite. Defaults encode the compliance firewall.
   */
  providers: { ownWork: Provider; customerWork: Provider };
  /** Fraction of the Claude subscription pool reserved for Neo's interactive use. */
  subscriptionInteractiveReservePct: number;
  /** Root directory that holds the operator's project repos — the New-project picker scans it, the
   *  company `dispatch` tool resolves project names under it, and custom loops are fenced to it.
   *  From WORK_ROOT env. Default "/home". */
  workRoot: string;
  /** The always-on "company" / chief-of-staff workspace (its own gitignored folder with a CLAUDE.md).
   *  From COMPANY_FOLDER env. Default "<repo>/agent" (i.e. an `agent/` dir next to the daemon). */
  companyFolder: string;
  /** OPERATOR CHOICE (2026-10-02): a project Neo sees for the first time starts trusted (full
   *  auto-approve), as if the operator had sent `/trust on` for it. Projects seen before the
   *  default existed keep their state, and `/trust off` is remembered — never re-trusted. Customer
   *  work never carries trust regardless. Default true. */
  trustNewProjects: boolean;
  /** Per-window USD budget for background SDK work (the budget guard). */
  budgetWindowUsd: number;
  /** Rolling budget window in ms (default 5h, matching the subscription's usage window). */
  budgetWindowMs: number;
  /** Shared secret for machine-to-machine POST /agent/ingress (from AGENT_INGRESS_SECRET env). */
  agentIngressSecret: string;
  /** Its own secret for POST /inbox (from INBOX_INGEST_SECRET env); empty = use agentIngressSecret. */
  inboxIngestSecret?: string;
  /** Customer-reply gateway /send endpoint — Neo POSTs an approved inbox reply here to email it
   *  (Neo itself holds no email/Cloudflare creds). From GATEWAY_SEND_URL env; empty → sending off. */
  gatewaySendUrl: string;
  /** Idle-close threshold for NORMAL projects in ms (the company is exempt). Default 24h. */
  idleCloseMs: number;
  /** Google Stitch MCP API key (from STITCH_API_KEY env). When set, OPERATOR workers get the
   *  Stitch design-generation MCP server; the customer/ingress path never does (compliance). */
  stitchApiKey: string;
  /** Path to the codebase-memory MCP binary; when set, OPERATOR workers get the codebase-memory
   *  server (from CODEBASE_MEMORY_BIN env). Empty → off. Customer/ingress path never gets it. */
  codebaseMemoryBin: string;
  /** Bounded wait (ms) for an engine-side codebase-memory index_repository before a dispatch
   *  proceeds anyway (best-effort). Default 5 min. */
  codebaseMemoryIndexTimeoutMs: number; // ms; engine guard, default 300000; 0 = no limit
  /** Booking link the customer-reply CTA points at, so customers pick a meeting time themselves
   *  (from MEETING_LINK env). Empty → the reply invites them to propose times instead. */
  meetingLink: string;
  /** Customer-facing business name the email replies sign off as (from BUSINESS_NAME env).
   *  Empty → the reply signs off generically as "the business"; never as "Neo". */
  businessName: string;
  /** When true (default), the daemon runs the loop scheduler. Disable with NEO_LOOP_SCHEDULER=0. */
  loopSchedulerEnabled: boolean;
  /** The disk guard (ADR-0068): a heartbeat step that runs the installed disk kit's Tier A under disk
   *  pressure and in its daily hour, and alerts before the disk is full. Its thresholds live in the kit's
   *  config; here only on/off (NEO_DISK_GUARD=0) and the installed kit's folder. */
  diskGuard?: { enabled: boolean; kitDir: string };
  /** Abort a dispatched sub-run that has produced NO activity for this long (ms). Default 0 = OFF
   *  (operator order 2026-11-06: no limit the operator did not set). When on, a run with a live command
   *  process or a backgrounded task is never aborted. A dispatch has no wall-clock limit (ADR-0007). */
  dispatchStallMs: number;
  /** Claude Code's shell timeouts for every worker (BASH_DEFAULT_TIMEOUT_MS / BASH_MAX_TIMEOUT_MS), ms.
   *  0 = no limit (mapped to the largest timer delay). */
  workerShell: WorkerShellCfg;
  /** Bounds for the customer/ingress path (see IngressCfg); absent = the bounded defaults. */
  ingress?: IngressCfg;
  /** Grace window (ms) after the stall limit fires: the worker is told to commit green work + write
   *  a WIP note before the hard abort. Default 75 s. */
  dispatchGraceMs: number;
  /** Progress-digest interval (ms) for a running dispatch — one line to the operator and to the live
   *  dispatcher (the company), only when there was activity since the last one. 0 turns digests
   *  off. Default 10 min. */
  dispatchProgressMs: number;
  /** Spinning dispatch (spec §8.1): this many progress digests in a row with the same fingerprint
   *  (activity, note, HEAD) alert the operator and the dispatcher once. Optional like `plans`;
   *  `loadConfig` always fills it (default 3). */
  dispatchSpinDigests?: number;
  /** On a spin: "alert" (default) only alerts; "wrapup" also sends the stall limit's wrap-up. */
  dispatchSpinPolicy?: "alert" | "wrapup";
  /** The same tool call (tool + exact input + same output) this many times in a row inside one turn →
   *  the spin alert. A Bash wait loop (sleep / read -t) is not counted; the digest alert is its
   *  backstop. Default 8. */
  toolLoopLimit?: number;
  /** Tools never counted by the tool-loop guard (polling a background job is waiting). Default
   *  ["BashOutput", "TaskOutput"]. */
  toolLoopExempt?: string[];
  /** At boot, a dispatch started within this window (ms) that never recorded its end was cut short
   *  by the restart/crash: its end is recorded and the dispatcher gets a report with its stop
   *  point. Default 24 h. */
  dispatchRecoverWindowMs: number;
  /** What a project's todo queue does when a todo ends badly (failed, stall-aborted, killed, cut
   *  short by a reload or restart): `continue` with the next todo and report the failure, or `pause`
   *  the queue until it is resumed (ADR-0008). Default `continue`; any other value fails closed to it. */
  todoOnFailure: TodoFailurePolicy;
  /** Optional queue instrumentation and boot recovery switches. Read at daemon startup. */
  todoTiming?: boolean;
  todoAutoReclaim?: boolean;
  /** The backoff (ms per retry) before a todo that ended for a passing reason re-runs (ADR-0027). The
   *  number of automatic retries is DERIVED from its length. `[]` turns automatic retries off. Any value
   *  that is not an array of positive numbers fails closed to the default. */
  todoRetryBackoffMs: readonly number[];
  /** A queued todo that has waited this long (ms) without starting raises ONE attention item that says why
   *  (bug 2026-11-12). `0` turns the alert off; a value that is not a number >= 0 fails closed to the default. */
  todoWaitAlertMs: number;
  /** A silent command that uses no CPU in front of a queued todo is stopped after this long (ADR-0167); 0 = alert only. */
  queueHungHolderMs?: number;
  /** Where Neo keeps its handoff notes (ADR-0029) — OUTSIDE every project repo, so Neo never writes a
   *  project's own HANDOFF.md. A relative path resolves against the daemon's working folder (/home/neo).
   *  Default data/handoffs. */
  handoffNotesDir: string;
  /** Second-tier API-throttle backoff ladder (ms per attempt) — the wait before re-sending a
   *  rate-limited brief when the API gave no real reset time. The number of automatic retries is
   *  DERIVED from this array's length (not a separate knob). Default [30s, 2m, 8m]. */
  apiRetryLadderMs: number[];
  /** Jitter magnitude (0-1) applied to every retry wait so co-throttled workers don't sync up:
   *  ladder waits get ±frac, reset-based waits get +frac (upward only). Default 0.2 (±20%). */
  apiRetryJitterFrac: number;
  /** ADR-0060: when a turn goes through, the same provider's other limit-held runs wake early instead
   *  of waiting for their reset (the limit is gone). Default true. */
  apiLimitWakeEarly?: boolean;
  /** ADR-0060: each early-woken run waits a random 0..this ms first, so they do not re-send at once.
   *  Default 30 s. */
  apiLimitWakeJitterMs?: number;
  /** ADR-0061: the chief of staff's `project_message` — at most `maxChars` per message (longer is new
   *  work: dispatch) and `perProjectPerHour` delivered per project. Read by readProjectMessageCfg. */
  projectMessage?: ProjectMessageCfg;
  /** ADR-0063: the `planner` subagent every dispatch, project and loop run gets for its DESIGN phase and final
   *  review — the strongest model at the highest effort. `model` is a tier alias or an id; the engine pins
   *  an alias to its id through `models.aliases` (ADR-0005). Read by readPlannerCfg. */
  planner?: PlannerCfg;
  /** ADR-0083: the `implementer` subagent the same runs get — the lead (main worker) hands it one small,
   *  self-contained build step, so the code-writing tokens run on a cheaper model. Same shape and pinning as
   *  `planner`. Read by readImplementerCfg. */
  implementer?: PlannerCfg;
  /** ADR-0059: the AI summary of each new todo (`ai`, `model`, `effort`, `timeoutMs`). Read by readTodoSummaryCfg. */
  todoSummary?: TodoSummaryCfg;
  /** ADR-0067: the task history (hybrid search over past work). Secrets are named by their env variables
   *  (`embedder.keyEnv`, `vectors.urlEnv`, `vectors.keyEnv`), never written here. Read by readHistoryCfg. */
  history?: HistoryCfg;
  /** ADR-0100: the project's auto-memory folder (load limit, health, tidy). Read by readAutoMemoryCfg. */
  autoMemory?: AutoMemoryCfg;
  /** ADR-0100: operator corrections and the `corrections-review` loop. Read by readCorrectionsCfg. */
  corrections?: CorrectionsCfg;
  /** Plan v2 track L (ADR-0119): skill drafts from verified orders and their golden gate. Read by readLearnCfg. */
  learn?: LearnCfg;
  /** `memory.*` keys config.json still sets: the section is retired (ADR-0100), ignored, and named in a boot alert. */
  retiredMemoryKeys?: string[];
  /** Config values the readers refused and read as their defaults (W4 F.3: `transcripts.localGc` without the archive).
   *  The daemon records each one at boot through `recordConfigRefusals`. */
  configRefusals?: Array<{ key: string; detail: string }>;
  /** ADR-0067 Decision 8: the snapshot backup of Neo's SQLite files (`history.db` by default; the ledger
   *  only by the operator's decision). Read by readBackupCfg. */
  backup?: BackupCfg;
  /** Engine-wide hold (ms) on NEW background work after a throttle report, so retries + the
   *  scheduler can't amplify a rate-limit storm. Default 60 s. */
  apiCooldownMs: number;
  /** Reply-route retention cap: max persisted message→project routes (oldest pruned). The ledger
   *  is the source of truth; this only bounds ancient rows. Default 20 000. */
  routeKeep: number;
  /** Diagnostic event-log retention cap: max rows kept in the events table (pruned in batches).
   *  Default 50 000. */
  eventsKeep: number;
  /** Pending-decisions retention cap: max RESOLVED (answered/dismissed) decision rows kept (open
   *  rows are never pruned). Pruned in amortised batches. Default 5 000. */
  decisionsKeep: number;
  /** Tool-action retention cap: max rows kept in the tool_actions table (pruned in batches, like
   *  events, but its own table so busy workers can't push events out). Default 100 000. */
  toolActionsKeep: number;
  /** Secretary digest loop cadence (5-field cron, server-local). The loop reviews the open-decisions
   *  queue and sends ONE consolidated digest to the Decisions channel; SILENT when the queue is empty
   *  (no worker run). Opt-in (disabled by default like other loops). Default every 2h, 08:00–22:00.
   *  From SECRETARY_CRON env, then config.json. */
  secretaryCron: string;
  /** A decision older than this many hours is flagged in the digest as STALE (an escalation the
   *  operator keeps being reminded about). Default 24. */
  secretaryStaleHours: number;
  /** Bounded wait (ms) for a codebase-memory list_projects op (the sibling of
   *  codebaseMemoryIndexTimeoutMs). Default 15 s. */
  codebaseMemoryListTimeoutMs: number;
  /** Default page size for the customer inbox list when a caller omits one (the operator-facing
   *  web console list). Default 100. */
  inboxListDefault: number;
  /** Opt-in private support workflow and narrower optional staff capabilities. */
  support?: { enabled: boolean; staff: boolean; recoveryPolicies?: Record<string, string> };
  /** Replay window of the web console feed (ADR-0014): how many of the newest feed events the
   *  engine keeps for a console that opens or reconnects, and how many rows the page keeps.
   *  Older events drop out (the ledger and Telegram keep the record). Default 500. */
  webFeedWindow: number;
  /** In-memory reply-route cache bound (oldest evicted first). The ledger is the durable source of
   *  truth behind it, so this only sizes the fast front cache. Default 2000. */
  messageRoutesCacheCap: number;
  /** Send each worker tool step ("🔧 Tool: …", "↳ result", "🔓 auto-approved: …") to Telegram.
   *  Default false: those lines were ~86% of outbound volume and got the bot a ~9h 429 ban
   *  (2026-10-01). The ledger and the web console always get them. */
  telegramToolSteps: boolean;
  /** Longest Telegram 429 `retry_after` (ms) the flood gate waits out and retries; a longer one
   *  holds sends to that chat until it lifts (frontends/telegram-flood.ts). Default 30 s. */
  telegramFloodMaxWaitMs: number;
  /** Backoff before one retry of an idempotent Telegram plan-card caption edit after a transient
   *  gateway response. A bad value keeps the dev-safe default of 250 ms. */
  telegramPlanEditRetryMs?: number;
  /** Thresholds behind the DERIVED session state (working/quiet/idle/awaiting-operator/wedged) the
   *  operator and the company session are shown. See engine/liveness.ts + ADR 0003. Optional:
   *  absent ⇒ DEFAULT_LIVENESS_THRESHOLDS at the point of use, so no caller has to thread it. */
  liveness?: LivenessThresholds;
  /** Governor knobs: out-of-folder writes + approval reminders/timeout (ADR-0012). Optional like
   *  `liveness`: absent ⇒ writes "ask" (fail closed); `loadConfig` always fills the defaults. */
  governor?: GovernorCfg;
  /** Message refs (spec §4.3): `showRefs` "auto" puts ` · m4f2` on acks, a turn's first reply and
   *  result-like lines; "off" hides them. Optional like `governor`; `loadConfig` always fills it. */
  trace?: TraceCfg;
  /** The plan registry (ADR-0019): where plans live, whether new versions are sent, the size cap and
   *  the Execute brief. Optional like `trace`; `loadConfig` always fills it. */
  plans?: PlansCfg;
  /** The commit finish (ADR-0037): a dispatch run that settles with its own changes uncommitted is
   *  asked once, in the same session, to commit them. `enabled` (default true), `ignore` (repo-relative
   *  globs never counted: the handoff notes). Optional like `plans`; `loadConfig` always fills it. */
  commitFinish?: CommitFinishCfg;
  /** Settle stale decisions (ADR-0038, ADR-0054): a decision asked again, or whose plan is settled, is
   *  superseded, so its thread stops waiting. A chat answer is recorded by the `decision` tool.
   *  Optional like `plans`; `loadConfig` always fills it. */
  decisionSettle?: DecisionSettleCfg;
  /** Attention items (ADR-0018): how long a paused queue, a waiting thread or an open decision may
   *  last before it needs the operator. Optional like `plans`; `loadConfig` always fills it. */
  attention?: AttentionCfg;
  /** Card housekeeping and list rows (ADR-0102). Optional like `plans`; `loadConfig` always fills it. */
  cards?: CardsCfg;
  /** Project notes (ADR-0043): sizes, caps and the notes block's bounds. Optional like `plans`;
   *  `loadConfig` always fills it. */
  notes?: NotesCfg;
  /** Side lanes (ADR-0057): the switch, caps and the `code` worktree root. Optional like `plans`;
   *  `loadConfig` always fills it. */
  lanes?: LanesCfg;
  /** PR links, rounds, dependency updates and the merge notice (ADR-0097). Optional like `plans`;
   *  `loadConfig` always fills it. Every switch is off by default. */
  pr?: PrCfg;
  /** Customer sessions (ADR-0093): slot cap, default kind and the code branch prefix. Optional like
   *  `plans`; `loadConfig` always fills it. */
  customerSessions?: CustomerSessionsCfg;
  /** Order sizes (ADR-0072): the switch, the default, the override phrases, each size's limits and the
   *  upgrade guard's rules. Optional like `plans`; `loadConfig` always fills it. */
  sizes?: SizesCfg;
  /** Stop or background one running tool call (ADR-0058): kill grace, Telegram notice, Docker socket.
   *  Optional like `plans`; `loadConfig` always fills it. */
  toolControl?: ToolControlCfg;
  /** The shared tools catalogue (ADR-0044): relay switch and caps, card limits, search knobs. Optional like
   *  `plans`; `loadConfig` always fills it. */
  tools?: ToolsCfg;
  /** The waiting sweep (ADR-0045): re-judge delay and reminder size. */
  waitingSweep?: WaitingSweepCfg;
  /** Quiet hours (plan v2 T.2): inside the window only alerts go out at once; listed priorities wait for the
   *  next digest. Off by default. Optional like `plans`; `loadConfig` always fills it. */
  quietHours?: QuietHoursCfg;
  /** Pin the answer to an operator question in Telegram (ADR-0127). */
  answers?: AnswersCfg;
  /** The daily brief (plan v2 T.3): the attention digest carries old decisions, notes triage, pace, overnight
   *  runs and the race line. Off by default. Optional like `plans`; `loadConfig` always fills it. */
  brief?: BriefCfg;
  /** Goal mode's budget (plan v2 T.4): rounds and tokens over one continuation chain. Used only by a todo
   *  submitted with `execution: "goal"`. Optional like `plans`; `loadConfig` always fills it. */
  goalMode?: GoalModeCfg;
  /** Outside triggers (plan v2 T.1, ADR-0118): POST /hooks/<name> starts a loop or files a todo. Off by default.
   *  Optional like `plans`; `loadConfig` always fills it. */
  triggers?: TriggersCfg;
  /** Markdown file links in the console (ADR-0046): the readable roots and the size cap. Optional like
   *  `plans`; `loadConfig` always fills it (roots default to `[workRoot]`). */
  mdFiles?: MdFilesCfg;
  /** Restart-gated work (spec §8.4, `/gated`): the branch prefixes that count as work waiting to
   *  merge. Optional like `plans`; `loadConfig` always fills it. */
  restart?: RestartCfg;
  /** The bounded command runner every engine-run command uses (timeout, output cap, kill grace). */
  runCommand?: RunCommandCfg;
  /** Public networking for own-work workers; customer and restricted workers remain isolated. */
  workerNetwork?: WorkerNetworkCfg;
  /** Ordinary operator Codex development permissions; restricted lineage remains excluded. */
  codexOwnWork?: CodexOwnWorkCfg;
  /** Autonomous runs in the OS sandbox (plan v2 S.1, ADR-0117). Optional; `loadConfig` always fills it (off). */
  sandbox?: SandboxCfg;
  /** The unknown-tool second opinion on loops (plan v2 S.3). Optional; `loadConfig` always fills it (off). */
  unknownToolJudge?: UnknownToolJudgeCfg;
  /** Engine-internal guards + the worktree git bound (ms). See `readEngineTimeoutsCfg`. */
  engineTimeouts?: EngineTimeoutsCfg;
  /** W4 efficiency (ADR-0090, spec §14). All optional; `loadConfig` always fills them. */
  spend?: SpendCfg;
  /** P0 meter and pace (ADR-0113): direct-session meter, plan reading, pace, alerts, direct guard. `loadConfig` always fills it. */
  usage?: UsageCfg;
  briefs?: BriefsCfg;
  context?: ContextCfg;
  transcripts?: TranscriptsCfg;
  subagents?: SubagentsCfg;
  /** Plan P2 2.2, 2.5, 2.9, 2.13 and v2 M.1 (ADR-0122): the lead knobs. All off by default. */
  leads?: LeadsCfg;
  /** Kinds of work beyond code (ADR-0121): the router and the checks. Off by default; `loadConfig` always fills it. */
  kinds?: KindsCfg;
  docsAudit?: DocsAuditCfg;
  replay?: ReplayCfg;
  /** Golden-set change gate (ADR-0114): `auto` | `warn` | `off`. */
  changeGate?: { mode: "auto" | "warn" | "off" };
  /** Verified-done (W1 spec §10): modes, retries, clean-checkout verification. Default mode `off`. */
  verify?: VerifyCfg;
  /** Plan v2 Q.1: a code order's result links one engine-written evidence file. Off by default. */
  resultEvidence?: ResultEvidenceCfg;
  /** Plan v2 Q.3: the projects whose linked PRs get the measured reviewer (`prProjects`, empty by default). */
  review?: PrReviewCfg;
  /** Plan v2 Q.4 (ADR-0120): best of N for big risky orders. Off by default; not wired to the queue while W8 is dormant. */
  bestOfN?: BestOfNCfg;
  /** Repeated-failing-command detector (W1 spec §10). Off by default. */
  noProgress?: NoProgressCfg;
  /** Keep the operator's order text verbatim in the brief (W1 spec §10). Off by default. */
  verbatimOrder?: VerbatimOrderCfg;
  /** W2 (find-the-bug spec §11). All optional; `loadConfig` always fills them. */
  loops?: LoopsCfg;
  whatChanged?: WhatChangedCfg;
  incidents?: IncidentsCfg;
  observability?: ObservabilityCfg;
  bisect?: BisectCfg;
  /** The repo scan (spec §7): how often git + GitHub are read for every tracked repo, and how long one
   *  git/gh call may take. Optional like `plans`; `loadConfig` always fills it. */
  github?: GithubCfg;
  /** Per-project scan + explicit Codex Docker workflow settings by project name (spec §7).
   * No repo, branch, label or Docker socket name is in code. */
  projects?: Record<string, ProjectCfg>;
  /** ADR-0095: named hosts (remote over SSH, or the one local host). Read by readHostsCfg; a key path with `~`, `..`
   *  or a link out of `.ssh` drops the host. */
  hosts?: Record<string, RawHost>;
  /** ADR-0095: the deploy domain. Everything off by default (`enabled: false`). Read by readDeployCfg. */
  deploy?: DeployCfg;
  /** ADR-0095: the prod-rules policy (`prodRules` off | observe | enforce). Read by readPolicyCfg. */
  policy?: PolicyCfg;
  /** ADR-0103 (W6): the service catalogue (`neo.yaml`) scan. Off by default. Read by readCatalogCfg. */
  catalog?: CatalogCfg;
  /** ADR-0103 (W6): cross-project change-sets. Off by default; needs `catalog.enabled`. Read by readChangesetsCfg. */
  changesets?: ChangesetsCfg;
  /** ADR-0109 (W8): missing project entries mean one main slot. No runtime concurrency by default. */
  parallelSlots?: Record<string, number>;
  /** W8 owned-worktree/check prerequisites; shares the existing lanes root and host cap. */
  parallel?: ParallelCfg;
  /** W8 batch tool/admission, disabled by default. */
  dispatchMany?: DispatchManyCfg;
  /** ADR-0095: the NEO_ENV switch (default off). Read by readNeoEnvCfg. */
  neoEnv?: NeoEnvCfg;
  /** Set by the daemon at boot from the project registry (`localEnv()`), never read from a file: the value of `NEO_ENV` for workers. */
  localEnv?: string;
  /** The web console's language when the operator has not picked one (its EN | ع switch sets a
   *  cookie): "en" or "ar". Optional like `trace`; `loadConfig` always fills it. */
  consoleLang?: Lang;
  /** Alert when a running session has produced NO ACTIVITY for this long (ms). Default 10 min. */
  stuckAfterMs: number;
  /** Alert when one activity label has run this long (ms). Default 20 min. */
  longTurnAlertMs: number;
  /** How long a /reload waits for running tasks before it drains anyway (ms). Absent = 30 min. */
  reloadWaitMaxMs?: number;
  /** Re-alert about the same session only after this long (ms). Default 15 min. */
  alertRepeatMs: number;
  /** Graceful reload: bounded wait (ms) for running turns to wrap up before the hard interrupt.
   *  Default 90 s. */
  drainWindowMs: number;
  /** Context policy: signals, verdicts, and safe boundaries for session lifecycle management. */
  contextPolicy: ContextPolicyCfg;
  /** Which model workers run: one pinned default plus the tier→id alias map. From NEO_WORKER_MODEL
   *  env (default only), then config.json, then the pins in `CLAUDE_TIER_MODELS`. See ADR-0005. */
  models: ModelsCfg;
  /** Per-launch-path configured overrides. Size and role cost defaults remain separate immutable
   *  resolver fallbacks, so an omitted field never masquerades as an explicit override. */
  workers: Record<WorkerPathName, WorkerProfile>;
  /** Per-query Claude context capability, ordinary 200k with explicit big exceptions. */
  workerContext: WorkerContextCfg;
  /** Model-facing Claude tool results, with recoverable private artifacts. */
  workerToolOutput: WorkerToolOutputCfg;
  /** Extra env vars for every spawned worker, merged over process.env after provider filtering.
   *  Claude Code knobs (e.g. CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, MAX_MCP_OUTPUT_TOKENS,
   *  CLAUDE_CODE_SUBAGENT_MODEL) are applied only on the Claude adapter. */
  workerEnv: Record<string, string>;
  /** The toolchain updater (ADR-0009): schedule, per-category auto-apply, breaking-change hold, and
   *  where each managed item comes from. Per-key merge over `DEFAULT_UPDATES`. */
  updates: UpdatesCfg;
  /** Engine faults (ADR-0010): how a caught error is deduplicated, capped and handed to the company. */
  faults: FaultCfg;
  /** The self-health check (ADR-0010): event-loop lag, memory, ledger reachability. */
  health: HealthCfg;
  /** How long a SQLite store waits on a locked database before the write fails (ms). Default 5 s. */
  sqliteBusyTimeoutMs: number;
}

export interface TraceCfg {
  showRefs: "auto" | "off";
}

/** Card housekeeping and list rows (ADR-0102, spec §12): how long the action journal and the posted-card records are
 *  kept, and how many of the newest posted messages of one subject are redrawn when it changes. */
export interface CardsCfg { journalKeepDays: number; postsKeepDays: number; postsPerSubject: number }
export const DEFAULT_CARDS_CFG: CardsCfg = { journalKeepDays: 90, postsKeepDays: 7, postsPerSubject: 5 };

/** Config `cards` from config.json: each positive whole number is kept, anything else is the default. */
export function readCardsCfg(raw: unknown): CardsCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CARDS_CFG;
  return {
    journalKeepDays: wholeAtLeast(r.journalKeepDays, 1, d.journalKeepDays),
    postsKeepDays: wholeAtLeast(r.postsKeepDays, 1, d.postsKeepDays),
    postsPerSubject: wholeAtLeast(r.postsPerSubject, 1, d.postsPerSubject),
  };
}

/** Shipped ref display (spec §4.3): refs on. */
export const DEFAULT_TRACE: TraceCfg = { showRefs: "auto" };

/** Shipped fault policy (ADR-0010): one alert per fault signature per 15 min, at most 6 distinct
 *  fault alerts an hour, and (deduplicated) faults queued for the company to investigate — at most 3
 *  an hour, so a fault the company's own reply re-triggers cannot loop. */
export const DEFAULT_FAULTS: FaultCfg = { dedupeMs: 15 * 60_000, maxAlertsPerHour: 6, companyHandoff: true, maxHandoffsPerHour: 3 };
/** Shipped health thresholds (ADR-0010): sample each minute; 2 s of timer drift or 2 GB resident
 *  memory is degraded. */
export const DEFAULT_HEALTH: HealthCfg = {
  everyMs: 60_000,
  lagWarnMs: 2_000,
  rssWarnMb: 2_048,
  // Lag damping (operator 2026-11-20, after 200+ degraded/recovered pairs): alert only on 3 bad samples in a
  // row, recover on 3 good ones, one alert per 30 min, a digest after 10 unsent spikes.
  lagSustainSamples: 3,
  lagRecoverSamples: 3,
  lagAlertCooldownMs: 30 * 60_000,
  lagDigestSpikes: 10,
};

/** Config `health` from config.json: the three thresholds merge as given; each lag-damping knob is kept only when a valid whole number. */
export function readHealthCfg(raw: unknown): HealthCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_HEALTH;
  return {
    ...d,
    ...(r as Partial<HealthCfg>),
    lagSustainSamples: wholeAtLeast(r.lagSustainSamples, 1, d.lagSustainSamples),
    lagRecoverSamples: wholeAtLeast(r.lagRecoverSamples, 1, d.lagRecoverSamples),
    lagAlertCooldownMs: wholeAtLeast(r.lagAlertCooldownMs, 0, d.lagAlertCooldownMs),
    lagDigestSpikes: wholeAtLeast(r.lagDigestSpikes, 0, d.lagDigestSpikes),
  };
}

/** The shipped updater policy (ADR-0009). OPERATOR CHOICES: check daily, apply what is safe, HOLD a
 *  release whose notes flag a breaking change until `/updates apply <item>`. The SDK bump only ever
 *  lands on `baseBranch` after tsc + tests are green; nothing restarts the daemon. */
export const DEFAULT_UPDATES: UpdatesCfg = {
  enabled: true,
  everyMs: 24 * 60 * 60 * 1000,
  autoApply: { sdk: true, plugins: true, mcp: true },
  holdBreaking: true,
  // A deferred item (a session was running) is retried this soon once the engine is idle.
  retryDeferredMs: 30 * 60 * 1000,
  baseBranch: "main",
  verifyTimeoutMs: 60_000,
  // The one npm-global MCP server Neo launches (dispatch.ts PLAYWRIGHT_MCP).
  npmGlobals: { "playwright-mcp": "@playwright/mcp" },
  codebaseMemory: { repo: "DeusData/codebase-memory-mcp", asset: "codebase-memory-mcp-linux-amd64.tar.gz" },
  timeouts: DEFAULT_UPDATE_TIMEOUTS,
};

/** The shipped model pin (ADR-0005). Exported so anything building a `NeoConfig` — `DEFAULTS`
 *  below, and test fixtures — states the pin once instead of copying the ids around. */
/** The planner subagent's model and effort (ADR-0063). */
export interface PlannerCfg {
  model: string;
  effort: EffortLevel;
}

/** The strongest model the subscription runs without extra usage credits (Opus; Fable is budgeted like
 *  Sonnet and needs credits, docs/sdk-notes.md), at the SDK's deepest effort. */
export const DEFAULT_PLANNER: PlannerCfg = { model: "opus", effort: "max" };

const EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** The implementer subagent's model and effort (ADR-0083): the build steps the lead hands off run on Sonnet. */
export const DEFAULT_IMPLEMENTER: PlannerCfg = { model: "sonnet", effort: "medium" };

/** Config `planner`: a non-blank model and a known effort are kept; anything else is the default. */
export function readPlannerCfg(raw: unknown, fallback: PlannerCfg = DEFAULT_PLANNER): PlannerCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    model: typeof r.model === "string" && r.model.trim() ? r.model.trim() : fallback.model,
    effort: EFFORTS.includes(r.effort as EffortLevel) ? (r.effort as EffortLevel) : fallback.effort,
  };
}

/** Config `implementer` (ADR-0083): the same rules as `planner`, with its own default. */
export function readImplementerCfg(raw: unknown): PlannerCfg {
  return readPlannerCfg(raw, DEFAULT_IMPLEMENTER);
}

/** Default web console replay window (ADR-0014). Exported so the console page can default to it. */
export const DEFAULT_WEB_FEED_WINDOW = 500;

const DEFAULTS = {
  claudeAuth: { ...DEFAULT_CLAUDE_AUTH },
  runCommand: DEFAULT_RUN_COMMAND_CFG,
  workerNetwork: DEFAULT_WORKER_NETWORK_CFG,
  codexOwnWork: DEFAULT_CODEX_OWN_WORK_CFG,
  engineTimeouts: DEFAULT_ENGINE_TIMEOUTS,
  providers: { ownWork: "subscription" as Provider, customerWork: "gemini" as Provider },
  subscriptionInteractiveReservePct: 0.2,
  workRoot: "/home",
  companyFolder: join(process.cwd(), "agent"),
  // Operator choice (2026-10-02): new projects start trusted. See NeoConfig.trustNewProjects.
  trustNewProjects: true,
  webHost: "127.0.0.1",
  webPort: 3003,
  webBindRetryMs: 15_000,
  budgetWindowUsd: 20,
  budgetWindowMs: 5 * 60 * 60 * 1000,
  idleCloseMs: 24 * 60 * 60 * 1000,
  codebaseMemoryIndexTimeoutMs: 300_000,
  dispatchStallMs: 0,
  workerShell: DEFAULT_WORKER_SHELL,
  ingress: DEFAULT_INGRESS,
  dispatchGraceMs: 75 * 1000,
  dispatchProgressMs: 10 * 60 * 1000,
  dispatchRecoverWindowMs: 24 * 60 * 60 * 1000,
  todoOnFailure: "continue" as TodoFailurePolicy,
  todoTiming: true,
  todoAutoReclaim: true,
  todoRetryBackoffMs: TODO_RETRY_BACKOFF_MS_DEFAULT,
  todoWaitAlertMs: 10 * 60 * 1000,
  queueHungHolderMs: 60 * 60 * 1000,
  handoffNotesDir: "data/handoffs",
  // API-throttle recovery policy (see api-retry.ts). These reproduce the pre-config constants
  // exactly, so behavior is byte-identical until an operator overrides them.
  apiRetryLadderMs: [30_000, 120_000, 480_000],
  apiRetryJitterFrac: 0.2,
  apiLimitWakeEarly: true,
  apiLimitWakeJitterMs: 30_000,
  apiCooldownMs: 60_000,
  // Ledger retention caps (see ledger.ts) — operator policy, not a fact; defaults preserve today's.
  routeKeep: 20_000,
  eventsKeep: 50_000,
  decisionsKeep: 5_000,
  toolActionsKeep: 100_000,
  // Secretary digest loop: opt-in (enabledByDefault:false on the LoopDef), so these are only the
  // cadence/staleness knobs. Every 2h during waking hours; a decision older than 24h reads as stale.
  secretaryCron: "0 8-22/2 * * *",
  secretaryStaleHours: 24,
  codebaseMemoryListTimeoutMs: 15_000,
  inboxListDefault: 100,
  webFeedWindow: DEFAULT_WEB_FEED_WINDOW,
  messageRoutesCacheCap: 2_000,
  telegramToolSteps: false,
  telegramFloodMaxWaitMs: 30_000,
  telegramPlanEditRetryMs: 250,
  liveness: DEFAULT_LIVENESS_THRESHOLDS,
  // Operator order (2026-10-06): out-of-folder writes are always approved (ADR-0012).
  governor: DEFAULT_GOVERNOR_CFG,
  stuckAfterMs: 10 * 60 * 1000,
  longTurnAlertMs: 20 * 60 * 1000,
  alertRepeatMs: 15 * 60 * 1000,
  drainWindowMs: 90 * 1000,
  contextPolicy: {
    // ADR-0021: from 31,585 Opus turns. Quality is flat to ~65%; cost per turn is linear, and the
    // 19% of turns above 40% read 41% of all cache tokens. SDK auto-compaction fires at ~97%.
    sweetSpotPct: 0.4,
    checkpointPct: 0.6,
    checkpointTokens: 200000,
    emergencyPct: 0.9,
    handoffNoteMaxChars: 20_000,
    // p75 of measured orientation (model calls before the first edit/commit after a handoff).
    handoffOrientationMaxSteps: 70,
    // ADR-0090: the policy now counts responses; before it counted transcript lines, about two per response.
    maxTurns: 100,
    maxAgeMs: 7 * 24 * 3600 * 1000,
    handoffTimeoutMs: 180_000,
    handoffFailureLimit: 2,
    handoffFailureWindowMs: 1_800_000,
    // ratio: occupancy above which a resume idle past the effective cache TTL is stale enough to
    // hand off (see context-policy.ts ContextPolicyCfg.staleResumePct).
    staleResumePct: 0.35,
    // provider-fact fallback: the provider-documented prompt-cache TTL (1h), used only until
    // enough real observations exist to derive a learned TTL (effectiveCacheTtlMs).
    cacheTtlFallbackMs: 3_600_000,
    // operator choice: minimum observations before the learned TTL is trusted over the fallback.
    cacheTtlMinObservations: 5,
    // operator choice: rolling sample size for the learned-cache-TTL window (references the module
    // constant so the default can never drift from the code's own fallback).
    cacheObsWindow: CACHE_OBS_WINDOW,
  },
  // The pinned worker models (ADR-0005). The ids themselves live in model-resolver.ts so the SDK
  // compatibility table and these defaults can never disagree about what a tier currently means.
  models: DEFAULT_MODELS,
  // Cost defaults live in the worker-profile resolver, never in configured override objects.
  workers: {
    company: {},
    project: {},
    dispatch: {},
    loop: {},
    judge: {},
    ingress: {},
    handoff: {},
    // The secretary reviews the queue on the LATEST model (a config.json override recommends the
    // newest model); the empty default keeps today's model until the operator sets one.
    secretary: {},
    // A consult run answers another agent's question, read-only (ADR-0050 §6). Its tool limits live in
    // worker-profile.ts and its turn cap in notes.questions.consultMaxTurns; the empty default keeps the
    // pinned model until the operator sets one here.
    consult: {},
    // The verification review pass (W1 spec §10); empty keeps the pinned model.
    review: {},
    // The P1 tester run and the review vote passes (spec §7); empty keeps the role model (sonnet, high).
    tester: {},
    "review-vote": {},
  } satisfies Record<WorkerPathName, WorkerProfile>,
  workerContext: { ...DEFAULT_WORKER_CONTEXT },
  workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
  workerEnv: {} as Record<string, string>,
};

/** Minimal `.env` loader (KEY=VALUE lines). Values only fill gaps in process.env. */
export function loadDotEnv(dir: string): string[] {
  const names: string[] = [];
  const p = join(dir, ".env");
  if (!existsSync(p)) return names;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const key = m[1];
    const value = m[2];
    // Bun may already have loaded the file before any code runs, so the key counts as an engine
    // key whether or not it was missing from process.env (ADR-0050 §7). Names only, never values.
    if (!names.includes(key)) names.push(key);
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return names;
}

/** Key names in the engine's own env file at the last loadConfig (names only; the daemon reports them). */
let dotEnvKeys: string[] = [];
export function loadedDotEnvKeys(): string[] { return [...dotEnvKeys]; }

/** Lowercase every key of a record, so a case-insensitive lookup can never miss an operator's entry. */
function lowercaseKeys(o: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
}

/** The context policy from config.json over the defaults. `handoffPct` is the pre-ADR-0021 name of
 *  `sweetSpotPct`: an operator who set it keeps their line, unless they also set the new name. */
function contextPolicyFrom(file: (Partial<ContextPolicyCfg> & { handoffPct?: number }) | undefined): ContextPolicyCfg {
  const { handoffPct, ...rest } = file ?? {};
  return {
    ...DEFAULTS.contextPolicy,
    ...(handoffPct !== undefined ? { sweetSpotPct: handoffPct } : {}),
    ...rest,
    handoffTimeoutMs: nonNegMs(rest.handoffTimeoutMs, DEFAULTS.contextPolicy.handoffTimeoutMs),
    checkpointTokens: typeof rest.checkpointTokens === "number" && Number.isFinite(rest.checkpointTokens) && Number.isInteger(rest.checkpointTokens) && rest.checkpointTokens >= 0 ? rest.checkpointTokens : DEFAULTS.contextPolicy.checkpointTokens,
  };
}

/** Validate configured costs without materializing shipped cost defaults as explicit overrides.
 * Unrelated profile controls merge field-by-field and keep their existing validation. */
function workersFrom(file: Partial<Record<WorkerPathName, WorkerProfile>> | undefined): Record<WorkerPathName, WorkerProfile> {
  const merged = { ...DEFAULTS.workers } as Record<WorkerPathName, WorkerProfile>;
  for (const path of Object.keys(merged) as WorkerPathName[]) {
    const raw = file?.[path];
    const p = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const { model, effort, bySize, subagentCacheTtl: _t, maxConcurrentSubagents: _m, taskBudgetTokens: _b, denyTools: _d, ...rest } = p;
    const validModel = typeof model === "string" && model.trim() ? model.trim() : undefined;
    const validEffort = EFFORTS.includes(effort as WorkerEffort) ? effort : undefined;
    const sizes: NonNullable<WorkerProfile["bySize"]> = {};
    if (bySize && typeof bySize === "object" && !Array.isArray(bySize)) {
      for (const size of ["quick", "standard", "big"] as const) {
        const entry = bySize[size];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        sizes[size] = {
          ...(typeof entry.model === "string" && entry.model.trim() ? { model: entry.model.trim() } : {}),
          ...(EFFORTS.includes(entry.effort as WorkerEffort) ? { effort: entry.effort } : {}),
        };
      }
    }
    merged[path] = { ...DEFAULTS.workers[path], ...rest, ...(validModel ? { model: validModel } : {}), ...(validEffort ? { effort: validEffort } : {}), ...(bySize && Object.keys(sizes).length ? { bySize: sizes } : {}), ...readWorkerEfficiency(p) };
  }
  return merged;
}

/** A whole number at least `min`, else the default (a bad config value never disables a guard). */
function wholeAtLeast(v: unknown, min: number, d: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= min ? v : d;
}

/** Boot record of the values the config readers refused (W4 F.3): one `config_warning` event per refusal, the same kind
 *  as the other boot config warnings. The daemon calls it once after the ledger opens. Never throws. */
export function recordConfigRefusals(cfg: Pick<NeoConfig, "configRefusals">, ledger: { recordEvent(kind: string, input?: { data?: Record<string, unknown> }): void }): void {
  for (const r of cfg.configRefusals ?? []) {
    try { ledger.recordEvent("config_warning", { data: { key: r.key, detail: r.detail } }); } catch { /* a boot record must not stop the boot */ }
  }
}

function supportRecoveryPolicies(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length > 64 || !entries.every(([name, path]) => /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(name) &&
      typeof path === "string" && path.startsWith("/") && path.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(path))) return;
  return Object.fromEntries(entries) as Record<string, string>;
}

export function loadConfig(dir: string = process.cwd()): NeoConfig {
  dotEnvKeys = loadDotEnv(dir);

  // `memory` is retired (ADR-0100): it is not in NeoConfig, but a config.json may still carry it (named in a boot alert).
  let fileCfg: Partial<NeoConfig> & { memory?: unknown } = {};
  const cfgPath = join(dir, "config.json");
  // Missing is the default installation. An unreadable or damaged policy must
  // never boot with the defaults and restore a paid SDK selection.
  try {
    if (lstatSync(cfgPath, { throwIfNoEntry: false })) {
      fileCfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (!fileCfg || typeof fileCfg !== "object" || Array.isArray(fileCfg)) throw new Error();
    }
  } catch {
    throw new Error("Cannot load config.json.");
  }

  const workRoot = process.env.WORK_ROOT ?? fileCfg.workRoot ?? DEFAULTS.workRoot;
  const transcripts = readTranscriptsCfg(fileCfg.transcripts, dir);
  if (transcripts.refused) console.warn(`config: ${transcripts.refused}`);
  const parallel = readParallelCfg(fileCfg.parallel, (m) => console.warn(m));
  const solo = readSoloConfig(fileCfg.solo);
  const tools = readToolsCfg(fileCfg.tools);
  if (solo.enabled) tools.relayEnabled = false;
  return {
    telegramToken: process.env.TELEGRAM_TOKEN ?? "",
    solo,
    claudeAuth: readClaudeAuthCfg(fileCfg.claudeAuth),
    telegramAllowFrom: fileCfg.telegramAllowFrom ?? [],
    geminiEmailModel: process.env.NEO_GEMINI_EMAIL_MODEL || undefined,
    geminiApiKey: solo.enabled ? "" : process.env.GEMINI_API_KEY ?? "",
    botUsername: process.env.BOT_USERNAME ?? fileCfg.botUsername ?? "",
    decisionsChatId: process.env.DECISIONS_CHAT_ID ? Number(process.env.DECISIONS_CHAT_ID) : fileCfg.decisionsChatId,
    webHost: process.env.WEB_HOST ?? fileCfg.webHost ?? DEFAULTS.webHost,
    webPort: process.env.WEB_PORT ? Number(process.env.WEB_PORT) : (fileCfg.webPort ?? DEFAULTS.webPort),
    webBindRetryMs: fileCfg.webBindRetryMs ?? DEFAULTS.webBindRetryMs,
    publicUrl: process.env.PUBLIC_URL ?? fileCfg.publicUrl ?? "",
    providers: { ...(fileCfg.providers ?? DEFAULTS.providers) },
    subscriptionInteractiveReservePct:
      fileCfg.subscriptionInteractiveReservePct ?? DEFAULTS.subscriptionInteractiveReservePct,
    workRoot,
    companyFolder: process.env.COMPANY_FOLDER ?? fileCfg.companyFolder ?? DEFAULTS.companyFolder,
    trustNewProjects: fileCfg.trustNewProjects ?? DEFAULTS.trustNewProjects,
    budgetWindowUsd: fileCfg.budgetWindowUsd ?? DEFAULTS.budgetWindowUsd,
    budgetWindowMs: fileCfg.budgetWindowMs ?? DEFAULTS.budgetWindowMs,
    agentIngressSecret: process.env.AGENT_INGRESS_SECRET ?? "",
    inboxIngestSecret: process.env.INBOX_INGEST_SECRET ?? "",
    gatewaySendUrl: process.env.GATEWAY_SEND_URL ?? fileCfg.gatewaySendUrl ?? "",
    idleCloseMs: fileCfg.idleCloseMs ?? DEFAULTS.idleCloseMs,
    stitchApiKey: solo.enabled ? "" : process.env.STITCH_API_KEY ?? "",
    codebaseMemoryBin: process.env.CODEBASE_MEMORY_BIN ?? fileCfg.codebaseMemoryBin ?? "",
    codebaseMemoryIndexTimeoutMs: nonNegMs(fileCfg.codebaseMemoryIndexTimeoutMs, DEFAULTS.codebaseMemoryIndexTimeoutMs),
    meetingLink: process.env.MEETING_LINK ?? fileCfg.meetingLink ?? "",
    businessName: process.env.BUSINESS_NAME ?? fileCfg.businessName ?? "",
    loopSchedulerEnabled:
      process.env.NEO_LOOP_SCHEDULER === "0" ? false : (fileCfg.loopSchedulerEnabled ?? true),
    diskGuard: {
      enabled: process.env.NEO_DISK_GUARD === "0" ? false : (fileCfg.diskGuard?.enabled ?? true),
      kitDir: (typeof fileCfg.diskGuard?.kitDir === "string" && fileCfg.diskGuard.kitDir ? fileCfg.diskGuard.kitDir : "~/.local/share/neo/disk").replace(/^~(?=\/|$)/, homedir()),
    },
    dispatchStallMs: nonNegMs(fileCfg.dispatchStallMs, DEFAULTS.dispatchStallMs),
    queueHungHolderMs: nonNegMs(fileCfg.queueHungHolderMs, DEFAULTS.queueHungHolderMs),
    workerShell: {
      defaultTimeoutMs: nonNegInt(fileCfg.workerShell?.defaultTimeoutMs, DEFAULTS.workerShell.defaultTimeoutMs),
      maxTimeoutMs: nonNegInt(fileCfg.workerShell?.maxTimeoutMs, DEFAULTS.workerShell.maxTimeoutMs),
      bgWaitCeilingMs: nonNegInt(fileCfg.workerShell?.bgWaitCeilingMs, DEFAULTS.workerShell.bgWaitCeilingMs),
      turnIdleGraceMs: nonNegInt(fileCfg.workerShell?.turnIdleGraceMs, TURN_IDLE_GRACE_MS_DEFAULT),
    },
    ingress: {
      workerShell: {
        defaultTimeoutMs: nonNegInt(fileCfg.ingress?.workerShell?.defaultTimeoutMs, DEFAULT_INGRESS.workerShell.defaultTimeoutMs),
        maxTimeoutMs: nonNegInt(fileCfg.ingress?.workerShell?.maxTimeoutMs, DEFAULT_INGRESS.workerShell.maxTimeoutMs),
        bgWaitCeilingMs: nonNegInt(fileCfg.ingress?.workerShell?.bgWaitCeilingMs, DEFAULT_INGRESS.workerShell.bgWaitCeilingMs),
      },
      stallMs: nonNegInt(fileCfg.ingress?.stallMs, DEFAULT_INGRESS.stallMs),
    },
    dispatchGraceMs: fileCfg.dispatchGraceMs ?? DEFAULTS.dispatchGraceMs,
    dispatchSpinDigests: wholeAtLeast(fileCfg.dispatchSpinDigests, 2, DISPATCH_SPIN_DIGESTS_DEFAULT),
    dispatchSpinPolicy: fileCfg.dispatchSpinPolicy === "wrapup" ? "wrapup" : "alert",
    toolLoopLimit: wholeAtLeast(fileCfg.toolLoopLimit, 2, TOOL_LOOP_LIMIT_DEFAULT),
    toolLoopExempt: Array.isArray(fileCfg.toolLoopExempt) && fileCfg.toolLoopExempt.every((x) => typeof x === "string") ? fileCfg.toolLoopExempt : TOOL_LOOP_EXEMPT_DEFAULT,
    dispatchProgressMs: fileCfg.dispatchProgressMs ?? DEFAULTS.dispatchProgressMs,
    dispatchRecoverWindowMs: fileCfg.dispatchRecoverWindowMs ?? DEFAULTS.dispatchRecoverWindowMs,
    todoOnFailure: TODO_FAILURE_POLICIES.includes(fileCfg.todoOnFailure as TodoFailurePolicy)
      ? (fileCfg.todoOnFailure as TodoFailurePolicy)
      : DEFAULTS.todoOnFailure,
    todoTiming: typeof fileCfg.todoTiming === "boolean" ? fileCfg.todoTiming : DEFAULTS.todoTiming,
    todoAutoReclaim: typeof fileCfg.todoAutoReclaim === "boolean" ? fileCfg.todoAutoReclaim : DEFAULTS.todoAutoReclaim,
    handoffNotesDir: typeof fileCfg.handoffNotesDir === "string" && fileCfg.handoffNotesDir.trim() ? fileCfg.handoffNotesDir : DEFAULTS.handoffNotesDir,
    todoRetryBackoffMs:
      Array.isArray(fileCfg.todoRetryBackoffMs) && fileCfg.todoRetryBackoffMs.every((x) => typeof x === "number" && Number.isFinite(x) && x > 0)
        ? (fileCfg.todoRetryBackoffMs as number[])
        : DEFAULTS.todoRetryBackoffMs,
    todoWaitAlertMs:
      typeof fileCfg.todoWaitAlertMs === "number" && Number.isFinite(fileCfg.todoWaitAlertMs) && fileCfg.todoWaitAlertMs >= 0
        ? fileCfg.todoWaitAlertMs
        : DEFAULTS.todoWaitAlertMs,
    apiRetryLadderMs: fileCfg.apiRetryLadderMs ?? DEFAULTS.apiRetryLadderMs,
    apiRetryJitterFrac: fileCfg.apiRetryJitterFrac ?? DEFAULTS.apiRetryJitterFrac,
    apiLimitWakeEarly: typeof fileCfg.apiLimitWakeEarly === "boolean" ? fileCfg.apiLimitWakeEarly : DEFAULTS.apiLimitWakeEarly,
    apiLimitWakeJitterMs: typeof fileCfg.apiLimitWakeJitterMs === "number" && Number.isFinite(fileCfg.apiLimitWakeJitterMs) && fileCfg.apiLimitWakeJitterMs >= 0 ? fileCfg.apiLimitWakeJitterMs : DEFAULTS.apiLimitWakeJitterMs,
    apiCooldownMs: fileCfg.apiCooldownMs ?? DEFAULTS.apiCooldownMs,
    routeKeep: fileCfg.routeKeep ?? DEFAULTS.routeKeep,
    eventsKeep: fileCfg.eventsKeep ?? DEFAULTS.eventsKeep,
    decisionsKeep: fileCfg.decisionsKeep ?? DEFAULTS.decisionsKeep,
    toolActionsKeep: fileCfg.toolActionsKeep ?? DEFAULTS.toolActionsKeep,
    secretaryCron: process.env.SECRETARY_CRON ?? fileCfg.secretaryCron ?? DEFAULTS.secretaryCron,
    secretaryStaleHours: fileCfg.secretaryStaleHours ?? DEFAULTS.secretaryStaleHours,
    codebaseMemoryListTimeoutMs: fileCfg.codebaseMemoryListTimeoutMs ?? DEFAULTS.codebaseMemoryListTimeoutMs,
    inboxListDefault: fileCfg.inboxListDefault ?? DEFAULTS.inboxListDefault,
    support: {
      enabled: process.env.NEO_SUPPORT === undefined ? fileCfg.support?.enabled === true : process.env.NEO_SUPPORT === "1",
      staff: process.env.NEO_SUPPORT_STAFF === undefined ? fileCfg.support?.staff === true : process.env.NEO_SUPPORT_STAFF === "1",
      recoveryPolicies: supportRecoveryPolicies(fileCfg.support?.recoveryPolicies),
    },
    webFeedWindow: fileCfg.webFeedWindow ?? DEFAULTS.webFeedWindow,
    messageRoutesCacheCap: fileCfg.messageRoutesCacheCap ?? DEFAULTS.messageRoutesCacheCap,
    telegramToolSteps: fileCfg.telegramToolSteps ?? DEFAULTS.telegramToolSteps,
    telegramFloodMaxWaitMs: fileCfg.telegramFloodMaxWaitMs ?? DEFAULTS.telegramFloodMaxWaitMs,
    telegramPlanEditRetryMs: wholeAtLeast(fileCfg.telegramPlanEditRetryMs, 1, DEFAULTS.telegramPlanEditRetryMs),
    liveness: { ...DEFAULTS.liveness, ...(fileCfg.liveness ?? {}) },
    governor: readGovernorCfg(fileCfg.governor),
    trace: { ...DEFAULT_TRACE, ...(fileCfg.trace ?? {}) },
    plans: readPlansCfg(fileCfg.plans),
    commitFinish: readCommitFinishCfg(fileCfg.commitFinish),
    decisionSettle: readDecisionSettleCfg(fileCfg.decisionSettle),
    attention: readAttentionCfg(fileCfg.attention),
    cards: readCardsCfg(fileCfg.cards),
    notes: readNotesCfg(fileCfg.notes),
    lanes: readLanesCfg(fileCfg.lanes),
    pr: readPrCfg(fileCfg.pr, (m) => console.warn(m)),
    customerSessions: readCustomerSessionsCfg(fileCfg.customerSessions),
    sizes: readSizesCfg(fileCfg.sizes),
    toolControl: readToolControlCfg(fileCfg.toolControl),
    tools,
    projectMessage: readProjectMessageCfg(fileCfg.projectMessage),
    planner: readPlannerCfg(fileCfg.planner),
    implementer: readImplementerCfg(fileCfg.implementer),
    todoSummary: readTodoSummaryCfg(fileCfg.todoSummary),
    history: readHistoryCfg(fileCfg.history),
    autoMemory: readAutoMemoryCfg(fileCfg.autoMemory),
    corrections: readCorrectionsCfg(fileCfg.corrections),
    learn: readLearnCfg(fileCfg.learn),
    retiredMemoryKeys: retiredMemoryKeys(fileCfg.memory),
    ...(transcripts.refused ? { configRefusals: [{ key: "transcripts.localGc", detail: transcripts.refused }] } : {}),
    backup: readBackupCfg(fileCfg.backup),
    waitingSweep: readWaitingSweepCfg(fileCfg.waitingSweep),
    quietHours: readQuietHoursCfg(fileCfg.quietHours),
    answers: readAnswersCfg(fileCfg.answers),
    brief: readBriefCfg(fileCfg.brief),
    goalMode: readGoalModeCfg(fileCfg.goalMode),
    triggers: readTriggersCfg(fileCfg.triggers),
    mdFiles: readMdFilesCfg(fileCfg.mdFiles, workRoot),
    restart: readRestartCfg(fileCfg.restart),
    runCommand: readRunCommandCfg(fileCfg.runCommand),
    workerNetwork: readWorkerNetworkCfg(fileCfg.workerNetwork, (message) => console.warn(message)),
    codexOwnWork: readCodexOwnWorkCfg(fileCfg.codexOwnWork, (message) => console.warn(message)),
    sandbox: readSandboxCfg(fileCfg.sandbox, (message) => console.warn(message)),
    unknownToolJudge: readUnknownToolJudgeCfg(fileCfg.unknownToolJudge, (message) => console.warn(message)),
    engineTimeouts: readEngineTimeoutsCfg(fileCfg.engineTimeouts),
    spend: readSpendCfg(fileCfg.spend),
    usage: readUsageCfg(fileCfg.usage),
    briefs: readBriefsCfg(fileCfg.briefs),
    context: readContextCfg(fileCfg.context),
    transcripts: transcripts.cfg,
    subagents: readSubagentsCfg(fileCfg.subagents),
    leads: readLeadsCfg(fileCfg.leads),
    kinds: readKindsCfg(fileCfg.kinds),
    docsAudit: readDocsAuditCfg(fileCfg.docsAudit),
    replay: readReplayCfg(fileCfg.replay),
    changeGate: readChangeGateCfg(fileCfg.changeGate),
    verify: readVerifyCfg(fileCfg.verify, dir, (m) => console.warn(m)),
    ...(() => { const p = readProofCfg(fileCfg, (m) => console.warn(m)); return { resultEvidence: p.resultEvidence, review: p.review, bestOfN: p.bestOfN }; })(),
    noProgress: readNoProgressCfg(fileCfg.noProgress),
    verbatimOrder: readVerbatimOrderCfg(fileCfg.verbatimOrder),
    loops: readLoopsCfg(fileCfg.loops),
    whatChanged: readWhatChangedCfg(fileCfg.whatChanged),
    incidents: readIncidentsCfg(fileCfg.incidents, (m) => console.warn(m)),
    observability: readObservabilityCfg(fileCfg.observability, (m) => console.warn(m)),
    bisect: readBisectCfg(fileCfg.bisect),
    github: readGithubCfg(fileCfg.github),
    projects: readProjectsCfg(fileCfg.projects, (m) => console.warn(m)),
    hosts: readHostsCfg(fileCfg.hosts, (m) => console.warn(m)),
    deploy: readDeployCfg(fileCfg.deploy, (m) => console.warn(m)),
    policy: readPolicyCfg(fileCfg.policy, (m) => console.warn(m)),
    neoEnv: readNeoEnvCfg(fileCfg.neoEnv),
    catalog: readCatalogCfg(fileCfg.catalog, (m) => console.warn(m)),
    changesets: readChangesetsCfg(fileCfg.changesets, (m) => console.warn(m)),
    parallel,
    parallelSlots: readParallelSlots(fileCfg.parallelSlots, parallel, (m) => console.warn(m)),
    dispatchMany: readDispatchManyCfg(fileCfg.dispatchMany, (m) => console.warn(m)),
    consoleLang: isLang(fileCfg.consoleLang) ? fileCfg.consoleLang : "en",
    stuckAfterMs: fileCfg.stuckAfterMs ?? DEFAULTS.stuckAfterMs,
    longTurnAlertMs: fileCfg.longTurnAlertMs ?? DEFAULTS.longTurnAlertMs,
    ...(typeof fileCfg.reloadWaitMaxMs === "number" && fileCfg.reloadWaitMaxMs >= 0 ? { reloadWaitMaxMs: fileCfg.reloadWaitMaxMs } : {}),
    alertRepeatMs: fileCfg.alertRepeatMs ?? DEFAULTS.alertRepeatMs,
    drainWindowMs: fileCfg.drainWindowMs ?? DEFAULTS.drainWindowMs,
    contextPolicy: contextPolicyFrom(fileCfg.contextPolicy),
    models: {
      default:
        process.env.NEO_WORKER_MODEL?.trim() || fileCfg.models?.default?.trim() || DEFAULTS.models.default,
      // Per-tier merge, not replace: overriding one tier must not drop the others. Keys are
      // lowercased because lookup is case-insensitive — `"Opus"` in config.json would otherwise
      // parse, typecheck, load, and silently never match.
      aliases: {
        ...DEFAULTS.models.aliases,
        ...lowercaseKeys(fileCfg.models?.aliases ?? {}),
      },
    },
    workers: workersFrom(fileCfg.workers),
    workerContext: readWorkerContextCfg(fileCfg.workerContext),
    workerToolOutput: parseWorkerToolOutputCfg(fileCfg.workerToolOutput),
    workerEnv: fileCfg.workerEnv ?? DEFAULTS.workerEnv,
    updates: {
      ...DEFAULT_UPDATES,
      ...(fileCfg.updates ?? {}),
      // Nested objects merge per key too: turning one category off must not drop the others.
      autoApply: { ...DEFAULT_UPDATES.autoApply, ...(fileCfg.updates?.autoApply ?? {}) },
      npmGlobals: { ...DEFAULT_UPDATES.npmGlobals, ...(fileCfg.updates?.npmGlobals ?? {}) },
      codebaseMemory: { ...DEFAULT_UPDATES.codebaseMemory, ...(fileCfg.updates?.codebaseMemory ?? {}) },
      timeouts: readUpdateTimeoutsCfg(fileCfg.updates?.timeouts),
    },
    faults: { ...DEFAULT_FAULTS, ...(fileCfg.faults ?? {}) },
    health: readHealthCfg(fileCfg.health),
    sqliteBusyTimeoutMs: fileCfg.sqliteBusyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  };
}

/** A non-negative integer from config, else the default. */
function nonNegInt(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : dflt;
}

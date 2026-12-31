import { isMonitorIncident, MONITOR_INCIDENT_PREFIX, MONITOR_INCIDENT_SOURCE } from "./incident-monitor-identity";
import { isDeepStrictEqual } from "node:util";
import { applyTodoVerdictEffects } from "./todo-verdict-effects";
import { isAbsolute, resolve } from "node:path";
import { isReverifyEligible } from "./reverify-eligibility";
import type { WorkspaceConsumer, WorkspaceConsumerToken, WorkspaceConsumerReservation, WorkspaceConsumerResult, WorkspaceConsumerCursor, GenericOwnedContainerRecord } from "./main-workspace-types";
import { createHash } from "node:crypto";
import type { MainWorkspace, WorkspaceAttempt, WorkspaceState, TodoAttempt, FinalizationResult, WorkspaceResourceAttempt, WorkspaceContainer, ContainerState } from "./main-workspace-types";
import type { BatchCaller, ChildOutcome, BatchResult } from "./dispatch-batch-types";
// Durable record of orders and their outcomes. The deterministic bookkeeping layer —
// the part of operant that already was an "engine" (ported to bun:sqlite, trimmed).
import { prMetrics as prMetricsOf, type PrMetrics } from "./pr-metrics";
import { isLaneKind, type LaneKind } from "./lanes";
import { isOrderSize, type OrderSize, type SizeBy, type SizeUp } from "./order-size";
import type { Database } from "bun:sqlite";
import { openSqlite } from "./sqlite";
import { LATEST_LEDGER_VERSION, migrate } from "./ledger-migrations";
import { safeFtsQuery } from "./fts-query";
import { SNIPPET_OPEN, SNIPPET_CLOSE } from "./format";
import type { Order, OrderSource, Provider, RouteTarget } from "../types";
import { CACHE_OBS_WINDOW } from "./context-policy";
import type { StructuredAsk } from "./structured-question";
import type { Priority } from "./priority";
import type { AcceptanceItem, AcceptancePasses } from "./acceptance";
import { assignVerdict, type TodoVerdictEnd, isWorkKind, type Claim, type ClaimStatus, type OrderVerdict, type Verification, type WorkKind } from "./verdict";
import { totalTokens, type RunTokens } from "./session-runner";
import type { AgentKind, Reading, SpendRule } from "./spend";
import type { RateLimitInfo } from "./usage";
import type { CauseInput, CauseRow, CauseStatus } from "./cause";
import type { FireHow, FireMode, GateMark, LoopRunOutcome, LoopRunRow } from "./loop-types";
import { decisionText, type SettleFacts } from "./decision-settle";
import { faults } from "./fault";
import { reviewedPath } from "./plan-review";
import { continuePortfolioAssignment, portfolioContinuation } from "./workspace-portfolio";
import { storedWizardPlan } from "./workspace-wizard-store";
import { CUSTOMER_CHAT, REPLAY_CHAT } from "./chats";
import type { TrailerValues } from "./trailers";
import type { ChangesetKind, ChangesetPlan, ChangesetState, GateRecord, LegRole, LegState, LiveFact } from "./changeset-types";
import type { DeployKind, DeployManifest, DeployState, DeployStep, Environment, HealthSample, MigrationCompat } from "./deploy-types";

/** Generous cap on persisted reply-routes — the ledger is the source of truth, so this only bounds
 *  ancient rows the operator will never reply to. One tiny row per sent worker message. */
export const ROUTE_KEEP = 20_000;

/** Diagnostic event-log retention: prune in coarse batches so the hot path stays a single insert. */
export const EVENTS_KEEP = 50_000;
export const EVENTS_PRUNE_INTERVAL = 1000;
/** Verification excerpts are pruned every this many `recordVerification` inserts (spec §8). */
export const VERIFICATION_PRUNE_INTERVAL = 50;

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined; // a corrupt blob reads as absent
  }
}

interface VerificationDbRow {
  id: number; order_id: string; todo_id: number | null; folder: string; project: string; trigger: string;
  work_kind: string; required: string; base_sha: string | null; head_sha: string; policy_hash: string | null;
  env_id: string; result: string; reason: string; evidence: string; findings: string; tokens: string | null;
  started_at: number; ended_at: number; acceptance_digest: string | null;
}
function mapVerification(r: VerificationDbRow): StoredVerification {
  const tokens = parseJson<RunTokens>(r.tokens);
  return {
    id: r.id, orderId: r.order_id, ...(r.todo_id !== null ? { todoId: r.todo_id } : {}), folder: r.folder, project: r.project,
    trigger: r.trigger as StoredVerification["trigger"], workKind: r.work_kind as WorkKind,
    required: parseJson<StoredVerification["required"]>(r.required) ?? [],
    ...(r.base_sha !== null ? { baseSha: r.base_sha } : {}), headSha: r.head_sha,
    ...(r.policy_hash !== null ? { policyHash: r.policy_hash } : {}), envId: r.env_id,
    ...(r.acceptance_digest ? { acceptanceDigest: r.acceptance_digest } : {}),
    result: r.result as StoredVerification["result"], reason: r.reason,
    evidence: parseJson<StoredVerification["evidence"]>(r.evidence) ?? [],
    findings: parseJson<StoredVerification["findings"]>(r.findings) ?? [],
    ...(tokens ? { tokens } : {}), startedAt: r.started_at, endedAt: r.ended_at,
  };
}
interface PolicyDbRow { folder: string; hash: string; body: string; created_at: number; accepted_at: number | null; accepted_by: string | null }
function mapPolicy(r: PolicyDbRow): StoredPolicy {
  return {
    folder: r.folder, hash: r.hash, body: parseJson<unknown>(r.body), createdAt: r.created_at,
    ...(r.accepted_at !== null ? { acceptedAt: r.accepted_at } : {}), ...(r.accepted_by !== null ? { acceptedBy: r.accepted_by } : {}),
  };
}

/** Pending-decisions retention: decisions are low-volume, so keep a generous window of resolved
 *  (answered/dismissed) rows; OPEN rows are never pruned. Pruned in amortised batches. */
export const DECISIONS_KEEP = 5_000;
export const DECISIONS_PRUNE_INTERVAL = 200;
/** Delivered dispatcher-inbox rows kept as history (pending rows are never pruned). */
export const DISPATCHER_INBOX_KEEP = 500;

/** Tool-action retention (spec §3.4): its own table and cap, pruned in coarse batches like events. */
export const TOOL_ACTIONS_KEEP = 100_000;
export const TOOL_ACTIONS_PRUNE_INTERVAL = 1000;

/** What caused a piece of work (ADR-0015): the message it answers and that message's thread. Set
 *  once where work starts and copied, never re-derived, into everything that work produces. */
export interface Cause {
  msgId: number;
  threadId: number;
  /** In memory only: the input that carries this cause is engine-written (a dispatch report delivered to
   *  the company under the operator message it answers), not that operator message itself. The operator's
   *  size override is read from the message only on its own turn (ADR-0072). */
  engine?: true;
}

export type MessageKind =
  | "text" | "ack" | "progress" | "digest" | "result" | "decision" | "alert" | "approval" | "file" | "plan" | "notice"
  /** The reply that answers an operator question, pinned in the chat (ADR-0127). */
  | "answer"
  /** The chief of staff spoke to a project's session (ADR-0061). */
  | "agent_message";
export type MessageSurface = "telegram" | "web" | "engine";

/** One transcript line to write. `threadId`/`causeId` link it (spec §3.2); a root has no cause. */
export interface NewMessage {
  chatId: number;
  role: "user" | "assistant";
  content: string;
  at: number;
  threadId?: number;
  causeId?: number;
  surface?: MessageSurface;
  /** The Telegram message_id, when known (a reply to it joins this message's thread). */
  channelMsgId?: number;
  project?: string;
  folder?: string;
  orderId?: string;
  kind?: MessageKind;
  priority?: Priority;
}

export interface MessageRow extends NewMessage {
  id: number;
  kind: MessageKind;
}

export type ThreadState = "open" | "waiting" | "done" | "failed";
export type { ThreadOrigin } from "./thread-origins";
import type { ThreadOrigin } from "./thread-origins";
import type { OwnerCandidate, PrEvent, PrEventKind, PrEventState, PrLink, PrLinkState } from "./pr-types";

/** A new thread; `id` is its root message id. */
export interface NewThread {
  id: number;
  origin: ThreadOrigin;
  title: string;
  state: ThreadState;
  createdAt: number;
  project?: string;
  folder?: string;
}

export interface ThreadRow extends NewThread {
  closedByOperator: boolean;
  updatedAt: number;
  lastMsgId?: number;
}

/** What the console's thread list filters on (spec §6); every field optional. `q` keeps the threads
 *  with a message matching the FTS5 search. */
export interface ThreadFilter {
  project?: string;
  state?: ThreadState;
  origin?: ThreadOrigin;
  /** Updated at or after this time (ms). */
  since?: number;
  q?: string;
}

/** A thread-list row: the thread and its counts. */
export interface ThreadListRow extends ThreadRow {
  messages: number;
  openDecisions: number;
  activeTodos: number;
}

/** One message search hit (FTS5), with a short snippet around the match (plain text; the match is
 *  between SNIPPET_OPEN and SNIPPET_CLOSE — see format.ts snippetHtml). */
export interface SearchHit {
  id: number;
  threadId?: number;
  project?: string;
  at: number;
  role: string;
  kind: MessageKind;
  snippet: string;
  /** The order the line belongs to (worker lines only: the history firewall follows its lineage). */
  orderId?: string;
}

/** One daemon start (spec §8.4): what the running build is — the restart producer compares with it. */
export interface BootRow {
  at: number;
  headSha: string;
  branch: string;
  sdkVersion?: string;
  configHash?: string;
}

/** Where an attention item comes from (spec §7): one producer per source. */
/** `note`: a project note (ADR-0043) — raised by a worker tool, never by a scan. */
export type AttentionSource = "github" | "git" | "engine" | "plan" | "restart" | "note" | "skillify" | "verify" | "loop" | "incident" | "docs" | "deploy" | "catalog" | "changeset" | "learn";
export type AttentionSeverity = "high" | "normal" | "low";

/** What a producer reports: one finding, identified by (project, kind, key). */
export interface AttentionDraft {
  project: string;
  folder: string;
  source: AttentionSource;
  kind: string;
  key: string;
  title: string;
  detail?: string;
  url?: string;
  severity: AttentionSeverity;
  /** A project note (ADR-0043): the sender project, and the operator message the note traces to. */
  fromProject?: string;
  causeMsgId?: number;
  /** A question (ADR-0050): the asking worker's session — the one that takes a late answer while it lives. */
  fromSession?: string;
  /** What the item is about, as data (ADR-0059): branch, days, PR number, … — the console builds its
   *  description from these with catalogue templates. Written by the producer, refreshed on every scan. */
  facts?: AttentionFacts;
}

/** A pin (ADR-0065): `pinned` keeps an item on the "Pinned — needs you" strip, `unpinned` keeps a
 *  needs-you item off it. `ref`: `att:<id>`, `dec:<id>` or `todo:<id>`. */
export type PinState = "pinned" | "unpinned";
export interface PinRow {
  ref: string;
  state: PinState;
  at: number;
}

/** An attention item's structured facts (ADR-0059). Values are short strings or numbers. */
export type AttentionFacts = Record<string, string | number>;

export interface AttentionRow extends AttentionDraft {
  id: number;
  firstSeen: number;
  lastSeen: number;
  resolvedAt?: number;
  snoozedUntil?: number;
  todoId?: number;
  dismissed: boolean;
  /** A project note: how it was resolved (JSON, read by project-notes.ts) and when its target acked it. */
  resolution?: string;
  ackedAt?: number;
  /** A question's answer (ADR-0050), already secret-checked and cut. */
  answer?: string;
  /** When a live note or a held answer reached a worker; absent = still held for live delivery. */
  deliveredAt?: number;
}

/** The fields reconcile, snooze, dismiss and toTodo change. `null` clears a field. */
export interface AttentionPatch {
  folder?: string;
  /** JSON text of the facts; `null` clears them. */
  facts?: string | null;
  title?: string;
  detail?: string | null;
  url?: string | null;
  severity?: AttentionSeverity;
  lastSeen?: number;
  resolvedAt?: number | null;
  snoozedUntil?: number | null;
  todoId?: number | null;
  dismissed?: boolean;
  resolution?: string | null;
  ackedAt?: number | null;
  /** A project note whose sender re-sent its ref with another kind (ADR-0043). */
  kind?: string;
  answer?: string | null;
  deliveredAt?: number | null;
}

/** Candidate folders one `folderNamed` read looks at. */
const FOLDER_CANDIDATES = 20;

/** The most rows one console read returns (spec §6). */
export const PAGE_MAX = 100;

/** The ledger's facts about one thread, for deriveThreadState (spec §5). Registry facts (pending
 *  approvals, sessions in a turn) are added by the caller. */
export interface ThreadFacts {
  openDecisions: number;
  /** This thread's todos that are queued or running. */
  activeTodos: number;
  /** The newest ended order (outcome) or todo in this thread: `ok`, or `failed` for an error. */
  lastEnd?: "ok" | "failed";
  closedByOperator: boolean;
}

/** One governed tool call (spec §3.4). `label` is the activity label, never the full tool input. */
export interface NewToolAction {
  orderId: string;
  tool: string;
  label: string;
  verdict: "allow" | "auto" | "escalate" | "deny";
  at?: number;
  folder?: string;
  cause?: Cause;
}

/** A blocking question / alert the operator must act on — the durable pending-decisions queue.
 *  `kind:"decision"` needs an answer (a worker question or a governor escalation); `kind:"alert"`
 *  just needs acknowledging (a failure). `options`, when set, are tappable answers the frontend
 *  renders as an inline keyboard. */
export interface NewDecision {
  kind: "decision" | "alert";
  project?: string;
  folder?: string;
  orderId?: string;
  sessionId?: string;
  chatId?: number;
  question: string;
  options?: string[];
  /** A structured multi-question / multi-select ask (Feature 1). When set, the frontend renders the
   *  richer keyboard from this and accumulates a selection; `options` remains the simple flat form. */
  spec?: StructuredAsk;
  /** The message (and thread) this decision came from, when known. */
  cause?: Cause;
  /** The text carries customer input (an inbox Send's address and draft): no prompt may include it. */
  tainted?: boolean;
}

/** The surface that closed a decision (ADR-0102). `engine`: closed by the engine itself, not by a tap. */
export type AnswerVia = "telegram" | "web" | "company" | "engine";
export interface AnswerBy { via: AnswerVia; operatorId?: number }
/** One line of the card action journal (ADR-0102): never a token, reason, command, draft or answer text. */
export interface CardActionRow { id: number; subject: string; action: string; outcome: string; code: string; via: "telegram" | "web"; operatorId?: number; at: number }
/** One row of a posted card message, so a later change can redraw it (ADR-0102). */
export interface CardPostRow { chatId: number; messageId: number; row: number; subject: string; actions: string[]; kind: "attention_list" | "digest" | "inbox_view"; postedAt: number; settledAt?: number }

export interface DecisionRow extends NewDecision {
  id: string;
  /** Who closed it and through which surface; unset for rows closed before ADR-0102. */
  answeredVia?: AnswerVia;
  answeredBy?: number;
  /** `superseded`: closed by the engine because it no longer needs an answer (ADR-0038). `expired`:
   *  closed because its work moved on without the answer (ADR-0053). */
  status: "open" | "answered" | "dismissed" | "superseded" | "expired";
  createdAt: number;
  answeredAt?: number;
  /** The answer — or, for a decision closed without one (dismissed, superseded), why it closed. */
  answer?: string;
  /** The channel the decision message was posted in + its message id — so a REPLY to it resolves
   *  the decision (decisionByMessage) and a later edit can mark it answered. */
  decisionChatId?: number;
  decisionMessageId?: number;
  lastRemindedAt?: number;
  reminderCount: number;
}

/** What one thread produced, oldest first and bounded (spec §4.4). Counts for tool actions only. */
export interface ThreadArtifacts {
  orders: Array<{ id: string; folder: string; createdAt: number; status?: string }>;
  todos: TodoRow[];
  decisions: DecisionRow[];
  toolActions: number;
}

export type PlanStatus = "draft" | "sent" | "approved" | "executing" | "done" | "abandoned" |
  "implemented" | "verification-blocked" | "reconciliation" | "reconciliation-blocked";

/** A plan/spec file the engine has seen (ADR-0019), keyed by (folder, path); `path` is relative. */
export interface PlanRow {
  source?: "neo" | "external" | "adopted";
  exactSha256?: string;
  id: number;
  project: string;
  folder: string;
  path: string;
  title: string;
  sha256: string;
  status: PlanStatus;
  stepsTotal: number;
  stepsDone: number;
  threadId?: number;
  orderId?: string;
  todoId?: number;
  decisionId?: string;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
  /** How many content versions reached the operator (0 = never sent); the card says "v2" from the second. */
  version: number;
  /** The content hash last sent — a run end or `send_file` sends only a hash it has not sent. */
  sentSha256?: string;
  /** This version's gate (ADR-0036): `approval` waits for the operator, `info` is sent for information. */
  gate?: PlanGate;
  /** When a worker was held on this plan, waiting for Approve & build (ADR-0036). */
  heldAt?: number;
  /** The commit the plan was seen finished at (ADR-0036). */
  doneSha?: string;
  /** Where the newest card was posted; a state change edits it in place (ADR-0036). */
  cardChatId?: number;
  cardMessageId?: number;
}

/** A plan version's gate (ADR-0036). */
export type PlanGate = "approval" | "info";

/** What `upsertPlan` takes: a row without its id (a new row gets one) and timestamps default to now. */
export type PlanDraft = Omit<PlanRow, "id" | "createdAt" | "updatedAt" | "version"> & { id?: number; createdAt?: number; updatedAt?: number; version?: number };

/** The most rows one history read returns (ADR-0067): the indexer's batches stay under it. */
export const HISTORY_PAGE_MAX = 1000;

/** An order as the task history reads it (ADR-0067): what its source and its firewall verdict need. */
export interface HistoryOrderRow {
  id: string;
  source: string;
  folder: string;
  task: string;
  chatId: number;
  createdAt: number;
  threadId?: number;
  causeMsgId?: number;
  parentOrderId?: string;
  /** The newest todo that ran this order: an order with a todo is indexed as that todo. */
  todoId?: number;
}

export interface HistoryOutcomeRow {
  orderId: string;
  status: string;
  summary: string;
  at: number;
}

/** One commit a run made, as the engine recorded it (ledger v22, ADR-0099 §8.1). `folder` is the repository's main
 *  folder. `trailersOk` is absent when trailers were not checked (mode off). */
export interface NewRunCommit {
  folder: string; sha: string; orderId: string;
  todoId?: number; threadId?: number; msgId?: number;
  committedAt: number;
  trailers?: TrailerValues;
  trailersOk?: boolean;
  at: number;
}
export type RunCommitRow = NewRunCommit;

export type CorrectionKind = "deny" | "kill" | "follow_up" | "typed";
/** What the operator corrected (ADR-0100 §10.1). A row never holds text: `note` and `ref` point at the words. */
export interface NewCorrection {
  kind: CorrectionKind; project: string; folder?: string;
  orderId?: string; todoId?: number; threadId?: number; msgId?: number;
  tool?: string; pattern?: string;
  note?: string; ref?: string;
  groupKey: string; at: number;
}
export interface CorrectionRow extends NewCorrection {
  id: number;
  reviewedAt?: number; reviewRun?: number;
  /** `att:<id>` of the proposal that used this row. */
  proposal?: string;
  outcome?: "applied" | "rejected";
}

/** The ledger tables the task history reads, and the row each gives. `threadId` is the raw column (a
 *  `cause` needs both of its parts). Attention items are only the `note`, `github` and `git` ones;
 *  messages are only operator lines and digests — the rows the change feed watches. */
export interface HistoryRowMap {
  orders: HistoryOrderRow;
  outcomes: HistoryOutcomeRow;
  project_todos: TodoRow & { threadId?: number };
  plans: PlanRow;
  attention_items: AttentionRow;
  decisions: DecisionRow & { threadId?: number };
  messages: MessageRow;
  incidents: IncidentRow;
  causes: CauseRow;
  run_commits: RunCommitRow;
}
export type HistoryTable = keyof HistoryRowMap;

/** One change-feed row (ledger v17): `u` = inserted or updated, `d` = deleted. `key` is the row's
 *  primary key as text. */
export interface HistoryFeedRow {
  id: number;
  tbl: HistoryTable;
  key: string;
  op: "u" | "d";
  at: number;
}

/** One order on a lineage chain, with the origin of its thread (when it has one that exists). */
export interface LineageNode {
  id: string;
  chatId: number;
  source: string;
  threadId?: number;
  threadOrigin?: ThreadOrigin;
  parentOrderId?: string;
}

/** An order and its ancestors, itself first. `missing`: the first id on the chain with no order row.
 *  `tooDeep`: the chain goes on past `maxDepth` ancestors (or loops). `complete` = neither. The firewall
 *  decides on these facts; the ledger only reads them. */
export interface OrderLineage {
  orderId: string;
  chain: LineageNode[];
  complete: boolean;
  missing?: string;
  tooDeep: boolean;
}

/** The filters of a worker-line search; `since`/`until` bound the line's time (ms, inclusive). */
export interface WorkerLineFilter {
  project?: string;
  since?: number;
  until?: number;
  limit: number;
  /** A line whose whole text this refuses is left out (the history drops secret-shaped lines). */
  keep?: (content: string) => boolean;
}

/** One booked SDK result (W4, ADR-0090): what the query spent (`spent`) and the session's booked total
 *  after it (`booked`, kept as the `reading` JSON). `total` is derived: input + output + cache read + write. */
export interface SpendInput {
  at: number;
  provider: "claude" | "codex";
  sdkSessionId: string;
  resumedFrom?: string;
  runKey: string;
  seq: number;
  rule: SpendRule;
  source: string;
  workClass: string;
  folder?: string;
  project?: string;
  orderId?: string;
  todoId?: number;
  loopRunId?: number;
  replayRunId?: number;
  agentKind?: AgentKind;
  agentType?: string;
  spent: Reading;
  booked: Reading;
  streamed: boolean;
  apiCalls: number;
  subagentCalls: number;
  contextTokens?: number;
  model?: string;
  /** The first call's facts, a fresh query's first entry only. */
  firstCall?: unknown;
  /** Epoch seconds as the SDK reported them; absent = unknown. */
  w5hReset?: number;
  w7dReset?: number;
}
/** A journal row as the book sums it. */
export interface SpendRow {
  id: number;
  at: number;
  provider: string;
  sdkSessionId: string;
  source: string;
  workClass: string;
  folder?: string;
  project?: string;
  orderId?: string;
  todoId?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cacheWrite5m: number;
  total: number;
  costUsd: number;
  firstCall?: unknown;
  agentKind?: AgentKind;
  agentType?: string;
}
/** The journal summed by (work class, source), as `spendSums` returns it. */
export interface SpendSumRow {
  workClass: string;
  source: string;
  entries: number;
  total: number;
  cacheRead: number;
  /** input + cache read + cache write. */
  inputSide: number;
  /** Rows that carry a first call. */
  freshStarts: number;
  freshCacheRead: number;
  freshInputSide: number;
}
/** Totals only. Reading these never loads transcripts, run keys or individual spend entries. */
export interface SpendOrigin {
  provider: string;
  source: string;
  agentKind: AgentKind | null;
  tokens: number;
  lastAt: number;
  helperCalls: number;
  partial: number;
}
/** The first calls of fresh queries for one (carrier, source). */
export interface FreshCarrierRow {
  carrier: string;
  source: string;
  starts: number;
  cacheRead: number;
  inputSide: number;
}
/** What the journal knows about one session. */
export interface SessionFacts {
  /** From the newest row that has a context reading. */
  contextTokens?: number;
  model?: string;
  apiCalls: number;
  firstAt: number;
  lastAt: number;
}
/** The limit windows the journal can group by. */
export type SpendLimitWindow = "five_hour" | "seven_day";

export type ArchiveState = "copied" | "compressed" | "failed" | "pruned";
export interface ArchiveInput {
  sdkSessionId: string;
  folder: string;
  project: string;
  orderId?: string;
  todoId?: number;
  source: string;
  trigger: string;
  at: number;
  path: string;
  state: ArchiveState;
  sourceBytes: number;
  bytes?: number;
  sha256?: string;
  preTokens?: number;
  postTokens?: number;
  facts?: unknown;
  detail?: string;
}
export interface ArchiveRow extends ArchiveInput {
  id: number;
}
export type ArchivePatch = Partial<Pick<ArchiveInput, "state" | "bytes" | "sha256" | "preTokens" | "postTokens" | "detail">>;

/** A past todo kept to replay (W4 replay); `recorded` is the JSON of what the original run produced. */
export interface ReplayEntry {
  cohort: string;
  todoId: number;
  label: string;
  project: string;
  folder: string;
  workKind: string;
  size: string;
  brief: string;
  baseSha: string;
  policyHash: string;
  acceptance?: string;
  verifyMode: string;
  recorded: unknown;
  addedAt: number;
  /** `recorded` (default) or `golden` (migration v31); `headSha` and `overlay` (JSON text) are golden only. */
  kind?: "recorded" | "golden";
  headSha?: string;
  overlay?: string;
}
/** A golden entry as `putGoldenEntry` and `goldenEntries` carry it. */
export type GoldenEntryRow = ReplayEntry & { kind: "golden" };
export type ReplayRunState = "queued" | "running" | "done" | "skipped" | "unavailable" | "failed";
export interface ReplayRunStart {
  batch: string;
  cohort: string;
  todoId: number;
  label?: string;
  kind?: "recorded" | "golden";
  harnessSha: string;
  harnessCfg: string;
  startedAt: number;
}
export interface ReplaySpendGroup {
  runId: number;
  bookings: number;
  ambiguous: number;
  knownTokens: number;
  knownCacheRead: number;
  knownUsdProxy: number;
  tokenGaps: number;
  costGaps: number;
}

export interface ReplayRunEnd {
  state: ReplayRunState;
  orderId?: string;
  verdict?: string;
  tokens?: number;
  interventions?: number;
  minutes?: number;
  freshCacheRead?: number;
  freshInputSide?: number;
  usageReceipt?: string;
  detail?: string;
  endedAt: number;
}
export interface ReplayRun extends Omit<ReplayRunStart, "startedAt">, Partial<Omit<ReplayRunEnd, "state">> {
  id: number;
  state: ReplayRunState;
  startedAt?: number;
  /** Golden grade (`pass` | `fail` | `unavailable`) and its JSON text; empty until graded. */
  grade?: string;
  gradeJson?: string;
  gradeReceipt?: string;
}
/** What the ledger knows about a todo's orders, for a replay entry. */
export interface TodoReplayFacts {
  /** The newest order verdict. */
  verdict?: string;
  /** The todo's first base. */
  baseSha?: string;
  /** The first order's policy hash and verify mode. */
  policyHash?: string;
  verifyMode?: string;
  orderIds: string[];
  /** From the first order's start to the last outcome. */
  minutes?: number;
}

/** One order of a todo as the golden builder reads it; absent fields were not recorded. */
export interface TodoOrderSpan { orderId: string; source: string; createdAt: number; baseSha?: string; headSha?: string; endedAt?: number }

interface StoredOrderIdentity {id:string;source:string;folder:string;task:string;chat_id:number;created_at:number}
function orderIdentity(row:StoredOrderIdentity):Order {
  return {id:row.id,source:row.source as OrderSource,folder:row.folder,task:row.task,chatId:row.chat_id,createdAt:row.created_at};
}

/** Only facts needed across the projects list. Never fetch the briefs,
 * thread bodies or completed task rows just to display a count. */
export interface ProjectListFacts {
  todos: Array<{ folder: string; listed: number; retry: number }>;
  queue: Array<{ folder: string; id: number; status: "queued" | "running" }>;
  threads: string[];
}

/** Internal activity facts. Never select task instructions, output or hold text. */
export interface WorkspaceTaskFact {
  project: string;
  folder: string;
  id: number;
  status: Extract<TodoStatus, "running" | "queued" | "retry" | "waiting" | "awaiting-acceptance">;
  origin: NewTodo["createdBy"];
  kind: string;
  createdAt: number;
  startedAt: number | null;
  retryAt: number | null;
  paused: number;
  reason: unknown;
}

export interface WorkspaceFacts {
  latest?: { id: string; createdAt: number; headSha?: string; verificationId?: number };
  recent: Array<{ status: "done" | "failed" | "interrupted" | "cancelled"; startedAt: number; endedAt: number; kind?: WorkKind; todoId?: number }>;
  decisions: DecisionRow[];
  legs: LegRow[];
}

const TODO_ORDER = `CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
  CASE WHEN status = 'queued' THEN position END ASC, COALESCE(ended_at, created_at) DESC, id DESC`;

export interface Ledger {
  /** Release a file handle owned by a short-lived caller. */
  close?(): void;
  projectListFacts(): ProjectListFacts;
  workspaceTasks(): WorkspaceTaskFact[];
  /** One result per requested project in input order. No task text or customer revision. */
  workspaceFacts(projects: readonly { name: string; folder: string }[], decisionLimit: number, legLimit: number): WorkspaceFacts[];
  /** `cause` links the order to the message that started it; `parentOrderId` is the company order
   *  that dispatched it (spec §3.3). Both optional: an order without them stores NULL. */
  recordOrder(order: Order, opts?: { cause?: Cause; parentOrderId?: string }): void;
  recordOutcome(orderId: string, status: string, summary: string, at?: number): void;
  /** Boot sweep (ADR-0054): every order with no outcome and no activity (its newest event, else its
   *  creation) since `prevBootAt` — the start of the previous daemon life — was cut off by a restart.
   *  It gets the outcome `interrupted`, dated at that last activity: the latest moment it is known to
   *  have run, so "later work ended done" (expiry) is judged from it. Returns how many. Idempotent. */
  endInterruptedOrders(prevBootAt: number): number;
  getOutcome(orderId: string): { status: string; summary: string } | undefined;
  /** Persist the worker's SDK session id against an order, so it can later be resumed. `provider`
   *  records WHICH SDK minted it — a session id is only meaningful to the SDK that issued it. */
  recordSession(orderId: string, sdkSessionId: string, provider?: Provider): void;
  /** The most recently recorded SDK session id for a folder/chat (for resume), if any. When
   *  `provider` is given, ids minted by a DIFFERENT SDK are skipped: handing a Codex thread id to
   *  the Claude SDK (or vice versa) fails the run outright ("No conversation found with session
   *  ID"). Ids recorded before ownership was tracked have no owner and are still returned — see
   *  canResumeWith for why unknown ownership is tried rather than discarded. */
  lastSessionFor(folder: string, chatId: number, provider?: Provider): string | undefined;
  /** The same latest SDK session for a folder/chat, with the SDK that minted it (undefined = not
   *  recorded). For a fork, which must know the SDK (ADR-0050): an unknown owner is never forked. */
  lastSessionRow(folder: string, chatId: number): { sessionId: string; provider?: Provider } | undefined;
  /** Latest exact folder/chat owner, including unknown provider or todo on legacy rows. */
  lastDispatchSessionOwner(folder: string, chatId: number): { orderId: string; sessionId: string; todoId?: number; provider?: Provider } | undefined;
  listRecent(limit?: number): Order[];
  /** Exact persisted order identity, independent of the recent-history page. */
  orderById(id:string):Order|undefined;
  hasOrderForTodo(todoId: number): boolean;
  /** Every distinct folder an order was ever recorded for, sorted (the projects Neo has seen). */
  folders(): string[];
  /** A folder named `name` (its basename) that the ledger has orders for, else a queued or running
   *  todo's — bounded; undefined when there is none. */
  folderNamed(name: string): string | undefined;
  /** When Neo last started work in a folder (its newest order), if ever. */
  lastOrderAt(folder: string): number | undefined;
  /** Audit: a risky action that trust auto-approved (the compensating control for the bypassed gate). */
  recordAutoApproval(orderId: string, reason: string): void;
  autoApprovalsFor(orderId: string): string[];
  /** Append one line of a conversation (keyed by chat = the thread), e.g. "user"/"assistant". */
  recordMessage(chatId: number, role: string, content: string): void;
  /** Write one transcript line; returns its id (the message ref, spec §3.2). */
  insertMessage(m: NewMessage): number;
  /** One page of a thread, newest first. `before` is a keyset cursor: only ids below it. */
  messagesInThread(threadId: number, opts: { before?: number; limit: number }): MessageRow[];
  messageById(id: number): MessageRow | undefined;
  /** The message posted as Telegram `channelMsgId` in `chatId`, if we recorded it. */
  messageByChannel(chatId: number, channelMsgId: number): MessageRow | undefined;
  /** Remember the channel's id for a posted message, keyed by the chat it was POSTED to. Posted in the
   *  row's own chat → on the row (`messageByChannel`); posted elsewhere (a Decisions-group line, a web
   *  line mirrored to Telegram) → a binding-only `message_routes` row (`routeCause`), which carries no
   *  delivery route (`routeFor` ignores it). */
  setChannelMsg(msgId: number, chatId: number, channelMsgId: number): void;
  /** File an already-written message under a thread (a root is written before its own id is known). */
  setMessageThread(msgId: number, threadId: number): void;
  insertThread(t: NewThread): void;
  threadById(id: number): ThreadRow | undefined;
  setThreadState(id: number, state: ThreadState, at: number): void;
  /** A new line joined the thread: record it as the newest and bump `updated_at`. `learn`: the
   *  project the line worked in fills the thread's project/folder when it has none yet — set once,
   *  never overwritten (spec §3.2). One UPDATE either way. */
  touchThread(id: number, lastMsgId: number, at: number, learn?: { project: string; folder: string }): void;
  /** The ledger's facts about one thread (spec §5), for deriveThreadState. */
  threadFacts(id: number): ThreadFacts;
  /** One thread's facts for settling its decisions (ADR-0038, decision-settle.ts). Operator
   *  messages carry their message id; trace turns it into a ref. */
  decisionSettleFacts(threadId: number): SettleFacts;
  /** The same facts for given decisions, thread or not (ADR-0053's cleanup): the thread-only facts
   *  (chat lines, the thread's done ends) are empty, so only plan, parked and expiry rules apply. */
  decisionSettleFactsByIds(ids: string[]): SettleFacts;
  /** The operator closes a thread (ADR-0038): `closed_by_operator`, its open decisions dismissed with
   *  `reason`, the todos parked on them cancelled. `stillActive`: its queued/running todos, untouched. */
  closeThread(threadId: number, reason: string, at: number): { closed: boolean; missing?: boolean; decisions: number; todosCancelled: number[]; stillActive: number[] };
  /** A new operator message reopens a closed thread. */
  reopenThread(threadId: number): void;
  /** The message a Telegram reply target was routed under (`message_routes.msg_id/thread_id`), if recorded. */
  routeCause(chatId: number, messageId: number): Cause | undefined;
  /** Orders, todos, decisions and the tool-action count linked to a thread; each list ≤ `limit`. */
  threadArtifacts(threadId: number, limit: number): ThreadArtifacts;
  /** The newest todo filed under a thread for one folder (what an `→ todo` tap just made). */
  newestTodoInThread(threadId: number, folder: string): TodoRow | undefined;
  /** Append one governed tool call (single INSERT; retention amortised — see TOOL_ACTIONS_KEEP). */
  recordToolAction(a: NewToolAction): void;
  /** Each distinct (tool, label) of the calls at or after `since` that the governor or the trust allowed
   *  (`allow`/`auto`), in orders that ended `done`, with those orders' ids (ADR-0044: the tools catalogue's
   *  usage counts). Only the tools a card can name: Bash, Skill and MCP tools. One parameterized query. */
  toolUsage(opts: { since: number }): Array<{ tool: string; label: string; orderIds: string[] }>;
  /** The duration of every completed `tool_api` relay call at or after `since` (not refused, not a
   *  network error or timeout), for the catalogue's p50. One parameterized query. */
  relayLatencies(opts: { since: number }): Array<{ card: string; ms: number }>;
  planByPath(folder: string, path: string): PlanRow | undefined;
  planById(id: number): PlanRow | undefined;
  plansForAuthor(folder: string, orderId: string): PlanRow[];
  pendingPlanExecutions(afterId: number): PlanRow[];
  /** Insert, or update the row for (folder, path); returns the stored row. An omitted `version` keeps the
   *  stored one; `updatedAt` is always now (a caller that spreads a read row cannot freeze it). */
  upsertPlan(p: PlanDraft): PlanRow;
  /** The plan whose CURRENT card is `decisionId`, while it still awaits (draft/sent/approved), becomes
   *  `done` because other work built it (ADR-0054); `evidence` goes in the event. Returns its id, or
   *  undefined when no awaiting plan has that card. */
  markPlanDoneByCard(decisionId: string, evidence: string, at?: number): number | undefined;
  /** The plan whose current card is `decisionId` (ADR-0065: the strip's Approve button). */
  planByCard(decisionId: string): PlanRow | undefined;
  /** Which of `ids` are a plan's current card (one indexed read; the console polls it, ADR-0054). */
  planCardIds(ids: string[]): Set<string>;
  /** The newest todo an Execute made for this plan. */
  todoForPlan(planId: number): TodoRow | undefined;
  /** Newest-updated first, bounded (default 50, max 100); `project` filters. */
  listPlans(project?: string, limit?: number): PlanRow[];
  /** A project's plans that are not over (not done/abandoned), newest first, at most `limit` (≤100). */
  openPlans(project: string, limit: number): PlanRow[];
  /** The plans filed in a thread, oldest first, bounded. */
  plansInThread(threadId: number, limit: number): PlanRow[];
  /** The console's thread list (spec §6): newest-updated first, filtered, keyset-paged. `before` is
   *  the previous page's `next` (opaque); `limit` is clamped to 1..PAGE_MAX. */
  listThreads(f: ThreadFilter, page: { before?: string; limit: number }): { rows: ThreadListRow[]; next?: string };
  /** The threads in one state, oldest-updated first, inside `since`/`until` (updated_at), no counts —
   *  the attention producers' read. `limit` is clamped to 1..PAGE_MAX. */
  threadsByState(state: ThreadState, f: { since?: number; until?: number; limit: number }): ThreadRow[];
  /** One thread as a list row (with its counts) — the console's live row update. */
  threadListRow(id: number): ThreadListRow | undefined;
  /** Every attention row (open or resolved) one producer has for one project. */
  attentionRows(project: string, source: AttentionSource): AttentionRow[];
  /** One identity, including resolved items that may reopen. */
  attentionByKey(project: string, source: AttentionSource, kind: string, key: string): AttentionRow | undefined;
  attentionById(id: number): AttentionRow | undefined;
  /** A new open item; returns its id. */
  insertAttention(d: AttentionDraft, at: number): number;
  updateAttention(id: number, patch: AttentionPatch): void;
  /** Open, not snoozed at `now`: severity first (high, normal, low), then newest seen; ≤ PAGE_MAX. */
  listOpenAttention(f: { project?: string; now: number; limit?: number }): AttentionRow[];
  /** Every open item not snoozed at `now`, uncapped (the digest counts them all; the table holds only
   *  live findings plus recently resolved ones, so it stays small). Severity first, newest seen. */
  allOpenAttention(now: number): AttentionRow[];
  /** The projects where one producer still has a live row (open, or dismissed and still seen) — the
   *  ones its next reconcile must visit even when it reports nothing there. */
  attentionProjects(source: AttentionSource): string[];
  /** Small per-key engine state as JSON (`gh:<project>` → the last scan). */
  getMeta(key: string, opts?: { strict?: boolean }): { value: unknown; updatedAt: number } | undefined;
  hasMetaWithPrefix(prefix: string): boolean;
  listMetaWithPrefix(prefix: string, limit: number): unknown[];
  setMeta(key: string, value: unknown, at: number): void;
  deleteMeta(key: string): void;
  /** The operator's pins (ADR-0065), newest first. `state` null removes the pin. */
  setPin(ref: string, state: PinState | null, at: number): void;
  listPins(): PinRow[];
  /** Record this daemon's start; only the newest 100 boots are kept. */
  recordBoot(b: BootRow): void;
  /** The newest boot record (the running build). */
  lastBoot(): BootRow | undefined;
  /** Delete one source's rows resolved before `before` (not dismissed: those remember the operator). */
  pruneAttention(source: AttentionSource, before: number): void;
  /** Project notes a sender sent (ADR-0043), newest first: open ones, and ones resolved at or after
   *  `resolvedSince`. */
  notesFrom(fromProject: string, resolvedSince: number, limit: number): AttentionRow[];
  /** The attention items a todo was made from (`→ todo`). */
  attentionByTodo(todoId: number): AttentionRow[];
  /** A todo handed on to a continuation: the items linked to `from` now link to `to`. */
  relinkAttentionTodo(from: number, to: number): void;
  /** How many notes `fromProject` raised since `since`, and how many are open from it to `project`. */
  noteCounts(fromProject: string, project: string, since: number): { sentSince: number; openToTarget: number };
  /** Questions (ADR-0050), filtered by the asking order (its ref is `q-<order>-<n>`) and/or the
   *  (sender, target) pair: `total` = raised at or after `since`, `open` = not resolved (any age). */
  questionCounts(f: { fromOrder?: string; pair?: { from: string; to: string }; since: number }): { total: number; open: number };
  /** The rows held for live delivery to one folder (ADR-0050 §4), oldest first: open `fyi`/`request`
   *  notes from `main` to it, and resolved questions `project` asked (an answer or a failure line)
   *  that were not withdrawn or dismissed. Only rows with `delivered_at` empty. */
  heldLive(f: { folder: string; project: string }): AttentionRow[];
  /** Mark rows delivered at `at`, in one transaction; only rows still held change. Returns those ids. */
  markNotesDelivered(ids: number[], at: number): number[];
  /** Every open question (ADR-0050) — the boot sweep fails the ones no consult answers any more. */
  openQuestions(): AttentionRow[];
  /** Held question rows (answers and failure lines) resolved before `before`. */
  heldAnswers(before: number): AttentionRow[];
  /** The projects that have threads and how many, most recently active first (bounded). */
  threadProjects(limit: number, state?: ThreadState): Array<{ project: string; threads: number }>;
  /** FTS5 search over every message, newest first, keyset-paged by id. Operator characters in `q`
   *  are quoted (never a syntax error); any failure is an empty list. */
  searchMessages(q: string, f: { project?: string; before?: number; limit: number }): SearchHit[];
  // ---- Index the why (WCCA W7, ADR-0099/0100, ledger v22) ----
  /** INSERT OR IGNORE one row per (folder, sha, order); returns how many rows were new. */
  recordRunCommits(rows: NewRunCommit[]): number;
  /** The rows for these shas of one repository folder, by sha then order (every order that made the commit). */
  runCommitsOf(folder: string, shas: string[]): RunCommitRow[];
  /** The commits an order made, oldest commit first. */
  runCommitsForOrder(orderId: string): RunCommitRow[];
  recordCorrection(c: NewCorrection): number;
  /** Corrections at or after `since`, oldest first; optionally of one project, at most `limit` (none: all). */
  correctionsSince(since: number, opts?: { project?: string; limit?: number }): CorrectionRow[];
  /** Mark rows reviewed by loop run `runId`; returns how many changed. */
  markCorrectionsReviewed(ids: number[], runId: number, at: number): number;
  /** Point rows at the proposal (`att:<id>`) that used them. */
  linkCorrections(ids: number[], proposalRef: string): number;
  /** Set the outcome of every row linked to the proposal. */
  settleCorrections(proposalRef: string, outcome: "applied" | "rejected", at: number): number;
  /** The newest `result` message of the project, if any. */
  lastResultLineAt(project: string): number | undefined;
  /** TEST-ONLY seam: the EXPLAIN QUERY PLAN text of a named hot query (spec §11.11). */
  _explain(query: "messagesInThread" | "threadsByProject" | "threadsByState" | "threadsRecent" | "historyFeed"): string;
  /** Task history (ADR-0067): the change-feed rows after `afterId`, in id order, at most `limit`
   *  (clamped to 1..HISTORY_PAGE_MAX). */
  historyFeed(afterId: number, limit: number): HistoryFeedRow[];
  /** The oldest feed id still kept (none when the feed is empty) and the newest id ever written (0 when
   *  none), so a reader whose cursor is behind `oldest - 1` knows rows were pruned before it read them. */
  historyFeedBounds(): { oldest?: number; newest: number };
  /** Keep the newest `keep` feed rows; returns how many were deleted. A `keep` that is not a
   *  non-negative integer deletes nothing. */
  pruneHistoryFeed(keep: number): number;
  /** The source rows of `table` with these keys, in key order; a key with no row (or a row that is not a
   *  history source) is absent. */
  historyRows<T extends HistoryTable>(table: T, keys: string[]): Array<{ key: string; row: HistoryRowMap[T] }>;
  /** The source rows of `table` after `afterKey` (none: from the start), in key order, at most `limit`
   *  (clamped to 1..HISTORY_PAGE_MAX). An integer table with a non-integer `afterKey` gives none. */
  historyScan<T extends HistoryTable>(table: T, afterKey: string | undefined, limit: number): Array<{ key: string; row: HistoryRowMap[T] }>;
  /** Each order's chain of ancestors by `parent_order_id`, at most `maxDepth` levels up (one recursive
   *  query). Every requested id has an entry. */
  historyLineage(orderIds: string[], opts: { maxDepth: number }): Map<string, OrderLineage>;
  /** The ids of the orders for `folder` created from `from` to `to` (ms, inclusive), oldest first, at most
   *  `limit` (the history firewall looks for a customer-driven brief delivered into a live session). */
  historyFolderOrders(folder: string, from: number, to: number, limit: number): string[];
  /** FTS5 search over workers' streamed lines (`text` and `progress`), newest first: never a
   *  `CUSTOMER_CHAT` line or a line on an `ingress` thread. A query FTS5 cannot read gives none. */
  searchWorkerLines(q: string, f: WorkerLineFilter): SearchHit[];
  /** The full transcript for a chat, oldest-first; `limit` keeps only the most recent N. */
  conversation(chatId: number, limit?: number): ConversationMessage[];
  /** Loop scheduler state — last fire time + explicit enable override (implements LoopStateStore). */
  getLastRun(name: string): number | undefined;
  setLastRun(name: string, at: number): void;
  isEnabled(name: string): boolean | undefined;
  setEnabled(name: string, on: boolean): void;
  /** Custom loop definitions (data-driven loop CRUD) — opaque JSON keyed by name. */
  saveLoopDef(name: string, json: string): void;
  listLoopDefs(): Array<{ name: string; json: string }>;
  deleteLoopDef(name: string): void;
  /** One context reset or its follow-up (ADR-0021): `handoff`, `clear`, `deferred`, `resumed`
   *  (a fresh session started from a handoff note) or `fresh` (a loop started fresh). Returns the
   *  row id, so a later measurement can fill in its detail. */
  recordContextEvent(folder: string, verdict: string, occupancy: number, at?: number, extra?: ContextEventExtra): number;
  /** Newest first. A number is the legacy `limit`. */
  listContextEvents(opts?: number | { folder?: string; verdicts?: readonly string[]; limit?: number }): ContextEventRow[];
  /** Merge `detail` into a context event's detail (e.g. a resumed session's orientation). */
  updateContextEventDetail(id: number, detail: Record<string, unknown>): void;
  /** The folder's newest `handoff` that no `resumed` (or later `clear`) row has followed yet — the
   *  note a fresh session there must start from. */
  pendingHandoff(folder: string): ContextEventRow | undefined;
  /** LEARNED cache-TTL input: one (idle gap before a resume, was the prompt cache still warm?)
   *  observation, so the effective staleness TTL can be derived from real behavior instead of a
   *  fixed provider-documented number (see context-policy.ts effectiveCacheTtlMs). */
  recordCacheObservation(gapMs: number, hit: boolean, at?: number): void;
  /** Most recent observations, newest-first, capped by `limit`. */
  listCacheObservations(limit?: number): Array<{ gapMs: number; hit: boolean; at: number }>;
  /** The SDK-reported context window of `model` (its canonical id) as of `at` (ADR-0013). */
  recordModelWindow(model: string, tokens: number, at?: number): void;
  /** The newest SDK-reported context window per model: canonical model id → tokens. */
  modelWindows(): Record<string, number>;
  /** Wipe the resume-target session id for every order in this folder (fresh start after a handoff/clear). */
  clearSessionsFor(folder: string): void;
  /** A missing legacy transcript is recoverable only for completed operator orders in one resume lane. */
  endedResumes(folder: string, chatId: number): boolean;
  retireEndedResumes(folder: string, chatId: number): void;
  /** True when a customer order is in that resume lane: `endedResumes` then stays false for good. */
  customerResumeHolds(folder: string, chatId: number): boolean;
  /** Persist the map from a sent channel message → the project it belongs to, so a reply to that
   *  message routes back to the right project even after a /reload (source of truth for MessageRoutes). */
  rememberRoute(chatId: number, messageId: number, target: RouteTarget, cause?: Cause): void;
  /** The project a replied-to message belongs to, or undefined if it isn't tracked (any more). */
  routeFor(chatId: number, messageId: number): RouteTarget | undefined;
  /** Graceful reload: replace the open-session snapshot (what was live at shutdown). */
  saveOpenSessions(rows: OpenSessionRow[]): void;
  /** Read AND clear the snapshot — consumed once at boot so a later boot restores nothing stale. */
  takeOpenSessions(): OpenSessionRow[];
  /** Append one diagnostic event (single cheap INSERT; retention amortised — see EVENTS_KEEP). The
   *  durable trail to diagnose instability from (API retry loops, wedged dispatches, stalls). */
  recordEvent(
    kind: string,
    input?: { orderId?: string; sessionId?: string; folder?: string; data?: Record<string, unknown>; at?: number; cause?: Cause },
  ): void;
  /** Recent events, newest-first. Filter by kind and/or orderId; capped by `limit` (default 50). */
  listEvents(opts?: { kind?: string; orderId?: string; dataId?: number; limit?: number; since?: number }): EngineEvent[];
  /** How many events of `kind` happened at or after `since` (one parameterized COUNT). Optional filters:
   *  `folder`, `project` (the event's `data.project`), and `unrefused` (skip events whose data has `refused`). */
  countEvents(opts: { kind: string; since: number; folder?: string; project?: string; unrefused?: boolean }): number;
  /** Enqueue a pending decision/alert. Returns its id. The queue survives a daemon restart. */
  openDecision(rec: NewDecision, at?: number): string;
  /** Record the channel + message id a decision was posted to (after the frontend sends it), so a
   *  reply to that message can resolve it. */
  setDecisionMessage(id: string, chatId: number, messageId: number): void;
  /** Open (unanswered) decisions/alerts, oldest-first — the secretary digest + /decisions read this. */
  listOpenDecisions(): DecisionRow[];
  /** Decisions raised under `orderId` and answered after `after` (ms), oldest answer first, at most `limit`
   *  (≤100). A loop's decisions carry the marker `loop:<name>` as `orderId` (WCCA W2 §4.5). */
  answeredDecisionsFor(orderId: string, after: number, limit: number): DecisionRow[];
  /** One project's open decisions (by project name or folder), oldest first, at most `limit` (≤100). */
  openDecisionsFor(project: string, folder: string, limit: number): DecisionRow[];
  /** The decision a replied-to channel message belongs to (the operator answered by replying). */
  decisionByMessage(chatId: number, messageId: number): DecisionRow | undefined;
  /** A decision by its id (the tappable-answer callback carries the id directly). */
  decisionById(id: string): DecisionRow | undefined;
  /** A decision by the start of its id (the `#ab12cd34` the operator sees); undefined when none or
   *  more than one match. `prefix` must be hex/dash only — the caller validates it. */
  decisionByPrefix(prefix: string): DecisionRow | undefined;
  /** Mark a decision answered + record the answer (the operator answered / a button was tapped). */
  resolveDecision(id: string, answer: string, at?: number, by?: AnswerBy): boolean;
  /** Close an alert (or a decision) without an answer — the operator acknowledged it. */
  dismissDecision(id: string, by?: AnswerBy): boolean;
  /** The first answer wins (ADR-0102): one conditional UPDATE from a status in `opts.from` (default `open`).
   *  A lost claim returns the row as it stands, with the winner's answer, surface and time. */
  claimDecision(id: string, answer: string, by: AnswerBy, opts?: { from?: Array<"open" | "expired">; at?: number }): { won: boolean; row?: DecisionRow };
  /** The card action journal (ADR-0102). */
  recordCardAction(r: Omit<CardActionRow, "id">): number;
  /** The newest row of `subject` whose outcome is `applied`. */
  lastAppliedCardAction(subject: string): CardActionRow | undefined;
  pruneCardActions(before: number): number;
  /** Remember which message rows carry which subjects and actions. */
  recordCardPosts(p: { chatId: number; messageId: number; kind: CardPostRow["kind"]; rows: Array<{ subject: string; actions: string[] }>; at: number }): void;
  /** Posts that carry `subject`, newest first. */
  cardPostsFor(subject: string, limit: number): CardPostRow[];
  /** The rows of one posted message, in row order. */
  cardPostRows(chatId: number, messageId: number): CardPostRow[];
  settleCardPost(chatId: number, messageId: number, subject: string, at: number): void;
  pruneCardPosts(before: number): number;
  /** The open escalation of a session: a decision with that session and no order. */
  openEscalationForSession(sessionId: string): DecisionRow | undefined;
  /** Close an open decision that no longer needs an answer (ADR-0038/0045), keeping `reason` in its
   *  answer. Only an `open` row changes. Todos parked on it (ADR-0029) are cancelled with the same
   *  reason and their ids come back — or, with `moveParkedTo`, wait on that decision instead
   *  (the question moved to a newer card, ADR-0053). */
  supersedeDecision(id: string, reason: string, at?: number, opts?: { moveParkedTo?: string }): { todosCancelled: number[] };
  /** Close an open decision whose work moved on without its answer (ADR-0053): status `expired`,
   *  `reason` in its answer. Only an `open` row changes. */
  expireDecision(id: string, reason: string, at?: number): void;
  /** Hear every decision that leaves `open` (answered, dismissed, superseded, expired), with its
   *  thread — the trace re-derives that thread (ADR-0053). Returns the unsubscribe. */
  onDecisionClosed(listener: (e: { id: string; threadId?: number; status: DecisionRow["status"]; via?: AnswerVia }) => void): () => void;
  /** Stamp the reminder fields (lastRemindedAt + reminderCount++) after a secretary digest. */
  noteDecisionsReminded(ids: string[], at?: number): void;
  /** Dispatcher inbox (ADR-0007): queue one final dispatch result for the company. Returns its id.
   *  It stays pending until delivered, so a reload or a closed company session cannot lose it. */
  queueDispatcherReport(project: string, text: string, at?: number, cause?: Cause): number;
  /** `SELECT 1` — throws when the database cannot be read (the health check, ADR-0010). */
  ping(): void;
  /** Run `fn` in one transaction: every write in it lands, or none does (a throw rolls back and
   *  rethrows). Nests as a savepoint. */
  transaction<T>(fn: () => T): T;
  /** Book one SDK result in the spend journal (one INSERT) and return its id. Atomic when called inside
   *  `transaction`. */
  bookSpend(row: SpendInput): number;
  /** The session's booked total: the newest journal row's `reading`, or undefined with no rows. */
  bookedTotal(sessionId: string): Reading | undefined;
  /** Journal rows with `since <= at <= until` (optionally one folder), oldest first. */
  spendIn(f: { since: number; until: number; folder?: string }): SpendRow[];
  /** The USD proxy summed over `since <= at <= until`. */
  costUsdIn(since: number, until: number): number;
  /** Rows whose reported reset (`five_hour` = 5h, `seven_day` = 7d) is `resetsAt`; any other type has none. */
  spendByLimitWindow(type: string, resetsAt: number): SpendRow[];
  /** The journal summed in SQL by (work class, source): one group per pair. The filter is a time range (optionally one
   *  folder) or a limit window (`resetsAt` of the 5h or 7d reset; any other type has none). */
  spendSums(
    f: { since: number; until: number; folder?: string } | { limitWindow: SpendLimitWindow; resetsAt: number },
    opts?: { excludeSources?: readonly string[] },
  ): SpendSumRow[];
  /** Group the rolling observation window independently of provider reset samples. */
  spendOrigins(since: number, until: number): SpendOrigin[];
  /** The `n` biggest run keys in a time range or limit window, by total tokens; `forkTotal` is the part booked by fork rows. */
  spendTop(
    f: { limitWindow: SpendLimitWindow; resetsAt: number } | { since: number; until: number },
    n: number,
  ): Array<{ runKey: string; source: string; project?: string; total: number; forkTotal: number }>;
  /** First calls of fresh queries in `since <= at <= until`, by the carrier of the order's newest `dispatch_start` event
   *  (`unknown` when the order has none) and by source. */
  freshByCarrier(since: number, until: number): FreshCarrierRow[];
  /** Plan P2 2.12: per run key in `since <= at <= until`, the input-side tokens and the cache writes among them. */
  spendCacheByRun(since: number, until: number): Array<{ runKey: string; project?: string; inputSide: number; cacheWrite: number; at: number }>;
  /** The tokens an order spent, or undefined when it has no rows. */
  orderTokens(orderId: string): RunTokens | undefined;
  /** The model API calls the spend journal booked for one order (`SUM(api_calls)`, 0 when none): the "turns" of plan v2 L.1. */
  orderApiCalls(orderId: string): number;
  /** The tokens a loop run spent, or undefined when it has no rows. */
  loopRunTokens(runId: number): RunTokens | undefined;
  /** Context reading, response count and first and last times of a session, or undefined with no rows. */
  sessionFacts(sessionId: string): SessionFacts | undefined;
  /** Delete rows with `at < before`; returns how many. */
  pruneSpend(before: number): number;
  /** The newest `rate_limit_sample` event for each window type. */
  latestRateLimitSamples(): RateLimitInfo[];
  /** The newest `rate_limit_sample` per window type that carries a utilization number. */
  latestRateLimitShares(): RateLimitInfo[];
  /** Record a transcript archive; returns its id. */
  insertArchive(a: ArchiveInput): number;
  /** Change the listed fields of one archive row; an empty patch changes nothing. */
  updateArchive(id: number, patch: ArchivePatch): void;
  /** Archives with `at < at` that are not yet pruned, oldest first. */
  archivesBefore(at: number): ArchiveRow[];
  /** Add a replay entry, or replace the one with the same (cohort, todo). */
  putReplayEntry(e: ReplayEntry): void;
  /** Recorded entries only; golden rows come from `goldenEntries`. */
  replayEntries(cohort: string): ReplayEntry[];
  /** Add a golden entry, or replace the one with the same (cohort, todo). */
  putGoldenEntry(e: GoldenEntryRow): void;
  goldenEntries(cohort: string): GoldenEntryRow[];
  gradeReplayRun(id: number, grade: string, gradeJson: string, gradeReceipt?: string): void;
  /** Aggregate spend deltas by replay attempt, with exact order links for review and tester spends. */
  replaySpendGroups(cohort: string, batch?: string): ReplaySpendGroup[];
  /** Sum of `spend.total` of replay rows booked at or after `since` (epoch ms, the spend `at` column). */
  replaySpendSince(since: number): number;
  /** Every run of a cohort, ordered by id (the harness index serves the per-harness reads). */
  replayRunsByHarness(cohort: string): ReplayRun[];
  removeReplayEntry(cohort: string, todoId: number): void;
  /** Every cohort with its entry count. */
  cohorts(): Array<{ cohort: string; entries: number }>;
  /** Open a replay run as `running`; returns its id. */
  startReplayRun(r: ReplayRunStart): number;
  endReplayRun(id: number, r: ReplayRunEnd): void;
  /** A cohort's runs, oldest first, optionally one batch. */
  replayRuns(cohort: string, batch?: string): ReplayRun[];
  /** Mark every `running` run `unavailable` ("cut by a new engine process"); returns how many. */
  cutRunningReplays(at: number): number;
  /** What a todo's orders tell a replay entry. */
  todoReplayFacts(todoId: number): TodoReplayFacts;
  /** Each order of a todo, oldest first: its source, start, base, and the outcome's head and time (ADR-0114 golden source). */
  todoOrderSpans(todoId: number): TodoOrderSpan[];
  /** Interventions on these orders: `decision` rows, `approval_timeout` events and approved plans linked to them. */
  interventionsFor(orderIds: string[]): number;
  /** Check the pending index without loading any report text. */
  hasPendingDispatcherReports(): boolean;
  /** Pending (undelivered) dispatcher reports, oldest first. */
  pendingDispatcherReports(): DispatcherReport[];
  /** Mark reports delivered (`at`), or back to pending (`null`) when a delivery failed. */
  setDispatcherReportsDelivered(ids: number[], at: number | null): void;
  /** Dispatches that recorded `dispatch_start` at or after `since` but never `dispatch_end` — the
   *  daemon died or was reloaded during them. Oldest first. */
  unfinishedDispatches(since: number): Array<{ orderId: string; folder?: string; project?: string; at: number; cause?: Cause; noDispatcher?: true }>;
  /** Todo queue (ADR-0008): add one todo at the END of its project's queue. */
  addTodo(rec: NewTodo, at?: number): TodoRow;
  /** After positive consumer storage cleanup, atomically continue the pinned plan and release last. */
  /** Apply a bound owned re-verification and release its hold in one synchronous transaction. */
  completeWorkspaceConsumerReverify(input: WorkspaceConsumerReverifyInput): WorkspaceConsumerReverifyResult;
  continueWorkspaceConsumerPlan(token: WorkspaceConsumerToken, next: NewTodo, at: number): TodoRow;
  reserveWorkspaceConsumer(input: WorkspaceConsumerReservation): WorkspaceConsumer | { refused: string };
  workspaceConsumer(id: string): WorkspaceConsumer | undefined;
  workspaceConsumerByRoot(rootTodoId: number): WorkspaceConsumer | undefined;
  activateWorkspaceConsumer(token: WorkspaceConsumerToken, revision: string, at: number): boolean;
  beginWorkspaceConsumerFinalization(token: WorkspaceConsumerToken, at: number): boolean;
  quarantineWorkspaceConsumer(token: WorkspaceConsumerToken, at: number): boolean;
  releaseWorkspaceConsumer(token: WorkspaceConsumerToken, result: WorkspaceConsumerResult, at: number): boolean;
  reserveWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string, name: string, at: number): boolean;
  transitionWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string, expected: ContainerState, next: ContainerState, containerId?: string): boolean;
  /** Trusted cleanup only: inspected labels and exact resource identity were proved by the caller. */
  adoptWorkspaceConsumerContainerForCleanup(token: WorkspaceConsumerToken, opId: string, expected: ContainerState, name: string, containerId: string): boolean;
  clearWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string): boolean;
  listPendingWorkspaceConsumers(limit: number, after?: WorkspaceConsumerCursor): WorkspaceConsumer[];
  reserveMainWorkspace(input: WorkspaceReservation): MainWorkspace | {refused: string};
  reserveWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string, name: string, at: number): boolean;
  transitionWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string, expected: ContainerState, next: ContainerState, containerId?: string): boolean;
  clearWorkspaceContainer(attempt: WorkspaceResourceAttempt, opId: string): boolean;
  beginWorkspaceImport(attempt: BoundWorkspaceAttempt, expected: string | null, next: string, at: number): boolean;
  completeWorkspaceImport(attempt: BoundWorkspaceAttempt, sha: string, at: number): boolean;
  setMainWorkspace(attempt: WorkspaceAttempt | BoundWorkspaceAttempt, expected: WorkspaceState, patch: WorkspacePatch): boolean;
  settleWorkspacePreparation(attempt: WorkspaceAttempt, expected: "reserved" | "quarantined", disposition: "retained" | "released", at: number): boolean;
  settleWorkspaceAttempt(attempt: BoundWorkspaceAttempt, disposition: "retained" | "released" | "quarantined", at: number): boolean;
  mainWorkspaceForTodo(todoId: number): MainWorkspace | undefined;
  mainWorkspaceAtPath(path: string): boolean;
  listMainWorkspaces(filter: WorkspaceFilter): MainWorkspace[];
  admitDispatchBatch(input: BatchAdmission, at: number): BatchResult;
  continueTodo(oldTodoId: number, next: NewTodo, at: number, attempt?: WorkspaceAttempt): TodoRow;
  requireTodoFinalization(attempt: TodoAttempt, at: number): boolean;
  finalizeTodoAttempt(attempt: TodoAttempt, result: FinalizationResult, at: number): boolean;
  /** Durable exact-attempt proof for owners before cleanup; absence is never completion. */
  readTodoAttemptFinalization(attempt: TodoAttempt): FinalizationResult | undefined;
  listPendingTodoFinalizations(limit: number, after?: { orderCreatedAt: number; orderId: string }): PendingTodoFinalization[];
  hasPendingTodoFinalization(folder: string): boolean;
  mainAdmissionOwners(): Array<{ key: string; folder: string; durable: boolean; canonical: boolean; main: boolean }>;
  mainTodoOrigin(todoId: number): "fresh" | "canonical" | "worktree" | "unknown";
  hasNonterminalWorkspacePlan(rootTodoId: number): boolean;
  releaseDispatchBatch(id: number, outcomes: ChildOutcome[], brief: string, at: number): boolean;
  dispatchBatchForTodo(todoId: number): DispatchBatch | undefined;
  dispatchBatchById(id: number): DispatchBatch | undefined;
  cancelDispatchBatch(id: number, parentOrderId: string, at: number, queuedChildren?: boolean): BatchResult;
  listWaitingDispatchBatches(limit?: number, afterId?: number): DispatchBatch[];
  dependencyHeldSynthesisIds(limit: number): number[];
  todoById(id: number): TodoRow | undefined;
  /** The todo a dispatch order belongs to (its run's end releases the queue). */
  todoByOrder(orderId: string): TodoRow | undefined;
  todoHasContinuation(todoId: number): boolean;
  /** Todos filtered by folder and/or status. Queued ones come in queue order; others newest first.
   *  `limit` caps the result. */
  /** All projects. Do not load task bodies, sort the backlog or cap incident counts. */
  queueCounts(): { queued: number; oldest: number | null };
  listTodos(opts: { folder?: string; statuses?: TodoStatus[]; failure?: string; limit?: number; lane?: "main" | "side" }): TodoRow[];
  /** The start (≤ `maxChars`) and creation time of every todo brief created at or after `since` that the
   *  operator gave, not the engine: no plan step (`plan_id`), no todo opened from an attention item, none
   *  cancelled (ADR-0044 skillify). */
  operatorTodoBriefs(opts: { since: number; maxChars: number }): Array<{ project: string; folder: string; brief: string; at: number }>;
  /** `retryAt: null` clears it. */
  updateTodo(
    id: number,
    patch: Partial<Pick<TodoRow, "status" | "orderId" | "result" | "startedAt" | "endedAt" | "attempts" | "brief" | "lane" | "summary" | "size" | "sizeBy" | "passes" | "acceptance">> & {
      retryAt?: number | null;
      /** `null` clears the previous attempt's failure classification. */
      failure?: string | null;
      /** The latest move up (ADR-0072), stored as JSON; `null` clears it. */
      sizeUp?: SizeUp | null;
      waitingOn?: string | null;
      /** `null` clears it (a side todo moved to the main lane, ADR-0057). */
      laneKind?: LaneKind | null;
      /** `null` clears it: the kept best-of-N attempt becomes an ordinary todo (ADR-0120). */
      bestOf?: number | null;
    },
  ): void;
  /** The decisions order `orderId` raised that are still open, oldest first; `plan` marks a plan
   *  card's decision (its Approve/Execute tap has its own path, ADR-0019). ADR-0029. */
  openDecisionsForOrder(orderId: string): Array<{ id: string; question: string; plan: boolean }>;
  /** The `waiting` todos parked on decision `decisionId`, oldest first (ADR-0029). */
  todosWaitingOn(decisionId: string): TodoRow[];
  /** `retry` todos whose `retryAt` has come, oldest due first. */
  dueTodoRetries(now: number): TodoRow[];
  /** Todo #byId of `folder` finished in `threadId`: the todos there that had ALREADY STOPPED when #byId
   *  was created — `failed`, `retry`, or a due retry already back in the queue — become `done`, their
   *  result naming #byId and keeping the old one. #byId was dispatched after they stopped, so it was
   *  their redo; a sibling queued alongside them is not touched (ADR-0027 §6). Returns the closed ids. */
  closeSupersededTodos(threadId: number, folder: string, byId: number, at: number): number[];
  /** Move one queued todo or an ordered group within a single lane to a clamped 1-based position. */
  moveTodo(id: number | readonly number[], position: number): void;
  /** Folders with queued work in the requested lane. Preserve the global oldest-project order. */
  queuedTodoFolders(lane?: "main" | "side"): string[];
  /** All running todos on the host and the requested project's three occupancy counts. */
  runningTodoCounts(folder: string): { host: number; main: number; side: number; customer: number };
  /** Main lane length, or the current one-based FIFO rank of a specific queued todo. */
  queuedMainCount(folder: string, throughId?: number): number;
  /** Pause (`reason`) or resume (`null`) a project's queue. */
  setTodoPaused(folder: string, reason: string | null, at?: number): void;
  todoPaused(folder: string): { reason: string; at: number } | undefined;
  /** Every paused todo queue (bounded by the folders the engine knows — a handful). */
  listTodoPaused(): Array<{ folder: string; reason: string; at: number }>;

  // ---- Verification (WCCA W1, ADR-0085, ledger v19) ----
  /** Start facts of a dispatch order. Only the given fields are written; call after `recordOrder`. */
  setOrderStart(orderId: string, facts: OrderStartFacts): void;
  /** End facts of an order. MUST be called AFTER `recordOutcome`: `recordOutcome` is `INSERT OR REPLACE`
   *  and would wipe these columns; with no outcome row yet this updates nothing. Only the given fields
   *  are written (a later call merges). */
  setOrderEnd(orderId: string, facts: OrderEndFacts): void;
  /** Start and end facts of an order (absent fields omitted); `{}` for an unknown order. */
  orderFacts(orderId: string): OrderFacts;
  /** The base sha of a todo's EARLIEST order that recorded one (a retry or a continuation keeps verifying from it). */
  todoBaseSha(todoId: number): string | undefined;
  /** Store one verification; returns its id. Every 50th insert drops old excerpts (see `setVerificationRetention`). */
  recordVerification(v: Verification & { folder: string; project: string; todoId?: number }): number;
  verificationById(id: number): StoredVerification | undefined;
  /** The verifications of an order, oldest first. */
  verificationsForOrder(orderId: string): StoredVerification[];
  /** The newest `claim_recorded` event of an order, parsed. */
  latestClaim(orderId: string): Claim | undefined;
  /** Keep a resolved policy body under (folder, hash); an existing row is left as it is. */
  savePolicy(folder: string, hash: string, body: unknown, at?: number): void;
  /** Mark a saved policy accepted. No-op when (folder, hash) was never saved. */
  acceptPolicy(folder: string, hash: string, by: string, at?: number): void;
  /** The folder's newest accepted policy (by `acceptedAt`). */
  acceptedPolicy(folder: string): StoredPolicy | undefined;
  policyByHash(folder: string, hash: string): StoredPolicy | undefined;
  /** The folder's newest resolved policy row (by `created_at`): what a `policy_changed` accept must match. */
  newestPolicy(folder: string): StoredPolicy | undefined;
  /** Raw per-order cohort rows (orders with an outcome ended in [since, until)) for `verify-metrics.ts`. */
  verifiedRows(opts: { folder?: string; since: number; until: number }): VerifiedRow[];
  /** Store one review's deficiencies as rows of verification `verificationId` (ledger v33). */
  recordReviewFindings(verificationId: number, rows: NewReviewFinding[], at?: number): void;
  /** Open kept findings of a todo (else of the order). */
  openFindings(scope: { todoId?: number; orderId: string }): ReviewFindingRow[];
  /** Close open findings; a row already resolved is left as it is. Returns how many changed. */
  resolveFindings(updates: Array<{ id: number; status: Exclude<FindingStatus, "open">; by: number; at: number }>): number;
  /** Findings created in [since, until), for the fix rate. */
  findingStats(opts: { since: number; until: number; folder?: string }): FindingStatRow[];
  /** The PR metrics of a window (ADR-0097, spec §11): a plain wrapper of `pr-metrics.ts` over this ledger. */
  prMetrics(since: number, until: number): PrMetrics;
  /** Days to keep verification excerpts (default 90). */
  setVerificationRetention(days: number): void;

  // ---- Find the bug (WCCA W2, ADR-0086, ledger v20) ----
  /** Record one cause in a transaction. `revision` is 1 + the highest revision among rows with the same `todoId`
   *  (when set), else the same `orderId`. Status is `no_defect` for a no-defect row, else `suspected`. */
  recordCause(c: NewCause, at: number): CauseRow;
  /** The highest-id cause of a todo (when `todoId` is given) or else of an order. A row whose `body` JSON does not
   *  parse is skipped by every cause reader (fail closed). */
  latestCause(ref: CauseRef): CauseRow | undefined;
  /** Every cause of the todo (or else the order), oldest first. Unparseable rows are skipped. */
  causesFor(ref: CauseRef): CauseRow[];
  /** One cause by id; undefined when unknown or its body does not parse. */
  causeById(id: number): CauseRow | undefined;
  /** True when a `suspected` or `supported` cause exists for the todo (or else the order). */
  hasSuspectedCause(ref: CauseRef): boolean;
  /** `suspected` -> `supported`, once. True when a row changed (false for any other status or an unknown id). */
  markCauseSupported(id: number, verificationId: number, at: number): boolean;
  /** Create the incident for (project, fingerprint) as `open`, or refresh an existing one's title, excerpt, url,
   *  trace, counts and seen range. Never changes `state` or the fix fields. One transaction. */
  upsertIncidentFromSource(i: SourceIssueRow, at: number): { row: IncidentRow; created: boolean };
  upsertMonitorIncident(i: SourceIssueRow, at: number): { row: IncidentRow; created: boolean };
  incidentById(id: number): IncidentRow | undefined;
  incidentByFingerprint(project: string, fingerprint: string): IncidentRow | undefined;
  /** Newest `updated_at` first, at most `limit`. */
  listIncidents(opts: { project?: string; states?: IncidentState[]; limit: number }): IncidentRow[];
  /** Write the given keys (a whitelist of `IncidentRow` fields); a key present with `undefined` writes NULL.
   *  Always sets `updated_at`. Unknown keys are ignored. */
  updateIncident(id: number, patch: Partial<IncidentRow>, at: number): void;
  /** The todos linked to an incident, oldest first. */
  todosForIncident(id: number): TodoRow[];
  /** The newest `ready` order (by outcome time) of any todo linked to the incident, with its verification's first
   *  reproduction test file and cause id when stored; undefined when none. */
  incidentFixFacts(id: number): IncidentFixFacts | undefined;
  /** How many incident-linked todos of `project` were created at or after `since`. */
  incidentTodosMadeSince(project: string, since: number): number;
  /** How many incidents of `project` were opened in [since, until). */
  incidentsOpenedInWindow(project: string, since: number, until: number): number;
  /** Start a loop run row; returns its id. */
  startLoopRun(r: NewLoopRun): number;
  /** Close a loop run (`total_tokens` is the sum of `e.tokens`). */
  endLoopRun(id: number, e: LoopRunEnd): void;
  /** Fires and tokens of loop `name` started at or after `dayStart`. A fire is a row whose outcome is not `gated`,
   *  `capped` or `gate-error` (manual fires and still-running rows count). */
  loopDaySpend(name: string, dayStart: number): { fires: number; tokens: number };
  lastLoopRun(name: string): LoopRunRow | undefined;
  /** Runs of a folder started in [since, until), oldest first, at most `limit`. */
  loopRunsInWindow(folder: string, since: number, until: number, limit: number): LoopRunRow[];
  /** Delete runs started before `before`; returns how many. */
  pruneLoopRuns(before: number): number;
  /** What ended at or after `since` (plan v2 T.3, the daily brief): loop runs by outcome, todos by status. */
  endedSince(since: number): { loops: Record<string, number>; todos: Record<string, number> };
  getObserve(name: string): boolean | undefined;
  setObserve(name: string, on: boolean): void;
  /** Consecutive quiet runs; 0 when the loop has no state row. */
  quietRuns(name: string): number;
  setQuietRuns(name: string, n: number): void;
  /** The day (YYYY-MM-DD) the cap or gate notice was last sent. */
  noticeDay(name: string, kind: "cap" | "gate"): string | undefined;
  setNoticeDay(name: string, kind: "cap" | "gate", day: string): void;
  /** Record that a project's deployed sha changed (event `deploy_seen`). */
  recordDeploySeen(
    project: string, folder: string, from: string | undefined, to: string, at: number, branch?: string,
    extra?: { env?: Environment; by?: "neo" | "probe"; deployId?: number; digests?: Record<string, string> },
  ): void;
  /** The project's deploy changes, newest first. With `env`: rows of that environment plus env-less rows. */
  deployHistory(project: string, limit: number, env?: Environment): Array<{ from?: string; to: string; at: number }>;

  // ---- Cross-project change-sets (W6, ADR-0103; ledger v25). Parameterized SQL only. ----
  /** Record a catalogue version seen in a repo. Idempotent on (project, hash): true when a new row was inserted. */
  saveCatalogVersion(v: NewCatalogVersion): boolean;
  /** The project's versions, newest seen first. */
  catalogVersions(project: string): CatalogVersionRow[];
  /** The file is back at a version seen before (a revert): make it the newest seen again. A version that is not the
   *  newest accepted one loses its old answer and waits for a new one. Returns `waiting` or `current` (the accepted
   *  version itself), or false when the version is unknown. */
  revisitCatalogVersion(project: string, hash: string, at: number): "waiting" | "current" | false;
  /** The newest accepted version per project. A project whose newest accepted version is a removal (`entry` null) is dropped. */
  acceptedCatalogs(): CatalogVersionRow[];
  /** The newest version of each project when nobody has answered it yet (accept or reject), including a first version. */
  waitingCatalogs(): CatalogVersionRow[];
  /** Accept a version. Only the newest seen version of the project, and only while nobody has answered it. */
  acceptCatalog(project: string, hash: string, by: string, at: number): boolean;
  /** Reject a version. Same rules as `acceptCatalog`. */
  rejectCatalog(project: string, hash: string, by: string, at: number): boolean;
  /** Insert a change-set and its legs in one transaction. An open row (proposed, running, needs_operator) with the same
   *  plan hash gives `{ existing }`. Otherwise every `proposed` row of the same provider and APIs becomes `superseded`
   *  (`supersededIds`) and the new row and legs are written (legs default to `held`). A throwing insert rolls all back. */
  insertChangeset(c: NewChangeset, legs: NewLeg[], at: number): { id: number; supersededIds: number[] } | { existing: number };
  /** Compare-and-set: move change-set `id` from one of `from` to `to` and apply `patch` (undefined values are skipped).
   *  A final state sets `ended_at`. True when exactly one row changed. */
  transitionChangeset(id: number, from: ChangesetState[], to: ChangesetState, patch: ChangesetPatch, at: number): boolean;
  changesetById(id: number): ChangesetRow | undefined;
  /** Every change-set in one of the states, oldest first. */
  changesetsInStates(states: readonly ChangesetState[]): ChangesetRow[];
  /** Open change-sets (proposed, running, needs_operator) whose APIs include one of `apis`, oldest first. */
  openChangesetsOn(apis: readonly string[]): ChangesetRow[];
  /** The change-set's legs in `seq`, then id order. */
  legsOf(changesetId: number): LegRow[];
  /** A project's legs across change-sets, newest first (at most `limit`). */
  legsOfProject(project: string, limit?: number): LegRow[];
  /** Compare-and-set a leg's state and fields. A final-looking state (`live`, `skipped`, `cancelled`, `failed`) sets `ended_at`
   *  unless the patch gives one. True when exactly one row changed. */
  transitionLeg(id: number, from: LegState[], to: LegState, patch: LegPatch, at: number): boolean;
  /** Patch a leg only while it is in `state` (state unchanged). True when one row changed. */
  patchLeg(id: number, state: LegState, patch: LegPatch, at: number): boolean;
  /** Cancelled change-sets that still have a leg in one of `legStates` (a leg that was running at the cancel still ends). */
  cancelledWithLegsIn(legStates: LegState[]): ChangesetRow[];
  /** The leg a todo carries: by the leg's `todo_id`, or by the todo's `changeset_leg_id` (a crash between the two writes). */
  legByTodo(todoId: number): LegRow | undefined;
  /** The leg's open todo (queued, running, retry, waiting, awaiting-acceptance), if any. */
  openTodoForLeg(legId: number): TodoRow | undefined;
  /** The newest todo that carries the leg, open or not (a finished continuation is the leg's verdict source). */
  todoForLeg(legId: number): TodoRow | undefined;
  /** A leg's todo continues in another todo (a checkpoint handoff, Approve & build): the link moves, in one write, so the unique index never sees two rows. */
  moveLegLink(fromTodoId: number, toTodoId: number): void;
  /** A compatibility cell. An `unavailable` row older than `retryMs` reads as absent (the check runs again). */
  cellGet(key: CompatCellKey, now: number, retryMs: number): CompatCell | undefined;
  /** Write a cell, replacing the row with the same key. */
  cellPut(row: CompatCell): void;
  /** The API's cells, newest first; with `env`, only that environment. */
  cellsForApi(api: string, env?: Environment): CompatCell[];
  /** Counts for the metrics tool: change-sets created in [since, until) by state, their legs by state, cells written by result. */
  changesetMetrics(since: number, until: number): ChangesetMetrics;

  // ---- Deploys, hosts and policy rules (W5, ADR-0096; ledger v24). Parameterized SQL only. ----
  /** Propose a deploy in one transaction: the same `proposalKey` as the open row (checking or proposed) gives
   *  `{ existing }`; otherwise the open row becomes `superseded` and the new row is inserted (default state `checking`).
   *  A throwing insert rolls the supersede back. */
  insertProposal(d: NewDeploy, at: number): { row: DeployRow; supersededIds: number[] } | { existing: DeployRow };
  /** Compare-and-set: move row `id` from one of `from` to `to` and apply `patch` (undefined values are skipped).
   *  True when exactly one row changed; false when the state moved first or a unique index holds the target. */
  transitionDeploy(id: number, from: DeployState[], to: DeployState, patch: DeployPatch, at: number): boolean;
  /** Patch a row only while it is in `state` (state unchanged). True when one row changed. */
  patchDeploy(id: number, state: DeployState, patch: DeployPatch, at: number): boolean;
  deployById(id: number): DeployRow | undefined;
  /** The row holding the host for the target (approved, deploying, verifying, rolling_back, needs_operator, rollback_failed). */
  activeDeploy(project: string, env: Environment): DeployRow | undefined;
  /** The row waiting for the revision check or the operator (checking or proposed). */
  openDeploy(project: string, env: Environment): DeployRow | undefined;
  /** The target's deploys, newest first. */
  deploysFor(project: string, env: Environment, limit: number): DeployRow[];
  /** Every row in one of the states, oldest first. */
  deploysInStates(states: readonly DeployState[]): DeployRow[];
  /** Rows created at or after `since`, oldest first (the metrics tool computes the rates). */
  deployMetrics(since: number): DeployRow[];
  /** The first contact with a host: inserts the row when missing, never overwrites one. */
  ensureHostRow(name: string, env: Environment, at: number): void;
  /** A good read of the host: reachable, `fails` back to 0. Updates an existing row only. */
  upsertHostStatus(name: string, facts: HostFacts, at: number, opts?: { keepOkAt?: boolean }): void;
  /** A failed call: `fails` + 1, reachable false. Returns the new `fails` (0 when the host has no row). */
  recordHostFailure(name: string, error: string, at: number): number;
  hostRow(name: string): HostRow | undefined;
  hostRows(): HostRow[];
  freezeHost(name: string, reason: string, at: number): void;
  /** The operator acknowledged an unknown host op: unfreezes, records who and when. */
  ackHost(name: string, by: string, at: number): void;
  policyRows(): PolicyRuleRow[];
  /** Insert the built-in rules that do not exist yet (by key). An existing row, and its effect, is never touched. */
  ensureBuiltinRules(rows: readonly BuiltinRule[], at: number): void;
  setRuleEffect(key: string, effect: PolicyEffect, by: string, at: number): boolean;
  /** Add an operator rule; returns its key `op-<n>`. */
  addOperatorRule(r: NewOperatorRule, at: number): string;
  /** Remove an operator rule (a built-in is never removed). */
  removeOperatorRule(key: string): boolean;
  /** W1: the end time of the newest passing verification of exactly this folder, head sha and policy hash. */
  passingVerificationAt(folder: string, sha: string, policyHash: string): number | undefined;
  /** Events of the given kinds in [since, until), oldest first, at most `limit`; optional folder and `data.project`.
   *  `newestFirst` keeps the NEWEST `limit` rows instead, returned newest first. */
  eventsInWindow(opts: { kinds: string[]; folder?: string; project?: string; since: number; until: number; limit: number; newestFirst?: boolean }): EngineEvent[];
  /** Tool actions of a folder in [since, until) with one of `verdicts`, oldest first. */
  toolActionsInWindow(folder: string, since: number, until: number, verdicts: string[], limit: number): WindowToolAction[];
  /** Orders of a folder created in [since, until), oldest first, with their verdict and head sha. */
  ordersInWindow(folder: string, since: number, until: number, limit: number): WindowOrder[];
  // ---- PR links (ADR-0097, ledger v21) ----
  /** Insert a link (state `open`, rounds 0) or, for a known (repo, number), refresh title, url, branches, head sha
   *  and `updatedAt` only: origin, owner and state never change. */
  upsertPrLink(input: NewPrLink, at?: number): PrLink;
  prLinkById(id: number): PrLink | undefined;
  prLinkByPr(repo: string, number: number): PrLink | undefined;
  prLinks(opts: { state?: PrLinkState; project?: string; folder?: string; limit?: number }): PrLink[];
  /** Write the given fields (`null` clears one) and `updatedAt = at`. An empty patch or an unknown id writes nothing. */
  updatePrLink(id: number, patch: PrLinkPatch, at?: number): void;
  /** Resume a paused link: state `open`, the pause reason cleared and the round budget restarted (`roundsBase =
   *  rounds`, so `maxRounds` counts the rounds since now). True when the link was paused. */
  resumePrLink(id: number, at: number): boolean;
  /** Claim the merge notice: true once, while `notice_claimed_at` is NULL. */
  claimNotice(id: number, at: number): boolean;
  markNoticeSent(id: number, at: number): void;
  /** Release a claim whose send failed. A notice already sent keeps its claim. */
  clearNoticeClaim(id: number): void;
  /** Links whose notice is claimed and not sent (re-sent at boot). */
  unsentNotices(): PrLink[];
  /** Insert events; a known (link, key) is ignored. Returns the keys that were new. Never stores text. */
  insertPrEvents(linkId: number, drafts: PrEventInput[], at: number): string[];
  prEvents(linkId: number, states?: PrEventState[], exact?: { head: string; limit: number }): PrEvent[];
  /** One transaction: for an `open` link with `new` events, `rounds + 1` and those events `queued` with that
   *  round. With `maxRounds > 0` and `rounds >= maxRounds` the link becomes `paused` (`max_rounds`), nothing is
   *  marked and `{ paused: true }` comes back. `undefined`: no such open link, or no new event. */
  queueRound(linkId: number, at: number, maxRounds: number): { round: number } | { paused: true } | undefined;
  /** Take back a counted round whose todo could not start (the folder was on another branch): its `queued` events are
   *  `new` again; if it is the newest round, `rounds` and `deliveredRound` step back; the round's todo rows are kept
   *  but no longer hold the (link, round) pair, so the same round number can be made again. */
  releasePrRound(linkId: number, round: number, at: number): void;
  /** `new` events with these keys become `skipped` with `reason`. */
  skipEvents(linkId: number, keys: string[], reason: NonNullable<PrEvent["reason"]>): void;
  todoForRound(linkId: number, round: number): TodoRow | undefined;
  /** The link's newest todo that is queued, running, retrying, waiting on an answer or awaiting acceptance. */
  openRoundTodo(linkId: number): TodoRow | undefined;
  /** Orders that made commits (base and end HEAD both set, different) whose end HEAD is one of `shas`, newest end first. */
  ordersByHeads(shas: string[]): OwnerCandidate[];
  /** Auto-approvals of the folder's orders in [since, until), oldest first. */
  autoApprovalsInWindow(folder: string, since: number, until: number, limit: number): WindowAutoApproval[];
}

// ---- Find the bug types (WCCA W2, ADR-0086) ----
export const DEPLOY_SEEN = "deploy_seen";

// ---- Deploys, hosts and policy rules (W5, ADR-0096) ----
export type PolicyEffect = "deny" | "ask" | "ask_trusted" | "off";
export interface DeployRow {
  id: number; project: string; folder: string; env: Environment; host: string; kind: DeployKind;
  state: DeployState; step?: DeployStep; attempt: number;
  manifest: DeployManifest; manifestHash: string; proposalKey: string;
  sha: string; prevSha?: string; digests: Record<string, string>; prevDigests?: Record<string, string>;
  evidenceId?: number; policyHash?: string; migrationCompat: MigrationCompat;
  breakGlass: boolean; reason?: string; cause?: string;
  proposedBy: string; orderId?: string; sessionId?: string; threadId?: number; causeMsgId?: number;
  decisionId?: string; cardChatId?: number; cardMessageId?: number;
  approvedBy?: string; approvedRef?: string; approvedAt?: number;
  ops?: string[]; hostJob?: string; restorePoint?: string; baseline?: unknown; samples?: HealthSample[];
  outcome?: string; rollbackOf?: number;
  createdAt: number; updatedAt: number; startedAt?: number; endedAt?: number;
}
/** A new row: no id, attempt or times; `state` defaults to `checking`. */
export type NewDeploy = Omit<DeployRow, "id" | "state" | "attempt" | "createdAt" | "updatedAt"> & { state?: DeployState };
/** What a transition or patch may change: any column except the identity and the target. */
export type DeployPatch = Partial<Omit<DeployRow, "id" | "project" | "folder" | "env" | "createdAt" | "updatedAt" | "state">>;
export interface HostFacts {
  shimVersion?: string; shimBuild?: string; protocol?: number; dockerVersion?: string; platform?: string;
  diskFreeMb?: number; status?: unknown;
}
export interface HostRow extends HostFacts {
  name: string; env: Environment; reachable?: boolean; fails: number; lastOkAt?: number; lastError?: string; lastErrorAt?: number;
  frozen: boolean; frozenReason?: string; frozenAt?: number; ackedBy?: string; ackedAt?: number; updatedAt: number;
}
export interface PolicyRuleRow {
  id: number; ruleKey: string; origin: "builtin" | "operator"; matcher: unknown; effect: PolicyEffect;
  project?: string; note?: string; createdBy: string; createdAt: number; updatedBy?: string; updatedAt?: number;
}
export interface BuiltinRule { ruleKey: string; matcher: unknown; effect: PolicyEffect; note?: string; project?: string }
export interface NewOperatorRule { matcher: unknown; effect: PolicyEffect; project?: string; note?: string; createdBy: string }

// ---- W6 change-set rows (ledger v25) ----
export interface NewCatalogVersion {
  project: string; hash: string; folder: string;
  /** The parsed catalogue entry; `null` = the file was removed. */
  entry: object | null; warnings?: string[]; branch: string; sourceSha: string; seenAt: number;
}
export interface CatalogVersionRow extends NewCatalogVersion {
  acceptedAt?: number; acceptedBy?: string; rejectedAt?: number; rejectedBy?: string;
}
export interface NewChangeset {
  title: string; kind: ChangesetKind; provider: string; apis: string[]; envs: Environment[];
  plan: ChangesetPlan; planHash: string; proposedBy: string;
  orderId?: string; sessionId?: string; threadId?: number; causeMsgId?: number;
}
export interface ChangesetRow extends NewChangeset {
  id: number; state: ChangesetState; approvedBy?: string; approvedRef?: string; approvedAt?: number; outcome?: string;
  createdAt: number; updatedAt: number; endedAt?: number;
}
export type ChangesetPatch = Partial<Pick<ChangesetRow, "orderId" | "sessionId" | "threadId" | "causeMsgId" | "approvedBy" | "approvedRef" | "approvedAt" | "outcome">>;
export interface NewLeg {
  key: string; seq: number; project: string; folder: string; role: LegRole; after: string[]; state?: LegState;
}
export interface LegRow extends NewLeg {
  id: number; changesetId: number; state: LegState; todoId?: number; orderId?: string; baseSha?: string; headSha?: string;
  verificationId?: number; noChange: boolean; live?: LiveFact[]; gate?: GateRecord; handoffPath?: string; handoff?: string;
  proposals?: Record<string, { deployId?: number; refusal?: string; at: number }>; attempts: number; reason?: string;
  createdAt: number; updatedAt: number; startedAt?: number; readyAt?: number; liveAt?: number; endedAt?: number;
}
export type LegPatch = Partial<Omit<LegRow, "id" | "changesetId" | "key" | "seq" | "project" | "folder" | "role" | "after" | "state" | "createdAt" | "updatedAt">>;
export interface CompatCellKey { consumer: string; consumerSha: string; api: string; contractHash: string; env: Environment; policyHash: string }
export interface CompatCell extends CompatCellKey {
  provider: string; providerSha: string; result: "pass" | "fail" | "unavailable"; reason?: string; verificationId?: number; at: number;
}
export interface ChangesetMetrics { changesets: Record<string, number>; legs: Record<string, number>; cells: Record<string, number> }

const CHANGESET_OPEN_SQL = `('proposed','running','needs_operator')`;
const CHANGESET_FINAL_SQL = `('done','cancelled','rejected','expired','superseded')`;
const CHANGESET_COLS: Record<string, Col> = {
  orderId: ["order_id"], sessionId: ["session_id"], threadId: ["thread_id"], causeMsgId: ["cause_msg_id"],
  approvedBy: ["approved_by"], approvedRef: ["approved_ref"], approvedAt: ["approved_at"], outcome: ["outcome"],
};
const LEG_COLS: Record<string, Col> = {
  todoId: ["todo_id"], orderId: ["order_id"], baseSha: ["base_sha"], headSha: ["head_sha"], verificationId: ["verification_id"],
  noChange: ["no_change", "bool"], live: ["live", "json"], gate: ["gate", "json"], handoffPath: ["handoff_path"], handoff: ["handoff"],
  proposals: ["proposals", "json"], attempts: ["attempts"], reason: ["reason"],
  startedAt: ["started_at"], readyAt: ["ready_at"], liveAt: ["live_at"], endedAt: ["ended_at"],
};
/** Column/value pairs of a patch for one of the W6 column maps. A key outside the map is ignored; undefined is skipped. */
function colAssignments(map: Record<string, Col>, patch: object): { cols: string[]; vals: Array<string | number | null> } {
  const cols: string[] = [];
  const vals: Array<string | number | null> = [];
  for (const [k, v] of Object.entries(patch)) {
    const c = map[k];
    if (!c || v === undefined) continue;
    cols.push(c[0]);
    vals.push(c[1] === "json" ? JSON.stringify(v) : c[1] === "bool" ? (v ? 1 : 0) : (v as string | number | null));
  }
  return { cols, vals };
}
/** Optional fields of a row, written only when the column holds a value (JSON columns parsed). */
function optionalCols(r: Record<string, unknown>, map: Record<string, Col>, skip: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, [col, enc]] of Object.entries(map)) {
    if (skip.has(k)) continue;
    const raw = r[col];
    if (raw === null || raw === undefined) continue;
    const v = enc === "json" ? parseJson(raw as string) : raw;
    if (v !== undefined) out[k] = v;
  }
  return out;
}
function mapCatalogVersion(r: Record<string, unknown>): CatalogVersionRow {
  const warnings = parseJson<string[]>(r.warnings as string | null);
  const entry = r.entry === null ? null : (parseJson<object>(r.entry as string) ?? null);
  return {
    project: r.project as string, hash: r.hash as string, folder: r.folder as string, entry,
    ...(warnings ? { warnings } : {}), branch: r.branch as string, sourceSha: r.source_sha as string, seenAt: r.seen_at as number,
    ...(r.accepted_at !== null ? { acceptedAt: r.accepted_at as number } : {}),
    ...(r.accepted_by !== null ? { acceptedBy: r.accepted_by as string } : {}),
    ...(r.rejected_at !== null ? { rejectedAt: r.rejected_at as number } : {}),
    ...(r.rejected_by !== null ? { rejectedBy: r.rejected_by as string } : {}),
  };
}
function mapChangeset(r: Record<string, unknown>): ChangesetRow {
  return {
    id: r.id as number, title: r.title as string, kind: r.kind as ChangesetKind, provider: r.provider as string,
    apis: parseJson<string[]>(r.apis as string) ?? [], envs: parseJson<Environment[]>(r.envs as string) ?? [],
    plan: parseJson<ChangesetPlan>(r.plan as string) as ChangesetPlan, planHash: r.plan_hash as string,
    state: r.state as ChangesetState, proposedBy: r.proposed_by as string,
    createdAt: r.created_at as number, updatedAt: r.updated_at as number,
    ...optionalCols(r, CHANGESET_COLS),
    ...(r.ended_at !== null ? { endedAt: r.ended_at as number } : {}),
  };
}
function mapLeg(r: Record<string, unknown>): LegRow {
  return {
    id: r.id as number, changesetId: r.changeset_id as number, key: r.key as string, seq: r.seq as number,
    project: r.project as string, folder: r.folder as string, role: r.role as LegRole,
    after: parseJson<string[]>(r.after as string) ?? [], state: r.state as LegState,
    noChange: r.no_change === 1, attempts: r.attempts as number,
    createdAt: r.created_at as number, updatedAt: r.updated_at as number,
    ...optionalCols(r, LEG_COLS, new Set(["noChange", "attempts"])),
  };
}
function mapCell(r: Record<string, unknown>): CompatCell {
  return {
    consumer: r.consumer as string, consumerSha: r.consumer_sha as string, api: r.api as string, contractHash: r.contract_hash as string,
    env: r.env as Environment, policyHash: r.policy_hash as string, provider: r.provider as string, providerSha: r.provider_sha as string,
    result: r.result as CompatCell["result"], ...(r.reason !== null ? { reason: r.reason as string } : {}),
    ...(r.verification_id !== null ? { verificationId: r.verification_id as number } : {}), at: r.at as number,
  };
}
const LEG_FINAL_STATES: readonly LegState[] = ["live", "skipped", "cancelled", "failed"];

const DEPLOY_OPEN_SQL = `('checking','proposed')`;
const DEPLOY_ACTIVE_SQL = `('approved','deploying','verifying','rolling_back','needs_operator','rollback_failed')`;
type Col = readonly [column: string, enc?: "json" | "bool"];
/** Patchable/insertable DeployRow fields -> column. JSON columns are stringified, booleans stored as 0/1. */
const DEPLOY_COLS: Record<string, Col> = {
  host: ["host"], kind: ["kind"], step: ["step"], attempt: ["attempt"], manifest: ["manifest", "json"], manifestHash: ["manifest_hash"],
  proposalKey: ["proposal_key"], sha: ["sha"], prevSha: ["prev_sha"], digests: ["digests", "json"], prevDigests: ["prev_digests", "json"],
  evidenceId: ["evidence_id"], policyHash: ["policy_hash"], migrationCompat: ["migration_compat"], breakGlass: ["break_glass", "bool"],
  reason: ["reason"], cause: ["cause"], proposedBy: ["proposed_by"], orderId: ["order_id"], sessionId: ["session_id"],
  threadId: ["thread_id"], causeMsgId: ["cause_msg_id"], decisionId: ["decision_id"], cardChatId: ["card_chat_id"],
  cardMessageId: ["card_message_id"], approvedBy: ["approved_by"], approvedRef: ["approved_ref"], approvedAt: ["approved_at"],
  ops: ["ops", "json"], hostJob: ["host_job"], restorePoint: ["restore_point"], baseline: ["baseline", "json"], samples: ["samples", "json"],
  outcome: ["outcome"], rollbackOf: ["rollback_of"], startedAt: ["started_at"], endedAt: ["ended_at"],
};
/** Column/value pairs of a patch or new row. A key outside the table (a typo, or `id`) is ignored; undefined is skipped. */
function deployAssignments(patch: object): { cols: string[]; vals: Array<string | number | null> } {
  const cols: string[] = [];
  const vals: Array<string | number | null> = [];
  for (const [k, v] of Object.entries(patch)) {
    const c = DEPLOY_COLS[k];
    if (!c || v === undefined) continue;
    cols.push(c[0]);
    vals.push(c[1] === "json" ? JSON.stringify(v) : c[1] === "bool" ? (v ? 1 : 0) : (v as string | number | null));
  }
  return { cols, vals };
}
/** Accept or reject a catalogue version: only the newest seen version of the project, and only while it is unanswered. */
function answerCatalog(db: Database, how: "accepted" | "rejected", project: string, hash: string, by: string, at: number): boolean {
  return db
    .query(
      `UPDATE catalog_versions SET ${how}_at = ?, ${how}_by = ?
       WHERE project = ? AND hash = ? AND accepted_at IS NULL AND rejected_at IS NULL
         AND rowid = (SELECT rowid FROM catalog_versions WHERE project = ? ORDER BY seen_at DESC, rowid DESC LIMIT 1)`,
    )
    .run(at, by, project, hash, project).changes === 1;
}
function mapDeploy(r: Record<string, unknown>): DeployRow {
  const out: Record<string, unknown> = {
    id: r.id, project: r.project, folder: r.folder, env: r.env, host: r.host, kind: r.kind, state: r.state, attempt: r.attempt,
    manifest: parseJson(r.manifest as string), manifestHash: r.manifest_hash, proposalKey: r.proposal_key, sha: r.sha,
    digests: parseJson(r.digests as string) ?? {}, migrationCompat: r.migration_compat, breakGlass: r.break_glass === 1,
    proposedBy: r.proposed_by, createdAt: r.created_at, updatedAt: r.updated_at,
  };
  for (const [k, [col, enc]] of Object.entries(DEPLOY_COLS)) {
    if (k in out || k === "breakGlass") continue;
    const raw = r[col];
    if (raw === null || raw === undefined) continue;
    const v = enc === "json" ? parseJson(raw as string) : raw;
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as DeployRow;
}
const HOST_FACT_COLS: Array<[keyof HostFacts, string]> = [
  ["shimVersion", "shim_version"], ["shimBuild", "shim_build"], ["protocol", "protocol"], ["dockerVersion", "docker_version"],
  ["platform", "platform"], ["diskFreeMb", "disk_free_mb"],
];
function mapHost(r: Record<string, unknown>): HostRow {
  const out: Record<string, unknown> = { name: r.name, env: r.env, fails: r.fails, frozen: r.frozen === 1, updatedAt: r.updated_at };
  if (r.reachable !== null) out.reachable = r.reachable === 1;
  const opt: Array<[string, string]> = [
    ["lastOkAt", "last_ok_at"], ["lastError", "last_error"], ["lastErrorAt", "last_error_at"], ["frozenReason", "frozen_reason"],
    ["frozenAt", "frozen_at"], ["ackedBy", "acked_by"], ["ackedAt", "acked_at"], ...HOST_FACT_COLS.map(([k, c]): [string, string] => [k, c]),
  ];
  for (const [k, c] of opt) if (r[c] !== null && r[c] !== undefined) out[k] = r[c];
  const st = parseJson(r.status as string | null);
  if (st !== undefined) out.status = st;
  return out as unknown as HostRow;
}
function mapRule(r: Record<string, unknown>): PolicyRuleRow {
  const out: Record<string, unknown> = {
    id: r.id, ruleKey: r.rule_key, origin: r.origin, matcher: parseJson(r.matcher as string), effect: r.effect,
    createdBy: r.created_by, createdAt: r.created_at,
  };
  for (const [k, c] of [["project", "project"], ["note", "note"], ["updatedBy", "updated_by"], ["updatedAt", "updated_at"]] as const) {
    if (r[c] !== null && r[c] !== undefined) out[k] = r[c];
  }
  return out as unknown as PolicyRuleRow;
}
export type CauseRef = { todoId?: number; orderId: string };
export interface NewCause {
  orderId: string; todoId?: number; project: string; folder: string; kind: "suspected" | "no_defect";
  file?: string; line?: number; causeProject?: string; body: CauseInput; headSha?: string;
}
/** What a source read yields for one issue (incident-sources.ts re-uses this shape). */
export interface SourceIssue {
  fingerprint: string; title: string; count: number; users?: number; firstSeen: number; lastSeen: number;
  traceId?: string; url?: string; excerpt?: string;
}
export interface SourceIssueRow extends SourceIssue {
  project: string; folder: string; source: string; env: "dev" | "prod"; whatChangedFrom?: string; whatChangedTo?: string;
}
// One owner for the incident types (W2): src/engine/incidents.ts. Re-exported for ledger callers.
export { INCIDENT_STATES, type IncidentState, type IncidentRow } from "./incidents";
import type { IncidentRow, IncidentState } from "./incidents";
export interface IncidentFixFacts { orderId: string; headSha: string; at: number; verificationId?: number; testPath?: string; causeId?: number }
export interface NewLoopRun {
  loop: string; folder: string; how: FireHow; mode: FireMode; observe: boolean; startedAt: number;
  gate: GateMark; gateDetail?: string; threadId?: number;
}
export interface LoopRunEnd {
  endedAt: number; outcome: LoopRunOutcome; iterations?: number; tokens?: RunTokens; costUsd?: number;
  denials?: Record<string, number>; output?: boolean; detail?: string; gate?: GateMark; gateDetail?: string;
}
export interface WindowToolAction { orderId: string; tool: string; label: string; verdict: string; at: number }
export interface WindowOrder { id: string; createdAt: number; verdict?: string; headSha?: string }
export interface WindowAutoApproval { orderId: string; reason: string; at: number }

export interface OrderStartFacts { todoId?: number; workKind?: WorkKind; baseSha?: string; policyHash?: string; verifyMode?: string }
export interface OrderEndFacts {
  claim?: Claim; verdict?: OrderVerdict; verdictReason?: string; headSha?: string; verificationId?: number; tokens?: RunTokens;
}
export type OrderFacts = OrderStartFacts & OrderEndFacts;
export interface WorkspaceConsumerReverifyInput {
  token: WorkspaceConsumerToken;
  pinnedRevision: string;
  expectedTodo: Pick<TodoRow, "id" | "orderId" | "status" | "failure" | "endedAt" | "acceptance" | "passes">;
  expectedOrder: OrderFacts;
  mode: "observe" | "enforce";
  by: "operator" | "company";
  verificationId: number;
  verdict: TodoVerdictEnd;
  at: number;
}
/** No actionable verdict escapes: presentation may run only after this committed result. */
export type WorkspaceConsumerReverifyResult = {
  kind: "committed"; mode: "observe" | "enforce"; todo: TodoRow; verificationId: number; next?: string; done: boolean;
};
export type StoredVerification = Verification & { id: number; folder: string; project: string; todoId?: number };
export interface StoredPolicy { folder: string; hash: string; body: unknown; createdAt: number; acceptedAt?: number; acceptedBy?: string }
export interface VerifiedRow {
  orderId: string; todoId?: number; folder: string; verdict?: OrderVerdict; claimStatus?: ClaimStatus;
  tokens?: RunTokens; createdAt: number; endedAt: number;
  /** `orders.verify_mode` (observe | enforce); absent when the order was never verified. */
  verifyMode?: string;
}
/** One reviewer deficiency to store (ledger v33, ADR-0115). `kept` defaults true, `pass` 0. */
export interface NewReviewFinding {
  profile: "review" | "review-vote" | "review-settle"; pass?: number; kept?: boolean;
  severity: string; file?: string; line?: number; text: string; norm: string; headSha: string;
}
export type FindingStatus = "open" | "fixed" | "persisted" | "dropped";
export interface ReviewFindingRow {
  id: number; verificationId: number; orderId: string; todoId?: number; project: string; folder: string;
  profile: string; pass: number; kept: boolean; severity: string; file?: string; line?: number;
  text: string; norm: string; headSha: string; status: FindingStatus; createdAt: number;
}
/** One row of `findingStats`: enough for a fix rate per profile. `todoEnded`: the todo is done, failed or cancelled. */
export interface FindingStatRow { profile: string; status: FindingStatus; kept: boolean; todoEnded: boolean }

/** `retry`: kept after a transient end, waiting until `retryAt` to go back to the queue (ADR-0027). */
/** `waiting`: a continuation parked on an open decision; the answer queues it (ADR-0029). */
/** `awaiting-acceptance`: ready, but a required-human acceptance item is unmet; an ended state the operator
 *  settles with Accept or Reject (WCCA W1, ADR-0085). Never pruned. */
/** A link to insert (spec §12). State, rounds and times are the ledger's. */
export type NewPrLink = Pick<PrLink, "repo" | "number" | "project" | "folder" | "origin" | "title" | "url" | "headBranch" | "baseBranch"> &
  Partial<Pick<PrLink, "headSha" | "todoId" | "orderId" | "sdkSessionId" | "sdkProvider" | "threadId">>;
/** The fields `updatePrLink` writes; `null` clears a nullable one. */
export type PrLinkPatch = {
  [K in "title" | "url" | "headBranch" | "baseBranch" | "state" | "rounds" | "roundsBase" | "deliveredRound"]?: PrLink[K];
} & {
  [K in "headSha" | "pausedReason" | "lastRoundVerdict" | "mergedAt" | "closedAt" | "mergeSha" | "noticeClaimedAt" | "noticeSentAt"]?: PrLink[K] | null;
};
/** An event to insert: its state is `new`, `withheld` or `skipped` (never `queued`; `queueRound` does that). */
export interface PrEventInput {
  key: string; kind: PrEventKind; headSha?: string; author?: string; association?: string;
  state: "new" | "withheld" | "skipped"; reason?: PrEvent["reason"];
}
/** `ordersByHeads` returns at most this many rows per head asked for (a bound, not a work limit). */
const ORDERS_PER_HEAD = 10;

export type TodoStatus = "queued" | "running" | "retry" | "waiting" | "done" | "failed" | "cancelled" | "awaiting-acceptance";

/** A brief handed to the todo queue. `createdBy` follows the work class: an operator turn → operator. */
export type BoundWorkspaceAttempt = TodoAttempt & {
  workspace: WorkspaceAttempt;
};
export interface WorkspaceReservation {
  rootTodoId: number;
  currentTodoId: number;
  projectFolder: string;
  path: string;
  branch: string;
  baseBranch: string;
  baseSha: string;
  ports: number[];
  namespace: string;
  at: number;
  projectCapacity: number;
  hostCapacity: number;
  activeProjectRuns: number;
  activeHostRuns: number;
}
export interface WorkspacePatch {
  state?: WorkspaceState;
  orderId?: string | null;
  updatedAt: number;
}
/** Recovery uses durable order facts, never todo status/history inference. */
export interface PendingTodoFinalization extends TodoAttempt {
  orderCreatedAt: number;
  endRecorded: boolean;
  ownershipUnavailable?: "missing" | "mismatch";
}
export interface WorkspaceFilter {
  projectFolder?: string;
  states?: WorkspaceState[];
}
export interface BatchAdmission {
  caller: BatchCaller;
  requestKey: string;
  requestHash: string;
  children: NewTodo[];
  synthesis: NewTodo;
}
export interface DispatchBatch {
  id: number;
  caller: BatchCaller;
  requestKey: string;
  requestHash: string;
  synthesisTodoId: number;
  state: "waiting" | "released" | "settled" | "cancelled";
  createdAt: number;
  releasedAt?: number;
  outcomes?: ChildOutcome[];
  members: Array<{
    ordinal: number;
    rootTodoId: number;
    currentTodoId: number;
  }>;
}
function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== "object") return value;
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]);
    return Object.fromEntries(entries);
}
/** Hash the NewTodo semantics addTodo actually persists, including its defaults. */
function consumerEffectPayloadHash(t: NewTodo): string {
  const payload = {
    project:t.project,folder:t.folder,brief:t.brief,team:t.team??null,workClass:t.workClass,createdBy:t.createdBy,
    cause:{msgId:t.cause?.msgId??null,threadId:t.cause?.threadId??null},planId:t.planId??null,
    execution:t.execution??'auto',lane:t.lane==='side'&&t.laneKind?'side':'main',
    laneKind:t.lane==='side'&&t.laneKind?t.laneKind:null,summary:t.summary??null,
    size:isOrderSize(t.size)?t.size:'big',sizeBy:t.sizeBy??null,workKind:t.workKind??'feature',
    acceptance:t.acceptance?.length?t.acceptance:null,incidentId:t.incidentId??null,prLinkId:t.prLinkId??null,
    prRound:t.prRound??null,prCont:!!t.prCont,changesetLegId:t.changesetLegId??null,
    // Only when set: a hash made before ledger v34 stays the same.
    ...(t.goal ? { goal: true } : {}),
  };
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}
/** Stable content identity is computed by the engine, never delegated to a caller's claimed hash. */
function admissionDigest(input: BatchAdmission): string {
  const normalized = (t: NewTodo) => ({
    ...t, execution: t.execution ?? "auto"
  });
  return createHash("sha256").update(JSON.stringify(canonical({
    caller: input.caller, claimedHash: input.requestHash, children: input.children.map(normalized), synthesis: normalized(input.synthesis)
  }))).digest("hex");
}
function validIdentity(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f]/.test(value);
}

export interface NewTodo {
  project: string;
  folder: string;
  brief: string;
  execution?: "auto" | "exclusive";
  team?: "frontend-backend";
  workClass: "interactive" | "background";
  createdBy: "operator" | "company" | "customer";
  /** The message (and thread) this todo came from, when known. */
  cause?: Cause;
  /** The plan an Execute tap made this todo for (ADR-0019). */
  planId?: number;
  /** Where it runs (ADR-0057): the project's main lane (default) or a side lane beside it. */
  lane?: "main" | "side";
  /** A side lane's declared kind. */
  laneKind?: LaneKind;
  /** A short human line saying what the todo does (ADR-0059): written when it is created, shown on every
   *  surface instead of the brief's first characters. Absent on older rows: derived when read. */
  summary?: string;
  /** How much process it gets (ADR-0072); none = `big`. */
  size?: OrderSize;
  /** Who set the size. Absent on rows made before ledger v18. */
  sizeBy?: SizeBy;
  /** What kind of work it is (WCCA W1); none = `feature`. */
  workKind?: WorkKind;
  /** Acceptance items, fixed when the todo is made; none = no items. */
  acceptance?: AcceptanceItem[];
  /** The incident this todo works on (ledger v20); absent when none. */
  incidentId?: number;
  /** The PR link and round this todo answers (ledger v21, ADR-0097). A second todo for the same (link,
   *  round) is refused by the unique index: `addTodo` throws the SQLite constraint error. */
  prLinkId?: number;
  prRound?: number;
  /** Not the round's own todo: a continuation of it (a question or a handoff), or a round released after a failed
   *  launch. The unique (link, round) index skips it. */
  prCont?: boolean;
  /** The change-set leg this todo carries (ledger v25, W6). The unique index allows one open todo per leg:
   *  `addTodo` throws the SQLite constraint error for a second one. */
  changesetLegId?: number;
  /** Goal mode (ledger v34, plan v2 T.4): a failed check makes a fresh continuation until it passes or a budget ends. */
  goal?: boolean;
  /** Best of N (ledger v35, ADR-0120): this row is a sibling attempt of todo `bestOf`. Never started on its own. */
  bestOf?: number;
}

export interface TodoRow extends NewTodo {
  id: number;
  execution: "auto" | "exclusive";
  continuationOf?: number;
  /** Never absent on a row: NULL reads as `feature`. */
  workKind: WorkKind;
  /** Never absent on a row: NULL reads as no items. */
  acceptance: AcceptanceItem[];
  /** Acceptance items passed so far; `{}` when none. */
  passes: AcceptancePasses;
  lane: "main" | "side";
  /** Never absent on a row: an old or unknown size reads as `big` (fail safe). */
  size: OrderSize;
  /** The latest move up by the upgrade guard, when it moved. */
  sizeUp?: SizeUp;
  status: TodoStatus;
  position: number;
  createdAt: number;
  orderId?: string;
  result?: string;
  startedAt?: number;
  endedAt?: number;
  /** Automatic retries so far (ADR-0027); 0 for a first run or after the operator's retry. */
  attempts: number;
  /** When a `retry` todo goes back to the queue. */
  retryAt?: number;
  /** The last bad end's reason (`stall`, `restart`, `api:<kind>`, …), when it had one. */
  failure?: string;
  /** The decision a `waiting` todo resumes on (ADR-0029). */
  waitingOn?: string;
}

/** Done and cancelled todos kept as history. Queued, running, retry and failed ones are never pruned:
 *  a failed todo is kept until someone retries it (ADR-0027). */
export const TODOS_KEEP = 1_000;

/** One queued final dispatch result for the dispatcher (the company). */
export interface DispatcherReport {
  id: number;
  project: string;
  text: string;
  at: number;
  /** The thread the result belongs to, when known. */
  cause?: Cause;
}

/** One structured engine event (diagnostic trail). `data` is small structured metadata —
 *  ids/counts/timings/error codes/short messages — NEVER a full message body. */
export interface EngineEvent {
  /** The event's row id (stable, unique): a producer keys an item by it. */
  id?: number;
  kind: string;
  at: number;
  orderId?: string;
  sessionId?: string;
  folder?: string;
  data?: Record<string, unknown>;
}

/** One open session as persisted across a graceful daemon reload. */
export interface OpenSessionRow {
  id: string;
  name: string;
  folder: string;
  chatId: number;
  sdkSessionId: string;
  /** Which SDK minted `sdkSessionId` — carried across the reload so the restored session resumes
   *  under its own SDK and never hands the id to a different one. */
  sdkProvider?: Provider;
  task: string;
  source: OrderSource;
  createdAt: number;
  /** The session's last cause (spec §11.3): the first output after a restore is filed under it. */
  cause?: Cause;
}

export interface ConversationMessage {
  role: string;
  content: string;
  at: number;
}

/** The daemon's ledger DB, relative to its working directory. The ONE place this path is written:
 *  anything that must read or write the SAME ledger the running daemon uses imports this rather
 *  than repeating the literal (the daemon, the memory bootstrap, tools/create-loop). */
export const LEDGER_PATH = "data/ledger.db";

/** Retention caps default to the module constants (behavior-preserving); the daemon passes the
 *  operator-configured `routeKeep`/`eventsKeep` so these bounds are tuning, not baked-in. */
/** What a context event carries beyond its verdict (ADR-0021). */
export interface ContextEventExtra {
  reason?: string;
  boundary?: string;
  sessionId?: string;
  detail?: Record<string, unknown>;
}

export interface ContextEventRow extends ContextEventExtra {
  id: number;
  folder: string;
  verdict: string;
  occupancy: number;
  at: number;
}

interface ContextEventDbRow {
  id: number;
  folder: string;
  verdict: string;
  occupancy: number;
  at: number;
  reason: string | null;
  boundary: string | null;
  session_id: string | null;
  detail: string | null;
}

function parseDetail(json: string | null): Record<string, unknown> | undefined {
  if (!json) return undefined;
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return undefined; // tolerate a corrupt blob
  }
}

function contextEventRow(r: ContextEventDbRow): ContextEventRow {
  return {
    id: r.id,
    folder: r.folder,
    verdict: r.verdict,
    occupancy: r.occupancy,
    at: r.at,
    reason: r.reason ?? undefined,
    boundary: r.boundary ?? undefined,
    sessionId: r.session_id ?? undefined,
    detail: parseDetail(r.detail),
  };
}

/** Raw per-order cohort rows (orders with an outcome ended in [since, until)). Shared by the ledger and the read-only metrics tool. */
export function verifiedRowsOf(db: Database, { folder, since, until }: { folder?: string; since: number; until: number }): VerifiedRow[] {
  const where = ["x.at >= ?", "x.at < ?"];
  const params: Array<string | number> = [since, until];
  if (folder !== undefined) { where.push("o.folder = ?"); params.push(folder); }
  const rows = db
    .query(
      `SELECT o.id AS order_id, o.todo_id AS todo_id, o.folder AS folder, o.created_at AS created_at,
              x.verdict AS verdict, x.claim AS claim, x.tokens AS tokens, x.at AS ended_at, o.verify_mode AS verify_mode
       FROM orders o JOIN outcomes x ON x.order_id = o.id WHERE ${where.join(" AND ")} ORDER BY x.at, o.id`,
    )
    .all(...params) as Array<{ order_id: string; todo_id: number | null; folder: string; created_at: number; verdict: string | null; claim: string | null; tokens: string | null; ended_at: number; verify_mode: string | null }>;
  return rows.map((r) => {
    const claim = parseJson<Claim>(r.claim);
    const tokens = parseJson<RunTokens>(r.tokens);
    return {
      orderId: r.order_id,
      ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
      folder: r.folder,
      ...(r.verdict ? { verdict: r.verdict as OrderVerdict } : {}),
      ...(claim ? { claimStatus: claim.status } : {}),
      ...(tokens ? { tokens } : {}),
      createdAt: r.created_at,
      endedAt: r.ended_at,
      ...(r.verify_mode !== null ? { verifyMode: r.verify_mode } : {}),
    };
  });
}

/** The verifications of an order, oldest first. Shared by the ledger and the read-only metrics tool. */
export function verificationsOfOrder(db: Database, orderId: string): StoredVerification[] {
  return (db.query(`SELECT * FROM verifications WHERE order_id = ? ORDER BY id`).all(orderId) as VerificationDbRow[]).map(mapVerification);
}

const SPEND_COLS =
  "id, at, provider, sdk_session_id, source, work_class, folder, project, order_id, todo_id, input, output, cache_read, cache_write, cache_write_1h, cache_write_5m, total, cost_usd, first_call, agent_kind, agent_type";
const SPEND_SUMS = "COUNT(*) AS n, SUM(input) AS i, SUM(output) AS o, SUM(cache_read) AS r, SUM(cache_write) AS w";

/** The WHERE of a spend filter and its args; undefined where for a limit type with no column. */
function spendWhere(
  f: { since: number; until: number; folder?: string } | { limitWindow: SpendLimitWindow; resetsAt: number },
): [string | undefined, Array<string | number>] {
  if ("limitWindow" in f) {
    const col = f.limitWindow === "five_hour" ? "w5h_reset" : f.limitWindow === "seven_day" ? "w7d_reset" : undefined;
    return col ? [`${col} = ?`, [f.resetsAt]] : [undefined, []];
  }
  const folder = "folder" in f ? f.folder : undefined;
  return folder === undefined ? ["at >= ? AND at <= ?", [f.since, f.until]] : ["at >= ? AND at <= ? AND folder = ?", [f.since, f.until, folder]];
}
/** ` AND source NOT IN (?, ...)` for the listed sources, or nothing. */
function exclusion(sources: readonly string[] | undefined): string {
  return sources?.length ? ` AND source NOT IN (${sources.map(() => "?").join(", ")})` : "";
}

function spendRowOf(r: Record<string, string | number | null>): SpendRow {
  return {
    id: r.id as number, at: r.at as number, provider: r.provider as string, sdkSessionId: r.sdk_session_id as string,
    source: r.source as string, workClass: r.work_class as string,
    ...(r.folder !== null ? { folder: r.folder as string } : {}),
    ...(r.project !== null ? { project: r.project as string } : {}),
    ...(r.order_id !== null ? { orderId: r.order_id as string } : {}),
    ...(r.todo_id !== null ? { todoId: r.todo_id as number } : {}),
    input: r.input as number, output: r.output as number, cacheRead: r.cache_read as number, cacheWrite: r.cache_write as number,
    cacheWrite1h: r.cache_write_1h as number, cacheWrite5m: r.cache_write_5m as number, total: r.total as number,
    costUsd: r.cost_usd as number,
    ...(r.first_call !== null ? { firstCall: parseJson<unknown>(r.first_call as string) } : {}),
    ...(r.agent_kind != null ? { agentKind: r.agent_kind as AgentKind } : {}),
    ...(r.agent_type != null ? { agentType: r.agent_type as string } : {}),
  };
}

/** A sums row as RunTokens; undefined when nothing matched. */
function spendTokens(r: unknown): RunTokens | undefined {
  const x = r as { n: number; i: number | null; o: number | null; r: number | null; w: number | null } | null;
  if (!x || x.n === 0) return undefined;
  return { input: x.i ?? 0, output: x.o ?? 0, cacheRead: x.r ?? 0, cacheCreation: x.w ?? 0 };
}

/** Row mappers shared by the replay reads. */
function entryRow(r: Record<string, string | number | null>): ReplayEntry {
  return {
    cohort: r.cohort as string, todoId: r.todo_id as number, label: r.label as string, project: r.project as string,
    folder: r.folder as string, workKind: r.work_kind as string, size: r.size as string, brief: r.brief as string,
    baseSha: r.base_sha as string, policyHash: r.policy_hash as string,
    ...(r.acceptance !== null ? { acceptance: r.acceptance as string } : {}),
    verifyMode: r.verify_mode as string, recorded: parseJson<unknown>(r.recorded as string), addedAt: r.added_at as number,
  };
}
function replayRunRows(rows: Array<Record<string, string | number | null>>): ReplayRun[] {
  return rows.map((r) => ({
        id: r.id as number, batch: r.batch as string, cohort: r.cohort as string, todoId: r.todo_id as number,
        ...(r.label !== null ? { label: r.label as string } : {}),
        harnessSha: r.harness_sha as string, harnessCfg: r.harness_cfg as string, state: r.state as ReplayRunState,
        ...(r.order_id !== null ? { orderId: r.order_id as string } : {}),
        ...(r.verdict !== null ? { verdict: r.verdict as string } : {}),
        ...(r.tokens !== null ? { tokens: r.tokens as number } : {}),
        ...(r.interventions !== null ? { interventions: r.interventions as number } : {}),
        ...(r.minutes !== null ? { minutes: r.minutes as number } : {}),
        ...(r.fresh_cache_read !== null ? { freshCacheRead: r.fresh_cache_read as number } : {}),
        ...(r.fresh_input_side !== null ? { freshInputSide: r.fresh_input_side as number } : {}),
        ...(r.detail !== null ? { detail: r.detail as string } : {}),
        ...(r.started_at !== null ? { startedAt: r.started_at as number } : {}),
        ...(r.ended_at !== null ? { endedAt: r.ended_at as number } : {}),
        ...(r.grade !== null ? { grade: r.grade as string } : {}),
        ...(r.grade_json !== null ? { gradeJson: r.grade_json as string } : {}),
        ...(r.grade_receipt !== null ? { gradeReceipt: r.grade_receipt as string } : {}),
        ...(r.kind === "recorded" || r.kind === "golden" ? { kind: r.kind } : {}),
        ...(r.usage_receipt !== null ? { usageReceipt: r.usage_receipt as string } : {}),
  }));
}

export function openLedger(
  path: string,
  opts: {
    routeKeep?: number; eventsKeep?: number; decisionsKeep?: number; toolActionsKeep?: number; busyTimeoutMs?: number;
    /** A tool's open: never migrate. The db must already be at the code's newest version, else this throws. */
    noMigrate?: boolean;
    /** A read-only handle (implies `noMigrate`): every write throws. */
    readonly?: boolean;
  } = {},
): Ledger {
  const current = opts.readonly || opts.noMigrate
    ? { version: LATEST_LEDGER_VERSION, label: "ledger", readonly: opts.readonly } : undefined;
  const db = openSqlite(path, { busyTimeoutMs: opts.busyTimeoutMs, current });
  // Every writing transaction takes the write lock at BEGIN: a deferred one that reads first fails at
  // once with "database is locked" when another connection commits, and busy_timeout does not apply.
  // A read-only handle cannot take that lock, so it stays deferred.
  const writeTx = <A extends unknown[], T>(fn: (...args: A) => T): ((...args: A) => T) => {
    const t = db.transaction(fn);
    return opts.readonly ? t : t.immediate;
  };
  const routeKeep = opts.routeKeep ?? ROUTE_KEEP;
  // Select only the excess (normally zero or one), not all 20,000 retained ids.
  // Keep the write and eviction on one commit, even for cross-chat bindings.
  const writeRoute = writeTx((write: () => void) => {
    write();
    if (routeKeep >= 0) db.query(
      `DELETE FROM message_routes WHERE rowid IN (
         SELECT rowid FROM message_routes ORDER BY at, rowid
         LIMIT MAX(0, (SELECT count(*) FROM message_routes) - ?)
       )`,
    ).run(routeKeep);
  });
  const eventsKeep = opts.eventsKeep ?? EVENTS_KEEP;
  const decisionsKeep = opts.decisionsKeep ?? DECISIONS_KEEP;
  const toolActionsKeep = opts.toolActionsKeep ?? TOOL_ACTIONS_KEEP;
  if (!current) {
    try { migrate(db, { path }); }
    catch (error) { db.close(); throw error; }
  }
  let eventInserts = 0;
  let verificationInserts = 0;
  let excerptKeepDays = 90;
  let decisionCloses = 0;
  let toolActionInserts = 0;
  /** Who hears a decision leave `open` (ADR-0053: the trace re-derives its thread). */
  const closeListeners = new Set<(e: { id: string; threadId?: number; status: DecisionRow["status"]; via?: AnswerVia }) => void>();
  const cardActionOf = (r: { id: number; subject: string; action: string; outcome: string; code: string; via: string; operator_id: number | null; at: number }): CardActionRow => ({
    id: r.id, subject: r.subject, action: r.action, outcome: r.outcome, code: r.code, via: r.via as CardActionRow["via"],
    ...(r.operator_id !== null ? { operatorId: r.operator_id } : {}), at: r.at,
  });
  const cardPostOf = (r: { chat_id: number; message_id: number; row: number; subject: string; actions: string; kind: string; posted_at: number; settled_at: number | null }): CardPostRow => {
    let actions: string[] = [];
    try {
      const a = JSON.parse(r.actions);
      if (Array.isArray(a)) actions = a.filter((x): x is string => typeof x === "string");
    } catch {
      actions = []; // tolerate a corrupt blob
    }
    return {
      chatId: r.chat_id, messageId: r.message_id, row: r.row, subject: r.subject, actions, kind: r.kind as CardPostRow["kind"],
      postedAt: r.posted_at, ...(r.settled_at !== null ? { settledAt: r.settled_at } : {}),
    };
  };
  /** The settle facts that come from the decisions themselves (ADR-0038/0053): plan cards, parked
   *  todos, and for expiry, when each one's order ended and when later work in its folder ended done. */
  const settleFactsOf = (open: SettleDbRow[]): Pick<SettleFacts, "open" | "planOf" | "parked" | "replaced" | "planBuilding" | "ended"> => {
    const planOf: Record<string, PlanStatus> = {};
    const parked: string[] = [];
    const replaced: Record<string, { version: number; currentId?: string }> = {};
    const planBuilding: string[] = [];
    const ended: Record<string, { endedAt: number; laterDoneAt?: number }> = {};
    const ids = open.map((d) => d.id);
    if (ids.length) {
      const marks = ids.map(() => "?").join(",");
      for (const r of db.query(`SELECT decision_id, status, todo_id FROM plans WHERE decision_id IN (${marks})`).all(...ids) as Array<{ decision_id: string; status: PlanStatus; todo_id: number | null }>) {
        planOf[r.decision_id] = r.status;
        if (r.todo_id !== null) planBuilding.push(r.decision_id);
      }
      for (const r of db.query(`SELECT DISTINCT waiting_on FROM project_todos WHERE status = 'waiting' AND waiting_on IN (${marks})`).all(...ids) as Array<{ waiting_on: string }>) {
        parked.push(r.waiting_on);
      }
    }
    const planAt = db.query(`SELECT status, version, decision_id FROM plans WHERE folder = ? AND path = ?`);
    const endOf = db.query(`SELECT o.at AS at, ord.folder AS folder FROM outcomes o JOIN orders ord ON ord.id = o.order_id WHERE o.order_id = ?`);
    const laterDone = db.query(
      `SELECT MIN(o.at) AS at FROM outcomes o JOIN orders ord ON ord.id = o.order_id WHERE ord.folder = ? AND o.status = 'done' AND o.at > ? AND o.order_id != ?`,
    );
    for (const d of open) {
      // An older card of a plan: it names the plan, which now has another (or no) review decision.
      const path = planOf[d.id] === undefined && d.folder ? reviewedPath(d.question) : undefined;
      if (path) {
        const p = planAt.get(d.folder, path) as { status: PlanStatus; version: number; decision_id: string | null } | null;
        if (p && p.decision_id !== d.id) {
          if (p.decision_id) replaced[d.id] = { version: p.version, currentId: p.decision_id };
          else planOf[d.id] = p.status;
        }
      }
      if (d.order_id) {
        const e = endOf.get(d.order_id) as { at: number; folder: string } | null;
        if (e) {
          const later = laterDone.get(e.folder, e.at, d.order_id) as { at: number | null } | null;
          ended[d.id] = { endedAt: e.at, ...(later?.at != null ? { laterDoneAt: later.at } : {}) };
        }
      }
    }
    return {
      open: open.map((d) => ({
        id: d.id,
        question: d.question,
        createdAt: d.created_at,
        ...(d.folder ? { folder: d.folder } : {}),
        ...(d.order_id ? { orderId: d.order_id } : {}),
        text: decisionText(d.question, d.options ? (JSON.parse(d.options) as string[]) : undefined, d.spec ? (JSON.parse(d.spec) as StructuredAsk) : undefined),
      })),
      planOf, parked, replaced, planBuilding, ended,
    };
  };
  /** Tell the listeners a decision closed. A listener is an observer: its fault is reported, never thrown. */
  const noteClosed = (id: string): void => {
    if (closeListeners.size === 0) return;
    const row = db.query(`SELECT thread_id, status, answered_via FROM decisions WHERE id = ?`).get(id) as { thread_id: number | null; status: string; answered_via: string | null } | null;
    const e = {
      id,
      ...(row?.thread_id != null ? { threadId: row.thread_id } : {}),
      status: (row?.status ?? "answered") as DecisionRow["status"],
      ...(row?.answered_via ? { via: row.answered_via as AnswerVia } : {}),
    };
    for (const l of closeListeners) faults.guard("ledger.decisionClosed", () => l(e), { decision: id });
  };

  const insertMessage = (m: NewMessage): number => {
    const r = db
      .query(
        `INSERT INTO messages (chat_id, role, content, at, thread_id, cause_id, surface, channel_msg_id, project, folder, order_id, kind, priority)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.chatId, m.role, m.content, m.at, m.threadId ?? null, m.causeId ?? null, m.surface ?? null, m.channelMsgId ?? null,
        m.project ?? null, m.folder ?? null, m.orderId ?? null, m.kind ?? "text", m.priority ?? null,
      );
    return Number(r.lastInsertRowid);
  };

  /** Called in the same write transaction as the terminal status change.
   * Keep the newest TODOS_KEEP done/cancelled todos (ADR-0027). */
  const pruneTodos = (): void => {
    // The status index can count without reading task bodies. Stop counting
    // once the cutoff is closer to the newest end, even with many protected
    // rows. SQLite only has to sort as far as the nearer end of the range.
    const { n } = db.query(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM project_todos WHERE status IN ('done','cancelled') LIMIT ?)`,
    ).get(2 * TODOS_KEEP + 1) as { n: number };
    if (n <= TODOS_KEEP) return;
    const fromOldest = n <= 2 * TODOS_KEEP;
    const offset = fromOldest ? n - TODOS_KEEP - 1 : TODOS_KEEP;
    const removed = db.query(
      `DELETE FROM project_todos WHERE status IN ('done','cancelled') AND id <=
         (SELECT id FROM project_todos WHERE status IN ('done','cancelled') ORDER BY id ${fromOldest ? "ASC" : "DESC"} LIMIT 1 OFFSET ?)
         AND id NOT IN (SELECT root_todo_id FROM todo_workspaces UNION SELECT current_todo_id FROM todo_workspaces UNION SELECT next_todo_id FROM todo_workspaces WHERE next_todo_id IS NOT NULL
           UNION SELECT root_todo_id FROM dispatch_batch_members UNION SELECT current_todo_id FROM dispatch_batch_members UNION SELECT synthesis_todo_id FROM dispatch_batches
           UNION SELECT id FROM project_todos WHERE continuation_of IS NOT NULL UNION SELECT continuation_of FROM project_todos WHERE continuation_of IS NOT NULL
           UNION SELECT source_todo_id FROM workspace_consumers UNION SELECT requested_todo_id FROM workspace_consumers
           UNION SELECT effect_todo_id FROM workspace_consumers WHERE effect_todo_id IS NOT NULL
           UNION SELECT finalization_todo_id FROM orders WHERE finalization_todo_id IS NOT NULL
           UNION SELECT finalization_workspace_root FROM orders WHERE finalization_workspace_root IS NOT NULL)
       RETURNING id`,
    ).all(offset) as Array<{ id: number }>;
    for (const { id } of removed) {
      db.query("DELETE FROM meta WHERE key IN (?, ?, ?, ?)").run(`queue-timing:v1:${id}`, `todo-helper:v1:${id}`, `todo-size:v1:${id}`, `todo-approved:v1:${id}`);
    }
  };
  const todoById = (id: number): TodoRow | undefined => {
    const r = db.query(`SELECT * FROM project_todos WHERE id = ?`).get(id) as TodoDbRow | null;
    return r ? mapTodoRow(r) : undefined;
  };

  const addTodo = (rec: NewTodo, at = Date.now()): TodoRow => {
      const { next } = db
        .query(`SELECT COALESCE(MAX(position), 0) + 1 AS next FROM project_todos WHERE folder = ? AND status = 'queued' AND lane = ?`)
        .get(rec.folder, rec.lane === "side" && rec.laneKind ? "side" : "main") as { next: number };
      const r = db
        .query(
          `INSERT INTO project_todos (project, folder, brief, team, work_class, created_by, created_at, status, position, cause_msg_id, thread_id, plan_id, lane, lane_kind, summary, size, size_by, work_kind, acceptance, incident_id, pr_link_id, pr_round, pr_cont, changeset_leg_id, execution, goal, best_of)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          rec.project, rec.folder, rec.brief, rec.team ?? null, rec.workClass, rec.createdBy, at, next,
          rec.cause?.msgId ?? null, rec.cause?.threadId ?? null, rec.planId ?? null,
          rec.lane === "side" && rec.laneKind ? "side" : "main", rec.lane === "side" && rec.laneKind ? rec.laneKind : null,
          rec.summary ?? null, isOrderSize(rec.size) ? rec.size : "big", rec.sizeBy ?? null,
          rec.workKind ?? null, rec.acceptance?.length ? JSON.stringify(rec.acceptance) : null, rec.incidentId ?? null,
          rec.prLinkId ?? null, rec.prRound ?? null, rec.prCont ? 1 : null, rec.changesetLegId ?? null, rec.execution ?? "auto", rec.goal ? 1 : null, rec.bestOf ?? null,
        ) as { id: number };
      if (rec.prLinkId !== undefined && rec.prRound !== undefined) {
        db.query(`UPDATE pr_links SET delivered_round = MAX(delivered_round, ?) WHERE id = ?`).run(rec.prRound, rec.prLinkId);
      }
      return todoById(r.id)!;
  };

  const workspaceByRoot = (root: number): MainWorkspace | undefined => {
    const r = db.query(`SELECT * FROM todo_workspaces WHERE root_todo_id=?`).get(root) as WorkspaceDbRow | null;
    return r ? mapWorkspace(r) : undefined;
  };
  const consumerById = (id: string): WorkspaceConsumer | undefined => {
      const r = db.query(`SELECT * FROM workspace_consumers WHERE id=?`).get(id) as Record<string, unknown> | null;
      if (!r)
          return undefined;
      const c = { id: r.id, rootTodoId: r.root_todo_id, sourceTodoId: r.source_todo_id, sourceGeneration: r.source_generation,
          requestedTodoId: r.requested_todo_id, requestedOrderId: r.requested_order_id, kind: r.kind, expectedSourceState: r.expected_source_state,
          storageRoot: r.storage_root, state: r.state, createdAt: r.created_at, updatedAt: r.updated_at } as WorkspaceConsumer;
      for (const [key, col] of Object.entries({ planId: 'plan_id', planVersion: 'plan_version', planSha256: 'plan_sha256', revision: 'revision', result: 'result', releasedAt: 'released_at', effectTodoId:'effect_todo_id', effectPayloadHash:'effect_payload_hash' }))
          if (r[col] !== null)
              Object.assign(c, { [key]: r[col] });
      if (r.container_json)
          c.container = JSON.parse(r.container_json as string) as GenericOwnedContainerRecord;
      return c;
  };
  const openConsumer = (root: number): boolean => !!db.query(`SELECT 1 FROM workspace_consumers WHERE root_todo_id=? AND state!='released'`).get(root);
  const consumerToken = (t: WorkspaceConsumerToken): WorkspaceConsumer | undefined => {
      const c = consumerById(t.id);
      return c && (['id', 'rootTodoId', 'sourceTodoId', 'sourceGeneration', 'requestedTodoId', 'requestedOrderId'] as const).every(k => c[k] === t[k]) ? c : undefined;
  };
  const consumerSource = (c: WorkspaceConsumer): MainWorkspace | undefined => {
      const w = workspaceByRoot(c.rootTodoId);
      return w && w.currentTodoId === c.sourceTodoId && w.generation === c.sourceGeneration && w.state === c.expectedSourceState &&
          !w.orderId && !w.container && !w.pendingImportSha && !w.nextTodoId &&
          (w.state !== 'released' || !!w.importedSha) ? w : undefined;
  };
  const consumerPlanLink = (c: WorkspaceConsumer, w: MainWorkspace, p: PlanRow): boolean => {
    if(p.folder!==w.path || p.todoId!==c.requestedTodoId || p.orderId!==c.requestedOrderId) return false;
    const order=db.query(`SELECT source,folder,todo_id,finalization_todo_id FROM orders WHERE id=?`).get(c.requestedOrderId) as {
      source:string;folder:string;todo_id:number|null;finalization_todo_id:number|null
    }|null;
    if(!order || order.source!=='neo' || order.folder!==w.projectFolder || order.finalization_todo_id===null ||
      (order.todo_id!==null && order.todo_id!==order.finalization_todo_id)) return false;
    const writer=todoById(order.finalization_todo_id), execution=todoById(c.requestedTodoId);
    if(!writer || !execution || writer.folder!==w.projectFolder || execution.folder!==w.projectFolder || writer.project!==execution.project) return false;
    const ancestors=db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=? UNION SELECT t.id,t.continuation_of FROM project_todos t JOIN chain c ON t.id=c.continuation_of) SELECT id FROM chain`).all(w.currentTodoId) as {id:number}[];
    return [w.rootTodoId,writer.id,execution.id].every(id=>ancestors.some(a=>a.id===id));
  };
  const containerEdges: Record<ContainerState, readonly ContainerState[]> = {
      reserved: ['created', 'removed', 'unknown'], created: ['running', 'removed', 'unknown'], running: ['removed', 'unknown'],
      unknown: ['created', 'running', 'removed'], removed: []
  };
  const matchesAttempt = (attempt: WorkspaceAttempt, orderId: string, requireOrder: boolean): boolean => {
    const w = workspaceByRoot(attempt.rootTodoId);
    return !!w && w.currentTodoId === attempt.currentTodoId && w.generation === attempt.generation && (requireOrder ? w.orderId === orderId : !w.orderId || w.orderId === orderId);
  };
  const resourceWorkspace = (attempt: WorkspaceResourceAttempt): MainWorkspace | undefined => {
    const w = workspaceByRoot(attempt.rootTodoId);
    if (!w || openConsumer(w.rootTodoId) || w.currentTodoId !== attempt.currentTodoId || w.generation !== attempt.generation || (w.orderId ?? null) !== attempt.expectedOrderId)
      return undefined;
    return w;
  };
  const boundWorkspace = (attempt: BoundWorkspaceAttempt): MainWorkspace | undefined => {
    const w = resourceWorkspace({
      ...attempt.workspace, expectedOrderId: attempt.orderId
    });
    return w && attempt.todoId === w.currentTodoId ? w : undefined;
  };
  const batchMembers = (id: number): DispatchBatch["members"] => (db.query(`SELECT ordinal,root_todo_id,current_todo_id FROM dispatch_batch_members WHERE batch_id=? ORDER BY ordinal`).all(id) as Array<{
    ordinal: number;
    root_todo_id: number;
    current_todo_id: number;
  }>).map(r => ({
    ordinal: r.ordinal, rootTodoId: r.root_todo_id, currentTodoId: r.current_todo_id
  }));
  const batchById = (id: number): DispatchBatch | undefined => {
    const r = db.query(`SELECT * FROM dispatch_batches WHERE id=?`).get(id) as BatchDbRow | null;
    if (!r)
      return undefined;
    return {
      id: r.id, caller: {
        parentOrderId: r.parent_order_id, source: "neo", company: true, workClass: r.work_class, ...(r.cause_json ? {
          cause: JSON.parse(r.cause_json) as Cause
        } : {})
      }, requestKey: r.request_key, requestHash: r.request_hash, synthesisTodoId: r.synthesis_todo_id, state: r.state, createdAt: r.created_at, ...(r.released_at !== null ? {
        releasedAt: r.released_at
      } : {}), ...(r.outcomes_json ? {
        outcomes: JSON.parse(r.outcomes_json) as ChildOutcome[]
      } : {}), members: batchMembers(id)
    };
  };
  // The consumer parameter is private to the atomic plan effect below; normal callers never bypass holds.
  const continueTodo = (oldId: number, next: NewTodo, at: number, attempt?: WorkspaceAttempt, consumer?: WorkspaceConsumer): TodoRow => {
      const old = todoById(oldId);
      if (!old)
          throw new Error("missing todo");
      if (old.folder !== next.folder || old.project !== next.project)
          throw new Error("continuation must preserve project");
      const wizard = old.planId === undefined ? undefined : storedWizardPlan(ledger, old.planId);
      if (wizard !== undefined) {
          if (wizard?.incident) throw new Error("monitor incident already has a remediation todo");
          if (!wizard || old.createdBy !== next.createdBy || old.workClass !== next.workClass ||
              old.lane !== (next.lane ?? "main") || old.execution !== next.execution || old.workKind !== next.workKind ||
              !isDeepStrictEqual(old.acceptance, next.acceptance)) throw new Error("contradictory wizard continuation");
          next = { ...next, planId: wizard.planId };
      }
      const ws = ledger.mainWorkspaceForTodo(oldId);
      if (ws && openConsumer(ws.rootTodoId) && (!consumer || consumer.rootTodoId !== ws.rootTodoId || ledger.workspaceConsumerByRoot(ws.rootTodoId)?.id !== consumer.id))
          throw Error("workspace held by consumer");
      if (ws && (!attempt ||
          ws.rootTodoId !== attempt.rootTodoId ||
          ws.currentTodoId !== oldId ||
          ws.currentTodoId !== attempt.currentTodoId ||
          ws.generation !== attempt.generation ||
          (ws.orderId !== undefined && old.orderId !== ws.orderId)))
          throw new Error("stale workspace attempt");
      next = portfolioContinuation(ledger, old, next);
      const existing = db.query(`SELECT * FROM project_todos WHERE continuation_of=?`).get(oldId) as TodoDbRow | null;
      if (existing) {
          const expected = {
              ...next, execution: next.execution ?? "auto"
          };
          const actual = mapTodoRow(existing);
          for (const [key, value] of Object.entries(expected))
              if (JSON.stringify(actual[key as keyof TodoRow]) !== JSON.stringify(value))
                  throw new Error("contradictory continuation");
          return actual;
      }
      const child = addTodo(next, at);
      db.query(`UPDATE project_todos SET continuation_of=? WHERE id=?`).run(oldId, child.id);
      db.query(`UPDATE dispatch_batch_members SET current_todo_id=? WHERE current_todo_id=?`).run(child.id, oldId);
      continuePortfolioAssignment(ledger, old, child, at);
      if (wizard) {
          const plan = ledger.planById(wizard.planId);
          if (!plan || plan.todoId !== old.id || plan.status !== "executing") throw new Error("stale wizard continuation");
          ledger.upsertPlan({ ...plan, todoId: child.id });
      }
      if (ws)
          db.query(`UPDATE todo_workspaces SET next_todo_id=?,updated_at=? WHERE root_todo_id=?`).run(child.id, at, ws.rootTodoId);
      return todoById(child.id)!;
  };
  function upsertIncident(i: SourceIssueRow, at: number, monitor: boolean) {
      return writeTx(() => {
        const found = db.query(`SELECT id, source, folder, env FROM incidents WHERE project = ? AND fingerprint = ?`).get(i.project, i.fingerprint) as Pick<IncidentRow, "id" | "source" | "folder" | "env"> | null;
        if (found) {
          if (isMonitorIncident({ source: found.source, fingerprint: i.fingerprint }) !== monitor ||
              (monitor && (found.source !== MONITOR_INCIDENT_SOURCE || found.folder !== i.folder || found.env !== i.env)))
            throw Error("incident source collision");
          db.query(
            `UPDATE incidents SET title = ?, excerpt = COALESCE(?, excerpt), url = COALESCE(?, url), trace_id = COALESCE(?, trace_id),
               events = ?, users = COALESCE(?, users), last_seen = max(last_seen, ?), first_seen = min(first_seen, ?), updated_at = ?
             WHERE id = ?`,
          ).run(i.title, i.excerpt ?? null, i.url ?? null, i.traceId ?? null, i.count, i.users ?? null, i.lastSeen, i.firstSeen, at, found.id);
          return { row: mapIncident(db.query(`SELECT * FROM incidents WHERE id = ?`).get(found.id) as Record<string, unknown>), created: false };
        }
        const r = db
          .query(
            `INSERT INTO incidents (project, folder, fingerprint, source, env, title, excerpt, url, trace_id, events, users, first_seen, last_seen,
               what_changed_from, what_changed_to, state, opened_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING *`,
          )
          .get(
            i.project, i.folder, i.fingerprint, i.source, i.env, i.title, i.excerpt ?? null, i.url ?? null, i.traceId ?? null, i.count,
            i.users ?? null, i.firstSeen, i.lastSeen, i.whatChangedFrom ?? null, i.whatChangedTo ?? null, at, at,
          ) as Record<string, unknown>;
        return { row: mapIncident(r), created: true };
      })();
    }
   const ledger: Ledger = {
    close() { db.close(); },
    completeWorkspaceConsumerReverify(input) {
      return writeTx(() => {
        const { token, pinnedRevision, expectedTodo, expectedOrder, mode, by, verificationId, verdict, at } = input;
        const c = consumerToken(token);
        if (!c || c.kind !== "reverify" || c.state !== "finalizing" || c.container || !c.revision || c.revision !== pinnedRevision)
          throw Error("reverify consumer unavailable");
        const w = consumerSource(c), t = todoById(c.requestedTodoId);
        const order = db.query(`SELECT source,folder,todo_id FROM orders WHERE id=?`).get(c.requestedOrderId) as { source: string; folder: string; todo_id: number | null } | null;
        if (!w || !t || t.folder !== w.projectFolder || t.orderId !== c.requestedOrderId ||
            t.createdBy === "customer" || (t.lane === "side" && t.laneKind === "code") || !isReverifyEligible(t) ||
            !order || order.source !== "neo" || order.folder !== w.projectFolder || (order.todo_id !== null && order.todo_id !== t.id) ||
            (w.state === "released" && w.importedSha !== pinnedRevision))
          throw Error("reverify source mismatch");
        const ancestry = db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=? UNION SELECT p.id,p.continuation_of FROM project_todos p JOIN chain c ON p.id=c.continuation_of) SELECT id FROM chain`).all(t.id) as { id: number }[];
        if (!ancestry.some(a => a.id === w.rootTodoId) || db.query(`WITH RECURSIVE lineage(id) AS (SELECT ? UNION SELECT t.id FROM project_todos t JOIN lineage l ON t.continuation_of=l.id) SELECT 1 FROM orders WHERE finalization_required=1 AND finalization_result IS NULL AND (finalization_workspace_root=? OR finalization_todo_id IN (SELECT id FROM lineage))`).get(w.rootTodoId, w.rootTodoId))
          throw Error("reverify source finalization mismatch");
        const facts = ledger.orderFacts(c.requestedOrderId);
        const keys = ["id", "orderId", "status", "failure", "endedAt", "acceptance", "passes"] as const;
        if (!keys.every(key => isDeepStrictEqual(t[key], expectedTodo[key])) || !isDeepStrictEqual(facts, expectedOrder) || facts.baseSha !== w.baseSha ||
            !["observe", "enforce"].includes(mode) || !["operator", "company"].includes(by) || !Number.isSafeInteger(at) || at < 0 ||
            !ledger.getOutcome(c.requestedOrderId))
          throw Error("reverify snapshot mismatch");
        const claim = facts.claim ?? ledger.latestClaim(c.requestedOrderId);
        const v = ledger.verificationById(verificationId);
        if (!claim || !["ready", "no_change_needed"].includes(claim.status) || !v || v.orderId !== c.requestedOrderId ||
            v.todoId !== t.id || v.folder !== w.projectFolder || v.project !== t.project || v.trigger !== "reverify" ||
            v.headSha !== pinnedRevision || v.baseSha !== w.baseSha ||
            v.startedAt < c.createdAt || v.endedAt < v.startedAt || v.endedAt > at)
          throw Error("reverify evidence mismatch");
        const assigned = assignVerdict({ end: { kind: "settled" }, claim, last: v, headNow: pinnedRevision });
        const bound: TodoVerdictEnd | undefined = assigned && { ...assigned, claim: claim.status, verificationId };
        if (!bound || !isDeepStrictEqual(bound, verdict)) throw Error("reverify verdict mismatch");
        ledger.setOrderEnd(c.requestedOrderId, { verdict: bound.verdict, verdictReason: bound.reason, headSha: pinnedRevision, verificationId });
        ledger.recordEvent("reverify", { orderId: c.requestedOrderId, folder: w.projectFolder, at, data: { todo: t.id, by, verdict: bound.verdict, result: v.result } });
        const effect = mode === "enforce" ? applyTodoVerdictEffects(ledger, t, bound, at) : { todo: t, done: false };
        // Release is the final write. Any preceding failure retains the hold and rolls back all effects.
        db.query(`UPDATE workspace_consumers SET state='released',result='complete',released_at=?,updated_at=? WHERE id=?`).run(at, at, c.id);
        return { kind: "committed" as const, mode, ...effect, verificationId };
      })();
    },
    continueWorkspaceConsumerPlan(token, next, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || c.kind !== 'plan-source')
                throw Error('plan consumer unavailable');
            if (Object.hasOwn(next, 'continuationOf') || Object.hasOwn(next, 'rootTodoId')) throw Error('plan consumer effect mismatch');
            const effectPayloadHash=consumerEffectPayloadHash(next);
            if (c.state === 'released' && c.result === 'complete') {
                if(c.effectTodoId===undefined || c.effectPayloadHash===undefined) throw Error('plan consumer completed without continuation');
                if(c.effectPayloadHash!==effectPayloadHash) throw Error('contradictory continuation');
                const child=c.effectTodoId===undefined?undefined:todoById(c.effectTodoId);
                if(!child) throw Error('plan continuation missing');
                return child;
            }
            const w = consumerSource(c), p = c.planId === undefined ? undefined : ledger.planById(c.planId), source = w ? todoById(w.currentTodoId) : undefined;
            if (c.state !== 'finalizing' || c.container || !c.revision || !w || !source || !p ||
                ['executing', 'done', 'abandoned'].includes(p.status) || p.version !== c.planVersion || p.sha256 !== c.planSha256 || !consumerPlanLink(c,w,p) ||
                next.project !== source.project || next.folder !== w.projectFolder || next.planId !== p.id || next.createdBy === 'customer' || next.lane === 'side' ||
                Object.hasOwn(next, 'continuationOf') || Object.hasOwn(next, 'rootTodoId'))
                throw Error('plan consumer effect mismatch');
            const child = continueTodo(w.currentTodoId, next, at, w, c);
            db.query(`UPDATE todo_workspaces SET current_todo_id=?,next_todo_id=NULL,updated_at=? WHERE root_todo_id=?`).run(child.id, at, w.rootTodoId);
            const changed = db.query(`UPDATE plans SET status='executing',todo_id=?,held_at=NULL,updated_at=? WHERE id=? AND version=? AND sha256=?`).run(child.id, at, p.id, c.planVersion!, c.planSha256!);
            if (!changed.changes)
                throw Error('stale plan');
            // Effect and release share this transaction. A failure in either rolls back the new todo and transfer.
            db.query(`UPDATE workspace_consumers SET state='released',result='complete',effect_todo_id=?,effect_payload_hash=?,released_at=?,updated_at=? WHERE id=?`).run(child.id,effectPayloadHash,at,at,c.id);
            return child;
        })();
    },
    workspaceConsumer: consumerById,
    workspaceConsumerByRoot(root) {
        const row = db.query(`SELECT id FROM workspace_consumers WHERE root_todo_id=? AND state!='released'`).get(root) as {
            id: string;
        } | null;
        return row ? consumerById(row.id) : undefined;
    },
    reserveWorkspaceConsumer(input) {
        try {
            return writeTx(() => {
                if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.id) || input.id.length !== 36 || !Number.isSafeInteger(input.at) || input.at < 0 ||
                    !isAbsolute(input.storageRoot) || resolve(input.storageRoot) !== input.storageRoot || input.storageRoot === '/' || input.storageRoot.includes('\0') ||
                    ![input.rootTodoId, input.sourceTodoId, input.sourceGeneration, input.requestedTodoId].every(n => Number.isSafeInteger(n) && n > 0))
                    throw Error('invalid consumer identity');
                const previous = consumerById(input.id);
                if (previous) {
                    const keys = ['id', 'rootTodoId', 'sourceTodoId', 'sourceGeneration', 'requestedTodoId', 'requestedOrderId', 'kind', 'expectedSourceState', 'planId', 'planVersion', 'planSha256', 'storageRoot'] as const;
                    if (!keys.every(k => previous[k] === input[k]))
                        throw Error('contradictory consumer');
                    return previous;
                }
                const c: WorkspaceConsumer = { ...input, state: 'reserved', createdAt: input.at, updatedAt: input.at };
                const w = consumerSource(c), t = todoById(input.requestedTodoId);
                if (!w || openConsumer(input.rootTodoId) || !t || t.folder !== w.projectFolder || (input.kind === 'reverify' && t.orderId !== input.requestedOrderId) || (t.lane === 'side' && t.laneKind === 'code'))
                    throw Error('consumer source or request mismatch');
                const ancestry = db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=? UNION SELECT p.id,p.continuation_of FROM project_todos p JOIN chain c ON p.id=c.continuation_of) SELECT id FROM chain`).all(t.id) as {
                    id: number;
                }[];
                if (!ancestry.some(a => a.id === w.rootTodoId))
                    throw Error('consumer lineage mismatch');
                const order = db.query(`SELECT source,folder,todo_id,finalization_todo_id FROM orders WHERE id=?`).get(input.requestedOrderId) as {
                    source: string;
                    folder: string;
                    todo_id: number | null;
                    finalization_todo_id: number | null;
                } | null;
                if (!order || order.source !== 'neo' || order.folder !== w.projectFolder || (input.kind==='reverify' && order.todo_id !== null && order.todo_id !== t.id))
                    throw Error('consumer requires own-work order');
                if (db.query(`WITH RECURSIVE lineage(id) AS (SELECT ? UNION SELECT t.id FROM project_todos t JOIN lineage l ON t.continuation_of=l.id) SELECT 1 FROM orders WHERE finalization_required=1 AND finalization_result IS NULL AND (finalization_workspace_root=? OR finalization_todo_id IN (SELECT id FROM lineage))`).get(w.rootTodoId, w.rootTodoId))
                    throw Error('source finalization pending');
                if (input.kind === 'reverify') {
                    const claim = ledger.orderFacts(input.requestedOrderId).claim ?? ledger.latestClaim(input.requestedOrderId);
                    if (!isReverifyEligible(t) || !claim || !['ready', 'no_change_needed'].includes(claim.status) || input.planId !== undefined || input.planVersion !== undefined || input.planSha256 !== undefined)
                        throw Error('reverify ineligible');
                }
                else if (input.kind === 'plan-source') {
                    const p = input.planId === undefined ? undefined : ledger.planById(input.planId);
                    if (!p || !consumerPlanLink(c,w,p) || p.version !== input.planVersion || p.sha256 !== input.planSha256)
                        throw Error('plan source mismatch');
                }
                else
                    throw Error('invalid consumer kind');
                if (![input.projectCapacity, input.hostCapacity].every(n => Number.isSafeInteger(n) && n > 0) || ![input.activeProjectRuns, input.activeHostRuns].every(n => Number.isSafeInteger(n) && n >= 0) || input.activeProjectRuns > input.activeHostRuns)
                    throw Error('invalid consumer capacity');
                const counts = db.query(`SELECT count(*) host,coalesce(sum(folder=?),0) project FROM (SELECT folder FROM todo_workspaces WHERE state IN ('reserved','running','finalizing','quarantined') OR container_json IS NOT NULL UNION ALL SELECT w.folder FROM workspace_consumers c JOIN todo_workspaces w ON w.root_todo_id=c.root_todo_id WHERE c.state!='released')`).get(w.projectFolder) as {
                    host: number;
                    project: number;
                };
                if (counts.host + input.activeHostRuns >= input.hostCapacity || counts.project + input.activeProjectRuns >= input.projectCapacity)
                    throw Error('consumer capacity');
                db.query(`INSERT INTO workspace_consumers(id,root_todo_id,source_todo_id,source_generation,requested_todo_id,requested_order_id,kind,expected_source_state,plan_id,plan_version,plan_sha256,storage_root,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'reserved',?,?)`).run(input.id, input.rootTodoId, input.sourceTodoId, input.sourceGeneration, input.requestedTodoId, input.requestedOrderId, input.kind, input.expectedSourceState, input.planId ?? null, input.planVersion ?? null, input.planSha256 ?? null, input.storageRoot, input.at, input.at);
                return consumerById(input.id)!;
            })();
        }
        catch (e) {
            return { refused: e instanceof Error ? e.message : String(e) };
        }
    },
    activateWorkspaceConsumer(token, revision, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || !consumerSource(c) || (c.expectedSourceState === 'released' && consumerSource(c)?.importedSha !== revision) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) || ![40, 64].includes(revision.length) || (c.state !== 'reserved' && c.state !== 'active') || (c.revision !== undefined && c.revision !== revision))
                return false;
            db.query(`UPDATE workspace_consumers SET state='active',revision=?,updated_at=? WHERE id=?`).run(revision, at, c.id);
            return true;
        })();
    },
    beginWorkspaceConsumerFinalization(token, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || !['reserved', 'active', 'quarantined', 'finalizing'].includes(c.state) || (c.state === 'quarantined' && c.container))
                return false;
            db.query(`UPDATE workspace_consumers SET state='finalizing',updated_at=? WHERE id=?`).run(at, c.id);
            return true;
        })();
    },
    quarantineWorkspaceConsumer(token, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || c.state === 'released')
                return false;
            db.query(`UPDATE workspace_consumers SET state='quarantined',updated_at=? WHERE id=?`).run(at, c.id);
            return true;
        })();
    },
    releaseWorkspaceConsumer(token, result, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || !['complete', 'unavailable', 'cancelled'].includes(result))
                return false;
            if (c.state === 'released')
                return c.result === result;
            if (c.state !== 'finalizing' || c.container || (result === 'complete' && (!consumerSource(c) || !c.revision)))
                return false;
            if (result === 'complete') {
                const t = todoById(c.requestedTodoId);
                if (!t || (c.kind === 'reverify' && t.orderId !== c.requestedOrderId))
                    return false;
                if (c.kind === 'plan-source') {
                    const p = ledger.planById(c.planId!);
                    if (!p || p.version !== c.planVersion || p.sha256 !== c.planSha256 || !consumerPlanLink(c,consumerSource(c)!,p))
                        return false;
                }
            }
            db.query(`UPDATE workspace_consumers SET state='released',result=?,released_at=?,updated_at=? WHERE id=?`).run(result, at, at, c.id);
            return true;
        })();
    },
    reserveWorkspaceConsumerContainer(token, opId, name, at) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || !consumerSource(c) || !['reserved', 'active'].includes(c.state) || c.container || !validIdentity(opId) || !validIdentity(name))
                return false;
            db.query(`UPDATE workspace_consumers SET container_json=?,updated_at=? WHERE id=?`).run(JSON.stringify({ opId, name, state: 'reserved' }), at, c.id);
            return true;
        })();
    },
    transitionWorkspaceConsumerContainer(token, opId, expected, next, containerId) {
        return writeTx(() => {
            const c = consumerToken(token), r = c?.container;
            if (!c || c.state === 'released' || !r || r.opId !== opId || r.state !== expected || !containerEdges[expected]?.includes(next))
                return false;
            if (next !== 'removed' && next !== 'unknown' && (!consumerSource(c) || !['reserved', 'active'].includes(c.state)))
                return false;
            if (containerId !== undefined && (!validIdentity(containerId) || (r.containerId !== undefined && r.containerId !== containerId)))
                return false;
            const id = r.containerId ?? containerId;
            if (['created', 'running'].includes(next) && !id)
                return false;
            db.query(`UPDATE workspace_consumers SET container_json=? WHERE id=?`).run(JSON.stringify({ ...r, state: next, ...(id ? { containerId: id } : {}) }), c.id);
            return true;
        })();
    },
    adoptWorkspaceConsumerContainerForCleanup(token, opId, expected, name, containerId) {
      return writeTx(() => {
        const c = consumerToken(token), resource = c?.container;
        if (!c || c.state === "released" || !resource || resource.opId !== opId || resource.name !== name ||
            resource.state !== expected || (expected !== "reserved" && expected !== "unknown") ||
            !validIdentity(containerId) || (resource.containerId !== undefined && resource.containerId !== containerId)) return false;
        // Adoption conveys removal authority only. Close execution even when cleanup began before finalization.
        const state = c.state === "reserved" || c.state === "active" ? "quarantined" : c.state;
        db.query(`UPDATE workspace_consumers SET state=?,container_json=? WHERE id=?`).run(state,
          JSON.stringify({ ...resource, state: "created", containerId }), c.id);
        return true;
      })();
    },
    clearWorkspaceConsumerContainer(token, opId) {
        return writeTx(() => {
            const c = consumerToken(token);
            if (!c || c.state === 'released' || c.container?.opId !== opId || c.container.state !== 'removed')
                return false;
            db.query(`UPDATE workspace_consumers SET container_json=NULL WHERE id=?`).run(c.id);
            return true;
        })();
    },
    listPendingWorkspaceConsumers(limit, after) {
        if (!Number.isSafeInteger(limit) || limit < 1)
            throw Error('invalid recovery limit');
        const rows = (after ? db.query(`SELECT id FROM workspace_consumers WHERE state!='released' AND (updated_at>? OR (updated_at=? AND id>?)) ORDER BY updated_at,id LIMIT ?`).all(after.updatedAt, after.updatedAt, after.id, limit) : db.query(`SELECT id FROM workspace_consumers WHERE state!='released' ORDER BY updated_at,id LIMIT ?`).all(limit)) as {
            id: string;
        }[];
        return rows.map(r => consumerById(r.id)!);
    },
    reserveMainWorkspace(input) {
      try {
        return writeTx(() => {
          if(openConsumer(input.rootTodoId)) throw Error("workspace held by consumer");
          const old = db.query(`SELECT * FROM todo_workspaces WHERE root_todo_id = ?`).get(input.rootTodoId) as WorkspaceDbRow | null;
          if (old && (["reserved", "running", "finalizing", "quarantined"].includes(old.state) ||
            old.current_todo_id !== input.currentTodoId ||
            old.folder !== input.projectFolder ||
            old.path !== input.path ||
            old.branch !== input.branch ||
            old.base_branch !== input.baseBranch ||
            old.base_sha !== input.baseSha))
            throw new Error("workspace already owned");
          if (old && (old.container_json || old.pending_import_sha || old.order_id || old.next_todo_id))
            throw new Error("workspace has outstanding resources or import");
          if(db.query(`SELECT 1 FROM orders WHERE finalization_required=1 AND finalization_result IS NULL AND (finalization_workspace_root=? OR finalization_todo_id=?)`).get(input.rootTodoId,input.currentTodoId)) throw Error('workspace finalization pending');
          const t = todoById(input.currentTodoId);
          const ancestry = db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=? UNION ALL SELECT p.id,p.continuation_of FROM project_todos p JOIN chain c ON p.id=c.continuation_of) SELECT id FROM chain`).all(input.currentTodoId) as Array<{
            id: number;
          }>;
          if (!t ||
            t.folder !== input.projectFolder ||
            ancestry.at(-1)?.id !== input.rootTodoId ||
            !Number.isInteger(input.projectCapacity) ||
            input.projectCapacity < 1 ||
            !Number.isInteger(input.hostCapacity) ||
            input.hostCapacity < 1 ||
            !Number.isSafeInteger(input.activeProjectRuns) ||
            input.activeProjectRuns < 0 ||
            !Number.isSafeInteger(input.activeHostRuns) ||
            input.activeHostRuns < 0 ||
            input.activeProjectRuns > input.activeHostRuns ||
            input.ports.some(p => !Number.isInteger(p) ||
            p < 1 ||
            p > 65535))
            throw new Error("invalid todo ownership");
          const counts = db.query(`SELECT count(*) AS host, coalesce(sum(folder = ?),0) AS project FROM (SELECT folder FROM todo_workspaces WHERE state IN ('reserved','running','finalizing','quarantined') OR container_json IS NOT NULL UNION ALL SELECT w.folder FROM workspace_consumers c JOIN todo_workspaces w ON w.root_todo_id=c.root_todo_id WHERE c.state!='released')`).get(input.projectFolder) as {
            host: number;
            project: number;
          };
          if (counts.host + input.activeHostRuns >= input.hostCapacity || counts.project + input.activeProjectRuns >= input.projectCapacity)
            throw new Error("workspace capacity");
          const generation = (old?.generation ?? 0) + 1;
          if (old)
            db.query(`UPDATE todo_workspaces SET generation=?,state='reserved',order_id=NULL,ports_json=?,namespace=?,updated_at=? WHERE root_todo_id=?`).run(generation, JSON.stringify(input.ports), input.namespace, input.at, input.rootTodoId);
          else
            db.query(`INSERT INTO todo_workspaces(root_todo_id,current_todo_id,folder,path,branch,base_branch,base_sha,generation,state,ports_json,namespace,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'reserved',?,?,?,?)`).run(input.rootTodoId, input.currentTodoId, input.projectFolder, input.path, input.branch, input.baseBranch, input.baseSha, generation, JSON.stringify(input.ports), input.namespace, input.at, input.at);
          return workspaceByRoot(input.rootTodoId)!;
        })();
      }
      catch (e) {
        return {
          refused: e instanceof Error ? e.message : String(e)
        };
      }
    },
    setMainWorkspace(attempt, expected, patch) {
      try {
        return writeTx(() => {
          const bound = "workspace" in attempt ? attempt : undefined;
          const identity = bound?.workspace ?? attempt as WorkspaceAttempt;
          const row = workspaceByRoot(identity.rootTodoId);
          if (openConsumer(identity.rootTodoId)) return false;
          if (!row || row.currentTodoId !== identity.currentTodoId ||
              row.generation !== identity.generation || row.state !== expected) return false;
          const wrongBoundOrder = bound && (bound.todoId !== identity.currentTodoId ||
            (patch.orderId != null && patch.orderId !== bound.orderId));
          const missingBoundIdentity = row.orderId && (!bound ||
            bound.orderId !== row.orderId || bound.todoId !== row.currentTodoId);
          const rewritesOrder = row.orderId && patch.orderId !== undefined && patch.orderId !== row.orderId;
          const retiresOwnedAttempt = patch.state === "retained" || patch.state === "released";
          if (wrongBoundOrder || missingBoundIdentity || rewritesOrder || retiresOwnedAttempt) return false;
          // Only the narrow operation/import methods may mutate resource or identity facts.
          if (Object.keys(patch).some(k => !["state", "orderId", "updatedAt"].includes(k)))
            return false;
          if (patch.orderId != null && row.orderId === undefined && row.container)
            return false;
          db.query(`UPDATE todo_workspaces SET state=?,order_id=?,updated_at=? WHERE root_todo_id=?`).run(patch.state ?? row.state, patch.orderId === undefined ? row.orderId ?? null : patch.orderId, patch.updatedAt, identity.rootTodoId);
          return true;
        })();
      }
      catch (e) {
        if (e instanceof Error && e.message.includes("UNIQUE constraint failed"))
          return false;
        throw e;
      }
    },
    reserveWorkspaceContainer(attempt, opId, name, at) {
      return writeTx(() => {
        const w = resourceWorkspace(attempt);
        if (!w || openConsumer(w.rootTodoId) || w.container || w.pendingImportSha || !validIdentity(opId) || !validIdentity(name) || !["reserved", "running", "finalizing"].includes(w.state))
          return false;
        const container: WorkspaceContainer = {
          opId, name, state: "reserved", generation: w.generation, todoId: w.currentTodoId, expectedOrderId: attempt.expectedOrderId
        };
        db.query(`UPDATE todo_workspaces SET container_json=?,updated_at=? WHERE root_todo_id=?`).run(JSON.stringify(container), at, w.rootTodoId);
        return true;
      })();
    },
    transitionWorkspaceContainer(attempt, opId, expected, next, containerId) {
      return writeTx(() => {
        const w = resourceWorkspace(attempt);
        const c = w?.container;
        const edges = containerEdges;
        if (!w || !c || c.opId !== opId || c.state !== expected || !edges[expected]?.includes(next))
          return false;
        if (containerId !== undefined && (!validIdentity(containerId) || (c.containerId !== undefined && c.containerId !== containerId)))
          return false;
        const id = c.containerId ?? containerId;
        if ((next === "created" || next === "running") && !id)
          return false;
        db.query(`UPDATE todo_workspaces SET container_json=? WHERE root_todo_id=?`).run(JSON.stringify({
          ...c, state: next, ...(id ? {
            containerId: id
          } : {})
        }), w.rootTodoId);
        return true;
      })();
    },
    clearWorkspaceContainer(attempt, opId) {
      return writeTx(() => {
        const w = resourceWorkspace(attempt);
        if (!w || w.container?.opId !== opId || w.container.state !== "removed")
          return false;
        db.query(`UPDATE todo_workspaces SET container_json=NULL WHERE root_todo_id=?`).run(w.rootTodoId);
        return true;
      })();
    },
    beginWorkspaceImport(attempt, expected, next, at) {
      return writeTx(() => {
        const w = boundWorkspace(attempt);
        if (!w || openConsumer(w.rootTodoId) ||
          !["running", "finalizing", "quarantined"].includes(w.state) ||
          w.container ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(next) ||
          (w.importedSha ?? null) !== expected ||
          (w.pendingImportSha !== undefined && w.pendingImportSha !== next))
          return false;
        db.query(`UPDATE todo_workspaces SET pending_import_sha=?,updated_at=? WHERE root_todo_id=?`).run(next, at, w.rootTodoId);
        return true;
      })();
    },
    completeWorkspaceImport(attempt, sha, at) {
      return writeTx(() => {
        const w = boundWorkspace(attempt);
        if (!w || openConsumer(w.rootTodoId) || w.container || !["running", "finalizing", "quarantined"].includes(w.state))
          return false;
        if (!w.pendingImportSha)
          return w.importedSha === sha;
        if (w.pendingImportSha !== sha)
          return false;
        db.query(`UPDATE todo_workspaces SET imported_sha=?,pending_import_sha=NULL,updated_at=? WHERE root_todo_id=?`).run(sha, at, w.rootTodoId);
        return true;
      })();
    },
    mainWorkspaceForTodo(todoId) {
      const r = db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=?1 UNION ALL SELECT t.id,t.continuation_of FROM project_todos t JOIN chain c ON t.id=c.continuation_of) SELECT * FROM todo_workspaces WHERE root_todo_id IN (SELECT id FROM chain) OR current_todo_id=?1 OR next_todo_id=?1`).get(todoId) as WorkspaceDbRow | null;
      return r ? mapWorkspace(r) : undefined;
    },
    mainWorkspaceAtPath(path) {
      return db.query("SELECT 1 FROM todo_workspaces WHERE path = ? LIMIT 1").get(path) !== null;
    },
    listMainWorkspaces(filter) {
      const rows = db.query(`SELECT * FROM todo_workspaces ORDER BY root_todo_id`).all() as WorkspaceDbRow[];
      return rows.map(mapWorkspace).filter(w => (!filter.projectFolder || w.projectFolder === filter.projectFolder) && (!filter.states || filter.states.includes(w.state)));
    },
    admitDispatchBatch(input, at) {
      return writeTx(() => {
        const requestHash = admissionDigest(input);
        const found = db.query(`SELECT id,request_hash,synthesis_todo_id FROM dispatch_batches WHERE parent_order_id=? AND request_key=?`).get(input.caller.parentOrderId, input.requestKey) as {
          id: number;
          request_hash: string;
          synthesis_todo_id: number;
        } | null;
        if (found)
          return found.request_hash === requestHash ? {
            ok: true as const, id: found.id, children: batchMembers(found.id).map(m => m.rootTodoId), synthesis: found.synthesis_todo_id, reused: true
          } : {
            ok: false as const, reason: "request key reused with different payload"
          };
        if (input.caller.source !== "neo" ||
          input.caller.company !== true ||
          !input.caller.parentOrderId ||
          !input.requestKey ||
          !input.requestHash ||
          !input.children.length)
          return {
            ok: false as const, reason: "invalid admission"
          };
        const children = input.children.map(c => addTodo(c, at));
        const synthesis = addTodo(input.synthesis, at);
        const r = db.query(`INSERT INTO dispatch_batches(parent_order_id,request_key,request_hash,cause_json,work_class,synthesis_todo_id,state,created_at) VALUES (?,?,?,?,?,?,'waiting',?)`).run(input.caller.parentOrderId, input.requestKey, requestHash, input.caller.cause ? JSON.stringify(input.caller.cause) : null, input.caller.workClass, synthesis.id, at);
        const id = Number(r.lastInsertRowid);
        children.forEach((c, i) => db.query(`INSERT INTO dispatch_batch_members(batch_id,ordinal,root_todo_id,current_todo_id) VALUES (?,?,?,?)`).run(id, i, c.id, c.id));
        return {
          ok: true as const, id, children: children.map(c => c.id), synthesis: synthesis.id, reused: false
        };
      })();
    },
    continueTodo(oldId, next, at, attempt) {
      return writeTx(()=>continueTodo(oldId,next,at,attempt))();
    },
    requireTodoFinalization(attempt, _at) {
        return writeTx(() => {
            const workspace = ledger.mainWorkspaceForTodo(attempt.todoId);
            if (workspace && openConsumer(workspace.rootTodoId))
                return false;
            if (workspace && (!attempt.workspace || attempt.workspace.currentTodoId !== attempt.todoId || !matchesAttempt(attempt.workspace, attempt.orderId, false)))
                return false;
            if (attempt.workspace && (!workspace || attempt.workspace.currentTodoId !== attempt.todoId))
                return false;
            const r = db.query(`UPDATE orders SET finalization_todo_id=?, finalization_required=1, finalization_workspace_root=?, finalization_workspace_generation=? WHERE id=? AND (finalization_todo_id IS NULL OR (finalization_todo_id=? AND finalization_workspace_root IS ? AND finalization_workspace_generation IS ?)) AND finalization_result IS NULL`).run(attempt.todoId, attempt.workspace?.rootTodoId ?? null, attempt.workspace?.generation ?? null, attempt.orderId, attempt.todoId, attempt.workspace?.rootTodoId ?? null, attempt.workspace?.generation ?? null);
            return r.changes > 0;
        })();
    },
    finalizeTodoAttempt(attempt, result, at) {
      return writeTx(() => {
        const o = db.query(`SELECT finalization_todo_id,finalization_required,finalization_result,finalization_workspace_root,finalization_workspace_generation FROM orders WHERE id=?`).get(attempt.orderId) as {
          finalization_todo_id: number | null;
          finalization_required: number;
          finalization_result: string | null;
          finalization_workspace_root: number | null;
          finalization_workspace_generation: number | null;
        } | null;
        if (!o ||
          o.finalization_todo_id !== attempt.todoId ||
          !o.finalization_required ||
          o.finalization_workspace_root !== (attempt.workspace?.rootTodoId ?? null) ||
          o.finalization_workspace_generation !== (attempt.workspace?.generation ?? null) ||
          (attempt.workspace && attempt.workspace.currentTodoId !== attempt.todoId))
          return false;
        if (o.finalization_result)
          return o.finalization_result === result;
        if (attempt.workspace && !matchesAttempt(attempt.workspace, attempt.orderId, true))
          return false;
        const t = todoById(attempt.todoId);
        if (!t || (attempt.workspace && t.orderId !== attempt.orderId))
          return false;
        db.query(`UPDATE orders SET finalization_result=?,finalized_at=? WHERE id=?`).run(result, at, attempt.orderId);
        return true;
      })();
    },
    readTodoAttemptFinalization(attempt) {
      const row = db.query(`SELECT finalization_todo_id,finalization_required,finalization_result,finalization_workspace_root,finalization_workspace_generation FROM orders WHERE id=?`)
        .get(attempt.orderId) as {
          finalization_todo_id: number | null;
          finalization_required: number;
          finalization_result: FinalizationResult | null;
          finalization_workspace_root: number | null;
          finalization_workspace_generation: number | null;
        } | null;
      if (!row || !row.finalization_required || !row.finalization_result
        || row.finalization_todo_id !== attempt.todoId
        || row.finalization_workspace_root !== (attempt.workspace?.rootTodoId ?? null)
        || row.finalization_workspace_generation !== (attempt.workspace?.generation ?? null)) return undefined;
      if (attempt.workspace) {
        if (attempt.workspace.currentTodoId !== attempt.todoId
          || !matchesAttempt(attempt.workspace, attempt.orderId, true)
          || todoById(attempt.todoId)?.orderId !== attempt.orderId) return undefined;
      }
      return row.finalization_result;
    },
    hasPendingTodoFinalization(folder) {
      return !!db.query("SELECT 1 FROM orders o JOIN project_todos t ON t.id=o.finalization_todo_id WHERE o.finalization_required=1 AND o.finalization_result IS NULL AND o.folder=? AND t.lane='main' AND t.created_by!='customer' LIMIT 1").get(folder);
    },
    mainAdmissionOwners() {
      // Indexed durable sets, never a capped recovery/listTodos page. Each order owns one slot;
      // a consumer owns a separate slot even while its source workspace also remains active.
      const rows = db.query(`WITH live AS (
        SELECT 'order:'||order_id AS key,folder,0 AS durable,CASE WHEN lane='main' AND created_by!='customer' THEN 1 ELSE 0 END AS canonical,CASE WHEN lane='main' AND created_by!='customer' THEN 1 ELSE 0 END AS main FROM project_todos WHERE status='running' AND order_id IS NOT NULL
        UNION ALL SELECT 'order:'||o.id,o.folder,0,CASE WHEN o.finalization_workspace_root IS NULL AND t.lane='main' AND t.created_by!='customer' THEN 1 ELSE 0 END,CASE WHEN t.lane='main' AND t.created_by!='customer' THEN 1 ELSE 0 END FROM orders o JOIN project_todos t ON t.id=o.finalization_todo_id WHERE o.finalization_required=1 AND o.finalization_result IS NULL
        UNION ALL SELECT CASE WHEN order_id IS NULL THEN 'workspace:'||root_todo_id ELSE 'order:'||order_id END,folder,1,0,1 FROM todo_workspaces WHERE state IN ('reserved','running','finalizing','quarantined') OR container_json IS NOT NULL
        UNION ALL SELECT 'consumer:'||c.id,w.folder,1,0,1 FROM workspace_consumers c JOIN todo_workspaces w ON w.root_todo_id=c.root_todo_id WHERE c.state!='released'
      ) SELECT key,folder,max(durable) AS durable,max(main) AS main,CASE WHEN max(durable)=1 THEN 0 ELSE max(canonical) END AS canonical FROM live GROUP BY key,folder ORDER BY key`).all() as Array<{key:string;folder:string;durable:number;canonical:number;main:number}>;
      return rows.map(r=>({...r,durable:!!r.durable,canonical:!!r.canonical,main:!!r.main}));
    },
    mainTodoOrigin(todoId) {
      if (ledger.mainWorkspaceForTodo(todoId)) return 'worktree';
      const rows=db.query(`WITH RECURSIVE chain AS (SELECT id,continuation_of,folder,order_id,started_at FROM project_todos WHERE id=? UNION ALL SELECT p.id,p.continuation_of,p.folder,p.order_id,p.started_at FROM project_todos p JOIN chain c ON p.id=c.continuation_of) SELECT c.started_at,c.order_id,o.folder AS order_folder,c.folder FROM chain c LEFT JOIN orders o ON o.id=c.order_id WHERE c.started_at IS NOT NULL OR c.order_id IS NOT NULL`).all(todoId) as Array<{started_at:number|null;order_id:string|null;order_folder:string|null;folder:string}>;
      if (!rows.length) return 'fresh';
      // A side lane runs in a `neo-lanes` worktree; when it is sized up and moved to the main lane its earlier
      // order still names that worktree. That is an ordinary canonical retry, not an unknown state (22 Nov, waselni #1459).
      return rows.every(r=>r.order_id && (r.order_folder===r.folder || r.order_folder?.includes('/neo-lanes/'))) ? 'canonical' : 'unknown';
    },
    hasNonterminalWorkspacePlan(rootTodoId) {
      return !!db.query(`SELECT 1 FROM plans p WHERE p.status IN ('draft','sent','approved','executing') AND p.order_id IN (SELECT id FROM orders WHERE finalization_workspace_root=?) LIMIT 1`).get(rootTodoId);
    },
    listPendingTodoFinalizations(limit, after) {
      // An end is an outcome, or any recorded `dispatch_end`: the boot recovery's for a run a restart cut short, or the
      // run's own end when a /reload drain cut it (re-queued as "reload", no outcome). Recovery skips orders of this boot
      // and running sessions, and systemd (KillMode=mixed) kills every worker of the old process (2026-11-19, #1437).
      if (!Number.isSafeInteger(limit) || limit <= 0)
        return [];
      const rows = db.query(`SELECT o.id,o.created_at,o.finalization_todo_id,o.finalization_workspace_root,o.finalization_workspace_generation, (EXISTS(SELECT 1 FROM outcomes x WHERE x.order_id=o.id) OR EXISTS(SELECT 1 FROM events e WHERE e.kind='dispatch_end' AND e.order_id=o.id)) AS end_recorded FROM orders o WHERE finalization_required=1 AND finalization_result IS NULL AND (? IS NULL OR created_at>? OR (created_at=? AND id>?)) ORDER BY created_at,id LIMIT ?`).all(after?.orderCreatedAt ?? null,after?.orderCreatedAt ?? 0,after?.orderCreatedAt ?? 0,after?.orderId ?? "",limit) as Array<{
        id: string;
        created_at: number;
        finalization_todo_id: number;
        finalization_workspace_root: number | null;
        finalization_workspace_generation: number | null;
        end_recorded: number;
      }>;
      return rows.map(r => {
        const base: PendingTodoFinalization = {
          todoId: r.finalization_todo_id, orderId: r.id, orderCreatedAt: r.created_at, endRecorded: !!r.end_recorded
        };
        if (r.finalization_workspace_root === null && r.finalization_workspace_generation === null)
          return base;
        const w = r.finalization_workspace_root === null ? undefined : workspaceByRoot(r.finalization_workspace_root);
        if (!w)
          return {
            ...base, ownershipUnavailable: "missing"
          };
        if (w.currentTodoId !== r.finalization_todo_id || w.generation !== r.finalization_workspace_generation || w.orderId !== r.id)
          return {
            ...base, ownershipUnavailable: "mismatch"
          };
        return {
          ...base, workspace: {
            rootTodoId: w.rootTodoId, currentTodoId: w.currentTodoId, generation: w.generation
          }
        };
      });
    },
    settleWorkspacePreparation(attempt, expected, disposition, at) {
      return writeTx(() => {
        // Preparation has no order/verification lifetime. Never use this path
        // to retire a bound attempt or to transfer a continuation's identity.
        const w = workspaceByRoot(attempt.rootTodoId);
        if (!w || openConsumer(w.rootTodoId) || w.currentTodoId !== attempt.currentTodoId || w.generation !== attempt.generation ||
            w.state !== expected || (expected !== "reserved" && expected !== "quarantined") ||
            (disposition !== "retained" && disposition !== "released") ||
            w.orderId !== undefined || w.container || w.pendingImportSha || w.nextTodoId !== undefined) return false;
        const consumer = db.query(`
          SELECT 1 FROM orders
          WHERE finalization_required=1 AND
            ((finalization_workspace_root=? AND finalization_workspace_generation=?) OR
             (finalization_todo_id=? AND finalization_result IS NULL))
          LIMIT 1
        `).get(w.rootTodoId, w.generation, w.currentTodoId);
        if (consumer) return false;
        // The workspace owner proves the filesystem disposition before calling;
        // this transaction only retires its exact, fully cleared preparation.
        db.query(`UPDATE todo_workspaces SET state=?,updated_at=? WHERE root_todo_id=?`)
          .run(disposition, at, w.rootTodoId);
        return true;
      })();
    },
    settleWorkspaceAttempt(attempt, disposition, at) {
      return writeTx(() => {
        const w = workspaceByRoot(attempt.workspace.rootTodoId);
        if (!w || openConsumer(w.rootTodoId) ||
          w.currentTodoId !== attempt.todoId ||
          w.currentTodoId !== attempt.workspace.currentTodoId ||
          w.generation !== attempt.workspace.generation ||
          w.orderId !== attempt.orderId ||
          (w.state !== "finalizing" && w.state !== "quarantined"))
          return false;
        const order = db.query(`SELECT finalization_result FROM orders WHERE id=? AND finalization_todo_id=? AND finalization_required=1 AND finalization_workspace_root=? AND finalization_workspace_generation=?`).get(attempt.orderId, attempt.todoId, w.rootTodoId, w.generation) as {
          finalization_result: string | null;
        } | null;
        if (!order?.finalization_result)
          return false;
        if (disposition === "quarantined") {
          db.query(`UPDATE todo_workspaces SET state='quarantined',updated_at=? WHERE root_todo_id=?`).run(at, w.rootTodoId);
          return true;
        }
        if ((w.nextTodoId && disposition !== "retained") || w.container || w.pendingImportSha)
          return false;
        db.query(`UPDATE todo_workspaces SET current_todo_id=COALESCE(next_todo_id,current_todo_id),next_todo_id=NULL,state=?,order_id=NULL,updated_at=? WHERE root_todo_id=?`).run(disposition, at, w.rootTodoId);
        return true;
      })();
    },
    releaseDispatchBatch(id, outcomes, brief, at) {
      return writeTx(() => {
        const batch = batchById(id);
        if (!batch ||
          batch.state !== "waiting" ||
          todoById(batch.synthesisTodoId)?.status !== "queued" ||
          outcomes.length !== batch.members.length ||
          new Set(outcomes.map(o => o.ordinal)).size !== outcomes.length)
          return false;
        for (const member of batch.members) {
          const t = todoById(member.currentTodoId);
          const out = outcomes.find(o => o.ordinal === member.ordinal);
          if (!t ||
            !out ||
            out.rootTodoId !== member.rootTodoId ||
            out.currentTodoId !== t.id ||
            out.orderId !== t.orderId ||
            out.status !== t.status ||
            !["done", "failed", "cancelled"].includes(t.status))
            return false;
          const chain = db.query(`WITH RECURSIVE chain(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=? UNION ALL SELECT t.id,t.continuation_of FROM project_todos t JOIN chain c ON t.id=c.continuation_of) SELECT id FROM chain`).all(t.id) as Array<{
            id: number;
          }>;
          if (chain.at(-1)?.id !== member.rootTodoId || JSON.stringify(out.todoIds) !== JSON.stringify(chain.map(c => c.id).reverse()))
            return false;
          if(openConsumer(member.rootTodoId)) return false;
          const ws = workspaceByRoot(member.rootTodoId);
          if (ws && (["reserved", "running", "finalizing", "quarantined"].includes(ws.state) || ws.nextTodoId !== undefined))
            return false;
          for (const c of chain) {
            const row = todoById(c.id)!;
            if (row.orderId) {
              const o = db.query(`SELECT finalization_required,finalization_result,finalization_todo_id FROM orders WHERE id=?`).get(row.orderId) as {
                finalization_required: number;
                finalization_result: string | null;
                finalization_todo_id: number | null;
              } | null;
              if (!o || !o.finalization_required || !o.finalization_result || o.finalization_todo_id !== row.id)
                return false;
            }
            else if (row.status !== "cancelled")
              return false;
            if (db.query(`SELECT 1 FROM orders WHERE finalization_todo_id=? AND finalization_required=1 AND finalization_result IS NULL LIMIT 1`).get(row.id))
              return false;
          }
        }
        db.query(`UPDATE project_todos SET brief=? WHERE id=?`).run(brief, batch.synthesisTodoId);
        db.query(`UPDATE dispatch_batches SET state='released',released_at=?,outcomes_json=? WHERE id=? AND state='waiting'`).run(at, JSON.stringify(outcomes), id);
        return true;
      })();
    },
    dispatchBatchForTodo(todoId) {
      const r = db.query(`SELECT id FROM dispatch_batches WHERE synthesis_todo_id=?1 UNION SELECT batch_id AS id FROM dispatch_batch_members WHERE root_todo_id=?1 OR current_todo_id=?1 LIMIT 1`).get(todoId) as {
        id: number;
      } | null;
      return r ? batchById(r.id) : undefined;
    },
    dispatchBatchById: batchById,
    cancelDispatchBatch(id, parentOrderId, at, queuedChildren = true) {
      return writeTx(() => {
        const b = batchById(id);
        if (!b || b.caller.parentOrderId !== parentOrderId) return { ok: false as const, reason: "batch unavailable for this caller" };
        const synthesis = todoById(b.synthesisTodoId);
        if (b.state !== "cancelled" && (b.state !== "waiting" && b.state !== "released" || synthesis?.status !== "queued" && synthesis?.status !== "cancelled"))
          return { ok: false as const, reason: "synthesis is no longer queued" };
        const runningChildren = b.members.filter(m => todoById(m.currentTodoId)?.status === "running").map(m => m.currentTodoId);
        db.query(`UPDATE project_todos SET status='cancelled',ended_at=? WHERE id=? AND status='queued'`).run(at, b.synthesisTodoId);
        if (queuedChildren) for (const m of b.members) db.query(`UPDATE project_todos SET status='cancelled',ended_at=? WHERE id=? AND status='queued'`).run(at, m.currentTodoId);
        db.query(`UPDATE dispatch_batches SET state='cancelled' WHERE id=? AND state IN ('waiting','released')`).run(id);
        return { ok: true as const, id, children: b.members.map(m => m.rootTodoId), synthesis: b.synthesisTodoId, reused: b.state === "cancelled", runningChildren };
      })();
    },
    listWaitingDispatchBatches(limit, afterId = 0) { return (db.query(`SELECT id FROM dispatch_batches WHERE state='waiting' AND id>? ORDER BY id LIMIT ?`).all(afterId, limit === undefined ? -1 : Math.max(0, Math.floor(limit))) as Array<{ id: number }>).map(r => batchById(r.id)!); },
    dependencyHeldSynthesisIds(limit) { return (db.query(`SELECT synthesis_todo_id AS id FROM dispatch_batches WHERE state='waiting' ORDER BY id LIMIT ?`).all(Math.max(0, Math.floor(limit))) as Array<{
      id: number;
    }>).map(r => r.id); },

    recordOrder(o, opts = {}) {
      // An upsert with the old replace semantics for every column (the SDK session is cleared, as
      // INSERT OR REPLACE did), except the cause: dispatch re-records an order after prepending
      // memory/handoff text, and that must not drop the trace link set at the first record.
      db.query(
        `INSERT INTO orders (id, source, folder, task, chat_id, created_at, cause_msg_id, thread_id, parent_order_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source = excluded.source, folder = excluded.folder, task = excluded.task,
           chat_id = excluded.chat_id, created_at = excluded.created_at,
           sdk_session_id = NULL, sdk_provider = NULL,
           cause_msg_id = COALESCE(excluded.cause_msg_id, cause_msg_id),
           thread_id = COALESCE(excluded.thread_id, thread_id),
           parent_order_id = COALESCE(excluded.parent_order_id, parent_order_id)`,
      ).run(
        o.id, o.source, o.folder, o.task, o.chatId, o.createdAt,
        opts.cause?.msgId ?? null, opts.cause?.threadId ?? null, opts.parentOrderId ?? null,
      );
    },
    recordOutcome(orderId, status, summary, at = Date.now()) {
      db.query(
        `INSERT OR REPLACE INTO outcomes (order_id, status, summary, at) VALUES (?, ?, ?, ?)`,
      ).run(orderId, status, summary, at);
    },
    endInterruptedOrders(prevBootAt) {
      // Count the RETURNING rows, not `.changes`: bun:sqlite's count includes the rows triggers write
      // (the history feed, ADR-0067), so it would no longer be the number of outcomes.
      return db
        .query(
          `INSERT INTO outcomes (order_id, status, summary, at)
           SELECT o.id, 'interrupted', 'no outcome before an engine restart',
                  max(o.created_at, coalesce((SELECT max(e.at) FROM events e WHERE e.order_id = o.id), 0))
           FROM orders o
           WHERE o.created_at < ?1
             AND NOT EXISTS (SELECT 1 FROM outcomes x WHERE x.order_id = o.id)
             AND NOT EXISTS (SELECT 1 FROM events e WHERE e.order_id = o.id AND e.at >= ?1)
           RETURNING order_id`,
        )
        .all(prevBootAt).length;
    },
    getOutcome(orderId) {
      const row = db
        .query(`SELECT status, summary FROM outcomes WHERE order_id = ?`)
        .get(orderId) as { status: string; summary: string } | null;
      return row ?? undefined;
    },
    recordSession(orderId, sdkSessionId, provider) {
      db.query(`UPDATE orders SET sdk_session_id = ?, sdk_provider = ? WHERE id = ?`).run(
        sdkSessionId,
        provider ?? null,
        orderId,
      );
    },
    lastSessionFor(folder, chatId, provider) {
      const row = db
        .query(
          `SELECT sdk_session_id FROM orders
           WHERE folder = ? AND chat_id = ? AND sdk_session_id IS NOT NULL AND sdk_session_id != ''
             AND (?3 IS NULL OR sdk_provider = ?3 OR (sdk_provider IS NULL AND ?3 != 'codex'))
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(folder, chatId, provider ?? null) as { sdk_session_id: string } | null;
      return row?.sdk_session_id ?? undefined;
    },
    lastSessionRow(folder, chatId) {
      const row = db
        .query(
          `SELECT sdk_session_id, sdk_provider FROM orders
           WHERE folder = ? AND chat_id = ? AND sdk_session_id IS NOT NULL AND sdk_session_id != ''
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(folder, chatId) as { sdk_session_id: string; sdk_provider: string | null } | null;
      return row ? { sessionId: row.sdk_session_id, ...(row.sdk_provider ? { provider: row.sdk_provider as Provider } : {}) } : undefined;
    },
    lastDispatchSessionOwner(folder, chatId) {
      const row = db.query(`SELECT id, sdk_session_id, sdk_provider, todo_id FROM orders
        WHERE folder = ? AND chat_id = ? AND sdk_session_id IS NOT NULL AND sdk_session_id != ''
        ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(folder, chatId) as
        { id: string; sdk_session_id: string; sdk_provider: Provider | null; todo_id: number | null } | null;
      return row ? { orderId: row.id, sessionId: row.sdk_session_id,
        todoId: row.todo_id ?? undefined, provider: row.sdk_provider ?? undefined } : undefined;
    },
    lastOrderAt(folder) {
      return (db.query(`SELECT max(created_at) AS at FROM orders WHERE folder = ?`).get(folder) as { at: number | null }).at ?? undefined;
    },
    folderNamed(name) {
      // LIKE finds the candidates (case-insensitive, `%`/`_` escaped); the exact basename is checked here.
      const pattern = `%/${name.replace(/[\\%_]/g, (c) => `\\${c}`)}`;
      const pick = (rows: Array<{ folder: string }>) => rows.map((r) => r.folder).find((f) => f.split("/").pop() === name);
      return (
        pick(db.query(`SELECT folder FROM orders WHERE folder LIKE ? ESCAPE '\\' GROUP BY folder ORDER BY folder LIMIT ?`).all(pattern, FOLDER_CANDIDATES) as Array<{ folder: string }>) ??
        pick(
          db
            .query(`SELECT folder FROM project_todos WHERE status IN ('queued', 'running', 'retry', 'waiting') AND folder LIKE ? ESCAPE '\\' GROUP BY folder ORDER BY folder LIMIT ?`)
            .all(pattern, FOLDER_CANDIDATES) as Array<{ folder: string }>,
        )
      );
    },
    folders() {
      return (db.query(`SELECT DISTINCT folder FROM orders ORDER BY folder`).all() as Array<{ folder: string }>).map(
        (r) => r.folder,
      );
    },
    projectListFacts() {
      return {
        todos: db.query(`SELECT folder, MAX(status IN ('running','queued','waiting')) AS listed,
          MAX(status = 'retry') AS retry FROM project_todos GROUP BY folder`).all() as ProjectListFacts["todos"],
        queue: db.query(`SELECT folder, id, status FROM project_todos WHERE status IN ('queued','running')
          ORDER BY ${TODO_ORDER}`).all() as ProjectListFacts["queue"],
        threads: (db.query("SELECT DISTINCT project FROM threads WHERE project IS NOT NULL").all() as Array<{ project: string }>).map(r => r.project),
      };
    },
    workspaceTasks() {
      return db.query(`SELECT t.project, t.folder, t.id, t.status, t.work_kind AS kind,
        t.created_by AS origin, t.created_at AS createdAt, t.started_at AS startedAt, t.retry_at AS retryAt,
        p.folder IS NOT NULL AS paused,
        CASE WHEN json_valid(m.value) THEN json_extract(m.value, '$.reason') END AS reason
        FROM project_todos t LEFT JOIN todo_paused p ON p.folder = t.folder
        LEFT JOIN meta m ON t.status = 'queued' AND m.key = 'todo-wait:' || t.id
        WHERE t.status IN ('running','waiting','awaiting-acceptance','queued','retry')
        ORDER BY CASE t.status WHEN 'running' THEN 0 WHEN 'waiting' THEN 1 WHEN 'awaiting-acceptance' THEN 2
          WHEN 'queued' THEN 3 ELSE 4 END,
          CASE WHEN t.status = 'queued' THEN t.position END, t.created_at, t.id`).all() as WorkspaceTaskFact[];
    },
    workspaceFacts(projects, decisionLimit, legLimit) {
      if (!projects.length) return [];
      // Bind only the safe query inputs. Each indexed subquery is bounded for
      // one project, even when its neighbours have a large backlog.
      const input = JSON.stringify(projects.map(({ name, folder }) => ({ name, folder })));
      const out: WorkspaceFacts[] = projects.map(() => ({ recent: [], decisions: [], legs: [] }));
      return db.transaction(() => {
        // Select the latest order before testing its source. A customer order
        // or a tie at the newest timestamp must hide all earlier revisions.
        const latest = db.query(`SELECT p.key AS slot, o.id, o.created_at, x.head_sha, x.verification_id
          FROM json_each(?) p CROSS JOIN orders o
          LEFT JOIN outcomes x ON x.order_id = o.id
          WHERE o.rowid = (SELECT rowid FROM orders WHERE folder = json_extract(p.value, '$.folder')
                           ORDER BY created_at DESC LIMIT 1)
            AND o.source = 'neo' AND NOT EXISTS
            (SELECT 1 FROM orders t WHERE t.folder = o.folder AND t.created_at = o.created_at AND t.rowid != o.rowid)`)
          .all(input) as Array<{ slot: number; id: string; created_at: number; head_sha: string | null; verification_id: number | null }>;
        for (const r of latest) out[r.slot]!.latest = { id: r.id, createdAt: r.created_at, headSha: r.head_sha ?? undefined, verificationId: r.verification_id ?? undefined };

        // History is separate from the current revision. Bound the indexed
        // lookback even if a folder has thousands of private or open orders.
        const recent = db.query(`SELECT p.key AS slot, o.created_at AS startedAt, x.at AS endedAt,
            CASE WHEN x.status = 'error' OR (x.status = 'done' AND x.verdict = 'failed') THEN 'failed'
              WHEN x.status = 'stopped' THEN 'cancelled' ELSE x.status END AS status, o.work_kind AS kind, t.id AS todoId
          FROM json_each(?) p CROSS JOIN orders o JOIN outcomes x ON x.order_id = o.id
          LEFT JOIN project_todos t ON t.id = o.todo_id AND t.project = json_extract(p.value, '$.name')
            AND t.folder = o.folder AND t.order_id = o.id AND t.created_by IN ('operator','company')
          WHERE o.rowid IN (SELECT rowid FROM orders WHERE folder = json_extract(p.value, '$.folder')
                            ORDER BY created_at DESC LIMIT 8)
            AND o.source = 'neo' AND (o.todo_id IS NULL OR t.id IS NOT NULL) AND x.at >= o.created_at
            AND x.status IN ('done','error','failed','stopped','cancelled','interrupted')
          ORDER BY p.key, x.at DESC, o.rowid DESC`).all(input) as Array<{
            slot: number; startedAt: number; endedAt: number; status: WorkspaceFacts["recent"][number]["status"];
            kind: string | null; todoId: number | null;
          }>;
        for (const {slot, startedAt, endedAt, status, kind, todoId} of recent) {
          const history = out[slot]!.recent;
          if (history.length < 3) history.push({ status, startedAt, endedAt,
            ...(isWorkKind(kind) ? {kind} : {}), ...(todoId ? {todoId} : {}) });
        }

        const decisions = db.query(`SELECT p.key AS slot, d.* FROM json_each(?) p CROSS JOIN decisions d
          WHERE d.rowid IN (SELECT rowid FROM decisions WHERE status = 'open' AND tainted = 0 AND
            (project = json_extract(p.value, '$.name') OR folder = json_extract(p.value, '$.folder'))
            ORDER BY created_at, rowid LIMIT ?)
          ORDER BY p.key, d.created_at, d.rowid`).all(input, clampPage(decisionLimit)) as Array<DecisionDbRow & { slot: number }>;
        for (const d of decisions) out[d.slot]!.decisions.push(mapDecisionRow(d));

        const legs = db.query(`SELECT p.key AS slot, l.* FROM json_each(?) p CROSS JOIN changeset_legs l
          WHERE l.id IN (SELECT id FROM changeset_legs WHERE project = json_extract(p.value, '$.name')
                         ORDER BY id DESC LIMIT ?)
          ORDER BY p.key, l.id DESC`).all(input, clampPage(legLimit)) as Array<Record<string, unknown> & { slot: number }>;
        for (const l of legs) out[l.slot]!.legs.push(mapLeg(l));
        return out;
      })();
    },
    listRecent(limit = 20) {
      const rows = db
        .query(
          `SELECT id, source, folder, task, chat_id, created_at
           FROM orders ORDER BY created_at DESC LIMIT ?`,
        )
        .all(limit) as StoredOrderIdentity[];
      return rows.map(orderIdentity);
    },
    orderById(id) {
      const row=db.query(`SELECT id, source, folder, task, chat_id, created_at FROM orders WHERE id=?`).get(id) as StoredOrderIdentity|null;
      return row?orderIdentity(row):undefined;
    },
    hasOrderForTodo(todoId) {
      return db.query("SELECT 1 FROM orders WHERE todo_id = ? LIMIT 1").get(todoId) !== null;
    },
    recordAutoApproval(orderId, reason) {
      db.query(`INSERT INTO auto_approvals (order_id, reason, at) VALUES (?, ?, ?)`).run(orderId, reason, Date.now());
    },
    autoApprovalsFor(orderId) {
      return (
        db.query(`SELECT reason FROM auto_approvals WHERE order_id = ? ORDER BY at, rowid`).all(orderId) as Array<{ reason: string }>
      ).map((r) => r.reason);
    },
    recordMessage(chatId, role, content) {
      insertMessage({ chatId, role: role as NewMessage["role"], content, at: Date.now() });
    },
    insertMessage,
    messagesInThread(threadId, opts) {
      const rows = (
        opts.before === undefined
          ? db.query(`${MESSAGE_COLS} WHERE thread_id = ? ORDER BY id DESC LIMIT ?`).all(threadId, opts.limit)
          : db.query(SQL_THREAD_PAGE_BEFORE).all(threadId, opts.before, opts.limit)
      ) as MessageDbRow[];
      return rows.map(mapMessageRow);
    },
    messageById(id) {
      const r = db.query(`${MESSAGE_COLS} WHERE id = ?`).get(id) as MessageDbRow | null;
      return r ? mapMessageRow(r) : undefined;
    },
    messageByChannel(chatId, channelMsgId) {
      const r = db
        .query(`${MESSAGE_COLS} WHERE chat_id = ? AND channel_msg_id = ? ORDER BY id DESC LIMIT 1`)
        .get(chatId, channelMsgId) as MessageDbRow | null;
      return r ? mapMessageRow(r) : undefined;
    },
    setChannelMsg(msgId, chatId, channelMsgId) {
      const onRow = db.query(`UPDATE messages SET channel_msg_id = ? WHERE id = ? AND chat_id = ?`).run(channelMsgId, msgId, chatId);
      if (onRow.changes > 0) return;
      // Posted to another chat: bind through the route table, keyed by that chat. An empty session
      // marks a binding, not a route; an existing route keeps its project and gains the ids.
      writeRoute(() => {
        db.query(
          `INSERT INTO message_routes (chat_id, message_id, session_id, folder, project, at, msg_id, thread_id)
           SELECT ?, ?, '', '', '', ?, id, thread_id FROM messages WHERE id = ?
           ON CONFLICT(chat_id, message_id) DO UPDATE SET msg_id = excluded.msg_id, thread_id = excluded.thread_id`,
        ).run(chatId, channelMsgId, Date.now(), msgId);
      });
    },
    setMessageThread(msgId, threadId) {
      db.query(`UPDATE messages SET thread_id = ? WHERE id = ?`).run(threadId, msgId);
    },
    insertThread(t) {
      db.query(
        `INSERT INTO threads (id, origin, project, folder, title, state, created_at, updated_at, last_msg_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(t.id, t.origin, t.project ?? null, t.folder ?? null, t.title, t.state, t.createdAt, t.createdAt, t.id);
    },
    threadById(id) {
      const r = db.query(`SELECT * FROM threads WHERE id = ?`).get(id) as ThreadDbRow | null;
      return r ? mapThreadRow(r) : undefined;
    },
    setThreadState(id, state, at) {
      db.query(`UPDATE threads SET state = ?, updated_at = ? WHERE id = ?`).run(state, at, id);
    },
    touchThread(id, lastMsgId, at, learn) {
      // SET expressions read the row as it was: `project IS NULL` is the pre-update value, so the
      // folder moves with the project only when the project is filled here.
      db.query(
        `UPDATE threads SET last_msg_id = ?1, updated_at = ?2,
           folder = CASE WHEN project IS NULL AND ?4 IS NOT NULL THEN ?5 ELSE folder END,
           project = COALESCE(project, ?4)
         WHERE id = ?3`,
      ).run(lastMsgId, at, id, learn?.project ?? null, learn?.folder ?? null);
    },
    threadFacts(id) {
      const f = db
        .query(
          `SELECT
             (SELECT count(*) FROM decisions WHERE thread_id = ?1 AND status = 'open') AS open_decisions,
             (SELECT count(*) FROM project_todos WHERE thread_id = ?1 AND status IN ('queued', 'running', 'retry', 'waiting')) AS active_todos,
             (SELECT closed_by_operator FROM threads WHERE id = ?1) AS closed`,
        )
        .get(id) as { open_decisions: number; active_todos: number; closed: number | null };
      // The newest end among this thread's orders (their outcome) and todos. An order outcome is
      // 'done', 'error' or 'stopped'; a todo ends 'done', 'failed' or 'cancelled'. A cancel and the
      // operator's own stop (ADR-0167) are not failures, and they do end what failed before them.
      // 'interrupted' (a restart cut it off, ADR-0054) is bookkeeping, not a result: it is skipped.
      const end = db
        .query(
          `SELECT ok FROM (
             SELECT o.at AS at, o.status IN ('done','stopped') AS ok FROM outcomes o JOIN orders ord ON ord.id = o.order_id
             WHERE ord.thread_id = ?1 AND o.status != 'interrupted'
             UNION ALL
             SELECT ended_at AS at, (status != 'failed' OR failure IS 'stopped_by_operator') AS ok FROM project_todos
             WHERE thread_id = ?1 AND status IN ('done', 'failed', 'cancelled') AND ended_at IS NOT NULL
           ) ORDER BY at DESC LIMIT 1`,
        )
        .get(id) as { ok: number } | null;
      return {
        openDecisions: f.open_decisions,
        activeTodos: f.active_todos,
        ...(end ? { lastEnd: end.ok ? ("ok" as const) : ("failed" as const) } : {}),
        closedByOperator: f.closed === 1,
      };
    },
    decisionSettleFacts(threadId) {
      const none = { open: [], asked: [], planOf: {}, parked: [] };
      // Most lines join a thread with nothing open: answer from the one indexed probe.
      if (!db.query(`SELECT 1 FROM decisions WHERE thread_id = ? AND status = 'open' LIMIT 1`).get(threadId)) return none;
      const decisions = db.query(`SELECT ${SETTLE_COLS} FROM decisions WHERE thread_id = ?`).all(threadId) as SettleDbRow[];
      const asked = decisions.map((d) => ({ id: d.id, question: d.question, createdAt: d.created_at }));
      const own = settleFactsOf(decisions.filter((d) => d.status === "open"));
      return { ...own, asked };
    },
    decisionSettleFactsByIds(ids) {
      if (ids.length === 0) return { open: [], asked: [], planOf: {}, parked: [] };
      const rows = db.query(`SELECT ${SETTLE_COLS} FROM decisions WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as SettleDbRow[];
      const open = rows.filter((d) => d.status === "open");
      return { ...settleFactsOf(open), asked: open.map((d) => ({ id: d.id, question: d.question, createdAt: d.created_at })) };
    },
    closeThread(threadId, reason, at) {
      const closedIds: string[] = [];
      const result = writeTx(() => {
        const t = db.query(`SELECT closed_by_operator FROM threads WHERE id = ?`).get(threadId) as { closed_by_operator: number | null } | null;
        if (!t) return { closed: false, missing: true, decisions: 0, todosCancelled: [], stillActive: [] };
        const stillActive = (db.query(`SELECT id FROM project_todos WHERE thread_id = ? AND status IN ('queued', 'running', 'retry') ORDER BY id`).all(threadId) as Array<{ id: number }>).map((r) => r.id);
        if (t.closed_by_operator === 1) return { closed: false, decisions: 0, todosCancelled: [], stillActive };
        const open = (db.query(`SELECT id FROM decisions WHERE thread_id = ? AND status = 'open'`).all(threadId) as Array<{ id: string }>).map((r) => r.id);
        const todosCancelled: number[] = [];
        for (const id of open) {
          for (const r of db.query(`SELECT id FROM project_todos WHERE status = 'waiting' AND waiting_on = ?`).all(id) as Array<{ id: number }>) todosCancelled.push(r.id);
          db.query(`UPDATE project_todos SET status = 'cancelled', ended_at = ?, result = ?, waiting_on = NULL WHERE status = 'waiting' AND waiting_on = ?`).run(at, reason, id);
          db.query(`UPDATE decisions SET status = 'dismissed', answer = ?, answered_at = ?, answered_via = 'engine', answered_by = NULL WHERE id = ? AND status = 'open'`).run(reason, at, id);
        }
        db.query(`UPDATE threads SET closed_by_operator = 1 WHERE id = ?`).run(threadId);
        closedIds.push(...open);
        return { closed: true, decisions: open.length, todosCancelled: todosCancelled.sort((a, b) => a - b), stillActive };
      })();
      // After the commit, so a listener sees the closed row: a waiting approval is released, the cards update.
      for (const id of closedIds) noteClosed(id);
      return result;
    },
    reopenThread(threadId) {
      db.query(`UPDATE threads SET closed_by_operator = 0 WHERE id = ? AND closed_by_operator = 1`).run(threadId);
    },
    routeCause(chatId, messageId) {
      const r = db
        .query(`SELECT msg_id, thread_id FROM message_routes WHERE chat_id = ? AND message_id = ?`)
        .get(chatId, messageId) as { msg_id: number | null; thread_id: number | null } | null;
      return r && r.msg_id !== null && r.thread_id !== null ? { msgId: r.msg_id, threadId: r.thread_id } : undefined;
    },
    newestTodoInThread(threadId, folder) {
      const r = db.query(`SELECT * FROM project_todos WHERE thread_id = ? AND folder = ? ORDER BY id DESC LIMIT 1`).get(threadId, folder) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    threadArtifacts(threadId, limit) {
      const orders = db
        .query(
          `SELECT ord.id AS id, ord.folder AS folder, ord.created_at AS created_at,
                  (SELECT o.status FROM outcomes o WHERE o.order_id = ord.id ORDER BY o.at DESC LIMIT 1) AS status
           FROM orders ord WHERE ord.thread_id = ? ORDER BY ord.created_at ASC, ord.rowid ASC LIMIT ?`,
        )
        .all(threadId, limit) as Array<{ id: string; folder: string; created_at: number; status: string | null }>;
      const todos = db.query(`SELECT * FROM project_todos WHERE thread_id = ? ORDER BY id ASC LIMIT ?`).all(threadId, limit) as TodoDbRow[];
      const decisions = db
        .query(`SELECT * FROM decisions WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`)
        .all(threadId, limit) as DecisionDbRow[];
      const n = db.query(`SELECT count(*) AS n FROM tool_actions WHERE thread_id = ?`).get(threadId) as { n: number };
      return {
        orders: orders.map((r) => ({ id: r.id, folder: r.folder, createdAt: r.created_at, ...(r.status ? { status: r.status } : {}) })),
        todos: todos.map(mapTodoRow),
        decisions: decisions.map(mapDecisionRow),
        toolActions: n.n,
      };
    },
    recordToolAction(a) {
      db.query(
        `INSERT INTO tool_actions (order_id, msg_id, thread_id, folder, tool, label, verdict, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(a.orderId, a.cause?.msgId ?? null, a.cause?.threadId ?? null, a.folder ?? null, a.tool, a.label, a.verdict, a.at ?? Date.now());
      // Amortised retention like events: one cheap DELETE by id every TOOL_ACTIONS_PRUNE_INTERVAL inserts.
      if (++toolActionInserts % TOOL_ACTIONS_PRUNE_INTERVAL === 0) {
        db.query(`DELETE FROM tool_actions WHERE id <= (SELECT id FROM tool_actions ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(
          toolActionsKeep,
        );
      }
    },
    toolUsage({ since }) {
      const rows = db
        .query(
          `SELECT ta.tool AS tool, ta.label AS label, json_group_array(DISTINCT ta.order_id) AS ids
             FROM tool_actions ta JOIN outcomes o ON o.order_id = ta.order_id
            WHERE ta.at >= ? AND o.status = 'done' AND ta.verdict IN ('allow', 'auto')
              AND (ta.tool IN ('Bash', 'Skill') OR ta.tool LIKE 'mcp\\_\\_%' ESCAPE '\\')
            GROUP BY ta.tool, ta.label`,
        )
        .all(since) as Array<{ tool: string; label: string; ids: string }>;
      return rows.map((r) => ({ tool: r.tool, label: r.label, orderIds: JSON.parse(r.ids) as string[] }));
    },
    relayLatencies({ since }) {
      return db
        .query(
          `SELECT json_extract(data, '$.card') AS card, json_extract(data, '$.ms') AS ms FROM events
            WHERE kind = 'tool_api' AND at >= ? AND json_extract(data, '$.refused') IS NULL
              AND json_extract(data, '$.error') IS NULL AND json_extract(data, '$.status') > 0
              AND typeof(json_extract(data, '$.ms')) IN ('integer', 'real') AND typeof(json_extract(data, '$.card')) = 'text'`,
        )
        .all(since) as Array<{ card: string; ms: number }>;
    },
    planByPath(folder, path) {
      const r = db.query(`SELECT * FROM plans WHERE folder = ? AND path = ?`).get(folder, path) as PlanDbRow | null;
      return r ? mapPlanRow(r) : undefined;
    },
    planById(id) {
      const r = db.query(`SELECT * FROM plans WHERE id = ?`).get(id) as PlanDbRow | null;
      return r ? mapPlanRow(r) : undefined;
    },
    plansForAuthor(folder, orderId) {
      return (db.query("SELECT * FROM plans WHERE folder = ? AND order_id = ? ORDER BY id")
        .all(folder, orderId) as PlanDbRow[]).map(mapPlanRow);
    },
    pendingPlanExecutions(afterId) {
      return (db.query(`SELECT p.* FROM plans p
        JOIN orders o ON o.id = p.order_id
        JOIN outcomes x ON x.order_id = o.id
        JOIN project_todos t ON t.id = o.todo_id AND t.order_id = o.id
        WHERE p.id > ? AND p.status IN ('draft', 'sent') AND p.held_at IS NULL
          AND t.status = 'done' AND x.verdict IN ('ready', 'blocked', 'failed')
        ORDER BY p.id LIMIT ?`).all(afterId, PAGE_MAX) as PlanDbRow[]).map(mapPlanRow);
    },
    planByCard(decisionId) {
      const r = db.query(`SELECT * FROM plans WHERE decision_id = ? ORDER BY id DESC LIMIT 1`).get(decisionId) as PlanDbRow | null;
      return r ? mapPlanRow(r) : undefined;
    },
    planCardIds(ids) {
      const out = new Set<string>();
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        for (const r of db.query(`SELECT decision_id FROM plans WHERE decision_id IN (${part.map(() => "?").join(",")})`).all(...part) as Array<{ decision_id: string }>) out.add(r.decision_id);
      }
      return out;
    },
    markPlanDoneByCard(decisionId, evidence, at = Date.now()) {
      const row = db
        .query(`UPDATE plans SET status = 'done', updated_at = ? WHERE decision_id = ? AND status IN ('draft', 'sent', 'approved') RETURNING id, folder, project`)
        .get(at, decisionId) as { id: number; folder: string; project: string } | null;
      if (!row) return undefined;
      db.query(`INSERT INTO events (kind, at, folder, data) VALUES ('plan_done_by_evidence', ?, ?, ?)`).run(
        at,
        row.folder,
        JSON.stringify({ project: row.project, planId: row.id, decisionId, evidence }),
      );
      return row.id;
    },
    upsertPlan(p) {
      const now = Date.now();
      db.query(
        `INSERT INTO plans (project, folder, path, title, sha256, status, steps_total, steps_done, thread_id, order_id, todo_id, decision_id, created_at, updated_at, sent_at, sent_sha256, gate, held_at, done_sha, card_chat_id, card_message_id, version, source, exact_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (folder, path) DO UPDATE SET
           project = excluded.project, title = excluded.title, sha256 = excluded.sha256, status = excluded.status,
           steps_total = excluded.steps_total, steps_done = excluded.steps_done, thread_id = excluded.thread_id,
           order_id = excluded.order_id, todo_id = excluded.todo_id, decision_id = excluded.decision_id,
           updated_at = excluded.updated_at, sent_at = excluded.sent_at, sent_sha256 = excluded.sent_sha256,
           gate = excluded.gate, held_at = excluded.held_at, done_sha = excluded.done_sha,
           card_chat_id = excluded.card_chat_id, card_message_id = excluded.card_message_id,
           source = excluded.source, exact_sha256 = excluded.exact_sha256,
           version = COALESCE(?, plans.version)`,
      ).run(
        p.project, p.folder, p.path, p.title, p.sha256, p.status, p.stepsTotal, p.stepsDone,
        p.threadId ?? null, p.orderId ?? null, p.todoId ?? null, p.decisionId ?? null,
        p.createdAt ?? now, now, p.sentAt ?? null, p.sentSha256 ?? null, p.gate ?? null, p.heldAt ?? null, p.doneSha ?? null,
        p.cardChatId ?? null, p.cardMessageId ?? null,
        p.version ?? 0, p.source ?? null, p.exactSha256 ?? null, p.version ?? null,
      );
      return mapPlanRow(db.query(`SELECT * FROM plans WHERE folder = ? AND path = ?`).get(p.folder, p.path) as PlanDbRow);
    },
    todoForPlan(planId) {
      const r = db.query(`SELECT * FROM project_todos WHERE plan_id = ? ORDER BY id DESC LIMIT 1`).get(planId) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    openPlans(project, limit) {
      const rows = db
        .query(`SELECT * FROM plans WHERE project = ? AND status IN ('draft', 'sent', 'approved', 'executing') ORDER BY updated_at DESC, id DESC LIMIT ?`)
        .all(project, clampPage(limit)) as PlanDbRow[];
      return rows.map(mapPlanRow);
    },
    listPlans(project, limit = 50) {
      const n = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = (
        project === undefined
          ? db.query(`SELECT * FROM plans ORDER BY updated_at DESC, id DESC LIMIT ?`).all(n)
          : db.query(`SELECT * FROM plans WHERE project = ? ORDER BY updated_at DESC, id DESC LIMIT ?`).all(project, n)
      ) as PlanDbRow[];
      return rows.map(mapPlanRow);
    },
    plansInThread(threadId, limit) {
      const rows = db.query(`SELECT * FROM plans WHERE thread_id = ? ORDER BY id LIMIT ?`).all(threadId, clampPage(limit)) as PlanDbRow[];
      return rows.map(mapPlanRow);
    },
    listThreads(f, page) {
      const limit = clampPage(page.limit);
      const q = threadListQuery(f, parseThreadCursor(page.before), limit);
      let rows: ThreadListDbRow[];
      try {
        rows = db.query(q.sql).all(...q.params) as ThreadListDbRow[];
      } catch {
        return { rows: [] }; // an FTS5 query it cannot read (q) — no rows, never a throw
      }
      const out = rows.slice(0, limit).map(mapThreadListRow);
      const last = out.at(-1);
      return { rows: out, ...(rows.length > limit && last ? { next: `${last.updatedAt}.${last.id}` } : {}) };
    },
    threadsByState(state, f) {
      const where = ["state = ?"];
      const params: Array<string | number> = [state];
      if (f.since !== undefined) (where.push("updated_at >= ?"), params.push(f.since));
      if (f.until !== undefined) (where.push("updated_at <= ?"), params.push(f.until));
      params.push(clampPage(f.limit));
      return (db.query(`SELECT * FROM threads WHERE ${where.join(" AND ")} ORDER BY updated_at ASC, id ASC LIMIT ?`).all(...params) as ThreadDbRow[]).map(mapThreadRow);
    },
    threadListRow(id) {
      const q = threadListQuery({}, undefined, 1, id);
      const row = db.query(q.sql).get(...q.params) as ThreadListDbRow | null;
      return row ? mapThreadListRow(row) : undefined;
    },
    attentionRows(project, source) {
      return (db.query(`SELECT * FROM attention_items WHERE project = ? AND source = ?`).all(project, source) as AttentionDbRow[]).map(mapAttentionRow);
    },
    attentionByKey(project, source, kind, key) {
      const r = db.query(`SELECT * FROM attention_items WHERE project = ? AND source = ? AND kind = ? AND key = ?`)
        .get(project, source, kind, key) as AttentionDbRow | null;
      return r ? mapAttentionRow(r) : undefined;
    },
    attentionById(id) {
      const r = db.query(`SELECT * FROM attention_items WHERE id = ?`).get(id) as AttentionDbRow | null;
      return r ? mapAttentionRow(r) : undefined;
    },
    insertAttention(d, at) {
      const r = db
        .query(
          `INSERT INTO attention_items (project, folder, source, kind, key, title, detail, url, severity, first_seen, last_seen, from_project, cause_msg_id, from_session, facts)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(d.project, d.folder, d.source, d.kind, d.key, d.title, d.detail ?? null, d.url ?? null, d.severity, at, at, d.fromProject ?? null, d.causeMsgId ?? null, d.fromSession ?? null, d.facts ? JSON.stringify(d.facts) : null) as { id: number };
      return r.id;
    },
    updateAttention(id, patch) {
      const cols: Record<keyof AttentionPatch, string> = {
        folder: "folder", title: "title", detail: "detail", url: "url", severity: "severity", lastSeen: "last_seen", facts: "facts",
        resolvedAt: "resolved_at", snoozedUntil: "snoozed_until", todoId: "todo_id", dismissed: "dismissed",
        resolution: "resolution", ackedAt: "acked_at", kind: "kind", answer: "answer", deliveredAt: "delivered_at",
      };
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      for (const [k, v] of Object.entries(patch) as Array<[keyof AttentionPatch, AttentionPatch[keyof AttentionPatch]]>) {
        if (v === undefined) continue;
        sets.push(`${cols[k]} = ?`);
        params.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
      }
      if (sets.length) db.query(`UPDATE attention_items SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
    },
    allOpenAttention(now) {
      return (
        db
          .query(
            `SELECT * FROM attention_items WHERE resolved_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ?)
             ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, last_seen DESC, id DESC`,
          )
          .all(now) as AttentionDbRow[]
      ).map(mapAttentionRow);
    },
    attentionProjects(source) {
      return (
        db.query(`SELECT DISTINCT project FROM attention_items WHERE source = ? AND (resolved_at IS NULL OR dismissed = 1)`).all(source) as Array<{ project: string }>
      ).map((r) => r.project);
    },
    getMeta(key, opts) {
      const r = db.query(`SELECT value, updated_at FROM meta WHERE key = ?`).get(key) as { value: string; updated_at: number } | null;
      if (!r) return undefined;
      try {
        return { value: JSON.parse(r.value) as unknown, updatedAt: r.updated_at };
      } catch {
        if (opts?.strict) throw Error("Invalid ledger metadata");
        return undefined; // unreadable: as if never written
      }
    },
    hasMetaWithPrefix(prefix) {
      return db.query("SELECT 1 FROM meta WHERE key >= ? AND key < ? LIMIT 1").get(prefix, prefix + "\uffff") !== null;
    },
    listMetaWithPrefix(prefix, limit) {
      const rows = db.query("SELECT value FROM meta WHERE key >= ? AND key < ? ORDER BY key LIMIT ?")
        .all(prefix, prefix + "\uffff", clampPage(limit)) as Array<{ value: string }>;
      return rows.flatMap(row => {
        try { return [JSON.parse(row.value) as unknown]; }
        catch { return []; }
      });
    },
    setMeta(key, value, at) {
      db.query(`INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, JSON.stringify(value), at);
    },
    deleteMeta(key) {
      db.query(`DELETE FROM meta WHERE key = ?`).run(key);
    },
    setPin(ref, state, at) {
      if (state === null) db.query(`DELETE FROM pins WHERE ref = ?`).run(ref);
      else db.query(`INSERT INTO pins (ref, state, at) VALUES (?, ?, ?) ON CONFLICT(ref) DO UPDATE SET state = excluded.state, at = excluded.at`).run(ref, state, at);
    },
    listPins() {
      return db.query(`SELECT ref, state, at FROM pins ORDER BY at DESC, ref`).all() as PinRow[];
    },
    recordBoot(b) {
      writeTx(() => {
        db.query(`INSERT OR REPLACE INTO engine_boots (at, head_sha, branch, sdk_version, config_hash) VALUES (?, ?, ?, ?, ?)`).run(
          b.at, b.headSha, b.branch, b.sdkVersion ?? null, b.configHash ?? null,
        );
        db.query(`DELETE FROM engine_boots WHERE at NOT IN (SELECT at FROM engine_boots ORDER BY at DESC LIMIT 100)`).run();
      })();
    },
    lastBoot() {
      const r = db.query(`SELECT * FROM engine_boots ORDER BY at DESC LIMIT 1`).get() as
        | { at: number; head_sha: string; branch: string; sdk_version: string | null; config_hash: string | null }
        | null;
      return r ? { at: r.at, headSha: r.head_sha, branch: r.branch, ...(r.sdk_version ? { sdkVersion: r.sdk_version } : {}), ...(r.config_hash ? { configHash: r.config_hash } : {}) } : undefined;
    },
    notesFrom(fromProject, resolvedSince, limit) {
      return (
        db
          .query(
            `SELECT * FROM attention_items WHERE from_project = ? AND source = 'note' AND (resolved_at IS NULL OR resolved_at >= ?)
             ORDER BY resolved_at IS NOT NULL, last_seen DESC, id DESC LIMIT ?`,
          )
          .all(fromProject, resolvedSince, clampPage(limit)) as AttentionDbRow[]
      ).map(mapAttentionRow);
    },
    relinkAttentionTodo(from, to) {
      db.query(`UPDATE attention_items SET todo_id = ? WHERE todo_id = ?`).run(to, from);
    },
    attentionByTodo(todoId) {
      return (db.query(`SELECT * FROM attention_items WHERE todo_id = ?`).all(todoId) as AttentionDbRow[]).map(mapAttentionRow);
    },
    noteCounts(fromProject, project, since) {
      const r = db
        .query(
          `SELECT
             (SELECT count(*) FROM attention_items WHERE from_project = ?1 AND source = 'note' AND first_seen >= ?3) AS sent,
             (SELECT count(*) FROM attention_items WHERE from_project = ?1 AND source = 'note' AND project = ?2 AND resolved_at IS NULL) AS open`,
        )
        .get(fromProject, project, since) as { sent: number; open: number };
      return { sentSince: r.sent, openToTarget: r.open };
    },
    questionCounts(f) {
      const where = ["source = 'note'", "kind = 'note_question'"];
      const params: Array<string | number> = [];
      if (f.fromOrder !== undefined) {
        where.push(`key LIKE ? ESCAPE '\\'`);
        params.push(`%:q-${f.fromOrder.replace(/[\\%_]/g, (c) => `\\${c}`)}-%`);
      }
      if (f.pair) (where.push("from_project = ?", "project = ?"), params.push(f.pair.from, f.pair.to));
      const r = db
        .query(
          `SELECT coalesce(sum(first_seen >= ?), 0) AS total, coalesce(sum(resolved_at IS NULL), 0) AS open
           FROM attention_items WHERE ${where.join(" AND ")}`,
        )
        .get(f.since, ...params) as { total: number; open: number };
      return { total: r.total, open: r.open };
    },
    heldLive(f) {
      return (
        db
          .query(
            `SELECT * FROM attention_items WHERE source = 'note' AND delivered_at IS NULL AND (
               (from_project = 'main' AND kind IN ('note_fyi', 'note_request') AND resolved_at IS NULL AND folder = ?1)
               OR (kind = 'note_question' AND from_project = ?2 AND resolved_at IS NOT NULL AND dismissed = 0
                   AND json_extract(resolution, '$.how') IN ('answered', 'not_needed'))
             ) ORDER BY id`,
          )
          .all(f.folder, f.project) as AttentionDbRow[]
      ).map(mapAttentionRow);
    },
    markNotesDelivered(ids, at) {
      return writeTx(() => {
        const done: number[] = [];
        const q = db.query(`UPDATE attention_items SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL`);
        for (const id of ids) if (q.run(at, id).changes > 0) done.push(id);
        return done;
      })();
    },
    openQuestions() {
      return (
        db.query(`SELECT * FROM attention_items WHERE source = 'note' AND kind = 'note_question' AND resolved_at IS NULL ORDER BY id`).all() as AttentionDbRow[]
      ).map(mapAttentionRow);
    },
    heldAnswers(before) {
      return (
        db
          .query(
            `SELECT * FROM attention_items WHERE source = 'note' AND kind = 'note_question' AND delivered_at IS NULL
               AND resolved_at IS NOT NULL AND resolved_at < ? ORDER BY id`,
          )
          .all(before) as AttentionDbRow[]
      ).map(mapAttentionRow);
    },
    pruneAttention(source, before) {
      // Even a DELETE that affects zero rows has to acquire SQLite's writer
      // lock. A heartbeat can usually finish this check as a reader.
      if (!db.query(`SELECT 1 FROM attention_items WHERE source = ? AND resolved_at < ? AND dismissed = 0 LIMIT 1`).get(source, before)) return;
      db.query(`DELETE FROM attention_items WHERE source = ? AND resolved_at < ? AND dismissed = 0`).run(source, before);
    },
    listOpenAttention(f) {
      const where = ["resolved_at IS NULL", "(snoozed_until IS NULL OR snoozed_until <= ?)"];
      const params: Array<string | number> = [f.now];
      if (f.project !== undefined) (where.push("project = ?"), params.push(f.project));
      params.push(clampPage(f.limit ?? PAGE_MAX));
      const rows = db
        .query(
          `SELECT * FROM attention_items WHERE ${where.join(" AND ")}
           ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, last_seen DESC, id DESC LIMIT ?`,
        )
        .all(...params) as AttentionDbRow[];
      return rows.map(mapAttentionRow);
    },
    threadProjects(limit, state) {
      return db
        .query(`SELECT project, count(*) AS threads FROM threads WHERE project IS NOT NULL ${state ? "AND state = ?" : ""} GROUP BY project ORDER BY max(updated_at) DESC LIMIT ?`)
        .all(...(state ? [state] : []), clampPage(limit)) as Array<{ project: string; threads: number }>;
    },
    searchMessages(q, f) {
      const where = ["messages_fts MATCH ?"];
      const params: Array<string | number> = [safeFtsQuery(q)];
      if (f.project !== undefined) {
        where.push("m.project = ?");
        params.push(f.project);
      }
      if (f.before !== undefined) {
        where.push("messages_fts.rowid < ?");
        params.push(f.before);
      }
      params.push(clampPage(f.limit));
      params.unshift(SNIPPET_OPEN, SNIPPET_CLOSE); // the snippet() markers bind first (SELECT list)
      try {
        const rows = db
          .query(
            `SELECT m.id, m.thread_id, m.project, m.at, m.role, m.kind, snippet(messages_fts, 0, ?, ?, '…', 12) AS snippet
             FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
             WHERE ${where.join(" AND ")} ORDER BY messages_fts.rowid DESC LIMIT ?`,
          )
          .all(...params) as Array<{ id: number; thread_id: number | null; project: string | null; at: number; role: string; kind: string; snippet: string }>;
        return rows.map((r) => ({
          id: r.id,
          ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
          ...(r.project !== null ? { project: r.project } : {}),
          at: r.at,
          role: r.role,
          kind: r.kind as MessageKind,
          snippet: r.snippet,
        }));
      } catch {
        return [];
      }
    },
    _explain(query) {
      if (query === "historyFeed") {
        return (db.query(`EXPLAIN QUERY PLAN ${SQL_HISTORY_FEED}`).all(0, 1) as Array<{ detail: string }>).map((r) => r.detail).join("\n");
      }
      if (query !== "messagesInThread") {
        const f: ThreadFilter = query === "threadsByProject" ? { project: "p" } : query === "threadsByState" ? { state: "open" } : {};
        const q = threadListQuery(f, undefined, 10);
        return (db.query(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as Array<{ detail: string }>).map((r) => r.detail).join("\n");
      }
      const sql = { messagesInThread: SQL_THREAD_PAGE_BEFORE }[query];
      const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(0, 0, 1) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join("\n");
    },
    historyFeed(afterId, limit) {
      const rows = db.query(SQL_HISTORY_FEED).all(afterId, clampHistoryPage(limit)) as Array<{ id: number; tbl: string; key: string; op: string; at: number }>;
      return rows.map((r) => ({ id: r.id, tbl: r.tbl as HistoryTable, key: String(r.key), op: r.op === "d" ? "d" : "u", at: r.at }));
    },
    historyFeedBounds() {
      const r = db.query(`SELECT min(id) AS oldest FROM history_feed`).get() as { oldest: number | null };
      // AUTOINCREMENT keeps the newest id ever given in sqlite_sequence, also after a prune empties the table.
      const seq = db.query(`SELECT seq FROM sqlite_sequence WHERE name = 'history_feed'`).get() as { seq: number } | null;
      return { ...(r.oldest !== null ? { oldest: r.oldest } : {}), newest: seq?.seq ?? 0 };
    },
    pruneHistoryFeed(keep) {
      if (!Number.isInteger(keep) || keep < 0) return 0;
      // The ID range is an inexpensive upper bound. Account for gaps before
      // seeking a writer lock. Select the actual cutoff inside the DELETE so
      // a concurrent prune or append cannot invalidate a saved row boundary.
      const { oldest, newest } = ledger.historyFeedBounds();
      if (oldest === undefined || newest - oldest < keep) return 0;
      const { n } = db.query(`SELECT count(*) AS n FROM history_feed`).get() as { n: number };
      if (n <= keep) return 0;
      return db.query(`DELETE FROM history_feed WHERE id <= (SELECT id FROM history_feed ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(keep).changes;
    },
    historyRows(table, keys) {
      const spec = HISTORY_SOURCES[table];
      const typed = spec.intKey ? keys.filter((k) => /^\d+$/.test(k)).map(Number) : keys;
      if (typed.length === 0) return [];
      const rows = db
        .query(`${spec.select} WHERE ${spec.where ? `(${spec.where}) AND ` : ""}${spec.key} IN (SELECT value FROM json_each(?)) ORDER BY ${spec.key}`)
        .all(JSON.stringify(typed)) as unknown[];
      return rows.map((r) => spec.map(r)) as Array<{ key: string; row: HistoryRowMap[typeof table] }>;
    },
    historyScan(table, afterKey, limit) {
      const spec = HISTORY_SOURCES[table];
      const where = spec.where ? [`(${spec.where})`] : [];
      const params: Array<string | number> = [];
      if (afterKey !== undefined) {
        if (spec.intKey && !/^-?\d+$/.test(afterKey)) return [];
        where.push(`${spec.key} > ?`);
        params.push(spec.intKey ? Number(afterKey) : afterKey);
      }
      params.push(clampHistoryPage(limit));
      const rows = db
        .query(`${spec.select} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${spec.key} LIMIT ?`)
        .all(...params) as unknown[];
      return rows.map((r) => spec.map(r)) as Array<{ key: string; row: HistoryRowMap[typeof table] }>;
    },
    historyFolderOrders(folder, from, to, limit) {
      return (
        db.query(`SELECT id FROM orders WHERE folder = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at, id LIMIT ?`)
          .all(folder, from, to, limit) as Array<{ id: string }>
      ).map((r) => r.id);
    },
    historyLineage(orderIds, opts) {
      const out = new Map<string, OrderLineage>();
      const ids = [...new Set(orderIds)];
      if (ids.length === 0) return out;
      const maxDepth = Number.isFinite(opts.maxDepth) ? Math.max(0, Math.floor(opts.maxDepth)) : 0;
      const rows = db
        .query(
          `WITH RECURSIVE chain(start, id, depth) AS (
             SELECT value, value, 0 FROM json_each(?1)
             UNION ALL
             SELECT c.start, o.parent_order_id, c.depth + 1 FROM chain c JOIN orders o ON o.id = c.id
             WHERE o.parent_order_id IS NOT NULL AND c.depth < ?2
           )
           SELECT c.start AS start, c.id AS id, o.id IS NOT NULL AS found, o.chat_id AS chat_id, o.source AS source,
                  o.thread_id AS thread_id, o.parent_order_id AS parent_order_id, t.origin AS origin
           FROM chain c LEFT JOIN orders o ON o.id = c.id LEFT JOIN threads t ON t.id = o.thread_id
           ORDER BY c.start, c.depth`,
        )
        .all(JSON.stringify(ids), maxDepth) as Array<{
        start: string; id: string; found: number; chat_id: number | null; source: string | null;
        thread_id: number | null; parent_order_id: string | null; origin: string | null;
      }>;
      for (const id of ids) out.set(id, { orderId: id, chain: [], complete: false, tooDeep: false });
      for (const r of rows) {
        const l = out.get(r.start);
        if (!l || l.missing !== undefined) continue; // the chain already broke above this node
        if (!r.found) {
          l.missing = r.id;
          continue;
        }
        l.chain.push({
          id: r.id, chatId: r.chat_id!, source: r.source!,
          ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
          ...(r.origin !== null ? { threadOrigin: r.origin as ThreadOrigin } : {}),
          ...(r.parent_order_id !== null ? { parentOrderId: r.parent_order_id } : {}),
        });
      }
      for (const l of out.values()) {
        // The last node still has a parent: the chain went past maxDepth (or loops).
        l.tooDeep = l.missing === undefined && l.chain.length > 0 && l.chain.at(-1)!.parentOrderId !== undefined;
        if (l.chain.length === 0 && l.missing === undefined) l.missing = l.orderId;
        l.complete = l.missing === undefined && !l.tooDeep;
      }
      return out;
    },
    searchWorkerLines(q, f) {
      const where = [
        "messages_fts MATCH ?",
        "m.role = 'assistant'",
        "m.kind IN ('text', 'progress')",
        "m.chat_id <> ?",
        "NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = m.thread_id AND t.origin = 'ingress')",
      ];
      const params: Array<string | number> = [SNIPPET_OPEN, SNIPPET_CLOSE, safeFtsQuery(q), CUSTOMER_CHAT];
      if (f.project !== undefined) (where.push("m.project = ?"), params.push(f.project));
      if (f.since !== undefined) (where.push("m.at >= ?"), params.push(f.since));
      if (f.until !== undefined) (where.push("m.at <= ?"), params.push(f.until));
      params.push(clampPage(f.limit));
      try {
        const rows = db
          .query(
            `SELECT m.id, m.thread_id, m.project, m.at, m.role, m.kind, m.order_id, m.content, snippet(messages_fts, 0, ?, ?, '…', 12) AS snippet
             FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
             WHERE ${where.join(" AND ")} ORDER BY messages_fts.rowid DESC LIMIT ?`,
          )
          .all(...params) as Array<{ id: number; thread_id: number | null; project: string | null; at: number; role: string; kind: string; order_id: string | null; content: string; snippet: string }>;
        return rows.filter((r) => !f.keep || f.keep(r.content)).map((r) => ({
          id: r.id,
          ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
          ...(r.project !== null ? { project: r.project } : {}),
          at: r.at,
          role: r.role,
          kind: r.kind as MessageKind,
          snippet: r.snippet,
          ...(r.order_id !== null ? { orderId: r.order_id } : {}),
        }));
      } catch {
        return [];
      }
    },
    conversation(chatId, limit = 500) {
      // Pull the most recent `limit` (rowid breaks ties when many share one ms), then re-sort
      // oldest-first so the result reads as a transcript.
      const rows = db
        .query(
          `SELECT role, content, at FROM (
             SELECT rowid, role, content, at FROM messages
             WHERE chat_id = ? ORDER BY at DESC, rowid DESC LIMIT ?
           ) ORDER BY at ASC, rowid ASC`,
        )
        .all(chatId, limit) as Array<{ role: string; content: string; at: number }>;
      return rows;
    },
    getLastRun(name) {
      const row = db.query(`SELECT last_run FROM loop_state WHERE name = ?`).get(name) as
        | { last_run: number | null }
        | null;
      return row && row.last_run != null ? row.last_run : undefined;
    },
    setLastRun(name, at) {
      db.query(
        `INSERT INTO loop_state (name, last_run) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET last_run = excluded.last_run`,
      ).run(name, at);
    },
    isEnabled(name) {
      const row = db.query(`SELECT enabled FROM loop_state WHERE name = ?`).get(name) as
        | { enabled: number | null }
        | null;
      return row && row.enabled != null ? row.enabled === 1 : undefined;
    },
    setEnabled(name, on) {
      db.query(
        `INSERT INTO loop_state (name, enabled) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled`,
      ).run(name, on ? 1 : 0);
    },
    saveLoopDef(name, json) {
      db.query(
        `INSERT INTO loop_defs (name, json) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET json = excluded.json`,
      ).run(name, json);
    },
    listLoopDefs() {
      return db.query(`SELECT name, json FROM loop_defs ORDER BY name`).all() as Array<{ name: string; json: string }>;
    },
    deleteLoopDef(name) {
      db.query(`DELETE FROM loop_defs WHERE name = ?`).run(name);
      db.query(`DELETE FROM loop_state WHERE name = ?`).run(name);
    },
    recordEvent(kind, input = {}) {
      db.query(`INSERT INTO events (kind, at, order_id, session_id, folder, data, msg_id) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        kind,
        input.at ?? Date.now(),
        input.orderId ?? null,
        input.sessionId ?? null,
        input.folder ?? null,
        input.data ? JSON.stringify(input.data) : null,
        input.cause?.msgId ?? null,
      );
      // Amortised retention: prune only every EVENTS_PRUNE_INTERVAL inserts, so the common path
      // stays a single insert (never a DELETE-per-insert).
      if (++eventInserts % EVENTS_PRUNE_INTERVAL === 0 && eventsKeep >= 0) {
        db.query(
          `DELETE FROM events WHERE rowid IN (
             SELECT rowid FROM events ORDER BY at, rowid
             LIMIT MAX(0, (SELECT count(*) FROM events) - ?)
           )`,
        ).run(eventsKeep);
      }
    },
    countEvents({ kind, since, folder, project, unrefused }) {
      const where = ["kind = ?", "at >= ?"];
      const params: Array<string | number> = [kind, since];
      if (folder !== undefined) { where.push("folder = ?"); params.push(folder); }
      if (project !== undefined) { where.push("json_extract(data, '$.project') = ?"); params.push(project); }
      if (unrefused) where.push("(data IS NULL OR json_extract(data, '$.refused') IS NULL)");
      const r = db.query(`SELECT COUNT(*) AS n FROM events WHERE ${where.join(" AND ")}`).get(...params) as { n: number };
      return r.n;
    },
    listEvents(opts = {}) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (opts.kind) {
        where.push("kind = ?");
        params.push(opts.kind);
      }
      if (opts.orderId) {
        where.push("order_id = ?");
        params.push(opts.orderId);
      }
      if (opts.dataId !== undefined) {
        where.push("CASE WHEN json_valid(data) THEN json_extract(data, '$.id') END = ?");
        params.push(opts.dataId);
      }
      if (opts.since !== undefined) {
        where.push("at >= ?");
        params.push(opts.since);
      }
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      params.push(opts.limit ?? 50);
      const rows = db
        .query(
          `SELECT rowid AS id, kind, at, order_id, session_id, folder, data FROM events ${clause} ORDER BY at DESC, rowid DESC LIMIT ?`,
        )
        .all(...params) as Array<{
        id: number;
        kind: string;
        at: number;
        order_id: string | null;
        session_id: string | null;
        folder: string | null;
        data: string | null;
      }>;
      return rows.map((r) => {
        let data: Record<string, unknown> | undefined;
        if (r.data) {
          try {
            data = JSON.parse(r.data);
          } catch {
            data = undefined; // tolerate a corrupt blob
          }
        }
        return {
          id: r.id,
          kind: r.kind,
          at: r.at,
          orderId: r.order_id ?? undefined,
          sessionId: r.session_id ?? undefined,
          folder: r.folder ?? undefined,
          data,
        };
      });
    },
    recordContextEvent(folder, verdict, occupancy, at = Date.now(), extra = {}) {
      const r = db
        .query(
          `INSERT INTO context_events (folder, verdict, occupancy, at, reason, boundary, session_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(folder, verdict, occupancy, at, extra.reason ?? null, extra.boundary ?? null, extra.sessionId ?? null, extra.detail ? JSON.stringify(extra.detail) : null);
      return Number(r.lastInsertRowid);
    },
    listContextEvents(opts = {}) {
      const { folder, verdicts, limit = 50 } = typeof opts === "number" ? { limit: opts } : opts;
      const filters: string[] = [];
      const args: string[] = [];
      if (folder !== undefined) { filters.push("folder = ?"); args.push(folder); }
      if (verdicts) {
        if (!verdicts.length) return [];
        filters.push("verdict IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify(verdicts));
      }
      const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
      // The global feed has no time index. Sort narrow keys first and load
      // only the selected detail records. IN does not retain the inner order.
      const page = `FROM context_events ${where} ORDER BY at DESC, rowid DESC LIMIT ?`;
      const query = folder === undefined
        ? `SELECT rowid AS id, * FROM context_events WHERE rowid IN (SELECT rowid ${page}) ORDER BY at DESC, rowid DESC`
        : `SELECT rowid AS id, * ${page}`; // A folder already has an ordered index.
      const rows = db.query(query).all(...args, limit) as ContextEventDbRow[];
      return rows.map(contextEventRow);
    },
    updateContextEventDetail(id, detail) {
      const row = db.query(`SELECT detail FROM context_events WHERE rowid = ?`).get(id) as { detail: string | null } | null;
      if (!row) return;
      const merged = { ...parseDetail(row.detail), ...detail };
      db.query(`UPDATE context_events SET detail = ? WHERE rowid = ?`).run(JSON.stringify(merged), id);
    },
    pendingHandoff(folder) {
      const row = db
        .query(`SELECT rowid AS id, * FROM context_events WHERE folder = ? AND verdict IN ('handoff', 'resumed', 'clear') ORDER BY at DESC, rowid DESC LIMIT 1`)
        .get(folder) as ContextEventDbRow | null;
      return row && row.verdict === "handoff" ? contextEventRow(row) : undefined;
    },
    recordCacheObservation(gapMs, hit, at = Date.now()) {
      db.query(`INSERT INTO cache_observations (gap_ms, hit, at) VALUES (?, ?, ?)`).run(gapMs, hit ? 1 : 0, at);
    },
    listCacheObservations(limit = CACHE_OBS_WINDOW) {
      // rowid DESC breaks ties for observations recorded within the same millisecond.
      return (
        db
          .query(`SELECT gap_ms, hit, at FROM cache_observations ORDER BY at DESC, rowid DESC LIMIT ?`)
          .all(limit) as Array<{ gap_ms: number; hit: number; at: number }>
      ).map((r) => ({ gapMs: r.gap_ms, hit: r.hit === 1, at: r.at }));
    },
    recordModelWindow(model, tokens, at = Date.now()) {
      db.query(
        `INSERT INTO model_windows (model, tokens, at) VALUES (?, ?, ?)
         ON CONFLICT(model) DO UPDATE SET tokens = excluded.tokens, at = excluded.at WHERE excluded.at >= model_windows.at`,
      ).run(model, tokens, at);
    },
    modelWindows() {
      const rows = db.query(`SELECT model, tokens FROM model_windows`).all() as Array<{ model: string; tokens: number }>;
      return Object.fromEntries(rows.map((r) => [r.model, r.tokens]));
    },
    saveOpenSessions(rows) {
      db.run(`DELETE FROM open_sessions`);
      const insert = db.query(
        `INSERT INTO open_sessions (id, name, folder, chat_id, sdk_session_id, sdk_provider, task, source, created_at, cause_msg_id, thread_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows)
        insert.run(
          r.id, r.name, r.folder, r.chatId, r.sdkSessionId, r.sdkProvider ?? null, r.task, r.source, r.createdAt,
          r.cause?.msgId ?? null, r.cause?.threadId ?? null,
        );
    },
    takeOpenSessions() {
      const rows = db
        .query(
          `SELECT id, name, folder, chat_id, sdk_session_id, sdk_provider, task, source, created_at, cause_msg_id, thread_id
           FROM open_sessions ORDER BY created_at`,
        )
        .all() as Array<{
        id: string;
        name: string;
        folder: string;
        chat_id: number;
        sdk_session_id: string;
        sdk_provider: string | null;
        task: string;
        source: string;
        created_at: number;
        cause_msg_id: number | null;
        thread_id: number | null;
      }>;
      db.run(`DELETE FROM open_sessions`);
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        folder: r.folder,
        chatId: r.chat_id,
        sdkSessionId: r.sdk_session_id,
        sdkProvider: (r.sdk_provider as Provider | null) ?? undefined,
        task: r.task,
        source: r.source as OrderSource,
        createdAt: r.created_at,
        ...(r.cause_msg_id !== null && r.thread_id !== null ? { cause: { msgId: r.cause_msg_id, threadId: r.thread_id } } : {}),
      }));
    },
    endedResumes(folder, chatId) {
      // Every order must be operator work that ended, well or badly (ADR-0167). Never mix in customer work.
      const row = db.query(`SELECT count(*) AS total,
        min(CASE WHEN o.sdk_provider = 'subscription' AND o.source = 'neo' AND r.order_id IS NOT NULL
          THEN 1 ELSE 0 END) AS safe
        FROM orders o LEFT JOIN outcomes r ON r.order_id = o.id
        WHERE o.folder = ?1 AND o.chat_id = ?2 AND o.sdk_session_id IS NOT NULL AND o.sdk_session_id != ''
          AND (o.sdk_provider IS NULL OR o.sdk_provider = 'subscription')`).get(folder, chatId) as { total: number; safe: number | null };
      return row.total > 0 && row.safe === 1;
    },
    retireEndedResumes(folder, chatId) {
      if (!this.endedResumes(folder, chatId)) throw new Error("Resume evidence changed");
      // All of them together: retiring one would bring back the next older ID.
      db.query(`UPDATE orders SET sdk_session_id = NULL, sdk_provider = NULL
        WHERE folder = ? AND chat_id = ? AND sdk_provider = 'subscription'`).run(folder, chatId);
    },
    customerResumeHolds(folder, chatId) {
      // Same lane as endedResumes: a subscription resume id in this folder and chat.
      return db.query(`SELECT 1 FROM orders o WHERE o.folder = ?1 AND o.chat_id = ?2 AND o.source = 'customer'
        AND o.sdk_session_id IS NOT NULL AND o.sdk_session_id != ''
        AND (o.sdk_provider IS NULL OR o.sdk_provider = 'subscription') LIMIT 1`).get(folder, chatId) !== null;
    },
    clearSessionsFor(folder) {
      // Sessions are stored as sdk_session_id on the orders row; wipe the resume target for
      // every order in this folder, so lastSessionFor(folder, *) returns undefined afterward.
      db.query(`UPDATE orders SET sdk_session_id = NULL, sdk_provider = NULL WHERE folder = ?`).run(folder);
    },
    rememberRoute(chatId, messageId, target, cause) {
      writeRoute(() => {
        db.query(
          `INSERT INTO message_routes (chat_id, message_id, session_id, folder, project, at, msg_id, thread_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, message_id) DO UPDATE SET
             session_id = excluded.session_id, folder = excluded.folder,
             project = excluded.project, at = excluded.at,
             msg_id = COALESCE(excluded.msg_id, msg_id), thread_id = COALESCE(excluded.thread_id, thread_id)`,
        ).run(chatId, messageId, target.sessionId, target.folder, target.project, Date.now(), cause?.msgId ?? null, cause?.threadId ?? null);
      });
    },
    routeFor(chatId, messageId) {
      const row = db
        .query(`SELECT session_id, folder, project FROM message_routes WHERE chat_id = ? AND message_id = ? AND session_id != ''`)
        .get(chatId, messageId) as { session_id: string; folder: string; project: string } | null;
      return row ? { sessionId: row.session_id, folder: row.folder, project: row.project } : undefined;
    },
    openDecision(rec, at = Date.now()) {
      const id = crypto.randomUUID();
      db.query(
        `INSERT INTO decisions
           (id, kind, project, folder, order_id, session_id, chat_id, question, options, spec, status, created_at, reminder_count,
            cause_msg_id, thread_id, tainted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 0, ?, ?, ?)`,
      ).run(
        id,
        rec.kind,
        rec.project ?? null,
        rec.folder ?? null,
        rec.orderId ?? null,
        rec.sessionId ?? null,
        rec.chatId ?? null,
        rec.question,
        rec.options && rec.options.length ? JSON.stringify(rec.options) : null,
        rec.spec ? JSON.stringify(rec.spec) : null,
        at,
        rec.cause?.msgId ?? null,
        rec.cause?.threadId ?? null,
        rec.tainted ? 1 : 0,
      );
      // A new question in a closed thread reopens it, so it is never hidden behind "done" (ADR-0038).
      if (rec.cause) db.query(`UPDATE threads SET closed_by_operator = 0 WHERE id = ? AND closed_by_operator = 1`).run(rec.cause.threadId);
      return id;
    },
    setDecisionMessage(id, chatId, messageId) {
      db.query(`UPDATE decisions SET decision_chat_id = ?, decision_message_id = ? WHERE id = ?`).run(
        chatId,
        messageId,
        id,
      );
    },
    answeredDecisionsFor(orderId, after, limit) {
      const rows = db
        .query(`SELECT * FROM decisions WHERE status = 'answered' AND order_id = ? AND answered_at > ? ORDER BY answered_at ASC, rowid ASC LIMIT ?`)
        .all(orderId, after, clampPage(limit)) as DecisionDbRow[];
      return rows.map(mapDecisionRow);
    },
    openDecisionsFor(project, folder, limit) {
      const rows = db
        .query(`SELECT * FROM decisions WHERE status = 'open' AND tainted = 0 AND (project = ? OR folder = ?) ORDER BY created_at ASC, rowid ASC LIMIT ?`)
        .all(project, folder, clampPage(limit)) as DecisionDbRow[];
      return rows.map(mapDecisionRow);
    },
    listOpenDecisions() {
      const rows = db
        .query(`SELECT * FROM decisions WHERE status = 'open' ORDER BY created_at ASC, rowid ASC`)
        .all() as DecisionDbRow[];
      return rows.map(mapDecisionRow);
    },
    decisionByMessage(chatId, messageId) {
      const row = db
        .query(`SELECT * FROM decisions WHERE decision_chat_id = ? AND decision_message_id = ?`)
        .get(chatId, messageId) as DecisionDbRow | null;
      return row ? mapDecisionRow(row) : undefined;
    },
    decisionById(id) {
      const row = db.query(`SELECT * FROM decisions WHERE id = ?`).get(id) as DecisionDbRow | null;
      return row ? mapDecisionRow(row) : undefined;
    },
    decisionByPrefix(prefix) {
      if (!/^[0-9a-f-]+$/i.test(prefix)) return undefined;
      const rows = db.query(`SELECT * FROM decisions WHERE substr(id, 1, ?1) = ?2 LIMIT 2`).all(prefix.length, prefix.toLowerCase()) as DecisionDbRow[];
      return rows.length === 1 ? mapDecisionRow(rows[0]!) : undefined;
    },
    resolveDecision(id, answer, at = Date.now(), by = { via: "engine" }) {
      const r = db.query(`UPDATE decisions SET status = 'answered', answer = ?, answered_at = ?, answered_via = ?, answered_by = ? WHERE id = ? AND status IN ('open', 'expired')`)
        .run(answer, at, by.via, by.operatorId ?? null, id);
      if (r.changes === 0) return false;
      noteClosed(id);
      pruneDecisions();
      return true;
    },
    dismissDecision(id, by = { via: "engine" }) {
      const r = db.query(`UPDATE decisions SET status = 'dismissed', answered_at = ?, answered_via = ?, answered_by = ? WHERE id = ? AND status IN ('open', 'expired')`)
        .run(Date.now(), by.via, by.operatorId ?? null, id);
      if (r.changes === 0) return false;
      noteClosed(id);
      pruneDecisions();
      return true;
    },
    claimDecision(id, answer, by, opts = {}) {
      const from = (opts.from?.length ? opts.from : ["open"]).filter((x) => x === "open" || x === "expired");
      const marks = from.map(() => "?").join(", ");
      const won = db.query(`UPDATE decisions SET status = 'answered', answer = ?, answered_at = ?, answered_via = ?, answered_by = ? WHERE id = ? AND status IN (${marks}) RETURNING *`)
        .get(answer, opts.at ?? Date.now(), by.via, by.operatorId ?? null, id, ...from) as DecisionDbRow | null;
      if (won) {
        noteClosed(id);
        pruneDecisions();
        return { won: true, row: mapDecisionRow(won) };
      }
      const row = db.query(`SELECT * FROM decisions WHERE id = ?`).get(id) as DecisionDbRow | null;
      return { won: false, ...(row ? { row: mapDecisionRow(row) } : {}) };
    },
    recordCardAction(r) {
      const res = db.query(`INSERT INTO card_actions (subject, action, outcome, code, via, operator_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(r.subject, r.action, r.outcome, r.code, r.via, r.operatorId ?? null, r.at);
      return Number(res.lastInsertRowid);
    },
    lastAppliedCardAction(subject) {
      const row = db.query(`SELECT * FROM card_actions WHERE subject = ? AND outcome = 'applied' ORDER BY id DESC LIMIT 1`).get(subject) as Parameters<typeof cardActionOf>[0] | null;
      return row ? cardActionOf(row) : undefined;
    },
    pruneCardActions(before) {
      return db.query(`DELETE FROM card_actions WHERE at < ?`).run(before).changes;
    },
    recordCardPosts(p) {
      const ins = db.query(
        `INSERT OR REPLACE INTO card_posts (chat_id, message_id, row, subject, actions, kind, posted_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      );
      writeTx(() => {
        p.rows.forEach((r, i) => ins.run(p.chatId, p.messageId, i, r.subject, JSON.stringify(r.actions), p.kind, p.at));
      })();
    },
    cardPostsFor(subject, limit) {
      const rows = db.query(`SELECT * FROM card_posts WHERE subject = ? ORDER BY posted_at DESC, message_id DESC, row LIMIT ?`).all(subject, clampPage(limit)) as Parameters<typeof cardPostOf>[0][];
      return rows.map(cardPostOf);
    },
    cardPostRows(chatId, messageId) {
      const rows = db.query(`SELECT * FROM card_posts WHERE chat_id = ? AND message_id = ? ORDER BY row`).all(chatId, messageId) as Parameters<typeof cardPostOf>[0][];
      return rows.map(cardPostOf);
    },
    settleCardPost(chatId, messageId, subject, at) {
      db.query(`UPDATE card_posts SET settled_at = ? WHERE chat_id = ? AND message_id = ? AND subject = ?`).run(at, chatId, messageId, subject);
    },
    pruneCardPosts(before) {
      return db.query(`DELETE FROM card_posts WHERE posted_at < ?`).run(before).changes;
    },
    openEscalationForSession(sessionId) {
      const row = db.query(`SELECT * FROM decisions WHERE session_id = ? AND order_id IS NULL AND kind = 'decision' AND status = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sessionId) as DecisionDbRow | null;
      return row ? mapDecisionRow(row) : undefined;
    },
    supersedeDecision(id, reason, at = Date.now(), opts = {}) {
      const { changed, todosCancelled } = writeTx(() => {
        const r = db.query(`UPDATE decisions SET status = 'superseded', answer = ?, answered_at = ?, answered_via = 'engine', answered_by = NULL WHERE id = ? AND status = 'open'`).run(reason, at, id);
        if (r.changes === 0) return { changed: false, todosCancelled: [] };
        if (opts.moveParkedTo) {
          db.query(`UPDATE project_todos SET waiting_on = ? WHERE status = 'waiting' AND waiting_on = ?`).run(opts.moveParkedTo, id);
          return { changed: true, todosCancelled: [] };
        }
        const parked = (db.query(`SELECT id FROM project_todos WHERE status = 'waiting' AND waiting_on = ? ORDER BY id`).all(id) as Array<{ id: number }>).map((t) => t.id);
        db.query(`UPDATE project_todos SET status = 'cancelled', ended_at = ?, result = ?, waiting_on = NULL WHERE status = 'waiting' AND waiting_on = ?`).run(at, reason, id);
        return { changed: true, todosCancelled: parked };
      })();
      if (changed) noteClosed(id);
      pruneDecisions();
      return { todosCancelled };
    },
    expireDecision(id, reason, at = Date.now()) {
      const r = db.query(`UPDATE decisions SET status = 'expired', answer = ?, answered_at = ?, answered_via = 'engine', answered_by = NULL WHERE id = ? AND status = 'open'`).run(reason, at, id);
      if (r.changes > 0) noteClosed(id);
      pruneDecisions();
    },
    onDecisionClosed(listener) {
      closeListeners.add(listener);
      return () => void closeListeners.delete(listener);
    },
    noteDecisionsReminded(ids, at = Date.now()) {
      if (ids.length === 0) return;
      const stmt = db.query(
        `UPDATE decisions SET last_reminded_at = ?, reminder_count = reminder_count + 1 WHERE id = ?`,
      );
      for (const id of ids) stmt.run(at, id);
    },
    ping() {
      db.query("SELECT 1").get();
    },
    transaction: (fn) => writeTx(fn)(),
    bookSpend(r) {
      const t = r.spent;
      const total = t.input + t.output + t.cacheRead + t.cacheCreation;
      return (
        db
          .query(
            `INSERT INTO spend (at, provider, sdk_session_id, resumed_from, run_key, seq, rule, source, work_class, folder, project,
               order_id, todo_id, loop_run_id, replay_run_id, input, output, cache_read, cache_write, cache_write_1h, cache_write_5m,
               total, cost_usd, reading, by_model, streamed, api_calls, subagent_calls, context_tokens, model, first_call, w5h_reset, w7d_reset, agent_kind, agent_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(
            r.at, r.provider, r.sdkSessionId, r.resumedFrom ?? null, r.runKey, r.seq, r.rule, r.source, r.workClass,
            r.folder ?? null, r.project ?? null, r.orderId ?? null, r.todoId ?? null, r.loopRunId ?? null, r.replayRunId ?? null,
            t.input, t.output, t.cacheRead, t.cacheCreation, t.write1h, t.write5m, total, t.costUsd,
            JSON.stringify(r.booked), JSON.stringify(t.byModel), r.streamed ? 1 : 0, r.apiCalls, r.subagentCalls,
            r.contextTokens ?? null, r.model ?? null, r.firstCall === undefined ? null : JSON.stringify(r.firstCall),
            r.w5hReset ?? null, r.w7dReset ?? null, r.agentKind ?? null, r.agentType ?? null,
          ) as { id: number }
      ).id;
    },
    bookedTotal(sessionId) {
      const r = db.query(`SELECT reading FROM spend WHERE sdk_session_id = ? ORDER BY id DESC LIMIT 1`).get(sessionId) as { reading: string } | null;
      return parseJson<Reading>(r?.reading);
    },
    spendIn(f) {
      const rows =
        f.folder === undefined
          ? db.query(`SELECT ${SPEND_COLS} FROM spend WHERE at >= ? AND at <= ? ORDER BY id`).all(f.since, f.until)
          : db.query(`SELECT ${SPEND_COLS} FROM spend WHERE at >= ? AND at <= ? AND folder = ? ORDER BY id`).all(f.since, f.until, f.folder);
      return (rows as Array<Record<string, string | number | null>>).map(spendRowOf);
    },
    costUsdIn(since, until) {
      const r = db.query(`SELECT SUM(cost_usd) AS c FROM spend WHERE at >= ? AND at <= ?`).get(since, until) as { c: number | null };
      return r.c ?? 0;
    },
    spendByLimitWindow(type, resetsAt) {
      const col = type === "five_hour" ? "w5h_reset" : type === "seven_day" ? "w7d_reset" : undefined;
      if (!col) return [];
      return (db.query(`SELECT ${SPEND_COLS} FROM spend WHERE ${col} = ? ORDER BY id`).all(resetsAt) as Array<Record<string, string | number | null>>).map(spendRowOf);
    },
    spendSums(f, opts) {
      const [where, args] = spendWhere(f);
      if (where === undefined) return [];
      const rows = db
        .query(
          `SELECT work_class, source, COUNT(*) AS n, SUM(total) AS total, SUM(cache_read) AS cache_read,
                  SUM(input + cache_read + cache_write) AS input_side,
                  SUM(first_call IS NOT NULL) AS fresh_starts,
                  SUM(COALESCE(json_extract(first_call, '$.cacheRead'), 0)) AS fresh_read,
                  SUM(COALESCE(json_extract(first_call, '$.input'), 0) + COALESCE(json_extract(first_call, '$.cacheRead'), 0)
                      + COALESCE(json_extract(first_call, '$.cacheWrite'), 0)) AS fresh_side
           FROM spend WHERE ${where}${exclusion(opts?.excludeSources)} GROUP BY work_class, source ORDER BY work_class, source`,
        )
        .all(...args, ...(opts?.excludeSources ?? [])) as Array<Record<string, string | number | null>>;
      return rows.map((r) => ({
        workClass: r.work_class as string, source: r.source as string, entries: r.n as number,
        total: (r.total as number | null) ?? 0, cacheRead: (r.cache_read as number | null) ?? 0, inputSide: (r.input_side as number | null) ?? 0,
        freshStarts: (r.fresh_starts as number | null) ?? 0, freshCacheRead: (r.fresh_read as number | null) ?? 0, freshInputSide: (r.fresh_side as number | null) ?? 0,
      }));
    },
    spendOrigins(since, until) {
      // Rebase and empty SDK bookkeeping events are not measurements of usage.
      return db.query(
        `SELECT provider, source, agent_kind AS agentKind, SUM(total) AS tokens, MAX(at) AS lastAt,
                SUM(subagent_calls) AS helperCalls, MAX(rule IN ('partial', 'unknown_base')) AS partial
           FROM spend WHERE at BETWEEN ? AND ? AND rule NOT IN ('rebased', 'zeroed')
           GROUP BY provider, source, agent_kind`,
      ).all(since, until) as SpendOrigin[];
    },
    spendTop(f, n) {
      const [where, args] = spendWhere(f);
      if (where === undefined) return [];
      const rows = db
        .query(
          `SELECT run_key, MIN(source) AS source, MAX(project) AS project, SUM(total) AS total,
                  SUM(CASE WHEN agent_kind = 'fork' THEN total ELSE 0 END) AS fork_total
           FROM spend WHERE ${where} GROUP BY run_key ORDER BY total DESC, run_key LIMIT ?`,
        )
        .all(...args, n) as Array<Record<string, string | number | null>>;
      return rows.map((r) => ({
        runKey: r.run_key as string, source: r.source as string, ...(r.project !== null ? { project: r.project as string } : {}),
        total: (r.total as number | null) ?? 0, forkTotal: (r.fork_total as number | null) ?? 0,
      }));
    },
    spendCacheByRun(since, until) {
      const rows = db
        .query(
          `SELECT run_key, MAX(project) AS project, SUM(input + cache_read + cache_write) AS input_side, SUM(cache_write) AS cache_write, MAX(at) AS at
           FROM spend WHERE at >= ? AND at <= ? GROUP BY run_key ORDER BY run_key`,
        )
        .all(since, until) as Array<Record<string, string | number | null>>;
      return rows.map((r) => ({
        runKey: r.run_key as string, ...(r.project !== null ? { project: r.project as string } : {}),
        inputSide: (r.input_side as number | null) ?? 0, cacheWrite: (r.cache_write as number | null) ?? 0, at: r.at as number,
      }));
    },
    freshByCarrier(since, until) {
      const rows = db
        .query(
          `SELECT COALESCE((SELECT json_extract(e.data, '$.carrier') FROM events e
                             WHERE e.kind = 'dispatch_start' AND e.order_id = s.order_id ORDER BY e.at DESC, e.rowid DESC LIMIT 1), 'unknown') AS carrier,
                  s.source AS source, COUNT(*) AS starts,
                  SUM(COALESCE(json_extract(s.first_call, '$.cacheRead'), 0)) AS cache_read,
                  SUM(COALESCE(json_extract(s.first_call, '$.input'), 0) + COALESCE(json_extract(s.first_call, '$.cacheRead'), 0)
                      + COALESCE(json_extract(s.first_call, '$.cacheWrite'), 0)) AS input_side
           FROM spend s WHERE s.at >= ? AND s.at <= ? AND s.first_call IS NOT NULL GROUP BY carrier, s.source ORDER BY carrier, s.source`,
        )
        .all(since, until) as Array<{ carrier: string; source: string; starts: number; cache_read: number | null; input_side: number | null }>;
      return rows.map((r) => ({ carrier: r.carrier, source: r.source, starts: r.starts, cacheRead: r.cache_read ?? 0, inputSide: r.input_side ?? 0 }));
    },
    orderTokens: (orderId) => spendTokens(db.query(`SELECT ${SPEND_SUMS} FROM spend WHERE order_id = ?`).get(orderId)),
    orderApiCalls: (orderId) => (db.query(`SELECT COALESCE(SUM(api_calls), 0) AS n FROM spend WHERE order_id = ?`).get(orderId) as { n: number }).n,
    loopRunTokens: (runId) => spendTokens(db.query(`SELECT ${SPEND_SUMS} FROM spend WHERE loop_run_id = ?`).get(runId)),
    sessionFacts(sessionId) {
      const agg = db
        .query(`SELECT COUNT(*) AS n, SUM(api_calls) AS calls, MIN(at) AS first_at, MAX(at) AS last_at FROM spend WHERE sdk_session_id = ?`)
        .get(sessionId) as { n: number; calls: number | null; first_at: number; last_at: number };
      if (agg.n === 0) return undefined;
      const ctx = db
        .query(`SELECT context_tokens, model FROM spend WHERE sdk_session_id = ? AND context_tokens IS NOT NULL ORDER BY id DESC LIMIT 1`)
        .get(sessionId) as { context_tokens: number; model: string | null } | null;
      return {
        ...(ctx ? { contextTokens: ctx.context_tokens, ...(ctx.model !== null ? { model: ctx.model } : {}) } : {}),
        apiCalls: agg.calls ?? 0,
        firstAt: agg.first_at,
        lastAt: agg.last_at,
      };
    },
    pruneSpend(before) {
      return db.query(`DELETE FROM spend WHERE at < ? RETURNING id`).all(before).length;
    },
    latestRateLimitSamples() {
      const rows = db
        .query(
          `SELECT data FROM (
             SELECT data, ROW_NUMBER() OVER (PARTITION BY json_extract(data, '$.type') ORDER BY at DESC, rowid DESC) AS rn
             FROM events WHERE kind = 'rate_limit_sample' AND json_extract(data, '$.type') IS NOT NULL
           ) WHERE rn = 1`,
        )
        .all() as Array<{ data: string }>;
      const out: RateLimitInfo[] = [];
      for (const r of rows) {
        const d = parseJson<{ type?: string; utilization?: number | null; resetsAt?: number | null; status?: string | null }>(r.data);
        if (!d || typeof d.type !== "string") continue;
        out.push({
          rateLimitType: d.type,
          ...(typeof d.utilization === "number" ? { utilization: d.utilization } : {}),
          ...(typeof d.resetsAt === "number" ? { resetsAt: d.resetsAt } : {}),
          ...(typeof d.status === "string" ? { status: d.status } : {}),
        });
      }
      return out;
    },
    latestRateLimitShares() {
      const rows = db
        .query(
          `SELECT data FROM (
             SELECT data, ROW_NUMBER() OVER (PARTITION BY json_extract(data, '$.type') ORDER BY at DESC, rowid DESC) AS rn
             FROM events WHERE kind = 'rate_limit_sample' AND json_extract(data, '$.type') IS NOT NULL
               AND json_type(data, '$.utilization') IN ('integer', 'real')
           ) WHERE rn = 1`,
        )
        .all() as Array<{ data: string }>;
      const out: RateLimitInfo[] = [];
      for (const r of rows) {
        const d = parseJson<{ type?: string; utilization?: number | null; resetsAt?: number | null; status?: string | null }>(r.data);
        if (!d || typeof d.type !== "string") continue;
        out.push({
          rateLimitType: d.type,
          ...(typeof d.utilization === "number" ? { utilization: d.utilization } : {}),
          ...(typeof d.resetsAt === "number" ? { resetsAt: d.resetsAt } : {}),
          ...(typeof d.status === "string" ? { status: d.status } : {}),
        });
      }
      return out;
    },
    insertArchive(a) {
      return (
        db
          .query(
            `INSERT INTO transcript_archives (sdk_session_id, folder, project, order_id, todo_id, source, trigger, at, path, state,
               source_bytes, bytes, sha256, pre_tokens, post_tokens, facts, detail)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(
            a.sdkSessionId, a.folder, a.project, a.orderId ?? null, a.todoId ?? null, a.source, a.trigger, a.at, a.path, a.state,
            a.sourceBytes, a.bytes ?? null, a.sha256 ?? null, a.preTokens ?? null, a.postTokens ?? null,
            a.facts === undefined ? null : JSON.stringify(a.facts), a.detail ?? null,
          ) as { id: number }
      ).id;
    },
    updateArchive(id, p) {
      const cols: Array<[string, string | number | undefined]> = [
        ["state", p.state], ["bytes", p.bytes], ["sha256", p.sha256], ["pre_tokens", p.preTokens], ["post_tokens", p.postTokens], ["detail", p.detail],
      ];
      const set = cols.filter(([, v]) => v !== undefined);
      if (set.length === 0) return;
      db.query(`UPDATE transcript_archives SET ${set.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...set.map(([, v]) => v!), id);
    },
    archivesBefore(at) {
      const rows = db.query(`SELECT * FROM transcript_archives WHERE at < ? AND state != 'pruned' ORDER BY at, id`).all(at) as Array<Record<string, string | number | null>>;
      return rows.map((r) => ({
        id: r.id as number, sdkSessionId: r.sdk_session_id as string, folder: r.folder as string, project: r.project as string,
        ...(r.order_id !== null ? { orderId: r.order_id as string } : {}),
        ...(r.todo_id !== null ? { todoId: r.todo_id as number } : {}),
        source: r.source as string, trigger: r.trigger as string, at: r.at as number, path: r.path as string,
        state: r.state as ArchiveState, sourceBytes: r.source_bytes as number,
        ...(r.bytes !== null ? { bytes: r.bytes as number } : {}),
        ...(r.sha256 !== null ? { sha256: r.sha256 as string } : {}),
        ...(r.pre_tokens !== null ? { preTokens: r.pre_tokens as number } : {}),
        ...(r.post_tokens !== null ? { postTokens: r.post_tokens as number } : {}),
        ...(r.facts !== null ? { facts: parseJson<unknown>(r.facts as string) } : {}),
        ...(r.detail !== null ? { detail: r.detail as string } : {}),
      }));
    },
    putReplayEntry(e) {
      db.query(
        `INSERT INTO replay_entries (cohort, todo_id, label, project, folder, work_kind, size, brief, base_sha, policy_hash, acceptance, verify_mode, recorded, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (cohort, todo_id) DO UPDATE SET label = excluded.label, project = excluded.project, folder = excluded.folder,
           work_kind = excluded.work_kind, size = excluded.size, brief = excluded.brief, base_sha = excluded.base_sha,
           policy_hash = excluded.policy_hash, acceptance = excluded.acceptance, verify_mode = excluded.verify_mode,
           recorded = excluded.recorded, added_at = excluded.added_at`,
      ).run(
        e.cohort, e.todoId, e.label, e.project, e.folder, e.workKind, e.size, e.brief, e.baseSha, e.policyHash,
        e.acceptance ?? null, e.verifyMode, JSON.stringify(e.recorded ?? null), e.addedAt,
      );
    },
    putGoldenEntry(e) {
      db.query(
        `INSERT INTO replay_entries (cohort, todo_id, label, project, folder, work_kind, size, brief, base_sha, policy_hash, acceptance, verify_mode, recorded, added_at, kind, head_sha, overlay)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'golden', ?, ?)
         ON CONFLICT (cohort, todo_id) DO UPDATE SET label = excluded.label, project = excluded.project, folder = excluded.folder,
           work_kind = excluded.work_kind, size = excluded.size, brief = excluded.brief, base_sha = excluded.base_sha,
           policy_hash = excluded.policy_hash, acceptance = excluded.acceptance, verify_mode = excluded.verify_mode,
           recorded = excluded.recorded, added_at = excluded.added_at, kind = 'golden', head_sha = excluded.head_sha, overlay = excluded.overlay`,
      ).run(
        e.cohort, e.todoId, e.label, e.project, e.folder, e.workKind, e.size, e.brief, e.baseSha, e.policyHash,
        e.acceptance ?? null, e.verifyMode, JSON.stringify(e.recorded ?? null), e.addedAt, e.headSha ?? null, e.overlay ?? null,
      );
    },
    replayEntries(cohort) {
      const rows = db.query(`SELECT * FROM replay_entries WHERE cohort = ? AND kind = 'recorded' ORDER BY todo_id`).all(cohort) as Array<Record<string, string | number | null>>;
      return rows.map(entryRow) as ReplayEntry[];
    },
    goldenEntries(cohort) {
      const rows = db.query(`SELECT * FROM replay_entries WHERE cohort = ? AND kind = 'golden' ORDER BY todo_id`).all(cohort) as Array<Record<string, string | number | null>>;
      return rows.map((r) => ({
        ...entryRow(r), kind: "golden" as const,
        ...(r.head_sha !== null ? { headSha: r.head_sha as string } : {}),
        ...(r.overlay !== null ? { overlay: r.overlay as string } : {}),
      }));
    },
    gradeReplayRun(id, grade, gradeJson, gradeReceipt) {
      db.query(`UPDATE replay_runs SET grade = ?, grade_json = ?, grade_receipt = ? WHERE id = ?`).run(grade, gradeJson, gradeReceipt ?? null, id);
    },
    replaySpendGroups(cohort, batch) {
      // The two index probes are unioned by booking id, so a row carrying both labels counts once.
      // An exact order id cannot identify an attempt if two attempts claim it, even across batches.
      return db.query(`
        WITH runs AS MATERIALIZED (
          SELECT id, order_id FROM replay_runs WHERE cohort = ? ${batch === undefined ? "" : "AND batch = ?"}
        ), linked AS (
          SELECT r.id AS rid, s.id AS sid FROM runs r JOIN spend s ON s.replay_run_id = r.id
          UNION
          SELECT r.id AS rid, s.id AS sid FROM runs r JOIN spend s ON s.order_id = r.order_id
        ), readings AS (
          SELECT r.id AS runId, s.*,
            (s.replay_run_id IS NOT NULL AND s.replay_run_id != r.id
              OR s.order_id IS NOT NULL AND r.order_id IS NOT NULL AND s.order_id != r.order_id
              OR s.order_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM replay_runs other WHERE other.order_id = s.order_id AND other.id != r.id
              )) AS ambiguous,
            (typeof(s.input) = 'integer' AND s.input >= 0
              AND typeof(s.output) = 'integer' AND s.output >= 0
              AND typeof(s.cache_read) = 'integer' AND s.cache_read >= 0
              AND typeof(s.cache_write) = 'integer' AND s.cache_write >= 0
              AND typeof(s.total) = 'integer' AND s.total <= 9007199254740991
              AND s.total = s.input + s.output + s.cache_read + s.cache_write) AS tokenReading,
            (s.provider = 'claude' AND typeof(s.cost_usd) IN ('integer', 'real')
              AND s.cost_usd >= 0 AND s.cost_usd <= 1.7976931348623157e308) AS costReading
          FROM linked JOIN spend s ON s.id = linked.sid JOIN runs r ON r.id = linked.rid
          WHERE s.rule != 'rebased'
        )
        SELECT runId,
          SUM(NOT ambiguous) AS bookings, SUM(ambiguous) AS ambiguous,
          TOTAL(CASE WHEN NOT ambiguous AND tokenReading THEN total ELSE 0 END) AS knownTokens,
          TOTAL(CASE WHEN NOT ambiguous AND tokenReading THEN cache_read ELSE 0 END) AS knownCacheRead,
          TOTAL(CASE WHEN NOT ambiguous AND costReading THEN cost_usd ELSE 0 END) AS knownUsdProxy,
          SUM(NOT tokenReading OR rule IN ('partial', 'unknown_base')) AS tokenGaps,
          SUM(NOT costReading OR rule IN ('partial', 'unknown_base')) AS costGaps
        FROM readings GROUP BY runId
      `).all(cohort, ...(batch === undefined ? [] : [batch])) as ReplaySpendGroup[];
    },
    replaySpendSince(since) {
      const r = db.query(`SELECT COALESCE(SUM(total), 0) AS t FROM spend WHERE replay_run_id IS NOT NULL AND at >= ?`).get(since) as { t: number };
      return r.t;
    },
    replayRunsByHarness(cohort) {
      return replayRunRows(db.query(`SELECT * FROM replay_runs WHERE cohort = ? ORDER BY id`).all(cohort) as Array<Record<string, string | number | null>>);
    },
    removeReplayEntry(cohort, todoId) {
      db.query(`DELETE FROM replay_entries WHERE cohort = ? AND todo_id = ?`).run(cohort, todoId);
    },
    cohorts() {
      return db.query(`SELECT cohort, COUNT(*) AS entries FROM replay_entries GROUP BY cohort ORDER BY cohort`).all() as Array<{ cohort: string; entries: number }>;
    },
    startReplayRun(r) {
      return (
        db
          .query(
            `INSERT INTO replay_runs (batch, cohort, todo_id, label, harness_sha, harness_cfg, state, started_at, kind)
             VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?) RETURNING id`,
          )
          .get(r.batch, r.cohort, r.todoId, r.label ?? null, r.harnessSha, r.harnessCfg, r.startedAt, r.kind ?? null) as { id: number }
      ).id;
    },
    endReplayRun(id, r) {
      db.query(
        `UPDATE replay_runs SET state = ?, order_id = ?, verdict = ?, tokens = ?, interventions = ?, minutes = ?,
           fresh_cache_read = ?, fresh_input_side = ?, usage_receipt = ?, detail = ?, ended_at = ? WHERE id = ?`,
      ).run(
        r.state, r.orderId ?? null, r.verdict ?? null, r.tokens ?? null, r.interventions ?? null, r.minutes ?? null,
        r.freshCacheRead ?? null, r.freshInputSide ?? null, r.usageReceipt ?? null, r.detail ?? null, r.endedAt, id,
      );
    },
    replayRuns(cohort, batch) {
      return replayRunRows(
        (batch === undefined
          ? db.query(`SELECT * FROM replay_runs WHERE cohort = ? ORDER BY id`).all(cohort)
          : db.query(`SELECT * FROM replay_runs WHERE cohort = ? AND batch = ? ORDER BY id`).all(cohort, batch)) as Array<Record<string, string | number | null>>,
      );
    },
    cutRunningReplays(at) {
      return db
        .query(`UPDATE replay_runs SET state = 'unavailable', detail = 'cut by a new engine process', ended_at = ? WHERE state = 'running' RETURNING id`)
        .all(at).length;
    },
    todoReplayFacts(todoId) {
      const orders = db
        .query(
          `SELECT o.id, o.created_at, o.policy_hash, o.verify_mode, x.verdict, x.at AS ended_at
           FROM orders o LEFT JOIN outcomes x ON x.order_id = o.id
           WHERE o.todo_id = ? ORDER BY o.created_at, o.rowid`,
        )
        .all(todoId) as Array<{ id: string; created_at: number; policy_hash: string | null; verify_mode: string | null; verdict: string | null; ended_at: number | null }>;
      const out: TodoReplayFacts = { orderIds: orders.map((o) => o.id) };
      if (orders.length === 0) return out;
      const newest = [...orders].reverse().find((o) => o.verdict !== null);
      if (newest) out.verdict = newest.verdict!;
      const base = db
        .query(`SELECT base_sha FROM orders WHERE todo_id = ? AND base_sha IS NOT NULL ORDER BY created_at ASC, rowid ASC LIMIT 1`)
        .get(todoId) as { base_sha: string } | null;
      if (base) out.baseSha = base.base_sha;
      const first = orders[0]!;
      if (first.policy_hash !== null) out.policyHash = first.policy_hash;
      if (first.verify_mode !== null) out.verifyMode = first.verify_mode;
      const ends = orders.map((o) => o.ended_at).filter((e): e is number => e !== null);
      if (ends.length) out.minutes = (Math.max(...ends) - first.created_at) / 60_000;
      return out;
    },
    todoOrderSpans(todoId) {
      const rows = db
        .query(
          `SELECT o.id, o.source, o.created_at, o.base_sha, x.head_sha, x.at AS ended_at
           FROM orders o LEFT JOIN outcomes x ON x.order_id = o.id
           WHERE o.todo_id = ? ORDER BY o.created_at, o.rowid`,
        )
        .all(todoId) as Array<{ id: string; source: string; created_at: number; base_sha: string | null; head_sha: string | null; ended_at: number | null }>;
      return rows.map((r) => ({
        orderId: r.id, source: r.source, createdAt: r.created_at,
        ...(r.base_sha !== null ? { baseSha: r.base_sha } : {}),
        ...(r.head_sha !== null ? { headSha: r.head_sha } : {}),
        ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
      }));
    },
    interventionsFor(orderIds) {
      if (orderIds.length === 0) return 0;
      const marks = orderIds.map(() => "?").join(",");
      const n = (sql: string): number => (db.query(sql).get(...orderIds) as { n: number }).n;
      return (
        n(`SELECT count(*) AS n FROM decisions WHERE kind = 'decision' AND order_id IN (${marks})`) +
        n(`SELECT count(*) AS n FROM events WHERE kind = 'approval_timeout' AND order_id IN (${marks})`) +
        n(`SELECT count(*) AS n FROM plans WHERE status IN ('approved', 'executing', 'done') AND order_id IN (${marks})`)
      );
    },
    queueDispatcherReport(project, text, at = Date.now(), cause) {
      return writeTx(() => {
        const r = db
          .query(`INSERT INTO dispatcher_inbox (project, text, at, cause_msg_id, thread_id) VALUES (?, ?, ?, ?, ?) RETURNING id`)
          .get(project, text, at, cause?.msgId ?? null, cause?.threadId ?? null) as { id: number };
        // The cutoff is NULL until there are more than KEEP delivered reports.
        db.query(
          `DELETE FROM dispatcher_inbox WHERE delivered_at IS NOT NULL AND id <=
             (SELECT id FROM dispatcher_inbox WHERE delivered_at IS NOT NULL ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        ).run(DISPATCHER_INBOX_KEEP);
        return r.id;
      })();
    },
    hasPendingDispatcherReports() {
      return !!db.query(`SELECT 1 FROM dispatcher_inbox WHERE delivered_at IS NULL LIMIT 1`).get();
    },
    pendingDispatcherReports() {
      const rows = db
        .query(`SELECT id, project, text, at, cause_msg_id, thread_id FROM dispatcher_inbox WHERE delivered_at IS NULL ORDER BY id`)
        .all() as Array<{ id: number; project: string; text: string; at: number; cause_msg_id: number | null; thread_id: number | null }>;
      return rows.map((r) => {
        const cause = causeOf(r.cause_msg_id, r.thread_id);
        return { id: r.id, project: r.project, text: r.text, at: r.at, ...(cause ? { cause } : {}) };
      });
    },
    setDispatcherReportsDelivered(ids, at) {
      const q = db.query(`UPDATE dispatcher_inbox SET delivered_at = ? WHERE id = ?`);
      for (const id of ids) q.run(at, id);
    },
    unfinishedDispatches(since) {
      const rows = db
        .query(
          `SELECT s.order_id AS order_id, s.folder AS folder, s.data AS data, s.at AS at,
                  o.cause_msg_id AS cause_msg_id, o.thread_id AS thread_id, o.chat_id AS chat_id
           FROM events s LEFT JOIN orders o ON o.id = s.order_id
           WHERE s.kind = 'dispatch_start' AND s.at >= ? AND s.order_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM events e WHERE e.kind = 'dispatch_end' AND e.order_id = s.order_id)
           ORDER BY s.at, s.rowid`,
        )
        .all(since) as Array<{ order_id: string; folder: string | null; data: string | null; at: number; cause_msg_id: number | null; thread_id: number | null; chat_id: number | null }>;
      return rows.map((r) => {
        let project: string | undefined;
        let noDispatcher = r.chat_id === CUSTOMER_CHAT || r.chat_id === REPLAY_CHAT;
        try {
          const d = r.data ? (JSON.parse(r.data) as { project?: unknown; replay?: unknown; customer?: unknown }) : undefined;
          if (typeof d?.project === "string") project = d.project;
          if (d?.replay !== undefined || d?.customer === true) noDispatcher = true;
        } catch {
          // tolerate a corrupt blob — the folder still identifies the run
        }
        const cause = causeOf(r.cause_msg_id, r.thread_id);
        return { orderId: r.order_id, folder: r.folder ?? undefined, project, at: r.at, ...(cause ? { cause } : {}), ...(noDispatcher ? { noDispatcher: true as const } : {}) };
      });
    },
    setOrderStart(orderId, f) {
      const cols: Array<[string, string | number | undefined]> = [
        ["todo_id", f.todoId], ["work_kind", f.workKind], ["base_sha", f.baseSha],
        ["policy_hash", f.policyHash], ["verify_mode", f.verifyMode],
      ];
      const set = cols.filter(([, v]) => v !== undefined);
      if (set.length === 0) return;
      db.query(`UPDATE orders SET ${set.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...set.map(([, v]) => v!), orderId);
    },
    setOrderEnd(orderId, f) {
      const cols: Array<[string, string | number | undefined]> = [
        ["claim", f.claim ? JSON.stringify(f.claim) : undefined], ["verdict", f.verdict], ["verdict_reason", f.verdictReason],
        ["head_sha", f.headSha], ["verification_id", f.verificationId], ["tokens", f.tokens ? JSON.stringify(f.tokens) : undefined],
      ];
      const set = cols.filter(([, v]) => v !== undefined);
      if (set.length === 0) return;
      db.query(`UPDATE outcomes SET ${set.map(([c]) => `${c} = ?`).join(", ")} WHERE order_id = ?`).run(...set.map(([, v]) => v!), orderId);
    },
    todoBaseSha(todoId) {
      const r = db
        .query(`SELECT base_sha FROM orders WHERE todo_id = ? AND base_sha IS NOT NULL ORDER BY created_at ASC, rowid ASC LIMIT 1`)
        .get(todoId) as { base_sha: string } | null;
      return r?.base_sha;
    },
    orderFacts(orderId) {
      const r = db
        .query(
          `SELECT o.todo_id, o.work_kind, o.base_sha, o.policy_hash, o.verify_mode,
                  x.claim, x.verdict, x.verdict_reason, x.head_sha, x.verification_id, x.tokens
           FROM orders o LEFT JOIN outcomes x ON x.order_id = o.id WHERE o.id = ?`,
        )
        .get(orderId) as Record<string, string | number | null> | null;
      if (!r) return {};
      const out: OrderFacts = {};
      if (r.todo_id !== null) out.todoId = r.todo_id as number;
      if (r.work_kind !== null) out.workKind = r.work_kind as WorkKind;
      if (r.base_sha !== null) out.baseSha = r.base_sha as string;
      if (r.policy_hash !== null) out.policyHash = r.policy_hash as string;
      if (r.verify_mode !== null) out.verifyMode = r.verify_mode as string;
      const claim = parseJson<Claim>(r.claim as string | null);
      if (claim) out.claim = claim;
      if (r.verdict !== null) out.verdict = r.verdict as OrderVerdict;
      if (r.verdict_reason !== null) out.verdictReason = r.verdict_reason as string;
      if (r.head_sha !== null) out.headSha = r.head_sha as string;
      if (r.verification_id !== null) out.verificationId = r.verification_id as number;
      const tokens = parseJson<RunTokens>(r.tokens as string | null);
      if (tokens) out.tokens = tokens;
      return out;
    },
    recordVerification(v) {
      const r = db
        .query(
          `INSERT INTO verifications (order_id, todo_id, folder, project, trigger, work_kind, required, base_sha, head_sha, policy_hash,
             env_id, result, reason, evidence, findings, tokens, started_at, ended_at, acceptance_digest)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          v.orderId, v.todoId ?? null, v.folder, v.project, v.trigger, v.workKind, JSON.stringify(v.required),
          v.baseSha ?? null, v.headSha, v.policyHash ?? null, v.envId, v.result, v.reason,
          JSON.stringify(v.evidence), JSON.stringify(v.findings), v.tokens ? JSON.stringify(v.tokens) : null,
          v.startedAt, v.endedAt, v.acceptanceDigest ?? null,
        ) as { id: number };
      // Amortised retention, like events: a sweep every VERIFICATION_PRUNE_INTERVAL inserts.
      if (++verificationInserts % VERIFICATION_PRUNE_INTERVAL === 0) {
        const cutoff = Date.now() - excerptKeepDays * 86_400_000;
        const old = db
          .query(`SELECT id, evidence FROM verifications WHERE ended_at < ? AND evidence LIKE '%"excerpt"%'`)
          .all(cutoff) as Array<{ id: number; evidence: string }>;
        const upd = db.query(`UPDATE verifications SET evidence = ? WHERE id = ?`);
        writeTx(() => {
          for (const row of old) {
            const ev = parseJson<Array<Record<string, unknown>>>(row.evidence);
            if (!ev) continue;
            upd.run(JSON.stringify(ev.map(({ excerpt: _drop, ...rest }) => rest)), row.id);
          }
        })();
      }
      return r.id;
    },
    verificationById(id) {
      const r = db.query(`SELECT * FROM verifications WHERE id = ?`).get(id) as VerificationDbRow | null;
      return r ? mapVerification(r) : undefined;
    },
    verificationsForOrder: (orderId) => verificationsOfOrder(db, orderId),
    latestClaim(orderId) {
      const r = db
        .query(`SELECT data FROM events WHERE order_id = ? AND kind = 'claim_recorded' ORDER BY at DESC, rowid DESC LIMIT 1`)
        .get(orderId) as { data: string | null } | null;
      return parseJson<Claim>(r?.data ?? null);
    },
    savePolicy(folder, hash, body, at = Date.now()) {
      db.query(`INSERT OR IGNORE INTO verify_policies (folder, hash, body, created_at) VALUES (?, ?, ?, ?)`).run(folder, hash, JSON.stringify(body), at);
    },
    acceptPolicy(folder, hash, by, at = Date.now()) {
      db.query(`UPDATE verify_policies SET accepted_at = ?, accepted_by = ? WHERE folder = ? AND hash = ?`).run(at, by, folder, hash);
    },
    acceptedPolicy(folder) {
      const r = db
        .query(`SELECT * FROM verify_policies WHERE folder = ? AND accepted_at IS NOT NULL ORDER BY accepted_at DESC, rowid DESC LIMIT 1`)
        .get(folder) as PolicyDbRow | null;
      return r ? mapPolicy(r) : undefined;
    },
    newestPolicy(folder) {
      const r = db.query(`SELECT * FROM verify_policies WHERE folder = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(folder) as PolicyDbRow | null;
      return r ? mapPolicy(r) : undefined;
    },
    policyByHash(folder, hash) {
      const r = db.query(`SELECT * FROM verify_policies WHERE folder = ? AND hash = ?`).get(folder, hash) as PolicyDbRow | null;
      return r ? mapPolicy(r) : undefined;
    },
    verifiedRows: (opts) => verifiedRowsOf(db, opts),
    recordReviewFindings(verificationId, rows, at = Date.now()) {
      const v = db.query(`SELECT order_id, todo_id, project, folder FROM verifications WHERE id = ?`).get(verificationId) as
        { order_id: string; todo_id: number | null; project: string; folder: string } | null;
      if (!v || !rows.length) return;
      const ins = db.query(
        `INSERT INTO review_findings (verification_id, order_id, todo_id, project, folder, profile, pass, kept, severity, file, line, text, norm, head_sha, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      writeTx(() => {
        for (const r of rows) {
          ins.run(verificationId, v.order_id, v.todo_id, v.project, v.folder, r.profile, r.pass ?? 0, r.kept === false ? 0 : 1,
            r.severity, r.file ?? null, r.line ?? null, r.text, r.norm, r.headSha, at);
        }
      })();
    },
    openFindings(scope) {
      const [where, arg] = scope.todoId !== undefined ? ["todo_id = ?", scope.todoId] : ["order_id = ?", scope.orderId];
      return (db.query(`SELECT * FROM review_findings WHERE ${where} AND kept = 1 AND status = 'open' ORDER BY id`).all(arg) as Array<Record<string, unknown>>)
        .map((r) => ({
          id: r.id as number, verificationId: r.verification_id as number, orderId: r.order_id as string,
          ...(r.todo_id !== null ? { todoId: r.todo_id as number } : {}), project: r.project as string, folder: r.folder as string,
          profile: r.profile as string, pass: r.pass as number, kept: r.kept === 1, severity: r.severity as string,
          ...(r.file !== null ? { file: r.file as string } : {}), ...(r.line !== null ? { line: r.line as number } : {}),
          text: r.text as string, norm: r.norm as string, headSha: r.head_sha as string, status: r.status as FindingStatus,
          createdAt: r.created_at as number,
        }));
    },
    resolveFindings(updates) {
      const upd = db.query(`UPDATE review_findings SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'open'`);
      let n = 0;
      writeTx(() => { for (const u of updates) n += upd.run(u.status, u.by, u.at, u.id).changes; })();
      return n;
    },
    findingStats({ since, until, folder }) {
      const rows = db.query(
        `SELECT f.profile, f.status, f.kept, (t.status IN ('done','failed','cancelled')) AS ended
         FROM review_findings f LEFT JOIN project_todos t ON t.id = f.todo_id
         WHERE f.created_at >= ? AND f.created_at < ?${folder !== undefined ? " AND f.folder = ?" : ""} ORDER BY f.id`,
      ).all(...(folder !== undefined ? [since, until, folder] : [since, until])) as Array<{ profile: string; status: string; kept: number; ended: number | null }>;
      return rows.map((r) => ({ profile: r.profile, status: r.status as FindingStatus, kept: r.kept === 1, todoEnded: r.ended === 1 }));
    },
    prMetrics: (since, until) => prMetricsOf(db, since, until),
    setVerificationRetention(days) {
      excerptKeepDays = days;
    },
    addTodo,
    todoById,
    todoByOrder(orderId) {
      const r = db.query(`SELECT * FROM project_todos WHERE order_id = ? ORDER BY id DESC LIMIT 1`).get(orderId) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    todoHasContinuation(todoId) {
      return db.query("SELECT 1 FROM project_todos WHERE continuation_of = ? LIMIT 1").get(todoId) !== null;
    },
    operatorTodoBriefs({ since, maxChars }) {
      return db
        .query(
          `SELECT t.project AS project, t.folder AS folder, substr(t.brief, 1, ?) AS brief, t.created_at AS at FROM project_todos t
            WHERE t.created_at >= ? AND t.plan_id IS NULL AND t.status != 'cancelled'
              AND NOT EXISTS (SELECT 1 FROM attention_items a WHERE a.todo_id = t.id)
            ORDER BY t.id`,
        )
        .all(maxChars, since) as Array<{ project: string; folder: string; brief: string; at: number }>;
    },
    queueCounts() {
      return db.query<{queued:number; oldest:number | null}, []>(
        "SELECT count(*) AS queued, min(created_at) AS oldest FROM project_todos WHERE status IN ('queued','retry')",
      ).get()!;
    },
    listTodos(opts) {
      if (opts.folder && opts.statuses?.length === 1 && opts.statuses[0] === "queued" && opts.lane && opts.limit === 1 && opts.failure === undefined) {
        // Match idx_project_todos_folder directly. The mixed-state sort below otherwise
        // materializes the entire backlog just to return the first row.
        const head = db.query(`SELECT * FROM project_todos WHERE folder=? AND status='queued' AND lane=? ORDER BY position, id LIMIT 1`).get(opts.folder, opts.lane);
        return head ? [mapTodoRow(head as TodoDbRow)] : [];
      }
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (opts.folder) {
        where.push("folder = ?");
        params.push(opts.folder);
      }
      if (opts.statuses?.length) {
        where.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
        params.push(...opts.statuses);
      }
      if (opts.lane) {
        where.push("lane = ?");
        params.push(opts.lane);
      }
      if (opts.failure !== undefined) {
        where.push("failure = ?");
        params.push(opts.failure);
      }
      params.push(opts.limit ?? -1);
      const rows = db
        .query(
          `SELECT * FROM project_todos ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY ${TODO_ORDER}
           LIMIT ?`,
        )
        .all(...params) as TodoDbRow[];
      return rows.map(mapTodoRow);
    },
    updateTodo(id, patch) {
        return writeTx(() => {
            // Only a new order binding or launch can conflict with a consumer. The partial
            // index rules out the common empty case before walking the continuation chain.
            const launch = patch.status === 'running' || patch.status === 'retry' || patch.status === 'queued';
            if ((launch || patch.orderId !== undefined) && db.query("SELECT 1 FROM workspace_consumers WHERE state!='released' LIMIT 1").get()) {
                const ws = ledger.mainWorkspaceForTodo(id);
                if (ws && openConsumer(ws.rootTodoId) && (launch || patch.orderId !== todoById(id)?.orderId))
                    throw Error('workspace held by consumer');
            }
            const cols: Record<string, string> = {
                status: "status", orderId: "order_id", result: "result", startedAt: "started_at", endedAt: "ended_at",
                attempts: "attempts", retryAt: "retry_at", failure: "failure", brief: "brief", waitingOn: "waiting_on",
                lane: "lane", laneKind: "lane_kind", summary: "summary", size: "size", sizeBy: "size_by", sizeUp: "size_up", passes: "passes", acceptance: "acceptance", bestOf: "best_of",
            };
            const sets = Object.entries(patch)
                .filter(([k, v]) => k in cols && v !== undefined)
                .map(([k, v]): [
                string,
                unknown
            ] => [k, (k === "sizeUp" || k === "passes" || k === "acceptance") && v !== null ? JSON.stringify(v) : v]);
            if (sets.length === 0)
                return;
            db.query(`UPDATE project_todos SET ${sets.map(([k]) => `${cols[k]} = ?`).join(", ")} WHERE id = ?`).run(...sets.map(([, v]) => v as string | number | null), id);
            if (patch.status === "done" || patch.status === "cancelled")
                pruneTodos();
        })();
    },
    openDecisionsForOrder(orderId) {
      const rows = db
        .query(
          `SELECT d.id AS id, d.question AS question, EXISTS (SELECT 1 FROM plans p WHERE p.decision_id = d.id AND p.held_at IS NULL) AS plan
           FROM decisions d WHERE d.status = 'open' AND d.order_id = ? ORDER BY d.created_at ASC, d.rowid ASC`,
        )
        .all(orderId) as Array<{ id: string; question: string; plan: number }>;
      return rows.map((r) => ({ id: r.id, question: r.question, plan: r.plan === 1 }));
    },
    todosWaitingOn(decisionId) {
      return (db.query(`SELECT * FROM project_todos WHERE status = 'waiting' AND waiting_on = ? ORDER BY id`).all(decisionId) as TodoDbRow[]).map(mapTodoRow);
    },
    dueTodoRetries(now) {
      const rows = db
        .query(`SELECT * FROM project_todos WHERE status = 'retry' AND retry_at <= ? ORDER BY retry_at, id`)
        .all(now) as TodoDbRow[];
      return rows.map(mapTodoRow);
    },
    closeSupersededTodos(threadId, folder, byId, at) {
      return writeTx(() => {
        const rows = db.query(
          `UPDATE project_todos
             SET status = 'done', ended_at = ?1, retry_at = NULL,
                 result = 'finished by #' || ?2 || ' later in this thread' || CASE WHEN result IS NULL OR result = '' THEN '' ELSE ' — earlier: ' || result END
           WHERE thread_id = ?3 AND folder = ?4 AND id < ?2
             AND (
               (NOT EXISTS (SELECT 1 FROM dispatch_batch_members WHERE root_todo_id IN (project_todos.id,?2) OR current_todo_id IN (project_todos.id,?2))
                AND NOT EXISTS (SELECT 1 FROM dispatch_batches WHERE synthesis_todo_id IN (project_todos.id,?2))
                AND NOT EXISTS (SELECT 1 FROM todo_workspaces WHERE root_todo_id IN (project_todos.id,?2) OR current_todo_id IN (project_todos.id,?2) OR next_todo_id IN (project_todos.id,?2))
                AND project_todos.continuation_of IS NULL AND NOT EXISTS (SELECT 1 FROM project_todos c WHERE c.continuation_of=project_todos.id)
                AND (SELECT continuation_of FROM project_todos WHERE id=?2) IS NULL AND NOT EXISTS (SELECT 1 FROM project_todos c WHERE c.continuation_of=?2))
               OR project_todos.id IN (WITH RECURSIVE ancestors(id,continuation_of) AS (SELECT id,continuation_of FROM project_todos WHERE id=?2 UNION ALL SELECT t.id,t.continuation_of FROM project_todos t JOIN ancestors a ON t.id=a.continuation_of) SELECT id FROM ancestors)
             )
             AND lane = (SELECT lane FROM project_todos WHERE id = ?2)
             AND created_by <> 'customer' AND (SELECT created_by FROM project_todos WHERE id = ?2) <> 'customer'
             AND (status IN ('failed', 'retry') OR (status = 'queued' AND attempts > 0))
             AND ended_at IS NOT NULL AND ended_at < (SELECT created_at FROM project_todos WHERE id = ?2)
           RETURNING id`,
        ).all(at, byId, threadId, folder) as Array<{ id: number }>;
        if (rows.length) pruneTodos();
        return rows.map((r) => r.id).sort((a, b) => a - b);
      })();
    },
    moveTodo(id, position) {
      const moving = typeof id === "number" ? [id] : id;
      if (!moving.length) return;
      const t = todoById(moving[0]!);
      if (!t || t.status !== "queued") {
        if (typeof id === "number") return;
        throw new Error("Cannot move an inactive queue group");
      }
      const selected = new Set(moving);
      const rows = db.query(`SELECT id, position FROM project_todos WHERE folder = ? AND status = 'queued' AND lane = ? ORDER BY position, id`)
        .all(t.folder, t.lane) as Array<{ id: number; position: number }>;
      const previous = new Map(rows.map(row => [row.id, row.position]));
      if (selected.size !== moving.length || !moving.every(x => previous.has(x))) {
        throw new Error("Queue group must contain distinct queued todos in one lane");
      }
      const rest = rows.filter(row => !selected.has(row.id)).map(row => row.id);
      const at = Math.max(0, Math.min(rest.length, position - 1));
      const ids = rest.slice(0, at).concat(moving, rest.slice(at));
      const q = db.query(`UPDATE project_todos SET position = ? WHERE id = ?`);
      writeTx(() => ids.forEach((x, i) => {
        if (previous.get(x) !== i + 1) q.run(i + 1, x);
      }))();
    },
    queuedMainCount(folder, throughId) {
      const row = throughId === undefined
        ? db.query(`SELECT COUNT(*) AS n FROM project_todos WHERE folder=? AND status='queued' AND lane='main'`).get(folder)
        : db.query(`SELECT COUNT(*) AS n FROM project_todos WHERE folder=? AND status='queued' AND lane='main'
              AND (position,id) <= (SELECT position,id FROM project_todos WHERE id=? AND folder=? AND status='queued' AND lane='main')`).get(folder, throughId, folder);
      return (row as { n: number }).n;
    },
    queuedTodoFolders(lane) {
      // Filter groups after finding the oldest ID across both lanes. A project
      // with older work in the other lane must keep its place in line.
      return (
        db
          .query(`SELECT folder, MIN(id) AS first FROM project_todos WHERE status = 'queued'
                  GROUP BY folder HAVING ?1 IS NULL OR MAX(lane = ?1) ORDER BY first`)
          .all(lane ?? null) as Array<{ folder: string }>
      ).map((r) => r.folder);
    },
    runningTodoCounts(folder) {
      return db.query(`SELECT count(*) AS host,
        count(*) FILTER (WHERE folder=?1 AND lane='main') AS main,
        count(*) FILTER (WHERE folder=?1 AND lane='side' AND created_by<>'customer') AS side,
        count(*) FILTER (WHERE folder=?1 AND lane='side' AND created_by='customer') AS customer
        FROM project_todos WHERE status='running'`).get(folder) as { host: number; main: number; side: number; customer: number };
    },
    setTodoPaused(folder, reason, at = Date.now()) {
      if (reason === null) db.query(`DELETE FROM todo_paused WHERE folder = ?`).run(folder);
      else
        db.query(
          `INSERT INTO todo_paused (folder, reason, at) VALUES (?, ?, ?)
           ON CONFLICT(folder) DO UPDATE SET reason = excluded.reason, at = excluded.at`,
        ).run(folder, reason, at);
    },
    todoPaused(folder) {
      return (db.query(`SELECT reason, at FROM todo_paused WHERE folder = ?`).get(folder) as { reason: string; at: number } | null) ?? undefined;
    },
    listTodoPaused() {
      return db.query(`SELECT folder, reason, at FROM todo_paused ORDER BY at LIMIT ?`).all(PAGE_MAX) as Array<{ folder: string; reason: string; at: number }>;
    },

    // ---- Find the bug (WCCA W2, ledger v20) ----
    recordCause(c, at) {
      return writeTx(() => {
        const prev = (c.todoId !== undefined
          ? db.query(`SELECT COALESCE(MAX(revision), 0) AS m FROM causes WHERE todo_id = ?`).get(c.todoId)
          : db.query(`SELECT COALESCE(MAX(revision), 0) AS m FROM causes WHERE order_id = ?`).get(c.orderId)) as { m: number };
        const r = db
          .query(
            `INSERT INTO causes (order_id, todo_id, project, folder, revision, kind, status, file, line, cause_project, body, head_sha, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(
            c.orderId, c.todoId ?? null, c.project, c.folder, prev.m + 1, c.kind, c.kind === "no_defect" ? "no_defect" : "suspected",
            c.file ?? null, c.line ?? null, c.causeProject ?? null, JSON.stringify(c.body), c.headSha ?? null, at,
          ) as CauseDbRow;
        return mapCause(r)!;
      })();
    },
    causesFor(ref) {
      const rows = (ref.todoId !== undefined
        ? db.query(`SELECT * FROM causes WHERE todo_id = ? ORDER BY id`).all(ref.todoId)
        : db.query(`SELECT * FROM causes WHERE order_id = ? ORDER BY id`).all(ref.orderId)) as CauseDbRow[];
      return rows.map(mapCause).filter((x): x is CauseRow => x !== undefined);
    },
    latestCause(ref) {
      const all = ledger.causesFor(ref);
      return all[all.length - 1];
    },
    causeById(id) {
      const r = db.query(`SELECT * FROM causes WHERE id = ?`).get(id) as CauseDbRow | null;
      return r ? mapCause(r) : undefined;
    },
    hasSuspectedCause(ref) {
      return ledger.causesFor(ref).some((c) => c.status === "suspected" || c.status === "supported");
    },
    markCauseSupported(id, verificationId, at) {
      const r = db
        .query(`UPDATE causes SET status = 'supported', supported_at = ?, supported_by = ? WHERE id = ? AND status = 'suspected' RETURNING id`)
        .get(at, verificationId, id);
      return r !== null;
    },
    upsertIncidentFromSource(i, at) {
      if (isMonitorIncident(i)) throw Error("reserved incident source");
      return upsertIncident(i, at, false);
    },
    upsertMonitorIncident(i, at) {
      if (i.source !== MONITOR_INCIDENT_SOURCE ||
          !i.fingerprint.startsWith(MONITOR_INCIDENT_PREFIX) ||
          !/^[a-f0-9]{64}$/.test(i.fingerprint.slice(MONITOR_INCIDENT_PREFIX.length)) ||
          i.excerpt !== undefined || i.url !== undefined || i.traceId !== undefined || i.users !== undefined)
        throw Error("invalid monitor incident");
      return upsertIncident(i, at, true);
    },
    incidentById(id) {
      const r = db.query(`SELECT * FROM incidents WHERE id = ?`).get(id) as Record<string, unknown> | null;
      return r ? mapIncident(r) : undefined;
    },
    incidentByFingerprint(project, fingerprint) {
      const r = db.query(`SELECT * FROM incidents WHERE project = ? AND fingerprint = ?`).get(project, fingerprint) as Record<string, unknown> | null;
      return r ? mapIncident(r) : undefined;
    },
    listIncidents({ project, states, limit }) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (project !== undefined) { where.push("project = ?"); params.push(project); }
      if (states) {
        if (states.length === 0) return [];
        where.push(`state IN (${states.map(() => "?").join(", ")})`);
        params.push(...states);
      }
      params.push(limit);
      return (
        db.query(`SELECT * FROM incidents ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...params) as Array<Record<string, unknown>>
      ).map(mapIncident);
    },
    updateIncident(id, patch, at) {
      const sets: string[] = ["updated_at = ?"];
      const params: Array<string | number | null> = [at];
      for (const [key, col] of Object.entries(INCIDENT_COLUMNS)) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const v = (patch as Record<string, unknown>)[key];
        sets.push(`${col} = ?`);
        params.push(v === undefined || v === null ? null : (v as string | number));
      }
      params.push(id);
      db.query(`UPDATE incidents SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    },
    todosForIncident(id) {
      return (db.query(`SELECT * FROM project_todos WHERE incident_id = ? ORDER BY id`).all(id) as TodoDbRow[]).map(mapTodoRow);
    },
    // ---- Index the why (ledger v22) ----
    recordRunCommits(rows) {
      if (rows.length === 0) return 0;
      const ins = db.query(
        `INSERT OR IGNORE INTO run_commits (folder, sha, order_id, todo_id, thread_id, msg_id, committed_at, trailers, trailers_ok, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING 1 AS added`,
      );
      return writeTx(() => {
        let added = 0;
        for (const r of rows) {
          // `changes` would count the feed trigger's row too; RETURNING gives a row only when this insert happened.
          const row = ins.get(
            r.folder, r.sha, r.orderId, r.todoId ?? null, r.threadId ?? null, r.msgId ?? null, r.committedAt,
            r.trailers ? JSON.stringify(r.trailers) : null, r.trailersOk === undefined ? null : r.trailersOk ? 1 : 0, r.at,
          );
          if (row) added++;
        }
        return added;
      })();
    },
    runCommitsOf(folder, shas) {
      if (shas.length === 0) return [];
      return (
        db.query(`SELECT * FROM run_commits WHERE folder = ? AND sha IN (SELECT value FROM json_each(?)) ORDER BY sha, order_id`)
          .all(folder, JSON.stringify(shas)) as RunCommitDbRow[]
      ).map(mapRunCommit);
    },
    runCommitsForOrder(orderId) {
      return (db.query(`SELECT * FROM run_commits WHERE order_id = ? ORDER BY committed_at, sha`).all(orderId) as RunCommitDbRow[]).map(mapRunCommit);
    },
    recordCorrection(c) {
      return Number(
        db
          .query(
            `INSERT INTO corrections (kind, project, folder, order_id, todo_id, thread_id, msg_id, tool, pattern, note, ref, group_key, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            c.kind, c.project, c.folder ?? null, c.orderId ?? null, c.todoId ?? null, c.threadId ?? null, c.msgId ?? null,
            c.tool ?? null, c.pattern ?? null, c.note ?? null, c.ref ?? null, c.groupKey, c.at,
          ).lastInsertRowid,
      );
    },
    correctionsSince(since, opts = {}) {
      const where = ["at >= ?"];
      const params: Array<string | number> = [since];
      if (opts.project !== undefined) (where.push("project = ?"), params.push(opts.project));
      const limit = opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0 ? ` LIMIT ${Math.floor(opts.limit)}` : "";
      return (db.query(`SELECT * FROM corrections WHERE ${where.join(" AND ")} ORDER BY at, id${limit}`).all(...params) as CorrectionDbRow[]).map(mapCorrection);
    },
    markCorrectionsReviewed(ids, runId, at) {
      if (ids.length === 0) return 0;
      return db.query(`UPDATE corrections SET reviewed_at = ?, review_run = ? WHERE id IN (SELECT value FROM json_each(?))`).run(at, runId, JSON.stringify(ids)).changes;
    },
    linkCorrections(ids, proposalRef) {
      if (ids.length === 0) return 0;
      return db.query(`UPDATE corrections SET proposal = ? WHERE id IN (SELECT value FROM json_each(?))`).run(proposalRef, JSON.stringify(ids)).changes;
    },
    settleCorrections(proposalRef, outcome, _at) {
      return db.query(`UPDATE corrections SET outcome = ? WHERE proposal = ?`).run(outcome, proposalRef).changes;
    },
    lastResultLineAt(project) {
      const r = db.query(`SELECT max(at) AS at FROM messages WHERE project = ? AND kind = 'result'`).get(project) as { at: number | null };
      return r.at ?? undefined;
    },
    incidentFixFacts(id) {
      const r = db
        .query(
          `SELECT o.id AS order_id, oc.head_sha AS head_sha, oc.at AS at, oc.verification_id AS verification_id
             FROM project_todos t JOIN orders o ON o.todo_id = t.id JOIN outcomes oc ON oc.order_id = o.id
            WHERE t.incident_id = ? AND oc.verdict = 'ready' AND oc.head_sha IS NOT NULL
            ORDER BY oc.at DESC, o.rowid DESC LIMIT 1`,
        )
        .get(id) as { order_id: string; head_sha: string; at: number; verification_id: number | null } | null;
      if (!r) return undefined;
      const out: IncidentFixFacts = { orderId: r.order_id, headSha: r.head_sha, at: r.at };
      if (r.verification_id !== null) {
        out.verificationId = r.verification_id;
        const ev = ledger.verificationById(r.verification_id)?.evidence ?? [];
        const repro = ev.find((e) => e.kind === "reproduction" && e.name === "reproduced" && e.ok);
        const testPath = repro?.ref?.split(",")[0]?.trim();
        if (testPath) out.testPath = testPath;
        const m = /^cause:(\d+)$/.exec(ev.find((e) => (e.kind as string) === "cause" && e.ok)?.ref ?? "");
        if (m) out.causeId = Number(m[1]);
      }
      return out;
    },
    incidentTodosMadeSince(project, since) {
      return (db.query(`SELECT count(*) AS n FROM project_todos WHERE incident_id IS NOT NULL AND project = ? AND created_at >= ?`).get(project, since) as { n: number }).n;
    },
    incidentsOpenedInWindow(project, since, until) {
      return (db.query(`SELECT count(*) AS n FROM incidents WHERE project = ? AND opened_at >= ? AND opened_at < ?`).get(project, since, until) as { n: number }).n;
    },
    startLoopRun(r) {
      return (
        db
          .query(
            `INSERT INTO loop_runs (loop, folder, how, mode, observe, started_at, gate, gate_detail, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(r.loop, r.folder, r.how, r.mode, r.observe ? 1 : 0, r.startedAt, r.gate, r.gateDetail ?? null, r.threadId ?? null) as { id: number }
      ).id;
    },
    endLoopRun(id, e) {
      db.query(
        `UPDATE loop_runs SET ended_at = ?, outcome = ?, iterations = ?, tokens = ?, total_tokens = ?, cost_usd = ?, denials = ?, output = ?, detail = ?,
           gate = COALESCE(?, gate), gate_detail = COALESCE(?, gate_detail) WHERE id = ?`,
      ).run(
        e.endedAt, e.outcome, e.iterations ?? 0, e.tokens ? JSON.stringify(e.tokens) : null, totalTokens(e.tokens), e.costUsd ?? 0,
        e.denials ? JSON.stringify(e.denials) : null, e.output ? 1 : 0, e.detail ?? null, e.gate ?? null, e.gateDetail ?? null, id,
      );
    },
    loopDaySpend(name, dayStart) {
      const r = db
        .query(
          `SELECT count(*) AS fires, COALESCE(SUM(total_tokens), 0) AS tokens FROM loop_runs
            WHERE loop = ? AND started_at >= ? AND (outcome IS NULL OR outcome NOT IN ('gated', 'capped', 'gate-error'))`,
        )
        .get(name, dayStart) as { fires: number; tokens: number };
      return { fires: r.fires, tokens: r.tokens };
    },
    lastLoopRun(name) {
      const r = db.query(`SELECT * FROM loop_runs WHERE loop = ? ORDER BY started_at DESC, id DESC LIMIT 1`).get(name) as Record<string, unknown> | null;
      return r ? mapLoopRun(r) : undefined;
    },
    endedSince(since) {
      const loops = db.query(`SELECT outcome AS k, count(*) AS n FROM loop_runs WHERE ended_at >= ? AND outcome IS NOT NULL GROUP BY outcome`).all(since) as Array<{ k: string; n: number }>;
      const todos = db.query(`SELECT status AS k, count(*) AS n FROM project_todos WHERE ended_at >= ? GROUP BY status`).all(since) as Array<{ k: string; n: number }>;
      const map = (rows: Array<{ k: string; n: number }>): Record<string, number> => Object.fromEntries(rows.map((r) => [r.k, r.n]));
      return { loops: map(loops), todos: map(todos) };
    },
    loopRunsInWindow(folder, since, until, limit) {
      return (
        db.query(`SELECT * FROM loop_runs WHERE folder = ? AND started_at >= ? AND started_at < ? ORDER BY started_at, id LIMIT ?`).all(folder, since, until, limit) as Array<Record<string, unknown>>
      ).map(mapLoopRun);
    },
    pruneLoopRuns(before) {
      return db.query(`DELETE FROM loop_runs WHERE started_at < ? RETURNING id`).all(before).length;
    },
    getObserve(name) {
      const r = db.query(`SELECT observe FROM loop_state WHERE name = ?`).get(name) as { observe: number | null } | null;
      return r && r.observe !== null ? r.observe === 1 : undefined;
    },
    setObserve(name, on) {
      db.query(`INSERT INTO loop_state (name, observe) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET observe = excluded.observe`).run(name, on ? 1 : 0);
    },
    quietRuns(name) {
      const r = db.query(`SELECT quiet_runs FROM loop_state WHERE name = ?`).get(name) as { quiet_runs: number } | null;
      return r?.quiet_runs ?? 0;
    },
    setQuietRuns(name, n) {
      db.query(`INSERT INTO loop_state (name, quiet_runs) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET quiet_runs = excluded.quiet_runs`).run(name, n);
    },
    noticeDay(name, kind) {
      const r = db.query(`SELECT cap_notice_day, gate_notice_day FROM loop_state WHERE name = ?`).get(name) as
        | { cap_notice_day: string | null; gate_notice_day: string | null }
        | null;
      return (kind === "cap" ? r?.cap_notice_day : r?.gate_notice_day) ?? undefined;
    },
    setNoticeDay(name, kind, day) {
      const sql =
        kind === "cap"
          ? `INSERT INTO loop_state (name, cap_notice_day) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET cap_notice_day = excluded.cap_notice_day`
          : `INSERT INTO loop_state (name, gate_notice_day) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET gate_notice_day = excluded.gate_notice_day`;
      db.query(sql).run(name, day);
    },
    recordDeploySeen(project, folder, from, to, at, branch, extra) {
      ledger.recordEvent(DEPLOY_SEEN, {
        folder, at,
        data: {
          project, from, to, branch,
          ...(extra?.env !== undefined ? { env: extra.env } : {}), ...(extra?.by !== undefined ? { by: extra.by } : {}),
          ...(extra?.deployId !== undefined ? { deployId: extra.deployId } : {}), ...(extra?.digests !== undefined ? { digests: extra.digests } : {}),
        },
      });
    },
    deployHistory(project, limit, env) {
      const envSql = env === undefined ? "" : ` AND (json_extract(data, '$.env') = ? OR json_extract(data, '$.env') IS NULL)`;
      const params: Array<string | number> = [DEPLOY_SEEN, project, ...(env === undefined ? [] : [env]), limit];
      const rows = db
        .query(`SELECT at, data FROM events WHERE kind = ? AND json_extract(data, '$.project') = ?${envSql} ORDER BY at DESC, rowid DESC LIMIT ?`)
        .all(...params) as Array<{ at: number; data: string | null }>;
      const out: Array<{ from?: string; to: string; at: number }> = [];
      for (const r of rows) {
        const d = parseJson<{ from?: string; to?: string }>(r.data);
        if (typeof d?.to !== "string") continue;
        out.push({ ...(typeof d.from === "string" ? { from: d.from } : {}), to: d.to, at: r.at });
      }
      return out;
    },
    insertProposal(d, at) {
      return writeTx(() => {
        const open = db
          .query(`SELECT * FROM deploys WHERE project = ? AND env = ? AND state IN ${DEPLOY_OPEN_SQL}`)
          .all(d.project, d.env) as Array<Record<string, unknown>>;
        const same = open.find((r) => r.proposal_key === d.proposalKey);
        if (same) return { existing: mapDeploy(same) };
        const supersededIds: number[] = [];
        for (const r of open) {
          db.query(`UPDATE deploys SET state = 'superseded', updated_at = ?, ended_at = ? WHERE id = ?`).run(at, at, r.id as number);
          supersededIds.push(r.id as number);
        }
        const { cols, vals } = deployAssignments(d);
        const names = ["project", "folder", "env", "state", "created_at", "updated_at", ...cols];
        const row = db
          .query(`INSERT INTO deploys (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING *`)
          .get(d.project, d.folder, d.env, d.state ?? "checking", at, at, ...vals) as Record<string, unknown>;
        return { row: mapDeploy(row), supersededIds };
      })();
    },
    transitionDeploy(id, from, to, patch, at) {
      if (from.length === 0) return false;
      const { cols, vals } = deployAssignments(patch);
      const sets = ["state = ?", "updated_at = ?", ...cols.map((c) => `${c} = ?`)];
      try {
        const r = db
          .query(`UPDATE deploys SET ${sets.join(", ")} WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})`)
          .run(to, at, ...vals, id, ...from);
        return r.changes === 1;
      } catch (e) {
        if ((e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") return false; // the target is held by another row
        throw e;
      }
    },
    patchDeploy(id, state, patch, at) {
      const { cols, vals } = deployAssignments(patch);
      const sets = ["updated_at = ?", ...cols.map((c) => `${c} = ?`)];
      return db.query(`UPDATE deploys SET ${sets.join(", ")} WHERE id = ? AND state = ?`).run(at, ...vals, id, state).changes === 1;
    },
    deployById(id) {
      const r = db.query(`SELECT * FROM deploys WHERE id = ?`).get(id) as Record<string, unknown> | null;
      return r ? mapDeploy(r) : undefined;
    },
    activeDeploy(project, env) {
      const r = db.query(`SELECT * FROM deploys WHERE project = ? AND env = ? AND state IN ${DEPLOY_ACTIVE_SQL}`).get(project, env) as Record<string, unknown> | null;
      return r ? mapDeploy(r) : undefined;
    },
    openDeploy(project, env) {
      const r = db.query(`SELECT * FROM deploys WHERE project = ? AND env = ? AND state IN ${DEPLOY_OPEN_SQL}`).get(project, env) as Record<string, unknown> | null;
      return r ? mapDeploy(r) : undefined;
    },
    deploysFor(project, env, limit) {
      return (db.query(`SELECT * FROM deploys WHERE project = ? AND env = ? ORDER BY id DESC LIMIT ?`).all(project, env, limit) as Array<Record<string, unknown>>).map(mapDeploy);
    },
    deploysInStates(states) {
      if (states.length === 0) return [];
      return (db.query(`SELECT * FROM deploys WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY id`).all(...states) as Array<Record<string, unknown>>).map(mapDeploy);
    },
    deployMetrics(since) {
      return (db.query(`SELECT * FROM deploys WHERE created_at >= ? ORDER BY id`).all(since) as Array<Record<string, unknown>>).map(mapDeploy);
    },
    saveCatalogVersion(v) {
      return db
        .query(`INSERT OR IGNORE INTO catalog_versions (project, hash, folder, entry, warnings, branch, source_sha, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(v.project, v.hash, v.folder, v.entry === null ? null : JSON.stringify(v.entry), v.warnings ? JSON.stringify(v.warnings) : null,
          v.branch, v.sourceSha, v.seenAt).changes === 1;
    },
    catalogVersions(project) {
      return (db.query(`SELECT * FROM catalog_versions WHERE project = ? ORDER BY seen_at DESC, rowid DESC`).all(project) as Array<Record<string, unknown>>).map(mapCatalogVersion);
    },
    revisitCatalogVersion(project, hash, at) {
      return writeTx(() => {
        const row = db.query(`SELECT rowid AS rid, accepted_at FROM catalog_versions WHERE project = ? AND hash = ?`).get(project, hash) as { rid: number; accepted_at: number | null } | null;
        if (!row) return false as const;
        const latest = db.query(`SELECT rowid AS rid FROM catalog_versions WHERE project = ? AND accepted_at IS NOT NULL ORDER BY accepted_at DESC, rowid DESC LIMIT 1`).get(project) as { rid: number } | null;
        if (latest?.rid === row.rid) {
          db.query(`UPDATE catalog_versions SET seen_at = ? WHERE rowid = ?`).run(at, row.rid);
          return "current" as const;
        }
        db.query(`UPDATE catalog_versions SET seen_at = ?, accepted_at = NULL, accepted_by = NULL, rejected_at = NULL, rejected_by = NULL WHERE rowid = ?`).run(at, row.rid);
        return "waiting" as const;
      })();
    },
    acceptedCatalogs() {
      const rows = db
        .query(
          `SELECT c.* FROM catalog_versions c WHERE c.accepted_at IS NOT NULL AND c.rowid = (
             SELECT d.rowid FROM catalog_versions d WHERE d.project = c.project AND d.accepted_at IS NOT NULL
             ORDER BY d.accepted_at DESC, d.rowid DESC LIMIT 1) ORDER BY c.project`,
        )
        .all() as Array<Record<string, unknown>>;
      return rows.map(mapCatalogVersion).filter((r) => r.entry !== null);
    },
    waitingCatalogs() {
      const rows = db
        .query(
          `SELECT c.* FROM catalog_versions c WHERE c.accepted_at IS NULL AND c.rejected_at IS NULL AND c.rowid = (
             SELECT d.rowid FROM catalog_versions d WHERE d.project = c.project ORDER BY d.seen_at DESC, d.rowid DESC LIMIT 1)
           ORDER BY c.project`,
        )
        .all() as Array<Record<string, unknown>>;
      return rows.map(mapCatalogVersion);
    },
    acceptCatalog(project, hash, by, at) {
      return answerCatalog(db, "accepted", project, hash, by, at);
    },
    rejectCatalog(project, hash, by, at) {
      return answerCatalog(db, "rejected", project, hash, by, at);
    },
    insertChangeset(c, legs, at) {
      return writeTx(() => {
        const same = db.query(`SELECT id FROM changesets WHERE plan_hash = ? AND state IN ${CHANGESET_OPEN_SQL} ORDER BY id LIMIT 1`).get(c.planHash) as { id: number } | null;
        if (same) return { existing: same.id };
        const apis = JSON.stringify(c.apis);
        const supersededIds = (
          db.query(`SELECT id FROM changesets WHERE state = 'proposed' AND provider = ? AND apis = ? ORDER BY id`).all(c.provider, apis) as Array<{ id: number }>
        ).map((r) => r.id);
        for (const id of supersededIds) {
          db.query(`UPDATE changesets SET state = 'superseded', updated_at = ?, ended_at = ? WHERE id = ?`).run(at, at, id);
        }
        const { cols, vals } = colAssignments(CHANGESET_COLS, c);
        const names = ["title", "kind", "provider", "apis", "envs", "plan", "plan_hash", "state", "proposed_by", "created_at", "updated_at", ...cols];
        const { id } = db
          .query(`INSERT INTO changesets (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING id`)
          .get(c.title, c.kind, c.provider, apis, JSON.stringify(c.envs), JSON.stringify(c.plan), c.planHash, "proposed", c.proposedBy, at, at, ...vals) as { id: number };
        for (const l of legs) {
          db.query(
            `INSERT INTO changeset_legs (changeset_id, key, seq, project, folder, role, after, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(id, l.key, l.seq, l.project, l.folder, l.role, JSON.stringify(l.after), l.state ?? "held", at, at);
        }
        return { id, supersededIds };
      })();
    },
    transitionChangeset(id, from, to, patch, at) {
      if (from.length === 0) return false;
      const { cols, vals } = colAssignments(CHANGESET_COLS, patch);
      const sets = ["state = ?", "updated_at = ?", `ended_at = CASE WHEN ? IN ${CHANGESET_FINAL_SQL} THEN ? ELSE ended_at END`, ...cols.map((c) => `${c} = ?`)];
      return db
        .query(`UPDATE changesets SET ${sets.join(", ")} WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})`)
        .run(to, at, to, at, ...vals, id, ...from).changes === 1;
    },
    changesetById(id) {
      const r = db.query(`SELECT * FROM changesets WHERE id = ?`).get(id) as Record<string, unknown> | null;
      return r ? mapChangeset(r) : undefined;
    },
    changesetsInStates(states) {
      if (states.length === 0) return [];
      return (db.query(`SELECT * FROM changesets WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY id`).all(...states) as Array<Record<string, unknown>>).map(mapChangeset);
    },
    openChangesetsOn(apis) {
      if (apis.length === 0) return [];
      return (
        db
          .query(`SELECT * FROM changesets WHERE state IN ${CHANGESET_OPEN_SQL} AND EXISTS (SELECT 1 FROM json_each(changesets.apis) WHERE value IN (${apis.map(() => "?").join(", ")})) ORDER BY id`)
          .all(...apis) as Array<Record<string, unknown>>
      ).map(mapChangeset);
    },
    legsOf(changesetId) {
      return (db.query(`SELECT * FROM changeset_legs WHERE changeset_id = ? ORDER BY seq, id`).all(changesetId) as Array<Record<string, unknown>>).map(mapLeg);
    },
    transitionLeg(id, from, to, patch, at) {
      if (from.length === 0) return false;
      const { cols, vals } = colAssignments(LEG_COLS, patch);
      const ends = LEG_FINAL_STATES.includes(to) && patch.endedAt === undefined;
      const sets = ["state = ?", "updated_at = ?", ...(ends ? ["ended_at = ?"] : []), ...cols.map((c) => `${c} = ?`)];
      return db
        .query(`UPDATE changeset_legs SET ${sets.join(", ")} WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})`)
        .run(to, at, ...(ends ? [at] : []), ...vals, id, ...from).changes === 1;
    },
    patchLeg(id, state, patch, at) {
      const { cols, vals } = colAssignments(LEG_COLS, patch);
      const sets = ["updated_at = ?", ...cols.map((c) => `${c} = ?`)];
      return db.query(`UPDATE changeset_legs SET ${sets.join(", ")} WHERE id = ? AND state = ?`).run(at, ...vals, id, state).changes === 1;
    },
    cancelledWithLegsIn(legStates) {
      if (legStates.length === 0) return [];
      return (
        db
          .query(`SELECT * FROM changesets WHERE state = 'cancelled' AND EXISTS (SELECT 1 FROM changeset_legs WHERE changeset_id = changesets.id AND state IN (${legStates.map(() => "?").join(", ")})) ORDER BY id`)
          .all(...legStates) as Array<Record<string, unknown>>
      ).map(mapChangeset);
    },
    legsOfProject(project, limit = 50) {
      return (db.query(`SELECT * FROM changeset_legs WHERE project = ? ORDER BY id DESC LIMIT ?`).all(project, clampPage(limit)) as Array<Record<string, unknown>>).map(mapLeg);
    },
    legByTodo(todoId) {
      const r = db
        .query(`SELECT * FROM changeset_legs WHERE todo_id = ?1 OR id = (SELECT changeset_leg_id FROM project_todos WHERE id = ?1) ORDER BY (todo_id = ?1) DESC, id DESC LIMIT 1`)
        .get(todoId) as Record<string, unknown> | null;
      return r ? mapLeg(r) : undefined;
    },
    openTodoForLeg(legId) {
      const r = db
        .query(`SELECT * FROM project_todos WHERE changeset_leg_id = ? AND status IN ('queued', 'running', 'retry', 'waiting', 'awaiting-acceptance') ORDER BY id DESC LIMIT 1`)
        .get(legId) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    todoForLeg(legId) {
      const r = db.query(`SELECT * FROM project_todos WHERE changeset_leg_id = ? ORDER BY id DESC LIMIT 1`).get(legId) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    moveLegLink(fromTodoId, toTodoId) {
      writeTx(() => {
        const r = db.query(`SELECT changeset_leg_id AS id FROM project_todos WHERE id = ?`).get(fromTodoId) as { id: number | null } | null;
        if (r?.id === null || r?.id === undefined) return;
        db.query(`UPDATE project_todos SET changeset_leg_id = NULL WHERE id = ?`).run(fromTodoId);
        db.query(`UPDATE project_todos SET changeset_leg_id = ? WHERE id = ? AND changeset_leg_id IS NULL`).run(r.id, toTodoId);
      })();
    },
    cellGet(key, now, retryMs) {
      const r = db
        .query(
          `SELECT * FROM compat_cells WHERE consumer = ? AND consumer_sha = ? AND api = ? AND contract_hash = ? AND env = ? AND policy_hash = ?
             AND NOT (result = 'unavailable' AND at < ?)`,
        )
        .get(key.consumer, key.consumerSha, key.api, key.contractHash, key.env, key.policyHash, now - retryMs) as Record<string, unknown> | null;
      return r ? mapCell(r) : undefined;
    },
    cellPut(row) {
      db.query(
        `INSERT OR REPLACE INTO compat_cells (consumer, consumer_sha, api, contract_hash, env, policy_hash, provider, provider_sha, result, reason, verification_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(row.consumer, row.consumerSha, row.api, row.contractHash, row.env, row.policyHash, row.provider, row.providerSha, row.result,
        row.reason ?? null, row.verificationId ?? null, row.at);
    },
    cellsForApi(api, env) {
      const rows = env === undefined
        ? db.query(`SELECT * FROM compat_cells WHERE api = ? ORDER BY at DESC, rowid DESC`).all(api)
        : db.query(`SELECT * FROM compat_cells WHERE api = ? AND env = ? ORDER BY at DESC, rowid DESC`).all(api, env);
      return (rows as Array<Record<string, unknown>>).map(mapCell);
    },
    changesetMetrics(since, until) {
      const tally = (sql: string): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const r of db.query(sql).all(since, until) as Array<{ k: string; n: number }>) out[r.k] = r.n;
        return out;
      };
      return {
        changesets: tally(`SELECT state AS k, count(*) AS n FROM changesets WHERE created_at >= ? AND created_at < ? GROUP BY state`),
        legs: tally(`SELECT state AS k, count(*) AS n FROM changeset_legs WHERE created_at >= ? AND created_at < ? GROUP BY state`),
        cells: tally(`SELECT result AS k, count(*) AS n FROM compat_cells WHERE at >= ? AND at < ? GROUP BY result`),
      };
    },
    ensureHostRow(name, env, at) {
      db.query(`INSERT OR IGNORE INTO hosts (name, env, updated_at) VALUES (?, ?, ?)`).run(name, env, at);
    },
    upsertHostStatus(name, facts, at, opts) {
      // `keepOkAt`: a cut-short status answer carries no status, so it must not make the stored one look fresh.
      const sets = opts?.keepOkAt ? ["reachable = 1", "fails = 0", "updated_at = ?"] : ["reachable = 1", "fails = 0", "last_ok_at = ?", "updated_at = ?"];
      const vals: Array<string | number | null> = opts?.keepOkAt ? [at] : [at, at];
      for (const [k, c] of HOST_FACT_COLS) {
        const v = facts[k];
        if (v !== undefined) { sets.push(`${c} = ?`); vals.push(v as string | number); }
      }
      if (facts.status !== undefined) { sets.push("status = ?"); vals.push(JSON.stringify(facts.status)); }
      db.query(`UPDATE hosts SET ${sets.join(", ")} WHERE name = ?`).run(...vals, name);
    },
    recordHostFailure(name, error, at) {
      const r = db
        .query(`UPDATE hosts SET reachable = 0, fails = fails + 1, last_error = ?, last_error_at = ?, updated_at = ? WHERE name = ? RETURNING fails`)
        .get(error, at, at, name) as { fails: number } | null;
      return r?.fails ?? 0;
    },
    hostRow(name) {
      const r = db.query(`SELECT * FROM hosts WHERE name = ?`).get(name) as Record<string, unknown> | null;
      return r ? mapHost(r) : undefined;
    },
    hostRows() {
      return (db.query(`SELECT * FROM hosts ORDER BY name`).all() as Array<Record<string, unknown>>).map(mapHost);
    },
    freezeHost(name, reason, at) {
      db.query(`UPDATE hosts SET frozen = 1, frozen_reason = ?, frozen_at = ?, updated_at = ? WHERE name = ?`).run(reason, at, at, name);
    },
    ackHost(name, by, at) {
      db.query(`UPDATE hosts SET frozen = 0, acked_by = ?, acked_at = ?, updated_at = ? WHERE name = ?`).run(by, at, at, name);
    },
    policyRows() {
      return (db.query(`SELECT * FROM policy_rules ORDER BY id`).all() as Array<Record<string, unknown>>).map(mapRule);
    },
    ensureBuiltinRules(rows, at) {
      const ins = db.query(
        `INSERT OR IGNORE INTO policy_rules (rule_key, origin, matcher, effect, project, note, created_by, created_at) VALUES (?, 'builtin', ?, ?, ?, ?, 'engine', ?)`,
      );
      writeTx(() => { for (const r of rows) ins.run(r.ruleKey, JSON.stringify(r.matcher), r.effect, r.project ?? null, r.note ?? null, at); })();
    },
    setRuleEffect(key, effect, by, at) {
      return db.query(`UPDATE policy_rules SET effect = ?, updated_by = ?, updated_at = ? WHERE rule_key = ?`).run(effect, by, at, key).changes === 1;
    },
    addOperatorRule(r, at) {
      return writeTx(() => {
        const tmp = `op-pending-${crypto.randomUUID()}`;
        const row = db
          .query(`INSERT INTO policy_rules (rule_key, origin, matcher, effect, project, note, created_by, created_at) VALUES (?, 'operator', ?, ?, ?, ?, ?, ?) RETURNING id`)
          .get(tmp, JSON.stringify(r.matcher), r.effect, r.project ?? null, r.note ?? null, r.createdBy, at) as { id: number };
        const key = `op-${row.id}`;
        db.query(`UPDATE policy_rules SET rule_key = ? WHERE id = ?`).run(key, row.id);
        return key;
      })();
    },
    removeOperatorRule(key) {
      return db.query(`DELETE FROM policy_rules WHERE rule_key = ? AND origin = 'operator'`).run(key).changes === 1;
    },
    passingVerificationAt(folder, sha, policyHash) {
      const r = db
        .query(`SELECT MAX(ended_at) AS at FROM verifications WHERE folder = ? AND head_sha = ? AND policy_hash = ? AND result = 'pass'`)
        .get(folder, sha, policyHash) as { at: number | null } | null;
      return r?.at ?? undefined;
    },
    eventsInWindow({ kinds, folder, project, since, until, limit, newestFirst }) {
      if (kinds.length === 0) return [];
      const where = [`kind IN (${kinds.map(() => "?").join(", ")})`, "at >= ?", "at < ?"];
      const params: Array<string | number> = [...kinds, since, until];
      if (folder !== undefined) { where.push("folder = ?"); params.push(folder); }
      if (project !== undefined) { where.push("json_extract(data, '$.project') = ?"); params.push(project); }
      params.push(limit);
      return (
        db.query(`SELECT kind, at, order_id, session_id, folder, data FROM events WHERE ${where.join(" AND ")} ORDER BY ${newestFirst ? "at DESC, rowid DESC" : "at, rowid"} LIMIT ?`).all(...params) as Parameters<typeof mapEventRow>[0][]
      ).map(mapEventRow);
    },
    toolActionsInWindow(folder, since, until, verdicts, limit) {
      if (verdicts.length === 0) return [];
      return (
        db
          .query(
            `SELECT order_id, tool, label, verdict, at FROM tool_actions
              WHERE folder = ? AND at >= ? AND at < ? AND verdict IN (${verdicts.map(() => "?").join(", ")}) ORDER BY at, id LIMIT ?`,
          )
          .all(folder, since, until, ...verdicts, limit) as Array<{ order_id: string; tool: string; label: string; verdict: string; at: number }>
      ).map((r) => ({ orderId: r.order_id, tool: r.tool, label: r.label, verdict: r.verdict, at: r.at }));
    },
    ordersInWindow(folder, since, until, limit) {
      return (
        db
          .query(
            `SELECT o.id AS id, o.created_at AS created_at, oc.verdict AS verdict, oc.head_sha AS head_sha
               FROM orders o LEFT JOIN outcomes oc ON oc.order_id = o.id
              WHERE o.folder = ? AND o.created_at >= ? AND o.created_at < ? ORDER BY o.created_at, o.rowid LIMIT ?`,
          )
          .all(folder, since, until, limit) as Array<{ id: string; created_at: number; verdict: string | null; head_sha: string | null }>
      ).map((r) => ({ id: r.id, createdAt: r.created_at, ...(r.verdict ? { verdict: r.verdict } : {}), ...(r.head_sha ? { headSha: r.head_sha } : {}) }));
    },
    autoApprovalsInWindow(folder, since, until, limit) {
      return (
        db
          .query(
            `SELECT a.order_id AS order_id, a.reason AS reason, a.at AS at FROM auto_approvals a JOIN orders o ON o.id = a.order_id
              WHERE o.folder = ? AND a.at >= ? AND a.at < ? ORDER BY a.at, a.rowid LIMIT ?`,
          )
          .all(folder, since, until, limit) as Array<{ order_id: string; reason: string; at: number }>
      ).map((r) => ({ orderId: r.order_id, reason: r.reason, at: r.at }));
    },
    // ---- PR links (ADR-0097, ledger v21) ----
    upsertPrLink(i, at = Date.now()) {
      const r = db
        .query(
          `INSERT INTO pr_links (repo, number, project, folder, origin, title, url, head_branch, base_branch, head_sha,
                                 todo_id, order_id, sdk_session_id, sdk_provider, thread_id, state, rounds, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)
           ON CONFLICT (repo, number) DO UPDATE SET
             title = excluded.title, url = excluded.url, head_branch = excluded.head_branch, base_branch = excluded.base_branch,
             head_sha = COALESCE(excluded.head_sha, head_sha), updated_at = excluded.updated_at
           RETURNING *`,
        )
        .get(
          i.repo, i.number, i.project, i.folder, i.origin, i.title, i.url, i.headBranch, i.baseBranch, i.headSha ?? null,
          i.todoId ?? null, i.orderId ?? null, i.sdkSessionId ?? null, i.sdkProvider ?? null, i.threadId ?? null, at, at,
        ) as PrLinkDbRow;
      return mapPrLink(r);
    },
    prLinkById(id) {
      const r = db.query(`SELECT * FROM pr_links WHERE id = ?`).get(id) as PrLinkDbRow | null;
      return r ? mapPrLink(r) : undefined;
    },
    prLinkByPr(repo, number) {
      const r = db.query(`SELECT * FROM pr_links WHERE repo = ? AND number = ?`).get(repo, number) as PrLinkDbRow | null;
      return r ? mapPrLink(r) : undefined;
    },
    prLinks({ state, project, folder, limit }) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (state !== undefined) { where.push("state = ?"); params.push(state); }
      if (project !== undefined) { where.push("project = ?"); params.push(project); }
      if (folder !== undefined) { where.push("folder = ?"); params.push(folder); }
      if (limit !== undefined) params.push(Math.max(0, Math.min(PAGE_MAX, limit)));
      return (db.query(`SELECT * FROM pr_links ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ${limit === undefined ? "" : "LIMIT ?"}`).all(...params) as PrLinkDbRow[]).map(mapPrLink);
    },
    updatePrLink(id, patch, at = Date.now()) {
      const set = (Object.keys(PR_LINK_COLUMNS) as Array<keyof PrLinkPatch>).filter((k) => patch[k] !== undefined);
      if (set.length === 0) return;
      db.query(`UPDATE pr_links SET ${set.map((k) => `${PR_LINK_COLUMNS[k]} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(
        ...set.map((k) => patch[k] as string | number | null), at, id,
      );
    },
    resumePrLink(id, at) {
      return db.query(`UPDATE pr_links SET state = 'open', paused_reason = NULL, rounds_base = rounds, updated_at = ? WHERE id = ? AND state = 'paused'`).run(at, id).changes > 0;
    },
    claimNotice(id, at) {
      return db.query(`UPDATE pr_links SET notice_claimed_at = ? WHERE id = ? AND notice_claimed_at IS NULL`).run(at, id).changes > 0;
    },
    markNoticeSent(id, at) {
      db.query(`UPDATE pr_links SET notice_sent_at = ? WHERE id = ?`).run(at, id);
    },
    clearNoticeClaim(id) {
      db.query(`UPDATE pr_links SET notice_claimed_at = NULL WHERE id = ? AND notice_sent_at IS NULL`).run(id);
    },
    unsentNotices() {
      return (db.query(`SELECT * FROM pr_links WHERE notice_claimed_at IS NOT NULL AND notice_sent_at IS NULL ORDER BY id`).all() as PrLinkDbRow[]).map(mapPrLink);
    },
    insertPrEvents(linkId, drafts, at) {
      const ins = db.query(
        `INSERT OR IGNORE INTO pr_events (link_id, key, kind, head_sha, author, association, state, reason, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      return writeTx(() => {
        const fresh: string[] = [];
        for (const d of drafts) {
          const r = ins.run(linkId, d.key, d.kind, d.headSha ?? null, d.author ?? null, d.association ?? null, d.state, d.reason ?? null, at);
          if (r.changes > 0) fresh.push(d.key);
        }
        return fresh;
      })();
    },
    prEvents(linkId, states, exact) {
      const q = states?.length ? ` AND state IN (${states.map(() => "?").join(", ")})` : "";
      const tail = exact ? " AND head_sha = ? ORDER BY rowid DESC LIMIT ?" : " ORDER BY rowid";
      return (db.query(`SELECT * FROM pr_events WHERE link_id = ?${q}${tail}`)
        .all(linkId, ...(states ?? []), ...(exact ? [exact.head, Math.max(0, Math.min(PAGE_MAX, exact.limit))] : [])) as PrEventDbRow[]).map(mapPrEvent);
    },
    queueRound(linkId, at, maxRounds) {
      return writeTx(() => {
        const link = db.query(`SELECT state, rounds, rounds_base FROM pr_links WHERE id = ?`).get(linkId) as { state: string; rounds: number; rounds_base: number } | null;
        if (!link || link.state !== "open") return undefined;
        const n = (db.query(`SELECT count(*) AS n FROM pr_events WHERE link_id = ? AND state = 'new'`).get(linkId) as { n: number }).n;
        if (n === 0) return undefined;
        if (maxRounds > 0 && link.rounds - link.rounds_base >= maxRounds) {
          db.query(`UPDATE pr_links SET state = 'paused', paused_reason = 'max_rounds', updated_at = ? WHERE id = ?`).run(at, linkId);
          return { paused: true as const };
        }
        const round = link.rounds + 1;
        db.query(`UPDATE pr_links SET rounds = ?, updated_at = ? WHERE id = ?`).run(round, at, linkId);
        db.query(`UPDATE pr_events SET state = 'queued', round = ? WHERE link_id = ? AND state = 'new'`).run(round, linkId);
        return { round };
      })();
    },
    releasePrRound(linkId, round, at) {
      writeTx(() => {
        db.query(`UPDATE pr_events SET state = 'new', round = NULL WHERE link_id = ? AND state = 'queued' AND round = ?`).run(linkId, round);
        db.query(`UPDATE pr_links SET rounds = ?, delivered_round = MIN(delivered_round, ?), updated_at = ? WHERE id = ? AND rounds = ?`).run(round - 1, round - 1, at, linkId, round);
        db.query(`UPDATE project_todos SET pr_cont = 1 WHERE pr_link_id = ? AND pr_round = ? AND pr_cont IS NULL`).run(linkId, round);
      })();
    },
    skipEvents(linkId, keys, reason) {
      if (keys.length === 0) return;
      db.query(`UPDATE pr_events SET state = 'skipped', reason = ? WHERE link_id = ? AND state = 'new' AND key IN (${keys.map(() => "?").join(", ")})`).run(reason, linkId, ...keys);
    },
    todoForRound(linkId, round) {
      const r = db.query(`SELECT * FROM project_todos WHERE pr_link_id = ? AND pr_round = ? AND pr_cont IS NULL`).get(linkId, round) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    openRoundTodo(linkId) {
      const r = db
        .query(`SELECT * FROM project_todos WHERE pr_link_id = ? AND status IN ('queued', 'running', 'retry', 'awaiting-acceptance', 'waiting') ORDER BY pr_round DESC, id DESC LIMIT 1`)
        .get(linkId) as TodoDbRow | null;
      return r ? mapTodoRow(r) : undefined;
    },
    ordersByHeads(shas) {
      if (shas.length === 0) return [];
      const rows = db
        .query(
          `SELECT o.id AS id, o.todo_id AS todo_id, o.sdk_session_id AS sdk_session_id, o.sdk_provider AS sdk_provider,
                  COALESCE(o.thread_id, t.thread_id) AS thread_id, COALESCE(t.project, '') AS project, o.folder AS folder,
                  x.head_sha AS head_sha, x.at AS at, o.base_sha AS base_sha, o.created_at AS started_at
             FROM outcomes x JOIN orders o ON o.id = x.order_id LEFT JOIN project_todos t ON t.id = o.todo_id
            WHERE x.head_sha IN (${shas.map(() => "?").join(", ")})
              AND o.base_sha IS NOT NULL AND o.base_sha != x.head_sha
            ORDER BY x.at DESC, o.rowid DESC LIMIT ?`,
        )
        .all(...shas, shas.length * ORDERS_PER_HEAD) as Array<{
          id: string; todo_id: number | null; sdk_session_id: string | null; sdk_provider: string | null; thread_id: number | null;
          project: string; folder: string; head_sha: string; at: number; base_sha: string; started_at: number;
        }>;
      return rows.map((r) => ({
        orderId: r.id,
        ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
        ...(r.sdk_session_id ? { sdkSessionId: r.sdk_session_id } : {}),
        ...(r.sdk_provider ? { sdkProvider: r.sdk_provider as Provider } : {}),
        ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
        project: r.project, folder: r.folder, headSha: r.head_sha, at: r.at, baseSha: r.base_sha, startedAt: r.started_at,
      }));
    },
  };
  return ledger;

  /** Amortised retention for the low-volume decisions queue: only ever drop CLOSED
   *  (answered/dismissed) rows past the keep-window; OPEN rows are never pruned. Runs every
   *  DECISIONS_PRUNE_INTERVAL closes so the common resolve/dismiss stays a single UPDATE. */
  function pruneDecisions(): void {
    if (++decisionCloses % DECISIONS_PRUNE_INTERVAL !== 0) return;
    db.query(
      `DELETE FROM decisions WHERE status != 'open' AND rowid NOT IN (
         SELECT rowid FROM decisions WHERE status != 'open' ORDER BY COALESCE(answered_at, created_at) DESC, rowid DESC LIMIT ?
       )`,
    ).run(decisionsKeep);
  }
}

/** The columns a MessageRow is read from; callers append WHERE/ORDER. */
/** The decision columns the settle facts read (ADR-0038/0053). */
const SETTLE_COLS = `id, question, created_at, status, folder, order_id, options, spec`;
interface SettleDbRow {
  id: string;
  question: string;
  created_at: number;
  status: string;
  folder: string | null;
  order_id: string | null;
  options: string | null;
  spec: string | null;
}
const MESSAGE_COLS = `SELECT id, chat_id, role, content, at, thread_id, cause_id, surface, channel_msg_id, project, folder, order_id, kind, priority FROM messages`;

/** The change-feed page read (ADR-0067); `_explain` checks it walks the primary key. */
const SQL_HISTORY_FEED = `SELECT id, tbl, key, op, at FROM history_feed WHERE id > ? ORDER BY id LIMIT ?`;

/** A history page size, clamped to 1..HISTORY_PAGE_MAX (a bad value is one full page). */
function clampHistoryPage(limit: number): number {
  return Number.isFinite(limit) ? Math.max(1, Math.min(HISTORY_PAGE_MAX, Math.floor(limit))) : HISTORY_PAGE_MAX;
}

/** How each history table is read (ADR-0067): its SELECT, its key column, and the source condition —
 *  the same rows the v17 feed triggers watch (attention items of `note`/`github`/`git`; operator lines
 *  that are not engine-surface, and digests). `map` gives the key as text, as the feed stores it. */
const HISTORY_SOURCES: { [T in HistoryTable]: { select: string; key: string; intKey: boolean; where?: string; map(r: unknown): { key: string; row: HistoryRowMap[T] } } } = {
  orders: {
    select: `SELECT o.id, o.source, o.folder, o.task, o.chat_id, o.created_at, o.thread_id, o.cause_msg_id, o.parent_order_id,
               (SELECT t.id FROM project_todos t WHERE t.order_id = o.id ORDER BY t.id DESC LIMIT 1) AS todo_id
             FROM orders o`,
    key: "o.id",
    intKey: false,
    map(raw) {
      const r = raw as {
        id: string; source: string; folder: string; task: string; chat_id: number; created_at: number;
        thread_id: number | null; cause_msg_id: number | null; parent_order_id: string | null; todo_id: number | null;
      };
      return {
        key: r.id,
        row: {
          id: r.id, source: r.source, folder: r.folder, task: r.task, chatId: r.chat_id, createdAt: r.created_at,
          ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
          ...(r.cause_msg_id !== null ? { causeMsgId: r.cause_msg_id } : {}),
          ...(r.parent_order_id !== null ? { parentOrderId: r.parent_order_id } : {}),
          ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
        },
      };
    },
  },
  outcomes: {
    select: `SELECT order_id, status, summary, at FROM outcomes`,
    key: "order_id",
    intKey: false,
    map(raw) {
      const r = raw as { order_id: string; status: string; summary: string | null; at: number };
      return { key: r.order_id, row: { orderId: r.order_id, status: r.status, summary: r.summary ?? "", at: r.at } };
    },
  },
  project_todos: {
    select: `SELECT * FROM project_todos`,
    key: "id",
    intKey: true,
    map(raw) {
      const r = raw as TodoDbRow;
      return { key: String(r.id), row: { ...mapTodoRow(r), ...(r.thread_id !== null ? { threadId: r.thread_id } : {}) } };
    },
  },
  plans: {
    select: `SELECT * FROM plans`,
    key: "id",
    intKey: true,
    map(raw) {
      const r = raw as PlanDbRow;
      return { key: String(r.id), row: mapPlanRow(r) };
    },
  },
  attention_items: {
    select: `SELECT * FROM attention_items`,
    key: "id",
    intKey: true,
    where: `source IN ('note', 'github', 'git')`,
    map(raw) {
      const r = raw as AttentionDbRow;
      return { key: String(r.id), row: mapAttentionRow(r) };
    },
  },
  decisions: {
    select: `SELECT * FROM decisions`,
    key: "id",
    intKey: false,
    map(raw) {
      const r = raw as DecisionDbRow;
      return { key: r.id, row: { ...mapDecisionRow(r), ...(r.thread_id !== null ? { threadId: r.thread_id } : {}) } };
    },
  },
  messages: {
    select: MESSAGE_COLS,
    key: "id",
    intKey: true,
    where: `(role = 'user' AND coalesce(surface, '') <> 'engine') OR kind = 'digest'`,
    map(raw) {
      const r = raw as MessageDbRow;
      return { key: String(r.id), row: mapMessageRow(r) };
    },
  },
  incidents: {
    select: `SELECT * FROM incidents`,
    key: "id",
    intKey: true,
    map(raw) {
      const r = raw as Record<string, unknown>;
      return { key: String(r.id), row: mapIncident(r) };
    },
  },
  causes: {
    select: `SELECT * FROM causes`,
    key: "id",
    intKey: true,
    // A cause whose body is not a JSON object is invisible (fail closed, as in every cause reader). It is left out
    // here, not dropped after the read, so a scan page keeps its size and the cursor keeps moving.
    where: `CASE WHEN json_valid(body) THEN json_type(body) = 'object' ELSE 0 END`,
    map(raw) {
      const r = raw as CauseDbRow;
      return { key: String(r.id), row: mapCause(r) as CauseRow };
    },
  },
  // One row per commit (the newest record of it); the key is the feed key `folder U+001F sha`.
  run_commits: {
    select: `SELECT r.* FROM run_commits r`,
    key: "(r.folder || char(31) || r.sha)",
    intKey: false,
    where: `r.rowid = (SELECT x.rowid FROM run_commits x WHERE x.folder = r.folder AND x.sha = r.sha ORDER BY x.at DESC, x.order_id LIMIT 1)`,
    map(raw) {
      const r = raw as RunCommitDbRow;
      return { key: `${r.folder}\u001F${r.sha}`, row: mapRunCommit(r) };
    },
  },
};
interface PlanDbRow {
  source: PlanRow["source"] | null; exact_sha256: string | null;
  id: number; project: string; folder: string; path: string; title: string; sha256: string; status: string;
  steps_total: number; steps_done: number; thread_id: number | null; order_id: string | null;
  todo_id: number | null; decision_id: string | null; created_at: number; updated_at: number; sent_at: number | null;
  version: number; sent_sha256: string | null;
  gate: string | null; held_at: number | null; done_sha: string | null;
  card_chat_id: number | null; card_message_id: number | null;
}

function mapPlanRow(r: PlanDbRow): PlanRow {
  return {
    id: r.id, project: r.project, folder: r.folder, path: r.path, title: r.title, sha256: r.sha256,
    ...(r.source ? { source: r.source } : {}), ...(r.exact_sha256 ? { exactSha256: r.exact_sha256 } : {}),
    status: r.status as PlanStatus, stepsTotal: r.steps_total, stepsDone: r.steps_done,
    ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    ...(r.order_id !== null ? { orderId: r.order_id } : {}),
    ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
    ...(r.decision_id !== null ? { decisionId: r.decision_id } : {}),
    createdAt: r.created_at, updatedAt: r.updated_at,
    ...(r.sent_at !== null ? { sentAt: r.sent_at } : {}),
    version: r.version,
    ...(r.sent_sha256 !== null ? { sentSha256: r.sent_sha256 } : {}),
    ...(r.gate === "approval" || r.gate === "info" ? { gate: r.gate } : {}),
    ...(r.held_at !== null ? { heldAt: r.held_at } : {}),
    ...(r.done_sha !== null ? { doneSha: r.done_sha } : {}),
    ...(r.card_chat_id !== null && r.card_message_id !== null ? { cardChatId: r.card_chat_id, cardMessageId: r.card_message_id } : {}),
  };
}

/** A requested page size, clamped to 1..PAGE_MAX (a bad value is one page of PAGE_MAX). */
function clampPage(limit: number): number {
  return Number.isFinite(limit) ? Math.max(1, Math.min(PAGE_MAX, Math.floor(limit))) : PAGE_MAX;
}

/** A thread-list cursor `<updatedAt>.<id>`; anything else is no cursor (the first page). */
function parseThreadCursor(s: string | undefined): { at: number; id: number } | undefined {
  const m = s ? /^(\d+)\.(\d+)$/.exec(s) : null;
  return m ? { at: Number(m[1]), id: Number(m[2]) } : undefined;
}

/** The thread-list query (one builder, so `_explain` checks the SQL the console runs). Only the
 *  filters that are set become conditions, so SQLite can pick the matching index; one extra row
 *  tells the caller there is a next page. */
function threadListQuery(f: ThreadFilter, cursor: { at: number; id: number } | undefined, limit: number, id?: number): { sql: string; params: Array<string | number> } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (id !== undefined) (where.push("t.id = ?"), params.push(id));
  if (f.project !== undefined && f.state === "waiting") {
    // Waiting is counted per DECISION project (ADR-0054): a gold question on an eticket thread makes
    // it wait for gold, not eticket. A thread waiting with no open decision (an approval) counts for
    // its own project.
    where.push(
      `(EXISTS (SELECT 1 FROM decisions d WHERE d.thread_id = t.id AND d.status = 'open' AND COALESCE(d.project, t.project) = ?)
        OR (t.project = ? AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.thread_id = t.id AND d.status = 'open')))`,
    );
    params.push(f.project, f.project);
  } else if (f.project !== undefined) (where.push("t.project = ?"), params.push(f.project));
  if (f.state !== undefined) (where.push("t.state = ?"), params.push(f.state));
  if (f.origin !== undefined) (where.push("t.origin = ?"), params.push(f.origin));
  if (f.since !== undefined) (where.push("t.updated_at >= ?"), params.push(f.since));
  if (cursor) (where.push("(t.updated_at, t.id) < (?, ?)"), params.push(cursor.at, cursor.id));
  if (f.q !== undefined) {
    where.push("t.id IN (SELECT m.thread_id FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH ?)");
    params.push(safeFtsQuery(f.q));
  }
  params.push(limit + 1);
  const sql = `SELECT t.*,
      (SELECT count(*) FROM messages m WHERE m.thread_id = t.id) AS messages,
      (SELECT count(*) FROM decisions d WHERE d.thread_id = t.id AND d.status = 'open') AS open_decisions,
      (SELECT count(*) FROM project_todos p WHERE p.thread_id = t.id AND p.status IN ('queued', 'running', 'retry', 'waiting')) AS active_todos
    FROM threads t${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
    ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`;
  return { sql, params };
}

/** A thread page below a keyset cursor — the hot path `_explain` checks uses idx_messages_thread. */
const SQL_THREAD_PAGE_BEFORE = `${MESSAGE_COLS} WHERE thread_id = ? AND id < ? ORDER BY id DESC LIMIT ?`;

interface MessageDbRow {
  id: number;
  chat_id: number;
  role: string;
  content: string;
  at: number;
  thread_id: number | null;
  cause_id: number | null;
  surface: string | null;
  channel_msg_id: number | null;
  project: string | null;
  folder: string | null;
  order_id: string | null;
  kind: string;
  priority: string | null;
}

/** Map a stored message row to a MessageRow, dropping NULL columns. */
function mapMessageRow(r: MessageDbRow): MessageRow {
  const row: MessageRow = { id: r.id, chatId: r.chat_id, role: r.role as MessageRow["role"], content: r.content, at: r.at, kind: r.kind as MessageKind };
  if (r.thread_id !== null) row.threadId = r.thread_id;
  if (r.cause_id !== null) row.causeId = r.cause_id;
  if (r.surface !== null) row.surface = r.surface as MessageSurface;
  if (r.channel_msg_id !== null) row.channelMsgId = r.channel_msg_id;
  if (r.project !== null) row.project = r.project;
  if (r.folder !== null) row.folder = r.folder;
  if (r.order_id !== null) row.orderId = r.order_id;
  if (r.priority !== null) row.priority = r.priority as Priority;
  return row;
}

interface ThreadDbRow {
  id: number;
  origin: string;
  project: string | null;
  folder: string | null;
  title: string;
  state: string;
  closed_by_operator: number;
  created_at: number;
  updated_at: number;
  last_msg_id: number | null;
}

function mapThreadRow(r: ThreadDbRow): ThreadRow {
  const row: ThreadRow = {
    id: r.id,
    origin: r.origin as ThreadOrigin,
    title: r.title,
    state: r.state as ThreadState,
    closedByOperator: r.closed_by_operator === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.project !== null) row.project = r.project;
  if (r.folder !== null) row.folder = r.folder;
  if (r.last_msg_id !== null) row.lastMsgId = r.last_msg_id;
  return row;
}

interface AttentionDbRow {
  id: number; project: string; folder: string; source: string; kind: string; key: string;
  title: string; detail: string | null; url: string | null; severity: string;
  first_seen: number; last_seen: number; resolved_at: number | null; snoozed_until: number | null;
  todo_id: number | null; dismissed: number;
  from_project: string | null; cause_msg_id: number | null; resolution: string | null; acked_at: number | null;
  answer?: string | null; delivered_at?: number | null; from_session?: string | null; facts?: string | null;
}

/** Stored facts, or undefined when absent or not a flat object of strings and numbers (never a throw). */
function parseFacts(raw: string | null | undefined): AttentionFacts | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const out: AttentionFacts = {};
    for (const [k, x] of Object.entries(v)) if (typeof x === "string" || typeof x === "number") out[k] = x;
    return out;
  } catch {
    return undefined;
  }
}

function mapAttentionRow(r: AttentionDbRow): AttentionRow {
  return {
    id: r.id, project: r.project, folder: r.folder, source: r.source as AttentionSource, kind: r.kind, key: r.key,
    title: r.title, severity: r.severity as AttentionSeverity, firstSeen: r.first_seen, lastSeen: r.last_seen,
    dismissed: r.dismissed === 1,
    ...(r.detail !== null ? { detail: r.detail } : {}),
    ...(r.url !== null ? { url: r.url } : {}),
    ...(parseFacts(r.facts) ? { facts: parseFacts(r.facts)! } : {}),
    ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    ...(r.snoozed_until !== null ? { snoozedUntil: r.snoozed_until } : {}),
    ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
    ...(r.from_project !== null && r.from_project !== undefined ? { fromProject: r.from_project } : {}),
    ...(r.cause_msg_id !== null && r.cause_msg_id !== undefined ? { causeMsgId: r.cause_msg_id } : {}),
    ...(r.resolution !== null && r.resolution !== undefined ? { resolution: r.resolution } : {}),
    ...(r.acked_at !== null && r.acked_at !== undefined ? { ackedAt: r.acked_at } : {}),
    ...(r.answer !== null && r.answer !== undefined ? { answer: r.answer } : {}),
    ...(r.delivered_at !== null && r.delivered_at !== undefined ? { deliveredAt: r.delivered_at } : {}),
    ...(r.from_session !== null && r.from_session !== undefined ? { fromSession: r.from_session } : {}),
  };
}

interface ThreadListDbRow extends ThreadDbRow {
  messages: number;
  open_decisions: number;
  active_todos: number;
}

function mapThreadListRow(r: ThreadListDbRow): ThreadListRow {
  return { ...mapThreadRow(r), messages: r.messages, openDecisions: r.open_decisions, activeTodos: r.active_todos };
}

/** Both cause columns set → the cause; otherwise none (legacy rows, uncaused work). */
function causeOf(msgId: number | null, threadId: number | null): Cause | undefined {
  return msgId !== null && threadId !== null ? { msgId, threadId } : undefined;
}

/** The raw project_todos row shape as stored in SQLite. */
interface WorkspaceDbRow {
  root_todo_id: number;
  current_todo_id: number;
  next_todo_id: number | null;
  folder: string;
  path: string;
  branch: string;
  base_branch: string;
  base_sha: string;
  generation: number;
  state: WorkspaceState;
  order_id: string | null;
  ports_json: string;
  namespace: string;
  container_json: string | null;
  imported_sha: string | null;
  pending_import_sha: string | null;
  created_at: number;
  updated_at: number;
}
function mapWorkspace(r: WorkspaceDbRow): MainWorkspace {
  return {
    rootTodoId: r.root_todo_id,
    currentTodoId: r.current_todo_id,
    projectFolder: r.folder,
    path: r.path,
    branch: r.branch,
    baseBranch: r.base_branch,
    baseSha: r.base_sha,
    generation: r.generation,
    state: r.state,
    ...(r.next_todo_id !== null ? { nextTodoId: r.next_todo_id } : {}),
    ...(r.order_id !== null ? { orderId: r.order_id } : {}),
    ports: JSON.parse(r.ports_json) as number[],
    namespace: r.namespace,
    ...(r.container_json ? { container: JSON.parse(r.container_json) as WorkspaceContainer } : {}),
    ...(r.imported_sha ? { importedSha: r.imported_sha } : {}),
    ...(r.pending_import_sha ? { pendingImportSha: r.pending_import_sha } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
interface BatchDbRow { id:number;parent_order_id:string;request_key:string;request_hash:string;cause_json:string|null;work_class:BatchCaller["workClass"];synthesis_todo_id:number;state:DispatchBatch["state"];created_at:number;released_at:number|null;outcomes_json:string|null }

interface TodoDbRow {
  execution: string; continuation_of: number | null;
  changeset_leg_id?: number | null;
  goal?: number | null;
  best_of?: number | null;
  id: number;
  project: string;
  folder: string;
  brief: string;
  team: string | null;
  work_class: string;
  created_by: string;
  created_at: number;
  status: string;
  position: number;
  order_id: string | null;
  result: string | null;
  started_at: number | null;
  ended_at: number | null;
  cause_msg_id: number | null;
  thread_id: number | null;
  plan_id: number | null;
  attempts: number;
  retry_at: number | null;
  failure: string | null;
  waiting_on: string | null;
  lane: string;
  lane_kind: string | null;
  summary?: string | null;
  size?: string | null;
  size_by?: string | null;
  size_up?: string | null;
  work_kind?: string | null;
  acceptance?: string | null;
  passes?: string | null;
  incident_id?: number | null;
  pr_link_id?: number | null;
  pr_round?: number | null;
}

const SIZE_BYS: readonly SizeBy[] = ["operator", "company", "engine"];

/** A stored `size_up`: JSON of a `SizeUp`, else none — a bad value never throws (ADR-0072). */
function parseSizeUp(raw: string | null | undefined): SizeUp | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<SizeUp> | null;
    if (!v || typeof v !== "object" || !isOrderSize(v.from) || !isOrderSize(v.to) || typeof v.rule !== "string" || typeof v.at !== "number") return undefined;
    return v as SizeUp;
  } catch {
    return undefined;
  }
}

// ---- PR link row mappers (ADR-0097, ledger v21) ----
interface PrLinkDbRow {
  id: number; repo: string; number: number; project: string; folder: string; origin: string; title: string; url: string;
  head_branch: string; base_branch: string; head_sha: string | null; todo_id: number | null; order_id: string | null;
  sdk_session_id: string | null; sdk_provider: string | null; thread_id: number | null; state: string; paused_reason: string | null;
  rounds: number; delivered_round: number; rounds_base: number; last_round_verdict: string | null; created_at: number; updated_at: number; merged_at: number | null;
  closed_at: number | null; merge_sha: string | null; notice_claimed_at: number | null; notice_sent_at: number | null;
}
/** PrLinkPatch keys -> columns: the whitelist `updatePrLink` writes through. */
const PR_LINK_COLUMNS: Record<keyof PrLinkPatch, string> = {
  title: "title", url: "url", headBranch: "head_branch", baseBranch: "base_branch", state: "state", rounds: "rounds",
  roundsBase: "rounds_base", deliveredRound: "delivered_round", headSha: "head_sha", pausedReason: "paused_reason", lastRoundVerdict: "last_round_verdict", mergedAt: "merged_at",
  closedAt: "closed_at", mergeSha: "merge_sha", noticeClaimedAt: "notice_claimed_at", noticeSentAt: "notice_sent_at",
};
function mapPrLink(r: PrLinkDbRow): PrLink {
  return {
    id: r.id, repo: r.repo, number: r.number, project: r.project, folder: r.folder,
    origin: r.origin === "adopted" ? "adopted" : "agent", title: r.title, url: r.url, headBranch: r.head_branch, baseBranch: r.base_branch,
    ...(r.head_sha !== null ? { headSha: r.head_sha } : {}),
    ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
    ...(r.order_id !== null ? { orderId: r.order_id } : {}),
    ...(r.sdk_session_id !== null ? { sdkSessionId: r.sdk_session_id } : {}),
    ...(r.sdk_provider !== null ? { sdkProvider: r.sdk_provider as Provider } : {}),
    ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    state: r.state as PrLinkState,
    ...(r.paused_reason !== null ? { pausedReason: r.paused_reason as "operator" | "max_rounds" } : {}),
    rounds: r.rounds, deliveredRound: r.delivered_round, roundsBase: r.rounds_base,
    ...(r.last_round_verdict !== null ? { lastRoundVerdict: r.last_round_verdict } : {}),
    createdAt: r.created_at, updatedAt: r.updated_at,
    ...(r.merged_at !== null ? { mergedAt: r.merged_at } : {}),
    ...(r.closed_at !== null ? { closedAt: r.closed_at } : {}),
    ...(r.merge_sha !== null ? { mergeSha: r.merge_sha } : {}),
    ...(r.notice_claimed_at !== null ? { noticeClaimedAt: r.notice_claimed_at } : {}),
    ...(r.notice_sent_at !== null ? { noticeSentAt: r.notice_sent_at } : {}),
  };
}
interface PrEventDbRow {
  link_id: number; key: string; kind: string; head_sha: string | null; author: string | null; association: string | null;
  state: string; reason: string | null; round: number | null; seen_at: number;
}
function mapPrEvent(r: PrEventDbRow): PrEvent {
  return {
    linkId: r.link_id, key: r.key, kind: r.kind as PrEventKind,
    ...(r.head_sha !== null ? { headSha: r.head_sha } : {}),
    ...(r.author !== null ? { author: r.author } : {}),
    ...(r.association !== null ? { association: r.association } : {}),
    state: r.state as PrEventState,
    ...(r.reason !== null ? { reason: r.reason as NonNullable<PrEvent["reason"]> } : {}),
    ...(r.round !== null ? { round: r.round } : {}),
    seenAt: r.seen_at,
  };
}

function mapTodoRow(r: TodoDbRow): TodoRow {
  const sizeUp = parseSizeUp(r.size_up);
  return {
    id: r.id,
    execution: r.execution === "exclusive" ? "exclusive" : "auto",
    ...(r.goal === 1 ? { goal: true } : {}),
    ...(r.best_of != null ? { bestOf: r.best_of } : {}),
    ...(r.continuation_of != null ? { continuationOf: r.continuation_of } : {}),
    project: r.project,
    folder: r.folder,
    brief: r.brief,
    team: r.team === "frontend-backend" ? "frontend-backend" : undefined,
    workClass: r.work_class === "interactive" ? "interactive" : "background",
    createdBy: r.created_by === "operator" ? "operator" : r.created_by === "customer" ? "customer" : "company",
    createdAt: r.created_at,
    status: r.status as TodoStatus,
    position: r.position,
    orderId: r.order_id ?? undefined,
    result: r.result ?? undefined,
    startedAt: r.started_at ?? undefined,
    endedAt: r.ended_at ?? undefined,
    cause: causeOf(r.cause_msg_id, r.thread_id),
    ...(r.plan_id !== null ? { planId: r.plan_id } : {}),
    attempts: r.attempts ?? 0,
    ...(r.retry_at !== null && r.retry_at !== undefined ? { retryAt: r.retry_at } : {}),
    ...(r.failure ? { failure: r.failure } : {}),
    ...(r.waiting_on ? { waitingOn: r.waiting_on } : {}),
    lane: r.lane === "side" && isLaneKind(r.lane_kind) ? "side" : "main",
    ...(r.lane === "side" && isLaneKind(r.lane_kind) ? { laneKind: r.lane_kind } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    size: isOrderSize(r.size) ? r.size : "big",
    ...(SIZE_BYS.includes(r.size_by as SizeBy) ? { sizeBy: r.size_by as SizeBy } : {}),
    ...(sizeUp ? { sizeUp } : {}),
    // ADR-0121: a stored kind beyond code reads back as itself (never as `feature`, which would verify it as code work).
    workKind: isWorkKind(r.work_kind) ? r.work_kind : "feature",
    acceptance: parseJson<AcceptanceItem[]>(r.acceptance) ?? [],
    passes: parseJson<AcceptancePasses>(r.passes) ?? {},
    ...(r.incident_id !== null && r.incident_id !== undefined ? { incidentId: r.incident_id } : {}),
    ...(r.pr_link_id !== null && r.pr_link_id !== undefined ? { prLinkId: r.pr_link_id } : {}),
    ...(r.pr_round !== null && r.pr_round !== undefined ? { prRound: r.pr_round } : {}),
    ...(r.changeset_leg_id !== null && r.changeset_leg_id !== undefined ? { changesetLegId: r.changeset_leg_id } : {}),
  };
}

// ---- Index the why row mappers (WCCA W7, ledger v22) ----
interface RunCommitDbRow {
  folder: string; sha: string; order_id: string; todo_id: number | null; thread_id: number | null; msg_id: number | null;
  committed_at: number; trailers: string | null; trailers_ok: number | null; at: number;
}
function mapRunCommit(r: RunCommitDbRow): RunCommitRow {
  const trailers = parseJson<TrailerValues>(r.trailers);
  return {
    folder: r.folder, sha: r.sha, orderId: r.order_id,
    ...(r.todo_id !== null ? { todoId: r.todo_id } : {}), ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    ...(r.msg_id !== null ? { msgId: r.msg_id } : {}),
    committedAt: r.committed_at,
    ...(trailers && typeof trailers === "object" ? { trailers } : {}),
    ...(r.trailers_ok !== null ? { trailersOk: r.trailers_ok === 1 } : {}),
    at: r.at,
  };
}
interface CorrectionDbRow {
  id: number; kind: string; project: string; folder: string | null; order_id: string | null; todo_id: number | null;
  thread_id: number | null; msg_id: number | null; tool: string | null; pattern: string | null; note: string | null;
  ref: string | null; group_key: string; at: number; reviewed_at: number | null; review_run: number | null;
  proposal: string | null; outcome: string | null;
}
function mapCorrection(r: CorrectionDbRow): CorrectionRow {
  return {
    id: r.id, kind: r.kind as CorrectionKind, project: r.project,
    ...(r.folder !== null ? { folder: r.folder } : {}), ...(r.order_id !== null ? { orderId: r.order_id } : {}),
    ...(r.todo_id !== null ? { todoId: r.todo_id } : {}), ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    ...(r.msg_id !== null ? { msgId: r.msg_id } : {}), ...(r.tool !== null ? { tool: r.tool } : {}),
    ...(r.pattern !== null ? { pattern: r.pattern } : {}), ...(r.note !== null ? { note: r.note } : {}),
    ...(r.ref !== null ? { ref: r.ref } : {}), groupKey: r.group_key, at: r.at,
    ...(r.reviewed_at !== null ? { reviewedAt: r.reviewed_at } : {}), ...(r.review_run !== null ? { reviewRun: r.review_run } : {}),
    ...(r.proposal !== null ? { proposal: r.proposal } : {}),
    ...(r.outcome === "applied" || r.outcome === "rejected" ? { outcome: r.outcome } : {}),
  };
}

// ---- Find the bug row mappers (WCCA W2, ledger v20) ----
interface CauseDbRow {
  id: number; order_id: string; todo_id: number | null; project: string; folder: string; revision: number; kind: string;
  status: string; file: string | null; line: number | null; cause_project: string | null; body: string;
  head_sha: string | null; recorded_at: number; supported_at: number | null; supported_by: number | null;
}
/** A cause row, or undefined when its body JSON does not parse (fail closed: such a row is invisible). */
function mapCause(r: CauseDbRow): CauseRow | undefined {
  const body = parseJson<CauseInput>(r.body);
  if (!body || typeof body !== "object") return undefined;
  return {
    id: r.id, orderId: r.order_id, ...(r.todo_id !== null ? { todoId: r.todo_id } : {}), project: r.project, folder: r.folder,
    revision: r.revision, kind: r.kind === "no_defect" ? "no_defect" : "suspected", status: r.status as CauseStatus,
    ...(r.file !== null ? { file: r.file } : {}), ...(r.line !== null ? { line: r.line } : {}),
    ...(r.cause_project !== null ? { causeProject: r.cause_project } : {}), body,
    ...(r.head_sha !== null ? { headSha: r.head_sha } : {}), recordedAt: r.recorded_at,
    ...(r.supported_at !== null ? { supportedAt: r.supported_at } : {}), ...(r.supported_by !== null ? { supportedBy: r.supported_by } : {}),
  };
}

/** IncidentRow keys -> columns: the whitelist `updateIncident` writes through. */
const INCIDENT_COLUMNS: Record<keyof Omit<IncidentRow, "id" | "project" | "folder" | "fingerprint" | "updatedAt">, string> = {
  source: "source", env: "env", title: "title", excerpt: "excerpt", url: "url", traceId: "trace_id", events: "events", users: "users",
  firstSeen: "first_seen", lastSeen: "last_seen", causeId: "cause_id", fixSha: "fix_sha", fixOrderId: "fix_order_id",
  testPath: "test_path", whatChangedFrom: "what_changed_from", whatChangedTo: "what_changed_to", state: "state",
  openedAt: "opened_at", fixVerifiedAt: "fix_verified_at", deployedAt: "deployed_at", deployedSha: "deployed_sha",
  deployedBy: "deployed_by", observedUntil: "observed_until", observedAt: "observed_at", resolvedAt: "resolved_at",
  resolvedBy: "resolved_by", reopenedCount: "reopened_count", sweepAttempts: "sweep_attempts", ticketNoteId: "ticket_note_id",
};

function mapIncident(r: Record<string, unknown>): IncidentRow {
  const out: Record<string, unknown> = {};
  for (const [k, col] of Object.entries(INCIDENT_COLUMNS)) if (r[col] !== null && r[col] !== undefined) out[k] = r[col];
  return {
    ...(out as unknown as IncidentRow), id: r.id as number, project: r.project as string, folder: r.folder as string,
    fingerprint: r.fingerprint as string, updatedAt: r.updated_at as number,
  };
}

function mapLoopRun(r: Record<string, unknown>): LoopRunRow {
  const tokens = parseJson<RunTokens>(r.tokens as string | null);
  const denials = parseJson<Record<string, number>>(r.denials as string | null);
  return {
    id: r.id as number, loop: r.loop as string, folder: r.folder as string, how: r.how as FireHow, mode: r.mode as FireMode,
    observe: r.observe === 1, startedAt: r.started_at as number, ...(r.ended_at !== null ? { endedAt: r.ended_at as number } : {}),
    gate: r.gate as GateMark, ...(r.gate_detail !== null ? { gateDetail: r.gate_detail as string } : {}),
    ...(r.outcome !== null ? { outcome: r.outcome as LoopRunOutcome } : {}), iterations: r.iterations as number,
    ...(tokens ? { tokens } : {}), totalTokens: r.total_tokens as number, costUsd: r.cost_usd as number,
    ...(denials ? { denials } : {}), output: r.output === 1, ...(r.detail !== null ? { detail: r.detail as string } : {}),
    ...(r.thread_id !== null ? { threadId: r.thread_id as number } : {}),
  };
}

function mapEventRow(r: { kind: string; at: number; order_id: string | null; session_id: string | null; folder: string | null; data: string | null }): EngineEvent {
  const data = parseJson<Record<string, unknown>>(r.data);
  return {
    kind: r.kind, at: r.at, ...(r.order_id ? { orderId: r.order_id } : {}), ...(r.session_id ? { sessionId: r.session_id } : {}),
    ...(r.folder ? { folder: r.folder } : {}), ...(data ? { data } : {}),
  };
}

/** The raw decisions row shape as stored in SQLite (snake_case, nullable columns). */
interface DecisionDbRow {
  id: string;
  kind: string;
  project: string | null;
  folder: string | null;
  order_id: string | null;
  session_id: string | null;
  chat_id: number | null;
  question: string;
  options: string | null;
  spec: string | null;
  status: string;
  created_at: number;
  answered_at: number | null;
  answer: string | null;
  decision_chat_id: number | null;
  decision_message_id: number | null;
  last_reminded_at: number | null;
  reminder_count: number;
  cause_msg_id: number | null;
  thread_id: number | null;
  answered_via?: string | null;
  answered_by?: number | null;
  tainted?: number | null;
}

/** Map a stored decisions row to the public DecisionRow (drops nulls, parses the options JSON). */
function mapDecisionRow(r: DecisionDbRow): DecisionRow {
  let options: string[] | undefined;
  if (r.options) {
    try {
      const parsed = JSON.parse(r.options);
      if (Array.isArray(parsed)) options = parsed as string[];
    } catch {
      options = undefined; // tolerate a corrupt blob
    }
  }
  let spec: StructuredAsk | undefined;
  if (r.spec) {
    try {
      const parsed = JSON.parse(r.spec);
      if (parsed && Array.isArray(parsed.questions)) spec = parsed as StructuredAsk;
    } catch {
      spec = undefined; // tolerate a corrupt blob
    }
  }
  return {
    id: r.id,
    kind: r.kind as "decision" | "alert",
    project: r.project ?? undefined,
    folder: r.folder ?? undefined,
    orderId: r.order_id ?? undefined,
    sessionId: r.session_id ?? undefined,
    chatId: r.chat_id ?? undefined,
    question: r.question,
    options,
    spec,
    status: r.status as DecisionRow["status"],
    createdAt: r.created_at,
    answeredAt: r.answered_at ?? undefined,
    answer: r.answer ?? undefined,
    decisionChatId: r.decision_chat_id ?? undefined,
    decisionMessageId: r.decision_message_id ?? undefined,
    lastRemindedAt: r.last_reminded_at ?? undefined,
    reminderCount: r.reminder_count,
    cause: causeOf(r.cause_msg_id, r.thread_id),
    ...(r.answered_via ? { answeredVia: r.answered_via as AnswerVia } : {}),
    ...(r.answered_by != null ? { answeredBy: r.answered_by } : {}),
    ...(r.tainted ? { tainted: true } : {}),
  };
}

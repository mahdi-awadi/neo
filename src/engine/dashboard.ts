// Structured snapshot the web dashboard renders — projects, usage, loops, recent orders, and
// the known repos (for the New-project picker). The dashboard is all UI controls over this
// data + the action endpoints; no command typing. Deterministic, AI-free.
import type { LaneKind } from "./lanes";
import type { OrderSize, SizeBy, SizeUp } from "./order-size";
import type { AcceptanceKind } from "./acceptance";
import type { ClaimStatus, EvidenceKind, OrderVerdict, VerificationResult, WorkKind } from "./verdict";
import { readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Registry } from "./registry";
import type { Ledger, TodoRow } from "./ledger";
import type { IncidentState } from "./incidents";
import type { CauseStatus } from "./cause";
import { futureReset, type UsageMeter, type UsageSnapshot, type RateLimitInfo } from "./usage";
import type { SpendBook, SourceReading } from "./spend-book";
import { attributedSource } from "./spend-sink";
import { currentPace, type Pace } from "./pace";
import { USAGE_DEFAULTS, type UsageCfg } from "./usage-cfg";
import { SPEND_DEFAULTS, type WindowGuardMode } from "./efficiency-cfg";
import type { Provider, SessionInfo } from "../types";
import { stopOrderId, stopTarget } from "./run-stop";
import { listLoops, type LoopInfo } from "./loops";
import { basename } from "node:path";
import { contextBand, lastContextReset, type BandCfg, type ContextBand } from "./context-policy";
import { statusContext, type StatusContextDeps } from "./context-meter";
import { workerSdkState, type WorkerSdkState } from "./sdk-choice";
import { sessionStatusView } from "./session-status";
import type { SessionState } from "./liveness";
import { todoLabel } from "./todo-queue";
import { apiWait } from "./api-retry";
import { waitingWork, type WaitingItem } from "./waiting-work";
import { DEFAULT_KEEP_PATTERNS } from "./decision-settle";
import type { IntegrationGap, RunningBuild } from "./producers/restart";
import { scorecard, type Scorecard, type ScorecardReader } from "./verify-scorecard";

export interface DashProject {
  id: string;
  name: string;
  folder: string;
  /** Registry LIFECYCLE (running/idle/done/error) — bookkeeping only; never show it as a status. */
  status: string;
  /** What it is DOING: working / quiet / idle / starting / awaiting-operator / wedged. */
  state: SessionState;
  /** The same one-line status /list and the company's `sessions` tool render. */
  line: string;
  task: string;
  active: boolean;
  ageMs: number;
  activity?: { label: string; since: number };
  queued?: number;
  ctxPct?: number;
  /** Where ctxPct sits against the sweet spot (ADR-0021). */
  ctxBand?: ContextBand;
  /** The measured occupancy is over 100% — impossible, so the window is wrong: show "?" (spec §8.5). */
  ctxSuspect?: boolean;
  /** The project's newest context reset. */
  lastReset?: { verdict: string; reason?: string; at: number };
  /** Non-resolved incidents of the project (WCCA W2 §8.3); absent when it has none. */
  incidents?: IncidentCounts;
  /** What the row's stop control stops (ADR-0167): the console sends `target` back with the tap. */
  stop: ProjectStop;
}

export interface ProjectStop {
  kind: "task" | "session";
  target: string;
  todoId?: number;
}

/** "task" only while the run's todo is running: a finished one is not what a stop would cut. */
function projectStop(ledger: Ledger, s: SessionInfo): ProjectStop {
  const orderId = stopOrderId(s);
  const todoId = s.currentRun ? s.currentRun.todoId : s.mainWorkspace?.currentTodoId;
  const todo = todoId !== undefined ? ledger.todoById(todoId) : ledger.todoByOrder(orderId);
  return todo?.status === "running" ? { kind: "task", target: stopTarget(s), todoId: todo.id } : { kind: "session", target: stopTarget(s) };
}

/** The project view's incident numbers (WCCA W2 §8.3): non-resolved incidents by state, how many are open (not yet
 *  fixed) and how many came back after a fix. */
export interface IncidentCounts {
  open: number;
  reopened: number;
  byState: Partial<Record<IncidentState, number>>;
}

/** A named fact, not a tunable: the states that still need work or watching. */
const LIVE_INCIDENT_STATES: IncidentState[] = ["open", "fix_verified", "deployed", "observed"];
/** The most incidents of one project read for the counts. */
const INCIDENT_COUNT_SCAN = 1000;

/** The project view's scorecard (ADR-0115 spec §6 1.6) over the last `cfg.days` days; undefined when the knob is off
 *  or the project has no verified order in the window. Ledger reads only, no model call. */
export function projectScorecard(ledger: ScorecardReader, folder: string, cfg: { enabled: boolean; days: number } | undefined, now: number): Scorecard | undefined {
  if (!cfg?.enabled) return undefined;
  const s = scorecard(ledger, folder, now - cfg.days * 86_400_000, now + 1);
  return s.orders ? s : undefined;
}

/** The non-resolved incidents of `project` by state; undefined when there are none. */
export function incidentCounts(ledger: Ledger, project: string): IncidentCounts | undefined {
  const rows = ledger.listIncidents({ project, states: LIVE_INCIDENT_STATES, limit: INCIDENT_COUNT_SCAN });
  if (!rows.length) return undefined;
  const byState: Partial<Record<IncidentState, number>> = {};
  for (const r of rows) byState[r.state] = (byState[r.state] ?? 0) + 1;
  return { open: byState.open ?? 0, reopened: rows.filter((r) => r.reopenedCount > 0).length, byState };
}

/** "2 open · 1 reopened" (the project view's incident line). */
export function incidentLine(c: IncidentCounts): string {
  return `${c.open} open · ${c.reopened} reopened`;
}

/** One PR link as the console's Pull requests block shows it (ADR-0097, spec 10.3). */
export interface DashPrLink {
  id: number;
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "paused";
  origin: "agent" | "adopted";
  rounds: number;
  /** The newest batch of PR events: the kind, how many, and for checks the head sha. Absent when none. */
  last?: { kind: "ci" | "review" | "review_comment" | "comment"; count: number; sha?: string };
}

/** A project's open and paused PR links, oldest first. Plain reads. */
export function prLinksOf(ledger: Ledger, project: string): DashPrLink[] {
  return ledger
    .prLinks({ project })
    .filter((l) => l.state === "open" || l.state === "paused")
    .map((l): DashPrLink => {
      const events = ledger.prEvents(l.id);
      const at = events.length ? Math.max(...events.map((e) => e.seenAt)) : undefined;
      const batch = events.filter((e) => e.seenAt === at);
      const kind = batch[0]?.kind;
      const same = batch.filter((e) => e.kind === kind);
      const sha = kind === "ci" ? same.find((e) => e.headSha)?.headSha : undefined;
      return {
        id: l.id, repo: l.repo, number: l.number, title: l.title, url: l.url, state: l.state as "open" | "paused", origin: l.origin, rounds: l.rounds,
        ...(kind ? { last: { kind, count: same.length, ...(sha ? { sha } : {}) } } : {}),
      };
    });
}

/** One dependency PR in a group's sheet. */
export interface DashDepPr {
  number: number;
  url?: string;
  dep?: string;
  from?: string;
  to?: string;
  /** A group PR (`bump the <name> group`). */
  group?: string;
  jump: "major" | "minor" | "patch" | "unknown";
  ci: "success" | "failure" | "pending" | "none";
}
/** A project's dependency PRs on one base branch: the counts by jump and failing checks, and the PRs. */
export interface DashDepGroup {
  base: string;
  count: number;
  major: number;
  minor: number;
  patch: number;
  unknown: number;
  failing: number;
  prs: DashDepPr[];
}

const JUMPS = ["major", "minor", "patch", "unknown"] as const;
const CIS = ["success", "failure", "pending", "none"] as const;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The dependency groups of a project from its open grouped `pr_open` rows (the producer's facts). */
export function depGroupsOf(ledger: Ledger, project: string, now: number): DashDepGroup[] {
  const rows = ledger.attentionRows(project, "github").filter((r) => r.kind === "pr_open" && r.resolvedAt === undefined && r.facts?.grouped === 1 && r.facts?.bot === 1 && (r.snoozedUntil === undefined || r.snoozedUntil <= now));
  const groups = new Map<string, DashDepGroup>();
  for (const r of rows) {
    const f = r.facts ?? {};
    const base = str(f.base) ?? "";
    const jump = JUMPS.find((j) => j === f.jump) ?? "unknown";
    const ci = CIS.find((c) => c === f.ci) ?? "none";
    const g = groups.get(base) ?? { base, count: 0, major: 0, minor: 0, patch: 0, unknown: 0, failing: 0, prs: [] };
    g.count++;
    g[jump]++;
    if (ci === "failure") g.failing++;
    g.prs.push({
      number: typeof f.pr === "number" ? f.pr : Number(r.key),
      ...(r.url ? { url: r.url } : {}),
      ...(str(f.dep) ? { dep: str(f.dep) } : {}), ...(str(f.from) ? { from: str(f.from) } : {}), ...(str(f.to) ? { to: str(f.to) } : {}),
      ...(str(f.group) ? { group: str(f.group) } : {}),
      jump, ci,
    });
    groups.set(base, g);
  }
  const out = [...groups.values()].sort((a, b) => a.base.localeCompare(b.base));
  for (const g of out) g.prs.sort((a, b) => a.number - b.number);
  return out;
}

/** One row of the console's context-reset timeline (ADR-0021). */
export interface DashContextEvent {
  project: string;
  folder: string;
  verdict: string;
  reason?: string;
  boundary?: string;
  occupancy: number;
  at: number;
  /** A `resumed` row's orientation: model calls before the first edit/commit, and the verdict. */
  steps?: number;
  success?: boolean;
}

/** The ledger event the window guard writes when it would have held work (observe mode). */
export const WINDOW_GUARD_HOLD_EVENT = "window_guard_would_hold";
/** The book queries the spend views use. `freshByCarrier` is optional: without it the fresh-start split has no carrier part. */
export type SpendViewBook = Pick<SpendBook, "window" | "inLimitWindow"> & Partial<Pick<SpendBook, "freshByCarrier" | "topRuns" | "observations">>;

/** One limit window of Neo's own spend (spec 11.1, 11.2). Shares are worked out by the renderer from these totals. */
export interface SpendWindowView {
  type: "five_hour" | "seven_day";
  total: number;
  interactive: number;
  background: number;
  /** Largest first. */
  sources: Array<{ source: string; total: number }>;
  /** Epoch seconds, when a live or persisted sample names it. */
  resetsAt?: number;
  /** No 5-hour sample: the figures cover the last 5 hours. */
  lastFiveHours?: true;
}

/** What the usage views show of the spend journal. Absent parts have no data. */
export interface SpendView {
  windows: SpendWindowView[];
  /** Inclusive journal span, even without a provider reset or a direct-session meter. */
  observed?: { since: number; until: number; maxAgeMs: number; rows: SourceReading[] };
  /** Shares are 0..1; a share with no input is left out. */
  cache?: {
    readShare?: number; freshShare?: number; freshStarts: number; days: number;
    /** The fresh-start cache share per brief carrier (spec §5.5), largest count first. */
    freshByCarrier?: Array<{ carrier: string; share: number; starts: number }>;
  };
  guard?: { mode: Exclude<WindowGuardMode, "off">; holds: number; days: number };
  /** The pace of each window with a reported share (ADR-0113); absent when no share is known. */
  pace?: Pace[];
  /** The 7-day window split into Neo's work and the operator's direct sessions, and its biggest run keys; absent without direct rows. */
  split?: { neo: number; direct: number; top: Array<{ runKey: string; project?: string; source: string; total: number; forkTotal: number }> };
  /** Epoch ms of the first journal row, when the caller knows it. */
  since?: number;
}

/** The fresh-start cache share per carrier (the sources of one carrier are added up); undefined without data. */
function freshCarrierShares(book: SpendViewBook, since: number, until: number): Array<{ carrier: string; share: number; starts: number }> | undefined {
  if (!book.freshByCarrier) return undefined;
  const acc = new Map<string, { read: number; side: number; starts: number }>();
  for (const r of book.freshByCarrier(since, until)) {
    if (r.source === "direct") continue;
    const a = acc.get(r.carrier) ?? { read: 0, side: 0, starts: 0 };
    a.read += r.cacheRead;
    a.side += r.inputSide;
    a.starts += r.starts;
    acc.set(r.carrier, a);
  }
  const out = [...acc].filter(([, a]) => a.side > 0).map(([carrier, a]) => ({ carrier, share: a.read / a.side, starts: a.starts }));
  out.sort((a, b) => b.starts - a.starts || a.carrier.localeCompare(b.carrier));
  return out.length ? out : undefined;
}

/** The pace of the windows with a known share, from the ledger's samples and the live limits; `[]` when usage is not
 *  configured or anything fails (a view never throws). */
export function paceView(d: { ledger: Pick<Ledger, "listEvents">; limits: readonly RateLimitInfo[]; cfg: UsageCfg | undefined; now: number }): Pace[] {
  if (!d.cfg) return [];
  try {
    return currentPace({ ledger: d.ledger, limits: () => [...d.limits], cfg: () => d.cfg!, now: d.now });
  } catch {
    return [];
  }
}

/** The spend figures for `/usage` and the dashboard, from the book and the persisted limit samples. Never throws:
 *  a broken book gives `undefined`, and the views fall back to today's output. */
export function spendView(d: {
  book: SpendViewBook;
  limits: readonly RateLimitInfo[];
  now: number;
  /** cfg.spend.viewDays: the span of the cache figures and the guard count. */
  days: number;
  maxAgeMs?: number;
  ledger?: Pick<Ledger, "countEvents">;
  windowGuard?: WindowGuardMode;
  since?: number;
  /** The pace of the windows with a known share (`paceView`). */
  pace?: readonly Pace[];
}): SpendView | undefined {
  try {
    const reset = (type: "five_hour" | "seven_day"): number | undefined => futureReset(d.limits, type, d.now);
    const windows: SpendWindowView[] = [];
    let split: SpendView["split"];
    for (const type of ["five_hour", "seven_day"] as const) {
      const resetsAt = reset(type);
      if (type === "seven_day" && resetsAt === undefined) continue;
      const w = d.book.inLimitWindow(type, resetsAt ?? 0);
      if (w.entries === 0) continue;
      const direct = w.bySource.direct ?? 0;
      if (type === "seven_day" && resetsAt !== undefined && direct > 0 && Object.keys(w.bySource).every(attributedSource)) {
        split = { neo: w.total - direct, direct, top: d.book.topRuns ? d.book.topRuns(resetsAt, 3) : [] };
      }
      windows.push({
        type, total: w.total, interactive: w.byClass.interactive, background: w.byClass.background,
        sources: Object.entries(w.bySource).map(([source, total]) => ({ source, total: total ?? 0 })).sort((a, b) => b.total - a.total),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(w.lastFiveHours ? { lastFiveHours: true as const } : {}),
      });
    }
    const out: SpendView = { windows };
    const since = d.now - d.days * 86_400_000;
    if (d.book.observations) {
      const maxAgeMs = d.maxAgeMs ?? USAGE_DEFAULTS.pace.maxSampleAgeMs;
      out.observed = { since, until: d.now, maxAgeMs, rows: d.book.observations(since, d.now, maxAgeMs) };
    }
    const span = d.book.window({ since, until: d.now }, { excludeSources: ["direct"] });
    if (span.entries > 0 && span.inputSide > 0) {
      out.cache = {
        readShare: span.cacheRead / span.inputSide,
        ...(span.freshInputSide > 0 ? { freshShare: span.freshCacheRead / span.freshInputSide } : {}),
        freshStarts: span.freshStarts, days: d.days,
      };
      const byCarrier = freshCarrierShares(d.book, since, d.now);
      if (byCarrier) out.cache.freshByCarrier = byCarrier;
    }
    if (d.windowGuard && d.windowGuard !== "off" && d.ledger) {
      out.guard = { mode: d.windowGuard, holds: d.ledger.countEvents({ kind: WINDOW_GUARD_HOLD_EVENT, since }), days: d.days };
    }
    if (split) out.split = split;
    if (d.pace?.length) out.pace = [...d.pace];
    if (d.since !== undefined) out.since = d.since;
    return windows.length || out.cache || out.pace || out.observed ? out : undefined;
  } catch {
    return undefined;
  }
}

export interface DashboardSpendOptions {
  days?: number;
  since?: number;
  windowGuard?: WindowGuardMode;
  pace?: UsageCfg["pace"];
}

/** The same calculation for a direct snapshot and the daemon's read-only worker. */
export function dashboardSpend(ledger: Ledger, book: SpendViewBook, now: number, limits: readonly RateLimitInfo[], opts: DashboardSpendOptions) {
  const cfg = opts.pace ? { ...USAGE_DEFAULTS, pace: opts.pace } : undefined;
  return spendView({
    book, ledger, limits, now, windowGuard: opts.windowGuard, since: opts.since,
    days: opts.days ?? SPEND_DEFAULTS.viewDays, maxAgeMs: opts.pace?.maxSampleAgeMs,
    pace: paceView({ ledger, limits, cfg, now }),
  });
}

export interface DashState {
  projects: DashProject[];
  sdk: WorkerSdkState;
  usage: UsageSnapshot | {
    /** Live limits are available while the first transcript read is still pending. */
    rateLimits: RateLimitInfo[]; computedAt: number;
    turnCount: null; perWindow: null; weeklyResetAt: null; contextOccupancy: null;
  } | null;
  /** Neo's own spend by limit window, from the spend journal. Absent when no spend book is wired or it has no data. */
  spend?: SpendView;
  loops: LoopInfo[];
  recent: Array<{ folder: string; task: string; status: string }>;
  repos: string[];
  /** Running + queued todos across projects (ADR-0008): running first, then each queue in order;
   *  then kept work (ADR-0027): waiting retries and the newest failed todos. `position` is the 1-based
   *  queue position, 0 for any other status. */
  todos: DashTodo[];
  /** Newest context resets and resumes across projects (ADR-0021). */
  contextEvents: DashContextEvent[];
  /** Everything that holds work back, each with its owner and next action (ADR-0054). */
  waiting: WaitingItem[];
  /** Finished work that does not run (ADR-0054): the console header shows it. */
  deploy?: IntegrationGap;
  /** The running build (ADR-0056): the build label under the console logo. */
  build?: RunningBuild;
  /** Every session's running tool calls (ADR-0058): the console's "Running now" strip. */
  running: DashRunningCall[];
}

/** One running tool call in the console (ADR-0058). */
export interface DashRunningCall {
  session: string;
  name: string;
  project: string;
  toolUseId: string;
  tool: string;
  summary: string;
  since: number;
  provider: "claude" | "codex";
}

/** Failed todos the console shows (newest first). All of them stay in the ledger (ADR-0027). */
const FAILED_SHOWN = 20;

/** Context events shown in the console's timeline. */
const CONTEXT_EVENTS_SHOWN = 20;

/** Max chars of a todo's brief in the dashboard snapshot (the console shows it on tap). */
const BRIEF_MAX = 4000;

export interface DashTodo {
  id: number;
  project: string;
  status: "running" | "queued" | "retry" | "waiting" | "failed" | "awaiting-acceptance";
  /** The decision a `waiting` todo resumes on (ADR-0029). */
  waitingOn?: string;
  position: number;
  /** Automatic retries so far, and when a `retry` todo re-runs (ADR-0027). */
  attempts?: number;
  retryAt?: number;
  title: string;
  /** The full brief (bounded), shown when the operator taps the todo (ADR-0059). */
  brief: string;
  createdAt: number;
  startedAt?: number;
  /** Why the project's queue is paused, when it is. */
  paused?: string;
  /** A running todo waiting out a rate limit: when its brief is re-sent (ADR-0047). `todo retry` ends the
   *  wait now (ADR-0060). */
  limitResumesAt?: number;
  /** The same for a shorter API error backoff (overloaded, server error) (ADR-0060). */
  apiResumesAt?: number;
  /** A side-lane todo (ADR-0057) and its kind. Absent = the main lane. */
  lane?: "side";
  kind?: LaneKind;
  /** A customer session's todo (ADR-0093): the console labels it so. */
  customer?: true;
  /** The order's size (ADR-0072), who set it (absent on rows before ledger v18) and its latest move up. */
  size: OrderSize;
  sizeBy?: SizeBy;
  sizeUp?: SizeUp;
}

/** A todo row's size fields, as the queue and the detail both carry them (ADR-0072). */
const sizeOf = (t: TodoRow): { size: OrderSize; sizeBy?: SizeBy; sizeUp?: SizeUp } => ({
  size: t.size,
  ...(t.sizeBy ? { sizeBy: t.sizeBy } : {}),
  ...(t.sizeUp ? { sizeUp: t.sizeUp } : {}),
});

/** Running + queued todos (all projects, or one folder's): running first, then each queue in order;
 *  `position` is the 1-based queue position, 0 for a running todo. The one todo mapping — the console
 *  and the project dashboard both read it. */
export function activeTodos(ledger: Ledger, folder?: string, now: number = Date.now()): DashTodo[] {
  const nextPos = new Map<string, number>();
  const where = folder !== undefined ? { folder } : {};
  const rows = [
    ...ledger.listTodos({ ...where, statuses: ["running", "queued"] }),
    ...ledger.listTodos({ ...where, statuses: ["retry"] }),
    ...ledger.listTodos({ ...where, statuses: ["waiting"] }),
    // Ready but waiting for the operator's check (ADR-0085): never pruned, never read as done.
    ...ledger.listTodos({ ...where, statuses: ["awaiting-acceptance"] }),
    ...ledger.listTodos({ ...where, statuses: ["failed"], limit: FAILED_SHOWN }),
  ];
  return rows.map((t) => {
    // A queue position counts the main lane only; a side todo waits for a side slot, not a place (ADR-0057).
    const queuedMain = t.status === "queued" && t.lane === "main";
    const position = queuedMain ? (nextPos.get(t.folder) ?? 0) + 1 : 0;
    if (queuedMain) nextPos.set(t.folder, position);
    const wait = t.status === "running" ? apiWait(ledger, t.orderId, now) : undefined;
    return {
      id: t.id,
      project: t.project,
      status: t.status as DashTodo["status"],
      position,
      title: todoLabel(t),
      brief: t.brief.length > BRIEF_MAX ? `${t.brief.slice(0, BRIEF_MAX - 1)}…` : t.brief,
      createdAt: t.createdAt,
      startedAt: t.startedAt,
      paused: ledger.todoPaused(t.folder)?.reason,
      ...(t.status === "retry" || t.status === "failed" ? { attempts: t.attempts, ...(t.retryAt !== undefined ? { retryAt: t.retryAt } : {}) } : {}),
      ...(t.waitingOn ? { waitingOn: t.waitingOn } : {}),
      ...(wait ? (wait.limit ? { limitResumesAt: wait.resumesAt } : { apiResumesAt: wait.resumesAt }) : {}),
      ...(t.lane === "side" && t.laneKind ? { lane: "side" as const, kind: t.laneKind } : {}),
      ...(t.createdBy === "customer" ? { customer: true as const } : {}),
      ...sizeOf(t),
    };
  });
}

/** What the operator can do to a todo from its detail (ADR-0065), by its state — the same rules the
 *  `/todo` command applies (it refuses anything else anyway). */
export type TodoDetailAction = "retry" | "up" | "cancel";

/** One todo, everything the detail view shows (ADR-0065). */
export interface TodoDetail {
  id: number;
  project: string;
  folder: string;
  /** The plain summary (ADR-0059). */
  title: string;
  /** The full brief, capped. */
  brief: string;
  lane: "main" | "side";
  kind?: LaneKind;
  /** A customer session's todo (ADR-0093): the console labels it so. */
  customer?: true;
  status: TodoRow["status"];
  /** The 1-based place in the main queue; 0 when not queued there. */
  position: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  attempts: number;
  retryAt?: number;
  /** The last bad end's reason (`stall`, `restart`, …). */
  failure?: string;
  /** The final result or last note, capped. */
  result?: string;
  waitingOn?: string;
  limitResumesAt?: number;
  apiResumesAt?: number;
  threadId?: number;
  /** The attention items this todo was made from. */
  attention: Array<{ id: number; title: string }>;
  actions: TodoDetailAction[];
  pinned: boolean;
  /** The size, who set it and the latest move up (ADR-0072). */
  size: OrderSize;
  sizeBy?: SizeBy;
  sizeUp?: SizeUp;
  /** Verification (WCCA W1 spec 7.3, ADR-0085). */
  workKind: WorkKind;
  /** The verdict of the todo's last order, and why. */
  verdict?: OrderVerdict;
  verdictReason?: string;
  /** What the worker claimed. */
  claim?: { status: ClaimStatus; summary: string };
  /** The check the verdict rests on. Private (held-out) evidence is left out. */
  verification?: DetailVerification;
  /** The acceptance items with their state. */
  acceptance: Array<{ id: string; text: string; kind: AcceptanceKind; passed: boolean; i18n?: { key: string; params: Record<string, string | number> } }>;
  /** The todo's newest recorded cause (WCCA W2 §8.3); absent when it has none. */
  cause?: { status: CauseStatus; revision: number; file?: string; line?: number; condition?: string; causeProject?: string };
  /** The incident this todo works on. */
  incident?: { id: number; state: IncidentState };
  /** The PR link this todo belongs to (ADR-0097): the one it opened, or the one it answers with its round. */
  pr?: { id: number; repo: string; number: number; project: string; url: string; state: string; round?: number };
}

export interface DetailVerification {
  result: VerificationResult;
  headSha: string;
  policyHash?: string;
  envId: string;
  evidence: Array<{ kind: EvidenceKind; name: string; ok: boolean; exit?: number | null; durationMs?: number; excerpt?: string; note?: string }>;
}

/** The last verification of the todo's order and the verdict facts, as the sheet shows them. Plain reads. */
function verificationOf(ledger: Ledger, t: TodoRow): Pick<TodoDetail, "verdict" | "verdictReason" | "claim" | "verification"> {
  if (!t.orderId) return {};
  const f = ledger.orderFacts(t.orderId);
  const claim = f.claim ?? ledger.latestClaim(t.orderId);
  const v = f.verificationId !== undefined ? ledger.verificationById(f.verificationId) : ledger.verificationsForOrder(t.orderId).at(-1);
  return {
    ...(f.verdict ? { verdict: f.verdict } : {}),
    ...(f.verdictReason ? { verdictReason: cap(f.verdictReason) } : {}),
    ...(claim ? { claim: { status: claim.status, summary: claim.summary } } : {}),
    ...(v
      ? {
          verification: {
            result: v.result,
            headSha: v.headSha,
            ...(v.policyHash ? { policyHash: v.policyHash } : {}),
            envId: v.envId,
            // Held-out (private) evidence stays in the ledger: not its name, not its output.
            evidence: v.evidence.filter((e) => !e.private).map((e) => ({
              kind: e.kind, name: e.name, ok: e.ok,
              ...(e.exit !== undefined ? { exit: e.exit } : {}),
              ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
              ...(e.excerpt ? { excerpt: cap(e.excerpt) } : {}),
              ...(e.note ? { note: e.note } : {}),
            })),
          },
        }
      : {}),
  };
}

const cap = (s: string): string => (s.length > BRIEF_MAX ? `${s.slice(0, BRIEF_MAX - 1)}…` : s);

/** A project row's incident counts; a ledger that cannot answer leaves the row without them. */
function incidentsOf(ledger: Ledger, folder: string): { incidents?: IncidentCounts } {
  try {
    const c = incidentCounts(ledger, basename(folder));
    return c ? { incidents: c } : {};
  } catch {
    return {};
  }
}

/** A todo's detail (ADR-0065), or undefined for an unknown id. Plain reads. */
export function todoDetail(ledger: Ledger, id: number, now: number = Date.now()): TodoDetail | undefined {
  const t = ledger.todoById(id);
  if (!t) return undefined;
  const active = t.status === "queued" || t.status === "running" ? activeTodos(ledger, t.folder, now).find((x) => x.id === t.id) : undefined;
  const position = active?.position ?? 0;
  const held = t.status === "running" && (active?.limitResumesAt !== undefined || active?.apiResumesAt !== undefined);
  const actions: TodoDetailAction[] = [];
  if (t.status === "failed" || t.status === "retry" || held) actions.push("retry");
  if (t.status === "queued" && position > 1) actions.push("up");
  if (t.status === "queued" || t.status === "retry" || t.status === "waiting" || t.status === "failed") actions.push("cancel");
  return {
    id: t.id,
    project: t.project,
    folder: t.folder,
    title: todoLabel(t),
    brief: cap(t.brief),
    lane: t.lane,
    ...(t.lane === "side" && t.laneKind ? { kind: t.laneKind } : {}),
    ...(t.createdBy === "customer" ? { customer: true as const } : {}),
    status: t.status,
    position,
    createdAt: t.createdAt,
    ...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
    ...(t.endedAt !== undefined ? { endedAt: t.endedAt } : {}),
    attempts: t.attempts,
    ...(t.retryAt !== undefined ? { retryAt: t.retryAt } : {}),
    ...(t.failure ? { failure: t.failure } : {}),
    ...(t.result ? { result: cap(t.result) } : {}),
    ...(t.waitingOn ? { waitingOn: t.waitingOn } : {}),
    ...(active?.limitResumesAt !== undefined ? { limitResumesAt: active.limitResumesAt } : {}),
    ...(active?.apiResumesAt !== undefined ? { apiResumesAt: active.apiResumesAt } : {}),
    ...(t.cause ? { threadId: t.cause.threadId } : {}),
    attention: ledger.attentionByTodo(t.id).map((r) => ({ id: r.id, title: r.title })),
    actions,
    pinned: ledger.listPins().some((p) => p.ref === `todo:${t.id}` && p.state === "pinned"),
    ...sizeOf(t),
    workKind: t.workKind,
    ...verificationOf(ledger, t),
    acceptance: t.acceptance.map((i) => ({ id: i.id, text: i.text, kind: i.kind, passed: t.passes[i.id] !== undefined, ...(i.i18n ? { i18n: i.i18n } : {}) })),
    ...causeAndIncident(ledger, t),
    ...prOf(ledger, t),
  };
}

/** The PR link of a todo: the link a round answers (`prLinkId`), else the link this todo opened (`todoId`). */
function prOf(ledger: Ledger, t: TodoRow): Pick<TodoDetail, "pr"> {
  const link = (t.prLinkId !== undefined ? ledger.prLinkById(t.prLinkId) : undefined) ?? ledger.prLinks({ project: t.project }).find((l) => l.todoId === t.id);
  if (!link) return {};
  return { pr: { id: link.id, repo: link.repo, number: link.number, project: link.project, url: link.url, state: link.state, ...(t.prRound !== undefined ? { round: t.prRound } : {}) } };
}

/** The todo's newest cause and its incident, both optional (plain reads). */
function causeAndIncident(ledger: Ledger, t: TodoRow): Pick<TodoDetail, "cause" | "incident"> {
  const c = ledger.latestCause({ todoId: t.id, orderId: t.orderId ?? "" });
  const inc = t.incidentId !== undefined ? ledger.incidentById(t.incidentId) : undefined;
  const condition = c && "status" in c.body && c.body.status === "suspected" ? cap(c.body.condition) : c && "noDefectFound" in c.body ? cap(c.body.noDefectFound.summary) : undefined;
  return {
    ...(c
      ? {
          cause: {
            status: c.status,
            revision: c.revision,
            ...(c.file !== undefined ? { file: c.file } : {}),
            ...(c.line !== undefined ? { line: c.line } : {}),
            ...(condition ? { condition } : {}),
            ...(c.causeProject !== undefined ? { causeProject: c.causeProject } : {}),
          },
        }
      : {}),
    ...(inc ? { incident: { id: inc.id, state: inc.state } } : {}),
  };
}

/** Folders directly under `root` that are git repos — the New-project picker's options. */
export function listRepos(root = "/home"): string[] {
  try {
    return readdirSync(root)
      .map((d) => join(root, d))
      .filter((p) => {
        try {
          return statSync(p).isDirectory() && existsSync(join(p, ".git"));
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

export function dashboardSnapshot(opts: {
  registry: Registry;
  ledger: Ledger;
  usage?: UsageMeter;
  /** The spend journal's queries; absent = today's snapshot with no `spend`. */
  spendBook?: SpendViewBook;
  /** cfg.spend.windowGuard, for the guard line. */
  windowGuard?: WindowGuardMode;
  /** cfg.spend.viewDays (default: the SPEND defaults). */
  spendViewDays?: number;
  /** cfg.usage: the pace line needs it (ADR-0113); absent = no pace. */
  usageCfg?: UsageCfg;
  /** Epoch ms of the first journal row. */
  spendSince?: number;
  chatId: number;
  now?: number;
  reposRoot?: string;
  sdkProvider?: Provider;
  claudeBilling?: "subscription" | "api";
  soloEnabled?: boolean;
  signals?: StatusContextDeps["signals"];
  /** Per-model overrides take precedence over this session's SDK reports, just like the gates. */
  windowTokensByModel?: Record<string, number>;
  /** The sweet-spot lines (cfg.contextPolicy), for each row's band. */
  contextPolicy?: BandCfg;
  /** cfg.decisionSettle.keepPatterns, for the waiting items' `keep` (default DEFAULT_KEEP_PATTERNS). */
  keepPatterns?: readonly string[];
  /** The deploy gap, read by the caller (it reads git). */
  deploy?: IntegrationGap;
  /** The running build, fixed at boot (ADR-0056). */
  build?: RunningBuild;
}): DashState {
  const now = opts.now ?? Date.now();
  const activeId = opts.registry.findByChat(opts.chatId)?.id;
  const projects: DashProject[] = opts.registry.list().map((s) => {
    let ctxPct: number | undefined;
    let ctxBand: ContextBand | undefined;
    let ctxSuspect = false;
    if (s.sdkSessionId) {
      try {
        const sig = statusContext(opts, s.order.folder, s.sdkSessionId, now);
        // A guessed window gives a meaningless % (ADR-0013) — show none until the SDK reports one.
        if (sig && sig.occupancy > 1) ctxSuspect = true; // impossible: show "?", never the number (spec §8.5)
        else if (sig && sig.windowKnown !== false) {
          ctxPct = Math.round(sig.occupancy * 100);
          if (opts.contextPolicy) ctxBand = contextBand(sig.occupancy, opts.contextPolicy);
        }
      } catch {
        // skip on error
      }
    }
    let lastReset: DashProject["lastReset"];
    try {
      const last = lastContextReset(opts.ledger, s.order.folder);
      if (last) lastReset = { verdict: last.verdict, reason: last.reason, at: last.at };
    } catch {
      // skip on error
    }
    return {
      id: s.id,
      ...sessionStatusView(opts.registry, s, now),
      status: s.status,
      task: s.order.task,
      active: s.id === activeId,
      ageMs: now - s.startedAt,
      activity: s.activity,
      queued: opts.registry.getControl(s.id)?.queued?.() ?? 0,
      ctxPct,
      ctxBand,
      ...(ctxSuspect ? { ctxSuspect } : {}),
      lastReset,
      ...incidentsOf(opts.ledger, s.order.folder),
      stop: projectStop(opts.ledger, s),
    };
  });
  const recent = opts.ledger.listRecent(8).map((o) => ({
    folder: o.folder,
    task: o.task,
    status: opts.ledger.getOutcome(o.id)?.status ?? "pending",
  }));
  const todos = activeTodos(opts.ledger, undefined, now);
  const contextEvents: DashContextEvent[] = opts.ledger.listContextEvents({ limit: CONTEXT_EVENTS_SHOWN }).map((e) => ({
    project: basename(e.folder),
    folder: e.folder,
    verdict: e.verdict,
    reason: e.reason,
    boundary: e.boundary,
    occupancy: e.occupancy,
    at: e.at,
    ...(typeof e.detail?.steps === "number" ? { steps: e.detail.steps } : {}),
    ...(typeof e.detail?.success === "boolean" ? { success: e.detail.success } : {}),
  }));
  // One bad row must not blank the whole console: the waiting list fails soft to empty.
  let waiting: WaitingItem[] = [];
  try {
    waiting = waitingWork(opts.ledger, { keepPatterns: opts.keepPatterns ?? DEFAULT_KEEP_PATTERNS });
  } catch {
    // skip on error
  }
  const selectedSdk = opts.sdkProvider ?? "subscription";
  const switching: NonNullable<WorkerSdkState["switching"]> = [];
  for (const session of opts.registry.list()) {
    if (session.order.source !== "neo" || session.customerDriven) continue;
    const control = opts.registry.getControl(session.id);
    if (!control) continue;
    const actual = (control.tools?.provider === "claude" ? "subscription" : control.tools?.provider ?? session.sdkProvider) ?? "unknown";
    const billingChanged = actual === "subscription" && selectedSdk === "subscription" && (control.claudeBilling ?? "subscription") !== (opts.claudeBilling ?? "subscription");
    if ((actual === "subscription" || actual === "codex" || actual === "unknown") && (actual !== selectedSdk || billingChanged)) {
      switching.push({ name: session.name, provider: actual, blocked: !control.closed?.() });
    }
  }
  const usageSnap = opts.usage?.reader
    ? opts.usage.reader.peek(now) ?? {
      rateLimits: opts.usage.rateLimits().filter(l => !!l.rateLimitType), computedAt: now,
      turnCount: null, perWindow: null, weeklyResetAt: null, contextOccupancy: null,
    }
    : opts.usage?.snapshot(now) ?? null;
  const spend = opts.spendBook
    ? dashboardSpend(opts.ledger, opts.spendBook, now, usageSnap?.rateLimits ?? [], {
      days: opts.spendViewDays, pace: opts.usageCfg?.pace, windowGuard: opts.windowGuard, since: opts.spendSince,
    })
    : undefined;
  return {
    todos,
    contextEvents,
    waiting,
    ...(opts.deploy ? { deploy: opts.deploy } : {}),
    ...(opts.build ? { build: opts.build } : {}),
    running: runningCalls(opts.registry),
    projects,
    sdk: { ...workerSdkState(selectedSdk, opts.claudeBilling, opts.soloEnabled), switching },
    usage: usageSnap,
    ...(spend ? { spend } : {}),
    loops: listLoops(opts.ledger),
    recent,
    repos: listRepos(opts.reposRoot),
  };
}

/** Every open session's running tool calls, newest first (ADR-0058). A broken handle hides only itself. */
function runningCalls(registry: Registry): DashRunningCall[] {
  const out: DashRunningCall[] = [];
  for (const s of registry.list()) {
    try {
      const tools = registry.getControl(s.id)?.tools;
      for (const c of tools?.running() ?? []) {
        out.push({ session: s.id, name: s.name, project: basename(s.lane?.projectFolder ?? s.order.folder), toolUseId: c.toolUseId, tool: c.tool, summary: c.summary, since: c.since, provider: tools!.provider });
      }
    } catch {
      // skip on error
    }
  }
  return out.sort((a, b) => b.since - a.since);
}

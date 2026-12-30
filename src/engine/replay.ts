// W4 T15 (ADR-0090, spec §3.11 and §10): the replay core. A cohort is a named set of past todos kept in the ledger;
// a batch runs them again, one at a time, under the current harness; the report compares each run with the recorded
// one. Pure logic over injected seams (ledger, dispatch, clock, sleep): no git remote command runs here, and a
// replay is never marked better on a missing fact (fail closed).
import { ltrIsolate } from "./bidi";
import type { TaskHistory } from "./history";
import type { AcceptanceItem } from "./acceptance";
import type { DispatchDeps } from "./dispatch";
import { git, hasCommit, type GitRunner } from "./git-read";
import { denyAllTrust } from "./ingress";
import { NO_DISPATCHER } from "./customer-session";
import type { Ledger, ReplayEntry as ReplayRow, ReplayRun, ReplayRunEnd, ReplayRunState } from "./ledger";
import { ORDER_SIZES, type OrderSize } from "./order-size";
import { totalTokens, type RunTokens } from "./session-runner";
import { WORK_KINDS, type OrderVerdict, type WorkKind } from "./verdict";
import type { VerifyMode } from "./verify-cfg";
import type { ReplayCfg } from "./efficiency-cfg";

export const REPLAY_LABELS = ["bug", "feature", "cross-service", "no-defect", "other"] as const;
export type ReplayLabel = (typeof REPLAY_LABELS)[number];
const VERIFY_MODES: readonly string[] = ["off", "observe", "enforce"];

/** Solved = the run claims it is done, or that there was nothing to change (spec §10.3). */
const SOLVED: ReadonlySet<string> = new Set(["ready", "no_change_needed"]);

export interface ReplayRecorded {
  verdict: OrderVerdict;
  tokens: number;
  tokensSource: "journal" | "corrected" | "raw";
  interventions: number;
  minutes: number;
  orderIds: string[];
}
export interface ReplayEntry {
  cohort: string; todoId: number; label: ReplayLabel; project: string; folder: string;
  workKind: WorkKind; size: OrderSize; brief: string; baseSha: string; policyHash: string;
  acceptance: AcceptanceItem[]; verifyMode: VerifyMode;
  recorded: ReplayRecorded;
}

export type ReplayLedger = Pick<
  Ledger,
  | "todoById" | "todoReplayFacts" | "interventionsFor" | "orderTokens" | "policyByHash" | "verifiedRows" | "verificationsForOrder"
  | "replayEntries" | "startReplayRun" | "endReplayRun"
>;

const sum = (t: RunTokens | undefined): number => totalTokens(t);

/** One entry from the ledger's facts (spec §10.1), or `{ skip }` with the first missing fact. `run` is the bounded
 *  git reader the base commit is checked with. */
export function buildEntry(l: ReplayLedger, cohort: string, todoId: number, label: ReplayLabel, run: GitRunner = git): ReplayEntry | { skip: string } {
  if (!REPLAY_LABELS.includes(label)) return { skip: `unknown label "${String(label)}"` };
  const todo = l.todoById(todoId);
  if (!todo) return { skip: `no such todo #${todoId}` };
  // A customer's brief is never run again as operator work (spec §13.1): customer firewall, fail closed.
  if (todo.createdBy === "customer") return { skip: "a customer todo is never replayed" };
  const f = l.todoReplayFacts(todoId);
  if (!f.verdict) return { skip: "no recorded verdict" };
  if (!f.baseSha) return { skip: "no base commit" };
  if (!hasCommit(todo.folder, f.baseSha, run)) return { skip: `base commit ${f.baseSha.slice(0, 12)} is not in the repository` };
  if (!f.policyHash) return { skip: "no recorded policy" };
  if (!l.policyByHash(todo.folder, f.policyHash)) return { skip: "the recorded policy body is missing" };
  if (!f.verifyMode || !VERIFY_MODES.includes(f.verifyMode)) return { skip: "no recorded verify mode" };
  if (f.minutes === undefined) return { skip: "no recorded minutes" };
  const tokens = recordedTokens(l, f.orderIds, todo.folder);
  if (!tokens) return { skip: "no recorded tokens" };
  return {
    cohort, todoId, label, project: todo.project, folder: todo.folder, workKind: todo.workKind, size: todo.size, brief: todo.brief,
    baseSha: f.baseSha, policyHash: f.policyHash, acceptance: todo.acceptance, verifyMode: f.verifyMode as VerifyMode,
    recorded: { verdict: f.verdict as OrderVerdict, tokens: tokens.tokens, tokensSource: tokens.source, interventions: l.interventionsFor(f.orderIds), minutes: f.minutes, orderIds: f.orderIds },
  };
}

/** The journal's sum over the orders; else the outcomes' and verifications' tokens. The "corrected" source has no
 *  reader yet, so it is never produced. */
function recordedTokens(l: ReplayLedger, orderIds: string[], folder: string): { tokens: number; source: "journal" | "raw" } | undefined {
  const booked = orderIds.map((id) => l.orderTokens(id)).filter((t): t is RunTokens => t !== undefined);
  if (booked.length > 0) return { tokens: booked.reduce((a, t) => a + sum(t), 0), source: "journal" };
  const ids = new Set(orderIds);
  const rows = l.verifiedRows({ folder, since: 0, until: Number.MAX_SAFE_INTEGER }).filter((r) => ids.has(r.orderId) && r.tokens !== undefined);
  if (rows.length === 0) return undefined;
  let n = 0;
  for (const r of rows) n += sum(r.tokens) + l.verificationsForOrder(r.orderId).reduce((a, v) => a + sum(v.tokens), 0);
  return { tokens: n, source: "raw" };
}

// ---- ledger rows ----------------------------------------------------------------------------------------------
export function entryToRow(e: ReplayEntry, addedAt: number): ReplayRow {
  return {
    cohort: e.cohort, todoId: e.todoId, label: e.label, project: e.project, folder: e.folder, workKind: e.workKind, size: e.size,
    brief: e.brief, baseSha: e.baseSha, policyHash: e.policyHash, ...(e.acceptance.length ? { acceptance: JSON.stringify(e.acceptance) } : {}),
    verifyMode: e.verifyMode, recorded: e.recorded, addedAt,
  };
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** A stored row as an entry, or undefined when any field is not what a replay needs (fail closed). */
export function entryFromRow(r: ReplayRow): ReplayEntry | undefined {
  const rec = r.recorded as Partial<ReplayRecorded> | null;
  if (!rec || typeof rec !== "object") return undefined;
  if (!REPLAY_LABELS.includes(r.label as ReplayLabel)) return undefined;
  if (!(WORK_KINDS as readonly string[]).includes(r.workKind) || !(ORDER_SIZES as readonly string[]).includes(r.size)) return undefined;
  if (!VERIFY_MODES.includes(r.verifyMode)) return undefined;
  if (typeof rec.verdict !== "string" || !isNum(rec.tokens) || !isNum(rec.interventions) || !isNum(rec.minutes) || !Array.isArray(rec.orderIds)) return undefined;
  if (rec.tokensSource !== "journal" && rec.tokensSource !== "corrected" && rec.tokensSource !== "raw") return undefined;
  let acceptance: AcceptanceItem[] = [];
  if (r.acceptance !== undefined) {
    try {
      const a: unknown = JSON.parse(r.acceptance);
      if (!Array.isArray(a)) return undefined;
      acceptance = a as AcceptanceItem[];
    } catch {
      return undefined;
    }
  }
  return {
    cohort: r.cohort, todoId: r.todoId, label: r.label as ReplayLabel, project: r.project, folder: r.folder, workKind: r.workKind as WorkKind,
    size: r.size as OrderSize, brief: r.brief, baseSha: r.baseSha, policyHash: r.policyHash, acceptance, verifyMode: r.verifyMode as VerifyMode,
    recorded: { verdict: rec.verdict as OrderVerdict, tokens: rec.tokens, tokensSource: rec.tokensSource, interventions: rec.interventions, minutes: rec.minutes, orderIds: rec.orderIds as string[] },
  };
}

// ---- batches --------------------------------------------------------------------------------------------------
export interface ReplayOutcome {
  state: Extract<ReplayRunState, "done" | "failed" | "skipped" | "unavailable">;
  orderId?: string;
  verdict?: string;
  tokens?: number;
  interventions?: number;
  minutes?: number;
  freshCacheRead?: number;
  freshInputSide?: number;
  usageReceipt?: string;
  detail?: string;
}
export interface ReplayBatch {
  batch: string;
  cohort: string;
  /** Why the whole batch did not start. */
  refused?: string;
  /** True when a stop request or a held-then-stopped wait ended it early. */
  stopped: boolean;
  /** Why `allowNext` ended the batch (set only then). */
  stopReason?: string;
  counts: Record<ReplayRunState, number>;
}
export interface ReplayDeps {
  ledger: ReplayLedger;
  dispatch: (e: ReplayEntry, run: { runId: number; batch: string }) => Promise<ReplayOutcome>;
  cfg: () => ReplayCfg;
  harness: () => { sha: string; cfgHash: string };
  now: () => number;
  stopRequested: () => boolean;
  heldByReserve: () => boolean;
  /** Waits on the injected clock; a hold polls with it, never spins. */
  sleep: (ms: number) => Promise<void>;
  /** The pause between two checks of a hold (the daemon passes the scheduler tick). */
  holdPollMs: number;
  /** Asked before each run; a no ends the batch (`stopped`, with the reason), it never waits. */
  allowNext?: () => { ok: boolean; reason: string };
}

const zeroCounts = (): Record<ReplayRunState, number> => ({ queued: 0, running: 0, done: 0, skipped: 0, unavailable: 0, failed: 0 });
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Run a cohort's entries one at a time. Never throws. */
export async function runBatch(cohort: string, d: ReplayDeps, opts: { label?: string; only?: number[]; repeat?: number } = {}): Promise<ReplayBatch> {
  const batch = `${cohort}-${d.now().toString(36)}`;
  const out: ReplayBatch = { batch, cohort, stopped: false, counts: zeroCounts() };
  try {
    if (!d.cfg().enabled) return { ...out, refused: "replay is off (set replay.enabled)" };
    const rows = d.ledger
      .replayEntries(cohort)
      .filter((r) => (opts.label === undefined || r.label === opts.label) && (opts.only === undefined || opts.only.includes(r.todoId)));
    if (rows.length === 0) return { ...out, refused: `no entries in cohort "${cohort}"` };
    const harness = d.harness();
    const repeat = Math.max(1, Math.floor(opts.repeat ?? 1));
    runs: for (const row of rows) {
      for (let i = 0; i < repeat; i++) {
        while (!d.stopRequested() && d.heldByReserve()) await d.sleep(d.holdPollMs);
        if (d.stopRequested()) { out.stopped = true; break runs; }
        const next = d.allowNext?.();
        if (next && !next.ok) { out.stopped = true; out.stopReason = next.reason; break runs; }
        const state = await runOne(row, batch, cohort, harness, d);
        out.counts[state]++;
      }
    }
  } catch (e) {
    return { ...out, refused: `replay failed: ${msg(e)}` };
  }
  return out;
}

async function runOne(row: ReplayRow, batch: string, cohort: string, harness: { sha: string; cfgHash: string }, d: ReplayDeps): Promise<ReplayRunState> {
  const entry = entryFromRow(row);
  const runId = d.ledger.startReplayRun({ batch, cohort, todoId: row.todoId, label: row.label, kind: row.kind ?? "recorded", harnessSha: harness.sha, harnessCfg: harness.cfgHash, startedAt: d.now() });
  let end: ReplayRunEnd;
  if (!entry) {
    end = { state: "skipped", detail: "the stored entry is unreadable", endedAt: d.now() };
  } else {
    try {
      const o = await d.dispatch(entry, { runId, batch });
      // A "done" run with no verdict has nothing to compare: unavailable, never a pass.
      const state = o.state === "done" && !o.verdict ? "unavailable" : o.state;
      end = { ...o, state, ...(state !== o.state ? { detail: o.detail ?? "the run ended without a verdict" } : {}), endedAt: d.now() };
    } catch (e) {
      end = { state: "failed", detail: msg(e), endedAt: d.now() };
    }
  }
  try {
    d.ledger.endReplayRun(runId, end);
  } catch {
    // the row stays `running`; the boot cut marks it unavailable
  }
  return end.state;
}

// ---- replay deps ----------------------------------------------------------------------------------------------
export interface ReplaySink {
  /** One operator-shaped event the run could not have: an escalation denied, a question answered by the stub. */
  intervention(): void;
  reply: DispatchDeps["reply"];
  /** A dispatch result that would have gone to the company. */
  report(project: string, text: string): void;
}

export const REPLAY_ASK_ANSWER = "No operator in a replay: choose your recommended option, say so in your report, and continue.";
/** The answer to an `ask_operator` call in a replay; each answer counts as an intervention. */
export function replayAskStub(sink: Pick<ReplaySink, "intervention">): string {
  sink.intervention();
  return REPLAY_ASK_ANSWER;
}

/** Every `DispatchDeps` key and what a replay does with it. A `Record` over the keys, so a new field does not compile
 *  until it is classified. */
export const REPLAY_DEPS_CLASS: Record<keyof DispatchDeps, "kept" | "stripped" | "replaced"> = {
  mainWorkspaceRuntime: "stripped", ledger: "replaced", registry: "kept", meter: "kept", usage: "kept", trust: "replaced", reply: "replaced", askApproval: "replaced",
  sendFile: "stripped", resultEvidence: "stripped", postPlan: "stripped", editPlan: "stripped", plans: "kept", commitFinish: "kept", notes: "stripped",
  tools: "kept", history: "replaced", verify: "kept", historyCfg: "kept", corrections: "stripped", autoVerdicts: "replaced", whatChanged: "kept", telemetry: "stripped", answers: "stripped", deploy: "stripped", changesets: "stripped", whatChangedGraph: "kept",
  verbatimOrder: "kept", noProgress: "kept", consult: "kept", postDecision: "stripped", replayHooks: "replaced", planner: "kept", implementer: "kept", handoffNotesDir: "kept", dispatchStallMs: "kept", workerShell: "kept",
  procFs: "kept", dispatchProgressMs: "kept", dispatchSpinDigests: "kept", dispatchSpinPolicy: "kept", toolLoopLimit: "kept",
  toolLoopExempt: "kept", dispatcher: "replaced", liveness: "kept", dispatchGraceMs: "kept", apiRetryLadderMs: "kept",
  apiRetryJitterFrac: "kept", contextPolicy: "kept", workers: "kept", models: "kept", providers: "kept", governor: "stripped",
  lanes: "kept", customerSessions: "kept", customerSandboxCheck: "kept", sandbox: "kept", protectedFolders: "kept", toolControl: "kept",
  sizes: "kept", kinds: "kept", workerContext: "kept", workerToolOutput: "kept", workerEnv: "kept", lifecycle: "kept", subagents: "kept", leads: "kept", spendBook: "kept", archive: "kept", contextCfg: "kept", briefs: "kept", drainWindowMs: "kept", cooldown: "kept", apiWaits: "kept",
  apiLimitWakeEarly: "kept", apiLimitWakeJitterMs: "kept", projectMessage: "stripped", workRoot: "kept", projects: "kept",
  github: "kept", neoFolder: "kept", codebaseMemory: "kept", codebaseMemoryBin: "stripped", companyFolder: "stripped", todo: "stripped", trace: "kept",
};

function readOnlyHistory(h: TaskHistory, until?: number): TaskHistory {
  const refused = "memory is read-only in a replay";
  return new Proxy(h, {
    get(t, k) {
      // Only what existed at the base commit: clamp `until`, drop a later or timeless hit.
      if (k === "search" && until !== undefined) {
        return async (q: Parameters<TaskHistory["search"]>[0], o?: Parameters<TaskHistory["search"]>[1]) => {
          const r = await t.search({ ...q, until: Math.min(q.until ?? until, until) }, o);
          return { ...r, hits: (r.hits ?? []).filter((x) => typeof x.at === "number" && Number.isFinite(x.at) && x.at <= until) };
        };
      }
      if (k === "remember") return () => ({ ok: false, error: refused });
      if (k === "forget") return async () => ({ ok: false, error: refused, chunks: 0, points: 0 });
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/** The deps a replay run builds its tools from, the way `ingressToolDeps` does for a customer run: side effects
 *  stripped, escalations denied and counted, output routed to the sink. */
export function replayToolDeps(deps: DispatchDeps, sink: ReplaySink, opts: { historyUntil?: number; noCodebaseMemory?: boolean } = {}): DispatchDeps {
  const real = deps.ledger;
  const ledger = new Proxy(real, {
    get(t, k) {
      if (k === "queueDispatcherReport") return (project: string, text: string) => { sink.report(project, text); return 0; };
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  const history = deps.history;
  return {
    ...deps,
    ledger,
    // No operator: nothing is trusted, and every escalation is denied and counted.
    trust: denyAllTrust(),
    askApproval: async () => { sink.intervention(); return "deny"; },
    // The auto-deny is no operator's verdict: it records no correction (and `corrections` is stripped).
    autoVerdicts: true,
    reply: sink.reply,
    // Nothing is posted and no decision is raised: `ask_operator` answers `replayAskStub`, and a plan counts one intervention.
    postDecision: undefined,
    replayHooks: { ask: () => replayAskStub(sink), plans: (count) => { for (let i = 0; i < count; i++) sink.intervention(); } },
    // A run searches the history but saves and forgets nothing.
    history: history && readOnlyHistory(history, opts.historyUntil),
    codebaseMemoryBin: undefined,
    ...(opts.noCodebaseMemory ? { codebaseMemory: undefined } : {}),
    dispatcher: NO_DISPATCHER,
    // Stripped: the fence is not approvable (no standing write approval), and nothing reaches the operator.
    corrections: undefined, governor: undefined, companyFolder: undefined, todo: undefined, notes: undefined, projectMessage: undefined,
    mainWorkspaceRuntime: undefined, sendFile: undefined, resultEvidence: undefined, postPlan: undefined, editPlan: undefined, deploy: undefined, telemetry: undefined, answers: undefined, changesets: undefined,
  };
}

// ---- the report -----------------------------------------------------------------------------------------------
export type ReplayChange = "better" | "same" | "worse" | "unavailable";
export interface ReplayReportRow {
  todoId: number; label: ReplayLabel; state: ReplayRunState; verdict?: string; change: ReplayChange;
  recordedTokens: number; tokens?: number; tokenChangePct: number | null;
  interventionChange: number | null; minutes?: number; recordedMinutes: number;
}
export interface ReplayTotals {
  better: number; same: number; worse: number; unavailable: number;
  recordedTokens: number; runTokens: number; tokenChangePct: number | null;
  recordedInterventions: number; runInterventions: number;
  /** Fresh-start cache share of the batch, or null with no data. */
  freshCacheShare: number | null;
}
export interface ReplayBatchReport {
  batch: string; label?: string; harnessSha: string; harnessCfg: string;
  rows: ReplayReportRow[]; totals: ReplayTotals; byLabel: Partial<Record<ReplayLabel, ReplayTotals>>;
}
export interface ReplayReport { batches: ReplayBatchReport[] }

const pct = (from: number, to: number): number | null => (from > 0 ? ((to - from) / from) * 100 : null);

function change(rec: string, run: ReplayRun): ReplayChange {
  // Anything missing is "unavailable": a run is never better on a missing fact.
  if (run.state !== "done" || !run.verdict) return "unavailable";
  const was = SOLVED.has(rec);
  const now = SOLVED.has(run.verdict);
  return was === now ? "same" : now ? "better" : "worse";
}

function totalsOf(rows: Array<{ row: ReplayReportRow; entry: ReplayEntry; run: ReplayRun }>): ReplayTotals {
  const t: ReplayTotals = { better: 0, same: 0, worse: 0, unavailable: 0, recordedTokens: 0, runTokens: 0, tokenChangePct: null, recordedInterventions: 0, runInterventions: 0, freshCacheShare: null };
  let cache = 0, side = 0;
  for (const { row, entry, run } of rows) {
    t[row.change]++;
    if (row.tokens !== undefined) { t.recordedTokens += row.recordedTokens; t.runTokens += row.tokens; }
    if (run.interventions !== undefined) { t.recordedInterventions += entry.recorded.interventions; t.runInterventions += run.interventions; }
    cache += run.freshCacheRead ?? 0;
    side += run.freshInputSide ?? 0;
  }
  t.tokenChangePct = pct(t.recordedTokens, t.runTokens);
  t.freshCacheShare = side > 0 ? cache / side : null;
  return t;
}

/** The recorded run against each batch (spec §10.3). A todo run twice in one batch counts its last run. */
export function compareBatches(entries: ReplayEntry[], runs: ReplayRun[]): ReplayReport {
  const byTodo = new Map(entries.map((e) => [e.todoId, e]));
  const order: string[] = [];
  const groups = new Map<string, Map<number, ReplayRun>>();
  for (const r of runs) {
    if (!byTodo.has(r.todoId)) continue;
    if (!groups.has(r.batch)) { groups.set(r.batch, new Map()); order.push(r.batch); }
    groups.get(r.batch)!.set(r.todoId, r);
  }
  const batches = order.map((batch): ReplayBatchReport => {
    const items = [...groups.get(batch)!.values()]
      .sort((a, b) => a.todoId - b.todoId)
      .map((run) => {
        const entry = byTodo.get(run.todoId)!;
        const compared = run.state === "done" && run.tokens !== undefined;
        const row: ReplayReportRow = {
          todoId: run.todoId, label: entry.label, state: run.state, ...(run.verdict ? { verdict: run.verdict } : {}),
          change: change(entry.recorded.verdict, run), recordedTokens: entry.recorded.tokens,
          ...(compared ? { tokens: run.tokens! } : {}),
          tokenChangePct: compared ? pct(entry.recorded.tokens, run.tokens!) : null,
          interventionChange: run.interventions !== undefined ? run.interventions - entry.recorded.interventions : null,
          ...(run.minutes !== undefined ? { minutes: run.minutes } : {}), recordedMinutes: entry.recorded.minutes,
        };
        return { row, entry, run };
      });
    const byLabel: Partial<Record<ReplayLabel, ReplayTotals>> = {};
    for (const label of REPLAY_LABELS) {
      const part = items.filter((i) => i.entry.label === label);
      if (part.length) byLabel[label] = totalsOf(part);
    }
    const first = items[0]!.run;
    return { batch, ...(first.label ? { label: first.label } : {}), harnessSha: first.harnessSha, harnessCfg: first.harnessCfg, rows: items.map((i) => i.row), totals: totalsOf(items), byLabel };
  });
  return { batches };
}

const n = (v: number): string => ltrIsolate(Math.round(v));
const signed = (v: number | null): string => (v === null ? "n/a" : ltrIsolate(`${v > 0 ? "+" : ""}${v.toFixed(1)}%`));
const totalsLine = (t: ReplayTotals): string =>
  `better ${n(t.better)} · same ${n(t.same)} · worse ${n(t.worse)} · unavailable ${n(t.unavailable)} · tokens ${n(t.recordedTokens)} -> ${n(t.runTokens)} (${signed(t.tokenChangePct)}) · interventions ${n(t.recordedInterventions)} -> ${n(t.runInterventions)}`;

/** The report as plain text; every number is an LTR isolate. */
export function renderReport(r: ReplayReport): string {
  if (r.batches.length === 0) return "No replay runs to compare.";
  const out: string[] = [];
  for (const b of r.batches) {
    out.push(`Batch ${ltrIsolate(b.batch)}${b.label ? ` (${b.label})` : ""} · harness ${ltrIsolate(b.harnessSha)} · config ${ltrIsolate(b.harnessCfg)}`);
    for (const row of b.rows) {
      out.push(`  #${ltrIsolate(row.todoId)} ${row.label}: ${row.change}${row.verdict ? ` (${row.verdict})` : ` (${row.state})`} · tokens ${n(row.recordedTokens)} -> ${row.tokens === undefined ? "n/a" : n(row.tokens)} (${signed(row.tokenChangePct)}) · interventions ${row.interventionChange === null ? "n/a" : ltrIsolate(row.interventionChange > 0 ? `+${row.interventionChange}` : row.interventionChange)} · minutes ${row.minutes === undefined ? "n/a" : n(row.minutes)}`);
    }
    for (const label of REPLAY_LABELS) {
      const t = b.byLabel[label];
      if (t) out.push(`  ${label}: ${totalsLine(t)}`);
    }
    out.push(`  total: ${totalsLine(b.totals)}${b.totals.freshCacheShare === null ? "" : ` · fresh-start cache ${ltrIsolate(`${Math.round(b.totals.freshCacheShare * 100)}%`)}`}`);
  }
  return out.join("\n");
}

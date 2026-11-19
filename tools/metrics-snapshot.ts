// Baseline metrics snapshot (W0.7 of the world-class coding agent plan). Read-only over the ledger:
// it opens the file with `readonly: true` and never writes.
//
//   bun tools/metrics-snapshot.ts [--ledger <path>] [--history <path>] [--since YYYY-MM-DD] [--json] [--corrected]
//
// Per UTC day and in total: dispatches, ok rate, tokens per dispatch (only dispatches that carry
// tokens; the count without is reported), split by workClass; subscription window share (the max
// `rate_limit_sample` utilisation per window type); interventions per dispatch (operator decisions
// plus approval timeouts, divided by dispatches). Metrics are in tokens and window share, never
// dollars. The last line is the verified-solved numbers (tokens per verified-solved task, WCCA W1
// spec 6.9). See docs/metrics.md.
import { Database } from "bun:sqlite";
import { LEDGER_PATH, verificationsOfOrder, verifiedRowsOf } from "../src/engine/ledger";
import { verifiedLine, verifiedStats, type VerifiedStats } from "../src/engine/verify-metrics";
import { totalTokens } from "../src/engine/session-runner";
import { spendDelta, type Reading } from "../src/engine/spend";
import { prMetrics } from "../src/engine/pr-metrics";
import { autoMemoryDir, memoryHealth, nodeNoteFs, type LoadLimit } from "../src/engine/memory-dir";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import type { HistoryKind } from "../src/engine/history/store";
import { HISTORY_DEFAULTS } from "../src/engine/history/defaults";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

const DAY_MS = 86_400_000;
/** Shown only for a ledger below v21, which has no PR data (W3, ADR-0097). */
const NOTE = "mergedAgentPrsPerWeek is 0 until W3 produces the data.";
/** The ledger event the incident tick records when a fixed incident is seen again (incidents.ts). */
const REOPENED_EVENT = "incident_reopened";

export interface ClassStats {
  dispatches: number;
  ok: number;
  okRate: number | null;
  tokensPerDispatch: number | null;
  withTokens: number;
  withoutTokens: number;
}
export interface Stats extends ClassStats {
  byWorkClass: Record<string, ClassStats>;
  windowShare: Record<string, number>;
  interventions: number;
  interventionsPerDispatch: number | null;
}
export interface DayStats extends Stats {
  day: string;
}
export interface Snapshot {
  since: string;
  until: string;
  days: DayStats[];
  total: Stats;
  /** Tokens per verified-solved task over the same window (spec 6.9); null when the ledger has no verification columns. */
  verified: VerifiedStats | null;
  /** `incident_reopened` events in the window (W2). */
  reopenedIncidents: number;
  /** PR metrics (W3, spec §11); zeros and `note` on a ledger below v21. A ratio with no PR behind it is null. */
  mergedAgentPrsPerWeek: number;
  medianHoursReadyToMerge: number | null;
  /** Merged agent PRs with no ready time (left out of the median). */
  mergedWithoutReady: number;
  interventionsPerPr: number | null;
  roundsPerPr: number | null;
  depOpen: number;
  depMedianAgeDays: number | null;
  depOldestDays: number | null;
  /** "Index the why" numbers (W7, spec 11.4); null on a ledger below v22. */
  why: WhyMetrics | null;
  /** The spend journal's numbers (W4, spec 11.5); absent on a ledger with no `spend` table or no rows. */
  spend?: SpendMetrics;
  /** The deploy numbers (W5, spec 10.5); absent on a ledger with no `deploys` table or no deploy rows in the window. */
  deploy?: DeployMetrics;
  /** The change-set numbers (W6, spec 10.5); absent on a ledger with no `changesets` table or no rows in the window. */
  changesets?: ChangesetStats;
  note?: string;
}
export interface ChangesetStats {
  /** Change-sets created in the window, per UTC month (YYYY-MM), by their state now. */
  months: Array<{ month: string; byState: Record<string, number> }>;
  total: { changesets: number; byState: Record<string, number> };
  /** Median hours from approval to the end of a `done` change-set; null with none. */
  medianHoursApprovedToDone: number | null;
  /** Median hours a leg waited from creation (held) to its start; null with no started leg. */
  medianHoursLegHeld: number | null;
  /** Legs created in the window, per role: how many, how many are `failed` now, and the share. */
  legFailureByRole: Record<string, { legs: number; failed: number; rate: number | null }>;
  /** Contract legs that ended `skipped` (both contracts kept). */
  skippedContractLegs: number;
  /** Compatibility cells stored in the window, by result. Cache hits write no row, so they are not counted. */
  cells: { total: number; pass: number; fail: number; unavailable: number };
  /** W5 proposals the compatibility step stopped (`deploy_state` checking to failed, "the compatibility check ..."). */
  deploysRefusedByCompat: number;
}
export interface DeployMetrics {
  /** Deploys (kind `deploy`) created in the window, per UTC week (the Monday's date), by their state now. */
  weeks: Array<{ week: string; byState: Record<string, number> }>;
  total: { deploys: number; byState: Record<string, number> };
  /** Deploys decided after `up` started: `live`, or one of the failure states below. */
  reachedUp: number;
  /** `rolled_back`, `rollback_failed`, `needs_operator` and `failed`, among those that reached `up`. */
  failedAfterUp: number;
  /** failedAfterUp / reachedUp; null with none reached `up`. */
  changeFailureRate: number | null;
  /** Median minutes from approval to `live`; null with none live. */
  medianMinutesToLive: number | null;
  /** Mean minutes from entering `needs_operator` to leaving it (events in the window); null with none left. */
  meanMinutesNeedsOperatorToResolved: number | null;
  /** Rollbacks the engine started itself (a deploy went `deploying`/`verifying` to `rolling_back`). */
  automaticRollbacks: number;
  /** Rows of kind `rollback` (not counted as deploys above). */
  rollbackRows: number;
  /** Refused proposals (`deploy_refused` events) by the plain-words reason. */
  refusedByReason: Record<string, number>;
}
export interface SpendStats {
  /** Journal tokens (input + output + cache read + cache write); with `--corrected`, plus the old `dispatch_end` tokens booked again. */
  tokens: number;
  /** Tokens of direct sessions (the operator's own Claude Code, ADR-0113): kept out of `tokens`, the shares and the cache figures. */
  directTokens: number;
  /** Each work class's and each source's share of `tokens` (0..1); empty with no tokens. */
  spendShare: { byClass: Record<string, number>; bySource: Record<string, number> };
  /** Cache-read tokens / (input + cache read + cache write) over the journal rows. */
  cacheReadShare: number | null;
  /** The same share over the first call of fresh queries only. */
  freshStartCacheShare: number | null;
  /** The same share per brief carrier (the order's `dispatch_start.carrier`; `unknown` for a first call with no such event). */
  freshStartByCarrier: Record<string, number>;
  /** Mean minutes from the first order's creation to the last order's end, over the todos solved in the window. */
  minutesPerSolved: number | null;
}
export interface SpendMetrics {
  /** UTC date of the first journal row: the figures before it are the old dispatch_end ones. */
  journalStart: string;
  corrected: boolean;
  days: Array<SpendStats & { day: string }>;
  total: SpendStats;
}
export interface RunCommitStats {
  total: number;
  /** Commits whose trailers were checked (`trailers_ok` not NULL), and how many of those were ok. */
  checked: number;
  ok: number;
  okShare: number | null;
  /** Commits tied to a todo by the run that made them / commits that carry at least one Neo trailer value. */
  linkedByRun: number;
  linkedByTrailer: number;
}
export interface CorrectionStats {
  byKind: Record<string, number>;
  /** Distinct proposals that used a correction in the window, and how each ended. */
  proposalsRaised: number;
  proposalsApplied: number;
  proposalsRejected: number;
}
export interface MemoryIndexStats {
  lines: number;
  bytes: number;
  /** The larger of lines/maxLines and bytes/maxBytes. */
  ratio: number;
  state: "ok" | "near" | "over";
}
export interface WhyMetrics {
  /** Per repository folder (the ledger keeps no project on a run commit). */
  runCommits: Record<string, RunCommitStats>;
  corrections: Record<string, CorrectionStats>;
  memoryIndex: Record<string, MemoryIndexStats>;
  /** Live history entries by the W7 kinds. */
  historyByKind: Record<string, number>;
}
/** What the caller may add: a read-only history.db handle and the auto-memory folder of each project. */
export interface WhyExtras {
  history?: Database;
  memoryDirs?: Record<string, string>;
  memoryLimits?: LoadLimit;
  /** `--corrected`: book the old `dispatch_end` tokens again per session with the spend rule (W4, spec 11.5). */
  corrected?: boolean;
}

/** The history kinds W7 added (spec 11.4). */
const WHY_KINDS: readonly HistoryKind[] = ["incident", "cause", "commit", "adr", "term", "memory"];

type Acc = { n: number; ok: number; withTokens: number; tokenSum: number };
const newAcc = (): Acc => ({ n: 0, ok: 0, withTokens: 0, tokenSum: 0 });
const finish = (a: Acc): ClassStats => ({
  dispatches: a.n,
  ok: a.ok,
  okRate: a.n ? a.ok / a.n : null,
  tokensPerDispatch: a.withTokens ? a.tokenSum / a.withTokens : null,
  withTokens: a.withTokens,
  withoutTokens: a.n - a.withTokens,
});
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

interface Bucket {
  all: Acc;
  cls: Map<string, Acc>;
  share: Map<string, number>;
  interventions: number;
}
const newBucket = (): Bucket => ({ all: newAcc(), cls: new Map(), share: new Map(), interventions: 0 });
function finishBucket(b: Bucket): Stats {
  const base = finish(b.all);
  return {
    ...base,
    byWorkClass: Object.fromEntries([...b.cls].sort(([x], [y]) => x.localeCompare(y)).map(([k, a]) => [k, finish(a)])),
    windowShare: Object.fromEntries([...b.share].sort(([x], [y]) => x.localeCompare(y))),
    interventions: b.interventions,
    interventionsPerDispatch: base.dispatches ? b.interventions / base.dispatches : null,
  };
}

function parse(data: unknown): Record<string, unknown> {
  if (typeof data !== "string") return {};
  try {
    const v = JSON.parse(data);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The §6.9 numbers, through the same `verifiedStats` `/usage` uses, over this read-only handle. */
function verifiedOf(db: Database, since: number, until: number): VerifiedStats | null {
  try {
    const journal = hasTable(db, "spend");
    return verifiedStats(
      {
        verifiedRows: (o) => verifiedRowsOf(db, o),
        verificationsForOrder: (id) => verificationsOfOrder(db, id),
        ...(journal ? { orderTokens: (id: string) => orderTokensOf(db, id) } : {}),
      },
      { since, until: until + 1 },
    );
  } catch {
    return null; // a ledger older than v19: no verification data
  }
}

/** How many incidents were reopened in [since, until]: plain count of the ledger's `incident_reopened` events. */
function reopenedOf(db: Database, since: number, until: number): number {
  const r = db.query(`SELECT count(*) AS n FROM events WHERE kind = ? AND at >= ? AND at <= ?`).get(REOPENED_EVENT, since, until) as { n: number } | null;
  return r?.n ?? 0;
}

const hasTable = (db: Database, name: string): boolean =>
  db.query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== null;

/** An order's journal sum, or undefined with no rows (the same read as the ledger's `orderTokens`). */
function orderTokensOf(db: Database, orderId: string): { input: number; output: number; cacheRead: number; cacheCreation: number } | undefined {
  const r = db
    .query(`SELECT COUNT(*) AS n, SUM(input) AS i, SUM(output) AS o, SUM(cache_read) AS r, SUM(cache_write) AS w FROM spend WHERE order_id = ?`)
    .get(orderId) as { n: number; i: number | null; o: number | null; r: number | null; w: number | null };
  return r.n === 0 ? undefined : { input: r.i ?? 0, output: r.o ?? 0, cacheRead: r.r ?? 0, cacheCreation: r.w ?? 0 };
}

const SOLVED_VERDICTS = new Set(["ready", "no_change_needed"]);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

interface SpendAcc {
  tokens: number;
  directTokens: number;
  byClass: Map<string, number>;
  bySource: Map<string, number>;
  cacheRead: number;
  inputSide: number;
  freshRead: number;
  freshSide: number;
  freshCarrier: Map<string, { read: number; side: number }>;
  minutes: number;
  solved: number;
}
const newSpendAcc = (): SpendAcc => ({ tokens: 0, directTokens: 0, byClass: new Map(), bySource: new Map(), cacheRead: 0, inputSide: 0, freshRead: 0, freshSide: 0, freshCarrier: new Map(), minutes: 0, solved: 0 });
const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
function finishSpend(a: SpendAcc): SpendStats {
  const share = (m: Map<string, number>) => Object.fromEntries([...m].sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, v / a.tokens]));
  return {
    tokens: a.tokens,
    directTokens: a.directTokens,
    spendShare: a.tokens > 0 ? { byClass: share(a.byClass), bySource: share(a.bySource) } : { byClass: {}, bySource: {} },
    cacheReadShare: ratio(a.cacheRead, a.inputSide),
    freshStartCacheShare: ratio(a.freshRead, a.freshSide),
    freshStartByCarrier: Object.fromEntries(
      [...a.freshCarrier].filter(([, c]) => c.side > 0).sort(([x], [y]) => x.localeCompare(y)).map(([k, c]) => [k, c.read / c.side]),
    ),
    minutesPerSolved: ratio(a.minutes, a.solved),
  };
}

/** The old `dispatch_end` tokens (before the journal) booked again per session with the spend rule: the first
 *  reading of a session is fresh, a later one is booked as its difference from the one before (spec 11.5). Events
 *  with no session id are taken as they are. */
function correctedOld(db: Database, since: number, before: number): Array<{ at: number; tokens: number }> {
  const rows = db
    .query(`SELECT at, session_id, data FROM events WHERE kind = 'dispatch_end' AND at >= ? AND at < ? ORDER BY at, rowid`)
    .all(since, before) as Array<{ at: number; session_id: string | null; data: string | null }>;
  const last = new Map<string, Reading>();
  const out: Array<{ at: number; tokens: number }> = [];
  for (const r of rows) {
    const t = parse(r.data).tokens as Record<string, unknown> | undefined;
    if (!t || typeof t !== "object") continue;
    const reading: Reading = { input: num(t.input), output: num(t.output), cacheRead: num(t.cacheRead), cacheCreation: num(t.cacheCreation), write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
    const previous = r.session_id ? last.get(r.session_id) : undefined;
    const d = spendDelta({ provider: "claude", reading, streamed: { ...reading, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, first: previous === undefined, resumed: false, ...(previous ? { previous } : {}) });
    if (r.session_id) last.set(r.session_id, d.booked);
    out.push({ at: r.at, tokens: totalTokens(d.spent) });
  }
  return out;
}

/** The W4 numbers over a read-only handle: the journal's sums per day and in total, and minutes per solved todo.
 *  Undefined with no `spend` table or no rows in the window. */
function spendOf(db: Database, since: number, until: number, corrected: boolean): SpendMetrics | undefined {
  if (!hasTable(db, "spend")) return undefined;
  const start = db.query(`SELECT MIN(at) AS at FROM spend`).get() as { at: number | null };
  if (start.at === null) return undefined;
  const days = new Map<string, SpendAcc>();
  const total = newSpendAcc();
  const bump = (at: number, f: (a: SpendAcc) => void) => {
    const key = dayOf(at);
    if (!days.has(key)) days.set(key, newSpendAcc());
    f(days.get(key)!);
    f(total);
  };
  const rows = db
    .query(
      `SELECT at, work_class, source, input, cache_read, cache_write, total, first_call,
              CASE WHEN first_call IS NULL THEN NULL ELSE
                COALESCE((SELECT json_extract(e.data, '$.carrier') FROM events e
                           WHERE e.kind = 'dispatch_start' AND e.order_id = spend.order_id ORDER BY e.at DESC, e.rowid DESC LIMIT 1), 'unknown')
              END AS carrier
       FROM spend WHERE at >= ? AND at <= ?`,
    )
    .all(since, until) as Array<{ at: number; work_class: string; source: string; input: number; cache_read: number; cache_write: number; total: number; first_call: string | null; carrier: string | null }>;
  for (const r of rows) {
    if (r.source === "direct") {
      bump(r.at, (a) => (a.directTokens += r.total));
      continue;
    }
    bump(r.at, (a) => {
      a.tokens += r.total;
      a.byClass.set(r.work_class, (a.byClass.get(r.work_class) ?? 0) + r.total);
      a.bySource.set(r.source, (a.bySource.get(r.source) ?? 0) + r.total);
      a.cacheRead += r.cache_read;
      a.inputSide += r.input + r.cache_read + r.cache_write;
      const f = r.first_call ? (parse(r.first_call) as { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown }) : undefined;
      if (f) {
        const read = num(f.cacheRead);
        const side = num(f.input) + read + num(f.cacheWrite);
        a.freshRead += read;
        a.freshSide += side;
        const key = r.carrier ?? "unknown";
        const c = a.freshCarrier.get(key) ?? { read: 0, side: 0 };
        c.read += read;
        c.side += side;
        a.freshCarrier.set(key, c);
      }
    });
  }
  if (corrected) for (const o of correctedOld(db, since, Math.min(until + 1, start.at))) bump(o.at, (a) => (a.tokens += o.tokens));

  // Minutes per solved todo: first order created to last order ended, counted on the day of the last end.
  const byTodo = new Map<number, { first: number; last: number; solved: boolean }>();
  for (const r of verifiedRowsOf(db, { since, until: until + 1 })) {
    if (r.todoId === undefined || r.createdAt < since || r.createdAt > until) continue;
    const t = byTodo.get(r.todoId) ?? { first: r.createdAt, last: r.endedAt, solved: false };
    t.first = Math.min(t.first, r.createdAt);
    t.last = Math.max(t.last, r.endedAt);
    t.solved ||= r.verdict !== undefined && SOLVED_VERDICTS.has(r.verdict);
    byTodo.set(r.todoId, t);
  }
  for (const t of byTodo.values())
    if (t.solved)
      bump(t.last, (a) => {
        a.minutes += (t.last - t.first) / MINUTE_MS;
        a.solved++;
      });

  return {
    journalStart: dayOf(start.at),
    corrected,
    days: [...days].sort(([x], [y]) => x.localeCompare(y)).map(([day, a]) => ({ day, ...finishSpend(a) })),
    total: finishSpend(total),
  };
}

/** Steps at or after `up` started; a deploy that stopped earlier never changed the running services. */
const UP_STEPS = new Set(["up", "window1", "window2", "rb_up", "rb_window"]);
const FAILED_STATES = new Set(["rolled_back", "rollback_failed", "needs_operator", "failed"]);
const middle = (xs: number[]): number => {
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};
/** The Monday (UTC) of a time, as YYYY-MM-DD. */
const weekOf = (at: number): string => dayOf(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY_MS);

/** The W5 numbers (spec 10.5) over a read-only handle; the same rows `ledger.deployMetrics` reads. A deploy
 *  "reached up" when it is `live` or failed at/after the `up` step; one still running is not decided yet. */
function deployOf(db: Database, since: number, until: number): DeployMetrics | undefined {
  if (!hasTable(db, "deploys")) return undefined;
  const rows = db
    .query(`SELECT kind, state, step, created_at AS createdAt, approved_at AS approvedAt, ended_at AS endedAt, updated_at AS updatedAt FROM deploys WHERE created_at >= ? AND created_at <= ? ORDER BY id`)
    .all(since, until) as Array<{ kind: string; state: string; step: string | null; createdAt: number; approvedAt: number | null; endedAt: number | null; updatedAt: number }>;
  if (rows.length === 0) return undefined;
  const weeks = new Map<string, Record<string, number>>();
  const total: Record<string, number> = {};
  let deploys = 0, rollbackRows = 0, reachedUp = 0, failedAfterUp = 0;
  const toLive: number[] = [];
  for (const r of rows) {
    if (r.kind !== "deploy") {
      rollbackRows++;
      continue;
    }
    deploys++;
    const w = weeks.get(weekOf(r.createdAt)) ?? {};
    weeks.set(weekOf(r.createdAt), w);
    w[r.state] = (w[r.state] ?? 0) + 1;
    total[r.state] = (total[r.state] ?? 0) + 1;
    if (r.state === "live") {
      reachedUp++;
      if (r.approvedAt !== null) toLive.push(((r.endedAt ?? r.updatedAt) - r.approvedAt) / MINUTE_MS);
    } else if (FAILED_STATES.has(r.state) && (r.state === "rolled_back" || r.state === "rollback_failed" || (r.step !== null && UP_STEPS.has(r.step)))) {
      reachedUp++;
      failedAfterUp++;
    }
  }
  const sortObj = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

  const open = new Map<number, number>();
  const resolved: number[] = [];
  const auto = new Set<number>();
  for (const e of db.query(`SELECT at, data FROM events WHERE kind = 'deploy_state' AND at >= ? AND at <= ? ORDER BY at, rowid`).all(since, until) as Array<{ at: number; data: string | null }>) {
    const d = parse(e.data);
    if (typeof d.id !== "number") continue;
    if (d.to === "needs_operator" && !open.has(d.id)) open.set(d.id, e.at);
    else if (d.from === "needs_operator" && open.has(d.id)) {
      resolved.push((e.at - open.get(d.id)!) / MINUTE_MS);
      open.delete(d.id);
    }
    if (d.to === "rolling_back" && (d.from === "deploying" || d.from === "verifying")) auto.add(d.id);
  }
  const refusedByReason: Record<string, number> = {};
  for (const e of db.query(`SELECT data FROM events WHERE kind = 'deploy_refused' AND at >= ? AND at <= ? ORDER BY rowid`).all(since, until) as Array<{ data: string | null }>) {
    const reason = typeof parse(e.data).reason === "string" ? (parse(e.data).reason as string) : "unknown";
    refusedByReason[reason] = (refusedByReason[reason] ?? 0) + 1;
  }
  return {
    weeks: [...weeks].sort(([a], [b]) => a.localeCompare(b)).map(([week, byState]) => ({ week, byState: sortObj(byState) })),
    total: { deploys, byState: sortObj(total) },
    reachedUp,
    failedAfterUp,
    changeFailureRate: reachedUp ? failedAfterUp / reachedUp : null,
    medianMinutesToLive: toLive.length ? middle(toLive) : null,
    meanMinutesNeedsOperatorToResolved: resolved.length ? resolved.reduce((a, b) => a + b, 0) / resolved.length : null,
    automaticRollbacks: auto.size,
    rollbackRows,
    refusedByReason: sortObj(refusedByReason),
  };
}

/** The W7 numbers over a read-only handle. The ledger's own methods bind a writable handle (and migrate), so the
 *  tool reads the same tables here. */
function whyOf(db: Database, since: number, until: number, x: WhyExtras): WhyMetrics | null {
  if (!hasTable(db, "run_commits") || !hasTable(db, "corrections")) return null;
  const runCommits: Record<string, RunCommitStats> = {};
  const commits = db
    .query(
      `SELECT folder, count(*) AS total,
              sum(trailers_ok IS NOT NULL) AS checked, sum(trailers_ok = 1) AS ok,
              sum(todo_id IS NOT NULL) AS byRun,
              sum(trailers IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(trailers) j WHERE json_array_length(j.value) > 0)) AS byTrailer
         FROM run_commits WHERE committed_at >= ? AND committed_at <= ? GROUP BY folder ORDER BY folder`,
    )
    .all(since, until) as Array<{ folder: string; total: number; checked: number; ok: number; byRun: number; byTrailer: number }>;
  for (const r of commits)
    runCommits[r.folder] = { total: r.total, checked: r.checked, ok: r.ok, okShare: r.checked ? r.ok / r.checked : null, linkedByRun: r.byRun, linkedByTrailer: r.byTrailer };

  const corrections: Record<string, CorrectionStats> = {};
  const stat = (p: string) => (corrections[p] ??= { byKind: {}, proposalsRaised: 0, proposalsApplied: 0, proposalsRejected: 0 });
  for (const r of db.query(`SELECT project, kind, count(*) AS n FROM corrections WHERE at >= ? AND at <= ? GROUP BY project, kind ORDER BY project, kind`).all(since, until) as Array<{ project: string; kind: string; n: number }>)
    stat(r.project).byKind[r.kind] = r.n;
  for (const r of db
    .query(
      `SELECT project, count(DISTINCT proposal) AS raised,
              count(DISTINCT CASE WHEN outcome = 'applied' THEN proposal END) AS applied,
              count(DISTINCT CASE WHEN outcome = 'rejected' THEN proposal END) AS rejected
         FROM corrections WHERE at >= ? AND at <= ? AND proposal IS NOT NULL GROUP BY project`,
    )
    .all(since, until) as Array<{ project: string; raised: number; applied: number; rejected: number }>) {
    const c = stat(r.project);
    c.proposalsRaised = r.raised;
    c.proposalsApplied = r.applied;
    c.proposalsRejected = r.rejected;
  }

  const memoryIndex: Record<string, MemoryIndexStats> = {};
  const limits = x.memoryLimits ?? { maxLines: AUTO_MEMORY_DEFAULTS.indexMaxLines, maxBytes: AUTO_MEMORY_DEFAULTS.indexMaxBytes, nearRatio: AUTO_MEMORY_DEFAULTS.nearRatio };
  for (const [project, dir] of Object.entries(x.memoryDirs ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const h = memoryHealth(dir, nodeNoteFs, limits).index;
    memoryIndex[project] = {
      lines: h.lines,
      bytes: h.bytes,
      ratio: Math.max(h.maxLines > 0 ? h.lines / h.maxLines : 0, h.maxBytes > 0 ? h.bytes / h.maxBytes : 0),
      state: h.state,
    };
  }

  const historyByKind: Record<string, number> = {};
  if (x.history && hasTable(x.history, "sources")) {
    const rows = x.history
      .query(`SELECT kind, count(*) AS n FROM sources WHERE gone_at IS NULL AND kind IN (SELECT value FROM json_each(?)) GROUP BY kind ORDER BY kind`)
      .all(JSON.stringify(WHY_KINDS)) as Array<{ kind: string; n: number }>;
    for (const r of rows) historyByKind[r.kind] = r.n;
  }
  return { runCommits, corrections, memoryIndex, historyByKind };
}

/** The W6 numbers (spec 10.5) over a read-only handle: raw queries, since `openLedger` migrates. */
function changesetsOf(db: Database, since: number, until: number): ChangesetStats | undefined {
  if (!hasTable(db, "changesets")) return undefined;
  const rows = db
    .query(`SELECT state, created_at AS createdAt, approved_at AS approvedAt, ended_at AS endedAt FROM changesets WHERE created_at >= ? AND created_at <= ? ORDER BY id`)
    .all(since, until) as Array<{ state: string; createdAt: number; approvedAt: number | null; endedAt: number | null }>;
  if (rows.length === 0) return undefined;
  const months = new Map<string, Record<string, number>>();
  const total: Record<string, number> = {};
  const toDone: number[] = [];
  for (const r of rows) {
    const m = dayOf(r.createdAt).slice(0, 7);
    const b = months.get(m) ?? {};
    months.set(m, b);
    b[r.state] = (b[r.state] ?? 0) + 1;
    total[r.state] = (total[r.state] ?? 0) + 1;
    if (r.state === "done" && r.approvedAt !== null && r.endedAt !== null) toDone.push((r.endedAt - r.approvedAt) / HOUR_MS);
  }
  const sortObj = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  const legs = hasTable(db, "changeset_legs")
    ? (db
        .query(`SELECT role, state, created_at AS createdAt, started_at AS startedAt FROM changeset_legs WHERE created_at >= ? AND created_at <= ?`)
        .all(since, until) as Array<{ role: string; state: string; createdAt: number; startedAt: number | null }>)
    : [];
  const byRole: Record<string, { legs: number; failed: number; rate: number | null }> = {};
  const held: number[] = [];
  let skippedContractLegs = 0;
  for (const l of legs) {
    const x = byRole[l.role] ?? { legs: 0, failed: 0, rate: null };
    byRole[l.role] = x;
    x.legs++;
    if (l.state === "failed") x.failed++;
    if (l.role === "contract" && l.state === "skipped") skippedContractLegs++;
    if (l.startedAt !== null) held.push((l.startedAt - l.createdAt) / HOUR_MS);
  }
  for (const x of Object.values(byRole)) x.rate = x.legs ? x.failed / x.legs : null;
  const cells = { total: 0, pass: 0, fail: 0, unavailable: 0 };
  if (hasTable(db, "compat_cells")) {
    for (const c of db.query(`SELECT result, count(*) AS n FROM compat_cells WHERE at >= ? AND at <= ? GROUP BY result`).all(since, until) as Array<{ result: string; n: number }>) {
      cells.total += c.n;
      if (c.result === "pass" || c.result === "fail" || c.result === "unavailable") cells[c.result] = c.n;
    }
  }
  let deploysRefusedByCompat = 0;
  for (const e of db.query(`SELECT data FROM events WHERE kind = 'deploy_state' AND at >= ? AND at <= ?`).all(since, until) as Array<{ data: string | null }>) {
    const d = parse(e.data);
    if (d.from === "checking" && d.to === "failed" && typeof d.reason === "string" && d.reason.startsWith("the compatibility check")) deploysRefusedByCompat++;
  }
  return {
    months: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, byState]) => ({ month, byState: sortObj(byState) })),
    total: { changesets: rows.length, byState: sortObj(total) },
    medianHoursApprovedToDone: toDone.length ? middle(toDone) : null,
    medianHoursLegHeld: held.length ? middle(held) : null,
    legFailureByRole: Object.fromEntries(Object.entries(byRole).sort(([a], [b]) => a.localeCompare(b))),
    skippedContractLegs,
    cells,
    deploysRefusedByCompat,
  };
}

/** Pure core: read the ledger in [sinceMs, nowMs] and aggregate. Never writes. */
export function metricsSnapshot(db: Database, sinceMs: number, nowMs: number, extras: WhyExtras = {}): Snapshot {
  const days = new Map<string, Bucket>();
  const total = newBucket();
  const bump = (at: number, f: (b: Bucket) => void) => {
    const key = dayOf(at);
    if (!days.has(key)) days.set(key, newBucket());
    f(days.get(key)!);
    f(total);
  };
  const events = db
    .query(`SELECT kind, at, data FROM events WHERE at >= ? AND at <= ? AND kind IN ('dispatch_end','rate_limit_sample','approval_timeout')`)
    .all(sinceMs, nowMs) as Array<{ kind: string; at: number; data: string | null }>;
  for (const e of events) {
    const d = parse(e.data);
    if (e.kind === "dispatch_end") {
      const cls = typeof d.workClass === "string" ? d.workClass : "unknown";
      const t = d.tokens as Record<string, unknown> | undefined;
      const hasTokens = !!t && typeof t === "object";
      const sum = hasTokens ? totalTokens({ input: num(t.input), output: num(t.output), cacheRead: num(t.cacheRead), cacheCreation: num(t.cacheCreation) }) : 0;
      bump(e.at, (b) => {
        const c = b.cls.get(cls) ?? newAcc();
        b.cls.set(cls, c);
        for (const a of [b.all, c]) {
          a.n++;
          if (d.ok === true) a.ok++;
          if (hasTokens) {
            a.withTokens++;
            a.tokenSum += sum;
          }
        }
      });
    } else if (e.kind === "rate_limit_sample") {
      const type = typeof d.type === "string" ? d.type : "unknown";
      if (typeof d.utilization !== "number" || !Number.isFinite(d.utilization)) continue;
      const u = d.utilization;
      bump(e.at, (b) => b.share.set(type, Math.max(b.share.get(type) ?? 0, u)));
    } else {
      bump(e.at, (b) => b.interventions++);
    }
  }
  const decisions = db
    .query(`SELECT created_at AS at FROM decisions WHERE kind = 'decision' AND created_at >= ? AND created_at <= ?`)
    .all(sinceMs, nowMs) as Array<{ at: number }>;
  for (const r of decisions) bump(r.at, (b) => b.interventions++);

  const pr = prMetrics(db, sinceMs, nowMs);
  const spend = (() => {
    try {
      return spendOf(db, sinceMs, nowMs, extras.corrected === true);
    } catch {
      return undefined; // a ledger older than v23, or a table the tool cannot read: no spend block
    }
  })();
  const deploy = deployOf(db, sinceMs, nowMs);
  const changesets = changesetsOf(db, sinceMs, nowMs);
  return {
    since: dayOf(sinceMs),
    until: dayOf(nowMs),
    days: [...days].sort(([x], [y]) => x.localeCompare(y)).map(([day, b]) => ({ day, ...finishBucket(b) })),
    total: finishBucket(total),
    verified: verifiedOf(db, sinceMs, nowMs),
    reopenedIncidents: reopenedOf(db, sinceMs, nowMs),
    mergedAgentPrsPerWeek: pr.mergedAgentPrsPerWeek,
    medianHoursReadyToMerge: pr.medianHoursReadyToMerge ?? null,
    mergedWithoutReady: pr.mergedWithoutReady,
    interventionsPerPr: pr.interventionsPerPr ?? null,
    roundsPerPr: pr.roundsPerPr ?? null,
    depOpen: pr.depOpen,
    depMedianAgeDays: pr.depMedianAgeDays ?? null,
    depOldestDays: pr.depOldestDays ?? null,
    why: whyOf(db, sinceMs, nowMs, extras),
    ...(spend ? { spend } : {}),
    ...(deploy ? { deploy } : {}),
    ...(changesets ? { changesets } : {}),
    ...(pr.available ? {} : { note: NOTE }),
  };
}

/** Open the ledger file read-only. A write through this handle throws. */
export function openReadonly(path: string): Database {
  return new Database(path, { readonly: true });
}

const f = (v: number | null, digits = 0) => (v === null ? "-" : v.toFixed(digits));
const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 100)}%`);

export function renderText(s: Snapshot): string {
  const row = (label: string, x: Stats) =>
    [
      label.padEnd(12),
      String(x.dispatches).padStart(6),
      pct(x.okRate).padStart(6),
      f(x.tokensPerDispatch).padStart(12),
      `${x.withTokens}/${x.withoutTokens}`.padStart(10),
      f(x.interventionsPerDispatch, 2).padStart(8),
      Object.entries(x.windowShare).map(([k, v]) => `${k}=${pct(v)}`).join(" "),
    ].join("  ");
  const lines = [
    `Metrics ${s.since} .. ${s.until}`,
    ["day".padEnd(12), "disp".padStart(6), "ok".padStart(6), "tok/disp".padStart(12), "tok/notok".padStart(10), "intv/d".padStart(8), "window share"].join("  "),
    ...s.days.map((d) => row(d.day, d)),
    row("TOTAL", s.total),
  ];
  for (const [k, c] of Object.entries(s.total.byWorkClass)) lines.push(`  ${k}: ${c.dispatches} dispatches, ok ${pct(c.okRate)}, ${f(c.tokensPerDispatch)} tokens/dispatch`);
  if (s.verified) lines.push(verifiedLine(s.verified));
  lines.push(`reopenedIncidents: ${s.reopenedIncidents}  mergedAgentPrsPerWeek: ${f(s.mergedAgentPrsPerWeek, 2)}${s.note ? `  (${s.note})` : ""}`);
  if (!s.note) {
    lines.push(
      `agent PRs: ${f(s.medianHoursReadyToMerge, 1)} h ready to merge (median, ${s.mergedWithoutReady} without a ready time), ` +
        `${f(s.interventionsPerPr, 2)} interventions/PR, ${f(s.roundsPerPr, 2)} rounds/PR`,
    );
    lines.push(`dependency PRs: ${s.depOpen} open, median age ${f(s.depMedianAgeDays, 1)} d, oldest ${f(s.depOldestDays, 1)} d`);
  }
  if (s.why) lines.push(...renderWhy(s.why));
  if (s.spend) lines.push(...renderSpend(s.spend));
  if (s.deploy) lines.push(...renderDeploy(s.deploy));
  if (s.changesets) lines.push(...renderChangesets(s.changesets));
  return lines.join("\n");
}

function renderDeploy(m: DeployMetrics): string[] {
  const states = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ") || "-";
  const refused = Object.entries(m.refusedByReason);
  return [
    "deploys per week (by state now):",
    ...m.weeks.map((w) => `  ${w.week}: ${states(w.byState)}`),
    `  TOTAL: ${m.total.deploys} deploys, ${states(m.total.byState)}${m.rollbackRows ? ` (+${m.rollbackRows} rollback rows)` : ""}`,
    `  change failure rate ${pct(m.changeFailureRate)} (${m.failedAfterUp}/${m.reachedUp} reached up) · ${f(m.medianMinutesToLive, 1)} min approved to live (median) · ${f(m.meanMinutesNeedsOperatorToResolved, 1)} min needs_operator to resolved (mean) · ${m.automaticRollbacks} automatic rollbacks`,
    ...(refused.length ? [`  refused proposals: ${refused.map(([r, n]) => `${n}x ${r}`).join("; ")}`] : []),
  ];
}

function renderChangesets(m: ChangesetStats): string[] {
  const states = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(" ") || "-";
  const roles = Object.entries(m.legFailureByRole).map(([r, x]) => `${r} ${x.failed}/${x.legs} (${pct(x.rate)})`).join(" · ") || "-";
  return [
    "change-sets per month (by state now):",
    ...m.months.map((x) => `  ${x.month}: ${states(x.byState)}`),
    `  TOTAL: ${m.total.changesets} change-sets, ${states(m.total.byState)}`,
    `  ${f(m.medianHoursApprovedToDone, 1)} h approved to done (median) · ${f(m.medianHoursLegHeld, 1)} h a leg waited in its hold (median) · ${m.skippedContractLegs} skipped contract legs`,
    `  leg failure by role: ${roles}`,
    `  compat cells: ${m.cells.total} stored (${m.cells.pass} pass, ${m.cells.fail} fail, ${m.cells.unavailable} unavailable) · ${m.deploysRefusedByCompat} deploy proposals stopped by the compatibility step`,
  ];
}

function renderSpend(m: SpendMetrics): string[] {
  const shares = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k}=${pct(v)}`).join(" ") || "-";
  const carrierShares = (o: Record<string, number>) => (Object.keys(o).length ? ` (fresh-start by carrier: ${shares(o)})` : "");
  const line = (label: string, x: SpendStats) =>
    `  ${label}: ${x.tokens} tokens · class ${shares(x.spendShare.byClass)} · source ${shares(x.spendShare.bySource)} · cache read ${pct(x.cacheReadShare)} · fresh-start cache ${pct(x.freshStartCacheShare)}${carrierShares(x.freshStartByCarrier)} · ${f(x.minutesPerSolved, 1)} min/solved`;
  return [`spend journal since ${m.journalStart}${m.corrected ? " (old dispatch_end tokens booked again, --corrected)" : ""}:`, ...m.days.map((d) => line(d.day, d)), line("TOTAL", m.total)];
}

function renderWhy(w: WhyMetrics): string[] {
  const out = ["index the why:"];
  for (const [folder, c] of Object.entries(w.runCommits))
    out.push(`  ${folder}: ${c.total} run commits, trailers ok ${pct(c.okShare)} (${c.ok}/${c.checked} checked), linked by run ${c.linkedByRun}, by trailer ${c.linkedByTrailer}`);
  for (const [project, c] of Object.entries(w.corrections))
    out.push(
      `  ${project}: corrections ${Object.entries(c.byKind).map(([k, n]) => `${k}=${n}`).join(" ") || "-"}; proposals ${c.proposalsRaised} raised, ${c.proposalsApplied} applied, ${c.proposalsRejected} rejected`,
    );
  for (const [project, m] of Object.entries(w.memoryIndex)) out.push(`  ${project}: memory index ${m.lines} lines, ${m.bytes} bytes, ${pct(m.ratio)} of limit (${m.state})`);
  const kinds = Object.entries(w.historyByKind);
  if (kinds.length) out.push(`  history entries: ${kinds.map(([k, n]) => `${k}=${n}`).join(" ")}`);
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const val = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const now = Date.now();
  const sinceArg = val("--since");
  const since = sinceArg ? Date.parse(`${sinceArg}T00:00:00Z`) : now - 30 * DAY_MS;
  if (Number.isNaN(since)) {
    console.error("--since must be YYYY-MM-DD");
    process.exit(2);
  }
  const db = openReadonly(val("--ledger") ?? LEDGER_PATH);
  const historyPath = val("--history") ?? HISTORY_DEFAULTS.dbPath;
  const history = existsSync(historyPath) ? openReadonly(historyPath) : undefined;
  try {
    // The auto-memory folder of each project the corrections name (read-only: nothing is created).
    const memoryDirs: Record<string, string> = {};
    if (hasTable(db, "corrections")) {
      for (const r of db.query(`SELECT DISTINCT project, folder FROM corrections WHERE folder IS NOT NULL ORDER BY project, at DESC`).all() as Array<{ project: string; folder: string }>) {
        const dir = memoryDirs[r.project] ?? autoMemoryDir(r.folder, { env: process.env, home: homedir(), gitCommonRoot: () => r.folder });
        if (dir) memoryDirs[r.project] = dir;
      }
    }
    const snap = metricsSnapshot(db, since, now, { history, memoryDirs, corrected: argv.includes("--corrected") });
    console.log(argv.includes("--json") ? JSON.stringify(snap, null, 2) : renderText(snap));
  } finally {
    history?.close();
    db.close();
  }
}

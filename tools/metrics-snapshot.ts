// Baseline metrics snapshot (W0.7 of the world-class coding agent plan). Read-only over the ledger:
// it opens the file with `readonly: true` and never writes.
//
//   bun tools/metrics-snapshot.ts [--ledger <path>] [--since YYYY-MM-DD] [--json]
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
import { prMetrics } from "../src/engine/pr-metrics";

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
  note?: string;
}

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
    return verifiedStats({ verifiedRows: (o) => verifiedRowsOf(db, o), verificationsForOrder: (id) => verificationsOfOrder(db, id) }, { since, until: until + 1 });
  } catch {
    return null; // a ledger older than v19: no verification data
  }
}

/** How many incidents were reopened in [since, until]: plain count of the ledger's `incident_reopened` events. */
function reopenedOf(db: Database, since: number, until: number): number {
  const r = db.query(`SELECT count(*) AS n FROM events WHERE kind = ? AND at >= ? AND at <= ?`).get(REOPENED_EVENT, since, until) as { n: number } | null;
  return r?.n ?? 0;
}

/** Pure core: read the ledger in [sinceMs, nowMs] and aggregate. Never writes. */
export function metricsSnapshot(db: Database, sinceMs: number, nowMs: number): Snapshot {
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
  return lines.join("\n");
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
  try {
    const snap = metricsSnapshot(db, since, now);
    console.log(argv.includes("--json") ? JSON.stringify(snap, null, 2) : renderText(snap));
  } finally {
    db.close();
  }
}

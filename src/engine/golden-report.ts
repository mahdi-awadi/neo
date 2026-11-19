// Golden reports and compare (ADR-0114 T11, spec §10). Pure: entries and runs in, numbers and text out.
// A graded run has `grade` pass, fail or unavailable. Rates divide by graded runs, so an unavailable run is in the
// denominator and never in a numerator. "3 of 3" = the entry's last 3 graded runs (oldest to newest by start, then id)
// all pass. Tokens per verified order = all graded-run tokens / passing runs (ADR-0108 §9), null with no pass.
// Project-checks rate = graded runs whose recorded checks all passed / graded runs that recorded any check.
// A harness has full coverage when every golden entry has at least one graded run under it; compare needs it for both.
import { ltrIsolate } from "./bidi";
import { comparisonId, goldenFromRow, harnessKey, type GoldenEntry, type HarnessKey } from "./golden";
import type { Ledger, ReplayRun } from "./ledger";
import { ORDER_SIZES, type OrderSize } from "./order-size";

export interface SizeStats {
  entries: number; graded: number; passes: number; unavailable: number;
  oneRunRate: number | null;
  threeOfThree: { count: number; of: number }; threeOfThreeRate: number | null;
  tokens: number; tokensPerVerified: number | null;
  projectChecksRate: number | null;
  /** Over the graded runs (the race table, plan v2 B.4). */
  medianMinutes: number | null; meanInterventions: number | null;
}
export interface EntryStats {
  todoId: number; size: OrderSize; runs: number; passes: number; oneRunRate: number | null; threeOfThree: boolean;
  medianMinutes: number | null; meanInterventions: number | null; tokens: number;
}
export interface HarnessReport extends SizeStats {
  key: HarnessKey; harnessSha: string; harnessCfg: string;
  covered: boolean; missing: number[];
  perEntry: EntryStats[];
  bySize: Partial<Record<OrderSize, SizeStats>>;
  total: SizeStats;
}
export interface GoldenReport { cohort: string; entries: number; harnesses: HarnessReport[] }
export interface SizeChange { size: OrderSize | "all"; a: SizeStats; b: SizeStats; delta: number | null; tokensDelta: number | null }
export interface GoldenCompare {
  id: string; cohort: string; a: HarnessReport; b: HarnessReport;
  bySize: SizeChange[]; total: SizeChange & { size: "all" };
}

const GRADES = ["pass", "fail", "unavailable"];
const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
const isGraded = (r: ReplayRun): boolean => r.grade !== undefined && GRADES.includes(r.grade);

/** `true` all ok, `false` one failed, `undefined` nothing recorded or unreadable. */
function checksOk(r: ReplayRun): boolean | undefined {
  if (!r.gradeJson) return undefined;
  try {
    const checks = (JSON.parse(r.gradeJson) as { checks?: Array<{ ok?: unknown }> }).checks;
    if (!Array.isArray(checks) || checks.length === 0) return undefined;
    return checks.every((c) => c.ok === true);
  } catch { return undefined; }
}

function statsOf(entryIds: number[], byEntry: Map<number, ReplayRun[]>): SizeStats {
  let graded = 0, passes = 0, unavailable = 0, tokens = 0, checked = 0, checkedOk = 0, three = 0;
  const minutes: number[] = [], interventions: number[] = [];
  for (const id of entryIds) {
    const runs = byEntry.get(id) ?? [];
    for (const r of runs) {
      graded++; tokens += r.tokens ?? 0;
      if (r.minutes !== undefined) minutes.push(r.minutes);
      if (r.interventions !== undefined) interventions.push(r.interventions);
      if (r.grade === "pass") passes++;
      else if (r.grade === "unavailable") unavailable++;
      const c = checksOk(r);
      if (c !== undefined) { checked++; if (c) checkedOk++; }
    }
    if (isThree(runs)) three++;
  }
  return {
    entries: entryIds.length, graded, passes, unavailable, oneRunRate: ratio(passes, graded),
    threeOfThree: { count: three, of: entryIds.length }, threeOfThreeRate: ratio(three, entryIds.length),
    tokens, tokensPerVerified: passes > 0 ? tokens / passes : null, projectChecksRate: ratio(checkedOk, checked),
    medianMinutes: median(minutes), meanInterventions: mean(interventions),
  };
}
const isThree = (runs: ReplayRun[]): boolean => runs.length >= 3 && runs.slice(-3).every((r) => r.grade === "pass");

/** Per entry, per harness, per size. `entries` are the cohort's golden entries; runs of other todos are ignored. */
export function goldenReport(entries: GoldenEntry[], runs: ReplayRun[]): GoldenReport {
  const ids = new Set(entries.map((e) => e.todoId));
  const groups = new Map<HarnessKey, { sha: string; cfg: string; runs: ReplayRun[] }>();
  for (const r of runs) {
    if (!ids.has(r.todoId) || !isGraded(r)) continue;
    const k = harnessKey(r.harnessSha, r.harnessCfg);
    const g = groups.get(k) ?? { sha: r.harnessSha, cfg: r.harnessCfg, runs: [] };
    g.runs.push(r);
    groups.set(k, g);
  }
  const harnesses: HarnessReport[] = [];
  for (const [key, g] of groups) {
    const sorted = [...g.runs].sort((x, y) => (x.startedAt ?? 0) - (y.startedAt ?? 0) || x.id - y.id);
    const byEntry = new Map<number, ReplayRun[]>();
    for (const r of sorted) byEntry.set(r.todoId, [...(byEntry.get(r.todoId) ?? []), r]);
    const sorter = [...entries].sort((x, y) => x.todoId - y.todoId);
    const perEntry: EntryStats[] = sorter.filter((e) => byEntry.has(e.todoId)).map((e) => {
      const rs = byEntry.get(e.todoId)!;
      const passes = rs.filter((r) => r.grade === "pass").length;
      return {
        todoId: e.todoId, size: e.size, runs: rs.length, passes, oneRunRate: ratio(passes, rs.length), threeOfThree: isThree(rs),
        medianMinutes: median(rs.flatMap((r) => (r.minutes === undefined ? [] : [r.minutes]))),
        meanInterventions: mean(rs.flatMap((r) => (r.interventions === undefined ? [] : [r.interventions]))),
        tokens: rs.reduce((a, r) => a + (r.tokens ?? 0), 0),
      };
    });
    const bySize: Partial<Record<OrderSize, SizeStats>> = {};
    for (const size of ORDER_SIZES) {
      const sizeIds = sorter.filter((e) => e.size === size).map((e) => e.todoId);
      if (sizeIds.length) bySize[size] = statsOf(sizeIds, byEntry);
    }
    const allIds = sorter.map((e) => e.todoId);
    const total = statsOf(allIds, byEntry);
    harnesses.push({ ...total, key, harnessSha: g.sha, harnessCfg: g.cfg, covered: allIds.every((i) => byEntry.has(i)), missing: allIds.filter((i) => !byEntry.has(i)), perEntry, bySize, total });
  }
  harnesses.sort((x, y) => x.key.localeCompare(y.key));
  return { cohort: entries[0]?.cohort ?? "", entries: entries.length, harnesses };
}

const delta = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : b - a);

/** Both harnesses side by side. Refuses an unknown harness or one without a graded run for every entry. */
export function compareHarnesses(r: GoldenReport, a: HarnessKey, b: HarnessKey): GoldenCompare | { problem: string } {
  const ha = r.harnesses.find((h) => h.key === a), hb = r.harnesses.find((h) => h.key === b);
  if (!ha) return { problem: `no graded runs for harness ${a} in ${r.cohort}` };
  if (!hb) return { problem: `no graded runs for harness ${b} in ${r.cohort}` };
  for (const h of [ha, hb]) {
    if (!h.covered) return { problem: `harness ${h.key} does not cover every entry; missing ${h.missing.map((i) => `#${i}`).join(", ")}` };
  }
  const change = <S extends OrderSize | "all">(size: S, x: SizeStats, y: SizeStats): SizeChange & { size: S } =>
    ({ size, a: x, b: y, delta: delta(x.oneRunRate, y.oneRunRate), tokensDelta: delta(x.tokensPerVerified, y.tokensPerVerified) });
  const bySize: SizeChange[] = [];
  for (const size of ORDER_SIZES) if (ha.bySize[size] && hb.bySize[size]) bySize.push(change(size, ha.bySize[size]!, hb.bySize[size]!));
  return { id: comparisonId(r.cohort, a, b), cohort: r.cohort, a: ha, b: hb, bySize, total: change("all", ha.total, hb.total) };
}

/** The report for a cohort straight from the ledger; undefined when the cohort has no golden entries. */
export function goldenReportOf(ledger: Pick<Ledger, "goldenEntries" | "replayRuns">, cohort: string, batch?: string): GoldenReport | undefined {
  const rows = ledger.goldenEntries(cohort);
  if (rows.length === 0) return undefined;
  const entries = rows.map(goldenFromRow).filter((e): e is GoldenEntry => e !== undefined);
  return { ...goldenReport(entries, ledger.replayRuns(cohort, batch)), cohort };
}

// ---------------------------------------------------------------------------------------------------------
// Text. Every number, id and key is an LTR isolate.

const n = (v: number): string => ltrIsolate(Math.round(v));
const pct = (v: number | null): string => (v === null ? "n/a" : ltrIsolate(`${Math.round(v * 1000) / 10}%`));
const spct = (v: number | null): string => (v === null ? "n/a" : ltrIsolate(`${v > 0 ? "+" : ""}${Math.round(v * 1000) / 10}%`));
const num = (v: number | null): string => (v === null ? "n/a" : n(v));
const snum = (v: number | null): string => (v === null ? "n/a" : ltrIsolate(`${v > 0 ? "+" : ""}${Math.round(v)}`));
const one = (v: number | null): string => (v === null ? "n/a" : ltrIsolate(Math.round(v * 10) / 10));

function statsLine(s: SizeStats): string {
  return `one-run ${pct(s.oneRunRate)} (${n(s.passes)}/${n(s.graded)}) · 3 of 3 ${pct(s.threeOfThreeRate)} (${n(s.threeOfThree.count)}/${n(s.threeOfThree.of)}) · tokens per verified order ${num(s.tokensPerVerified)} · checks ${pct(s.projectChecksRate)}`;
}

/** Who a harness is: the plain Claude Code baseline (ADR-0116, sha `cc-<version>`), Hermes Agent (ADR-0123, sha
 *  `hermes-<version>`) or a Neo build. A harness appears in the race table only when it has graded runs, so the
 *  Hermes column exists only in a week Hermes ran. */
export function harnessName(harnessSha: string): string {
  if (harnessSha.startsWith("cc-")) return "plain Claude Code";
  if (harnessSha.startsWith("hermes-")) return "Hermes Agent";
  return "Neo";
}

function renderReport(r: GoldenReport): string {
  if (r.harnesses.length === 0) return `Golden ${r.cohort}: no graded runs.`;
  const out: string[] = [`Golden ${r.cohort}: ${n(r.entries)} ${r.entries === 1 ? "entry" : "entries"}`];
  // The race table (plan v2 B.4): each size, then the total, one line per harness.
  out.push("Race");
  const label = (h: HarnessReport): string => `${harnessName(h.harnessSha)} ${ltrIsolate(h.key)}`;
  for (const size of [...ORDER_SIZES, "total"] as const) {
    const rows = r.harnesses.flatMap((h) => {
      const s = size === "total" ? h.total : h.bySize[size];
      return s ? [`  ${size} · ${label(h)}: ${statsLine(s)} · median minutes ${num(s.medianMinutes)} · interventions ${one(s.meanInterventions)}`] : [];
    });
    out.push(...rows);
  }
  for (const h of r.harnesses) {
    out.push(`Harness ${label(h)}${h.covered ? "" : ` (partial: missing ${h.missing.map((i) => `#${ltrIsolate(i)}`).join(", ")})`}`);
    for (const e of h.perEntry) {
      out.push(`  #${ltrIsolate(e.todoId)} ${e.size}: runs ${n(e.runs)} · passes ${n(e.passes)} · one-run ${pct(e.oneRunRate)} · 3 of 3 ${e.threeOfThree ? "yes" : "no"} · median minutes ${num(e.medianMinutes)} · interventions ${one(e.meanInterventions)} · tokens ${n(e.tokens)}`);
    }
  }
  return out.join("\n");
}

function renderCompare(c: GoldenCompare): string {
  const out = [`Golden compare ${ltrIsolate(c.id)}`, `A ${harnessName(c.a.harnessSha)} ${ltrIsolate(c.a.key)} · B ${harnessName(c.b.harnessSha)} ${ltrIsolate(c.b.key)}`];
  for (const row of [...c.bySize, c.total]) {
    out.push(`  ${row.size}: A one-run ${pct(row.a.oneRunRate)} · B one-run ${pct(row.b.oneRunRate)} (${spct(row.delta)}) · tokens per verified order A ${num(row.a.tokensPerVerified)} · B ${num(row.b.tokensPerVerified)} (${snum(row.tokensDelta)}) · 3 of 3 A ${pct(row.a.threeOfThreeRate)} · B ${pct(row.b.threeOfThreeRate)}`);
  }
  return out.join("\n");
}

/** One line for the daily brief (plan v2 T.3): each harness's one-run rate and tokens per verified order, from the
 *  report totals. Undefined when nothing was graded. */
export function raceSummary(r: GoldenReport): string | undefined {
  if (r.harnesses.length === 0) return undefined;
  return `🏁 race ${r.cohort}: ${r.harnesses.map((h) => `${harnessName(h.harnessSha)} one-run ${pct(h.total.oneRunRate)}, tokens per verified order ${num(h.total.tokensPerVerified)}`).join(" · ")}`;
}

/** Plain text for a report or a compare; every number is an LTR isolate. */
export function renderGolden(x: GoldenReport | GoldenCompare): string {
  return "id" in x ? renderCompare(x) : renderReport(x);
}

// Corrections become checks, with the golden set as the judge (plan v2 L.3, ADR-0119). A rule the operator applied from
// repeated corrections (a governor rule row, a rule line or a check, ADR-0100) does not change the harness config, so it
// cannot be raced as a candidate. Instead it is on probation: with `corrections.goldenCheck`, the golden runs of its
// project's entries under the live harness BEFORE the apply are compared with the runs AFTER it, by the existing golden
// report (`goldenReport` + `compareHarnesses`, the two periods as two harness keys).
//
//   worse (a lower pass rate after) -> a governor rule row is removed; a rule line or a check raises one item to revert
//   kept  (the same or better)      -> recorded; nothing changes
//   none  (no runs on a side)       -> wait; after `probationDays` it is recorded as unproven and kept
//
// Each applied proposal gets one `rule_golden` result. Deterministic: no model decides.
import { raise, type RaiseLedger } from "./attention";
import { ltrIsolate } from "./bidi";
import { goldenFromRow, harnessKey, type GoldenEntry, type HarnessKey } from "./golden";
import type { GoldenGateDeps } from "./golden-loop";
import { compareHarnesses, goldenReport } from "./golden-report";
import type { CorrectionsCfg } from "./learn-cfg";
import type { Ledger, ReplayRun } from "./ledger";

export const RULE_GOLDEN_EVENT = "rule_golden";
const DAY_MS = 86_400_000;
const BEFORE = "before";
const AFTER = "after";

export interface GoldenSince { result: "worse" | "kept" | "none"; why: string; before?: number; after?: number }

/** The pass rate of the entries under `live` before `at` against after it. Runs of other harnesses are left out. */
export function goldenSince(entries: GoldenEntry[], runs: ReplayRun[], live: HarnessKey, at: number): GoldenSince {
  if (entries.length === 0) return { result: "none", why: "no golden entries" };
  const split = runs
    .filter((r) => harnessKey(r.harnessSha, r.harnessCfg) === live)
    .map((r) => ({ ...r, harnessSha: "period", harnessCfg: (r.startedAt ?? 0) < at ? BEFORE : AFTER }));
  const cmp = compareHarnesses(goldenReport(entries, split), harnessKey("period", BEFORE), harnessKey("period", AFTER));
  if ("problem" in cmp) return { result: "none", why: cmp.problem };
  const before = cmp.total.a.oneRunRate;
  const after = cmp.total.b.oneRunRate;
  if (before === null || after === null) return { result: "none", why: "no graded run on a side" };
  return after < before ? { result: "worse", why: "the golden set passes less often since the rule", before, after } : { result: "kept", why: "the golden set did not get worse", before, after };
}

export interface ProbationDeps {
  cfg: () => CorrectionsCfg;
  golden: Pick<GoldenGateDeps, "replay" | "ledger" | "harness">;
  ledger: Pick<Ledger, "listEvents" | "recordEvent"> & RaiseLedger;
  now: () => number;
  /** Removes an operator governor rule by its key (`op-<n>`) and recompiles; false when it was not removed. */
  removeRule: (key: string) => boolean;
}

const pct = (v: number | undefined): string => (v === undefined ? "n/a" : ltrIsolate(`${Math.round(v * 1000) / 10}%`));

/** One pass over the applied proposals that have no result yet. Returns how many got one. Never throws on a bad row. */
export function ruleProbationTick(d: ProbationDeps): number {
  const cfg = d.cfg();
  if (!cfg.goldenCheck) return 0;
  const now = d.now();
  const done = new Set(d.ledger.listEvents({ kind: RULE_GOLDEN_EVENT, limit: 5000 }).map((e) => e.data?.item));
  const cohort = d.golden.replay().golden.cohort;
  const entriesAll = d.golden.ledger.goldenEntries(cohort).map(goldenFromRow).filter((e): e is GoldenEntry => e !== undefined);
  const live = d.golden.harness();
  if ("error" in live) return 0;
  const liveKey = harnessKey(live.sha, live.cfgHash);
  const runs = d.golden.ledger.replayRunsByHarness(cohort);
  let settled = 0;
  for (const e of d.ledger.listEvents({ kind: "proposal_applied", limit: 5000 })) {
    const { project, kind, item, rule } = e.data ?? {};
    if (typeof project !== "string" || typeof item !== "number" || done.has(item)) continue;
    const entries = entriesAll.filter((g) => g.project === project);
    if (entries.length === 0) continue;
    const v = goldenSince(entries, runs, liveKey, e.at);
    const base = { project, kind, item, ...(v.before !== undefined ? { before: v.before } : {}), ...(v.after !== undefined ? { after: v.after } : {}), why: v.why };
    if (v.result === "none") {
      if (now - e.at < cfg.probationDays * DAY_MS) continue;
      d.ledger.recordEvent(RULE_GOLDEN_EVENT, { folder: e.folder, at: now, data: { ...base, result: "unproven" } });
    } else if (v.result === "kept") {
      d.ledger.recordEvent(RULE_GOLDEN_EVENT, { folder: e.folder, at: now, data: { ...base, result: "kept" } });
    } else if (kind === "policy_rule" && typeof rule === "string" && d.removeRule(rule)) {
      d.ledger.recordEvent(RULE_GOLDEN_EVENT, { folder: e.folder, at: now, data: { ...base, result: "worse", removed: rule } });
    } else {
      raise(d.ledger, {
        project, folder: e.folder ?? "", source: "learn", kind: "rule_golden_worse", key: `proposal:${item}`, severity: "high",
        title: `A rule from your corrections in ${project} made the golden set worse`,
        detail: `Golden pass rate ${pct(v.before)} before the rule, ${pct(v.after)} after it (proposal item #${ltrIsolate(item)}, ${String(kind)}). Revert it, or keep it on purpose.`,
        facts: { item, before: pct(v.before), after: pct(v.after) },
      }, now);
      d.ledger.recordEvent(RULE_GOLDEN_EVENT, { folder: e.folder, at: now, data: { ...base, result: "worse" } });
    }
    settled++;
  }
  return settled;
}

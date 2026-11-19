/**
 * The per-project scorecard (ADR-0115 spec §5, §6 1.6): verdict counts, claim mismatches, unreported runs, done
 * contracts, tester results and the review fix rate, all from the ledger, no model call. Pure over a reader.
 */
import { basename } from "node:path";
import { agreedRequired } from "./acceptance";
import { ltrIsolate as ltr } from "./bidi";
import type { Ledger } from "./ledger";
import type { OrderVerdict } from "./verdict";

export type ScorecardReader = Pick<Ledger, "verifiedRows" | "findingStats" | "todoById" | "verificationsForOrder">;

export interface Scorecard {
  project: string; days: number; orders: number; verdicts: Partial<Record<OrderVerdict, number>>;
  mismatch: number; mismatchRate: number | null; unreported: number; contracts: { agreed: number; eligible: number };
  tester: { pass: number; fail: number; unknown: number }; fixRate: Record<string, { fixed: number; total: number }>;
}

const DAY = 86_400_000;

export function scorecard(r: ScorecardReader, folder: string, since: number, until: number): Scorecard {
  // An order with no `verify_mode` was never verified: it is not counted.
  const rows = r.verifiedRows({ folder, since, until }).filter((x) => x.verifyMode !== undefined);
  const verdicts: Scorecard["verdicts"] = {};
  let mismatch = 0;
  let withVerdict = 0;
  let agreed = 0;
  let eligible = 0;
  const tester = { pass: 0, fail: 0, unknown: 0 };
  for (const x of rows) {
    if (x.verdict) {
      verdicts[x.verdict] = (verdicts[x.verdict] ?? 0) + 1;
      withVerdict++;
      if (x.claimStatus && x.claimStatus !== x.verdict) mismatch++;
    }
    const todo = x.todoId === undefined ? undefined : r.todoById(x.todoId);
    if (todo && (todo.size === "standard" || todo.size === "big")) {
      eligible++;
      if (agreedRequired(todo.acceptance) > 0) agreed++;
    }
    for (const e of r.verificationsForOrder(x.orderId).flatMap((v) => v.evidence)) {
      if (e.kind !== "tester") continue;
      const word = (e.note ?? "").split(/\s/, 1)[0];
      if (word === "unknown") tester.unknown++;
      else if (e.ok) tester.pass++;
      else tester.fail++;
    }
  }
  const fixRate: Scorecard["fixRate"] = {};
  for (const f of r.findingStats({ since, until, folder })) {
    if (!f.kept) continue;
    // Resolved, or expired: still open when its todo ended.
    if (f.status === "open" && !f.todoEnded) continue;
    const c = (fixRate[f.profile] ??= { fixed: 0, total: 0 });
    c.total++;
    if (f.status === "fixed") c.fixed++;
  }
  return {
    project: basename(folder), days: Math.max(0, Math.round((until - since) / DAY)), orders: rows.length, verdicts,
    mismatch, mismatchRate: withVerdict ? mismatch / withVerdict : null, unreported: verdicts.unreported ?? 0,
    contracts: { agreed, eligible }, tester, fixRate,
  };
}

/** The card's parts (verdicts, mismatch, unreported, contracts, tester, then one fix rate per profile); every number
 *  is an isolated LTR run so it never flips inside Arabic text. `/verify score` prints one per line. */
export function scorecardParts(s: Scorecard): string[] {
  const verdicts = Object.entries(s.verdicts).map(([v, n]) => `${v} ${ltr(n!)}`).join(", ") || "none";
  const parts = [
    `verdicts ${verdicts}`,
    `mismatch ${ltr(`${s.mismatch}/${s.orders}`)}${s.mismatchRate === null ? "" : ` (${ltr(`${Math.round(s.mismatchRate * 100)}%`)})`}`,
    `unreported ${ltr(s.unreported)}`,
    `contracts ${ltr(`${s.contracts.agreed}/${s.contracts.eligible}`)}`,
    `tester pass ${ltr(s.tester.pass)} fail ${ltr(s.tester.fail)} unknown ${ltr(s.tester.unknown)}`,
  ];
  for (const [profile, c] of Object.entries(s.fixRate)) parts.push(`fix ${profile} ${ltr(`${c.fixed}/${c.total}`)}`);
  return parts;
}

/** One line: the parts joined. */
export function scorecardLine(s: Scorecard): string {
  return scorecardParts(s).join(" · ");
}

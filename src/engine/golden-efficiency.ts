import { goldenAttemptResult } from "./golden-receipt";
import type { GoldenEntry } from "./golden";
import type { ReplayRun, ReplaySpendGroup } from "./ledger";
import type { ReplayUsageReceipt } from "./replay-usage";

export interface GoldenEfficiency {
  attempts: number;
  successfulAttempts: number;
  verifiedTasks: number;
  failed: number;
  unavailable: number;
  incomplete: number;
  knownTokens: number;
  knownCacheRead: number;
  knownUsdProxy: number;
  tokensPerVerified: number | null;
  usdProxyPerVerified: number | null;
  tokenGaps: string[];
  costGaps: string[];
  knownMinutes: number;
  knownInterventions: number;
  minutesMissing: number;
  interventionsMissing: number;
  proofGaps: string[];
  coverage: Array<{ todoId: number; attempts: number; verified: number; contract?: string }>;
}

function usageReceipt(run: ReplayRun): ReplayUsageReceipt | undefined {
  try {
    const v = JSON.parse(run.usageReceipt ?? "null") as ReplayUsageReceipt | null;
    return v && Number.isSafeInteger(v.bookings) && v.bookings >= 0 &&
      Array.isArray(v.tokenGaps) && v.tokenGaps.every((x) => typeof x === "string") &&
      Array.isArray(v.costGaps) && v.costGaps.every((x) => typeof x === "string") ? v : undefined;
  } catch { return undefined; }
}

const measured = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x >= 0;

/** Sum deltas for every attempt. A pass can enter the denominator only once per golden task. */
export function goldenEfficiency(
  entries: readonly GoldenEntry[], runs: readonly ReplayRun[], spend: ReadonlyMap<number, ReplaySpendGroup>, unreadable: readonly number[] = [],
): GoldenEfficiency {
  const tokenGaps = new Set<string>();
  const costGaps = new Set<string>();
  const proofGaps = new Set<string>();
  const both = (why: string) => { tokenGaps.add(why); costGaps.add(why); };
  const entryMap = new Map(entries.map((e) => [e.todoId, e]));
  if (unreadable.length) proofGaps.add("missing or unreadable golden task definition");
  const coverage: GoldenEfficiency["coverage"] = [...entries.map((e) => e.todoId), ...unreadable]
    .sort((a, b) => a - b).map((todoId) => ({ todoId, attempts: 0, verified: 0 }));
  const covered = new Map(coverage.map((c) => [c.todoId, c]));
  const outcomes = { verified: 0, failed: 0, unavailable: 0, incomplete: 0 };
  let knownTokens = 0, knownCacheRead = 0, knownUsdProxy = 0;
  let knownMinutes = 0, knownInterventions = 0, minutesMissing = 0, interventionsMissing = 0;
  for (const run of runs) {
    const row = covered.get(run.todoId)!;
    row.attempts++;
    const entry = entryMap.get(run.todoId);
    const outcome = entry ? goldenAttemptResult(entry, run) : { kind: "incomplete" as const };
    outcomes[outcome.kind]++;
    if (outcome.kind === "verified") row.verified++;
    if (!outcome.contract) proofGaps.add("attempt has no matching grading receipt");
    else if (row.contract && row.contract !== outcome.contract) proofGaps.add("grading contract changed between attempts");
    else row.contract = outcome.contract;
    if (measured(run.minutes)) knownMinutes += run.minutes;
    else minutesMissing++;
    if (Number.isSafeInteger(run.interventions) && measured(run.interventions)) knownInterventions += run.interventions;
    else interventionsMissing++;

    const totals = spend.get(run.id);
    knownTokens += totals?.knownTokens ?? 0;
    knownCacheRead += totals?.knownCacheRead ?? 0;
    knownUsdProxy += totals?.knownUsdProxy ?? 0;
    if (totals?.ambiguous) both("conflicting replay/order links");
    if (totals?.tokenGaps) tokenGaps.add("partial, malformed or uncertain token deltas");
    if (totals?.costGaps) costGaps.add("partial, malformed or unsupported USD proxy");
    const receipt = usageReceipt(run);
    if (!receipt) both("missing usage receipt");
    else {
      if (receipt.bookings !== (totals?.bookings ?? 0)) both("usage receipt and journal booking counts differ");
      for (const why of receipt.tokenGaps) tokenGaps.add(why);
      for (const why of receipt.costGaps) costGaps.add(why);
    }
    if (run.state === "queued" || run.state === "running" || run.endedAt === undefined) both("unfinished attempt");
  }
  if (!Number.isSafeInteger(knownTokens) || !Number.isSafeInteger(knownCacheRead)) tokenGaps.add("token subtotal exceeds safe precision");
  if (!Number.isFinite(knownUsdProxy)) costGaps.add("USD subtotal exceeds safe precision");
  const verifiedTasks = coverage.filter((c) => c.verified > 0).length;
  return {
    attempts: runs.length, successfulAttempts: outcomes.verified, verifiedTasks, failed: outcomes.failed,
    unavailable: outcomes.unavailable, incomplete: outcomes.incomplete, knownTokens, knownCacheRead, knownUsdProxy,
    tokensPerVerified: verifiedTasks > 0 && proofGaps.size === 0 && tokenGaps.size === 0 ? knownTokens / verifiedTasks : null,
    usdProxyPerVerified: verifiedTasks > 0 && proofGaps.size === 0 && costGaps.size === 0 ? knownUsdProxy / verifiedTasks : null,
    tokenGaps: [...tokenGaps].sort(), costGaps: [...costGaps].sort(),
    knownMinutes, knownInterventions, minutesMissing, interventionsMissing, coverage, proofGaps: [...proofGaps].sort(),
  };
}

export function comparableGoldenEfficiency(a: GoldenEfficiency, b: GoldenEfficiency): boolean {
  if (a.proofGaps.length || b.proofGaps.length || a.unavailable || b.unavailable || a.coverage.length !== b.coverage.length) return false;
  return a.coverage.every((l, i) => {
    const r = b.coverage[i];
    return !!r && l.todoId === r.todoId && l.attempts > 0 && l.attempts === r.attempts && !!l.contract && l.contract === r.contract && l.verified <= r.verified;
  });
}

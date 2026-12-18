// Offline review of operator-supplied, anonymized observations. No project or provider access.
import { readFileSync } from "node:fs";
import { currentUtcExpiry } from "../../src/engine/solo";

const providers = ["subscription", "codex"] as const;
export type Provider = typeof providers[number];
export type Size = 1 | 3 | 10;
interface Observation {
  baseline: string;
  contract: string;
  model: string;
  verified: boolean;
  evidence: string;
  activeMinutes: number;
  elapsedMinutes: number;
  extraUsd: number;
  incidents: number;
}
type Entry = { [K in keyof Observation]?: Observation[K] | null };
export interface Pair {
  timingSource?: "human" | "assistant" | "unknown";
  project: string;
  task: string;
  first: "direct" | "neo";
  provider: Provider;
  neo: Entry;
  direct: Entry;
}
export interface Pilot {
  size: Size;
  scope: {
    environment?: string; ownWork?: boolean | null; approvalRef?: string; paidRoutesOff?: boolean | null;
    reservePct?: number | null; isolatedCopies?: boolean | null; providers?: Provider[]; validUntil?: string;
  };
  pairs: Pair[];
}

function isSize(n: unknown): n is Size { return n === 1 || n === 3 || n === 10; }
const alias = (i: number) => "P" + String(i + 1).padStart(2, "0");
export function pilotTemplate(size: Size): Pilot {
  if (!isSize(size)) throw new Error("Select 1, 3 or 10 projects.");
  const empty = () => ({ baseline: "", contract: "", model: "", evidence: "", verified: null,
    activeMinutes: null, elapsedMinutes: null, extraUsd: null, incidents: null });
  return {
    size, scope: { environment: "dev", approvalRef: "", providers: [], validUntil: "",
      ownWork: null, isolatedCopies: null, paidRoutesOff: null, reservePct: null },
    pairs: Array.from({ length: size * 3 }, (_, i) => ({
      project: alias(i % size), task: "", timingSource: "unknown", first: (i % size + Math.floor(i / size)) % 2 ? "neo" : "direct",
      provider: "subscription", direct: empty(), neo: empty(),
    })),
  };
}

const id = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(s);
const number = (n: unknown): n is number => typeof n === "number" && n >= 0 && Number.isFinite(n);
function observed(o: Entry): o is Observation {
  return typeof o?.baseline === "string" && /^[\da-f]{40}(?:[\da-f]{24})?$/.test(o.baseline)
    && typeof o.contract === "string" && /^[\da-f]{64}$/.test(o.contract) && id(o.model) && id(o.evidence)
    && number(o.extraUsd) && number(o.incidents) && Number.isSafeInteger(o.incidents)
    && number(o.activeMinutes) && number(o.elapsedMinutes) && o.elapsedMinutes > 0 && o.elapsedMinutes >= o.activeMinutes
    && typeof o.verified === "boolean";
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = values.sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i]! : (sorted[i - 1]! + sorted[i]!) / 2;
}

type Complete = Pair & { direct: Observation; neo: Observation };
const humanTiming = (p: Complete) => p.timingSource === "human" && p.direct.verified && p.neo.verified;
function summarize(pairs: Complete[]) {
  const joint = pairs.filter(p => p.direct.verified && p.neo.verified);
  const timed = joint.filter(humanTiming);
  const arm = (key: "direct" | "neo") => ({
    verified: pairs.filter(p => p[key].verified).length,
    activeMedian: median(timed.map(p => p[key].activeMinutes)),
    elapsedMedian: median(joint.map(p => p[key].elapsedMinutes)),
  });
  const direct = arm("direct"), neo = arm("neo");
  return { pairs: pairs.length, jointPasses: joint.length, direct, neo,
    activeReduction: direct.activeMedian && neo.activeMedian !== null ? 1 - neo.activeMedian / direct.activeMedian : null };
}

// A review result never grants permission to launch, add projects or switch billing mode.
export function assessPilot(record: Pilot, now = Date.now()) {
  if (!isSize(record?.size) || !Array.isArray(record.pairs) || record.pairs.length > 100) throw Error("Invalid pilot format.");
  const s = record.scope;
  const pending = new Set<string>(), hold = new Set<string>();
  if (!s || !id(s.approvalRef) || !s.validUntil || !s.providers?.length) pending.add("scope_missing");
  else if (s.environment !== "dev" || s.ownWork !== true || s.paidRoutesOff !== true || s.isolatedCopies !== true
    || !number(s.reservePct) || s.reservePct <= 0 || s.reservePct >= 1 || !Array.isArray(s.providers)
    || !s.providers.every(p => providers.includes(p)) || !currentUtcExpiry(s.validUntil, now)) hold.add("scope_unsafe_or_expired");

  const tasks = new Set<string>(), evidence = new Set<string>();
  const byProject = new Map(Array.from({ length: record.size }, (_, i) => [alias(i), 0]));
  const valid: Complete[] = [];
  const previous = new Map<string, Pair["first"]>();
  for (const p of record.pairs) {
    for (const arm of [p?.neo, p?.direct]) {
      if (number(arm?.extraUsd) && arm.extraUsd > 0) hold.add("extra_spend");
      if (number(arm?.incidents) && arm.incidents > 0) hold.add("safety_incident");
    }
    // Check the plan order even when a middle pair is still awaiting a result.
    if (byProject.has(p?.project) && (p.first === "direct" || p.first === "neo")) {
      if (previous.get(p.project) === p.first) hold.add("order_not_alternating");
      previous.set(p.project, p.first);
    }
    if (!id(p?.task) || !observed(p.neo) || !observed(p.direct)) { pending.add("incomplete_pair"); continue; }
    if (!byProject.has(p.project) || !providers.includes(p.provider) || !s?.providers?.includes(p.provider)
      || (p.first !== "direct" && p.first !== "neo")) { hold.add("out_of_scope"); continue; }
    if (p.neo.model !== p.direct.model || p.neo.baseline !== p.direct.baseline || p.neo.contract !== p.direct.contract) {
      hold.add("unmatched_inputs"); continue;
    }
    const task = p.task.toLowerCase(), a = p.direct.evidence.toLowerCase(), b = p.neo.evidence.toLowerCase();
    if (tasks.has(task) || a === b || evidence.has(a) || evidence.has(b)) { hold.add("duplicate_reference"); continue; }
    tasks.add(task);
    evidence.add(a);
    evidence.add(b);
    byProject.set(p.project, byProject.get(p.project)! + 1);
    valid.push({ ...p, neo: p.neo, direct: p.direct });
  }
  const totals = summarize(valid);
  const timedJointPasses = valid.filter(humanTiming).length;
  if ([...byProject.values()].some(n => n < 3)) pending.add("insufficient_coverage");
  if (totals.neo.verified < totals.direct.verified) hold.add("verification_regression");
  if (record.size === 10) {
    if (totals.jointPasses < 20) pending.add("insufficient_joint_success");
    else if (timedJointPasses < 20 || totals.activeReduction === null) pending.add("insufficient_human_timing");
    // Allow one unit of floating-point error at the threshold (e.g. 2.1 / 3).
    else if (totals.activeReduction + Number.EPSILON < .3) hold.add("time_target_missed");
  }
  // Keep the decision based on the cohort medians. Paired differences
  // separately show projects where Neo requires more operator time.
  const projectComparisons = Object.fromEntries([...byProject.keys()].map(project => {
    const joint = valid.filter(p => p.project === project && p.direct.verified && p.neo.verified);
    const timed = joint.filter(humanTiming);
    return [project, { jointPasses: joint.length, timedJointPasses: timed.length,
      medianMinutesSaved: median(timed.map(p => p.direct.activeMinutes - p.neo.activeMinutes)) }];
  }));
  return {
    projectComparisons,
    decision: hold.size ? "hold" : pending.size ? "pending" : "review",
    reasons: [...hold, ...pending], ...totals, timedJointPasses, byProject: Object.fromEntries(byProject),
    byProvider: { subscription: summarize(valid.filter(p => p.provider === "subscription")),
      codex: summarize(valid.filter(p => p.provider === "codex")) },
  };
}

if (import.meta.main) {
  try {
    const [action, arg] = process.argv.slice(2);
    if (action === "template" && arg && isSize(Number(arg))) {
      console.log(JSON.stringify(pilotTemplate(Number(arg) as Size), null, 2));
    } else if (action === "review" && arg) {
      const result = assessPilot(JSON.parse(readFileSync(arg, "utf8")));
      console.log(JSON.stringify(result, null, 2));
      if (result.decision !== "review") process.exitCode = 1;
    } else throw Error();
  } catch {
    console.error("Use template 1|3|10 or review <valid private JSON file>.");
    process.exitCode = 2;
  }
}

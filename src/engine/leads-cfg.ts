// Config reader for the `leads` section (plan P2 2.2, 2.5, 2.9, 2.13; plan v2 M.1; ADR-0122). Pure, key by key: a value of
// the right type and range is kept, anything else is its default. Every default keeps today's behaviour: no 1M flag,
// no context pack, the planner at its configured effort, no engine advisor, an Opus big lead.
import { MAX_COUNT } from "./limits";
import type { WorkerEffort } from "../config";

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
const posInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_COUNT) : d);
const EFFORTS: readonly WorkerEffort[] = ["low", "medium", "high", "xhigh", "max"];
const strings = (v: unknown, d: readonly string[]): string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string" && s.trim() !== "") ? (v as string[]).map((s) => s.trim()) : [...d];

export interface LeadsCfg {
  /** Plan P2 2.2: the per-order "1M for this order" flag. Off = the `dispatch` and `todo add` tools have no `long_context`
   *  argument and the operator phrases are not read. */
  longContext: {
    enabled: boolean;
    /** An operator message that starts with or contains one of these words (whole word, any case) asks for 1M. */
    phrases: string[];
  };
  /** Plan P2 2.9: the engine writes `.neo/scratch/context-pack.md` before a fresh own-work dispatch. */
  contextPack: { enabled: boolean; maxPaths: number; maxCommits: number; maxChars: number };
  /** Plan P2 2.5: the planner runs at `effortUnlessRisk` unless a risk rule in `riskRules` fired before launch. Unset = the
   *  `planner.effort` of today on every order. */
  planner: { effortUnlessRisk?: WorkerEffort; riskRules: string[] };
  /** Plan v2 M.1 (P2 2.13): the advisor for Sonnet leads. Off = the engine passes nothing, so the user settings apply. */
  advisor: { enabled: boolean; model: string; maxCalls: number };
  /** Plan P2 2.13: the model of a big dispatch lead when no `workers.dispatch` model is configured. `opus` = today. */
  ladder: { bigLead: "opus" | "sonnet" };
}

export const LEADS_DEFAULTS: Readonly<LeadsCfg> = Object.freeze({
  longContext: { enabled: false, phrases: ["/1m"] },
  contextPack: { enabled: false, maxPaths: 15, maxCommits: 8, maxChars: 6000 },
  planner: { riskRules: ["auth", "money", "migration"] },
  advisor: { enabled: false, model: "opus", maxCalls: 3 },
  ladder: { bigLead: "opus" },
}) as Readonly<LeadsCfg>;

export function readLeadsCfg(raw: unknown): LeadsCfg {
  const r = obj(raw);
  const lc = obj(r.longContext), cp = obj(r.contextPack), pl = obj(r.planner), ad = obj(r.advisor), la = obj(r.ladder);
  const d = LEADS_DEFAULTS;
  const effort = EFFORTS.includes(pl.effortUnlessRisk as WorkerEffort) ? (pl.effortUnlessRisk as WorkerEffort) : undefined;
  return {
    longContext: { enabled: bool(lc.enabled, d.longContext.enabled), phrases: strings(lc.phrases, d.longContext.phrases) },
    contextPack: {
      enabled: bool(cp.enabled, d.contextPack.enabled),
      maxPaths: posInt(cp.maxPaths, d.contextPack.maxPaths),
      maxCommits: posInt(cp.maxCommits, d.contextPack.maxCommits),
      maxChars: posInt(cp.maxChars, d.contextPack.maxChars),
    },
    planner: { ...(effort ? { effortUnlessRisk: effort } : {}), riskRules: strings(pl.riskRules, d.planner.riskRules) },
    advisor: {
      enabled: bool(ad.enabled, d.advisor.enabled),
      model: typeof ad.model === "string" && ad.model.trim() ? ad.model.trim() : d.advisor.model,
      maxCalls: posInt(ad.maxCalls, d.advisor.maxCalls),
    },
    ladder: { bigLead: la.bigLead === "sonnet" ? "sonnet" : "opus" },
  };
}

/** True when an operator message asks for 1M on this order: one of the phrases as a whole word. Pure. */
export function asksLongContext(text: string, phrases: readonly string[]): boolean {
  // No dynamic regex: split on spaces and light punctuation, then compare whole words.
  const words = new Set(text.toLowerCase().split(/[\s()[\],;:.!?]+/u).filter(Boolean));
  return phrases.some((p) => words.has(p.toLowerCase()));
}

/** Plan P2 2.5: did a risk rule fire before launch? The facts known then: the rule that moved the todo up (its size-up,
 *  as `riskHitsBeforeLaunch` reads it) and a `migration` work kind. The plan's paths are not known yet. A missing todo
 *  is unknown (undefined), which keeps today's planner effort. Pure apart from the one todo read. */
export function plannerRiskAtLaunch(
  ledger: { todoById(id: number): { sizeUp?: { rule: string } } | undefined },
  o: { todoId?: number; workKind?: string },
  cfg: Pick<LeadsCfg, "planner">,
): boolean | undefined {
  if (o.todoId === undefined) return undefined;
  const todo = ledger.todoById(o.todoId);
  if (!todo) return undefined;
  const rules = cfg.planner.riskRules;
  return (!!todo.sizeUp && rules.includes(todo.sizeUp.rule)) || (o.workKind !== undefined && rules.includes(o.workKind));
}

/** Plan P2 2.2 (ADR-0122): a big order launched at 1M by its own flag is not handed off by the absolute token checkpoint
 *  (that trigger would end the window the operator asked for at 150k-200k). The ratio rules still apply. */
export function longCheckpointCfg<T extends { checkpointTokens?: number }>(policy: T, run: { longContext?: boolean; contextTokens?: number }): T {
  return run.longContext === true && run.contextTokens === 1000000 ? { ...policy, checkpointTokens: 0 } : policy;
}

/** Plan v2 M.1: the brief line for a lead that has the advisor. The SDK has no cap, so the brief states it and the
 *  engine counts the calls (`advisor_call` events). */
export function advisorLine(max: number): string {
  return `Advisor: you may call the advisor at most ${max} times in this order, and only at these moments: after the plan is written, before the final commit, and after a check or gate failed. Never for routine steps.`;
}

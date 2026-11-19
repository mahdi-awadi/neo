// Goal mode (plan v2 T.4). A todo submitted with `execution: "goal"` (stored as `goal`) keeps going until Neo's own
// check passes: when its run ends with a failed (or stale) verdict, the queue files a fresh continuation at the head
// of the project's queue — a new session that starts from the handoff note, like a context handoff (ADR-0021) — with
// the check's reason in its brief. It stops, deterministically, when:
//   - the check passes (ready / no_change_needed): done, as today;
//   - it needs the operator (blocked, handback, dropped, an open decision, operator acceptance, verification
//     unavailable): today's waiting state;
//   - the run has no verdict (verification off or observe): today's end — it never loops on the worker's own claim;
//   - a budget ends: the tokens over the whole continuation chain reach `goalMode.maxTokens`, or the chain reaches
//     `goalMode.maxRounds` rounds. The todo then fails with one line that names the cause and the operator's action.
// A transient failure keeps today's retry ladder; a run that already handed off keeps its own continuation.
import { ltrIsolate } from "./bidi";
import { continuationBrief } from "./context-policy";
import type { TodoVerdictEnd } from "./verdict";

export interface GoalModeCfg {
  /** Most rounds (runs) in one goal chain, the first included. */
  maxRounds: number;
  /** Token budget over the whole chain (the spend journal's per-order sums). */
  maxTokens: number;
}

export const DEFAULT_GOAL_MODE_CFG: GoalModeCfg = { maxRounds: 5, maxTokens: 3_000_000 };

export function readGoalModeCfg(raw: unknown): GoalModeCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pos = (v: unknown, d: number): number => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : d);
  return { maxRounds: pos(r.maxRounds, DEFAULT_GOAL_MODE_CFG.maxRounds), maxTokens: pos(r.maxTokens, DEFAULT_GOAL_MODE_CFG.maxTokens) };
}

export interface GoalFacts {
  goal: boolean;
  verdict?: TodoVerdictEnd;
  transient: boolean;
  /** The run handed off at a checkpoint: its own continuation already carries on. */
  handedOff: boolean;
  /** The end waits for the operator (acceptance, an open decision). */
  needsOperator: boolean;
  /** The round that just ended (1 = the first run). */
  round: number;
  /** Tokens spent by the whole chain so far. */
  tokens: number;
}

export type GoalStep = { kind: "today" } | { kind: "continue"; round: number } | { kind: "stop"; why: string };

/** The verdicts that send a goal todo round again: Neo's check ran and said "not yet". */
const AGAIN = new Set(["failed", "stale"]);

/** The deterministic stop rule (pure). */
export function goalStep(f: GoalFacts, cfg: GoalModeCfg): GoalStep {
  if (!f.goal || f.handedOff || f.transient || f.needsOperator || !f.verdict) return { kind: "today" };
  if (f.verdict.unavailable || !AGAIN.has(f.verdict.verdict)) return { kind: "today" };
  if (f.tokens >= cfg.maxTokens) {
    return { kind: "stop", why: `goal stopped: token budget used (${ltrIsolate(f.tokens)} of ${ltrIsolate(cfg.maxTokens)} over ${ltrIsolate(f.round)} rounds). Retry the todo for one more round, or raise goalMode.maxTokens.` };
  }
  if (f.round >= cfg.maxRounds) {
    return { kind: "stop", why: `goal stopped: ${ltrIsolate(f.round)} of ${ltrIsolate(cfg.maxRounds)} rounds ran and the check still fails. Retry the todo for one more round, or raise goalMode.maxRounds.` };
  }
  return { kind: "continue", round: f.round + 1 };
}

const GOAL_HEAD = "\n\n--- Goal mode, round ";

/** The continuation's brief: the original brief once (continuationBrief), then the round and the check's reason.
 *  The reason is the engine's own text (checks it ran), never a payload or a customer's words. */
export function goalBrief(brief: string, round: number, maxRounds: number, v: TodoVerdictEnd): string {
  const cut = brief.indexOf(GOAL_HEAD);
  const head = continuationBrief(cut >= 0 ? brief.slice(0, cut) : brief);
  return `${head}${GOAL_HEAD}${ltrIsolate(round)} of ${ltrIsolate(maxRounds)} ---\nThe last run ended and Neo's check said ${v.verdict}: ${v.reason}\nContinue the work until the check and the acceptance items pass. Do not stop at a partial result.`;
}

// The loop primitive: run a governed worker repeatedly toward a VERIFIABLE goal, stopping
// when the goal holds, a bound is hit, or a kill-switch fires. The Agent SDK has no built-in
// "run until goal" — the engine owns the loop (see docs/loops.md). This module is the engine
// part: deterministic, AI-free. Each iteration resumes the prior SDK session so the worker
// keeps its context; the goal is checked by the ENGINE (e.g. run the tests + read exit code),
// never by trusting the worker's word.

import { addTokens, totalTokens, type RunTokens } from "./session-runner";
import type { GoalCheck } from "./goal";

export type ResumeGateResult = string | undefined | { held: true; reason: string };

export interface LoopSpec {
  /** Run one iteration (a governed worker run). Receives the prior SDK session id to resume
   * (undefined on the first), and the 1-based iteration number. Returns the new session id +
   * the run's cost (USD), so the loop can enforce a budget ceiling. */
  iterate: (
    resumeId: string | undefined,
    n: number,
  ) => Promise<{ sessionId: string; summary: string; ok?: boolean; costUsd?: number; tokens?: RunTokens; denials?: Record<string, number> }>;
  /** Verifiable goal check — deterministic, engine-side. Returns whether it's met + a one-liner,
   *  and what the check itself cost (a judge run), which counts toward `budgetUsd`. */
  check: GoalCheck;
  /** Hard bound: give up after this many iterations even if the goal isn't met. */
  maxIterations: number;
  /** Optional cost ceiling (USD), summed across iterations and goal checks. */
  budgetUsd?: number;
  /** Optional token ceiling per run, worker + judge tokens summed (`totalTokens`); checked before each iteration. */
  maxTokens?: number;
  /** Optional kill-switch / throttle checked before each iteration (usage cap, /kill, etc.). */
  shouldStop?: () => boolean;
  /** A scheduled judge spends the same budget as the worker. */
  billableCheck?: boolean;
  scheduled?: boolean;
  /** Failed delivery/SDK runs must leave changed evidence eligible for retry. */
  requireWorkerSuccess?: boolean;
  /** Optional progress reporter (one line per iteration). */
  onProgress?: (msg: string) => void;
  /** Engine-side gate on the carried session id before each resume: return the id to keep it,
   *  undefined to start the iteration fresh (context policy verdict, cache-staleness, …). */
  gateResume?: (resumeId: string) => Promise<ResumeGateResult>;
}

export interface LoopOutcome {
  met: boolean;
  iterations: number;
  reason: "goal-met" | "max-iterations" | "over-budget" | "stopped";
  lastDetail: string;
  /** The last goal check's whole output (a command goal's stdout), when it had one. */
  lastOutput?: string;
  spentUsd: number;
  /** Worker + judge tokens, only when any run reported them. */
  tokens?: RunTokens;
  /** Permission denials by tool name, summed over iterations; only when there were any. */
  denials?: Record<string, number>;
}

export async function runLoop(spec: LoopSpec): Promise<LoopOutcome> {
  let resumeId: string | undefined;
  let lastDetail = "";
  let spentUsd = 0;
  let tokens: RunTokens | undefined;
  const denials: Record<string, number> = {};
  const extra = (): Pick<LoopOutcome, "tokens" | "denials"> => ({
    ...(tokens ? { tokens } : {}),
    ...(Object.keys(denials).length > 0 ? { denials: { ...denials } } : {}),
  });

  const budgetSpent = () => (spec.budgetUsd !== undefined && spentUsd >= spec.budgetUsd) ||
    (spec.maxTokens !== undefined && totalTokens(tokens) >= spec.maxTokens);
  const stopped = (iterations: number, detail = lastDetail): LoopOutcome =>
    ({ met: false, iterations, reason: "stopped", lastDetail: detail, spentUsd, ...extra() });
  const held = (iterations: number): LoopOutcome =>
    ({ met: false, iterations, reason: "over-budget", lastDetail, spentUsd, ...extra() });

  for (let n = 0; ; n++) {
    if (spec.billableCheck) {
      if (budgetSpent()) return held(n);
      if (spec.shouldStop?.()) return stopped(n, "background work held");
    }
    const goal = await spec.check();
    spentUsd += goal.costUsd ?? 0;
    tokens = addTokens(tokens, goal.tokens);
    lastDetail = goal.detail;
    const lastOutput = goal.output;
    if (goal.unavailable) return { met: false, iterations: n, reason: "stopped", lastDetail, spentUsd, ...extra() };
    if (goal.met) return { met: true, iterations: n, reason: "goal-met", lastDetail, ...(lastOutput !== undefined ? { lastOutput } : {}), spentUsd, ...extra() };
    if (n >= spec.maxIterations) return { met: false, iterations: n, reason: "max-iterations", lastDetail, spentUsd, ...extra() };
    if (budgetSpent()) return held(n);
    if (spec.shouldStop?.()) return stopped(n);

    spec.onProgress?.(`iteration ${n + 1}: ${goal.detail}`);
    const gated = resumeId && spec.gateResume ? await spec.gateResume(resumeId) : resumeId;
    if (gated && typeof gated === "object") return { met: false, iterations: n, reason: "stopped", lastDetail: gated.reason, spentUsd, ...extra() };
    if (resumeId && spec.gateResume && spec.scheduled && spec.shouldStop?.()) return stopped(n);
    const r = await spec.iterate(gated, n + 1);
    resumeId = r.sessionId;
    spentUsd += r.costUsd ?? 0;
    tokens = addTokens(tokens, r.tokens);
    for (const [tool, count] of Object.entries(r.denials ?? {})) denials[tool] = (denials[tool] ?? 0) + count;
    if (spec.requireWorkerSuccess && r.ok === false) return stopped(n + 1, "worker unavailable");
  }
}

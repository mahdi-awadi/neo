/**
 * Loop domain types (W2, spec 3.1). A pure leaf: type-only imports, no behaviour except constants and `isScriptOnly`.
 */
import type { DecisionRow } from "./ledger";
import type { RunTokens } from "./session-runner";

export const BUILTIN_GATES = ["open-decisions", "incident-sweep", "incident-actions", "pr-reactions", "pr-review", "dep-updates", "memory-tidy", "corrections", "docs-audit", "docs-changed", "compat-matrix", "golden-replay", "hermes-race"] as const;
export type BuiltinGateName = (typeof BUILTIN_GATES)[number];
/** The built-ins an operator-authored loop may name; the others belong to code-defined loops. */
export const CUSTOM_BUILTIN_GATES: readonly BuiltinGateName[] = ["incident-sweep", "docs-audit"];

export type LoopGate =
  | { kind: "command"; command: string[]; timeoutMs?: number } // run through runCommand in the loop folder
  | { kind: "builtin"; name: BuiltinGateName }; // code in loop-gate.ts / incident-sweep.ts

/** fire: wake the worker (or, script-only, the fire happened). context: the gate's stdout for the prompt or the
 *  report. error: a gate that could not answer (timeout, spawn error, exit >= 2, a built-in fault). */
export type GateResult = {
  fire: true; context?: string;
  evidence?: { fingerprint: string; policy: unknown };
  decisions?: DecisionRow[];
  finishTidy?: (workerStarted: boolean) => void;
} | { fire: false; detail: string; error?: true };

export type FireHow = "manual" | "scheduled";
export type FireMode = "worker" | "script" | "builtin";
export type GateMark = "none" | "fire" | "skip" | "error" | "not_run";
export type LoopRunOutcome =
  | "goal-met" | "max-iterations" | "over-budget" | "stopped" // LoopOutcome.reason of a worker fire
  | "gated" | "gate-error" | "capped" | "done" | "error";

export interface LoopRunRow {
  id: number; loop: string; folder: string; how: FireHow; mode: FireMode; observe: boolean;
  startedAt: number; endedAt?: number; gate: GateMark; gateDetail?: string; outcome?: LoopRunOutcome;
  iterations: number; tokens?: RunTokens; totalTokens: number; costUsd: number;
  denials?: Record<string, number>; output: boolean; detail?: string; threadId?: number;
}

/** Script-only: no prompt, only a gate (spec 3.2). The fire runs the gate and no worker. */
export function isScriptOnly(d: { prompt: string; gate?: LoopGate }): boolean {
  return d.prompt.trim() === "" && d.gate !== undefined;
}

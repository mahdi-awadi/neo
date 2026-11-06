// Pure validation: turn untrusted loop-creation input into a safe LoopDef or a clear error.
// No AI; the only side effect is reading the filesystem to check the folder fence (injectable).
import { statSync, realpathSync } from "node:fs";
import type { LoopDef } from "./loops";
import { isValidCron } from "./trigger";
import { MIN_INTERVAL_MS } from "./heartbeat";
import { CUSTOM_BUILTIN_GATES, type BuiltinGateName, type LoopGate } from "./loop-types";
import { MAX_TIMER_MS } from "./limits";

/** Bounds of the gate fields (a fact about the validator, not tuning). */
const GATE_COMMAND_MAX = 2000;
/** A script-only loop has no goal; it stores one that is already met. */
const SCRIPT_ONLY_GOAL: LoopDef["goal"] = { kind: "command", command: ["true"] };

export interface LoopInput {
  name: string;
  summary: string;
  folder: string;
  /** Optional only when the loop has a gate (a script-only loop). */
  prompt?: string;
  /** Optional only for a script-only loop (prompt empty, gate set). */
  goalKind?: "command" | "judge";
  goalCommand?: string; // command: a shell one-liner, wrapped as ["sh","-c", cmd]
  goalCriteria?: string; // judge: the criteria text
  goalTimeoutMs?: number;
  triggerKind: "manual" | "interval" | "cron" | "at";
  /** at: an ISO 8601 time in the future. */
  atTime?: string;
  intervalMinutes?: number;
  cronExpr?: string;
  maxIterations?: number;
  budgetUsd?: number;
  enabledByDefault?: boolean;
  /** Never resume across iterations — each one starts fresh (default false). */
  freshSession?: boolean;
  /** What a scheduled run sends the operator: the worker's text (default) or only the goal's output,
   *  once, when it is not empty (ADR-0045). */
  report?: "worker" | "goal";
  gateCommand?: string; // wrapped as ["sh","-c", cmd]
  gateTimeoutMs?: number;
  gateBuiltin?: BuiltinGateName;
  observe?: boolean;
  preamble?: boolean;
  askOperator?: boolean;
  maxTokens?: number;
  dailyFires?: number;
  dailyTokens?: number;
}

const slug = (s: string) =>
  (s ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Fence a candidate loop folder to `root` (the operator's project root) — an existing directory
 *  whose real path is inside root. Root is normalized to end with a separator so a prefix match
 *  can't leak into a sibling (e.g. root "/home" must not admit "/homexyz"). */
function defaultFolderOk(folder: string, root: string): boolean {
  const fence = root.endsWith("/") ? root : root + "/";
  try {
    return statSync(folder).isDirectory() && realpathSync(folder).startsWith(fence);
  } catch {
    return false;
  }
}

export function validateLoopInput(
  input: LoopInput,
  opts: { existingNames: string[]; folderOk?: (folder: string) => boolean; root?: string; now?: number },
): { def: LoopDef } | { error: string } {
  const root = opts.root ?? "/home";
  const folderOk = opts.folderOk ?? ((f: string) => defaultFolderOk(f, root));
  const name = slug(input.name);
  if (!name) return { error: "name is required" };
  if (opts.existingNames.includes(name)) return { error: `a loop named "${name}" already exists` };
  if (!input.summary?.trim()) return { error: "summary is required" };
  if (!input.folder?.trim() || !folderOk(input.folder)) return { error: `folder must be an existing directory under ${root}` };

  // Gate: a command run in the loop folder, or a named built-in (custom loops may name only some).
  let gate: LoopGate | undefined;
  if (input.gateCommand !== undefined && input.gateBuiltin !== undefined) return { error: "set gateCommand or gateBuiltin, not both" };
  if (input.gateTimeoutMs !== undefined && (!Number.isInteger(input.gateTimeoutMs) || input.gateTimeoutMs < 0)) {
    return { error: "gateTimeoutMs must be a whole number of ms, 0 or more (0 = no limit)" };
  }
  if (input.gateCommand !== undefined) {
    const cmd = typeof input.gateCommand === "string" ? input.gateCommand.trim() : "";
    if (!cmd || cmd.length > GATE_COMMAND_MAX) return { error: `gateCommand must be 1 to ${GATE_COMMAND_MAX} characters` };
    gate = { kind: "command", command: ["sh", "-c", cmd], ...(input.gateTimeoutMs !== undefined ? { timeoutMs: input.gateTimeoutMs } : {}) };
  } else if (input.gateBuiltin !== undefined) {
    if (!CUSTOM_BUILTIN_GATES.includes(input.gateBuiltin)) return { error: `gateBuiltin must be one of: ${CUSTOM_BUILTIN_GATES.join(", ")}` };
    gate = { kind: "builtin", name: input.gateBuiltin };
  }

  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (prompt && gate?.kind === "builtin") return { error: "a built-in gate runs the loop on its own: leave the prompt empty" };
  if (!prompt && !gate) return { error: "prompt is required unless the loop has a gate" };
  const scriptOnly = !prompt && gate !== undefined;

  // No fixed goal timeout (#1194): none unless the loop sets one; `loops.goalTimeoutMs` supplies the default at run time.
  const timeoutMs = input.goalTimeoutMs !== undefined ? Math.min(input.goalTimeoutMs, MAX_TIMER_MS) : undefined; // a larger delay fires at once
  const timeoutField = timeoutMs !== undefined ? { timeoutMs } : {};
  let goal: LoopDef["goal"];
  if (scriptOnly && input.goalKind === undefined) {
    goal = SCRIPT_ONLY_GOAL;
  } else if (input.goalKind === "command") {
    if (!input.goalCommand?.trim()) return { error: "a command goal needs a command" };
    goal = { kind: "command", command: ["sh", "-c", input.goalCommand.trim()], ...timeoutField };
  } else if (input.goalKind === "judge") {
    if (!input.goalCriteria?.trim()) return { error: "a judge goal needs criteria" };
    goal = { kind: "judge", criteria: input.goalCriteria.trim(), ...timeoutField };
  } else {
    return { error: "goalKind must be command or judge" };
  }

  let trigger: LoopDef["trigger"];
  if (input.triggerKind === "manual") {
    trigger = { kind: "manual" };
  } else if (input.triggerKind === "interval") {
    if (!input.intervalMinutes || input.intervalMinutes <= 0) return { error: "interval needs intervalMinutes > 0" };
    const everyMs = Math.round(input.intervalMinutes * 60000);
    // The daemon's own tick can't fire more often than MIN_INTERVAL_MS (tied to the cron
    // resolution the tick derives from — see heartbeat.ts) — an interval below that floor could
    // never actually be honored, so this is a fact about the scheduler, not tuning.
    if (everyMs < MIN_INTERVAL_MS) return { error: `interval must be at least ${MIN_INTERVAL_MS / 60000} minute(s) (the daemon's tick can't fire more often)` };
    trigger = { kind: "interval", everyMs };
  } else if (input.triggerKind === "cron") {
    if (!input.cronExpr?.trim() || !isValidCron(input.cronExpr.trim())) return { error: "cron needs a valid 5-field expression" };
    trigger = { kind: "cron", expr: input.cronExpr.trim() };
  } else if (input.triggerKind === "at") {
    const atMs = typeof input.atTime === "string" ? Date.parse(input.atTime) : NaN;
    if (!Number.isFinite(atMs)) return { error: "at needs atTime, an ISO 8601 time" };
    if (atMs <= (opts.now ?? Date.now())) return { error: "atTime must be in the future" };
    trigger = { kind: "at", atMs };
  } else {
    return { error: "triggerKind must be manual, interval, cron, or at" };
  }

  const maxIterations = input.maxIterations ?? (scriptOnly ? 1 : undefined);
  if (maxIterations === undefined || !Number.isFinite(maxIterations) || maxIterations < 1) return { error: "maxIterations must be ≥ 1" };
  if (input.budgetUsd !== undefined && (!Number.isFinite(input.budgetUsd) || input.budgetUsd < 0)) {
    return { error: "budgetUsd must be ≥ 0" };
  }

  if (input.report !== undefined && input.report !== "worker" && input.report !== "goal") return { error: "report must be worker or goal" };

  for (const k of ["maxTokens", "dailyFires", "dailyTokens"] as const) {
    const v = input[k];
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) return { error: `${k} must be a whole number ≥ 1` };
  }
  for (const k of ["observe", "preamble", "askOperator"] as const) {
    if (input[k] !== undefined && typeof input[k] !== "boolean") return { error: `${k} must be true or false` };
  }

  const def: LoopDef = {
    name,
    usage: `/loop ${name}`,
    summary: input.summary.trim(),
    folder: input.folder.trim(),
    prompt,
    goal,
    trigger,
    bounds: {
      maxIterations: Math.floor(maxIterations),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.dailyFires !== undefined ? { dailyFires: input.dailyFires } : {}),
      ...(input.dailyTokens !== undefined ? { dailyTokens: input.dailyTokens } : {}),
      ...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
    },
    ...(input.enabledByDefault !== undefined ? { enabledByDefault: input.enabledByDefault } : {}),
    ...(input.freshSession !== undefined ? { freshSession: input.freshSession } : {}),
    ...(input.report === "goal" ? { report: "goal" as const } : {}),
    ...(gate ? { gate } : {}),
    ...(input.observe !== undefined ? { observe: input.observe } : {}),
    ...(input.preamble !== undefined ? { preamble: input.preamble } : {}),
    ...(input.askOperator !== undefined ? { askOperator: input.askOperator } : {}),
  };
  return { def };
}

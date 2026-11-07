/** The one loop gate path (W2 spec 3.3, ADR-0086): a bounded command (through `runCommand`, ADR-0084) or a
 *  built-in rule. Never throws; every fault is a gate error (`error: true`), never a fire. */
import type { NeoConfig } from "../config";
import { depUpdatesGate } from "./deps-loop";
import type { GitRead } from "./git-read";
import { incidentActionsGate, incidentSweepGate } from "./incident-sweep";
import type { Ledger } from "./ledger";
import type { LoopsCfg } from "./loop-cfg";
import type { FireHow, GateResult } from "./loop-types";
import type { LoopDef } from "./loops";
import { memoryScopeEnabled } from "./memory";
import type { PrCfg } from "./pr-cfg";
import { prReactionsGate, type PrGateExtras } from "./pr-reactions";
import { runCommand } from "./run-command";
import type { TodoQueue } from "./todo-queue";
import type { Trace } from "./trace";

export interface BuiltinGateDeps {
  cfg: () => NeoConfig;
  ledger: Ledger;
  now: () => number;
  todo?: TodoQueue;
  trace?: Trace;
  /** The GitHub reads and the PR gate seams (ADR-0097); set by the daemon (T21). */
  read?: GitRead;
  pr?: () => PrCfg;
  prExtras?: PrGateExtras;
}
export interface GateCtx { observe: boolean; how: FireHow }
/** What a built-in receives: the configured deps, overlaid by what the call already holds. */
export interface BuiltinGateArgs {
  cfg?: NeoConfig;
  ledger?: Pick<Ledger, "listOpenDecisions">;
  now?: () => number;
  todo?: TodoQueue;
  trace?: Trace;
  read?: GitRead;
  pr?: PrCfg;
  /** `run`, `submitRound`, `notice`, `checkedOut`, `remoteFor`: see `PrGateExtras`. */
  prExtras?: PrGateExtras;
}
export type BuiltinGate = (loop: LoopDef, ctx: GateCtx, d: BuiltinGateArgs) => Promise<GateResult> | GateResult;

const LAST_STDERR_MAX = 200;
const MEMORY_OFF_DETAIL = "memory disabled (company not in memory.scopes)";
const NO_DECISIONS_DETAIL = "no open decisions — nothing to digest";

let configured: BuiltinGateDeps | undefined;

/** Set once by the daemon at boot; absent → a built-in uses only what the call holds. */
export function configureLoopBuiltins(d?: BuiltinGateDeps): void {
  configured = d;
}

/** The dream loop's rule (moved from loops.ts): fire only when the company folder is in `memory.scopes`. */
export function memoryScopeRule(loop: LoopDef, cfg?: NeoConfig): GateResult {
  if (cfg && memoryScopeEnabled(cfg.memory, loop.folder, cfg.companyFolder)) return { fire: true };
  return { fire: false, error: true, detail: MEMORY_OFF_DETAIL };
}

/** The secretary loop's rule (moved from loops.ts): a quiet queue means a quiet secretary. */
export function openDecisionsRule(_loop: LoopDef, ledger: Pick<Ledger, "listOpenDecisions">): GateResult {
  if (ledger.listOpenDecisions().length > 0) return { fire: true };
  return { fire: false, detail: NO_DECISIONS_DETAIL };
}

const unavailable = (what: string): GateResult => ({ fire: false, error: true, detail: `built-in gate not available: ${what}` });

const BUILTINS: Record<string, BuiltinGate> = {
  "memory-scope": (loop, _ctx, d) => memoryScopeRule(loop, d.cfg),
  "open-decisions": (loop, _ctx, d) => (d.ledger ? openDecisionsRule(loop, d.ledger) : unavailable("open-decisions (no ledger)")),
  "incident-sweep": (loop, ctx, d) => incidentSweepGate(loop, ctx, d),
  "incident-actions": (loop, ctx, d) => incidentActionsGate(loop, ctx, d),
  "pr-reactions": (loop, ctx, d) => prReactionsGate(loop, ctx, d),
  "dep-updates": (loop, ctx, d) => depUpdatesGate(loop, ctx, d),
};

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function lastLine(s: string): string {
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, LAST_STDERR_MAX);
}

export async function runGate(
  loop: LoopDef,
  ctx: GateCtx,
  d: { loops: LoopsCfg; cfg?: NeoConfig; ledger?: Pick<Ledger, "listOpenDecisions">; run?: typeof runCommand },
): Promise<GateResult> {
  try {
    const gate = loop.gate;
    if (!gate) return { fire: true };
    if (gate.kind === "builtin") {
      const fn = BUILTINS[gate.name];
      if (!fn) return unavailable(gate.name);
      const args: BuiltinGateArgs = {};
      if (configured) {
        args.ledger = configured.ledger;
        args.now = configured.now;
        if (configured.todo) args.todo = configured.todo;
        if (configured.trace) args.trace = configured.trace;
        if (configured.read) args.read = configured.read;
        if (configured.prExtras) args.prExtras = configured.prExtras;
        try { const pr = configured.pr?.(); if (pr) args.pr = pr; } catch { /* the call's cfg may still serve */ }
        try { args.cfg = configured.cfg(); } catch { /* the call's cfg may still serve */ }
      }
      if (d.cfg) args.cfg = d.cfg;
      if (d.ledger) args.ledger = d.ledger;
      return await fn(loop, ctx, args);
    }
    const run = d.run ?? runCommand;
    const r = await run(gate.command, {
      cwd: loop.folder,
      timeoutMs: gate.timeoutMs ?? d.loops.gateTimeoutMs,
      maxOutputChars: d.loops.gateMaxOutputChars,
    });
    if (r.spawnError) return { fire: false, error: true, detail: `gate: ${r.spawnError}` };
    if (r.timedOut) return { fire: false, error: true, detail: "gate: timed out" };
    if (r.exit === 0) {
      const out = r.stdout.trim();
      return out ? { fire: true, context: out } : { fire: false, detail: "gate: nothing to do" };
    }
    if (r.exit === 1) return { fire: false, detail: "gate: nothing to do (exit 1)" };
    return { fire: false, error: true, detail: `gate: exit ${r.exit}: ${lastLine(r.stderr)}` };
  } catch (e) {
    return { fire: false, error: true, detail: `gate: ${errMsg(e)}` };
  }
}

export function gateSection(context: string): string {
  return `## Gate output (what changed)\n${context}`;
}

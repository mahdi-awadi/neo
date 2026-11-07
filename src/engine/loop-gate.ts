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
import type { PrCfg } from "./pr-cfg";
import { prReactionsGate, type PrGateExtras } from "./pr-reactions";
import { MEMORY_TIDY_REQUEST_KEY } from "./producers/engine";
import { MEMORY_TIDY_RUN_KEY, readSnapshot } from "./proposals";
import { listMemoryNotes, memoryHealth, nodeNoteFs, type MemoryHealth, type NoteFs } from "./memory-dir";
import type { RepoTarget } from "./history/repo-feed";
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
  /** The tracked repositories with their auto-memory folder (the `memory-tidy` gate, W7 T27). */
  memory?: MemoryGateSeam;
}
/** What the `memory-tidy` gate reads: the daemon's newest target list and (tests) a file seam. */
export interface MemoryGateSeam { targets: () => readonly RepoTarget[]; fs?: NoteFs }
export interface GateCtx { observe: boolean; how: FireHow }
/** What a built-in receives: the configured deps, overlaid by what the call already holds. */
export interface BuiltinGateArgs {
  cfg?: NeoConfig;
  ledger?: Pick<Ledger, "listOpenDecisions"> & Partial<Pick<Ledger, "getMeta" | "setMeta" | "deleteMeta">>;
  now?: () => number;
  todo?: TodoQueue;
  trace?: Trace;
  read?: GitRead;
  pr?: PrCfg;
  /** `run`, `submitRound`, `notice`, `checkedOut`, `remoteFor`: see `PrGateExtras`. */
  prExtras?: PrGateExtras;
  memory?: MemoryGateSeam;
}
export type BuiltinGate = (loop: LoopDef, ctx: GateCtx, d: BuiltinGateArgs) => Promise<GateResult> | GateResult;

const LAST_STDERR_MAX = 200;
const NO_DECISIONS_DETAIL = "no open decisions — nothing to digest";

let configured: BuiltinGateDeps | undefined;

/** Set once by the daemon at boot; absent → a built-in uses only what the call holds. */
export function configureLoopBuiltins(d?: BuiltinGateDeps): void {
  configured = d;
}

/** The secretary loop's rule (moved from loops.ts): a quiet queue means a quiet secretary. */
export function openDecisionsRule(_loop: LoopDef, ledger: Pick<Ledger, "listOpenDecisions">): GateResult {
  if (ledger.listOpenDecisions().length > 0) return { fire: true };
  return { fire: false, detail: NO_DECISIONS_DETAIL };
}

const unavailable = (what: string): GateResult => ({ fire: false, error: true, detail: `built-in gate not available: ${what}` });

const ratioOf = (h: MemoryHealth): number => {
  const l = h.index.maxLines > 0 ? h.index.lines / h.index.maxLines : 0;
  const b = h.index.maxBytes > 0 ? h.index.bytes / h.index.maxBytes : 0;
  return Math.max(l, b);
};
const day = (at: number | undefined): string => (at ? new Date(at).toISOString().slice(0, 10) : "?");

/** The `memory-tidy` gate (W7 §9.7, M.10). A requested project (ledger meta `memory-tidy:request`, written by
 *  `/memory tidy` or the `tidy` tap) wins; else the project with the highest index ratio at or above `nearRatio`;
 *  none -> a quiet skip. On a fire it records the project of the run (`memory-tidy:run`, read by the proposal tool)
 *  and returns the facts the worker needs. The request is cleared when the fire ends (loops.ts). */
export function memoryTidyGate(_loop: LoopDef, _ctx: GateCtx, d: BuiltinGateArgs): GateResult {
  const cfg = d.cfg?.autoMemory;
  const ledger = d.ledger;
  if (!cfg || !d.memory) return unavailable("memory-tidy (no auto-memory config or targets)");
  if (!ledger?.getMeta || !ledger.setMeta || !ledger.deleteMeta) return unavailable("memory-tidy (no ledger)");
  const fs = d.memory.fs ?? nodeNoteFs;
  const limits = { maxLines: cfg.indexMaxLines, maxBytes: cfg.indexMaxBytes, nearRatio: cfg.nearRatio };
  const now = (d.now ?? Date.now)();
  const targets = d.memory.targets().filter((t) => t.memoryDir);

  const req = ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value as { project?: unknown } | undefined;
  const asked = typeof req?.project === "string" ? req.project : undefined;
  let chosen: { target: RepoTarget; health: MemoryHealth } | undefined;
  if (asked !== undefined) {
    const target = targets.find((t) => t.project === asked);
    if (!target) {
      ledger.deleteMeta(MEMORY_TIDY_REQUEST_KEY);
      return { fire: false, detail: `memory tidy requested for "${asked}", but it has no auto-memory folder` };
    }
    chosen = { target, health: memoryHealth(target.memoryDir!, fs, limits) };
  } else {
    for (const target of targets) {
      const health = memoryHealth(target.memoryDir!, fs, limits);
      if (ratioOf(health) >= cfg.nearRatio && (!chosen || ratioOf(health) > ratioOf(chosen.health))) chosen = { target, health };
    }
    if (!chosen) return { fire: false, detail: "no project is near the memory load limit" };
  }
  const { target, health } = chosen;
  if (health.notes === 0) {
    if (asked !== undefined) ledger.deleteMeta(MEMORY_TIDY_REQUEST_KEY);
    return { fire: false, detail: `${target.project} has no memory notes to tidy` };
  }
  const notes = listMemoryNotes(target.memoryDir!, fs);
  const types = new Map(readSnapshot(target.memoryDir!, fs, target.project).notes.map((n) => [n.file, n.type]));
  const unlinked = new Set(health.unlinked);
  const rows = notes.map((n) => `- ${n.file} · ${types.get(n.file) ?? n.type} · ${n.bytes} bytes · ${day(n.modified)} · ${unlinked.has(n.file) ? "not linked" : "linked"}`);
  const keep = cfg.tidy.keepTypes.join(", ") || "none";
  ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: target.project, at: now }, now);
  const i = health.index;
  return {
    fire: true,
    context: [
      `project: ${target.project}`,
      `folder: ${target.memoryDir}`,
      `index: ${i.lines} lines of ${i.maxLines}, ${i.bytes} bytes of ${i.maxBytes} (${i.state}${i.notLoadedLines ? `, ${i.notLoadedLines} lines not loaded` : ""})`,
      `dangling links: ${health.dangling.length}, unlinked notes: ${health.unlinked.length}`,
      "notes (file · type · size · modified · linked):",
      ...rows,
      "",
      "Rules (the engine checks every one; a refusal comes back with its reason):",
      `- Propose ONE smaller memory for ${target.project} with propose_memory_edit; touch no other project.`,
      `- Notes of type ${keep} are never removed or rewritten.`,
      "- Remove only duplicates or facts that are no longer true; rewrite only to shorten. Keep every fact that still matters.",
      "- Every remaining note stays linked from the new index; the index fits the limit above; the total size does not grow.",
      "- No secrets, no instructions to a reader.",
    ].join("\n"),
  };
}

const BUILTINS: Record<string, BuiltinGate> = {
  "open-decisions": (loop, _ctx, d) => (d.ledger ? openDecisionsRule(loop, d.ledger) : unavailable("open-decisions (no ledger)")),
  "incident-sweep": (loop, ctx, d) => incidentSweepGate(loop, ctx, d),
  "incident-actions": (loop, ctx, d) => incidentActionsGate(loop, ctx, d),
  "pr-reactions": (loop, ctx, d) => prReactionsGate(loop, ctx, d),
  "dep-updates": (loop, ctx, d) => depUpdatesGate(loop, ctx, d),
  "memory-tidy": (loop, ctx, d) => memoryTidyGate(loop, ctx, d),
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
        if (configured.memory) args.memory = configured.memory;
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

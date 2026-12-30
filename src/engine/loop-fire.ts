/** The loop fire controller (W2 spec 3.4, 4.1, 4.2, 4.4; ADR-0086). One place that decides what a fire does before
 *  and after the worker: observe mode, the daily cap, the gate, the `loop_runs` row, the quiet counter, the
 *  denials line. Pure of Telegram: it returns the text to send, the caller sends it. `preFire` never throws. */
import { basename } from "node:path";
import type { NeoConfig } from "../config";
import { READONLY_DENY } from "./goal";
import type { DecisionRow, Ledger, LoopRunEnd, NewLoopRun } from "./ledger";
import { decisionEvidence, evidenceFingerprint, evidenceFolder, gateSection, runGate } from "./loop-gate";
import type { LoopsCfg } from "./loop-cfg";
import type { LoopOutcome } from "./loop-runner";
import { isScriptOnly, type FireHow, type FireMode, type GateMark, type LoopRunOutcome } from "./loop-types";
import type { LoopDef } from "./loops";
import { raise } from "./attention";
import { MEMORY_TIDY_REQUEST_KEY } from "./producers/engine";
import type { runCommand } from "./run-command";
import type { LoopStateStore } from "./scheduler";
import { totalTokens } from "./session-runner";

export { READONLY_DENY };

const DAY_MS = 86_400_000;
const PRUNE_EVERY = 50;
/** The detail a built-in sweep gate gives when its own daily cap is spent. */
const PAUSED_AT_CAP = "paused at the daily cap";
export const LOOP_OBSERVING = "loop_observing";

export const OBSERVE_NOTE =
  "[Neo · observe mode] This loop has not been approved to act. You are read-only this time: no edits, no shell. " +
  "Investigate, then write as your reply exactly what you would change and why (files, commands, expected result). " +
  "The operator reads it and decides whether this loop may act.";

export interface FireStore extends LoopStateStore {
  startLoopRun(r: NewLoopRun): number;
  endLoopRun(id: number, end: LoopRunEnd): void;
  loopDaySpend(name: string, dayStart: number): { fires: number; tokens: number };
  getObserve(name: string): boolean | undefined;
  setObserve(name: string, on: boolean): void;
  quietRuns(name: string): number;
  setQuietRuns(name: string, n: number): void;
  noticeDay(name: string, kind: "cap" | "gate"): string | undefined;
  setNoticeDay(name: string, kind: "cap" | "gate", day: string): void;
  pruneLoopRuns?(before: number): number;
}

export interface FireDeps {
  loops: LoopsCfg;
  cfg?: NeoConfig;
  store?: FireStore;
  ledger?: Ledger;
  run?: typeof runCommand;
  now: () => number;
  shouldStop?: () => boolean;
  /** The OS sandbox check (ADR-0117); default `sandboxMissing`. */
  sandboxCheck?: () => string | undefined;
}

export type FirePlan =
  | { kind: "skip"; outcome: LoopOutcome; notice?: string; runId?: number }
  | { kind: "done"; outcome: LoopOutcome; report?: string; alert?: string; runId?: number }
  | { kind: "worker"; loop: LoopDef; observe: boolean; readOnly: boolean; runId?: number; decisions?: DecisionRow[]; evidence?: PendingEvidence; finishTidy?: (workerStarted: boolean) => void };

export interface FireEnd { outcome: LoopOutcome; delivered: boolean; deliveryFailed?: boolean; reminded?: string[] }

interface PendingEvidence { decisions?: DecisionRow[]; complete(reminded?: string[]): void; release(): void }
const activeEvidence = new WeakMap<Ledger, Set<string>>();

const evidenceKey = (loop: LoopDef): string => `loop-evidence:v1:${evidenceFingerprint([evidenceFolder(loop.folder), loop.name, loop.gate])}`;

function claimEvidence(
  loop: LoopDef, evidence: { fingerprint: string; policy: unknown }, d: FireDeps, decisions?: DecisionRow[],
): PendingEvidence | "unchanged" | "active" | "unavailable" {
  const ledger = d.ledger;
  if (!ledger) return "unavailable";
  const policy = evidenceFingerprint([
    loop.prompt, loop.goal, loop.bounds, loop.report, evidence.policy, d.loops.gateMaxOutputChars,
    d.cfg?.providers?.ownWork, d.cfg?.claudeAuth?.mode,
    d.cfg?.workers?.[loop.secretary ? "secretary" : "loop"], d.cfg?.workers?.judge, d.cfg?.secretaryStaleHours, d.cfg?.models, d.cfg?.briefs,
  ]);
  const key = evidenceKey(loop);
  if (activeEvidence.get(ledger)?.has(key)) return "active";
  const saved = ledger.getMeta(key)?.value as { policy?: string; fingerprint?: string; delivered?: string[] } | undefined;
  const decisionPrints = decisions && new Map(decisions.map((row) => [row.id, decisionEvidence(row)]));
  const delivered = new Set(saved?.policy === policy && Array.isArray(saved.delivered) ? saved.delivered : []);
  let remaining = decisions;
  if (decisionPrints && decisions) {
    // Drop closed or superseded fingerprints. On a recurring digest, start a new round only
    // after giving every actionable decision room in an earlier delivered batch.
    const current = new Set(decisionPrints.values());
    for (const print of delivered) if (!current.has(print)) delivered.delete(print);
    remaining = decisions.filter((r) => !delivered.has(decisionPrints.get(r.id)!));
    if (remaining.length === 0) {
      if (d.cfg?.quietHours?.onChangeOnly) return "unchanged";
      delivered.clear();
      remaining = decisions;
    }
  } else if (saved?.policy === policy && saved.fingerprint === evidence.fingerprint) return "unchanged";
  const active = activeEvidence.get(ledger) ?? new Set<string>();
  activeEvidence.set(ledger, active);
  active.add(key);
  let released = false;
  return {
    ...(remaining ? { decisions: remaining } : {}),
    complete(reminded) {
      if (decisionPrints) {
        if (!reminded?.length) return;
        for (const id of reminded) {
          const print = decisionPrints.get(id);
          if (print) delivered.add(print);
        }
        ledger.setMeta(key, { policy, delivered: [...delivered] }, d.now());
      } else {
        ledger.setMeta(key, { policy, fingerprint: evidence.fingerprint }, d.now());
      }
    },
    release: () => {
      if (released) return;
      released = true;
      active.delete(key);
    },
  };
}

const STORE_METHODS = [
  "startLoopRun", "endLoopRun", "loopDaySpend", "getObserve", "setObserve", "quietRuns", "setQuietRuns", "noticeDay", "setNoticeDay",
] as const;
const LEDGER_METHODS = ["transaction", "attentionRows", "attentionByKey", "insertAttention", "updateAttention", "setPin", "recordEvent"] as const;

function hasMethods(x: unknown, names: readonly string[]): boolean {
  if (!x || typeof x !== "object") return false;
  return names.every((n) => typeof (x as Record<string, unknown>)[n] === "function");
}
/** A store with the T4 loop-run methods, or undefined (a plain test store: no rows, no caps, no counter). */
export function asFireStore(x: unknown): FireStore | undefined {
  return hasMethods(x, STORE_METHODS) && hasMethods(x, ["getLastRun", "setLastRun", "isEnabled", "setEnabled"]) ? (x as FireStore) : undefined;
}
/** What `raise` and the loop events need, or undefined. */
export function asLedger(x: unknown): Ledger | undefined {
  return hasMethods(x, LEDGER_METHODS) ? (x as Ledger) : undefined;
}

/** Server-local YYYY-MM-DD (the cron clock). */
export { dayKey } from "./local-day";
import { dayKey } from "./local-day";
/** Server-local midnight of the day containing `at`. */
export { dayStart } from "./local-day";
import { dayStart } from "./local-day";
import { autonomousSandboxRefusal } from "./autonomous-sandbox";

export function effectiveObserve(loop: LoopDef, store?: FireStore): boolean {
  return store?.getObserve(loop.name) ?? loop.observe ?? false;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const project = (loop: LoopDef): string => basename(loop.folder);

function stopped(detail: string): LoopOutcome {
  return { met: false, iterations: 0, reason: "stopped", lastDetail: detail, spentUsd: 0 };
}

let startedRuns = 0;

/** Best-effort: a ledger fault never stops a fire. */
function guarded<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

function startRow(d: FireDeps, loop: LoopDef, how: FireHow, mode: FireMode, observe: boolean): number | undefined {
  const store = d.store;
  if (!store) return undefined;
  const at = d.now();
  const id = guarded(() => store.startLoopRun({ loop: loop.name, folder: loop.folder, how, mode, observe, startedAt: at, gate: "none" }));
  startedRuns++;
  if (startedRuns % PRUNE_EVERY === 0 && store.pruneLoopRuns) {
    guarded(() => store.pruneLoopRuns!(at - d.loops.runsKeepDays * DAY_MS));
  }
  return id;
}

function endRow(d: FireDeps, id: number | undefined, e: Omit<LoopRunEnd, "endedAt">): void {
  if (id === undefined || !d.store) return;
  guarded(() => d.store!.endLoopRun(id, { endedAt: d.now(), ...e }));
}

function event(d: FireDeps, kind: string, loop: LoopDef, data: Record<string, unknown>): void {
  const l = d.ledger;
  if (!l) return;
  guarded(() => l.recordEvent(kind, { folder: loop.folder, data: { loop: loop.name, ...data }, at: d.now() }));
}

/** At most one notice per local day per kind for a scheduled fire; a manual fire always gets it. */
function noticeDue(d: FireDeps, loop: LoopDef, how: FireHow, kind: "cap" | "gate"): boolean {
  if (how === "manual") return true;
  const store = d.store;
  const today = dayKey(d.now());
  if (store && store.noticeDay(loop.name, kind) === today) return false;
  if (store) store.setNoticeDay(loop.name, kind, today);
  return true;
}

function modeOf(loop: LoopDef): FireMode {
  if (!isScriptOnly(loop)) return "worker";
  return loop.gate?.kind === "builtin" ? "builtin" : "script";
}

/** The daily token cap of a loop: the lower of its definition's `bounds.dailyTokens` and `loops.dailyTokenCaps[name]`
 *  (plan P2 2.14). Undefined = no token cap. */
export function dailyTokenCap(loop: LoopDef, loops: Pick<LoopsCfg, "dailyTokenCaps">): number | undefined {
  const caps = [loop.bounds.dailyTokens, loops.dailyTokenCaps?.[loop.name]].filter((n): n is number => n !== undefined);
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

export function overCap(loop: LoopDef, tokenCap: number | undefined, spend: { fires: number; tokens: number }): boolean {
  const b = loop.bounds;
  return (b.dailyFires !== undefined && spend.fires >= b.dailyFires) || (tokenCap !== undefined && spend.tokens >= tokenCap);
}

export async function preFire(loop: LoopDef, how: FireHow, d: FireDeps): Promise<FirePlan> {
  try {
    return await plan(loop, how, d);
  } catch (e) {
    // Fail closed: nothing runs, and the message says why.
    return { kind: "skip", outcome: stopped(`fire controller: ${errMsg(e)}`), notice: `🔁 ${loop.name}: gate error — fire controller: ${errMsg(e)}` };
  }
}

async function plan(loop: LoopDef, how: FireHow, d: FireDeps): Promise<FirePlan> {
  const store = d.store;
  // An operator-requested tidy (the tap, the console button, `/memory tidy`) runs live even while the loop is in observe:
  // an observe worker has no propose tool and would do nothing. A scheduled fire with no request keeps observe.
  const request = loop.proposer === "memory-tidy"
    ? d.ledger?.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value as { project?: unknown } | undefined : undefined;
  const requested = typeof request?.project === "string";
  const observe = effectiveObserve(loop, store) && !requested;
  const mode = modeOf(loop);

  const tokenCap = dailyTokenCap(loop, d.loops);
  let tokenRemaining: number | undefined;
  if (how === "scheduled" && store && (loop.bounds.dailyFires !== undefined || tokenCap !== undefined)) {
    const spend = store.loopDaySpend(loop.name, dayStart(d.now()));
    if (overCap(loop, tokenCap, spend)) {
      const id = startRow(d, loop, how, mode, observe);
      endRow(d, id, { outcome: "capped", detail: "paused at the daily cap" });
      const due = noticeDue(d, loop, how, "cap");
      if (due) event(d, "loop_cap_paused", loop, { fires: spend.fires, tokens: spend.tokens });
      const notice = due
        ? `🔁 ${loop.name}: paused at its daily cap (${spend.fires} fires · ${spend.tokens} tokens) until tomorrow`
        : undefined;
      return { kind: "skip", outcome: stopped("paused at the daily cap"), ...(notice ? { notice } : {}), ...(id !== undefined ? { runId: id } : {}) };
    }
    if (tokenCap !== undefined) tokenRemaining = tokenCap - spend.tokens;
  }

  const runId = startRow(d, loop, how, mode, observe);
  const withId = runId !== undefined ? { runId } : {};
  // ADR-0117: with `sandbox.autonomous` on, a Claude worker fire never starts without the OS sandbox. Refused here, before
  // the gate and the worker, with a clear text; a scheduled fire says it at most once a day (the gate-error notice).
  const refusal = mode === "worker" && d.cfg?.providers?.ownWork !== "codex" ? autonomousSandboxRefusal(d.cfg?.sandbox, d.sandboxCheck) : undefined;
  if (refusal) {
    const notice = errorNotice(d, loop, how, refusal, refusal);
    endRow(d, runId, { outcome: "error", detail: refusal });
    return { kind: "skip", outcome: stopped(refusal), ...(notice ? { notice } : {}), ...withId };
  }
  if (how === "scheduled" && mode === "worker" && d.shouldStop?.()) {
    const detail = "background work held";
    endRow(d, runId, { outcome: "gated", detail });
    return { kind: "skip", outcome: stopped(detail), ...withId };
  }
  const gate = loop.gate;
  if (!gate) return { kind: "worker", loop: workerLoop(loop, observe, undefined, tokenRemaining), observe, readOnly: observe, ...withId };

  if (mode === "script" && observe && gate.kind === "command") {
    const report = `🔎 observe · would run: ${gate.command.join(" ")}`;
    endRow(d, runId, { outcome: "done", gate: "not_run", gateDetail: "observe: not run" });
    return { kind: "done", outcome: stopped("observe: not run"), report, ...withId };
  }

  if (how === "scheduled" && mode === "worker" && !observe && d.ledger &&
    gate.kind === "builtin" && (gate.name === "docs-changed" || gate.name === "open-decisions") &&
    activeEvidence.get(d.ledger)?.has(evidenceKey(loop))) {
    const detail = "evidence already being processed";
    endRow(d, runId, { outcome: "gated", gate: "skip", gateDetail: detail });
    return { kind: "skip", outcome: stopped(detail), ...withId };
  }
  const g = await runGate(loop, { observe, how }, { loops: d.loops, now: d.now, ...(d.cfg ? { cfg: d.cfg } : {}), ...(d.ledger ? { ledger: d.ledger } : {}), ...(d.run ? { run: d.run } : {}) });

  if (mode === "worker") {
    if (g.fire) {
      const worker = workerLoop(loop, observe, g.context, tokenRemaining);
      if (g.evidence && g.context && how === "scheduled" && worker.goal.kind === "judge") {
        worker.goal = { ...worker.goal, criteria: `${worker.goal.criteria}\n\n${gateSection(g.context)}` };
      }
      const evidence = how === "scheduled" && !observe && g.evidence ? claimEvidence(loop, g.evidence, d, loop.secretary ? g.decisions : undefined) : undefined;
      if (typeof evidence === "string") {
        const detail = evidence === "active" ? "evidence already being processed" :
          evidence === "unchanged" ? "evidence unchanged since last successful fire" : "evidence ledger unavailable";
        endRow(d, runId, { outcome: evidence === "unavailable" ? "gate-error" : "gated", gate: evidence === "unavailable" ? "error" : "skip", gateDetail: detail });
        return { kind: "skip", outcome: stopped(detail), ...withId };
      }
      endRow(d, runId, { outcome: "error", gate: "fire" }); // provisional; finishFire/failFire overwrite
      return { kind: "worker", loop: worker, observe, readOnly: observe, ...withId,
        ...(evidence ? { evidence } : {}), ...(g.decisions ? { decisions: evidence?.decisions ?? g.decisions } : {}),
        ...(g.finishTidy ? { finishTidy: g.finishTidy } : {}) };

    }
    if (g.error) {
      const notice = errorNotice(d, loop, how, `gate error — ${g.detail}`, g.detail);
      endRow(d, runId, { outcome: "gate-error", gate: "error", gateDetail: g.detail });
      return { kind: "skip", outcome: stopped(g.detail), ...(notice ? { notice } : {}), ...withId };
    }
    endRow(d, runId, { outcome: "gated", gate: "skip", gateDetail: g.detail });
    return { kind: "skip", outcome: stopped(g.detail), ...withId };
  }

  // script or built-in
  if (g.fire) {
    g.finishTidy?.(false);
    endRow(d, runId, { outcome: "done", gate: "fire", output: !!g.context });
    return { kind: "done", outcome: { ...stopped("done"), met: true }, ...(g.context ? { report: g.context } : {}), ...withId };
  }
  if (g.error) {
    const alert = errorNotice(d, loop, how, `script failed — ${g.detail}`, g.detail);
    endRow(d, runId, { outcome: "error", gate: "error", gateDetail: g.detail, detail: g.detail });
    return { kind: "done", outcome: stopped(g.detail), ...(alert ? { alert } : {}), ...withId };
  }
  endRow(d, runId, { outcome: "done", gate: "skip", gateDetail: g.detail });
  // A manual fire with nothing to do says why. A scheduled one stays quiet, except the sweep's cap pause,
  // which reaches the operator once a day.
  if (how === "manual") return { kind: "skip", outcome: stopped(g.detail), ...withId };
  if (g.detail.startsWith(PAUSED_AT_CAP) && noticeDue(d, loop, how, "cap")) {
    return { kind: "skip", outcome: stopped(g.detail), notice: `🔁 ${loop.name}: ${g.detail}`, ...withId };
  }
  return { kind: "done", outcome: stopped(g.detail), ...withId };
}

/** Records `loop_gate_error`; returns the line to send when one is due (once a local day when scheduled). */
function errorNotice(d: FireDeps, loop: LoopDef, how: FireHow, text: string, detail: string): string | undefined {
  const due = noticeDue(d, loop, how, "gate");
  if (due) event(d, "loop_gate_error", loop, { detail, how });
  return due ? `🔁 ${loop.name}: ${text}` : undefined;
}

function workerLoop(loop: LoopDef, observe: boolean, context: string | undefined, tokenRemaining?: number): LoopDef {
  const prompt = (observe ? `${OBSERVE_NOTE}\n\n` : "") + loop.prompt + (context ? `\n\n${gateSection(context)}` : "");
  const bounds = {
    ...loop.bounds,
    ...(observe ? { maxIterations: 1 } : {}),
    ...(tokenRemaining !== undefined ? { maxTokens: Math.min(tokenRemaining, loop.bounds.maxTokens ?? tokenRemaining) } : {}),
  };
  return { ...loop, prompt, bounds };
}

function denialsLine(loop: LoopDef, denials: Record<string, number>): string {
  const entries = Object.entries(denials).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const n = entries.reduce((s, [, c]) => s + c, 0);
  const parts = entries.map(([t, c]) => (c > 1 ? `${t} ×${c}` : t));
  return `#${project(loop)} loop ${loop.name}: ${n} actions were denied (${parts.join(", ")})`;
}

export function finishFire(
  loop: LoopDef, plan: Extract<FirePlan, { kind: "worker" }>, end: FireEnd, d: FireDeps,
): { alert?: string; denialsLine?: string } {
  const o = end.outcome;
  const processed = !end.deliveryFailed && (loop.secretary ? o.reason === "max-iterations" && end.delivered : o.met);
  if (processed) {
    guarded(() => d.ledger?.transaction(() => {
      if (end.reminded?.length) d.ledger!.noteDecisionsReminded(end.reminded, d.now());
      plan.evidence?.complete(end.reminded);
    }));
  }
  plan.evidence?.release();
  endRow(d, plan.runId, {
    outcome: o.reason as LoopRunOutcome, iterations: o.iterations, ...(o.tokens ? { tokens: o.tokens } : {}),
    costUsd: o.spentUsd, ...(o.denials ? { denials: o.denials } : {}), output: end.delivered,
  });
  const res: { alert?: string; denialsLine?: string } = {};

  const store = d.store;
  if (store) {
    guarded(() => {
      const quiet = !end.delivered && !o.met;
      const prev = store.quietRuns(loop.name);
      if (!quiet) { if (prev !== 0) store.setQuietRuns(loop.name, 0); return; }
      const n = prev + 1;
      const after = d.loops.quietAlertAfter;
      if (after > 0 && n >= after) {
        res.alert = `🔁 ${loop.name}: ${n} fires produced nothing and never met the goal (${totalTokens(o.tokens)} tokens). Check its prompt or turn it off: /loop ${loop.name} off`;
        event(d, "loop_quiet_alert", loop, { fires: n });
        store.setQuietRuns(loop.name, 0);
      } else store.setQuietRuns(loop.name, n);
    });
  }

  if (d.loops.reportDenials && o.denials && Object.values(o.denials).some((c) => c > 0)) res.denialsLine = denialsLine(loop, o.denials);

  if (plan.observe && d.ledger) {
    const ledger = d.ledger;
    guarded(() => raise(ledger, {
      project: project(loop), folder: loop.folder, source: "loop", kind: LOOP_OBSERVING, key: loop.name,
      title: `${loop.name} ran in observe mode`, severity: "normal", facts: { loop: loop.name },
    }, d.now()));
  }
  return res;
}

export function failFire(loop: LoopDef, plan: Extract<FirePlan, { kind: "worker" }>, err: unknown, d: FireDeps): void {
  plan.evidence?.release();
  endRow(d, plan.runId, { outcome: "error", detail: errMsg(err) });
  event(d, "loop_fire_error", loop, { detail: errMsg(err) });
}

export function setLoopObserve(
  d: { store: FireStore; ledger: Ledger; now: number }, loop: LoopDef, on: boolean, by: "operator",
): void {
  d.store.setObserve(loop.name, on);
  d.ledger.recordEvent(on ? "loop_observe_on" : "loop_observe_off", { folder: loop.folder, data: { loop: loop.name, by }, at: d.now });
  if (on) return;
  const row = d.ledger.attentionRows(project(loop), "loop").find((r) => r.kind === LOOP_OBSERVING && r.key === loop.name && r.resolvedAt === undefined);
  if (row) d.ledger.updateAttention(row.id, { resolvedAt: d.now });
}

import { isMonitorIncident } from "./incident-monitor-identity";
// The two incident built-in loop gates (WCCA W2 spec 3.14, 7.4, 7.5; ADR-0086), registered in loop-gate.ts.
//  - `incident-sweep`: picks the worst open incidents and queues one bug todo for each (zero tokens here; the
//    todo's worker does the fixing). It ships nothing: its todos are ordinary dispatches (ADR-0069/0081).
//  - `incident-actions`: keeps the operator's action items in step with the incident rows (silent).
// Both are engine rules: a fault is a gate error, a read that fails changes nothing (fail closed).
import { basename } from "node:path";
import type { NeoConfig } from "../config";
import { reconcileAll } from "./attention";
import { DEFAULT_INCIDENTS_CFG, DEFAULT_OBSERVABILITY_CFG, incidentSweepCfg } from "./diagnose-cfg";
import { sourceAllowed } from "./incident-sources";
import {
  OPEN_INCIDENT_TODO, incidentBrief, incidentDrafts, selectForSweep,
  type IncidentFacts, type IncidentRow, type SweepTodoFacts,
} from "./incidents";
import type { Ledger } from "./ledger";
import type { BuiltinGate, BuiltinGateArgs } from "./loop-gate";
import { dayStart } from "./local-day";
import { resolveProject } from "./project-folder";
import { bugFor, DEFAULT_VERIFY_CFG, verifyModeFor } from "./verify-cfg";

/** A fixed fact, not a knob: the most rows one pass reads. */
const ROW_LIMIT = 10_000;
const LIVE_STATES: IncidentRow["state"][] = ["open", "fix_verified", "deployed", "observed"];

const TODO_NOT_READY = "the todo queue is not ready";
const PAUSED_DETAIL = "paused at the daily cap";
const RECONCILED: { fire: false; detail: string } = { fire: false, detail: "reconciled" };

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const gateError = (detail: string) => ({ fire: false as const, error: true as const, detail });

/** The full ledger, or undefined when the call holds only the narrow decisions view. */
function incidentLedger(d: BuiltinGateArgs): Ledger | undefined {
  const l = d.ledger as Partial<Ledger> | undefined;
  return l && typeof l.listIncidents === "function" && typeof l.todosForIncident === "function" ? (l as Ledger) : undefined;
}

/** What the selection needs to know about an incident's linked todos. */
function sweepFacts(ledger: Ledger, id: number): SweepTodoFacts {
  const todos = ledger.todosForIncident(id);
  const endedOf = (status: string): number | undefined => {
    for (let i = todos.length - 1; i >= 0; i--) if (todos[i]!.status === status) return todos[i]!.endedAt;
    return undefined;
  };
  const f: SweepTodoFacts = { open: todos.some((t) => OPEN_INCIDENT_TODO.has(t.status)) };
  const failed = endedOf("failed");
  const cancelled = endedOf("cancelled");
  if (failed !== undefined) f.lastFailedAt = failed;
  if (cancelled !== undefined) f.cancelledAt = cancelled;
  return f;
}

export const incidentSweepGate: BuiltinGate = async (loop, ctx, d) => {
  try {
    const cfg = d.cfg;
    const ledger = incidentLedger(d);
    if (!cfg || !ledger) return gateError("built-in gate not available: incident-sweep");
    const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
    if (!inc.enabled) return { fire: false, detail: "incidents are off" };
    const project = basename(loop.folder);
    const verify = cfg.verify ?? DEFAULT_VERIFY_CFG;
    // 1. The sweep needs the bug flow, which needs verification on.
    if (verifyModeFor(verify, project) === "off" || !bugFor(verify, project)) {
      return gateError(`the sweep needs verify mode observe or enforce and the bug flow for ${project}`);
    }
    const now = (d.now ?? Date.now)();
    const sweep = incidentSweepCfg(inc, project);
    // 2. The daily cap.
    const room = sweep.maxTodosPerDay - ledger.incidentTodosMadeSince(project, dayStart(now));
    if (room <= 0) return { fire: false, detail: PAUSED_DETAIL };
    // 3. Selection.
    const rows = ledger.listIncidents({ project, states: ["open"], limit: ROW_LIMIT }).filter(row => !isMonitorIncident(row));
    const facts = new Map<number, SweepTodoFacts>(rows.map((r) => [r.id, sweepFacts(ledger, r.id)]));
    const picked = selectForSweep(rows, facts, sweep, room, now);
    if (picked.length === 0) return { fire: false, detail: "no incident to queue" };
    // 4. Observe: list, write nothing.
    const labels = picked.map((r) => `#${r.id} ${r.title}`);
    if (ctx.observe) return { fire: true, context: `🔎 observe · would queue bug todos for: ${labels.join(", ")}` };
    // 5. Live.
    const launcher = d.todo?.launcher();
    if (!d.todo || !launcher) return gateError(TODO_NOT_READY);
    const lines: string[] = [];
    for (const row of picked) {
      try {
        const cause = d.trace?.root({ origin: "loop", title: `incident #${row.id}`, project, folder: loop.folder });
        const before = ledger.todosForIncident(row.id).length;
        const reply = await d.todo.submit(
          {
            project: loop.folder, brief: incidentBrief(row), workClass: "background", workKind: "bug",
            engineSize: sweep.size, incidentId: row.id, ...(cause ? { cause } : {}),
          },
          launcher.deps, launcher.replyChat,
        );
        // Only a todo that was really made is an attempt: a held or refused submit made none.
        if (ledger.todosForIncident(row.id).length > before) ledger.updateIncident(row.id, { sweepAttempts: row.sweepAttempts + 1 }, now);
        lines.push(`#${row.id} → ${reply.split("\n")[0]!.trim()}`);
      } catch (e) {
        lines.push(`#${row.id} → failed: ${errMsg(e)}`);
      }
    }
    return { fire: true, context: lines.join("\n") };
  } catch (e) {
    return gateError(`incident-sweep: ${errMsg(e)}`);
  }
};

/** Facts for `incidentDrafts`: a todo count per row. A read that throws makes the caller reconcile with "error". */
function actionFacts(ledger: Ledger, rows: IncidentRow[]): Map<number, IncidentFacts & { linkedTodos: number }> {
  const out = new Map<number, IncidentFacts & { linkedTodos: number }>();
  for (const r of rows) {
    const todos = ledger.todosForIncident(r.id);
    // A cancelled todo counts as none (spec 7.5).
    out.set(r.id, { openTodo: todos.some((t) => OPEN_INCIDENT_TODO.has(t.status)), linkedTodos: todos.filter((t) => t.status !== "cancelled").length });
  }
  return out;
}

function refusedSources(cfg: NeoConfig, loopFolder: string): Array<{ project: string; folder: string; key: string; why: string }> {
  const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
  const prod = (cfg.observability ?? DEFAULT_OBSERVABILITY_CFG).prodTelemetry;
  const out: Array<{ project: string; folder: string; key: string; why: string }> = [];
  for (const s of inc.sources) {
    const allowed = sourceAllowed(s, prod);
    if (allowed.ok) continue;
    const engine = s.kind === "engine-faults";
    const project = engine ? basename(loopFolder) : s.project;
    const folder = engine ? loopFolder : resolveProject(s.project, cfg.workRoot) ?? loopFolder;
    out.push({ project, folder, key: `source:${project}:${s.kind}`, why: allowed.why });
  }
  return out;
}

export const incidentActionsGate: BuiltinGate = (loop, ctx, d) => {
  try {
    const cfg = d.cfg;
    const ledger = incidentLedger(d);
    if (!cfg || !ledger) return gateError("built-in gate not available: incident-actions");
    const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
    if (!inc.enabled) return { fire: false, detail: "incidents are off" };
    const now = (d.now ?? Date.now)();
    let drafts: ReturnType<typeof incidentDrafts> | "error";
    try {
      const rows = ledger.listIncidents({ states: LIVE_STATES, limit: ROW_LIMIT }).filter(row => !isMonitorIncident(row));
      drafts = incidentDrafts(rows, actionFacts(ledger, rows), refusedSources(cfg, loop.folder), inc, now);
    } catch {
      drafts = "error"; // a read failed: reconcileAll changes nothing
    }
    // Observe mode writes nothing (loops spec): the reconcile is skipped.
    if (ctx.observe) return { fire: false, detail: drafts === "error" ? "observe: could not read" : `observe: ${drafts.length} action item(s) would be open` };
    reconcileAll(ledger, "incident", drafts, now);
    return RECONCILED;
  } catch (e) {
    return gateError(`incident-actions: ${errMsg(e)}`);
  }
};

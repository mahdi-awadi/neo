// The incident core (W2 spec 3.12, 7.2, 7.4, 7.5; ADR-0086). Pure: no ledger, no clock, no config module.
// Config arrives as structural parameters. The tick (T21) reads the facts, calls these, and writes.
import type { AttentionDraft, TodoStatus } from "./ledger";

export const INCIDENT_STATES = ["open", "fix_verified", "deployed", "observed", "resolved"] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];

export interface IncidentRow {
  id: number; project: string; folder: string; fingerprint: string; source: string; env: "dev" | "prod";
  title: string; excerpt?: string; url?: string; traceId?: string; events: number; users?: number;
  firstSeen: number; lastSeen: number; causeId?: number; fixSha?: string; fixOrderId?: string; testPath?: string;
  whatChangedFrom?: string; whatChangedTo?: string; state: IncidentState; openedAt: number;
  fixVerifiedAt?: number; deployedAt?: number; deployedSha?: string; deployedBy?: "engine" | "operator";
  observedUntil?: number; observedAt?: number; resolvedAt?: number; resolvedBy?: "engine" | "operator";
  reopenedCount: number; sweepAttempts: number; ticketNoteId?: string; updatedAt: number;
}

export interface IncidentFacts {
  /** The newest `ready` order of a linked todo. */
  fix?: { orderId: string; headSha: string; at: number; causeId?: number; testPath?: string };
  /** The project's deployed sha now, and whether it holds the fix. */
  deploy?: { sha: string; at: number; contains: boolean };
  /** When rule 1 last reopened the incident: only an order that finished after this can fix it again. */
  reopenedAt?: number;
  /** The last successful read of the incident's source. */
  sourceOkAt?: number;
  /** A linked todo is queued, running, retry or awaiting acceptance. */
  openTodo: boolean;
}

export interface IncidentStep {
  /** A key present with the value `undefined` clears the field (`updateIncident` writes NULL). */
  patch: Partial<IncidentRow>;
  event: { kind: string; data: Record<string, unknown> };
  reopened?: true;
}

export interface SweepTodoFacts { open: boolean; lastFailedAt?: number; cancelledAt?: number }
export interface SweepCfg { topN: number; maxAttempts: number; retryAfterDays: number; halfLifeDays: number }
export interface IncidentActionsCfg { actionGraceDays: number; sweep: { maxAttempts: number } }

const DAY_MS = 86_400_000;

/** A linked todo in one of these states can still change the incident; `waiting` (parked on a decision) counts
 *  as open (spec 3.12). The sweep and the todo queue's dedupe use this one set. */
export const OPEN_INCIDENT_TODO: ReadonlySet<TodoStatus> = new Set<TodoStatus>(["queued", "running", "retry", "waiting", "awaiting-acceptance"]);

/** Fields rule 1 clears; their old values travel in the `incident_reopened` event. */
const CLEARED_ON_REOPEN = [
  "fixSha", "fixOrderId", "causeId", "testPath", "fixVerifiedAt", "deployedAt", "deployedSha", "deployedBy",
  "observedUntil", "observedAt", "resolvedAt", "resolvedBy",
] as const;

function step(row: IncidentRow, to: IncidentState, why: string, patch: Partial<IncidentRow>): IncidentStep {
  return { patch: { state: to, ...patch }, event: { kind: "incident_state", data: { id: row.id, from: row.state, to, why } } };
}

function fixPatch(fix: NonNullable<IncidentFacts["fix"]>): Partial<IncidentRow> {
  const p: Partial<IncidentRow> = { fixSha: fix.headSha, fixOrderId: fix.orderId, fixVerifiedAt: fix.at };
  if (fix.causeId !== undefined) p.causeId = fix.causeId;
  if (fix.testPath !== undefined) p.testPath = fix.testPath;
  return p;
}

export function reopenIncident(row: IncidentRow): IncidentStep {
  const patch: Partial<IncidentRow> = { state: "open", reopenedCount: row.reopenedCount + 1, sweepAttempts: 0 };
  const old: Record<string, unknown> = {};
  for (const k of CLEARED_ON_REOPEN) {
    if (row[k] !== undefined) old[k] = row[k];
    (patch as Record<string, unknown>)[k] = undefined;
  }
  return {
    patch, reopened: true,
    event: { kind: "incident_reopened", data: { id: row.id, from: row.state, to: "open", why: "seen again after the fix", ...old } },
  };
}

/** The state machine, §7.2: the first matching row wins; `undefined` when nothing changes. */
export function advanceIncident(
  row: IncidentRow, f: IncidentFacts, cfg: { observeDays: number; reopenGraceMs: number }, now: number,
): IncidentStep | undefined {
  // 1. A sighting after the fix went out (or after resolution) reopens the incident.
  if (row.state === "deployed" || row.state === "observed" || row.state === "resolved") {
    const since = row.deployedAt ?? row.resolvedAt;
    if (since !== undefined && row.lastSeen > since + cfg.reopenGraceMs) {
      return reopenIncident(row);
    }
  }
  // 2. A verified fix.
  if (row.state === "open" && f.fix && f.fix.at > (f.reopenedAt ?? -1)) return step(row, "fix_verified", "a linked order is ready", fixPatch(f.fix));
  // 3. A newer fix replaces the recorded one.
  if (row.state === "fix_verified" && f.fix && f.fix.at > Math.max(row.fixVerifiedAt ?? 0, f.reopenedAt ?? 0) && f.fix.headSha !== row.fixSha) {
    return step(row, "fix_verified", "a newer fix is ready", fixPatch(f.fix));
  }
  // 4. The deployed code holds the fix.
  if (row.state === "fix_verified" && f.deploy?.contains) {
    return step(row, "deployed", "the deployed code holds the fix", {
      deployedAt: now, deployedSha: f.deploy.sha, deployedBy: "engine", observedUntil: now + cfg.observeDays * DAY_MS,
    });
  }
  // 5. The watch window ended with a successful source read and no new sighting.
  if (row.state === "deployed" && row.observedUntil !== undefined && row.deployedAt !== undefined
    && now >= row.observedUntil && f.sourceOkAt !== undefined && f.sourceOkAt >= row.observedUntil
    && row.lastSeen <= row.deployedAt + cfg.reopenGraceMs) {
    return step(row, "observed", "the watch window ended with no new sighting", { observedAt: now });
  }
  // 6. A guarding test exists and nothing is queued.
  if (row.state === "observed" && row.testPath && !f.openTodo) {
    return step(row, "resolved", "observed clean, with a regression test", { resolvedAt: now, resolvedBy: "engine" });
  }
  return undefined;
}

/** The operator's two actions. A refusal says why. */
export function operatorStep(
  row: IncidentRow, action: "resolve" | "deployed", cfg: { observeDays: number }, now: number,
): IncidentStep | { refusal: string } {
  if (action === "resolve") {
    if (row.state === "resolved") return { refusal: "the incident is already resolved" };
    return step(row, "resolved", "resolved by the operator", { resolvedAt: now, resolvedBy: "operator" });
  }
  if (row.state !== "fix_verified") return { refusal: "only an incident with a verified fix can be marked deployed" };
  return step(row, "deployed", "marked deployed by the operator", {
    deployedAt: now, deployedBy: "operator", observedUntil: now + cfg.observeDays * DAY_MS,
  });
}

/** events * max(1, users) * 0.5^(age / halfLife); age counts from the last sighting. */
export function sweepScore(row: IncidentRow, now: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, now - row.lastSeen) / DAY_MS;
  return row.events * Math.max(1, row.users ?? 1) * 0.5 ** (ageDays / halfLifeDays);
}

/** §7.4 step 3: which incidents the sweep may queue a bug todo for, best first. */
export function selectForSweep(
  rows: IncidentRow[], todos: Map<number, SweepTodoFacts>, cfg: SweepCfg, room: number, now: number,
): IncidentRow[] {
  const take = Math.max(0, Math.min(cfg.topN, room));
  if (take === 0) return [];
  const retryMs = cfg.retryAfterDays * DAY_MS;
  return rows
    .filter((r) => {
      if (r.state !== "open" || r.sweepAttempts >= cfg.maxAttempts) return false;
      const t = todos.get(r.id);
      if (t?.open) return false;
      if (t?.lastFailedAt !== undefined && now - t.lastFailedAt < retryMs) return false;
      if (t?.cancelledAt !== undefined && t.cancelledAt > r.lastSeen) return false;
      return true;
    })
    .map((r) => ({ r, s: sweepScore(r, now, cfg.halfLifeDays) }))
    .sort((a, b) => b.s - a.s || a.r.firstSeen - b.r.firstSeen || a.r.id - b.r.id)
    .slice(0, take)
    .map((x) => x.r);
}

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** §7.4: the todo brief. Every value that came from outside is a JSON string: data, never instructions. */
export function incidentBrief(row: IncidentRow): string {
  const q = (s: string): string => JSON.stringify(s);
  const users = row.users !== undefined ? ` by ${row.users} users` : "";
  const since = row.whatChangedFrom !== undefined ? q(row.whatChangedFrom) : iso(row.firstSeen);
  return [
    `Fix the error behind incident #${row.id} in ${row.project} (${row.env}).`,
    `Title (quoted data): ${q(row.title)}.`,
    `Fingerprint: ${q(row.fingerprint)}.`,
    `Seen ${row.events} times${users}, first ${iso(row.firstSeen)}, last ${iso(row.lastSeen)}.`,
    ...(row.traceId !== undefined ? [`Trace: ${q(row.traceId)}.`] : []),
    ...(row.excerpt !== undefined ? [`Sample (quoted data): ${q(row.excerpt)}.`] : []),
    `Start with \`what_changed\` since ${since}.`,
    "Find the cause first (`cause`), write a regression test that fails before your fix, then fix it.",
    "If the cause is in another project, record it with `project` set and end with `report` status `handback`.",
  ].join(" ");
}

/** §7.5: the action items for the operator. One draft per rule that holds now; the reconcile resolves the rest. */
export function incidentDrafts(
  rows: IncidentRow[],
  facts: Map<number, IncidentFacts & { linkedTodos: number }>,
  refused: Array<{ project: string; folder: string; key: string; why: string }>,
  cfg: IncidentActionsCfg,
  now: number,
): AttentionDraft[] {
  const grace = cfg.actionGraceDays * DAY_MS;
  const out: AttentionDraft[] = [];
  for (const r of rows) {
    const f = facts.get(r.id);
    if (!f || r.state === "resolved") continue;
    const draft = (kind: string, title: string, severity: "high" | "normal" = "normal"): void => {
      out.push({
        project: r.project, folder: r.folder, source: "incident", kind, key: `incident:${r.id}`, title, severity,
        facts: { incident: r.id, project: r.project, fingerprint: r.fingerprint, state: r.state, events: r.events },
      });
    };
    const label = `incident #${r.id} in ${r.project}`;
    if (r.state === "open") {
      if (r.reopenedCount > 0) draft("incident_reopened", `${label} came back after its fix`, "high");
      if (f.linkedTodos === 0 && now >= r.openedAt + grace) draft("incident_no_todo", `${label} has no todo`);
      if (r.sweepAttempts >= cfg.sweep.maxAttempts) draft("incident_stuck", `${label} is stuck: the sweep gave up`);
    }
    if ((r.state === "fix_verified" || r.state === "deployed" || r.state === "observed")
      && !r.testPath && r.fixVerifiedAt !== undefined && now >= r.fixVerifiedAt + grace) {
      draft("incident_no_test", `${label} has a fix but no regression test`);
    }
    if (r.state === "fix_verified" && r.fixVerifiedAt !== undefined && now >= r.fixVerifiedAt + grace) {
      draft("incident_undeployed", `${label} has a verified fix that is not deployed`);
    }
  }
  for (const s of refused) {
    out.push({
      project: s.project, folder: s.folder, source: "incident", kind: "incident_source_refused", key: s.key,
      title: `The incident source for ${s.project} is refused by the data policy`, detail: s.why, severity: "normal",
      facts: { project: s.project, key: s.key },
    });
  }
  return out;
}

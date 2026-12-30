// Process only current evidence admitted by the operator's monitor. All incident writes
// and checkpoints share the ledger transaction. The wizard consumes a separate episode binding.
import { z } from "zod";
import { schemaHash } from "./connections";
import { dayStart } from "./local-day";
import { DEFAULT_INCIDENT_SWEEP_CFG } from "./diagnose-cfg";
import { MONITOR_INCIDENT_PREFIX, MONITOR_INCIDENT_SOURCE, monitorIncidentRef } from "./incident-monitor-identity";
import { OPEN_INCIDENT_TODO, reopenIncident, selectForSweep } from "./incidents";
import type { Ledger } from "./ledger";
import { incidentMonitorSignal, incidentSeverity, monitorHash, monitorLimit, type MonitorPin, type MonitorScope } from "./service-monitor-scope";
import { measuredAt } from "./service-monitor-fact";
import { serviceIncidentGraph } from "./service-monitor-graph";
import type { MonitorRecord } from "./service-monitor-state";
import { commit } from "./service-shapes";

const positive = z.number().int().positive();
const episodeSchema = monitorIncidentRef.extend({
  fingerprint: z.string().regex(/^service-monitor:v1:[a-f0-9]{64}$/),
  project: z.string().max(128), folder: z.string().max(1024), checkout: monitorHash,
  environment: z.enum(["dev", "prod"]), baseSha: commit,
  signal: incidentMonitorSignal, severity: incidentSeverity, resource: monitorHash, contract: monitorHash.optional(),
  pin: monitorHash, grantRevision: positive, failureAt: positive, observation: monitorHash,
  failurePin: monitorHash, failureGrantRevision: positive, failureRevision: commit,
  startedAt: positive, status: z.enum(["active", "cleared"]), clearedAt: positive.optional(),
  manifest: z.string().min(2).max(1024),
  wizardId: z.uuidv4().optional(), planId: positive.optional(), todoId: positive.optional(),
}).refine(value =>
  (value.status === "cleared") === (value.clearedAt !== undefined) &&
  value.startedAt <= value.failureAt && (value.clearedAt === undefined || value.clearedAt > value.failureAt) &&
  (!value.planId || !!value.wizardId) && (!value.todoId || !!value.planId));
export type MonitorEpisode = z.infer<typeof episodeSchema>;
type Signal = MonitorEpisode["signal"];
type Severity = MonitorEpisode["severity"];
const severityRank = { critical: 0, high: 1, normal: 2, low: 3 } as const;

const manifestKey = "incident-monitor:manifest:v1";
const manifestPath = z.string().min(2).max(1024);
export const monitorManifest = (ledger: Ledger) => manifestPath.safeParse(ledger.getMeta(manifestKey, { strict: true })?.value).data;

const episodeKey = (id: number) => "incident-monitor:episode:" + id;
export function readMonitorEpisode(ledger: Ledger, id: number): MonitorEpisode | undefined {
  try {
    const row = ledger.incidentById(id);
    if (!row || row.source !== MONITOR_INCIDENT_SOURCE) return;
    const value = episodeSchema.safeParse(ledger.getMeta(episodeKey(id), { strict: true })?.value).data;
    if (value?.id === id && value.fingerprint === row.fingerprint && value.folder === row.folder &&
        value.project === row.project && value.environment === row.env && row.lastSeen === value.failureAt) return value;
  } catch { return undefined; }
}

export function saveMonitorEpisode(ledger: Ledger, episode: MonitorEpisode, at: number) {
  ledger.setMeta(episodeKey(episode.id), episodeSchema.parse(episode), at);
}

function subject(pin: MonitorPin) {
  const { target } = pin.plan;
  switch (target.service) {
    case "operations": return { signal: target.signal, resource: target.resource, contract: target.signal === "behavior" ? target.contract : undefined };
    case "loki": return { signal: "http5xx", resource: [target.resource, target.runId, target.repository, target.number] } as const;
    case "docker": return { signal: "lastSeen", resource: target.resource } as const;
    case "postgres": case "redis": case "clickhouse": return { signal: "connections", resource: target.resource } as const;
    case "temporal": return { signal: "overdue", resource: [target.namespace, target.workflowId, target.runId, target.activityId] } as const;
  }
}

function identity(pin: MonitorPin, signal: Signal, resource: unknown, contract?: string) {
  const { project, checkout, root: folder } = pin.scope;
  const environment = pin.scope.environment === "production" ? "prod" : "dev";
  const { provider, account, endpoint } = pin.plan.connection;
  const digest = schemaHash([provider, account, endpoint, resource]);
  const fingerprint = MONITOR_INCIDENT_PREFIX + schemaHash([project, checkout, environment, digest, signal, contract ?? null]);
  return { fingerprint, project, checkout, folder, environment: environment as "dev" | "prod", signal,
    resource: digest, contract, baseSha: pin.scope.revision, grantRevision: pin.grantRevision, pin: pin.ref };
}
export function behaviorSubject(pin: MonitorPin) {
  const target = pin.plan.target;
  if (target.service !== "operations" || target.signal !== "behavior" || pin.scope.environment === "staging") return;
  return identity(pin, target.signal, target.resource, target.contract);
}
type Subject = ReturnType<typeof identity>;
type Check = { failed: boolean; measured: number; digest: string; refs: string[] };
type Candidate = { pin: MonitorPin; subject: Subject; check?: Check };

function metricCheck(pin: MonitorPin, record: MonitorRecord | undefined): Check | undefined {
  const fact = record?.fact;
  if (!fact || fact.source !== "read" || !record.monitor.grantUntil || record.monitor.delivery || fact.revision !== pin.scope.revision ||
      fact.environment !== pin.scope.environment || record.monitor.checkout !== pin.scope.checkout) return;
  const signal = subject(pin)?.signal;
  // A Loki 5xx vector or non-overdue Temporal run cannot assert recovered user behavior.
  if (!signal || fact.signal !== signal || !(fact.state === "failed" || fact.state === "healthy" ||
      fact.state === "manual" && (signal === "connections" || signal === "lastSeen"))) return;
  return { failed: fact.state === "failed", measured: measuredAt(fact), digest: record.digest, refs: [record.digest] };
}

function candidates(scope: MonitorScope, evidence: ReadonlyMap<string, MonitorRecord>): Candidate[] {
  const policy = scope.settings.incidents;
  if (!policy) return [];
  const all = scope.groups.flatMap(group => {
    if (group.scope.environment === "staging" || group.scope.environment === "production" && policy.prodTelemetry !== "redacted") return [];
    const graph = group.scope.correlate ? serviceIncidentGraph(group.pins, evidence) : undefined;
    const graphPins = new Set(graph?.nodes.map(node => node.pin));
    return group.pins.flatMap((pin): Candidate[] => {
      const match = subject(pin);
      if (!match || pin.mode === "event") return [];
      if (graph && graphPins.has(pin.ref)) {
        if (pin.task !== "api") return [];
        const record = evidence.get(pin.ref);
        const refs = graph.nodes.flatMap(node => node.digest ? [node.digest] : []);
        return [{ pin, subject: identity(pin, "correlated", match.resource),
          ...(graph.state === "correlated" && record && refs.length === 5 &&
            graph.nodes.every(node => !!evidence.get(node.pin)?.monitor.grantUntil) && { check: {
            failed: true, measured: measuredAt(record.fact), digest: record.digest, refs,
          } }) }];
      }
      return [{ pin, subject: identity(pin, match.signal, match.resource, "contract" in match ? match.contract : undefined),
        check: metricCheck(pin, evidence.get(pin.ref)) }];
    });
  });
  const counts = new Map<string, number>();
  for (const candidate of all) counts.set(candidate.subject.fingerprint, (counts.get(candidate.subject.fingerprint) ?? 0) + 1);
  // A second alias for the same subject can never cast a second vote or hide a disagreement.
  return all.filter(candidate => counts.get(candidate.subject.fingerprint) === 1);
}

const checkpointKey = "incident-monitor:streak:v1";
const checkpoint = z.strictObject({
  fingerprint: episodeSchema.shape.fingerprint, pin: monitorHash, measured: positive, count: positive.max(8), startedAt: positive,
});
const checkpoints = z.array(checkpoint).max(monitorLimit)
  .refine(rows => new Set(rows.map(row => row.fingerprint)).size === rows.length);
function loadCheckpoints(ledger: Ledger) {
  const metadata = ledger.getMeta(checkpointKey, { strict: true });
  return new Map((metadata ? checkpoints.parse(metadata.value) : []).map(row => [row.fingerprint, row]));
}

function incidentSeverityFor(policy: NonNullable<MonitorScope["settings"]["incidents"]>, signal: Signal): Severity {
  return policy.severity[signal] ?? (signal === "criticalVulnerabilities" ? "critical" :
    signal === "behavior" || signal === "correlated" || signal === "containerHealth" ? "high" : "normal");
}

export function advanceMonitorIncidents(ledger: Ledger, scope: MonitorScope, manifest: string,
  evidence: ReadonlyMap<string, MonitorRecord>, at: number) {
  const policy = scope.settings.incidents;
  if (!policy || !scope.admitted()) return;
  if (monitorManifest(ledger) !== manifest) ledger.setMeta(manifestKey, manifestPath.parse(manifest), at);
  const previous = loadCheckpoints(ledger);
  const next: z.infer<typeof checkpoint>[] = [];
  for (const { pin, subject, check } of candidates(scope, evidence)) {
    const old = previous.get(subject.fingerprint);
    if (!check || !scope.admitted(pin.scope)) {
      if (old && old.pin === pin.ref && at - old.measured <= (pin.intervalMs ?? 0) + pin.scope.freshMs) next.push(old);
      continue;
    }
    const row = ledger.incidentByFingerprint(subject.project, subject.fingerprint);
    const episode = row && readMonitorEpisode(ledger, row.id);
    if (old && check.measured <= old.measured) {
      next.push(old);
      // The service store rejects a conflicting sample at the same producer time. Refresh the
      // exact read digest for admission without adding a measurement or publishing a transition.
      if (episode?.status === "active" && check.failed && check.measured === episode.failureAt &&
          pin.ref === episode.failurePin && check.digest !== episode.observation)
        saveMonitorEpisode(ledger, { ...episode, observation: check.digest }, at);
      continue;
    }
    // A row without its exact typed metadata might be a collision or corrupt. It must not be repaired from telemetry.
    if (row && !episode) continue;
    if (episode && check.measured <= (episode.clearedAt ?? episode.failureAt)) continue;
    if (!check.failed) {
      if (episode?.status === "active") {
        saveMonitorEpisode(ledger, { ...episode, status: "cleared", clearedAt: check.measured }, at);
        recordChange(ledger, episode, "cleared", check, at);
      }
      continue;
    }
    const continuous = old && old.pin === pin.ref && check.measured - old.measured <= (pin.intervalMs ?? 0) + pin.scope.freshMs;
    const count = continuous ? Math.min(old.count + 1, policy.confirmations) : 1;
    const startedAt = continuous ? old.startedAt : check.measured;
    next.push({ fingerprint: subject.fingerprint, pin: pin.ref, measured: check.measured, count, startedAt });
    if (count < policy.confirmations) continue;
    const { row: incident } = ledger.upsertMonitorIncident({
      project: subject.project, folder: subject.folder, env: subject.environment, fingerprint: subject.fingerprint,
      source: MONITOR_INCIDENT_SOURCE, title: subject.signal, count, firstSeen: startedAt, lastSeen: check.measured,
    }, at);
    const repeat = episode?.status === "active";
    const failed = { failureAt: check.measured, observation: check.digest, failurePin: pin.ref,
      failureGrantRevision: pin.grantRevision, failureRevision: pin.scope.revision };
    const nextEpisode: MonitorEpisode = repeat ? { ...episode, ...failed } : {
      ...subject, id: incident.id, episode: schemaHash([subject.fingerprint, startedAt, check.digest]),
      severity: incidentSeverityFor(policy, subject.signal), status: "active", startedAt,
      ...failed, manifest,
    };
    if (episode?.status === "cleared") {
      const { patch } = reopenIncident(incident);
      ledger.updateIncident(incident.id, { ...patch, openedAt: at }, at);
    }
    saveMonitorEpisode(ledger, nextEpisode, at);
    if (!repeat) recordChange(ledger, nextEpisode, episode ? "recurred" : "opened", check, at);
  }
  if (schemaHash([...previous.values()]) !== schemaHash(next)) ledger.setMeta(checkpointKey, checkpoints.parse(next), at);
}

function recordChange(ledger: Ledger, episode: MonitorEpisode, change: "opened" | "cleared" | "recurred", check: Check, at: number) {
  ledger.recordEvent("monitor-incident", { folder: episode.folder, at, data: {
    id: episode.id, episode: episode.episode, change, signal: episode.signal, environment: episode.environment, proofs: check.refs,
  } });
}

export function reportMonitorIncidents(ledger: Ledger, scope: MonitorScope, evidence: ReadonlyMap<string, MonitorRecord>, at: number) {
  const policy = scope.settings.incidents;
  if (!policy) return [];
  const found = candidates(scope, evidence).flatMap(({ subject, pin, check }) => {
    const row = ledger.incidentByFingerprint(subject.project, subject.fingerprint);
    const episode = row && readMonitorEpisode(ledger, row.id);
    if (!row || !episode) return [];
    const todos = ledger.todosForIncident(episode.id);
    const current = check?.failed && check.digest === episode.observation && pin.ref === episode.failurePin;
    const pinned = pin.ref === episode.pin;
    return [{ row, episode, check, current, pinned, todos }];
  }).sort((a, b) => severityRank[a.episode.severity] - severityRank[b.episode.severity] ||
    b.episode.failureAt - a.episode.failureAt || a.episode.id - b.episode.id);

  const allowed = new Set<number>();
  for (const project of new Set(found.map(item => item.episode.project))) {
    const room = policy.maxTasksPerDay - ledger.incidentTodosMadeSince(project, dayStart(at));
    const eligible = found.filter(({ row, episode, current, pinned, todos }) => row.project === project && current && pinned &&
      episode.signal === "behavior" && episode.environment === "dev" && episode.status === "active" && !episode.todoId &&
      !ledger.todoPaused(row.folder) &&
      !todos.some(todo => OPEN_INCIDENT_TODO.has(todo.status) || todo.status === "cancelled" && (todo.endedAt ?? at) > row.lastSeen));
    const byId = new Map(eligible.map(item => [item.row.id, item]));
    const sweep = { ...DEFAULT_INCIDENT_SWEEP_CFG, topN: eligible.length };
    const pool = selectForSweep(eligible.map(item => item.row), new Map(), sweep, eligible.length, at);
    // Operator-configured severity and recency are the final sort for eligible proposals.
    const ranked = pool.sort((a, b) => severityRank[byId.get(a.id)!.episode.severity] - severityRank[byId.get(b.id)!.episode.severity] ||
      b.lastSeen - a.lastSeen || a.id - b.id);
    for (const row of ranked.slice(0, Math.max(0, Math.min(room, policy.topN)))) allowed.add(row.id);
  }
  return found.map(({ episode, check, current, pinned }) => ({
    id: episode.id, episode: episode.episode, project: episode.project, checkout: episode.checkout, environment: episode.environment,
    signal: episode.signal, severity: episode.severity, status: episode.status, failureAt: episode.failureAt,
    ageMs: Math.max(0, at - episode.failureAt), reason: episode.status === "cleared" ? "signal-cleared" :
      current ? pinned ? "confirmed-breach" : "pin-changed" : "evidence-unavailable", proofRefs: check?.refs ?? [episode.observation],
    next: allowed.has(episode.id) ? "review-dev-bug" : episode.todoId ? "inspect-linked-task" : "review-evidence",
  } as const));
}

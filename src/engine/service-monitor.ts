// One operator-side pass or one authenticated receiver delivery. Scheduling belongs to Neo's existing loop engine.
import { z } from "zod";
import { readConnection } from "./connection-client";
import { schemaHash } from "./connections";
import { advanceMonitorIncidents, behaviorSubject, readMonitorEpisode, reportMonitorIncidents } from "./incident-monitor";
import { monitoredSample, monitorSampleSubject, type MonitorSample } from "./service-monitor-samples";
import { createEngineWorkspaceFiles } from "./main-workspace-file-access";
import { WIZARD_FILE_BYTES, wizardHead } from "./workspace-wizard-evidence";
import { measuredAt } from "./service-monitor-fact";
import { openLedger } from "./ledger";
import { isPrEvidenceTarget } from "./service-pr-evidence";
import { serviceWebhook } from "./service-adapters";
import { captureService, hasServicePin, readMonitoredServiceFact, ServiceReadUnavailable } from "./service-evidence";
import { monitorDatabaseIdentity, readPrivateMonitorFile } from "./service-monitor-files";
import { serviceIncidentGraph } from "./service-monitor-graph";
import { loadMonitorScope, type MonitorPin } from "./service-monitor-scope";
import { monitorCircuit, serviceMonitorState, settledMonitorRecord, type MonitorFailure, type MonitorRecord } from "./service-monitor-state";

type Seams = Pick<Parameters<typeof readConnection>[2], "resolve" | "transport">;
type Outcome = "changed" | "refreshed" | "unavailable" | "held" | "replayed" | "superseded";
type Result = { ref: string; outcome: Outcome; reason?: MonitorFailure | "pin" | "checkout" | "held" };
const passMs = 45_000;
const leaseGraceMs = 10_000;
const receiverDelivery = z.strictObject({
  body: z.string().min(1).max(32_768),
  signature: z.string().regex(/^sha256=[a-f0-9]{64}$/),
});

function captureFailure(error: unknown): MonitorFailure {
  if (error instanceof ServiceReadUnavailable) {
    switch (error.reason) {
      case "backoff": case "rate": case "credential": return error.reason;
      default: return "response";
    }
  }
  if (error instanceof Error && ["invalid or mismatched service response", "stale service evidence",
    "older service evidence", "conflicting service evidence"].includes(error.message)) return "response";
  return "storage";
}

export function openServiceMonitor(manifest: string, options: Seams & { readOnly?: boolean; ledgerPath?: string } = {}) {
  if (!!options.resolve !== !!options.transport) throw Error("incomplete service monitor transport");
  const scope = loadMonitorScope(manifest);
  const { directory, ledger: path, maxPerPass } = scope.settings;
  if (options.ledgerPath && monitorDatabaseIdentity(options.ledgerPath) !== monitorDatabaseIdentity(path))
    throw Error("service monitor ledger mismatch");
  const ledger = openLedger(path, { noMigrate: true, readonly: options.readOnly, busyTimeoutMs: 2000 });
  const state = serviceMonitorState(ledger, scope.id, new Set(scope.pins.map(pin => pin.ref)), scope.settings.finops);
  const now = () => Date.now();
  function refusal(pin: MonitorPin) {
    if (pin.scope.environment === "production" && scope.settings.incidents &&
        scope.settings.incidents.prodTelemetry !== "redacted") return "held";
    if (!scope.eligible(pin.scope)) return "checkout";
    if (!scope.admitted(pin.scope)) return "held";
    const target = pin.plan.target;
    if (isPrEvidenceTarget(target) && ledger.acceptedPolicy(pin.scope.root)?.hash !== target.policy) return "pin";
    if (!hasServicePin(directory, pin.plan, pin.grantRevision)) return "pin";
  }
  function exact(pin: MonitorPin, at: number) {
    return readMonitoredServiceFact(pin.scope.root, directory, pin.plan, pin.grantRevision, pin.ref, at);
  }
  function observations(at: number, selected = scope.groups) {
    if (!scope.current()) throw Error("service monitor scope changed");
    const snapshot = state.read();
    const evidence = new Map<string, MonitorRecord>();
    const groups = selected.map(group => {
      const pins = group.pins.map(pin => {
        const row = state.get(snapshot, pin.ref);
        const reason = refusal(pin) ?? row.reason;
        const old = row.success;
        const stale = !!old && at - old.measuredAt >= pin.scope.freshMs;
        const record = reason || stale || !old ? undefined : exact(pin, at);
        const fresh = !!record && settledMonitorRecord(row, record, at);
        if (fresh) evidence.set(pin.ref, record);
        const freshness = reason ? "unavailable" : stale ? "stale" : fresh ? "fresh" : "unavailable";
        return { ref: pin.ref, task: pin.task, mode: pin.mode, freshness, reason,
          circuit: monitorCircuit(row, at), checking: !!row.lease && row.lease.until > at,
          nextDue: pin.mode === "event" ? undefined : row.nextDue,
          observedAt: old?.observedAt, sampledAt: fresh ? record.fact.sampledAt : undefined, changedAt: old?.changedAt };
      });
      return { ref: group.ref, environment: group.scope.environment, revision: group.scope.revision, pins,
        incident: group.scope.correlate ? serviceIncidentGraph(group.pins, evidence) : undefined };
    });
    return { groups, evidence, snapshot };
  }
  function status() {
    const at = now();
    const { groups, evidence } = observations(at);
    const policy = scope.settings.incidents;
    return { enabled: scope.settings.enabled, groups, ...(policy && { incidents: reportMonitorIncidents(ledger, scope, evidence, at) }) };
  }
  function finops(at: number, projects: ReadonlyMap<string, { folder: string; stamp: string }>) {
    return ledger.transaction(() => {
      if (!options.readOnly || !options.ledgerPath) throw Error("FinOps requires the private read-only ledger");
      const policy = scope.settings.finops;
      const heads = new Map<string, ReturnType<typeof wizardHead>>();
      const groups = scope.groups.filter(({ scope: group }) => {
        const project = projects.get(group.project);
        if (!project || group.environment !== "dev" || group.checkout !== project.stamp ||
            group.root !== project.folder || !scope.admitted(group)) return false;
        const head = heads.get(group.root) ?? wizardHead(createEngineWorkspaceFiles(group.root, WIZARD_FILE_BYTES));
        heads.set(group.root, head);
        return head.status === "observed" && head.revision === group.revision;
      });
      const { evidence, snapshot } = observations(at, groups);
      const series = groups.flatMap(({ pins }) => pins.flatMap(pin => {
        const identity = monitorSampleSubject(pin);
        if (!identity) return [];
        const record = evidence.get(pin.ref);
        const latest = record && monitoredSample(pin, record, at);
        const history = policy && latest && snapshot.get(pin.ref)?.samples;
        const prior = history && history.at(-1);
        const samples: MonitorSample[] = prior && latest && prior.at === latest.at && prior.value === latest.value &&
          prior.subject === latest.subject && history ? history.filter(sample => sample.subject === latest.subject &&
          sample.at >= at - policy!.windowMs && sample.at <= at) : [];
        return [{ ...identity, project: pin.scope.project, stamp: pin.scope.checkout,
          expiresAt: record && latest ? Math.min(latest.at + pin.scope.freshMs, record.monitor.grantUntil!) : at,
          compatible: policy?.compatibleCpu?.[pin.plan.identity.name], samples }];
      }));
      const eligible = new Set<string>();
      if (scope.settings.incidents) {
        const byCheckout = Map.groupBy(groups.flatMap(group => group.pins).filter(pin => pin.mode !== "event"),
          pin => pin.scope.checkout);
        for (const [checkout, pins] of byCheckout) {
          const covered = pins.every(pin => {
            const record = evidence.get(pin.ref);
            return record?.fact.source === "read" && !!record.monitor.grantUntil;
          });
          if (covered) eligible.add(checkout);
        }
      }
      const incidents = scope.settings.incidents ? reportMonitorIncidents(ledger, {
        ...scope, groups, pins: groups.flatMap(group => group.pins),
      }, evidence, at).filter(row => row.status === "active" && eligible.has(row.checkout)) : [];
      if (!scope.current()) throw Error("service monitor scope changed");
      return { policy, series, incidents, eligible };
    });
  }
  function behavior(incidentId: number) {
    const episode = readMonitorEpisode(ledger, incidentId);
    if (!episode?.contract || episode.signal !== "behavior" || !scope.settings.incidents ||
        episode.environment === "prod" && scope.settings.incidents.prodTelemetry !== "redacted") return;
    const matches = scope.pins.flatMap(pin => {
      const subject = behaviorSubject(pin);
      return subject && subject.fingerprint === episode.fingerprint ? [{ subject, pin }] : [];
    });
    if (matches.length !== 1) return;
    const { subject, pin } = matches[0]!;
    const record = observations(now()).evidence.get(pin.ref);
    if (!record || record.fact.source !== "read" || !record.monitor.grantUntil || record.monitor.delivery || !record.fact.capture ||
        record.fact.state !== "healthy" && record.fact.state !== "failed" || refusal(pin)) return;
    const { fact } = record;
    return { project: subject.project, folder: subject.folder, checkout: subject.checkout, environment: subject.environment,
      resource: subject.resource, contract: episode.contract, revision: fact.revision, imageDigest: fact.imageDigest,
      sampledAt: measuredAt(fact), observation: record.digest, capture: fact.capture, passed: fact.state === "healthy",
      pin: pin.ref, grantRevision: pin.grantRevision };
  }
  function reconcile(pin: MonitorPin, at: number): Result | undefined {
    const row = state.get(state.read(), pin.ref);
    if (!row.lease || row.lease.until > at || refusal(pin)) return;
    const record = exact(pin, at);
    const recovered = record && record.monitor.lease === row.lease.id;
    const result = recovered ? { record } : { reason: "interrupted" as const };
    return { ref: pin.ref, outcome: state.finish(pin, row.lease.id, at, result, () => !refusal(pin)),
      reason: recovered ? undefined : "interrupted" };
  }
  async function observe(pin: MonitorPin, source: Parameters<typeof captureService>[1], until: number,
    signal: AbortSignal, signed?: { id: string; current: () => boolean }): Promise<Result> {
    const reason = refusal(pin);
    if (reason || signal.aborted) return { ref: pin.ref, outcome: "held", reason };
    const eligible = () => !signal.aborted && now() < until - leaseGraceMs &&
      !refusal(pin) && (!signed || signed.current());
    const id = state.reserve(pin, now(), until, eligible);
    if (!id) return { ref: pin.ref, outcome: "held" };
    const admitted = () => {
      if (!eligible()) return false;
      const row = state.get(state.read(), pin.ref);
      return row.lease?.id === id && row.lease.until > now();
    };
    let result: { record: MonitorRecord } | { reason: MonitorFailure };
    try {
      await captureService({ root: pin.scope.root, directory, selection: pin.selection, revision: pin.grantRevision }, source, {
        signal, admitted, monitor: { ref: pin.ref, lease: id, checkout: pin.scope.checkout, freshMs: pin.scope.freshMs,
          delivery: signed?.id },
        read: (store, input, flags) => readConnection(store, input, { ...flags, resolve: options.resolve, transport: options.transport }),
      });
      const record = exact(pin, now());
      result = record?.monitor.lease === id ? { record } : { reason: "storage" };
    } catch (error) {
      result = { reason: captureFailure(error) };
    }
    // A changed scope, expired lease or interrupted pass cannot advance the checkpoint.
    if (!admitted()) return { ref: pin.ref, outcome: "held" };
    return { ref: pin.ref, outcome: state.finish(pin, id, now(), result, eligible),
      reason: "reason" in result ? result.reason : undefined };
  }
  async function tick() {
    if (options.readOnly) throw Error("service monitor is read only");
    const results: Result[] = [];
    if (!scope.admitted()) return { results };
    const at = now();
    const signal = AbortSignal.timeout(passMs);
    const snapshot = state.read();
    const due = scope.pins.flatMap(pin => {
      const row = state.get(snapshot, pin.ref);
      if (row.lease ? row.lease.until > at : pin.mode === "event" || row.nextDue > at) return [];
      return [{ pin, dueAt: row.lease?.until ?? row.nextDue }];
    }).sort((a, b) => a.dueAt - b.dueAt || a.pin.ref.localeCompare(b.pin.ref));
    for (const { pin } of due) {
      if (results.length >= maxPerPass || now() >= at + passMs || signal.aborted || !scope.admitted()) break;
      if (refusal(pin)) continue;
      const recovered = reconcile(pin, now());
      if (recovered) results.push(recovered);
      else if (pin.mode !== "event") results.push(await observe(pin, { live: true }, at + passMs + leaseGraceMs, signal));
    }
    if (scope.settings.incidents && scope.admitted()) ledger.transaction(() => {
      if (!scope.admitted()) return;
      const at = now();
      const { evidence } = observations(at);
      advanceMonitorIncidents(ledger, scope, manifest, evidence, at);
    });
    return { results };
  }
  async function event(alias: string, input: unknown): Promise<Result> {
    if (options.readOnly) throw Error("service monitor is read only");
    const pin = scope.pins.find(p => p.mode === "event" && p.plan.identity.name === alias);
    if (!pin?.secretFile) throw Error("service event pin unavailable");
    const reason = refusal(pin);
    if (reason) return { ref: pin.ref, outcome: "held", reason };
    const delivery = receiverDelivery.safeParse(input).data;
    if (!delivery) return { ref: pin.ref, outcome: "unavailable" };
    const keyFile = pin.secretFile;
    const at = now();
    let key: ReturnType<typeof readPrivateMonitorFile>;
    try {
      key = readPrivateMonitorFile(keyFile, 257);
      serviceWebhook(pin.plan, delivery, key.text.trimEnd(), at);
    } catch { return { ref: pin.ref, outcome: "unavailable" }; }
    const signed = { id: schemaHash(delivery), current: () => {
      try { return readPrivateMonitorFile(keyFile, 257).identity === key.identity; } catch { return false; }
    } };
    reconcile(pin, at);
    if (state.get(state.read(), pin.ref).success?.delivery === signed.id) return { ref: pin.ref, outcome: "replayed" };
    return observe(pin, { webhook: delivery, secret: key.text.trimEnd() }, at + passMs + leaseGraceMs, AbortSignal.timeout(passMs), signed);
  }
  return { tick, status, event, behavior, finops, close: () => ledger.close?.() };
}

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { schemaHash } from "./connections";
import type { Ledger } from "./ledger";
import type { ServiceSummary } from "./service-adapters";
import type { readMonitoredServiceFact } from "./service-evidence";
import { measuredAt } from "./service-monitor-fact";
import { monitorHash, monitorLimit, type MonitorPin } from "./service-monitor-scope";

import { monitoredSample, monitorSampleLimit, monitorSampleSchema, type FinopsMonitorPolicy } from "./service-monitor-samples";

export const monitorStateKey = "service-monitor:v1";
const time = z.number().int().nonnegative();
const failure = z.enum(["backoff", "rate", "response", "credential", "storage", "interrupted"]);
export type MonitorFailure = z.infer<typeof failure>;
const success = z.strictObject({
  key: monitorHash, transition: monitorHash, digest: monitorHash, delivery: monitorHash.optional(),
  changedAt: time, observedAt: time, measuredAt: time,
});
const rowSchema = z.strictObject({
  ref: monitorHash, failures: z.number().int().nonnegative().max(8), nextDue: time,
  success: success.optional(), reason: failure.optional(),
  samples: z.array(monitorSampleSchema).max(monitorSampleLimit).optional(),
  lease: z.strictObject({ id: z.uuidv4(), until: time }).optional(),
}).refine(row => (row.failures > 0) === !!row.reason && (!row.success || row.success.measuredAt <= row.success.observedAt));
const document = z.strictObject({ id: monitorHash, rows: z.array(rowSchema).max(monitorLimit) })
  .refine(doc => new Set(doc.rows.map(row => row.ref)).size === doc.rows.length);
type Row = z.infer<typeof rowSchema>;
export type MonitorRecord = NonNullable<ReturnType<typeof readMonitoredServiceFact>>;
type Settlement = { record: MonitorRecord } | { reason?: MonitorFailure };
export const monitorEvent = "service-monitor-observed";

function transitionKey(fact: ServiceSummary, delivery?: string) {
  // Counters can fluctuate at each scrape. Publish the normalized state of the
  // selected signal, and separately identify a validated signed delivery.
  return schemaHash([fact.source, fact.state, fact.binding, fact.signal ?? null,
    fact.review ?? null, fact.runAttempt ?? null, fact.subscriptionActive ?? null, delivery ?? null]);
}

export function monitorCircuit(row: Row, at: number) {
  return row.failures < 2 ? "closed" : at < row.nextDue && (!row.lease || row.lease.until <= at) ? "open" : "half-open";
}

function monitorDocument(ledger: Pick<Ledger, "getMeta">) {
  const saved = ledger.getMeta(monitorStateKey, { strict: true });
  return saved && document.parse(saved.value);
}

export function readMonitorCheckpoints(ledger?: Pick<Ledger, "getMeta">) {
  try {
    return ledger && new Map(monitorDocument(ledger)?.rows.map(row => [row.ref, row]));
  } catch { return undefined; }
}

export function settledMonitorRecord(row: Row | undefined, record: MonitorRecord, now: number) {
  const { fact, monitor, digest } = record;
  if (!row?.success || row.lease || row.reason) return false;
  const { success } = row;
  return row.ref === monitor.ref &&
    success.digest === digest && success.observedAt === fact.observedAt && success.measuredAt === measuredAt(fact) &&
    success.delivery === monitor.delivery && success.changedAt <= now;
}

export function serviceMonitorState(ledger: Ledger, id: string, refs: ReadonlySet<string>, finops?: FinopsMonitorPolicy) {
  function read() {
    const parsed = monitorDocument(ledger);
    if (!parsed) return new Map<string, Row>();
    if (parsed.id !== id) throw Error("service monitor manifest identity changed");
    return new Map(parsed.rows.map(row => [row.ref, row]));
  }
  function save(rows: Map<string, Row>, now: number) {
    const active = [...rows.values()].filter(row => refs.has(row.ref));
    ledger.setMeta(monitorStateKey, document.parse({ id, rows: active }), now);
  }
  const get = (rows: Map<string, Row>, ref: string): Row => rows.get(ref) ?? { ref, failures: 0, nextDue: 0 };
  function reserve(pin: MonitorPin, now: number, until: number, admitted: () => boolean) {
    return ledger.transaction(() => {
      const rows = read();
      const row = get(rows, pin.ref);
      if (row.nextDue > now || (row.lease && row.lease.until > now) || until <= now || !admitted()) return;
      const id = randomUUID();
      rows.set(pin.ref, { ...row, lease: { id, until }, nextDue: now + (pin.intervalMs ?? 0) });
      save(rows, now);
      return id;
    });
  }
  function finish(pin: MonitorPin, lease: string, now: number, result: Settlement, admitted: () => boolean) {
    return ledger.transaction(() => {
      const rows = read();
      const current = get(rows, pin.ref);
      if (current.lease?.id !== lease) return "superseded";
      if (!admitted()) return "held";
      const { lease: _, ...row } = current;
      if ("record" in result) {
        const { fact, monitor, digest } = result.record;
        if (monitor.lease !== lease) return "superseded";
        const key = transitionKey(fact, monitor.delivery);
        const repeatedSample = fact.sampledAt !== undefined && fact.sampledAt === row.success?.measuredAt;
        const changed = !row.success || row.success.key !== key || (row.failures > 0 && !repeatedSample);
        const transition = changed ? schemaHash([pin.ref, row.success?.transition ?? null, key]) : row.success!.transition;
        const changedAt = changed ? now : row.success!.changedAt;
        const sample = finops && monitoredSample(pin, result.record, now);
        let samples = row.samples;
        if (sample && finops) {
          samples = (samples ?? []).filter(old => old.subject === sample.subject && old.at >= now - finops.windowMs);
          if (!samples.length || samples.at(-1)!.at < sample.at) samples.push(sample);
          samples = samples.slice(-monitorSampleLimit);
        }
        rows.set(pin.ref, { ...row, samples, failures: 0, reason: undefined, success: {
          key, transition, digest, changedAt, observedAt: fact.observedAt, measuredAt: measuredAt(fact), delivery: monitor.delivery,
        } });
        if (changed) {
          const change = !row.success ? "first" : row.failures ? "recovery" : "changed";
          ledger.recordEvent(monitorEvent, { at: now, data: { ref: pin.ref, transition, change, task: pin.task,
            state: fact.state, source: fact.source } });
        }
        save(rows, now);
        return changed ? "changed" : "refreshed";
      }
      if (pin.mode !== "event" && result.reason) {
        const failures = Math.min(row.failures + 1, 8);
        const delay = Math.min(60 * 60_000, pin.intervalMs! * 2 ** (failures - 1));
        rows.set(pin.ref, { ...row, failures, reason: result.reason, nextDue: Math.max(row.nextDue, now + 60_000, now + delay) });
      } else rows.set(pin.ref, row);
      save(rows, now);
      return "unavailable";
    });
  }
  return { read, get, reserve, finish };
}

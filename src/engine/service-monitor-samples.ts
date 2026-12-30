import { z } from "zod";
import { schemaHash } from "./connections";
import { monitorFactFresh } from "./service-monitor-fact";
import type { MonitorPin } from "./service-monitor-scope";
import type { MonitorRecord } from "./service-monitor-state";

const minute = 60_000;
const day = 24 * 60 * minute;
export const monitorSampleLimit = 256;
export const finopsMonitorPolicy = z.strictObject({
  windowMs: z.number().int().min(60 * minute).max(90 * day),
  minimumSpanMs: z.number().int().min(30 * minute).max(90 * day),
  maximumGapMs: z.number().int().min(minute).max(day),
  minimumSamples: z.number().int().min(3).max(monitorSampleLimit),
  lowPeakPercent: z.number().min(1).max(49),
  headroomPercent: z.number().min(1).max(90),
  compatibleCpu: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)).optional(),
}).refine(row => row.minimumSpanMs <= row.windowMs && row.maximumGapMs < row.windowMs);
export type FinopsMonitorPolicy = z.infer<typeof finopsMonitorPolicy>;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const monitorSampleSchema = z.strictObject({
  at: z.number().int().nonnegative(), digest: hash, subject: hash,
  signal: z.enum(["cpuPercent", "containerHealth", "behavior"]),
  unit: z.enum(["percent", "binary"]),
  value: z.number().min(0).max(100),
}).refine(row => row.signal === "cpuPercent" ? row.unit === "percent" : row.unit === "binary" && (row.value === 0 || row.value === 1));
export type MonitorSample = z.infer<typeof monitorSampleSchema>;

export function monitorSampleSubject(pin: MonitorPin) {
  const { target, connection } = pin.plan;
  if (pin.scope.environment !== "dev" || pin.mode !== "proxy" || target.service !== "operations" ||
      target.signal !== "cpuPercent" && target.signal !== "containerHealth" && target.signal !== "behavior") return;
  const account = schemaHash([connection.provider, connection.account, connection.endpoint]);
  const resourceKey = schemaHash([account, target.resource]);
  return { account, resourceKey, resource: target.resource, signal: target.signal,
    subject: schemaHash([pin.ref, resourceKey, target.signal, pin.scope.checkout, pin.scope.revision, target]) };
}

export function monitoredSample(pin: MonitorPin, record: MonitorRecord, now: number): MonitorSample | undefined {
  const identity = monitorSampleSubject(pin);
  const { fact, monitor, digest } = record;
  if (!identity || fact.source !== "read" || fact.binding !== "reported" || !monitor.grantUntil || monitor.delivery ||
      !monitorFactFresh(fact, monitor, now) || fact.sampledAt === undefined || fact.signal !== identity.signal ||
      fact.revision !== pin.scope.revision || fact.environment !== pin.scope.environment ||
      monitor.ref !== pin.ref || monitor.checkout !== pin.scope.checkout) return;
  return monitorSampleSchema.safeParse({
    at: fact.sampledAt, digest, subject: identity.subject, signal: identity.signal,
    unit: identity.signal === "cpuPercent" ? "percent" : "binary", value: fact.value,
  }).data;
}

import { sampledTime } from "./service-shapes";
import { z } from "zod";
import type { ServiceSummary } from "./service-adapters";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Stamped alongside the normalized fact. Legacy facts have no monitor binding. */
export const monitorFactSchema = z.strictObject({
  ref: hash, checkout: hash, lease: z.uuidv4(),
  freshMs: z.number().int().min(60_000).max(3_600_000), delivery: hash.optional(), grantUntil: sampledTime.optional(),
});

export type MonitorFact = z.infer<typeof monitorFactSchema>;
export const measuredAt = (fact: ServiceSummary) => fact.sampledAt ?? fact.observedAt;
export const monitorFactFresh = (fact: ServiceSummary, binding: MonitorFact, now: number) =>
  measuredAt(fact) <= fact.observedAt && fact.observedAt <= now &&
  now - measuredAt(fact) < binding.freshMs && (binding.grantUntil === undefined || now < binding.grantUntil);

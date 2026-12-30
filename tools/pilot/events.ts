import { z } from "zod";
import { currentUtcExpiry } from "../../src/engine/solo";

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
export const utc = z.string().refine(s => currentUtcExpiry(s, 0));
const project = z.string().regex(/^P(?:0[1-9]|10)$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const fraction = z.number().min(0).max(1);
const count = z.int().nonnegative();
const money = z.number().nonnegative().max(1_000_000_000);
// Two providers and four operating costs at the maximum fit in safe integer millionths.
export const USD_SCALE = 1_000_000;
export const micros = (usd: number) => Math.round(usd * USD_SCALE);
const billedUsd = money.refine(v => micros(v) / USD_SCALE === v, "Use at most six decimal places for USD.");
const provider = z.enum(["subscription", "codex"]);
const route = { provider, account: id };
const approval = { ref: id, operator: id, approvedAt: utc, validUntil: utc };
const task = { task: id, project };
const match = { ...task, ...route, model: id, baseline: revision, contract: hash };
const arm = z.enum(["direct", "neo"]);
const period = z.string().regex(/^20\d\d-(?:0[1-9]|1[0-2])$/);
const invoice = z.strictObject({ period, proof: id, totalUsd: billedUsd, verified: count });
const overhead = { cloudUsd: billedUsd, playUsd: billedUsd, appleUsd: billedUsd, otherUsd: billedUsd };
const estimate = z.strictObject({ ...overhead, providersUsd: billedUsd, proof: id });
const operating = z.strictObject({ ...overhead, period, proof: id });
export const inputs = {
  consent: z.strictObject({
    type: z.literal("consent"), ...approval, environment: z.literal("dev"),
    ownWork: z.literal(true), isolatedCopies: z.literal(true), reservePct: fraction.gt(0).lt(1),
    projects: z.array(z.strictObject({ alias: project, repo: hash, checkout: hash })).min(1).max(10),
    routes: z.array(z.strictObject({
      ...route, proof: id, entitlement: z.literal("confirmed"), paidRoutesOff: z.literal(true), checkedAt: utc, validUntil: utc,
    })).min(1).max(2),
    skipped: z.array(z.strictObject({ provider, reason: id })).max(1),
  }),
  plan: z.strictObject({ type: z.literal("plan"), ...match, timingSource: z.enum(["human", "assistant", "unknown"]).optional(), scenario: z.enum(["normal", "failed-build", "question", "handoff"]) }),
  begin: z.strictObject({
    type: z.literal("begin"), ...match, arm, operator: id, copy: id, checkedAt: utc, availablePct: fraction, otherArmHidden: z.literal(true),
  }),
  pause: z.strictObject({ type: z.literal("pause"), reason: z.enum(["waiting", "interrupted", "break"]) }),
  resume: z.strictObject({ type: z.literal("resume") }),
  end: z.strictObject({
    type: z.literal("end"), ...task, arm, verified: z.boolean(), evidence: id, incidents: count, extraUsd: money,
    tokens: count.positive().nullable(), answerProject: project.optional(),
  }),
  stop: z.strictObject({ type: z.literal("stop"), reason: z.enum(["operator", "incident", "charge", "crossed-answer", "unknown"]) }),
  reconcile: z.strictObject({ type: z.literal("reconcile"), ...route, scope: id, proof: id, extraUsd: money }),
  decision: z.strictObject({
    type: z.literal("decision"), scope: id, operator: id, choice: z.enum(["proceed", "hold"]), review: id, nextScope: id,
  }),
  authorize: z.strictObject({
    type: z.literal("authorize"), ...approval, action: z.enum(["canary", "expand"]), target: id,
    revision, maxLatencyMs: z.number().positive(), maxBacklog: count, budgetUsd: billedUsd, estimate,
  }),
  health: z.strictObject({
    type: z.literal("health"), ref: id, target: id, revision, observedAt: utc, evidence: id,
    errors: count, latencyMs: z.number().nonnegative(), backlog: count, availablePct: fraction,
  }),
  invoice: z.strictObject({ type: z.literal("invoice"), ...route, direct: invoice, neo: invoice, workload: id, extraUsd: money }),
  operating: z.strictObject({ type: z.literal("operating"), target: id, revision, workload: id, direct: operating, neo: operating }),
  revert: z.strictObject({ type: z.literal("revert"), operator: id, ref: id }),
};
export type Event = { [K in keyof typeof inputs]: z.infer<(typeof inputs)[K]> }[keyof typeof inputs];
export type Kind<K extends Event["type"]> = Extract<Event, { type: K }>;
export function parseEvent(value: unknown): Event {
  const type = (value as { type?: string })?.type;
  if (typeof type !== "string" || !Object.hasOwn(inputs, type)) throw Error();
  return inputs[type as keyof typeof inputs].parse(value);
}

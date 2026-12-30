import { z } from "zod";
import { findSecret } from "./secret-patterns";

const legacyId = z.uuid();
const id = legacyId.transform(value => value.toLowerCase());
const title = z.string().trim().min(1).max(120);
const scopedTitle = title.refine(value => !/[\p{Cc}]/u.test(value) && !findSecret(value));
const day = z.iso.date();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = z.string().max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).refine(value => !findSecret(value));
const currency = z.string().regex(/^[A-Z]{3}$/);
const amount = z.string().regex(/^(0|[1-9][0-9]{0,7})([.][0-9]{1,4})?$/);
const projectScope = z.strictObject({
  kind: z.literal("project"), project: z.string().min(1).max(100), stamp: digest, environment: z.literal("dev"),
});
const scope = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("company") }), projectScope]);
const period = z.strictObject({ start: day, end: day }).refine(({ start, end }) => start < end);
const timestamp = z.int().min(0).max(253402300799999); // 9999-12-31T23:59:59.999Z
const change = { opId: id, id, scope, revision: z.int().min(1) };
const kinds = ["reminder", "server-renewal", "domain-renewal", "subscription-renewal", "payable", "receivable"] as const;
const legacyEntry = { action: z.literal("add"), id: legacyId, title, due: day };
const legacyAmount = z.string().regex(/^(0|[1-9][0-9]{0,7})([.][0-9]{1,2})?$/)
  .transform(raw => {
    const [whole, fraction = ""] = raw.split(".");
    return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  }).refine(cents => cents > 0);

const legacyCommand = z.union([
  z.strictObject({ ...legacyEntry, kind: z.literal("reminder") }),
  z.strictObject({ ...legacyEntry, kind: z.enum(["payable", "receivable"]), amount: legacyAmount, currency: z.enum(["USD", "EUR", "GBP"]) }),
  z.strictObject({ action: z.literal("complete"), id: legacyId }),
]);
const scopedCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("schedule"), id, scope, kind: z.enum(kinds), title: scopedTitle, due: day, followup: day,
    currency: currency.optional(), amount: amount.optional(), resource: opaque.optional(),
  }).refine(op => (op.currency === undefined) === (op.amount === undefined) && (op.kind !== "reminder" || op.amount === undefined)),
  z.strictObject({ action: z.literal("reschedule"), ...change, followup: day }),
  z.strictObject({ action: z.literal("complete-obligation"), ...change }),
  z.strictObject({
    action: z.literal("record-financial"), id, scope,
    kind: z.enum(["infrastructure-cost", "realized-revenue", "outstanding-payable", "outstanding-receivable", "alternative-quote"]),
    currency, amount, fees: amount.optional(), sourceId: opaque, sourceLine: opaque, resource: opaque.optional(),
    observed: day, effective: day, period: period.optional(), replaces: id.optional(),
  }).refine(op => op.kind === "alternative-quote" || op.fees === undefined),
  z.strictObject({ action: z.literal("confirm-financial"), ...change, digest }),
  z.strictObject({ action: z.literal("discard-financial"), ...change, digest }),
  z.strictObject({ action: z.literal("record-interval"), id, scope: projectScope, sourceId: opaque, start: timestamp, end: timestamp })
    .refine(({ start, end }) => start < end),
]);

export const plannerCommand = z.union([legacyCommand, scopedCommand]);
export type LegacyPlannerCommand = z.infer<typeof legacyCommand>;
export type ScopedPlannerCommand = z.infer<typeof scopedCommand>;
export type PlannerCommand = z.infer<typeof plannerCommand>;

import { z } from "zod";
import type { ServicePlan, ServiceSummary } from "./service-adapters";
import { commit, ensure, segment } from "./service-shapes";

export const observationHash = z.string().regex(/^[a-f0-9]{64}$/);
export const observationImage = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const operationSignal = z.enum([
  "containerHealth", "latencyMs", "queueDepth", "diskFreeBytes", "cpuPercent", "scheduledSuccessAge",
  "certificateExpiry", "backupAge", "highVulnerabilities", "criticalVulnerabilities", "behavior",
]);
export type OperationSignal = z.infer<typeof operationSignal>;

export const maximumOperationQuantity = Number.MAX_SAFE_INTEGER;
const quantity = z.number().nonnegative().max(maximumOperationQuantity);
const epochSeconds = z.number().int().positive().max(253_402_300_799);
const base = { service: z.literal("operations"), host: z.string().max(253), resource: segment };
export const operationMetricTarget = z.union([
  z.strictObject({ ...base, signal: z.enum(["containerHealth", "highVulnerabilities", "criticalVulnerabilities"]) }),
  z.strictObject({ ...base, signal: z.enum(["queueDepth", "diskFreeBytes"]), limit: quantity.int() }),
  z.strictObject({ ...base, signal: z.literal("cpuPercent"), limit: quantity.max(100) }),
  z.strictObject({ ...base, signal: z.literal("latencyMs"), limit: quantity.max(86_400_000) }),
  z.strictObject({ ...base, signal: z.enum(["scheduledSuccessAge", "certificateExpiry", "backupAge"]),
    limit: z.number().int().positive().max(31_536_000) }),
  z.strictObject({ ...base, signal: z.literal("behavior"), contract: observationHash, imageDigest: observationImage.optional() }),
]);
type Target = z.infer<typeof operationMetricTarget>;
type MetricPlan = Pick<ServicePlan, "identity" | "connection" | "revision">;

function operationFailed(target: Target, value: number, sampledAt: number) {
  switch (target.signal) {
    case "behavior": case "containerHealth":
      ensure(value === 0 || value === 1);
      return value === 0;
    case "highVulnerabilities": case "criticalVulnerabilities":
      ensure(Number.isSafeInteger(value));
      return value > 0;
    case "cpuPercent":
      ensure(value <= 100);
      return value > target.limit;
    case "queueDepth":
      ensure(Number.isSafeInteger(value));
      return value > target.limit;
    case "diskFreeBytes":
      ensure(Number.isSafeInteger(value));
      return value < target.limit;
    case "latencyMs":
      ensure(value <= 86_400_000);
      return value > target.limit;
    case "certificateExpiry":
      epochSeconds.parse(value);
      return value * 1000 - sampledAt < target.limit * 1000;
    case "scheduledSuccessAge": case "backupAge":
      epochSeconds.parse(value);
      ensure(value * 1000 <= sampledAt);
      return sampledAt - value * 1000 > target.limit * 1000;
  }
}

export function projectOperationMetric(plan: MetricPlan, target: Target, metric: Record<string, string>, decimal: string, sampledAt: number):
  Pick<ServiceSummary, "state" | "binding"> & Partial<ServiceSummary> {
  const { signal } = target;
  ensure(metric.__name__ === "neo_" + signal && commit.safeParse(metric.neo_revision).data === plan.revision);
  const basic = ["__name__", "neo_project", "neo_env", "neo_account", "neo_resource", "neo_revision"];
  let capture: string | undefined;
  let imageDigest: string | undefined;
  if (signal === "behavior") {
    ensure(metric.neo_contract === target.contract && metric.neo_image === target.imageDigest);
    capture = observationHash.parse(metric.neo_capture);
    imageDigest = target.imageDigest;
    basic.push("neo_contract", "neo_capture");
    if (imageDigest) basic.push("neo_image");
  }
  ensure(Object.keys(metric).length === basic.length && basic.every(key => Object.hasOwn(metric, key)));
  if (signal !== "latencyMs" && signal !== "cpuPercent")
    ensure(/^(?:0|[1-9]\d{0,15})(?:\.0{1,9})?$/.test(decimal));
  const value = quantity.parse(Number(decimal));
  return { state: operationFailed(target, value, sampledAt) ? "failed" : "healthy", binding: "reported",
    signal, value, sampledAt, ...("limit" in target && { limit: target.limit }),
    ...(capture && { capture }), ...(imageDigest && { imageDigest }) };
}

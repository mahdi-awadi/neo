import { describe, expect, test } from "bun:test";
import { normalizeService, servicePlan } from "../src/engine/service-adapters";
import { selectService } from "../src/engine/service-capabilities";

const revision = "a".repeat(40);
const at = 1_800_000_000_000;
const contract = "b".repeat(64);
const imageDigest = "sha256:" + "c".repeat(64);
const capture = "d".repeat(64);
const cases = [
  ["containerHealth", 1, 0],
  ["latencyMs", 30, 50, 40],
  ["queueDepth", 10, 11, 10],
  ["diskFreeBytes", 100, 99, 100],
  ["cpuPercent", 49.5, 50.1, 50],
  ["scheduledSuccessAge", at / 1000 - 59, at / 1000 - 61, 60],
  ["certificateExpiry", at / 1000 + 61, at / 1000 - 1, 60],
  ["backupAge", at / 1000 - 59, at / 1000 - 61, 60],
  ["highVulnerabilities", 0, 1],
  ["criticalVulnerabilities", 0, 1],
  ["behavior", 1, 0],
] as const;

function inputs(signal: string, limit?: number) {
  const target = { service: "operations", signal, resource: "app", host: "metrics.example.com",
    ...(limit !== undefined && { limit }), ...(signal === "behavior" && { contract, imageDigest }) };
  const selection = { project: "project", environment: "dev", name: "check", account: "account", scope: "metrics:read",
    credentialRef: "METRIC_ACCESS", revision, target };
  const metric = { __name__: "neo_" + signal, neo_project: "project", neo_env: "dev", neo_account: "account",
    neo_resource: "app", neo_revision: revision, ...(signal === "behavior" && {
      neo_contract: contract, neo_capture: capture, neo_image: imageDigest,
    }) };
  return { selection, metric };
}

function raw(metric: Record<string, string | undefined>, value: string, seconds = at / 1000) {
  return { status: "success", data: { resultType: "vector", result: [{ metric, value: [seconds, value] }] } };
}

describe("pinned operational vector", () => {
  for (const [signal, healthy, failed, limit] of cases) test(signal, () => {
    const { selection, metric } = inputs(signal, limit);
    const plan = servicePlan(selection);
    expect(plan.connection.actions[0]).toMatchObject({ method: "GET", path: "/neo/v1/operations/" + signal + "/app" });
    expect(selectService(plan, { project: "project", environment: "dev", task: "operations", intent: "diagnose" })?.mode).toBe("proxy");
    expect(normalizeService(plan, raw(metric, String(healthy)), at, "read")).toMatchObject({ signal, state: "healthy" });
    expect(normalizeService(plan, raw(metric, String(failed)), at, "read")).toMatchObject({ signal, state: "failed" });
    for (const changed of [{ neo_resource: "foreign" }, { neo_revision: "e".repeat(40) }, { extra_label: "foreign" }])
      expect(() => normalizeService(plan, raw({ ...metric, ...changed }, String(healthy)), at, "read")).toThrow();
    expect(() => normalizeService(plan, raw(metric, String(healthy), at / 1000 - 300), at, "read")).toThrow();
    expect(() => normalizeService(plan, raw(metric, String(healthy), at / 1000 + 1), at, "read")).toThrow();
  });

  test("invalid binaries, labels and thresholds are unavailable", () => {
    const { selection, metric } = inputs("behavior");
    const plan = servicePlan(selection);
    expect(() => normalizeService(plan, raw(metric, "2"), at, "read")).toThrow();
    expect(() => normalizeService(plan, raw({ ...metric, neo_contract: "e".repeat(64) }, "1"), at, "read")).toThrow();
    expect(() => normalizeService(plan, raw({ ...metric, neo_image: "sha256:" + "e".repeat(64) }, "1"), at, "read")).toThrow();
    expect(() => servicePlan(inputs("containerHealth", 1).selection)).toThrow();
    expect(() => servicePlan(inputs("cpuPercent", 101).selection)).toThrow();
  });
});

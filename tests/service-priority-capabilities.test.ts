import { expect, test } from "bun:test";
import { servicePlan } from "../src/engine/service-adapters";
import { selectService, serviceCapability } from "../src/engine/service-capabilities";

const base = { project: "canary", environment: "dev", name: "canary-service",
  account: "fixture", scope: "metrics:read", revision: "a".repeat(40), credentialRef: "CANARY_READ" };
const diagnoses = { project: "canary", environment: "dev", task: "database", intent: "diagnose" };

test("only diagnose can select a reviewed, project, environment and task bound capability", () => {
  const plan = servicePlan({ ...base, target: { service: "redis", host: "reads.example.com", resource: "cache", limit: 50 } });
  const selected = { task: "database", scope: "metrics:read", mode: "proxy" } as const;
  expect(serviceCapability(plan)).toEqual(selected);
  expect(selectService(plan, diagnoses)).toEqual(selected);
  expect(selectService(plan, { ...diagnoses, project: "other" })).toBeUndefined();
  expect(selectService(plan, { ...diagnoses, environment: "production" })).toBeUndefined();
  expect(selectService(plan, { ...diagnoses, task: "workflow" })).toBeUndefined();
  expect(selectService(plan, { ...diagnoses, intent: "mutate" })).toBeUndefined();

  const production = servicePlan({ ...base, environment: "production", target: plan.target });
  expect(selectService(production, { ...diagnoses, environment: "production", intent: "change" })).toBeUndefined();
  expect(selectService(production, { ...diagnoses, environment: "production" })).toEqual(selected);
});

test("legacy one-shot reads stay compatible and monitor pins use independent fixed scopes", () => {
  const target = { service: "github", repository: "demo/canary", run: "74" };
  const actions = { ...diagnoses, task: "ci" };
  const unreviewed = servicePlan({ ...base, target });
  expect(unreviewed.connection.scopes).toEqual(["metrics:read"]);
  expect(selectService(unreviewed, actions)).toBeUndefined();

  const direct = servicePlan({ ...base, scope: "actions:read", target });
  expect(selectService(direct, actions)).toEqual({ task: "ci", mode: "direct", scope: "actions:read" });
  const signed = servicePlan({ ...base, scope: "actions:read",
    target: { ...target, webhook: { keySha256: "a".repeat(64), installationId: "7" } } });
  expect(selectService(signed, actions)).toEqual({ task: "ci", mode: "event", scope: "actions:read" });
  const meta = servicePlan({ ...base, scope: "feed.read",
    target: { service: "meta", app: "47", graph: "v23.0", object: "page",
      webhook: { entryId: "45", field: "feed", keySha256: "a".repeat(64) } } });
  expect(selectService(meta, { ...diagnoses, task: "signal" })).toEqual({ task: "signal", mode: "event", scope: "feed.read" });

  const exportOnly = servicePlan({ ...base, scope: "releases:read", target: { service: "play", package: "demo.canary",
    track: "internal", versionCode: "1", edit: "edit-2", bundleSha256: "b".repeat(64) } });
  expect(serviceCapability(exportOnly).mode).toBe("import");
  expect(selectService(exportOnly, { ...diagnoses, task: "release" })).toBeUndefined();
});

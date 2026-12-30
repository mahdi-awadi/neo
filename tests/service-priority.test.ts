import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConnection } from "../src/engine/connection-client";
import { openConnectionStore } from "../src/engine/connection-store";
import { normalizeService, servicePlan, type ServiceSummary } from "../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";

const at = Date.UTC(2026, 8, 1, 12);
const revision = "a".repeat(40);
const repository = "demo/canary";
const number = 42;
const runId = "16d175df-5e91-4eb6-925d-24df89be5f09";
const host = "services.example.com";
const project = "canary", environment = "dev", account = "synthetic";
const traceId = "0123456789abcdef".repeat(2);
const zoneId = "bc".repeat(16);
const workflowExecutionInfo = { execution: { workflowId: "checkout", runId }, status: "WORKFLOW_EXECUTION_STATUS_RUNNING" };
const activity = { activityId: "payment", state: "PENDING_ACTIVITY_STATE_SCHEDULED", scheduledTime: new Date(at - 120_000).toISOString(), attempt: 1 };

const labels = { neo_project: project, neo_env: environment, neo_account: account, neo_resource: "checkout" };
const correlation = { neo_revision: revision, neo_run: runId, neo_repo: repository, neo_issue: String(number) };
function vector(metric: Record<string, string>, value: string, timestamp = at / 1000 - 20) {
  return { status: "success", data: { resultType: "vector", result: [{ metric: { ...labels, ...metric }, value: [timestamp, value] }] } };
}
const issue = { repository_url: "https://api.github.com/repos/" + repository, number, state: "open", body: "private injected text" };
const deploy = { application_id: 7, deployment_uuid: "deployment-9", commit: revision, status: "finished", logs: "private injected text" };
const zone = { success: true, errors: [], result: { id: zoneId, account: { id: account }, status: "active", paused: false, name: "private.test" } };
const workflow = { workflowExecutionInfo, pendingActivities: [activity] };
const dashboard = { metadata: { name: "main", namespace: "tenant", resourceVersion: "17" }, spec: { title: "private injected text" } };
const trace = { resourceSpans: [{
  resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
  scopeSpans: [{ spans: [{ traceId, status: { code: "STATUS_CODE_ERROR", message: "private injected text" } }] }],
}] };
const metrics = [
  ["docker", "container_last_seen", "lastSeen", { container_label_com_docker_compose_project: project, container_label_com_docker_compose_service: "checkout" }, String(at / 1000 - 30)],
  ["postgres", "pg_stat_database_numbackends", "connections", { datname: "checkout" }, "0"],
  ["clickhouse", "ClickHouseMetrics_TCPConnection", "connections", {}, "100"],
  ["redis", "redis_connected_clients", "connections", {}, "3"],
] as const;

const samples: { target: Record<string, unknown>; scope: string; url: string; raw: unknown; facts: Partial<ServiceSummary>; bad: unknown[] }[] = [
  { target: { service: "githubIssue", repository, number }, scope: "issues:read",
    url: "https://api.github.com/repos/" + repository + "/issues/42", raw: issue, facts: { state: "open", issue: "#42", binding: "mapped" },
    bad: [{ ...issue, pull_request: null }, { ...issue, repository_url: issue.repository_url + "2" }, { ...issue, number: 43 }, { ...issue, state: "other" }] },
  { target: { service: "coolify", host, applicationId: "7", deployment: "deployment-9" }, scope: "deployments:read",
    url: "https://" + host + "/api/v1/deployments/deployment-9", raw: deploy, facts: { state: "healthy", binding: "reported" },
    bad: [{ ...deploy, application_id: "07" }, { ...deploy, deployment_uuid: "deployment-8" }, { ...deploy, commit: "b".repeat(40) }, { ...deploy, status: "success" }] },
  { target: { service: "cloudflare", zoneId }, scope: "zone:read",
    url: "https://api.cloudflare.com/client/v4/zones/" + zoneId, raw: zone, facts: { state: "healthy", binding: "mapped" },
    bad: [{ ...zone, errors: [{ code: 1 }] }, { ...zone, result: { ...zone.result, status: "unknown" } },
      { ...zone, result: { ...zone.result, account: { id: "another" } } }] },
  { target: { service: "temporal", host, namespace: "tenant", workflowId: "checkout", runId, activityId: "payment", overdueSeconds: 100 },
    scope: "workflows:read", url: "https://" + host + "/api/v1/namespaces/tenant/workflows/checkout", raw: workflow,
    facts: { state: "failed", binding: "mapped", signal: "overdue" },
    bad: [{ ...workflow, pendingActivities: [activity, activity] }, { ...workflow, pendingActivities: [{ ...activity, scheduledTime: new Date(at + 1000).toISOString() }] },
      { ...workflow, workflowExecutionInfo: { ...workflowExecutionInfo, execution: { workflowId: "checkout", runId: "other" } } },
      { ...workflow, workflowExecutionInfo: { ...workflowExecutionInfo, status: "RUNNING" } }] },
  { target: { service: "grafana", host, namespace: "tenant", uid: "main" }, scope: "dashboards:read",
    url: "https://" + host + "/apis/dashboard.grafana.app/v1/namespaces/tenant/dashboards/main", raw: dashboard,
    facts: { state: "manual", binding: "mapped", signal: "dashboard" },
    bad: [{ ...dashboard, metadata: { ...dashboard.metadata, name: "other" } }, { ...dashboard, metadata: { ...dashboard.metadata, namespace: "other" } }] },
  { target: { service: "tempo", host, traceId, serviceName: "api" }, scope: "traces:read",
    url: "https://" + host + "/api/traces/" + traceId, raw: trace,
    facts: { state: "manual", binding: "mapped", signal: "spanErrors", value: 1 },
    bad: [{ resourceSpans: [...trace.resourceSpans, { resource: { attributes: [{ key: "service.name", value: { stringValue: "other" } }] },
      scopeSpans: [{ spans: [{ traceId: "1".repeat(32) }] }] }] }] },
  { target: { service: "loki", host, resource: "checkout", runId, repository, number }, scope: "logs:read",
    url: "https://" + host + "/neo/v1/loki/checkout", raw: vector(correlation, "4"),
    facts: { state: "failed", binding: "reported", signal: "http5xx", value: 4, sampledAt: at - 20_000 },
    bad: [{ ...vector(correlation, "4"), warnings: ["partial"] }, vector({ ...correlation, neo_revision: "b".repeat(40) }, "4"),
      vector({ ...correlation, neo_run: "other" }, "4"), vector({ ...correlation, neo_repo: "other/repo" }, "4"),
      vector({ ...correlation, neo_issue: "41" }, "4"), vector(correlation, "NaN"), vector(correlation, "0"), vector(correlation, "999999999999.000000001"),
      { status: "success", data: { resultType: "vector", result: [] } }] },
  ...metrics.map(([service, metric, signal, identity, value]) => {
    const raw = vector({ __name__: metric, ...identity }, value);
    return { target: { service, host, resource: "checkout", limit: 50 }, scope: "metrics:read",
      url: "https://" + host + "/neo/v1/" + service + "/checkout", raw,
      facts: { state: (service === "clickhouse" ? "failed" : "manual") as ServiceSummary["state"], binding: "mapped" as const, signal, value: Number(value), limit: 50, sampledAt: at - 20_000 },
      bad: [vector({ __name__: "other" }, "3"), vector({ __name__: metric, ...identity, neo_account: "other" }, "3"),
        vector({ __name__: metric, ...identity }, value, at / 1000 + 1), vector({ __name__: metric, ...identity }, value, at / 1000 - 301),
        { ...raw, data: { ...raw.data, result: [...raw.data.result, ...raw.data.result] } }] };
  }),
];

function selection(sample: typeof samples[number], index: number) {
  return { project, environment, name: "priority-" + index, account, credentialRef: "PRIORITY_READ_" + index,
    revision, scope: sample.scope, target: sample.target };
}

for (const [index, sample] of samples.entries()) test(sample.scope + " fixes scope and projects " + sample.target.service, () => {
  const input = selection(sample, index);
  const plan = servicePlan(input);
  expect(plan.url).toBe(sample.url);
  expect(plan.connection).toMatchObject({ scopes: [sample.scope], maxCostMicros: 0, maxCallsPerMinute: 1 });
  expect(plan.connection.actions).toEqual([{ name: "evidence", method: "GET", path: new URL(sample.url).pathname,
    scope: sample.scope, schemaHash: plan.request.schemaHash, costMicros: 0 }]);
  expect(normalizeService(plan, sample.raw, at, "read")).toMatchObject({ ...sample.facts, service: sample.target.service, source: "read", count: 1 });
  expect(() => servicePlan({ ...input, scope: "fixture.read" })).toThrow("selection");
  for (const raw of [...sample.bad, {}, null]) expect(() => normalizeService(plan, raw, at, "read")).toThrow("response");
});

test("captureService keeps the eleven fixed read projections and omits provider text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "service-priority-"));
  const store = openConnectionStore(directory);
  try {
    for (const [index, sample] of samples.entries()) {
      const input = selection(sample, index);
      const plan = servicePlan(input);
      expect(store.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
      const credential = { value: "synthetic-token-" + index, scopes: [sample.scope], expiresAt: Date.now() + 60_000 };
      expect(store.rotate(plan.identity, 1, credential)).toEqual({ ok: true, revision: 2 });
      const { hostname, pathname } = new URL(sample.url);
      let calls = 0;
      await captureService({ root: directory, directory, selection: input, revision: 2 }, { live: true }, {
        now: () => at - index,
        read: (store, request, options) => {
          expect(request).toEqual({ ...plan.request, revision: 2 });
          return readConnection(store, request, {
            ...options, resolve: async (name) => {
              expect(name).toBe(hostname);
              return ["8.8.8.8"];
            },
            transport: async (url, init) => {
              calls++;
              expect(url).toBe("https://8.8.8.8" + pathname);
              expect(init.method).toBe("GET");
              expect(init.tls).toMatchObject({ serverName: hostname, rejectUnauthorized: true });
              expect(new Headers(init.headers).get("authorization") === "Bearer " + credential.value).toBe(true);
              return Response.json(sample.raw);
            },
          });
        },
      });
      expect(calls).toBe(1);
    }
    const summaries = readServiceSummary(directory, project, at, directory);
    expect(summaries).toHaveLength(samples.length);
    expect(JSON.stringify(summaries)).not.toMatch(/private|PRIORITY_READ|resourceVersion|deployment-9|synthetic|checkout/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("custom origins and fixed proxy subjects reject escape, query, IP, scheme, port and path", () => {
  const index = samples.findIndex(x => x.target.service === "redis");
  const input = selection(samples[index]!, index);
  for (const host of ["https://foo.com", "Foo.com", "foo.com:8443", "foo.com/", "foo.com?x", "127.0.0.1", "foo.local"]) {
    expect(() => servicePlan({ ...input, target: { ...input.target, host } })).toThrow("selection");
  }
  for (const resource of ["..", "%2e", "foo/bar", "foo?x", "foo#x"]) {
    expect(() => servicePlan({ ...input, target: { ...input.target, resource } })).toThrow("selection");
  }
});

test("Temporal separates a never-started overdue activity from ordinary pending work", () => {
  const sample = samples[3]!;
  const plan = servicePlan(selection(sample, 3));
  expect(normalizeService(plan, { workflowExecutionInfo }, at, "read")).toMatchObject({ state: "pending" });
  for (const pending of [{ ...activity, attempt: 2 }, { ...activity, lastWorkerIdentity: "fixture-worker" }, { ...activity, lastStartedTime: activity.scheduledTime },
    { ...activity, scheduledTime: new Date(at - 10_000).toISOString() }]) {
    expect(normalizeService(plan, { ...workflow, pendingActivities: [pending] }, at, "read")).toMatchObject({ state: "pending", signal: "scheduled" });
  }
});


test("Tempo counts selected service errors for canonical protobuf and hex IDs only", () => {
  const plan = servicePlan(selection(samples[5]!, 5));
  const selected = trace.resourceSpans[0]!;
  const resourceSpans = [
    { ...selected, scopeSpans: [{ spans: [{ traceId: Buffer.from(traceId, "hex").toString("base64"), status: { code: 2 } }] }] },
    { ...selected, resource: { attributes: [{ key: "service.name", value: { stringValue: "worker" } }] } },
  ];
  expect(normalizeService(plan, { resourceSpans }, at, "read")).toMatchObject({ signal: "spanErrors", value: 1 });
  expect(() => normalizeService(plan, { resourceSpans: resourceSpans.slice(1) }, at, "read")).toThrow("response");
});

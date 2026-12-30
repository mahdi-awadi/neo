import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readConnection, type ConnectionTransport } from "../src/engine/connection-client";
import { schemaHash } from "../src/engine/connections";
import { openConnectionStore } from "../src/engine/connection-store";
import { openLedger } from "../src/engine/ledger";
import { validateLoopInput } from "../src/engine/loop-validate";
import { servicePlan } from "../src/engine/service-adapters";
import { captureService, readServiceSummary } from "../src/engine/service-evidence";
import { openServiceMonitor } from "../src/engine/service-monitor";
import { loadMonitorScope } from "../src/engine/service-monitor-scope";
import { monitorStateKey, serviceMonitorState } from "../src/engine/service-monitor-state";
import { webhookKey } from "../src/engine/service-signals";
import { portfolioScope } from "../src/engine/workspace-portfolio";

const start = Date.UTC(2026, 8, 1, 12);
const revision = "a".repeat(40);
const project = "canary", environment = "dev", repository = "demo/canary", number = 42;
const runId = "16d175df-5e91-4eb6-925d-24df89be5f09";
const host = "services.example.com";
const tainted = "private-provider-text@example.invalid";
const signedKey = "synthetic-webhook-key-fixture-123456";
const scopeRoot = resolve(import.meta.dir, "..");
const clock = Date.now;
const cleanup: Array<() => void> = [];
afterEach(() => {
  Date.now = clock;
  for (const fn of cleanup.splice(0).reverse()) fn();
});

const workflowExecutionInfo = { execution: { workflowId: "checkout", runId }, status: "WORKFLOW_EXECUTION_STATUS_RUNNING" };
const issue = { repository_url: "https://api.github.com/repos/" + repository, number, state: "open", body: tainted };
function workflow(overdue: boolean) {
  return { workflowExecutionInfo, pendingActivities: [{ activityId: "payment", state: "PENDING_ACTIVITY_STATE_SCHEDULED",
    scheduledTime: new Date(Date.now() - (overdue ? 120_000 : 20_000)).toISOString(), attempt: 1 }] };
}
function vector(account: string, labels: Record<string, string>, value: string, age = 20_000) {
  return { status: "success", data: { resultType: "vector", result: [{
    metric: { neo_project: project, neo_env: environment, neo_account: account, neo_resource: "checkout", ...labels },
    value: [(Date.now() - age) / 1000, value],
  }] } };
}
const targets = {
  workflow: { task: "workflow", scope: "workflows:read",
    target: { service: "temporal", host, namespace: "canary", workflowId: "checkout", runId, activityId: "payment", overdueSeconds: 100 } },
  api: { task: "api", scope: "logs:read", target: { service: "loki", host, resource: "checkout", runId, repository, number } },
  database: { task: "database", scope: "metrics:read", target: { service: "postgres", host, resource: "checkout", limit: 50 } },
  deployment: { task: "deployment", scope: "deployments:read", target: { service: "coolify", host, applicationId: "7", deployment: "deployment-9" } },
  issue: { task: "issue", scope: "issues:read", target: { service: "githubIssue", repository, number } },
  event: { task: "ci", scope: "actions:read", target: { service: "github", repository, run: "74",
    webhook: { installationId: "99", keySha256: webhookKey(signedKey) } } },
};
type Role = keyof typeof targets;
const roles: Role[] = ["workflow", "api", "database", "deployment", "issue"];
const tokens = new Map(roles.map(role => [role, "synthetic-test-" + role]));

function fixture(selected: Role[] = roles, options: { maxPerPass?: number; freshMs?: number } = {}) {
  let now = start;
  Date.now = () => now;
  const temp = mkdtempSync(join(tmpdir(), "neo-monitor-test-"));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  const operator = join(temp, "operator");
  const workRoot = join(temp, "projects");
  const root = join(workRoot, project);
  mkdirSync(operator, { mode: 0o700 });
  mkdirSync(root, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", root], { cwd: temp }).exitCode).toBe(0);
  const ledgerPath = join(operator, "ledger.sqlite");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  const ledger = openLedger(ledgerPath);
  cleanup.push(() => ledger.close?.());
  const directory = join(operator, "connections");
  const store = openConnectionStore(directory);
  cleanup.push(() => store.close());
  const secretFile = join(directory, "webhook-event.key");
  const pins = selected.map(role => {
    const { task, scope, target } = targets[role];
    const selection = { project, environment, name: role, account: role, credentialRef: "MONITOR_" + role.toUpperCase(),
      revision, scope, target };
    const plan = servicePlan(selection);
    expect(store.configure(plan.connection)).toEqual({ ok: true, revision: 1 });
    if (role === "event") writeFileSync(secretFile, signedKey, { mode: 0o600 });
    else expect(store.rotate(plan.identity, 1, { value: tokens.get(role), scopes: [scope],
      expiresAt: start + 86_400_000 })).toEqual({ ok: true, revision: 2 });
    return { task, selection, grantRevision: role === "event" ? 1 : 2,
      ...(role === "event" ? { secretFile } : { intervalMs: 60_000 }) };
  });
  const scope = portfolioScope(project, root)!;
  const manifest = { version: 1, enabled: true, workerUids: [(process.geteuid?.() ?? 0) + 10_000],
    workRoot, operatorRoot: operator, directory, ledger: ledgerPath, maxPerPass: options.maxPerPass ?? 5,
    groups: [{ root, project, checkout: scope.stamp, environment, revision, freshMs: options.freshMs ?? 90_000,
      windowMs: 60_000, correlate: roles.every(role => selected.includes(role)), pins }] };
  const manifestPath = join(operator, "monitor.json");
  const save = (path = manifestPath) => writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
  save();
  const plans = pins.map(p => servicePlan(p.selection));
  const events = () => ledger.listEvents({ kind: "service-monitor-observed" });
  let resolutions = 0;
  let overdue = true;
  let databaseValue = "7";
  let logAge = 20_000;
  let logRun = runId;
  const calls: Role[] = [];
  let respond: ((role: Role) => Promise<Response | undefined> | Response | undefined) | undefined;
  const transport: ConnectionTransport = async (url, init) => {
    const plan = plans.find(p => p.connection.actions[0]!.path === new URL(url).pathname)!;
    const role = plan.identity.name as Role;
    const { hostname } = new URL(plan.url);
    expect(url).toBe("https://8.8.8.8" + plan.connection.actions[0]!.path);
    expect(init).toMatchObject({ method: "GET", redirect: "manual", tls: { serverName: hostname, rejectUnauthorized: true } });
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + tokens.get(role));
    calls.push(role);
    const response = await respond?.(role);
    if (response) return response;
    const bodies = {
      workflow: workflow(overdue), issue,
      api: vector("api", { neo_revision: revision, neo_run: logRun, neo_repo: repository, neo_issue: String(number) }, "4", logAge),
      database: vector("database", { __name__: "pg_stat_database_numbackends", datname: "checkout" }, databaseValue),
      deployment: { application_id: 7, deployment_uuid: "deployment-9", commit: revision, status: "finished", logs: tainted },
      event: null,
    };
    return Response.json(bodies[role]);
  };
  let onResolve: (() => void) | undefined;
  const reads = { resolve: async (name: string) => {
    expect(plans.some(p => new URL(p.url).hostname === name)).toBe(true);
    resolutions++;
    onResolve?.();
    return ["8.8.8.8"];
  }, transport };
  const open = (readOnly = false) => {
    const monitor = openServiceMonitor(manifestPath, { readOnly, ...reads });
    cleanup.push(() => monitor.close());
    return monitor;
  };
  return { open, save, manifest, manifestPath, plans, root, operator, workRoot, store, ledger, directory, events, calls,
    reads, onResolve: (fn: typeof onResolve) => { onResolve = fn; }, dnsCalls: () => resolutions, advance: (ms: number) => { now += ms; },
    respond: (fn: typeof respond) => { respond = fn; }, normalWorkflow: () => { overdue = false; },
    changeDatabaseValue: (value: string) => { databaseValue = value; }, setLogAge: (age: number) => { logAge = age; },
    setLogRun: (id: string) => { logRun = id; } };
}

test("five exact scoped observations form a bounded incident graph and survive restart without duplicate transitions", async () => {
  const f = fixture();
  const result = await f.open().tick();
  expect(result.results).toHaveLength(5);
  expect(result.results.every(x => x.outcome === "changed")).toBe(true);
  expect(f.calls.toSorted()).toEqual(roles.toSorted());
  const persisted = f.open(true).status();
  expect(persisted.groups[0]?.incident).toMatchObject({ state: "correlated",
    nodes: expect.arrayContaining([expect.objectContaining({ role: "database", state: "manual", value: 7, limit: 50 }),
      expect.objectContaining({ role: "api", source: "read", binding: "reported", value: 4 })]) });
  expect(f.events()).toHaveLength(5);
  expect(readServiceSummary(f.operator, project, Date.now(), f.directory, () => true, f.root, undefined, f.ledger)).toHaveLength(5);
  expect(JSON.stringify({ persisted, events: f.events(), result })).not.toMatch(/private-provider|synthetic-test|deployment-9|services\.example|neo_repo/);
  expect((await f.open().tick()).results).toEqual([]);
  f.advance(60_000);
  f.changeDatabaseValue("8");
  expect((await f.open().tick()).results.every(x => x.outcome === "refreshed")).toBe(true);
  expect(f.events()).toHaveLength(5);
  f.advance(60_000);
  f.normalWorkflow();
  expect((await f.open().tick()).results.filter(x => x.outcome === "changed")).toHaveLength(1);
  expect(f.events()).toHaveLength(6);
  expect(f.open(true).status().groups[0]?.incident?.state).toBe("no-current-incident");
  f.advance(90_001);
  expect(f.open(true).status().groups[0]?.pins.every(p => p.freshness === "stale")).toBe(true);
  expect(readServiceSummary(f.operator, project, Date.now(), f.directory, () => true, f.root, undefined, f.ledger)).toEqual([]);
});

test("mapped scope, exact pin and independent sample window are required for an incident", async () => {
  const f = fixture();
  f.setLogAge(70_000);
  await f.open().tick();
  expect(f.open(true).status().groups[0]?.incident).toMatchObject({ state: "partial", reasons: ["outside-window"] });
  f.advance(60_000);
  f.setLogRun("d2a46024-0e19-4535-ba8c-37070e7975df");
  await f.open().tick();
  expect(f.open(true).status().groups[0]?.pins.find(p => p.task === "api")).toMatchObject({ freshness: "unavailable" });
  const issuePin = f.manifest.groups[0]!.pins.find(p => p.task === "issue")!;
  const plan = servicePlan(issuePin.selection);
  const receipt = { ...plan.identity, account: plan.connection.account, url: plan.url, revision, observedAt: Date.now() + 1 };
  f.advance(1);
  await captureService({ root: f.root, directory: f.directory, selection: issuePin.selection, revision: 2 },
    { receipt, response: issue });
  expect(f.open(true).status().groups[0]?.pins.find(p => p.task === "issue")).toMatchObject({ freshness: "unavailable" });
  expect(f.store.revoke(plan.identity).ok).toBe(true);
  expect(f.open(true).status().groups[0]?.pins.find(p => p.task === "issue")).toMatchObject({ freshness: "unavailable", reason: "pin" });
  renameSync(f.root, f.root + "-old");
  mkdirSync(join(f.root, ".git"), { recursive: true });
  expect(f.open(true).status().groups[0]?.incident?.state).toBe("partial");
  expect(readServiceSummary(f.operator, project, Date.now(), f.directory, () => true, f.root, undefined, f.ledger)).toEqual([]);
});

test("one lease per due pin shares a small fair pass budget, backs off failures, and closes on recovery", async () => {
  const f = fixture(["issue", "deployment"], { maxPerPass: 1 });
  let release!: () => void;
  let sent!: () => void;
  const entered = new Promise<void>(r => { sent = r; });
  const held = new Promise<void>(r => { release = r; });
  f.respond(async () => { sent(); await held; return new Response(null, { status: 429 }); });
  const first = f.open().tick();
  await entered;
  const firstRole = f.calls[0];
  f.respond(() => new Response(null, { status: 429 }));
  expect((await f.open().tick()).results).toHaveLength(1);
  expect(f.calls[1]).not.toBe(firstRole);
  release();
  await first;
  expect(f.calls).toHaveLength(2);
  expect(f.events()).toHaveLength(0);
  f.advance(60_000);
  await f.open().tick();
  await f.open().tick();
  expect(f.calls).toHaveLength(4);
  expect(f.open(true).status().groups[0]?.pins.every(p => p.circuit === "open")).toBe(true);
  expect((await f.open().tick()).results).toEqual([]);
  f.advance(120_000);
  f.respond(undefined);
  expect(f.open(true).status().groups[0]?.pins.every(p => p.circuit === "half-open")).toBe(true);
  await f.open().tick();
  await f.open().tick();
  expect(f.events()).toHaveLength(2);
  expect(f.open(true).status().groups[0]?.pins.every(p => p.circuit === "closed")).toBe(true);
});

test("hold, unsafe manifests, stale pins and mid-read scope changes prevent effects", async () => {
  const f = fixture(["issue"]);
  const monitor = f.open();
  f.manifest.enabled = false;
  f.save();
  expect((await monitor.tick()).results).toEqual([]);
  expect((await f.open().tick()).results).toEqual([]);
  expect(f.dnsCalls()).toBe(0);
  f.manifest.enabled = true;
  f.save();
  chmodSync(f.manifestPath, 0o644);
  expect(() => f.open()).toThrow();
  chmodSync(f.manifestPath, 0o600);
  linkSync(f.manifestPath, f.manifestPath + ".alias");
  expect(() => f.open()).toThrow();
  rmSync(f.manifestPath + ".alias");
  f.manifest.workerUids.push(process.geteuid?.() ?? 0);
  f.save();
  expect(() => f.open()).toThrow();
  f.manifest.workerUids.pop();
  f.save();
  const solo = join(f.operator, "config.json");
  writeFileSync(solo, JSON.stringify({ solo: { enabled: true } }), { mode: 0o600 });
  expect((await f.open().tick()).results).toEqual([]);
  expect(f.dnsCalls()).toBe(0);
  rmSync(solo);
  f.respond(() => {
    writeFileSync(solo, JSON.stringify({ solo: { enabled: true } }), { mode: 0o600 });
    return Response.json(issue);
  });
  await f.open().tick();
  expect(f.calls).toEqual(["issue"]);
  expect(f.events()).toEqual([]);
  expect(readServiceSummary(f.root, project, Date.now(), f.directory, undefined, undefined, undefined, f.ledger)).toEqual([]);
});

test("a revoked due pin cannot starve the next eligible pin with a one-read budget", async () => {
  const f = fixture(["issue", "deployment"], { maxPerPass: 1 });
  const scope = loadMonitorScope(f.manifestPath);
  const [revoked, eligible] = scope.pins.toSorted((a, b) => a.ref.localeCompare(b.ref));
  expect(f.store.revoke(revoked!.plan.identity, 2).ok).toBe(true);
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "changed", ref: eligible!.ref });
  expect(f.calls).toEqual([eligible!.plan.identity.name as Role]);
});

test("a poll reuses the store quota and cannot advance evidence after revocation during DNS", async () => {
  const f = fixture(["issue"]);
  const plan = f.plans[0]!;
  const live = await readConnection(f.store, { ...plan.request, revision: 2 }, { solo: false, ...f.reads });
  expect(live.ok).toBe(true);
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "unavailable", reason: "rate" });
  expect(f.calls).toEqual(["issue"]);
  expect(f.events()).toEqual([]);
  f.advance(60_000);
  f.onResolve(() => { expect(f.store.revoke(plan.identity, 2).ok).toBe(true); });
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "held" });
  expect(f.calls).toEqual(["issue"]);
  expect(f.events()).toEqual([]);
  expect(f.open(true).status().groups[0]?.pins[0]).toMatchObject({ freshness: "unavailable", reason: "pin" });
});

test("an expired lease reconciles a committed observation once and invalid state blocks reads", async () => {
  const f = fixture(["issue"]);
  const scope = loadMonitorScope(f.manifestPath);
  const pin = scope.pins[0]!;
  const leases = serviceMonitorState(f.ledger, scope.id, new Set([pin.ref]));
  const lease = leases.reserve(pin, Date.now(), Date.now() + 55_000, () => true)!;
  await captureService({ root: f.root, directory: f.directory, selection: pin.selection, revision: pin.grantRevision },
    { live: true }, { admitted: () => true,
      monitor: { ref: pin.ref, checkout: pin.scope.checkout, lease, freshMs: pin.scope.freshMs },
      read: (store, input, flags) => readConnection(store, input, { ...flags, ...f.reads }) });
  expect(f.events()).toEqual([]);
  expect((await f.open().tick()).results).toEqual([]);
  f.advance(55_001);
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "changed" });
  expect(f.events()).toHaveLength(1);
  expect(f.calls).toEqual(["issue"]);
  expect((await f.open().tick()).results).toEqual([]);
  f.ledger.setMeta(monitorStateKey, { id: scope.id, rows: [{ ref: pin.ref, failures: -1 }] }, Date.now());
  f.advance(60_000);
  await expect(f.open().tick()).rejects.toThrow();
  expect(() => f.open(true).status()).toThrow();
  expect(f.dnsCalls()).toBe(1);
  expect(f.events()).toHaveLength(1);
});

test("existing-only store and status opens never create missing state", () => {
  const f = fixture(["issue"]);
  const monitor = f.open(true);
  const missing = join(f.operator, "missing");
  expect(() => openConnectionStore(missing, { existing: true })).toThrow();
  expect(existsSync(missing)).toBe(false);
  const db = join(f.directory, "connections.sqlite");
  renameSync(db, db + ".hold");
  try {
    expect(() => monitor.status()).toThrow();
    expect(() => f.open(true)).toThrow();
    expect(existsSync(db)).toBe(false);
  } finally { renameSync(db + ".hold", db); }
});

test("signed GitHub intake verifies the original bytes and deduplicates replay across restart", async () => {
  const f = fixture(["event"]);
  const timestamp = new Date(Date.now()).toISOString();
  const repo = { full_name: repository, id: 33 };
  const body = JSON.stringify({ action: "completed", installation: { id: 99 }, repository: repo,
    workflow_run: { id: 74, run_attempt: 1, head_sha: revision, updated_at: timestamp, status: "completed",
      conclusion: "success", pull_requests: [], repository: repo, head_repository: repo } });
  const signature = "sha256=" + createHmac("sha256", signedKey).update(body).digest("hex");
  expect((await f.open().event("event", { body: body + " ", signature })).outcome).toBe("unavailable");
  expect((await f.open().event("event", { body, signature })).outcome).toBe("changed");
  f.advance(30_000);
  expect((await f.open().event("event", { body, signature })).outcome).toBe("replayed");
  expect(f.events()).toHaveLength(1);
  expect(f.open(true).status().groups[0]?.pins[0]).toMatchObject({ mode: "event", freshness: "fresh", observedAt: start });
  expect(JSON.stringify(f.events())).not.toMatch(/sha256=|synthetic-webhook|workflow_run/);
  expect(f.dnsCalls()).toBe(0);
  expect(f.calls).toEqual([]);
});

test("the checked-in recipe validates as a disabled script-only gate and an unsafe CLI subject is refused", async () => {
  const recipe = await Bun.file(join(scopeRoot, "docs/loops/service-monitor.example.json")).json();
  const f = fixture(["issue"]);
  const validated = validateLoopInput({ ...recipe, folder: f.operator }, { existingNames: [], root: dirname(f.operator) });
  expect(validated).toMatchObject({ def: { enabledByDefault: false, gate: { kind: "command", timeoutMs: 55_000 } } });
  expect(recipe.prompt).toBeUndefined();
  expect(recipe.folder).toBe("/opt/neo-monitor/neo");
  expect(recipe.gateCommand).toContain("--no-env-file");
  expect(recipe.gateCommand).toContain("--quiet");
  const command = Bun.spawnSync([process.execPath, "--no-env-file", join(scopeRoot, "tools/services/monitor.ts"), "status", "relative.json"], { cwd: scopeRoot });
  expect(command.exitCode).toBe(1);
  expect(JSON.parse(command.stdout.toString())).toEqual({ ok: false, reason: "service monitor refused" });
});

test("a fresh signed fact with expired lease publishes exactly once after a crash, without redelivery", async () => {
  const f = fixture(["event"]);
  const scope = loadMonitorScope(f.manifestPath);
  const pin = scope.pins[0]!;
  const repo = { full_name: repository, id: 33 };
  const body = JSON.stringify({ action: "completed", installation: { id: 99 }, repository: repo,
    workflow_run: { id: 74, run_attempt: 1, head_sha: revision, updated_at: new Date(Date.now()).toISOString(), status: "completed",
      conclusion: "failure", pull_requests: [], repository: repo, head_repository: repo } });
  const delivery = { body, signature: "sha256=" + createHmac("sha256", signedKey).update(body).digest("hex")};
  const state = serviceMonitorState(f.ledger, scope.id, new Set([pin.ref]));
  const lease = state.reserve(pin, Date.now(), Date.now() + 55_000, () => true)!;
  await captureService({ root: f.root, directory: f.directory, selection: pin.selection, revision: pin.grantRevision },
    { webhook: delivery, secret: signedKey }, { admitted: () => true,
      monitor: { ref: pin.ref, checkout: pin.scope.checkout, lease, freshMs: pin.scope.freshMs, delivery: schemaHash(delivery) } });
  expect(f.events()).toHaveLength(0);
  f.advance(60_000);
  expect(readServiceSummary(f.root, project, Date.now(), f.directory, undefined, undefined, undefined, f.ledger)).toEqual([]);
  await f.open().tick();
  expect(readServiceSummary(f.root, project, Date.now(), f.directory, undefined, undefined, undefined, f.ledger)[0])
    .toMatchObject({ state: "failed", source: "webhook" });
  await f.open().tick();
  expect(f.calls).toHaveLength(0);
  expect(f.dnsCalls()).toBe(0);
  expect(f.events()).toHaveLength(1);
  expect((await f.open().event("event", delivery)).outcome).toBe("replayed");
  expect(f.events()).toHaveLength(1);
  expect(f.open(true).status().groups[0]!.pins[0]).toMatchObject({freshness:"fresh"});
});

test.each([85_000, 80_000, Number.NaN])("%i ms vector age cannot regress or contradict an earlier scrape", async (age) => {
  const f = fixture(["database"]);
  f.changeDatabaseValue("88");
  await f.open().tick();
  expect(f.events()).toHaveLength(1);
  expect(readServiceSummary(f.root, project, Date.now(), f.directory, undefined, undefined, undefined, f.ledger)[0]).toMatchObject({ state: "failed", sampledAt: start - 20_000 });
  f.advance(60_000);
  f.respond(() => Response.json(vector("database", { __name__: "pg_stat_database_numbackends", datname: "checkout" }, "0", age)));
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "unavailable", reason: "response" });
  expect(f.calls).toHaveLength(2);
  expect(f.events()).toHaveLength(1);
  expect(readServiceSummary(f.root, project, Date.now(), f.directory, undefined, undefined, undefined, f.ledger)).toEqual([]);
  expect(f.open(true).status().groups[0]!.pins[0]).toMatchObject({ freshness: "unavailable" });
});

test("reconciliation releases an abandoned event lease without making a provider read", async () => {
  const f = fixture(["event"]);
  const scope = loadMonitorScope(f.manifestPath);
  const pin = scope.pins[0]!;
  const state = serviceMonitorState(f.ledger, scope.id, new Set([pin.ref]));
  expect(state.reserve(pin, Date.now(), Date.now() + 55_000, () => true)).toBeDefined();
  f.advance(55_001);
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "unavailable", reason: "interrupted" });
  expect(state.get(state.read(), pin.ref).lease).toBeUndefined();
  expect((await f.open().tick()).results).toEqual([]);
  expect(f.events()).toHaveLength(0);
  expect(f.dnsCalls()).toBe(0);
});

test("an identical producer sample clears a transport failure without advancing freshness or publishing recovery", async () => {
  const f = fixture(["database"], { freshMs: 180_000 });
  await f.open().tick();
  f.advance(60_000);
  f.respond(() => new Response(null, { status: 429 }));
  await f.open().tick();
  expect(f.open(true).status().groups[0]!.pins[0]).toMatchObject({ freshness: "unavailable" });
  f.advance(60_000);
  f.respond(() => Response.json(vector("database", { __name__: "pg_stat_database_numbackends", datname: "checkout" }, "7", 140_000)));
  expect((await f.open().tick()).results[0]).toMatchObject({ outcome: "refreshed" });
  expect(f.events()).toHaveLength(1);
  expect(f.open(true).status().groups[0]!.pins[0]).toMatchObject({ freshness: "fresh", sampledAt: start - 20_000 });
  f.advance(40_000);
  expect(f.open(true).status().groups[0]!.pins[0]).toMatchObject({ freshness: "stale" });
});


test("Workspace requires the latest settled checkpoint even during and after an abandoned refresh", async () => {
  const f = fixture(["issue"], { freshMs: 240_000 });
  await f.open().tick();
  const scope = loadMonitorScope(f.manifestPath);
  const pin = scope.pins[0]!;
  const state = serviceMonitorState(f.ledger, scope.id, new Set([pin.ref]));
  const view = () => readServiceSummary(f.operator, project, Date.now(), f.directory, undefined, f.root, undefined, f.ledger);
  expect(view()).toHaveLength(1);
  expect(readServiceSummary(f.operator, project, Date.now(), f.directory, undefined, f.root)).toEqual([]);

  f.advance(60_000);
  expect(state.reserve(pin, Date.now(), Date.now() + 55_000, () => true)).toBeDefined();
  expect(view()).toEqual([]);
  f.advance(55_001);
  expect(view()).toEqual([]);
  expect((await f.open().tick()).results[0]).toMatchObject({outcome: "unavailable", reason: "interrupted"});
  expect(view()).toEqual([]);

  f.advance(60_000);
  expect((await f.open().tick()).results[0]).toMatchObject({outcome: "changed"});
  expect(view()).toHaveLength(1);
  const checkpoint = f.ledger.getMeta(monitorStateKey)!.value as {id: string; rows: [{success: {digest: string}}]};
  checkpoint.rows[0].success.digest = "e".repeat(64);
  f.ledger.setMeta(monitorStateKey, checkpoint, Date.now());
  expect(view()).toEqual([]);
});

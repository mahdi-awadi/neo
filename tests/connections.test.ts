import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { verifySignedBody, createWorkflowRehearsal, createConnectionRehearsal, inspectConnection, schemaHash, type Connection, type ConnectionRequest } from "../src/engine/connections";
import { alwaysStripped, scrubWorkerEnv } from "../src/engine/worker-env";

const digest = schemaHash({ type: "object", properties: { state: { type: "string" } } });
const settings: Connection = {
  project: "one", environment: "dev", name: "build", provider: "example", account: "account-A",
  endpoint: "https://build.example.invalid", credentialRef: "ONE_BUILD", version: "v1.0.3",
  scopes: ["status.read", "status.write"], maxCallsPerMinute: 2, maxCostMicros: 0,
  actions: [
    { name: "status", method: "GET", path: "/v1/builds", scope: "status.read", schemaHash: digest, costMicros: 0 },
    { name: "retry", method: "POST", path: "/v1/retry", scope: "status.write", schemaHash: digest, costMicros: 0 },
  ],
};
const request: ConnectionRequest = { project: "one", environment: "dev", name: "build", action: "status", schemaHash: digest };
const good = { status: 200, elapsedMs: 5, body: '{"state":"ok"}' };
const synthetic = "never-print-this-placeholder";
const granted = (name: string) => ({ value: synthetic + name, scopes: settings.scopes });
const ok = <T extends { ok: boolean }>(result: T) => {
  if (!result.ok) throw Error("unexpected denial " + JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
};

test("scope, action, schema and budget must all match before a recording is allowed", () => {
  expect(schemaHash({ properties: { state: { type: "string" } }, type: "object" })).toBe(digest);
  expect(inspectConnection(settings, request)).toEqual({ ok: true });
  expect(inspectConnection(settings, request, true).ok).toBe(false);
  for (const change of [{ project: "two" }, { environment: "production" }, { name: "other" }, { action: "unknown" },
    { schemaHash: schemaHash({ type: "array" }) }, { method: "POST" }, { endpoint: "https://different.example.invalid" }]) {
    expect(inspectConnection(settings, { ...request, ...change }).ok).toBe(false);
  }
  for (const change of [{ scopes: ["status.write"] }, { credentialRef: "Bearer " + synthetic }, { credentialRef: "AKIA" + "A".repeat(16) }, { token: synthetic },
    { maxCallsPerMinute: 0 }, { maxCostMicros: -1 }, { version: "latest" }, { actions: [...settings.actions, settings.actions[0]] },
    ...[{ path: "/../admin" }, { path: "//elsewhere" }, { path: "/bad%2Fpath" }, { method: "DELETE" }, { costMicros: 1 }]
      .map(change => ({ actions: [{ ...settings.actions[0], ...change }] }))]) {
    const denial = inspectConnection({ ...settings, ...change }, request);
    expect(denial.ok).toBe(false);
    expect(JSON.stringify(denial)).not.toContain(synthetic);
  }
});

test("same names are isolated, worker keys stripped, rotations and revocations invalidate pending work", () => {
  const second: Connection = { ...settings, project: "two", credentialRef: "TWO_BUILD" };
  const used: string[] = [];
  let rotation = 0;
  const lab = createConnectionRehearsal({ credential(ref) {
    used.push(ref);
    return granted(ref === settings.credentialRef ? ref + rotation : ref);
  } });
  ok(lab.configure(settings));
  expect(lab.configure({ ...second, credentialRef: settings.credentialRef }).ok).toBe(false);
  ok(lab.configure(second));
  ok(lab.configure({ ...settings, environment: "production", credentialRef: "ONE_PROD" }));
  const worker = lab.worker(settings, "claude");
  expect(Object.keys(worker)).toEqual(["enqueue"]);
  expect(worker.enqueue({ ...request, project: "two" }).ok).toBe(false);
  expect(lab.worker(settings, "claude").enqueue({ ...request, environment: "production" }).ok).toBe(false);
  expect(used).toEqual([]);
  const t = ok(lab.worker(settings, "claude").enqueue(request));
  ok(lab.run(t.ticket, [good]));
  expect(new Set(used)).toEqual(new Set([settings.credentialRef]));
  const queued = ok(lab.worker(settings, "claude").enqueue(request));
  rotation++;
  expect(lab.run(queued.ticket, [good])).toEqual({ ok: false, reason: "rotated" });
  const a = ok(lab.worker(settings, "codex").enqueue(request));
  const b = ok(lab.worker(second, "codex").enqueue({ ...request, project: "two" }));
  lab.revoke(settings);
  ok(lab.configure(settings));
  expect(lab.run(a.ticket, [good]).ok).toBe(false);
  ok(lab.run(b.ticket, [good]));
  const relayKeys = alwaysStripped({ relayKeys: [], connections: [settings, second] });
  for (const mode of ["strip", "report"] as const) {
    expect(scrubWorkerEnv({ ONE_BUILD: synthetic, TWO_BUILD: synthetic, NORMAL: "ok" },
      { engineKeys: new Set(), inherit: relayKeys, relayKeys, mode }).env).toEqual({ NORMAL: "ok" });
  }
  expect(JSON.stringify(lab.activity())).not.toContain(synthetic);
  expect(JSON.stringify(lab.activity())).not.toContain(settings.credentialRef);
});

test("MCP pins both local binary and tool schema and applies one policy to both SDK recordings", () => {
  const tool = { ...settings.actions[0], method: "MCP", path: "build_status", access: "read" };
  const server = { ...settings, endpoint: "stdio:sha256:" + "a".repeat(64), actions: [tool] };
  for (const endpoint of ["stdio:npx server@latest", "stdio:/tmp/server", "http://api.example.invalid",
    "https://localhost", "https://10.0.0.1", "https://[::1]", "https://user:pass@api.example.invalid",
    "https://api.example.invalid/path", "https://api.example.invalid?secret=1"]) {
    expect(inspectConnection({ ...server, endpoint }, request).ok).toBe(false);
  }
  for (const adapter of ["claude", "codex"] as const) {
    const lab = createConnectionRehearsal({ credential: granted });
    ok(lab.configure(server));
    const a = ok(lab.worker(settings, adapter).enqueue(request));
    expect(a.review).toBe(false);
    expect(lab.worker(settings, adapter).enqueue({ ...request, action: "newTool" }).ok).toBe(false);
    expect(lab.worker(settings, adapter).enqueue({ ...request, schemaHash: schemaHash({}) }).ok).toBe(false);
    ok(lab.configure({ ...server, actions: [{ ...tool, access: "write" }] }));
    expect(lab.run(a.ticket, [good]).ok).toBe(false);
    const write = ok(lab.worker(settings, adapter).enqueue(request, "effect-1"));
    expect(write.review).toBe(true);
    expect(lab.run(write.ticket, [good]).ok).toBe(false);
    ok(lab.configure({ ...server, endpoint: settings.endpoint }));
    const read = ok(lab.worker(settings, adapter).enqueue(request));
    expect(lab.run(read.ticket, [{ ...good, status: 302, body: "https://10.0.0.1" }]).ok).toBe(false);
    const hostile = ok(lab.worker(settings, adapter).enqueue(request));
    const denied = lab.run(hostile.ticket, [{ ...good, body: JSON.stringify({ state: "ok", command: "execute " + synthetic }) }]);
    expect(denied.ok).toBe(false);
    expect(JSON.stringify([denied, lab.activity()])).not.toContain(synthetic);
  }
});

test("solo denial, missing authorization and provider failures do not leak secrets", () => {
  for (const credential of [() => undefined, () => ({ value: synthetic, scopes: [] }), () => { throw Error(synthetic); }]) {
    const lab = createConnectionRehearsal({ credential });
    ok(lab.configure(settings));
    expect(lab.worker(settings, "claude").enqueue(request).ok).toBe(false);
    expect(JSON.stringify(lab.activity())).not.toContain(synthetic);
  }
  const solo = createConnectionRehearsal({ solo: true, credential: () => { throw Error("must never resolve"); } });
  ok(solo.configure(settings));
  expect(solo.worker(settings, "codex").enqueue(request)).toEqual({ ok: false, reason: "solo" });
});

test("safe pagination, response limits, read backoff and aggregate rate and cost ceilings", () => {
  let now = 1;
  const lab = createConnectionRehearsal({ credential: granted, now: () => now });
  ok(lab.configure(settings));
  const read = () => ok(lab.worker(settings, "codex").enqueue(request)).ticket;
  const page = { ...good, body: '{"state":"ok","nextCursor":"opaque_key"}' };
  const success = ok(lab.run(read(), [page, { ...good, cursor: "opaque_key" }]));
  expect(success.pages).toBe(2);
  expect(JSON.stringify(success)).not.toContain("opaque_key");
  expect(lab.run(read(), [good])).toMatchObject({ ok: false, reason: "rate" });
  now += 60_000;
  expect(lab.run(read(), [{ ...page, body: '{"state":"ok","nextCursor":"https://169.254.169.254"}' }]).ok).toBe(false);
  expect(lab.run(read(), [{ ...good, body: " ".repeat(65536) + good.body }]).ok).toBe(false);
  now += 60_000;
  expect(lab.run(read(), [{ ...good, status: 429 }])).toMatchObject({ ok: false, reason: "backoff" });
  expect(lab.run(read(), [good])).toMatchObject({ ok: false, reason: "backoff" });
  now += 60_000;
  ok(lab.configure({ ...settings, maxCostMicros: 1, actions: [{ ...settings.actions[0], costMicros: 1 }] }));
  ok(lab.run(read(), [good]));
  expect(lab.run(read(), [good])).toMatchObject({ ok: false, reason: "cost" });
});

test("writes require approval and an effect ID, ambiguous results are quarantined and never replayed", () => {
  const lab = createConnectionRehearsal({ credential: granted });
  ok(lab.configure(settings));
  const write = { ...request, action: "retry" };
  expect(lab.worker(settings, "codex").enqueue(write).ok).toBe(false);
  const a = ok(lab.worker(settings, "claude").enqueue(write, "first"));
  const b = ok(lab.worker(settings, "codex").enqueue(write, "first"));
  ok(lab.approve(a.ticket));
  ok(lab.approve(b.ticket));
  expect(lab.run(a.ticket, [{ ...good, elapsedMs: 120000 }])).toMatchObject({ ok: false, reason: "quarantined" });
  expect(lab.run(a.ticket, [good]).ok).toBe(false);
  expect(lab.run(b.ticket, [good]).ok).toBe(false);
  expect(lab.worker(settings, "claude").enqueue(write, "first").ok).toBe(false);
  expect(lab.quarantined()).toEqual([a.ticket]);
  const c = ok(lab.worker(settings, "codex").enqueue(write, "second"));
  ok(lab.approve(c.ticket));
  ok(lab.run(c.ticket, [good]));
  expect(lab.worker(settings, "claude").enqueue(write, "second").ok).toBe(false);
});


test("signed GitHub completion recordings require the raw body, repo, timestamp and new attempt", () => {
  const now = Date.parse("2026-06-18T12:00:00Z");
  const repo = "workspace/example";
  const feed = createWorkflowRehearsal({ repo, secret: synthetic, now: () => now });
  const run = { id: 42, run_attempt: 1, updated_at: new Date(now).toISOString(), conclusion: "failure" };
  const body = (overrides = {}, full_name = repo) => JSON.stringify({
    action: "completed", repository: { full_name }, workflow_run: { ...run, ...overrides, title: synthetic },
  });
  const sign = (raw: string) => "sha256=" + createHmac("sha256", synthetic).update(raw).digest("hex");
  const raw = body();
  expect(verifySignedBody(raw, sign(raw), synthetic)).toBe(true);
  expect(verifySignedBody(" " + raw, sign(raw), synthetic)).toBe(false);
  expect(verifySignedBody(raw, sign(raw), "")).toBe(false);
  expect(feed.receive(raw, "sha256=bad").ok).toBe(false);
  for (const invalid of ["not JSON", " ".repeat(32_768) + raw, body({}, "other/example"),
    body({ updated_at: new Date(now - 301_000).toISOString() }), body({ updated_at: new Date(now + 301_000).toISOString() }),
    body({ id: 0 }), body({ conclusion: "malicious" })]) {
    expect(feed.receive(invalid, sign(invalid)).ok).toBe(false);
  }
  expect(feed.receive(raw, sign(raw))).toEqual({ ok: true, runId: 42, attempt: 1, conclusion: "failure" });
  expect(feed.receive(raw, sign(raw))).toMatchObject({ ok: false, reason: "duplicate" });
  const next = body({ run_attempt: 2 });
  expect(feed.receive(next, sign(next)).ok).toBe(true);
});

test("malformed recordings and invalid clocks do not bypass limits", () => {
  let now = 1;
  const lab = createConnectionRehearsal({ credential: granted, now: () => now });
  ok(lab.configure(settings));
  const ticket = () => ok(lab.worker(settings, "codex").enqueue(request)).ticket;
  expect(lab.run(ticket(), [null]).ok).toBe(false);
  expect(lab.run(ticket(), [{ ...good, elapsedMs: "1" }]).ok).toBe(false);
  expect(lab.run(ticket(), [good]).ok).toBe(true);
  now = NaN;
  expect(lab.run(ticket(), [good]).ok).toBe(false);
});

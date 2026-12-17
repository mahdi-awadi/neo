import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionSolo, readConnection, type ConnectionTransport } from "../src/engine/connection-client";
import { openConnectionStore } from "../src/engine/connection-store";
import { schemaHash, type Connection } from "../src/engine/connections";

const cases: (() => void)[] = [];
afterEach(() => { for (const end of cases.splice(0)) end(); });
const tool = {
  name: "get_status", inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false },
};
const settings: Connection = {
  name: "build", project: "one", environment: "dev", provider: "example", account: "a",
  endpoint: "https://api.example.com", version: "1.0.0", scopes: ["build.read"], credentialRef: "BUILD_READ",
  maxCallsPerMinute: 12, maxCostMicros: 0,
  actions: [{ name: "status", method: "GET", path: "/api/status", scope: "build.read", schemaHash: schemaHash({}), costMicros: 0 }],
};
const mcp: Connection = { ...settings, actions: [{ ...settings.actions[0]!, method: "MCP", path: tool.name, access: "read", schemaHash: schemaHash(tool) }] };
function fixture(c = settings) {
  const dir = mkdtempSync(join(tmpdir(), "conn-client-"));
  const store = openConnectionStore(dir);
  cases.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const credential = { value: "synthetic-" + crypto.randomUUID(), scopes: c.scopes, expiresAt: Date.now() + 60000 };
  expect(store.configure(c).ok).toBe(true);
  expect(store.rotate(c, 1, credential).ok).toBe(true);
  const request = { name: c.name, project: c.project, environment: c.environment,
    action: c.actions[0]!.name, schemaHash: c.actions[0]!.schemaHash, revision: 2 };
  return { dir, store, request, credential };
}
const fake = (transport: ConnectionTransport) => ({ solo: false, transport, resolve: async () => ["8.8.8.8"] });

test("loopback HTTP verifies a real GET, approved host, credential, and blocked redirect without any provider", async () => {
  const { store, request, credential } = fixture();
  const received: { method: string; auth: boolean; host: string | null; path: string }[] = [];
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    received.push({ method: req.method, auth: req.headers.get("authorization") === "Bearer " + credential.value,
      host: req.headers.get("host"), path: new URL(req.url).pathname });
    if (received.length > 1) return new Response(null, { status: 302, headers: { location: "/must-not-follow" } });
    return Response.json({ state: "healthy" });
  } });
  try {
    const opts = fake(async (url, init) => {
      expect(url).toBe("https://8.8.8.8/api/status");
      expect(init.tls).toMatchObject({ serverName: "api.example.com", rejectUnauthorized: true });
      return fetch("http://127.0.0.1:" + service.port + new URL(url).pathname, init);
    });
    expect(await readConnection(store, request, opts)).toEqual({ ok: true, body: { state: "healthy" } });
    expect((await readConnection(store, request, opts)).ok).toBe(false);
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({ method: "GET", auth: true, host: "api.example.com", path: "/api/status" });
    expect(JSON.stringify(store.activity())).not.toContain(credential.value);
  } finally { service.stop(true); }
});

test("unbound fields, Solo, rotated/revoked credentials, private DNS answers and loose grant files stop before transport", async () => {
  const { store, request, credential, dir } = fixture();
  let calls = 0;
  const opts = fake(async () => { calls++; return Response.json({}); });
  expect((await readConnection(store, request, { ...opts, solo: true })).ok).toBe(false);
  for (const patch of [{ project: "other" }, { environment: "production" as const }, { schemaHash: schemaHash([]) },
    { revision: 0 }, { path: "/admin" }, { name: "unknown" }, { action: "unknown" }]) {
    expect((await readConnection(store, { ...request, ...patch }, opts)).ok).toBe(false);
  }
  for (const address of ["127.0.0.1", "169.254.169.254", "10.0.0.2", "::1", "::ffff:192.168.1.2", "not-an-IP"]) {
    expect((await readConnection(store, request, { ...opts, resolve: async () => ["8.8.8.8", address] })).ok).toBe(false);
  }
  const file = join(dir, readdirSync(dir).find(x => x.startsWith("grant-"))!);
  chmodSync(file, 0o644);
  expect((await readConnection(store, request, opts)).ok).toBe(false);
  chmodSync(file, 0o600);
  expect((await readConnection(store, request, { ...opts, resolve: async () => {
    store.rotate(settings, 2, credential);
    return ["8.8.8.8"];
  } })).ok).toBe(false);
  expect((await readConnection(store, { ...request, revision: 3 }, { ...opts, resolve: async () => {
    store.revoke(settings);
    return ["8.8.8.8"];
  } })).ok).toBe(false);
  expect(calls).toBe(0);
});

test("failed requests hide token echoes, errors and unsafe bodies, and throttle across reopened handles", async () => {
  const { store, dir, request, credential } = fixture();
  for (const transport of [
    async () => { throw Error(credential.value); },
    async () => Response.json({ echo: credential.value }),
    async () => Response.json({ large: "0".repeat(1_100_000) }),
    async () => new Response("{}"),
    async () => Response.json({ ok: false }, { status: 429 }),
  ]) {
    const result = await readConnection(store, request, fake(transport));
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, store.activity()])).not.toContain(credential.value);
  }
  const b = openConnectionStore(dir);
  let calls = 0;
  try {
    expect((await readConnection(b, request, fake(async () => { calls++; return Response.json({}); }))).ok).toBe(false);
    expect(calls).toBe(0);
  } finally { b.close(); }
});

test("persist the call limit, suppress in-flight results after revocation, and respect config.json Solo", async () => {
  const { store, request, dir } = fixture({ ...settings, maxCallsPerMinute: 1 });
  expect(connectionSolo(dir)).toBe(false);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ solo: { enabled: true } }));
  expect(connectionSolo(dir)).toBe(true);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ solo: {} }));
  expect(() => connectionSolo(dir)).toThrow();
  let calls = 0;
  const opts = fake(async () => { calls++; return Response.json({}); });
  expect((await readConnection(store, request, opts)).ok).toBe(true);
  expect((await readConnection(store, request, opts)).ok).toBe(false);
  expect(calls).toBe(1);
  const second = fixture();
  expect((await readConnection(second.store, second.request, fake(async () => {
    second.store.revoke(settings);
    return Response.json({ state: "ok" });
  }))).ok).toBe(false);
});

test("MCP negotiates the pinned server and exact reviewed tools before a bounded zero-argument read", async () => {
  for (const scenario of ["ok", "version", "schema", "extra", "malicious", "wrong-id", "revoke"]) {
    const { store, request } = fixture(mcp);
    const calls: string[] = [];
    const result = await readConnection(store, request, fake(async (url, init) => {
      expect(url).toBe("https://8.8.8.8/mcp");
      expect(init.method).toBe("POST");
      const rpc = JSON.parse(String(init.body));
      calls.push(rpc.method);
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: scenario === "wrong-id" ? 0 : rpc.id, result },
        { headers: { "Mcp-Session-Id": "session-123" } });
      if (rpc.method === "initialize") return reply({ protocolVersion: rpc.params.protocolVersion,
        serverInfo: { name: mcp.provider, version: scenario === "version" ? "other" : mcp.version }, capabilities: { tools: {} } });
      expect(new Headers(init.headers).get("Mcp-Session-Id")).toBe("session-123");
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        if (scenario === "revoke") store.revoke(settings);
        return reply({ tools: scenario === "extra" ? [tool, { ...tool, name: "new" }]
          : scenario === "schema" ? [{ ...tool, inputSchema: { type: "string" } }] : [tool] });
      }
      expect(rpc.params).toEqual({ name: tool.name, arguments: {} });
      return reply({ content: scenario === "malicious"
        ? [{ type: "resource_link", uri: "http://localhost" }] : [{ type: "text", text: '{"state":"ok"}' }] });
    }));
    if (scenario === "ok") expect(result).toEqual({ ok: true, body: { state: "ok" } });
    else expect(result.ok).toBe(false);
    expect(calls.includes("tools/call")).toBe(["ok", "malicious"].includes(scenario));
  }
});

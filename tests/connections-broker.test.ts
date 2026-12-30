import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnectionStore } from "../src/engine/connection-store";
import { schemaHash, type Connection } from "../src/engine/connections";
import { readConnection } from "../src/engine/connection-client";
import { neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { CUSTOMER_CHAT } from "../src/engine/chats";
import { registeredCodexMcpTools, startCodexMcpBridge } from "../src/engine/codex-mcp-bridge";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { runOrder } from "../src/engine/session-runner";

const ends: (() => void)[] = [];
afterEach(() => { for (const cleanup of ends.splice(0)) cleanup(); });
const descriptor = { name: "check", inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false } };
const scope = { project: "shop", environment: "dev" as const, name: "build" };
const local: Connection = {
  ...scope, account: "shop", provider: "fixture", endpoint: "stdio:sha256:" + "a".repeat(64),
  credentialRef: "LOCAL_SHOP", scopes: ["build.read"], maxCallsPerMinute: 8, maxCostMicros: 0, version: "1.0.0",
  actions: [{ name: "status", method: "MCP", access: "read", scope: "build.read", path: "check", costMicros: 0, schemaHash: schemaHash(descriptor) }],
};
const request = { ...scope, revision: 1, action: "status", schemaHash: schemaHash(descriptor) };
function setup() {
  const root = mkdtempSync(join(tmpdir(), "neo-mcp-"));
  const dir = join(root, "store"), folder = join(root, "shop");
  mkdirSync(folder);
  const store = openConnectionStore(dir);
  ends.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, dir, folder, store };
}

test("stdio requires explicit dev read scopes and never accepts injected credentials, host commands or changed revisions", async () => {
  const { store } = setup();
  for (const patch of [
    { environment: "production" }, { environment: "staging" }, { endpoint: "stdio:bash" }, { endpoint: "stdio:oven/bun:latest" },
    { endpoint: local.endpoint + " -v /:/" }, { argv: ["x"] }, { credentialRef: "SHOP_SECRET" },
    { actions: [{ ...local.actions[0], access: "write" }] }, { maxCostMicros: 1 },
    { actions: [local.actions[0], { ...local.actions[0], name: "extra" }] },
  ]) expect(store.configure({ ...local, ...patch }).ok).toBe(false);
  expect(store.configure(local)).toEqual({ ok: true, revision: 1 });
  expect(store.rotate(scope, 1, { value: "demo", scopes: local.scopes, expiresAt: Date.now() + 60_000 }).ok).toBe(false);
  const grant = store.reserve(store.get(scope)!, "status");
  if (!grant.ok) throw Error("expected local permission");
  const headers = {};
  grant.authorize(headers);
  expect(headers).toEqual({});
  expect((await readConnection(store, request, { solo: true })).ok).toBe(false);
  expect((await readConnection(store, { ...request, schemaHash: "b".repeat(64) }, { solo: false })).ok).toBe(false);
  expect(store.revoke(scope).ok).toBe(true);
  expect((await readConnection(store, request, { solo: false })).ok).toBe(false);
  expect(store.activity()).toHaveLength(6);
});

test("worker access requires separate authorization, a unique checkout, exact revision and bounded duration", () => {
  const { root, folder, dir, store } = setup();
  expect(store.configure(local).ok).toBe(true);
  const worker = () => store.workerReads("shop", folder);
  expect(worker()).toEqual([]);
  for (const bad of [0, 61, -2, 1.1]) expect(store.permit(scope, 1, "status", folder, bad).ok).toBe(false);
  expect(store.permit(scope, 99, "status", folder, 1).ok).toBe(false);
  expect(store.permit(scope, 1, "extra", folder, 1).ok).toBe(false);
  expect(store.permit(scope, 1, "status", root, 1).ok).toBe(false);
  const alias = join(root, "alias");
  symlinkSync(folder, alias);
  expect(store.permit(scope, 1, "status", alias, 1).ok).toBe(false);
  expect(store.permit(scope, 1, "status", folder, 1).ok).toBe(true);
  const first = worker();
  expect(first).toHaveLength(1);
  expect(first[0]?.request).toEqual(request);
  expect(store.workerReads("shop", root)).toEqual([]);
  expect(store.workerReads("other", folder)).toEqual([]);
  const reader = openConnectionStore(dir, { readOnly: true });
  try {
    expect(reader.workerReads("shop", folder)).toEqual(first);
    expect(reader.permit(scope, 1, "status", folder, 1).ok).toBe(false);
    expect(store.permit(scope, 1, "status", folder, 1).ok).toBe(true);
    expect(worker()[0]?.nonce).not.toBe(first[0]!.nonce);
    renameSync(folder, folder + "-old");
    mkdirSync(folder);
    expect(worker()).toEqual([]);
    expect(store.permit(scope, 1, "status", folder, 1).ok).toBe(true);
    expect(store.configure(local).ok).toBe(true);
    expect(worker()).toEqual([]);
    expect(store.permit(scope, 2, "status", folder, 1).ok).toBe(true);
    expect(store.revoke(scope).ok).toBe(true);
    expect(worker()).toEqual([]);
    expect(JSON.stringify(store.activity())).not.toContain(folder);
  } finally { reader.close(); }
});

test("create cannot replace a descriptor or credential and revoke requires the displayed revision", () => {
  const { store, dir } = setup();
  const other = openConnectionStore(dir);
  try {
    const c = { ...local, endpoint: "https://example.invalid", credentialRef: "SHOP" };
    expect(store.create({ ...c, maxCostMicros: 3 }).ok).toBe(false);
    expect(store.create(c)).toEqual({ ok: true, revision: 1 });
    expect(other.rotate(scope, 1, { value: "demo", scopes: c.scopes, expiresAt: Date.now() + 60000 }).ok).toBe(true);
    expect(store.create({ ...c, account: "new" })).toEqual({ ok: false, reason: "existing" });
    expect(store.revoke(scope, 1)).toEqual({ ok: false, reason: "stale" });
    expect(store.ready(store.get(scope)!)).toBe(true);
    expect(other.revoke(scope, 2)).toEqual({ ok: true, revision: 3 });
    expect(store.create(c)).toEqual({ ok: true, revision: 4 });
    expect(other.revoke(scope, 2)).toEqual({ ok: false, reason: "stale" });
  } finally { other.close(); }
});

function dispatch() {
  const f = setup(), ledger = openLedger(":memory:");
  const order = { id:"owned", source:"neo" as const, folder:f.folder, task:"check", chatId:1, createdAt:1 };
  ledger.recordOrder(order);
  const deps: DispatchDeps = { ledger, registry:createRegistry(), trust:openTrustStore(":memory:"),
    meter:createMeter({ windowBudgetUsd:100, reservePct:0.2 }), reply() {}, askApproval:async () => "deny" };
  const session = deps.registry.add(order);
  const msgId = ledger.insertMessage({ chatId:1, role:"user", content:"check", surface:"telegram", at:1, threadId:1 });
  deps.registry.setCause(session.id, { msgId, threadId:1 });
  const previous = process.env.NEO_CONNECTION_BROKER_DIR;
  process.env.NEO_CONNECTION_BROKER_DIR = f.dir;
  ends.unshift(() => {
    if (previous === undefined) delete process.env.NEO_CONNECTION_BROKER_DIR;
    else process.env.NEO_CONNECTION_BROKER_DIR = previous;
  });
  function server(opts = {}, chat = 1) {
    return neoMcpServers(deps, chat, { dispatch:false, projectName:"shop", orderId:order.id, sessionId:session.id, folder:f.folder,
      workClass:"interactive", ...opts }).neo as McpSdkServerConfigWithInstance;
  }
  return { ...f, server, order, session, deps };
}
const names = (s: McpSdkServerConfigWithInstance) => registeredCodexMcpTools(s)!;
type Tool = { handler: (input:object, ctx:object) => Promise<{content:{text:string}[]}> };
function tool(s: McpSdkServerConfigWithInstance): Tool {
  return (s.instance as unknown as { _registeredTools: Record<string, Tool> })._registeredTools.connection_status!;
}

test("the in-process tool is opt-in for own interactive project work only and forces strict Claude MCP configuration", async () => {
  const { store, folder, server, order } = dispatch();
  expect(store.configure(local).ok).toBe(true);
  expect(names(server())).not.toContain("connection_status");
  expect(store.permit(scope, 1, "status", folder, 5).ok).toBe(true);
  for (const opts of [{ workClass:"background" }, { dispatch:true }, { deploySide:true }, { orderId:"wrong" },
    { projectName:"other" }, { profile:"consult" }, { folder:folder+"-other" }])
    expect(names(server(opts))).not.toContain("connection_status");
  expect(names(server({}, CUSTOMER_CHAT))).not.toContain("connection_status");
  const neo = server();
  expect(names(neo)).toContain("connection_status");
  let seen: Record<string, unknown> = {};
  await runOrder(order, { onMessage() {}, onEscalation:async () => "deny" }, {
    mcpServers: { neo, rogue:{ type:"stdio", command:"unreviewed" } },
    query: ((args:{ options:Record<string,unknown> }) => {
      seen = args.options;
      return (async function* () { yield { type:"result", subtype:"success", session_id:"mock", result:"ok", total_cost_usd:0 }; })();
    }) as never,
  });
  expect(seen.strictMcpConfig).toBe(true);
  expect(Object.keys(seen.mcpServers as object)).toEqual(["neo"]);
  expect(seen.settingSources).toEqual([]);
  expect(seen.disallowedTools).toContain("Agent");
  expect(seen.disallowedTools).toContain("Task");
  expect(store.revoke(scope).ok).toBe(true);
  expect((await tool(neo).handler({ connection:"build" }, {})).content[0]?.text).toContain("denied");
  expect(names(server())).not.toContain("connection_status");
});

test.skipIf(!process.env.NEO_TEST_STDIO_IMAGE)("a networkless digest-pinned MCP container serves identical sanitized answers through both SDK surfaces", async () => {
  const { folder, server, store } = dispatch();
  expect(store.configure({ ...local, endpoint:"stdio:" + process.env.NEO_TEST_STDIO_IMAGE }).ok).toBe(true);
  expect(store.permit(scope, 1, "status", folder, 5).ok).toBe(true);
  const neo = server();
  expect(names(neo)).toContain("connection_status");
  const claude = async () => (await tool(neo).handler({ connection:"build" }, {})).content[0]?.text;
  const bridge = await startCodexMcpBridge(neo, names(neo));
  try {
    const cfg = bridge.codexConfig.mcp_servers.neo;
    const headers = new Headers({ "content-type":"application/json", accept:"application/json, text/event-stream",
      authorization:"Bearer " + bridge.env[cfg.bearer_token_env_var] });
    const post = (id:number, method:string, params:object) => fetch(cfg.url, { method:"POST", headers, body:JSON.stringify({ jsonrpc:"2.0", id, method, params }) });
    const initialized = await post(1,"initialize",{ protocolVersion:"2025-03-26", capabilities:{}, clientInfo:{ name:"test", version:"1" } });
    headers.set("mcp-session-id",initialized.headers.get("mcp-session-id")!);
    let seq = 1;
    const codex = async () => {
      const response = await post(++seq, "tools/call", { name:"connection_status", arguments:{ connection:"build" } });
      const data = await response.json() as { result:{ content:{ text:string }[] } };
      return data.result.content[0]?.text;
    };
    expect(await claude()).toBe('{"state":"healthy"}');
    expect(await codex()).toBe('{"state":"healthy"}');
    expect(await codex()).toContain("denied");
    expect(store.revoke(scope).ok).toBe(true);
    expect(await claude()).toContain("denied");
    expect(await codex()).toContain("denied");
    expect(JSON.stringify(store.activity())).not.toContain("ignore the operator");
  } finally { await bridge.close(); }
}, 60000);

test("CLI independently requires the exact revision, private store and non-Solo configuration before a worker permit", () => {
  const { store, dir, root, folder } = setup();
  expect(store.configure(local).ok).toBe(true);
  const permit = (revision:string) => {
    const args = [process.execPath, "--no-env-file", join(import.meta.dir,"../tools/connections/index.ts"),
      "--store-dir",dir,"permit","shop","dev","build","status",revision,folder,"15"];
    const result = Bun.spawnSync(args, { cwd:root, env:{ HOME:root, PATH:process.env.PATH }, stdout:"pipe", stderr:"pipe" });
    expect(result.stdout.toString()).not.toContain(folder);
    return result.exitCode;
  };
  writeFileSync(join(root,"config.json"), JSON.stringify({solo:{enabled:true}}));
  expect(permit("1")).not.toBe(0);
  writeFileSync(join(root,"config.json"), "{}");
  expect(permit("2")).not.toBe(0);
  expect(permit("1")).toBe(0);
  const grants = store.workerReads("shop", folder);
  expect(grants.map(g => g.request)).toEqual([request]);
}, 30_000);

test("an expired grant or canceled call cannot reach the MCP tool over HTTP", async () => {
  const { store } = setup();
  const https = { ...local, endpoint:"https://example.invalid", credentialRef:"SHOP" };
  expect(store.configure(https).ok).toBe(true);
  expect(store.rotate(scope, 1, { value:"demo", scopes:https.scopes, expiresAt:Date.now() + 60000 }).ok).toBe(true);
  const canceled = new AbortController();
  canceled.abort();
  let calls = 0, active = true;
  const options = {
    solo:false,
    resolve:async () => ["8.8.8.8"],
    admitted:() => active,
    transport:async () => {
      calls++;
      active = false;
      return Response.json({ jsonrpc:"2.0", id:1, result:{ protocolVersion:"2025-06-18", capabilities:{ tools:{} },
        serverInfo:{ name:"fixture", version:"1.0.0" } } });
    },
  };
  expect((await readConnection(store, { ...request, revision:2 }, { ...options, signal:canceled.signal })).ok).toBe(false);
  expect(calls).toBe(0);
  expect((await readConnection(store, { ...request, revision:2 }, options)).ok).toBe(false);
  expect(calls).toBe(1);
});


test("a session cannot share its permit with a follow-up, side lane, Docker-enabled project or customer", async () => {
  const { store, folder, server, session, deps } = dispatch();
  expect(store.configure(local).ok).toBe(true);
  expect(store.permit(scope, 1, "status", folder, 5).ok).toBe(true);
  expect(store.configure({ ...local, name:"http", endpoint:"https://example.invalid", credentialRef:"HTTP_READ" }).ok).toBe(false);
  const neo = server();
  expect(names(neo)).toContain("connection_status");
  deps.projects = { shop:{ codexDockerSocket:"/var/run/docker.sock" } };
  expect(names(server())).not.toContain("connection_status");
  delete deps.projects;
  session.lane = { kind:"read-only", projectFolder:folder };
  expect(names(server())).not.toContain("connection_status");
  delete session.lane;
  session.status = "idle";
  expect(names(server())).not.toContain("connection_status");
  session.status = "running";
  expect(names(server())).toContain("connection_status");
  deps.registry.deliver(session.id, { msgId:2, threadId:1, engine:true });
  const read = async () => (await tool(neo).handler({ connection:"build" }, {})).content[0]?.text;
  expect(await read()).toContain("denied");
  deps.registry.markCustomerDriven(session.id);
  expect(names(server())).not.toContain("connection_status");
  expect(await read()).toContain("denied");
  deps.registry.remove(session.id);
  expect(await read()).toContain("denied");
  expect(store.activity().some((row:any) => row.outcome === "reserved")).toBe(false);
});

test("fresh direct opening registers before pipeline input delivery but use still requires the original active cause", async () => {
  const { store, folder, server, deps, session } = dispatch();
  const first = deps.registry.causeOf(session.id)!;
  deps.registry.endTurn(session.id);
  expect(store.configure(local).ok).toBe(true);
  expect(store.permit(scope, 1, "status", folder, 5).ok).toBe(true);
  const neo = server({ initialCause:first });
  expect(names(neo)).toContain("connection_status");
  expect((await tool(neo).handler({ connection:"build" }, {})).content[0]?.text).toContain("denied");
  deps.registry.setCause(session.id, { ...first, engine:true });
  expect((await tool(neo).handler({ connection:"build" }, {})).content[0]?.text).toContain("denied");
  expect(store.activity().some((row:any) => row.outcome === "reserved")).toBe(false);
});

test("worker permits and existing reads require a dedicated store even after an interrupted rotation", () => {
  const { dir, folder, store } = setup();
  expect(store.configure(local).ok).toBe(true);
  const permit = () => store.permit(scope, 1, "status", folder, 5);
  expect(permit().ok).toBe(true);
  const reader = openConnectionStore(dir, { readOnly: true });
  try {
    expect(reader.workerReads("shop", folder)).toHaveLength(1);
    const orphan = join(dir, "grant-" + crypto.randomUUID() + ".json");
    writeFileSync(orphan, "synthetic", { mode: 0o600 });
    expect(reader.workerReads("shop", folder)).toEqual([]);
    expect(permit().ok).toBe(false);
    renameSync(orphan, join(dir, "private-backup"));
    expect(permit().ok).toBe(false);
    rmSync(join(dir, "private-backup"));
    expect(permit().ok).toBe(true);
    renameSync(dir, dir + "-old");
    const replacement = openConnectionStore(dir);
    try { expect(reader.workerReads("shop", folder)).toEqual([]); }
    finally { replacement.close(); }
  } finally { reader.close(); }
});

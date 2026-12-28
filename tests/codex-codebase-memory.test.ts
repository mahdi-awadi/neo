import { afterEach, expect, test } from "bun:test";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { CodexOptions } from "@openai/codex-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { codexBinaryPath, registerCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import { configureWorkerNetwork } from "../src/engine/worker-network";
import { READ_ONLY_DENY_TOOLS } from "../src/engine/model-resolver";
import type { Order } from "../src/types";

const reads = ["search_graph", "search_code", "get_architecture", "get_code_snippet", "trace_path", "query_graph", "detect_changes"];
const order = (folder = "/tmp"): Order => ({ id: "memory", source: "neo", folder, task: "read the graph", chatId: 1, createdAt: 1 });
const workspace = async () => ({ config: undefined, env: {} });
const thread = (id: string | null = null) => ({ id, async runStreamed() {
  return { events: (async function* () {
    if (!id) yield { type: "thread.started", thread_id: "memory-thread" };
    yield { type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } };
  })() };
} });
const client = () => ({ startThread: () => thread(), resumeThread: (id: string) => thread(id) });
const configured = (): RunDeps => ({ provider: "codex", workerPath: "project", codebaseMemoryBin: "/configured/codebase-memory", codexWorkspaceFactory: workspace } as RunDeps);
afterEach(() => configureWorkerNetwork(undefined));

test("Codex codebase-memory exposes the finite native reads alongside the Neo bridge", async () => {
  const neo = createSdkMcpServer({ name: "neo", version: "1", tools: [tool("probe", "probe", {}, async () => ({ content: [] }))] });
  registerCodexMcpTools(neo, ["probe"]);
  let options: CodexOptions | undefined;
  const events: Array<{ name: string; data: any }> = [];
  const messages: string[] = [];
  const result = await runOrder(order(), { onMessage: text => messages.push(text), onEscalation: async () => "deny", onEvent: (name, data) => events.push({ name, data }) }, {
    ...configured(), mcpServers: { neo, "codebase-memory": { type: "stdio", command: "/ignored/ambient", args: ["--unsafe"] }, foreign: { type: "stdio", command: "foreign" } },
    codexFactory: async value => { options = value; return client() as never; },
  });
  expect(result.ok).toBe(true);
  const servers = options!.config!.mcp_servers as any;
  expect(servers["codebase-memory"]).toEqual({ command: "/configured/codebase-memory", args: [], enabled_tools: reads, tools: Object.fromEntries(reads.map(name => [name, { approval_mode: "approve" }])) });
  expect(servers.neo.tools.probe.approval_mode).toBe("approve");
  expect(servers.foreign).toBeUndefined();
  expect(events.find(event => event.name === "worker_mcp_unavailable")?.data.servers).toEqual(["foreign"]);
  expect(messages.some(message => /unavailable:.*codebase-memory/.test(message))).toBe(false);
});

test("Codex codebase-memory clears the unsupported-MCP warning for the supported server", async () => {
  const warnings: any[] = [];
  await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny", onEvent: (name, data) => { if (name === "worker_compat_warning") warnings.push(data); } }, {
    ...configured(), mcpServers: { "codebase-memory": { type: "stdio", command: "/old/definition" } }, codexFactory: async () => client() as never,
  });
  expect(warnings.some(warning => warning.unsupported.includes("mcpServers"))).toBe(false);
});

test("Codex codebase-memory requires a configured binary and an eligible authority profile", async () => {
  const excluded: RunDeps[] = [
    { codebaseMemoryBin: undefined }, { codebaseMemoryBin: " \t" }, { workerPath: undefined },
    { workerPath: "consult" }, { workerPath: "ingress" }, { restrictedWorkerNetwork: true },
    { sandbox: { network: { strictAllowlist: true, allowedDomains: [] } } },
    { codexSandboxMode: "read-only" }, { disallowedTools: [...READ_ONLY_DENY_TOOLS] },
  ];
  for (const overlay of excluded) {
    let options: CodexOptions | undefined;
    await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, {
      ...configured(), ...overlay,
      query: (() => (async function* () { yield { type: "result", subtype: "success", session_id: "governed", result: "read", total_cost_usd: 0 }; })()) as never,
      codexFactory: async value => { options = value; return client() as never; },
    });
    expect((options?.config?.mcp_servers as any)?.["codebase-memory"]).toBeUndefined();
  }
});

test("Codex codebase-memory does not grant query authority to customer orders or the sole status broker", async () => {
  const neo = createSdkMcpServer({ name: "neo", version: "1", tools: [tool("connection_status", "status", {}, async () => ({ content: [] }))] });
  registerCodexMcpTools(neo, ["connection_status"]);
  for (const [source, mcpServers] of [["customer", undefined], ["neo", { neo }]] as const) {
    let options: CodexOptions | undefined;
    await runOrder({ ...order(), source }, { onMessage() {}, onEscalation: async () => "deny" }, {
      ...configured(), mcpServers, codexFactory: async value => { options = value; return client() as never; },
    });
    expect((options!.config?.mcp_servers as any)?.["codebase-memory"]).toBeUndefined();
  }
});

test("the installed Codex parser retains the generated finite codebase-memory manifest", async () => {
  let options: CodexOptions | undefined;
  await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, {
    ...configured(), codebaseMemoryBin: "/bin/false", codexFactory: async value => { options = value; return client() as never; },
  });
  const server = (options!.config!.mcp_servers as any)["codebase-memory"];
  const home = mkdtempSync(join(tmpdir(), "codex-memory-parser-"));
  try {
    const config = [
      `mcp_servers.codebase-memory.command=${JSON.stringify(server.command)}`,
      `mcp_servers.codebase-memory.args=${JSON.stringify(server.args)}`,
      `mcp_servers.codebase-memory.enabled_tools=${JSON.stringify(server.enabled_tools)}`,
      ...Object.entries(server.tools).map(([name, value]) => `mcp_servers.codebase-memory.tools.${name}.approval_mode=${JSON.stringify((value as { approval_mode: string }).approval_mode)}`),
    ];
    // `mcp get` parses configuration without starting the executable or making a model call.
    const result = spawnSync(codexBinaryPath(), [...config.flatMap(value => ["-c", value]), "mcp", "get", "codebase-memory", "--json"], {
      env: { PATH: process.env.PATH, CODEX_HOME: home }, encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.transport).toMatchObject({ type: "stdio", command: "/bin/false", args: [] });
    expect(parsed.enabled_tools).toEqual(reads);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Codex codebase-memory does not promote an arbitrary stdio definition without the trusted binary", async () => {
  const events: any[] = [];
  let options: CodexOptions | undefined;
  await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny", onEvent: (name, data) => { if (name === "worker_mcp_unavailable") events.push(data); } }, {
    ...configured(), codebaseMemoryBin: undefined, mcpServers: { "codebase-memory": { type: "stdio", command: "/ambient/server" } },
    codexFactory: async value => { options = value; return client() as never; },
  });
  expect((options!.config?.mcp_servers as any)?.["codebase-memory"]).toBeUndefined();
  expect(events[0].servers).toEqual(["codebase-memory"]);
});

test("Codex codebase-memory isolates ambient configuration even without a native workspace profile", async () => {
  let threadOptions: any;
  await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, {
    ...configured(), codexFactory: async () => ({ ...client(), startThread: (value: any) => { threadOptions = value; return thread(); } }) as never,
  });
  // The existing profile-isolation path uses the private --ignore-user-config launcher;
  // it also suppresses the SDK's competing legacy sandbox override.
  expect(threadOptions.sandboxMode).toBeUndefined();
});

test("Codex codebase-memory survives successive turns on the same thread", async () => {
  const options: CodexOptions[] = [];
  const resumed: string[] = [];
  let settled = 0;
  let run: ReturnType<typeof startOrder>;
  run = startOrder(order(), { onMessage() {}, onEscalation: async () => "deny", onSettled: () => { if (++settled === 1) run.followUp("read again", "after-turn"); else run.close(); } }, {
    ...configured(), codexFactory: async value => { options.push(value); return { ...client(), resumeThread: (id: string) => { resumed.push(id); return thread(id); } } as never; },
  });
  expect((await run.done).ok).toBe(true);
  expect(resumed).toEqual(["memory-thread"]);
  expect(options).toHaveLength(2);
  for (const option of options) expect((option.config?.mcp_servers as any)?.["codebase-memory"].enabled_tools).toEqual(reads);
});

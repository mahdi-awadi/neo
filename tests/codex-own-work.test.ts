import { afterEach, expect, test } from "bun:test";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { CodexOptions } from "@openai/codex-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import { codexFullAccessConfig, prepareCodexWorkspace, type CodexWorkspaceOptions } from "../src/engine/codex-workspace";
import { configureWorkerNetwork } from "../src/engine/worker-network";
import { codexOwnWorkPolicy, configureCodexOwnWork, readCodexOwnWorkCfg, DEFAULT_CODEX_OWN_WORK_CFG } from "../src/engine/codex-own-work";
import { codexBinaryPath, registerCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { READ_ONLY_DENY_TOOLS } from "../src/engine/model-resolver";
import type { Order } from "../src/types";
import { recordCodexWorkerArgs } from "./record-worker-args";

const order = (): Order => ({ id: "own-work", source: "neo", folder: "/tmp", task: "test the project", chatId: 1, createdAt: 1 });
const thread = (id: string | null = null) => ({ id, async runStreamed() { return { events: (async function* () {
  if (!id) yield { type: "thread.started", thread_id: "own-work-thread" };
  yield { type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } };
})() }; } });
const client = () => ({ startThread: () => thread(), resumeThread: (id: string) => thread(id) });
const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };
afterEach(() => { configureWorkerNetwork(undefined); configureCodexOwnWork(undefined); });

async function captured(extra: RunDeps = {}) {
  let threadOptions: any;
  let options: CodexOptions | undefined;
  let preparation: { socket?: string; policy?: CodexWorkspaceOptions } | undefined;
  const result = await runOrder(order(), handlers, {
    provider: "codex", workerPath: "project",
    codexWorkspaceFactory: async (_folder, socket, _domains, policy) => {
      preparation = { socket, policy };
      return { config: codexFullAccessConfig(), env: {} };
    },
    codexFactory: async value => { options = value; return { ...client(), startThread: (value: any) => { threadOptions = value; return thread(); } } as never; },
    ...extra,
  });
  return { result, threadOptions, options: options!, preparation: preparation! };
}

test("ordinary Codex own-work defaults to full native execution without approval prompts across coding paths", async () => {
  for (const workerPath of [undefined, "dispatch", "project", "company", "loop", "handoff", "secretary"] as const) {
    const seen = await captured({ workerPath });
    expect(seen.result.ok).toBe(true);
    expect(seen.threadOptions.approvalPolicy).toBe("never");
    expect(seen.threadOptions.sandboxMode).toBeUndefined();
    expect(seen.threadOptions.networkAccessEnabled).toBeUndefined();
    expect(seen.options.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  }
  expect((await captured({ codexApprovalPolicy: "on-request" })).threadOptions.approvalPolicy).toBe("never");
});

test("ordinary Codex prepares automatic local Docker and direct development network independently", async () => {
  const seen = await captured();
  expect(seen.preparation.socket).toBe("/var/run/docker.sock");
  expect(seen.preparation.policy).toMatchObject({ sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true });
  expect(seen.options.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
});

test("the installed SDK sends one full profile through the private launcher on start and resume", async () => {
  const seen = await captured({ codexSandboxMode: "workspace-write", codexApprovalPolicy: "on-request", codexNetworkAccessEnabled: false });
  for (const resume of [false, true]) {
    const args = await recordCodexWorkerArgs(seen.options.config, seen.threadOptions, resume);
    expect(args.slice(0, 2)).toEqual(["exec", "--ignore-user-config"]);
    expect(args.includes("resume")).toBe(resume);
    expect(args.filter(arg => arg.startsWith("default_permissions="))).toEqual(['default_permissions=":danger-full-access"']);
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain("features.network_proxy=false");
    expect(args.some(arg => /^(?:--sandbox|sandbox_mode|sandbox_workspace_write|permissions\.)/.test(arg))).toBe(false);
  }
});

test("legacy workspace settings cannot re-enable the sandbox on a writable operator turn", async () => {
  for (const codexSandboxMode of ["workspace-write", "danger-full-access"] as const) {
    const seen = await captured({ codexSandboxMode, codexApprovalPolicy: "on-request", codexNetworkAccessEnabled: false });
    expect(seen.options.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
    expect(seen.threadOptions.approvalPolicy).toBe("never");
    expect(seen.threadOptions).not.toHaveProperty("sandboxMode");
    expect(seen.threadOptions).not.toHaveProperty("networkAccessEnabled");
  }
});

test("every incompatible Codex turn is refused before workspace preparation or SDK creation", async () => {
  let prepared = 0, clients = 0;
  const denied: RunDeps[] = [
    { codexDockerSocket: false }, { codexDockerSocket: "relative" }, { codexOwnWorkDenied: true },
    { restrictedWorkerNetwork: true }, { workerPath: "ingress" }, { workerPath: "unrecognized" },
    ...["consult", "judge", "review", "review-vote", "tester"].map(workerPath => ({ workerPath })),
    { blockOutsideWrites: true }, { sandbox: { enabled: true } },
    { sandbox: { network: { deniedDomains: ["*"] } } },
  ];
  for (const extra of denied) {
    const deps: RunDeps = {
      provider: "codex", workerPath: "project", ...extra,
      codexWorkspaceFactory: async () => { prepared++; return { env: {} }; },
      codexFactory: async () => { clients++; return client() as never; },
    };
    await expect(runOrder(order(), handlers, deps)).rejects.toThrow("Full Codex execution is not authorized");
    const session = startOrder(order(), handlers, { ...deps, resume: "existing" });
    session.close();
    expect(await session.done).toMatchObject({ ok: false, summary: expect.stringContaining("Full Codex execution is not authorized") });
  }
  expect(prepared).toBe(0);
  expect(clients).toBe(0);
});

test("a stale profile returned by workspace preparation cannot override the native full profile", async () => {
  const seen = await captured({
    codexWorkspaceFactory: async () => ({
      config: { default_permissions: "old", "permissions.old.extends": ":workspace", features: { network_proxy: true } },
      env: {},
    }),
  });
  expect(seen.options.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
});

test("raw full intent is refused when an opt-out or restricted lineage lacks full authority", async () => {
  for (const extra of [{ codexDockerSocket: false }, { codexOwnWorkDenied: true }, { restrictedWorkerNetwork: true }, { workerPath: "consult" }] as RunDeps[]) {
    await expect(captured({ codexSandboxMode: "danger-full-access", ...extra })).rejects.toThrow("Full Codex execution is not authorized");
  }
  configureCodexOwnWork({ ...DEFAULT_CODEX_OWN_WORK_CFG, enabled: false });
  await expect(captured({ codexSandboxMode: "danger-full-access" })).rejects.toThrow("Full Codex execution is not authorized");
});

test("authorized full execution retains the finite codebase-memory reads alongside Neo tools", async () => {
  const neo = createSdkMcpServer({ name: "neo", version: "1", tools: [tool("probe", "probe", {}, async () => ({ content: [] }))] });
  registerCodexMcpTools(neo, ["probe"]);
  const seen = await captured({ codexSandboxMode: "danger-full-access", codebaseMemoryBin: "/configured/codebase-memory", mcpServers: { neo } });
  const servers = seen.options.config?.mcp_servers as any;
  expect(servers["codebase-memory"]?.enabled_tools).toEqual(["search_graph", "search_code", "get_architecture", "get_code_snippet", "trace_path", "query_graph", "detect_changes"]);
  expect(servers.neo.tools.probe.approval_mode).toBe("approve");
});

test("native helpers inherit full execution without a scoped filesystem overlay", async () => {
  const seen = await captured({ codexPlanner: { model: "gpt-6-astra", effort: "high", instructions: "Plan." } });
  expect(seen.options.config).toMatchObject({ default_permissions: ":danger-full-access", "features.multi_agent": true });
  expect(typeof seen.options.config?.["agents.planner.config_file"]).toBe("string");
  expect(Object.keys(seen.options.config!).some(key => key.startsWith("permissions."))).toBe(false);
});

test("full workspace preparation selects the built-in without Git or socket permission tables", async () => {
  const workspace = await prepareCodexWorkspace("/no-such-project", "/run/candidate.sock", undefined, {
    sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true,
  }, () => { throw Object.assign(new Error("absent"), { code: "ENOENT" }); });
  expect(workspace.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  expect(workspace.env).toEqual({ DOCKER_HOST: "unix:///run/candidate.sock", DOCKER_CONTEXT: "" });
  expect(workspace.diagnostics).toEqual(["docker_socket_unavailable"]);
});

test("the installed Codex configuration parser accepts the full built-in without executing a shell", () => {
  const home = mkdtempSync(join(tmpdir(), "neo-full-parser-"));
  try {
    const config = codexFullAccessConfig();
    const result = spawnSync(codexBinaryPath(), [
      "-c", `default_permissions=${JSON.stringify(config.default_permissions)}`, "-c", "features.network_proxy=false",
      "-c", 'mcp_servers.parser_fixture.command="/bin/false"', "mcp", "get", "parser_fixture", "--json",
    ], { env: { PATH: process.env.PATH, CODEX_HOME: home }, encoding: "utf8" });
    // `mcp get` reads configuration only: no MCP server, model or full-access executor starts.
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).transport).toMatchObject({ type: "stdio", command: "/bin/false" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("automatic local Docker intent replaces inherited remote Docker routing even when unavailable", async () => {
  const seen = await captured({ env: { DOCKER_HOST: "tcp://production.invalid:2376", DOCKER_CONTEXT: "production" } });
  expect(seen.options.env?.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
  expect(seen.options.env?.DOCKER_CONTEXT).toBe("");
});

test("trusted local Docker routing survives env scrubbing without restoring other engine credentials", async () => {
  const seen = await captured({
    env: { DOCKER_HOST: "tcp://production.invalid:2376", DOCKER_CONTEXT: "production", ENGINE_PRIVATE_FIXTURE: "fixture" },
    envScrub: { engineKeys: new Set(["DOCKER_HOST", "DOCKER_CONTEXT", "ENGINE_PRIVATE_FIXTURE"]), relayKeys: new Set(), inherit: new Set(), mode: "strip" },
  });
  expect(seen.options.env?.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
  expect(seen.options.env?.DOCKER_CONTEXT).toBe("");
  expect(seen.options.env?.ENGINE_PRIVATE_FIXTURE).toBeUndefined();
});

test("an explicit project socket stays strict and replaces the automatic candidate", async () => {
  const seen = await captured({ codexDockerSocket: "/run/project-docker.sock" });
  expect(seen.preparation.socket).toBe("/run/project-docker.sock");
  expect(seen.preparation.policy?.optionalDockerSocket).toBe(false);
});

test("automatic socket absence keeps direct localhost development networking and local routing", async () => {
  const missing = "/tmp/neo-own-work-docker-socket-must-not-exist";
  const workspace = await prepareCodexWorkspace("/tmp", missing, undefined, {
    sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true,
  });
  expect(workspace.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  expect(workspace.env).toEqual({ DOCKER_HOST: `unix://${missing}`, DOCKER_CONTEXT: "" });
  expect(workspace.diagnostics).toEqual(["docker_socket_unavailable"]);
  expect(JSON.stringify(workspace.config)).not.toContain("unix_sockets");
});

test("Docker opt-out blocks a launch even with inherited remote routing", async () => {
  await expect(captured({ codexDockerSocket: false, env: { DOCKER_HOST: "tcp://production.invalid:2376", DOCKER_CONTEXT: "production" } }))
    .rejects.toThrow("Full Codex execution is not authorized");
});

test("disabled or malformed global policy cannot be widened by a project socket override", async () => {
  for (const raw of [{ enabled: false }, null, {}, "enabled", { enabled: true, dockerSocket: "tcp://production.invalid" }]) {
    configureCodexOwnWork(readCodexOwnWorkCfg(raw));
    await expect(captured({ codexDockerSocket: "/run/project-docker.sock" })).rejects.toThrow("Full Codex execution is not authorized");
  }
});

test("own-work configuration validates local paths, sanitizes warnings and copies installed values", () => {
  expect(readCodexOwnWorkCfg(undefined)).toEqual(DEFAULT_CODEX_OWN_WORK_CFG);
  expect(readCodexOwnWorkCfg({ enabled: true })).toEqual(DEFAULT_CODEX_OWN_WORK_CFG);
  const messages: string[] = [];
  for (const dockerSocket of ["relative", "unix:///run/docker.sock", "/run/unsafe\nvalue", null]) {
    expect(readCodexOwnWorkCfg({ enabled: true, dockerSocket }, message => messages.push(message)).enabled).toBe(false);
  }
  expect(messages).toHaveLength(4);
  expect(new Set(messages).size).toBe(1);
  expect(messages[0]).not.toContain("unsafe");
  const cfg = { enabled: true, dockerSocket: "/run/selected.sock" };
  configureCodexOwnWork(cfg);
  cfg.enabled = false; cfg.dockerSocket = "/run/changed.sock";
  expect(codexOwnWorkPolicy(order(), {})).toMatchObject({ fullAccess: true, dockerSocket: "/run/selected.sock" });
});

test("restricted lineage never receives automatic Docker or direct networking", () => {
  const overlays: RunDeps[] = [
    { codexOwnWorkDenied: true }, { restrictedWorkerNetwork: true }, { codexSandboxMode: "read-only" },
    { disallowedTools: [...READ_ONLY_DENY_TOOLS] }, { mainWorkspace: {} as never },
    { lane: { kind: "read-only", projectFolder: "/project" } },
    { sandbox: { network: { deniedDomains: ["*"] } } },
    ...["ingress", "consult", "judge", "review", "tester", "review-vote"].map(workerPath => ({ workerPath } as RunDeps)),
  ];
  for (const deps of overlays) expect(codexOwnWorkPolicy(order(), { codexDockerSocket: "/run/requested.sock", ...deps })).toEqual({ fullAccess: false });
  expect(codexOwnWorkPolicy({ source: "customer" }, {} as RunDeps).fullAccess).toBe(false);
  configureWorkerNetwork({ ownWork: "disabled" });
  expect(codexOwnWorkPolicy(order(), {}).fullAccess).toBe(false);
});

test("sole status-broker sessions keep their restricted policy after Docker setting is stripped", async () => {
  const neo = createSdkMcpServer({ name: "neo", version: "1", tools: [tool("connection_status", "status", {}, async () => ({ content: [] }))] });
  registerCodexMcpTools(neo, ["connection_status"]);
  await expect(captured({ mcpServers: { neo } })).rejects.toThrow("Full Codex execution is not authorized");
});

test("socket preparation uses canonical facts and distinguishes optional absence, DAC and non-socket", async () => {
  const options = { sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true } as const;
  const canonical = await prepareCodexWorkspace("/tmp", "/run/alias.sock", undefined, options, () => "/run/canonical.sock");
  expect(canonical.env).toEqual({ DOCKER_HOST: "unix:///run/canonical.sock", DOCKER_CONTEXT: "" });
  expect(canonical.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  for (const [code, diagnostic] of [["ENOENT", "docker_socket_unavailable"], ["EACCES", "docker_socket_inaccessible"], ["ENOTSOCK", "docker_socket_not_socket"]] as const) {
    const inspect = () => { throw Object.assign(new Error("untrusted host details"), { code }); };
    const unavailable = await prepareCodexWorkspace("/tmp", "/run/candidate.sock", undefined, options, inspect);
    expect(unavailable.diagnostics).toEqual([diagnostic]);
    expect(unavailable.env).toEqual({ DOCKER_HOST: "unix:///run/candidate.sock", DOCKER_CONTEXT: "" });
    expect(unavailable.config).toMatchObject({ features: { network_proxy: false } });
    expect(JSON.stringify(unavailable.config)).not.toContain("unix_sockets");
    await expect(prepareCodexWorkspace("/tmp", "/run/candidate.sock", undefined, { ...options, optionalDockerSocket: false }, inspect)).rejects.toThrow("Configured Codex Docker socket");
  }
});

test("follow-up Codex turns retain the same own-work policy and thread", async () => {
  const policies: CodexWorkspaceOptions[] = [];
  const approvals: string[] = [];
  const resumes: string[] = [];
  let settled = 0;
  let run: ReturnType<typeof startOrder>;
  run = startOrder(order(), { ...handlers, onSettled: () => { if (++settled === 1) run.followUp("again", "after-turn"); else run.close(); } }, {
    provider: "codex", workerPath: "project",
    codexWorkspaceFactory: async (_folder, _socket, _domains, policy) => { policies.push(policy!); return { config: codexFullAccessConfig(), env: {} }; },
    codexFactory: async () => ({ startThread: (value: any) => { approvals.push(value.approvalPolicy); return thread(); }, resumeThread: (id: string, value: any) => { resumes.push(id); approvals.push(value.approvalPolicy); return thread(id); } }) as never,
  });
  expect((await run.done).ok).toBe(true);
  expect(resumes).toEqual(["own-work-thread"]);
  expect(approvals).toEqual(["never", "never"]);
  expect(policies.map(value => value.directNetwork)).toEqual([true, true]);
  expect(policies.map(value => value.sandboxMode)).toEqual(["danger-full-access", "danger-full-access"]);
});

test("a held Codex turn preserves its native policy while queued inputs get fresh sequential launches", async () => {
  const barrier = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const enteredFirst = barrier();
  const releaseFirst = barrier();
  const policies: CodexWorkspaceOptions[] = [];
  const clients: CodexOptions[] = [];
  const approvals: string[] = [];
  const inputs: unknown[] = [];
  const resumes: string[] = [];
  const signals: AbortSignal[] = [];
  let active = 0;
  let maxActive = 0;
  let aborts = 0;
  let starts = 0;
  // This setter isolates engine-boot configuration in the fixture; it is not a production refresh API.
  configureCodexOwnWork({ ...DEFAULT_CODEX_OWN_WORK_CFG, dockerSocket: "/run/first.sock" });
  const run = startOrder(order(), handlers, {
    provider: "codex", workerPath: "project",
    codexWorkspaceFactory: async (_folder, _socket, _domains, policy) => {
      expect(active).toBe(0);
      policies.push({ ...policy! });
      return { config: codexFullAccessConfig(), env: {} };
    },
    codexFactory: async options => {
      expect(active).toBe(0);
      clients.push(options);
      const process = (id: string | null, threadOptions: { approvalPolicy: string }) => {
        approvals.push(threadOptions.approvalPolicy);
        return { id, async runStreamed(input: unknown, options?: { signal?: AbortSignal }) {
          return { events: (async function* () {
            const index = inputs.length;
            inputs.push(input);
            active++;
            maxActive = Math.max(maxActive, active);
            if (options?.signal) {
              signals.push(options.signal);
              options.signal.addEventListener("abort", () => { aborts++; }, { once: true });
            }
            try {
              if (!id) yield { type: "thread.started", thread_id: "held-thread" };
              if (index === 0) { enteredFirst.resolve(); await releaseFirst.promise; }
              yield { type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } };
            } finally { active--; }
          })() };
        } };
      };
      return {
        startThread: (options: { approvalPolicy: string }) => { starts++; return process(null, options); },
        resumeThread: (id: string, options: { approvalPolicy: string }) => { resumes.push(id); return process(id, options); },
      } as never;
    },
  });
  try {
    await Promise.race([enteredFirst.promise, run.done.then(() => { throw new Error("session ended before the held turn"); })]);
    expect(run.active?.()).toBe(true);
    run.followUp("queued-first", "after-turn");
    run.followUp("queued-second", "after-turn");
    expect(run.queued()).toBe(2);
    configureCodexOwnWork({ ...DEFAULT_CODEX_OWN_WORK_CFG });
    expect(policies).toHaveLength(1);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.config).toMatchObject({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
    expect(clients[0]!.env?.DOCKER_HOST).toBe("unix:///run/first.sock");
    expect(approvals).toEqual(["never"]);
    expect(signals[0]!.aborted).toBe(false);
  } finally {
    // Closing input acceptance drains the already accepted backlog without interrupting the held turn.
    run.close();
    releaseFirst.resolve();
  }
  const result = await run.done;
  expect(result).toMatchObject({ ok: true, sessionId: "held-thread" });
  expect(inputs).toEqual([order().task, "queued-first", "queued-second"]);
  expect(starts).toBe(1);
  expect(resumes).toEqual(["held-thread", "held-thread"]);
  expect(policies.map(policy => policy.sandboxMode)).toEqual(["danger-full-access", "danger-full-access", "danger-full-access"]);
  expect(clients.map(client => client.config?.default_permissions)).toEqual([":danger-full-access", ":danger-full-access", ":danger-full-access"]);
  expect(approvals).toEqual(["never", "never", "never"]);
  expect(clients.slice(1).map(client => client.env?.DOCKER_HOST)).toEqual(["unix:///var/run/docker.sock", "unix:///var/run/docker.sock"]);
  expect(clients).toHaveLength(3);
  expect(signals).toHaveLength(3);
  expect(signals.every(signal => !signal.aborted)).toBe(true);
  expect(aborts).toBe(0);
  expect(maxActive).toBe(1);
  expect(active).toBe(0);
});

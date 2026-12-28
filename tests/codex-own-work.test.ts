import { afterEach, expect, test } from "bun:test";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { CodexOptions } from "@openai/codex-sdk";
import { runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import { codexPermissionProfile, prepareCodexWorkspace, type CodexWorkspaceOptions } from "../src/engine/codex-workspace";
import { configureWorkerNetwork } from "../src/engine/worker-network";
import { codexOwnWorkPolicy, configureCodexOwnWork, readCodexOwnWorkCfg, DEFAULT_CODEX_OWN_WORK_CFG } from "../src/engine/codex-own-work";
import { registerCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { READ_ONLY_DENY_TOOLS } from "../src/engine/model-resolver";
import type { Order } from "../src/types";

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
      return { config: codexPermissionProfile(["/project/.git"], undefined, undefined, policy), env: {} };
    },
    codexFactory: async value => { options = value; return { ...client(), startThread: (value: any) => { threadOptions = value; return thread(); } } as never; },
    ...extra,
  });
  return { result, threadOptions, options: options!, preparation: preparation! };
}

test("ordinary Codex own-work defaults to no native approval prompts across coding paths", async () => {
  for (const workerPath of [undefined, "dispatch", "project", "company", "loop"] as const) {
    const seen = await captured({ workerPath });
    expect(seen.result.ok).toBe(true);
    expect(seen.threadOptions.approvalPolicy).toBe("never");
    expect(seen.threadOptions.sandboxMode).toBeUndefined();
  }
  expect((await captured({ codexApprovalPolicy: "on-request" })).threadOptions.approvalPolicy).toBe("on-request");
});

test("ordinary Codex prepares automatic local Docker and direct development network independently", async () => {
  const seen = await captured();
  expect(seen.preparation.socket).toBe("/var/run/docker.sock");
  expect(seen.preparation.policy).toMatchObject({ sandboxMode: "workspace-write", network: "public", directNetwork: true, optionalDockerSocket: true });
  expect(seen.options.config).toMatchObject({ features: { network_proxy: false }, "permissions.neo-project.extends": ":workspace" });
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
    sandboxMode: "workspace-write", network: "public", directNetwork: true, optionalDockerSocket: true,
  });
  expect(workspace.config).toMatchObject({ features: { network_proxy: false }, "permissions.neo-project.network.enabled": true });
  expect(workspace.env).toEqual({ DOCKER_HOST: `unix://${missing}`, DOCKER_CONTEXT: "" });
  expect(workspace.diagnostics).toEqual(["docker_socket_unavailable"]);
  expect(JSON.stringify(workspace.config)).not.toContain("unix_sockets");
});

test("explicit Docker false retains the native managed proxy and never inherits remote routing", async () => {
  const seen = await captured({ codexDockerSocket: false, env: { DOCKER_HOST: "tcp://production.invalid:2376", DOCKER_CONTEXT: "production" } });
  expect(seen.preparation.socket).toBeUndefined();
  expect(seen.preparation.policy?.directNetwork).toBe(false);
  expect(seen.options.config).toMatchObject({ features: { network_proxy: true }, "permissions.neo-project.network.allow_local_binding": false });
  expect(JSON.stringify(seen.options.config)).not.toContain("unix_sockets");
  expect(seen.options.env?.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
  expect(seen.options.env?.DOCKER_CONTEXT).toBe("");
});

test("disabled or malformed global policy cannot be widened by a project socket override", async () => {
  for (const raw of [{ enabled: false }, null, {}, "enabled", { enabled: true, dockerSocket: "tcp://production.invalid" }]) {
    configureCodexOwnWork(readCodexOwnWorkCfg(raw));
    const seen = await captured({ codexDockerSocket: "/run/project-docker.sock" });
    expect(seen.preparation.socket).toBeUndefined();
    expect(seen.preparation.policy?.directNetwork).toBe(false);
    expect(seen.options.config).toMatchObject({ features: { network_proxy: true } });
    expect(seen.threadOptions.approvalPolicy).toBe("on-request");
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
  expect(codexOwnWorkPolicy(order(), {}).dockerSocket).toBe("/run/selected.sock");
});

test("restricted lineage never receives automatic Docker or direct networking", () => {
  const overlays: RunDeps[] = [
    { codexOwnWorkDenied: true }, { restrictedWorkerNetwork: true }, { codexSandboxMode: "read-only" },
    { disallowedTools: [...READ_ONLY_DENY_TOOLS] }, { mainWorkspace: {} as never },
    { lane: { kind: "read-only", projectFolder: "/project" } },
    { sandbox: { network: { deniedDomains: ["*"] } } },
    ...["ingress", "consult", "judge", "review", "tester", "handoff", "secretary"].map(workerPath => ({ workerPath } as RunDeps)),
  ];
  for (const deps of overlays) expect(codexOwnWorkPolicy(order(), { codexDockerSocket: "/run/requested.sock", ...deps })).toEqual({ enabled: false, directNetwork: false, optionalDockerSocket: false });
  expect(codexOwnWorkPolicy({ source: "customer" }, {} as RunDeps).enabled).toBe(false);
  configureWorkerNetwork({ ownWork: "disabled" });
  expect(codexOwnWorkPolicy(order(), {}).enabled).toBe(false);
});

test("sole status-broker sessions keep their restricted policy after Docker setting is stripped", async () => {
  const neo = createSdkMcpServer({ name: "neo", version: "1", tools: [tool("connection_status", "status", {}, async () => ({ content: [] }))] });
  registerCodexMcpTools(neo, ["connection_status"]);
  const seen = await captured({ mcpServers: { neo } });
  expect(seen.preparation.socket).toBeUndefined();
  expect(seen.preparation.policy?.directNetwork).toBe(false);
  expect(seen.threadOptions.approvalPolicy).toBe("on-request");
});

test("socket preparation uses canonical facts and distinguishes optional absence, DAC and non-socket", async () => {
  const options = { sandboxMode: "workspace-write", network: "public", directNetwork: true, optionalDockerSocket: true } as const;
  const canonical = await prepareCodexWorkspace("/tmp", "/run/alias.sock", undefined, options, () => "/run/canonical.sock");
  expect(canonical.env).toEqual({ DOCKER_HOST: "unix:///run/canonical.sock", DOCKER_CONTEXT: "" });
  expect(canonical.config).toMatchObject({ 'permissions.neo-project.network.unix_sockets."/run/canonical.sock"': "allow" });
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
    codexWorkspaceFactory: async (_folder, _socket, _domains, policy) => { policies.push(policy!); return { config: codexPermissionProfile([], undefined, undefined, policy), env: {} }; },
    codexFactory: async () => ({ startThread: (value: any) => { approvals.push(value.approvalPolicy); return thread(); }, resumeThread: (id: string, value: any) => { resumes.push(id); approvals.push(value.approvalPolicy); return thread(id); } }) as never,
  });
  expect((await run.done).ok).toBe(true);
  expect(resumes).toEqual(["own-work-thread"]);
  expect(approvals).toEqual(["never", "never"]);
  expect(policies.map(value => value.directNetwork)).toEqual([true, true]);
});

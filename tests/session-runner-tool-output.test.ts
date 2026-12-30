import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runOrder, startOrder, type buildCanUseTool, type RunDeps, type RunHandlers } from "../src/engine/session-runner";
import { BASH_TIMEOUT_DENY } from "../src/engine/governor";
import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import type { HookCallback, HookInput } from "@anthropic-ai/claude-agent-sdk";

interface CapturedOptions {
  canUseTool: ReturnType<typeof buildCanUseTool>;
  settings: Record<string, unknown>;
  hooks: Record<string, Array<{ matcher?: string; hooks: HookCallback[] }>>;
  settingSources: string[];
}
const handlers: RunHandlers = { onMessage() {}, onEscalation: async () => "deny" };
const signal = { signal: new AbortController().signal };
async function capture(extra: Partial<RunDeps> = {}, live = false) {
  const folder = mkdtempSync(join(tmpdir(), "neo-tool-output-run-"));
  const initialized = spawnSync("git", ["-C", folder, "init", "-q"], { encoding: "utf8" });
  if (initialized.status !== 0) throw new Error("could not initialize isolated tool-output fixture repository");
  let options!: CapturedOptions;
  const query = (args: { options: CapturedOptions }) => {
    options = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", session_id: "output-s", result: "done", total_cost_usd: 0 };
    })();
  };
  const order = { id: "output-o", source: "neo" as const, folder, task: "test", chatId: 1, createdAt: 0 };
  const h = { ...handlers, onPreCompact: async () => {}, onSessionStartCompact: () => "archive", onStop: async () => undefined };
  const deps = { ...extra, query: query as never };
  if (live) await startOrder(order, h, deps).done;
  else await runOrder(order, h, deps);
  return { folder, options };
}
function hookInput(event: "PreToolUse" | "PostToolUse", folder: string, tool: string, input: unknown, response?: unknown): HookInput {
  return { hook_event_name: event, session_id: "output-s", transcript_path: "/tmp/unused-transcript", cwd: folder, tool_name: tool,
    tool_use_id: "tool-output-id", tool_input: input, ...(event === "PostToolUse" ? { tool_response: response } : {}) } as HookInput;
}
async function pre(options: CapturedOptions, folder: string, command: string, input: Record<string, unknown> = {}) {
  return await options.hooks.PreToolUse![0]!.hooks[0]!(hookInput("PreToolUse", folder, "Bash", { command, ...input }), "tool-output-id", signal);
}

test("both Claude entrypoints install native caps and output hook alongside governance and lifecycle hooks", async () => {
  for (const live of [false, true]) {
    const { options } = await capture({}, live);
    expect(options.settings.bashOutputMaxChars).toBe(8000);
    expect(options.settingSources).toEqual(["user", "project"]);
    for (const event of ["PreToolUse", "PostToolUse", "PreCompact", "SessionStart", "Stop"]) expect(options.hooks[event]?.length).toBeGreaterThan(0);
    const matcher = options.hooks.PostToolUse![0]!.matcher!;
    expect(new RegExp(matcher).test("Bash")).toBe(true);
    expect(new RegExp(matcher).test("PowerShell")).toBe(true);
    expect(new RegExp(matcher).test("mcp__logs__tail")).toBe(true);
    expect(new RegExp(matcher).test("Read")).toBe(false);
  }
});

test("actual SDK PostToolUse replacement bounds failure text and saves the complete private original", async () => {
  const { folder, options } = await capture({ workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT, maxChars: 4000 } });
  const original = { stdout: "start\n" + "x".repeat(10000) + "\nend", stderr: "assertion failed", exitCode: 1, interrupted: false };
  const output = await options.hooks.PostToolUse![0]!.hooks[0]!(hookInput("PostToolUse", folder, "Bash", { command: "bun test" }, original), "tool-output-id", signal);
  const rewritten = (output as { hookSpecificOutput: { hookEventName: string; updatedToolOutput: typeof original } }).hookSpecificOutput;
  expect(rewritten.hookEventName).toBe("PostToolUse");
  expect(rewritten.updatedToolOutput.stdout.length + rewritten.updatedToolOutput.stderr.length).toBeLessThanOrEqual(4000);
  expect(rewritten.updatedToolOutput).toMatchObject({ stderr: "assertion failed", exitCode: 1, interrupted: false });
  const path = /Full output: (.+?) \(sha256: ([a-f0-9]{64})\)/.exec(rewritten.updatedToolOutput.stdout)!;
  expect(path).not.toBeNull();
  expect(JSON.parse(readFileSync(path[1]!, "utf8"))).toEqual(original);
  expect(statSync(path[1]!).mode & 0o777).toBe(0o600);
  expect(statSync(join(folder, DEFAULT_WORKER_TOOL_OUTPUT.artifactDir)).mode & 0o777).toBe(0o700);
  const recovery = await options.hooks.PostToolUse![0]!.hooks[0]!(hookInput("PostToolUse", folder, "Bash", { command: `cat ${path[1]}` }, original), "read-id", signal);
  expect(recovery).toEqual({});
});

test("governor-approved Bun tests get the native reporter flag before process marking, retaining fields", async () => {
  const { folder, options } = await capture();
  const output = await pre(options, folder, "bun test tests/unit.test.ts", { description: "unit tests", run_in_background: true });
  expect(output).toMatchObject({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: {
    command: "exec </dev/null; export NEO_TOOL_USE_ID=tool-output-id; bun test --only-failures tests/unit.test.ts", description: "unit tests", run_in_background: true,
  } } });
  expect((output as { hookSpecificOutput: { permissionDecision?: string } }).hookSpecificOutput.permissionDecision).toBeUndefined();
  const existing = await pre(options, folder, "bun test --only-failures tests/unit.test.ts");
  expect(JSON.stringify(existing).match(/--only-failures/g)).toHaveLength(1);
});

test("a Bun test with a Bash timeout reaches canUseTool without a reporter rewrite and is denied", async () => {
  const { folder, options } = await capture();
  const command = "bun test tests/unit.test.ts";
  const output = await pre(options, folder, command, { timeout: 1000 });
  const marked = { command: `exec </dev/null; export NEO_TOOL_USE_ID=tool-output-id; ${command}`, timeout: 1000 };
  expect(output).toMatchObject({ hookSpecificOutput: {
    permissionDecision: "ask", permissionDecisionReason: BASH_TIMEOUT_DENY, updatedInput: marked,
  } });
  expect(await options.canUseTool("Bash", marked)).toEqual({ behavior: "deny", message: BASH_TIMEOUT_DENY });
});

test("an unsafe report poll is refused through both SDK callbacks, including the marked command", async () => {
  const { folder, options } = await capture();
  const command = "until ls ./reports/{old,new}* >/dev/null 2>&1; do sleep 5; done";
  const output = await pre(options, folder, command, { run_in_background: true });
  const marked = { command: `exec </dev/null; export NEO_TOOL_USE_ID=tool-output-id; ${command}`, run_in_background: true };
  expect(output).toMatchObject({ hookSpecificOutput: {
    permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("every pattern"), updatedInput: marked,
  } });
  expect(await options.canUseTool("Bash", marked)).toMatchObject({ behavior: "deny", message: expect.stringContaining("counter") });
});

test("risky commands still ask, and armed checkpoint still denies without a reporter rewrite", async () => {
  const { folder, options } = await capture();
  const risky = await pre(options, folder, "bun test && git push");
  expect(risky).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  expect(JSON.stringify(risky)).not.toContain("--only-failures");
  expect(JSON.stringify(risky)).toContain("NEO_TOOL_USE_ID=tool-output-id");
  const blocked = await capture({});
  // Invoke a separate real query with the normal context-steer observer.
  let opts!: CapturedOptions;
  await runOrder({ id: "blocked", source: "neo", folder: blocked.folder, task: "test", chatId: 1, createdAt: 0 },
    { ...handlers, contextSteer: () => "finish the warm note first" }, {
      query: ((args: { options: CapturedOptions }) => { opts = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", session_id: "s", total_cost_usd: 0 }; })(); }) as never,
    });
  expect(await pre(opts, blocked.folder, "bun test")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "finish the warm note first" } });
});

test("disabled output control installs neither caps nor replacement hooks and leaves test reporting unchanged", async () => {
  const { folder, options } = await capture({ workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT, enabled: false } });
  expect(options.settings.bashOutputMaxChars).toBeUndefined();
  expect(options.hooks.PostToolUse).toBeUndefined();
  expect(await pre(options, folder, "bun test")).toMatchObject({ hookSpecificOutput: { updatedInput: { command: "exec </dev/null; export NEO_TOOL_USE_ID=tool-output-id; bun test" } } });
});

test("unknown and already file-backed tool output keeps its original SDK response", async () => {
  const { folder, options } = await capture();
  const post = options.hooks.PostToolUse![0]!.hooks[0]!;
  for (const response of [{ futureShape: "x".repeat(10000) }, { stdout: "x".repeat(10000), rawOutputPath: "/tmp/native-output" }]) {
    expect(await post(hookInput("PostToolUse", folder, "Bash", { command: "bun test" }, response), "id", signal)).toEqual({});
  }
});


test("artifact persistence failure leaves the actual SDK tool response authoritative", async () => {
  const { folder, options } = await capture();
  // A file blocks the configured directory; no permissions or fence is relaxed to write it.
  writeFileSync(join(folder, ".neo"), "keep", { mode: 0o600 });
  const response = { stdout: "x".repeat(12000), stderr: "failed", exitCode: 1 };
  expect(await options.hooks.PostToolUse![0]!.hooks[0]!(hookInput("PostToolUse", folder, "Bash", { command: "bun test" }, response), "id", signal)).toEqual({});
  expect(readFileSync(join(folder, ".neo"), "utf8")).toBe("keep");
});

test("MCP PostToolUse replacement preserves attachments, error state and result metadata", async () => {
  const { folder, options } = await capture();
  const response = { isError: true, _meta: { traceId: "trace" }, content: [{ type: "text", text: "x".repeat(12000) }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }] };
  const result = await options.hooks.PostToolUse![0]!.hooks[0]!(hookInput("PostToolUse", folder, "mcp__logs__tail", { path: "log" }, response), "mcp-id", signal);
  const output = (result as { hookSpecificOutput: { updatedToolOutput: typeof response } }).hookSpecificOutput.updatedToolOutput;
  expect(output).toMatchObject({ isError: true, _meta: { traceId: "trace" } });
  expect(output.content[0]!.text!.length).toBeLessThanOrEqual(8000);
  expect(output.content[1]).toEqual(response.content[1]);
});

test("success-line preference keeps native Bun reporting while retaining general output bounds", async () => {
  const { folder, options } = await capture({ workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT, testSuccessLines: true } });
  expect(options.settings.bashOutputMaxChars).toBe(8000);
  expect(await pre(options, folder, "bun test")).toMatchObject({ hookSpecificOutput: { updatedInput: { command: "exec </dev/null; export NEO_TOOL_USE_ID=tool-output-id; bun test" } } });
});

test("big-parent SDK queries cap every non-planner helper at 200k with explicit effort", async () => {
  const { options } = await capture({ orderSize: "big", contextTokens: 1000000, agents: {
    planner: { description: "planner", prompt: "plan", model: "claude-opus-5-5[1m]", effort: "max", autoCompactWindow: 1000000 },
    frontend: { description: "frontend", prompt: "build", model: "claude-sonnet-5-5[1m]", autoCompactWindow: 900000 },
    backend: { description: "backend", prompt: "build", autoCompactWindow: 120000, effort: "low" },
    custom: { description: "custom", prompt: "check" },
  } });
  const agents = (options as unknown as { agents: Record<string, { model?: string; effort?: string; autoCompactWindow?: number }> }).agents;
  expect(agents.planner).toMatchObject({ effort: "max", autoCompactWindow: 1000000 });
  expect(agents.frontend).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", autoCompactWindow: 200000 });
  expect(agents.backend).toMatchObject({ effort: "low", autoCompactWindow: 120000 });
  expect(agents.custom).toMatchObject({ effort: "high", autoCompactWindow: 200000 });
});

test("direct big-query planners default to 200k/max and allow an explicit bounded 1M exception", async () => {
  for (const autoCompactWindow of [undefined, 0, NaN, 1000000]) {
    const { options } = await capture({ orderSize: "big", contextTokens: 1000000, agents: {
      planner: { description: "planner", prompt: "plan", ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}) },
      reviewer: { description: "reviewer", prompt: "review", effort: "medium" },
    } });
    const agents = (options as unknown as { agents: Record<string, { effort?: string; autoCompactWindow?: number }> }).agents;
    expect(agents.planner).toMatchObject({ effort: "max", autoCompactWindow: autoCompactWindow === 1000000 ? 1000000 : 200000 });
    expect(agents.reviewer).toMatchObject({ effort: "medium", autoCompactWindow: 200000 });
  }
});


test("loaded output policy survives dispatch preparation into the actual SDK query", async () => {
  const { loadConfig } = await import("../src/config");
  const { dispatchToProject } = await import("../src/engine/dispatch");
  const { createRegistry } = await import("../src/engine/registry");
  const { openLedger } = await import("../src/engine/ledger");
  const { createMeter } = await import("../src/engine/budget");
  const { openTrustStore } = await import("../src/engine/trust");
  for (const enabled of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "neo-output-dispatch-"));
    mkdirSync(join(root, "project"));
    writeFileSync(join(root, "config.json"), JSON.stringify({ workerToolOutput: { enabled, maxChars: 12000 } }));
    const config = loadConfig(root);
    let options!: CapturedOptions;
    let finish!: () => void;
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const start: typeof startOrder = (order, h, deps) => startOrder(order, h, { ...deps,
      query: ((args: { options: CapturedOptions }) => { options = args.options; return (async function* () { yield { type: "result", subtype: "success", session_id: "dispatch-output", result: "done", total_cost_usd: 0 }; })(); }) as never,
    });
    const ledger = openLedger(":memory:");
    await dispatchToProject("project", "small test", {
      ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"),
      workerToolOutput: config.workerToolOutput, reply() {}, askApproval: async () => "deny",
    }, 1, { root, size: "quick", start, hooks: { onEnd: () => { finish(); } } });
    await ended;
    expect(options.settings.bashOutputMaxChars).toBe(enabled ? 12000 : undefined);
    expect(options.hooks.PostToolUse !== undefined).toBe(enabled);
  }
});

test('installed SDK PostToolUse preserves large PNG image blocks with output bounds enabled',async()=>{
 const {folder,options}=await capture({workerToolOutput:{...DEFAULT_WORKER_TOOL_OUTPUT,maxChars:4000}});
 const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz8AAAAASUVORK5CYII=','base64');
 const body=Buffer.concat([Buffer.from('tEXtComment\0'),Buffer.alloc(12000,65)]);let crc=0xffffffff;
 for(const byte of body){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
 const length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(body.length-4);checksum.writeUInt32BE((crc^0xffffffff)>>>0);
 const png=Buffer.concat([pixel.subarray(0,-12),length,body,checksum,pixel.subarray(-12)]);
 const response={content:[{type:'image',mimeType:'image/png',data:png.toString('base64')}]};
 const post=options.hooks.PostToolUse![0]!.hooks[0]!;
 expect(await post(hookInput('PostToolUse',folder,'mcp__neo_workspace__workspace_capture',{handle:'engine-handle'},response),'capture-id',signal)).toEqual({});
 expect(Buffer.from(response.content[0]!.data,'base64')).toEqual(png);
 expect(await Bun.file(join(folder,DEFAULT_WORKER_TOOL_OUTPUT.artifactDir)).exists()).toBe(false);
});

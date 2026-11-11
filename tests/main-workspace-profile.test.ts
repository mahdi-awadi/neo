import { afterEach, expect, test, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as childProcess from "node:child_process";
import * as nodeFs from "node:fs";
import { DEFAULT_INSTRUCTION_FILES_CFG, realSnapshotFs, type SnapshotFs } from "../src/engine/instruction-files";
import { tmpdir } from "node:os";
import type { Order } from "../src/types";
import { createRegistry } from "../src/engine/registry";
import { decide } from "../src/engine/governor";
import { runConfig, runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import {
  MAIN_WORKSPACE_SERVER, mainWorkspaceRunProfile, workspaceToolNames,
  type MainWorkspaceRunBinding, type MainWorkspaceRole,
} from "../src/engine/main-workspace-profile";

const owned: string[] = [];
afterEach(() => { for (const folder of owned.splice(0)) rmSync(folder, { recursive: true, force: true }); });
function binding(rootTodoId = 1, role: MainWorkspaceRole = "lead"): MainWorkspaceRunBinding {
  const parent = mkdtempSync(join(tmpdir(), "neo-sealed-profile-"));
  chmodSync(parent, 0o700);
  const sdkCwd = mkdtempSync(join(parent, "session-"));
  chmodSync(sdkCwd, 0o700);
  owned.push(parent);
  return {
    rootTodoId, currentTodoId: rootTodoId, generation: 1, projectFolder: "/projects/p",
    path: `/workspaces/p-${rootTodoId}`, branch: `neo/todo-${rootTodoId}`, baseSha: "a".repeat(40), env: {}, sdkCwd, role,
  };
}
function order(b: MainWorkspaceRunBinding, patch: Partial<Order> = {}): Order {
  return { id: `o-${b.rootTodoId}`, source: "neo", folder: b.path, task: "one bounded task", chatId: 1, createdAt: 1, ...patch };
}
const confinedFs: SnapshotFs = { list: () => [], stat: () => undefined, read: () => undefined, gitFiles: () => [] };
function facadeServer() { return { type: "sdk", name: MAIN_WORKSPACE_SERVER, instance: { connect: async () => {} } }; }
function profile(b: MainWorkspaceRunBinding, server: unknown) {
  return { ...mainWorkspaceRunProfile(b, server), instructionFiles: { cfg: DEFAULT_INSTRUCTION_FILES_CFG, mode: "deny" as const, launch: "dispatch" }, instructionFs: confinedFs, instructionMemoryDir: false as const };
}
const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
function capture() {
  const calls: Array<{ prompt: unknown; options: Record<string, any> }> = [];
  const query = ((args: { prompt: unknown; options: Record<string, any> }) => {
    calls.push(args);
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "sdk-workspace" };
    })();
  }) as NonNullable<RunDeps["query"]>;
  return { calls, query };
}

test("main workspace query has one sealed server and neutral cwd despite conflicting native options", async () => {
  const b = binding(), { calls, query } = capture();
  const server = facadeServer();
  const sealed = profile(b, server);
  await runOrder(order(b), handlers, {
    ...sealed, query, tools: ["Bash"], skills: "all", settingSources: ["user", "project"],
    plugins: [{ type: "local", path: "/ambient/plugin" }], strictMcpConfig: false,
    agents: { unsafe: { description: "unsafe", prompt: "unsafe" } }, mcpServers: { hostile: {} },
  });
  const options = calls[0]!.options;
  expect(calls).toHaveLength(1);
  expect(options.cwd).toBe(b.sdkCwd);
  expect(options.tools).toEqual([]);
  expect(options.skills).toEqual([]);
  expect(options.settingSources).toEqual([]);
  expect(options.plugins).toEqual([]);
  expect(options.strictMcpConfig).toBe(true);
  expect(options.mcpServers).toEqual({ [MAIN_WORKSPACE_SERVER]: server });
  expect(options.agents).toBeUndefined();
  expect(options.resume).toBeUndefined();
});

test("sealed calls deny native, foreign and unlisted tools before any escalation", async () => {
  const b = binding(), { calls, query } = capture();
  let escalations = 0;
  await runOrder(order(b), { ...handlers, autoApprove: () => true, onEscalation: async () => { escalations++; return "allow"; } },
    { ...profile(b, facadeServer()), query });
  const options = calls[0]!.options;
  for (const name of ["Bash", "Read", "Edit", "Agent", "Task", "Skill", "WebFetch", "AskUserQuestion", "mcp__foreign__workspace_edit", `mcp__${MAIN_WORKSPACE_SERVER}__workspace_shell`, `mcp__${MAIN_WORKSPACE_SERVER}__workspace_read_extra`]) {
    expect((await options.canUseTool(name, {})).behavior).toBe("deny");
    const hook = options.hooks.PreToolUse[0].hooks[0];
    const verdict = await hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: {} }, "id", { signal: new AbortController().signal });
    expect(verdict.hookSpecificOutput.permissionDecision).toBe("deny");
  }
  expect(escalations).toBe(0);
  const read = `mcp__${MAIN_WORKSPACE_SERVER}__workspace_read`;
  expect((await options.canUseTool(read, { path: "src/a.ts" }, { mcpServer: { source: "sdk" } })).behavior).toBe("allow");
  expect((await options.canUseTool(read, {}, { mcpServer: { source: "project" } })).behavior).toBe("deny");
});

test("planner reviewer and implementer have exact narrower capabilities", () => {
  for (const role of ["planner", "reviewer"] as const) {
    const b = binding(1, role);
    for (const tool of ["workspace_edit", "workspace_check", "workspace_commit", "workspace_consult"]) {
      expect(decide(`mcp__${MAIN_WORKSPACE_SERVER}__${tool}`, {}, { folder: b.path, mainWorkspace: b })).toHaveProperty("deny");
    }
    expect(workspaceToolNames(b)).toContain(`mcp__${MAIN_WORKSPACE_SERVER}__workspace_read`);
  }
  const b = binding(2, "implementer");
  expect(workspaceToolNames(b)).toContain(`mcp__${MAIN_WORKSPACE_SERVER}__workspace_edit`);
  expect(workspaceToolNames(b)).toContain(`mcp__${MAIN_WORKSPACE_SERVER}__workspace_check`);
  for (const tool of ["workspace_commit", "workspace_consult", "ask_operator", "plan"]) {
    expect(decide(`mcp__${MAIN_WORKSPACE_SERVER}__${tool}`, {}, { folder: b.path, mainWorkspace: b })).toHaveProperty("deny");
  }
});

test("incompatible source provider lane restricted resume and folder fail before SDK invocation", async () => {
  const b = binding();
  const cases: Array<{ source?: "customer"; patch?: Partial<RunDeps>; folder?: string }> = [
    { source: "customer" }, { patch: { provider: "codex" } }, { patch: { lane: { kind: "code", projectFolder: b.projectFolder } } },
    { patch: { restrictedWorkerNetwork: true } }, { patch: { resume: "sibling-id" } }, { patch: { forkSession: true } }, { folder: "/another/workspace" },
  ];
  for (const candidate of cases) {
    const { calls, query } = capture();
    const deps = { ...profile(b, facadeServer()), query, ...candidate.patch };
    const task = order(b, { ...(candidate.source ? { source: candidate.source } : {}), ...(candidate.folder ? { folder: candidate.folder } : {}) });
    await expect(runOrder(task, handlers, deps)).rejects.toThrow();
    expect(() => startOrder(task, handlers, deps)).toThrow();
    expect(calls).toHaveLength(0);
  }
});

test("neutral session cwd must be private empty owned non-symlink and outside project workspaces", async () => {
  const candidates: Array<(b: MainWorkspaceRunBinding) => void> = [
    b => { b.sdkCwd = b.path; }, b => { b.sdkCwd = b.projectFolder; }, b => { b.sdkCwd = "relative"; },
    b => { writeFileSync(join(b.sdkCwd, "untrusted"), "data"); }, b => { chmodSync(b.sdkCwd, 0o755); },
    b => { const link = `${b.sdkCwd}-link`; symlinkSync(b.sdkCwd, link); owned.push(link); b.sdkCwd = link; },
  ];
  for (const change of candidates) {
    const b = binding(); change(b);
    const { calls, query } = capture();
    await expect(runOrder(order(b), handlers, { ...profile(b, facadeServer()), query })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  }
});

test("registry keeps workspace identities addressable and separate from canonical reuse/default", async () => {
  const registry = createRegistry();
  const first = binding(1), second = binding(2);
  const a = registry.add(order(first), 1, { mainWorkspace: first });
  const b = registry.add(order(second), 2, { mainWorkspace: second });
  expect(a.name).toBe("p-todo-1");
  expect(b.name).toBe("p-todo-2");
  expect(registry.findByFolder(first.path)).toBeUndefined();
  expect(registry.findByFolder(first.projectFolder)).toBeUndefined();
  expect(registry.findByName(a.name)).toBe(a);
  let interrupted = 0;
  registry.attachControl(a.id, { followUp: () => {}, interrupt: async () => { interrupted++; } });
  await registry.getControl(a.id)!.interrupt?.();
  expect(interrupted).toBe(1);
  registry.setFocus(1, a.id, "pinned");
  expect(registry.findByChat(1)).toBe(a);
  expect(() => registry.setDefault(a.id)).toThrow();
  expect(registry.getDefault()).toBeUndefined();
  expect(() => registry.markCustomerDriven(a.id)).toThrow();
  expect(() => registry.add(order(first), 3, { mainWorkspace: first, lane: { kind: "code", projectFolder: first.projectFolder } })).toThrow();
  expect(() => registry.add(order(first, { source: "customer" }), 3, { mainWorkspace: first })).toThrow();
});

test("ordinary SDK defaults and provider field filtering stay unchanged", async () => {
  const { calls, query } = capture();
  await runOrder({ id: "ordinary", source: "neo", folder: tmpdir(), task: "ordinary", chatId: 1, createdAt: 1 }, handlers, { query });
  expect(calls[0]!.options.settingSources).toEqual(["user", "project"]);
  expect(calls[0]!.options.skills).toBe("all");
  expect(calls[0]!.options.tools).toBeUndefined();
  expect(calls[0]!.options.strictMcpConfig).toBeUndefined();
  expect(runConfig({ provider: "codex", tools: [], plugins: [], strictMcpConfig: true })).not.toHaveProperty("tools");
});

test("sealed SDK environment rejects Git and logical-directory overrides while keeping model transport intact", () => {
  const b = binding();
  const config = runConfig({ ...profile(b, facadeServer()), env: {
    GIT_DIR: "synthetic-private", GIT_WORK_TREE: "synthetic-private", GIT_COMMON_DIR: "synthetic-common",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "synthetic-hook",
    GIT_SSH_COMMAND: "synthetic-command", PWD: "/synthetic-project", OLDPWD: "/synthetic-project",
    CLAUDE_PROJECT_DIR: "/synthetic-project", NEO_PROFILE_SAFE: "synthetic-safe",
  } });
  const env = config.env as Record<string, string>;
  expect(Object.keys(env).filter((key) => /^GIT_/i.test(key)).sort()).toEqual(["GIT_CEILING_DIRECTORIES", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]);
  expect(env.GIT_CEILING_DIRECTORIES).toBe(dirname(b.sdkCwd));
  expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  expect(env.PWD).toBe(b.sdkCwd);
  expect(env.OLDPWD).toBeUndefined();
  expect(env.CLAUDE_PROJECT_DIR).toBeUndefined();
  expect(env.NEO_PROFILE_SAFE).toBe("synthetic-safe");
});

test("workspace launches refuse missing instruction facts rather than silently skipping the guard", async () => {
  for (const field of ["instructionFs", "instructionFiles", "instructionMemoryDir"] as const) {
    const b = binding(), { calls, query } = capture();
    const deps: RunDeps = { ...profile(b, facadeServer()), query };
    delete deps[field];
    await expect(runOrder(order(b), handlers, deps)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  }
});

test("engine Git ceiling prevents neutral transport discovering an ancestor repository", () => {
  const outer = mkdtempSync(join(tmpdir(), "neo-neutral-ancestor-"));
  chmodSync(outer, 0o700); owned.push(outer);
  const template = join(outer, "empty-template"); mkdirSync(template, { mode: 0o700 });
  const git = Bun.which("git"); expect(git).toBeTruthy();
  const safe = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  expect(childProcess.spawnSync(git!, ["init", "-q", `--template=${template}`, outer], { env: safe }).status).toBe(0);
  const parent = join(outer, "neutral"); mkdirSync(parent, { mode: 0o700 });
  const neutral = join(parent, "session"); mkdirSync(neutral, { mode: 0o700 });
  const b = { ...binding(), sdkCwd: neutral };
  const before = childProcess.spawnSync(git!, ["-C", neutral, "rev-parse", "--show-toplevel"], { env: safe, encoding: "utf8" });
  expect(before.status).toBe(0); expect(before.stdout.trim()).toBe(outer);
  const env = runConfig({ ...profile(b, facadeServer()), env: { GIT_DIR: join(outer, ".git"), GIT_WORK_TREE: outer } }).env as Record<string, string>;
  const after = childProcess.spawnSync(git!, ["-C", neutral, "rev-parse", "--show-toplevel"], {
    env: { ...safe, GIT_CEILING_DIRECTORIES: env.GIT_CEILING_DIRECTORIES! }, encoding: "utf8",
  });
  expect(after.status).not.toBe(0);
  expect(after.stdout).toBe("");
});

test("instruction observer uses confined snapshots before and after without host Git or memory discovery", async () => {
  const b = binding();
  const path = join(b.path, "CLAUDE.md");
  let content = "before";
  const looked: string[] = [];
  const fs: SnapshotFs = {
    list: () => [],
    gitFiles: (folder) => { looked.push(folder); return ["CLAUDE.md"]; },
    stat: (file) => file === path ? { size: Buffer.byteLength(content), mtimeMs: 1 } : undefined,
    read: (file) => { looked.push(file); return file === path ? Buffer.from(content) : undefined; },
  };
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const hostGit = spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("host Git must not open private paths"); });
  try {
    const query = (() => (async function* () {
      content = "after";
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })()) as NonNullable<RunDeps["query"]>;
    await runOrder(order(b), { ...handlers, onEvent: (kind, data) => events.push({ kind, data }) }, {
      ...profile(b, facadeServer()), instructionFs: fs, query,
    });
    expect(hostGit).not.toHaveBeenCalled();
    expect(looked.filter((file) => file === path)).toHaveLength(2);
    expect(events.filter((event) => event.kind === "instruction_files_changed")).toHaveLength(1);
    expect(events.find((event) => event.kind === "instruction_files_changed")!.data!.paths).toEqual([path]);
  } finally { hostGit.mockRestore(); }
});

test("confined observer preserves operator-approved instruction edits", async () => {
  const b = binding(); const path = join(b.path, "CLAUDE.md"); let content = "before";
  const fs: SnapshotFs = {
    list: () => [], gitFiles: () => ["CLAUDE.md"],
    stat: (file) => file === path ? { size: content.length, mtimeMs: 1 } : undefined,
    read: (file) => file === path ? Buffer.from(content) : undefined,
  };
  const events: string[] = [];
  await runOrder(order(b), { ...handlers, onEvent: (kind) => events.push(kind) }, {
    ...profile(b, facadeServer()), instructionFs: fs, approvedInstructions: new Set([path]),
    query: (() => (async function* () {
      content = "after";
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })()) as NonNullable<RunDeps["query"]>,
  });
  expect(events).not.toContain("instruction_files_changed");
});

test("streamed workspace launches use the same sealed neutral transport", async () => {
  const b = binding(), { calls, query } = capture();
  const run = startOrder(order(b), handlers, { ...profile(b, facadeServer()), query });
  await run.done;
  expect(calls).toHaveLength(1);
  expect(calls[0]!.options.cwd).toBe(b.sdkCwd);
  expect(calls[0]!.options.env.GIT_CEILING_DIRECTORIES).toBe(dirname(b.sdkCwd));
  expect(calls[0]!.options.tools).toEqual([]);
  expect(calls[0]!.options.strictMcpConfig).toBe(true);
});


test("workspace instruction guard rejects the ordinary host filesystem adapter", async () => {
  const b = binding(), { calls, query } = capture();
  // Replace every method temporarily so the RED run cannot read any host instruction/config files.
  const original = { ...realSnapshotFs };
  Object.assign(realSnapshotFs, confinedFs);
  try {
    await expect(runOrder(order(b), handlers, { ...profile(b, facadeServer()), instructionFs: realSnapshotFs, query })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  } finally { Object.assign(realSnapshotFs, original); }
});


test("sealed launch refuses remote or misnamed MCP servers despite the fixed key", async () => {
  for (const server of [{ type: "http", url: "https://public.example/mcp" }, { type: "sdk", name: "other", instance: { connect: async () => {} } }, { type: "sdk", name: MAIN_WORKSPACE_SERVER }]) {
    const b = binding(), { calls, query } = capture();
    await expect(runOrder(order(b), handlers, { ...profile(b, server), query })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  }
});


test("large workspace MCP output retains a readable bounded artifact without private metadata or host Git", async () => {
  const b = binding(), { calls, query } = capture();
  const deps = profile(b, facadeServer());
  await runOrder(order(b), handlers, { ...deps, query,
    workerToolOutput: { enabled: true, maxChars: 8000, testSuccessLines: false, artifactDir: "/synthetic/unrelated-output-root" },
  });
  const originalLstat = nodeFs.lstatSync;
  let privateTouches = 0;
  const hostGit = spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("Output retention must not run host Git"); });
  const privateFs = spyOn(nodeFs, "lstatSync").mockImplementation(((path: nodeFs.PathLike) => {
    if (String(path).startsWith(b.path)) { privateTouches++; throw new Error("Private metadata is inaccessible on the host"); }
    return originalLstat(path);
  }) as typeof nodeFs.lstatSync);
  try {
    const response = { content: [{ type: "text", text: "Synthetic failure header\n" + "x".repeat(20000) + "\nSynthetic failure tail" },
      { type: "image", data: "synthetic", mimeType: "image/png" }], isError: true, _meta: { synthetic: true } };
    const hook = calls[0]!.options.hooks.PostToolUse[0].hooks[0];
    const result = await hook({ hook_event_name: "PostToolUse", tool_name: `mcp__${MAIN_WORKSPACE_SERVER}__workspace_check`,
      tool_input: { checkId: "tests" }, tool_response: response, session_id: "s", cwd: b.sdkCwd, transcript_path: "unused" },
    "output-id", { signal: new AbortController().signal });
    expect(hostGit).not.toHaveBeenCalled();
    expect(privateTouches).toBe(0);
    const output = result.hookSpecificOutput.updatedToolOutput;
    expect(output.content[0].text.length).toBeLessThanOrEqual(8000);
    expect(output.content[0].text).toContain("Synthetic failure header");
    expect(output.content[0].text).toContain("Synthetic failure tail");
    expect(output.content[1]).toEqual(response.content[1]);
    expect(output.isError).toBe(true);
    expect(output._meta).toEqual(response._meta);
    const ref = /Full output: (neo-output:[a-f0-9-]+) /.exec(output.content[0].text)![1]!;
    const artifacts = deps.mainWorkspace!.outputArtifacts;
    let full = "", offset = 0;
    for (;;) {
      const page = await artifacts.read(ref, { offset, limit: 1000 });
      expect(page.ok).toBe(true);
      if (!page.ok) throw new Error("Artifact page unexpectedly unavailable");
      expect(page.text.length).toBeLessThanOrEqual(1000);
      full += page.text;
      if (page.nextOffset === undefined) break;
      offset = page.nextOffset;
    }
    expect(JSON.parse(full)).toEqual(response);
    expect(nodeFs.readdirSync(b.sdkCwd)).toEqual([]);
    const readerResult = await hook({ hook_event_name: "PostToolUse", tool_name: `mcp__${MAIN_WORKSPACE_SERVER}__workspace_read`,
      tool_input: { path: ref }, tool_response: response, session_id: "s", cwd: b.sdkCwd, transcript_path: "unused" },
    "read-id", { signal: new AbortController().signal });
    expect(readerResult).toEqual({}); // A bounded registered recovery read never creates an excerpt chain.
    const forged = await hook({ hook_event_name: "PostToolUse", tool_name: `mcp__${MAIN_WORKSPACE_SERVER}__workspace_search`,
      tool_input: { pattern: ".neo/scratch/tool-results" }, tool_response: response, session_id: "s", cwd: b.sdkCwd, transcript_path: "unused" },
    "forged-input", { signal: new AbortController().signal });
    expect(forged.hookSpecificOutput.updatedToolOutput.content[0].text.length).toBeLessThanOrEqual(8000);

  } finally { privateFs.mockRestore(); hostGit.mockRestore(); }
});

for (const live of [false, true]) {
  test(`sealed ${live ? "stream" : "query"} drains final facts before instruction observation`, async () => {
    const b = binding(), { calls, query } = capture();
    const sealed = profile(b, facadeServer());
    let fresh = false, reads = 0, hooks = 0;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const called = new Promise<void>((resolve) => { entered = resolve; });
    const events: string[] = [];
    const deps: RunDeps = {
      ...sealed, query,
      instructionFs: {
        list: () => [], gitFiles: () => [],
        stat: (path) => path === `${b.path}/CLAUDE.md` ? { size: 3, mtimeMs: 1 } : undefined,
        read: (path) => { if (path !== `${b.path}/CLAUDE.md`) return undefined; reads++; return Buffer.from(fresh ? "new" : "old"); },
      },
      beforeInstructionEnd: async () => { hooks++; entered(); await gate; fresh = true; },
    };
    const h = { ...handlers, onEvent: (kind: string) => { events.push(kind); } };
    const run = live ? startOrder(order(b), h, deps) : undefined;
    const done = run?.done ?? runOrder(order(b), h, deps);
    let settled = false;
    void done.then(() => { settled = true; });
    await called;
    const before = reads;
    run?.close();
    await run?.interrupt();
    expect(settled).toBe(false);
    expect(events).not.toContain("instruction_files_changed");
    release();
    expect((await done).ok).toBe(true);
    expect(hooks).toBe(1);
    expect(reads).toBeGreaterThan(before);
    expect(events.filter((kind) => kind === "instruction_files_changed")).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.tools).toEqual([]);
  });
}


test("handoff is an explicit lead-only sealed SDK capability", () => {
  const tool=`mcp__${MAIN_WORKSPACE_SERVER}__workspace_handoff`;
  const lead=binding();expect(workspaceToolNames(lead)).toContain(tool);
  expect(decide(tool,{}, {folder:lead.path,mainWorkspace:lead})).toHaveProperty('allow');
  for(const role of ['planner','reviewer','implementer'] as const) {
    const helper=binding(1,role);expect(workspaceToolNames(helper)).not.toContain(tool);
    expect(decide(tool,{}, {folder:helper.path,mainWorkspace:helper})).toHaveProperty('deny');
  }
});

for (const live of [false,true]) {
  for (const stage of ['baseline','final'] as const) {
    test(`actual snapshot failure is unavailable only for sealed runs (${stage}, ${live?'stream':'query'})`,async()=>{
      for (const sealed of [false,true]) {
        const b=binding(),{query}=capture();let refreshed=false;
        const fs:SnapshotFs={list:()=>[],read:()=>undefined,gitFiles:()=>[],stat:()=>{
          if(stage==='baseline'||refreshed)throw Error('Snapshot unavailable');return undefined;
        }};
        const deps:RunDeps={...(sealed?profile(b,facadeServer()):{}),query,
          instructionFiles:{cfg:DEFAULT_INSTRUCTION_FILES_CFG,mode:'deny'},instructionFs:fs,instructionMemoryDir:false,
          beforeInstructionEnd:async()=>{refreshed=true;}};
        const run=live?startOrder(order(b),handlers,deps):undefined;
        run?.close();const result=await(run?.done??runOrder(order(b),handlers,deps));
        expect(result.ok).toBe(!sealed);
        expect(result.instructionObservation).toBe(sealed?'unavailable':undefined);
      }
    });
  }
}

test('capture authority is absent from every ordinary workspace role',()=>{
 for(const role of ['lead','planner','reviewer','implementer'] as const){
  expect(workspaceToolNames(binding(1,role))).not.toContain(`mcp__${MAIN_WORKSPACE_SERVER}__workspace_capture`);
 }
});

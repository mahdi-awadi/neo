import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  makeMainContainerController, makeMainCheckExecutor, validateLocalDockerEndpoint, freezeWorkspaceHookPlan,
  type MainContainerOperation, type ExecutorPathFacts, type MainCheckExecutorOptions, type MainContainerDeps,
} from "../src/engine/main-check-executor";
import { createWorkspaceOperationLock, workspaceContainerLabels, type WorkspaceContainerIdentity } from "../src/engine/main-workspace-resources";
import type { MainWorkspace } from "../src/engine/main-workspace-types";
import { clearVerifyCache, verify, type VerifyDeps } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { ResolvedPolicy } from "../src/engine/verify-policy";
import type { RunCommandOpts, RunCommandResult } from "../src/engine/run-command";

const SHA = "a".repeat(40), ID = "b".repeat(64);
const image = `registry.example/neo/check@sha256:${"c".repeat(64)}`;
const identity: WorkspaceContainerIdentity = { rootTodoId: 1, currentTodoId: 1, generation: 2, expectedOrderId: "order", opId: "op", name: "neo-main-1-2-op" };
const check: MainContainerOperation = { kind: "check", revision: SHA, frozenCheck: { name: "tests", argv: ["bun", "test"], timeoutMs: 0 } };
const result = (stdout = "", exit = 0): RunCommandResult => ({ exit, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 });

async function harness() {
  const calls: Array<{ argv: string[]; opts: RunCommandOpts }> = [];
  const paths: Record<string, ExecutorPathFacts> = {
    "/engine/docker.sock": { realPath: "/engine/docker.sock", kind: "socket", ownerTrusted: true, workerWritable: false },
    "/engine/hooks": { realPath: "/engine/hooks", kind: "directory", ownerTrusted: true, workerWritable: false, empty: true },
    "/engine/config": { realPath: "/engine/config", kind: "directory", ownerTrusted: true, workerWritable: false, empty: true },
    "/usr/bin/docker": { realPath: "/usr/bin/docker", kind: "file", ownerTrusted: true, workerWritable: false, links: 1, executable: true },
    "/owned/checkout": { realPath: "/owned/checkout", kind: "directory", ownerTrusted: true, workerWritable: true, empty: true },
    "/owned/scratch": { realPath: "/owned/scratch", kind: "directory", ownerTrusted: true, workerWritable: true, empty: true },
    "/owned/scratch/source.bundle": { realPath: "/owned/scratch/source.bundle", kind: "file", ownerTrusted: true, workerWritable: false, links: 1, size: 123 },
  };
  let state: "absent" | "created" | "running" | "exited" | "dead" = "absent";
  let labels = workspaceContainerLabels(identity);
  let activeName = identity.name;
  let transportDown = false;
  let fastExit = false;
  let localImage = true;
  const deps = {
    pathFacts: async (path: string) => paths[path],
    async run(argv: string[], opts: RunCommandOpts) {
      calls.push({ argv, opts });
      if (transportDown) return { ...result("", 1), stderr: "daemon unavailable" };
      const args = argv.slice(5);
      if (args[0] === "image") return localImage ? result(JSON.stringify([{ RepoDigests: [image] }])) : result("", 1);
      if (args[0] === "create") {
        activeName = args[args.indexOf("--name") + 1]!;
        labels = {};
        args.forEach((arg, i) => { if (arg === "--label") { const text = args[i + 1]!, cut = text.indexOf("="); labels[text.slice(0, cut)] = text.slice(cut + 1); } });
        state = "created"; return result(`${ID}\n`);
      }
      if (args[0] === "start") { state = fastExit ? "exited" : "running"; return result(`${ID}\n`); }
      if (args[0] === "wait") { state = "exited"; return result("0\n"); }
      if (args[0] === "logs") return result("test output\n");
      if (args[0] === "rm") { state = "absent"; return result(`${ID}\n`); }
      if (args[0] === "container" && args[1] === "ls") return result(state === "absent" ? "" : `${ID}\n`);
      if (args[0] === "container" && args[1] === "inspect") return result(JSON.stringify([{ Id: ID, Name: `/${activeName}`, Config: { Labels: labels }, State: { Status: state } }]));
      throw new Error(`unexpected engine command: ${args[0]}`);
    },
    // Explicitly synthetic adapter facts: these unit tests never claim an actual security scan.
    authorizeCommit: (async input => ({ ok: true, clearance: { treeSha: input.expectedTree, hookPlanDigest: input.hookPlanDigest,
      policyHash: input.policyHash, signals: { available: true, incomplete: false, findings: [] } } })) as NonNullable<MainContainerDeps["authorizeCommit"]>,
  };
  const endpoint = await validateLocalDockerEndpoint("unix:///engine/docker.sock", ["/projects/neo", "/owned"], deps.pathFacts);
  if ("error" in endpoint) throw new Error("invalid endpoint fixture");
  const options: MainCheckExecutorOptions = {
    endpoint,
    dockerBinary: "/usr/bin/docker", dockerConfigDir: "/engine/config", checkout: "/owned/checkout", scratch: "/owned/scratch",
    hookPlan: freezeWorkspaceHookPlan({ snapshotRoot: "/engine/hooks", hooksPath: ".git/hooks", policyHash: "d".repeat(64), chainComplete: true, files: [] }),
    projectFolder: "/projects/neo", ownedRoot: "/owned", image, resources: { memoryMb: 512, cpus: 0.5, pids: 64, tmpMb: 128 },
    attempt: identity, revision: SHA, ports: [40000, 40001], maxBundleBytes: 1024, maxOutputChars: 8192, controlTimeoutMs: 1000,
  };
  return { calls, paths, deps, options, setState(value: typeof state) { state = value; }, setLabels(value: typeof labels) { labels = value; },
    setDown(value: boolean) { transportDown = value; }, setFastExit(value: boolean) { fastExit = value; }, setLocalImage(value: boolean) { localImage = value; } };
}

test("endpoint parser/factory have no command side effects; runtime rejects foreign or writable sockets", async () => {
  const h = await harness();
  makeMainContainerController(h.options, h.deps);
  expect(h.calls).toHaveLength(0);
  const good = await validateLocalDockerEndpoint("unix:///engine/docker.sock", ["/projects/neo", "/owned"], h.deps.pathFacts);
  expect(good).toMatchObject({ uri: "unix:///engine/docker.sock", socket: "/engine/docker.sock" });
  for (const raw of [undefined, "tcp://localhost:2375", "ssh://host", "default", "unix:///engine/../docker.sock", "unix:///owned/socket"]) {
    expect(await validateLocalDockerEndpoint(raw, ["/owned"], h.deps.pathFacts)).toHaveProperty("error");
  }
  h.paths["/engine/docker.sock"]!.workerWritable = true;
  expect(await validateLocalDockerEndpoint("unix:///engine/docker.sock", ["/owned"], h.deps.pathFacts)).toHaveProperty("error");
  expect(h.calls).toHaveLength(0);
});

test("container policy fixes endpoint/config, local digest, mounts, resource caps and exact scrubbed environment", async () => {
  const h = await harness(), controller = makeMainContainerController(h.options, h.deps);
  expect((await controller.create(check, identity)).kind).toBe("present");
  const create = h.calls.find(c => c.argv[5] === "create")!;
  expect(create.argv.slice(0, 5)).toEqual(["/usr/bin/docker", "--host", "unix:///engine/docker.sock", "--config", "/engine/config"]);
  for (const flag of ["--pull=never", "--network=none", "--no-healthcheck", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only", "--memory=512m", "--memory-swap=512m", "--cpus=0.5", "--pids-limit=64"]) expect(create.argv).toContain(flag);
  expect(create.argv).toContain("type=bind,src=/owned/checkout,dst=/workspace");
  expect(create.argv).toContain("type=bind,src=/owned/scratch,dst=/scratch");
  expect(create.argv.join(" ")).not.toContain("/projects/neo");
  for (const forbidden of ["--privileged", "--publish", "--pid=host", "/var/run/docker.sock", "--env-file"]) expect(create.argv.join(" ")).not.toContain(forbidden);
  for (const call of h.calls) {
    expect(call.opts.replaceEnv).toBe(true);
    expect(Object.keys(call.opts.env!).sort()).toEqual(["DOCKER_CONFIG", "HOME", "LANG", "PATH"]);
    expect(call.opts.cwd).toBe("/engine/config");
  }
  expect(create.argv).toContain("PORT=40000");
  expect(create.argv).toContain("NEO_PORTS=[40000,40001]");
});

test("executor only starts observed owned ids, tolerates fast exit, waits logs and removes positively owned containers", async () => {
  const h = await harness(), c = makeMainContainerController(h.options, h.deps);
  await c.create(check, identity);
  h.setFastExit(true);
  expect(await c.start(ID, identity)).toMatchObject({ kind: "present", state: "exited" });
  expect(await c.wait(ID, identity)).toMatchObject({ exit: 0, stdout: "test output\n", containerId: ID, image });
  await c.remove(ID, identity);
  expect(await c.inspect(identity, ID)).toEqual({ kind: "absent" });
  expect(h.calls.some(call => call.argv[5] === "rm" && call.argv.at(-1) === ID)).toBe(true);
});

test("unknown transport or foreign identity is never absence and never authorizes start/removal", async () => {
  const h = await harness(), c = makeMainContainerController(h.options, h.deps);
  await c.create(check, identity);
  h.setLabels({ ...workspaceContainerLabels(identity), "neo.workspace.operation": "foreign" });
  await expect(c.start(ID, identity)).rejects.toThrow();
  await expect(c.remove(ID, identity)).rejects.toThrow();
  expect(h.calls.some(call => ["start", "rm"].includes(call.argv[5]!))).toBe(false);
  h.setDown(true);
  expect(await c.inspect(identity, ID)).toEqual({ kind: "unknown" });
});

test("changed socket/config/binary/mount facts and missing local image refuse before create", async () => {
  for (const path of ["/engine/docker.sock", "/engine/config", "/usr/bin/docker", "/owned/checkout", "/owned/scratch"]) {
    const h = await harness(), c = makeMainContainerController(h.options, h.deps);
    h.paths[path]!.realPath = "/projects/neo/attacker";
    await expect(c.create(check, identity)).rejects.toThrow();
    expect(h.calls.some(call => call.argv[5] === "create")).toBe(false);
  }
  const h = await harness(), c = makeMainContainerController(h.options, h.deps);
  h.setLocalImage(false);
  await expect(c.create(check, identity)).rejects.toThrow();
  expect(h.calls.some(call => call.argv[5] === "create")).toBe(false);
});

test("structured operations reject unowned refs paths, arbitrary fields and ungated commits", async () => {
  const invalid: unknown[] = [
    { ...check, endpoint: "tcp://prod" },
    { kind: "check", revision: "--help", frozenCheck: { name: "tests", argv: ["bun", "test"] } },
    { kind: "commit", message: "fix", paths: ["../other"], expectedTree: SHA },
    { kind: "bootstrap", sourceBundle: "/projects/neo/secret", baseSha: SHA, branch: "main" },
    { kind: "export", branch: "main", expectedSha: SHA, outputBundle: "/owned/scratch/out.bundle" },
    { kind: "git", request: { kind: "show", revision: SHA, path: ".git/config" } },
    { kind: "git", request: { kind: "prepareTree", revision: SHA, key: "../foreign" } },
  ];
  for (const operation of invalid) {
    const h = await harness(), c = makeMainContainerController(h.options, h.deps);
    await expect(c.create(operation as MainContainerOperation, identity)).rejects.toThrow();
    expect(h.calls.some(call => call.argv[5] === "create")).toBe(false);
  }
  const h = await harness();
  h.options.commitIdentity = { name: "Test Operator", email: "test@example.invalid" };
  h.deps.authorizeCommit = async () => ({ ok: false, reason: "missing security gates" });
  const c = makeMainContainerController(h.options, h.deps);
  await expect(c.create({ kind: "commit", message: "fix", paths: ["src/a.ts"], expectedTree: SHA }, identity)).rejects.toThrow();
  expect(h.calls).toHaveLength(0);
});

test("bootstrap/export and private Git use only bounded engine-selected container argv", async () => {
  for (const operation of [
    { kind: "bootstrap", sourceBundle: "/owned/scratch/source.bundle", baseSha: SHA, branch: "neo/todo-1" },
    { kind: "export", branch: "neo/todo-1", expectedSha: SHA, outputBundle: "/owned/scratch/out.bundle" },
    { kind: "git", request: { kind: "head" } },
    { kind: "git", request: { kind: "prepareTree", revision: SHA, key: "verify-1" } },
  ] as MainContainerOperation[]) {
    const h = await harness(), c = makeMainContainerController(h.options, h.deps);
    await c.create(operation, identity);
    const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
    expect(argv).toContain(image);
    expect(argv).toContain("--entrypoint=/bin/sh");
    expect(argv.join(" ")).not.toContain("--no-verify");
  }
});

test("run adapter passes frozen engine commands through durable resource lifetime, never host execution", async () => {
  const h = await harness();
  const observed: MainContainerOperation[] = [];
  const executor = makeMainCheckExecutor(h.options, { ...h.deps,
    lifetime: async (operation: MainContainerOperation) => { observed.push(operation); return { ok: true as const, value: { ...result("verified"), containerId: ID, image } }; },
  });
  expect(await executor.run(["bun", "test"], { cwd: "/owned/checkout", timeoutMs: 0 })).toMatchObject({ exit: 0, stdout: "verified" });
  expect(observed).toMatchObject([{ kind: "check", revision: SHA, frozenCheck: { argv: ["bun", "test"], timeoutMs: 0 } }]);
  expect(h.calls).toHaveLength(0);
  expect(await executor.run(["bun", "test"], { cwd: "/projects/neo" })).toMatchObject({ exit: null, spawnError: "workspace executor unavailable" });
  expect(observed).toHaveLength(1);
});

test("controlled commits require configured identity and exact staged-tree gate while retaining hooks", async () => {
  const h = await harness();
  const operation: MainContainerOperation = { kind: "commit", message: "fix a file", paths: ["src/a.ts"], expectedTree: SHA };
  await expect(makeMainContainerController(h.options, h.deps).create(operation, identity)).rejects.toThrow("identity");
  expect(h.calls).toHaveLength(0);
  h.options.commitIdentity = { name: "Test Operator", email: "test-operator@example.invalid" };
  let gated = false;
  h.deps.authorizeCommit = async input => {
    expect(input).toEqual({ attempt: identity, expectedTree: SHA, paths: ["src/a.ts"], hookPlanDigest: h.options.hookPlan!.digest, policyHash: h.options.hookPlan!.policyHash });
    gated = true;
    return { ok: true, clearance: { treeSha: input.expectedTree, hookPlanDigest: input.hookPlanDigest, policyHash: input.policyHash,
      signals: { available: true, incomplete: false, findings: [] } } };
  };
  await makeMainContainerController(h.options, h.deps).create(operation, identity);
  expect(gated).toBe(true);
  const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
  expect(argv).toContain("GIT_AUTHOR_NAME=Test Operator");
  expect(argv).toContain("GIT_COMMITTER_EMAIL=test-operator@example.invalid");
  expect(argv.join(" ")).toContain("HEAD^{tree}");
  expect(argv.join(" ")).toContain('core.hooksPath="$hooks"');
  expect(argv).toContain("/neo-hook-source/.git/hooks");
  expect(argv.join(" ")).not.toContain("--no-verify");
});

test("image environment cannot smuggle credentials or loader configuration into project code", async () => {
  const h = await harness();
  const original = h.deps.run;
  h.deps.run = async (argv, opts) => argv[5] === "image"
    ? { ...result(JSON.stringify([{ RepoDigests: [image], Config: { Env: ["AWS_SECRET_ACCESS_KEY=synthetic-image-secret", "NODE_OPTIONS=--inspect", "PATH=/project/evil"] } }])) }
    : original(argv, opts);
  await makeMainContainerController(h.options, h.deps).create(check, identity);
  const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
  expect(argv).toContain("AWS_SECRET_ACCESS_KEY=");
  expect(argv).toContain("NODE_OPTIONS=");
  expect(argv.join(" ")).not.toContain("synthetic-image-secret");
  expect(argv.join(" ")).not.toContain("PATH=/project/evil");
});

test("operation checks refuse empty executable, image runtime overrides and caller environment authority", async () => {
  for (const operation of [
    { ...check, frozenCheck: { name: "bad", argv: [""] } },
    { ...check, env: { HOME: "/project" } },
    { ...check, env: { DOCKER_HOST: "tcp://prod" } },
    { ...check, env: { NODE_OPTIONS: "--require /project/evil" } },
  ]) {
    const h = await harness();
    await expect(makeMainContainerController(h.options, h.deps).create(operation as MainContainerOperation, identity)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  }
});

test("check cancellation and requested output cap reach wait/log while cleanup keeps independent control", async () => {
  const h = await harness(), signal = new AbortController().signal;
  const c = makeMainContainerController(h.options, { ...h.deps, controlFor: () => ({ signal, maxOutputChars: 123 }) });
  await c.create(check, identity);
  await c.start(ID, identity);
  await c.wait(ID, identity);
  await c.remove(ID, identity);
  expect(h.calls.find(call => call.argv[5] === "wait")!.opts.signal).toBe(signal);
  expect(h.calls.find(call => call.argv[5] === "logs")!.opts.maxOutputChars).toBe(123);
  expect(h.calls.find(call => call.argv[5] === "rm")!.opts.signal).toBeUndefined();
});

test("all fixed Git variants stay inside private/scratch mounts and preserve check failure exits", async () => {
  const requests = [
    { kind: "dirty" }, { kind: "diff", base: SHA, head: SHA, paths: ["src/a.ts"], full: true },
    { kind: "ancestor", base: SHA, head: SHA }, { kind: "show", revision: SHA, path: "package.json" },
    { kind: "removeTree", key: "owned-verify" }, { kind: "facts", paths: ["src/a.ts"] },
    { kind: "stageIntent", paths: ["src/a.ts"] },
  ] as const;
  for (const request of requests) {
    const h = await harness();
    await makeMainContainerController(h.options, h.deps).create({ kind: "git", request } as MainContainerOperation, identity);
    const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
    expect(argv).toContain("--network=none");
    expect(argv.join(" ")).not.toContain("/projects/neo");
    expect(argv.join(" ")).not.toContain("git fetch");
    expect(argv.join(" ")).not.toContain("git push");
  }
});

test("unavailable logs and invalid exit data cannot turn an operation into passing evidence", async () => {
  const h = await harness(), original = h.deps.run;
  h.deps.run = async (argv, opts) => argv[5] === "logs" ? result("", 1) : original(argv, opts);
  const c = makeMainContainerController(h.options, h.deps);
  await c.create(check, identity); await c.start(ID, identity);
  expect(await c.wait(ID, identity)).toMatchObject({ exit: null, spawnError: "workspace container result unavailable" });
});

test("pre-aborted verification does not reserve resources or issue Docker commands", async () => {
  const h = await harness();
  let launches = 0;
  const executor = makeMainCheckExecutor(h.options, { ...h.deps, lifetime: async () => { launches++; return { ok: false, reason: "operation_failed" }; } });
  const abort = new AbortController(); abort.abort();
  expect(await executor.run(["bun", "test"], { cwd: h.options.checkout, signal: abort.signal })).toMatchObject({ exit: null, timedOut: false });
  expect(launches).toBe(0); expect(h.calls).toHaveLength(0);
});

test("image tags and missing lifetime are unavailable without a host fallback", async () => {
  const h = await harness();
  expect(() => makeMainContainerController({ ...h.options, image: "registry.example/neo:latest" }, h.deps)).toThrow();
  expect(await makeMainCheckExecutor(h.options, h.deps).run(["bun", "test"], { cwd: h.options.checkout })).toMatchObject({ exit: null, spawnError: "workspace executor unavailable" });
  expect(h.calls).toHaveLength(0);
});

test("control-plane cleanup survives private metadata corruption and disappearing checkouts", async () => {
  const h = await harness(), c = makeMainContainerController(h.options, h.deps);
  await c.create(check, identity); await c.start(ID, identity);
  h.paths["/owned/checkout/.git/commondir"] = { realPath: "/owned/checkout/.git/commondir", kind: "file", ownerTrusted: true, workerWritable: true, links: 1 };
  expect((await c.wait(ID, identity)).exit).toBe(0);
  delete h.paths["/owned/checkout"];
  await c.remove(ID, identity);
  expect(await c.inspect(identity, ID)).toEqual({ kind: "absent" });
});

test("image-declared anonymous volumes refuse before container creation", async () => {
  const h = await harness(), original = h.deps.run;
  h.deps.run = async (argv, opts) => argv[5] === "image"
    ? result(JSON.stringify([{ RepoDigests: [image], Config: { Volumes: { "/unowned": {} } } }])) : original(argv, opts);
  await expect(makeMainContainerController(h.options, h.deps).create(check, identity)).rejects.toThrow();
  expect(h.calls.some(call => call.argv[5] === "create")).toBe(false);
});

test("real verifier drives durable executor/controller with mapped engine environment and base/head scratch revisions", async () => {
  clearVerifyCache();
  const h = await harness(), root = mkdtempSync(join(tmpdir(), "neo-executor-verify-"));
  const base = "e".repeat(40);
  try {
    h.options.ownedRoot = root; h.options.checkout = join(root, "checkout"); h.options.scratch = join(root, "scratch");
    for (const path of [h.options.checkout, h.options.scratch]) {
      mkdirSync(path);
      h.paths[path] = { realPath: path, kind: "directory", ownerTrusted: true, workerWritable: true, empty: true };
    }
    const workspace: MainWorkspace = { rootTodoId: 1, currentTodoId: 1, generation: 2, orderId: "order", state: "running",
      projectFolder: h.options.projectFolder, path: h.options.checkout, branch: "neo/todo-1", baseBranch: "dev", baseSha: base,
      ports: [40000], namespace: "neo-todo-1", createdAt: 0, updatedAt: 0 };
    let operations = 0;
    const executor = makeMainCheckExecutor(h.options, { ...h.deps, resourceDeps: {
      lock: createWorkspaceOperationLock(), operationId: () => `op${++operations}`, now: Date.now, attention: () => {},
      ledger: {
        mainWorkspaceForTodo: () => workspace,
        reserveWorkspaceContainer(attempt, opId, name) {
          if (workspace.container) return false;
          workspace.container = { opId, name, generation: attempt.generation, todoId: attempt.currentTodoId, expectedOrderId: attempt.expectedOrderId, state: "reserved" }; return true;
        },
        transitionWorkspaceContainer(_attempt, opId, expected, next, id) {
          if (!workspace.container || workspace.container.opId !== opId || workspace.container.state !== expected) return false;
          workspace.container.state = next; if (id) workspace.container.containerId = id; return true;
        },
        clearWorkspaceContainer(_attempt, opId) { if (workspace.container?.opId !== opId || workspace.container.state !== "removed") return false; delete workspace.container; return true; },
        setMainWorkspace(_attempt, expected, patch) { if (workspace.state !== expected) return false; Object.assign(workspace, patch); return true; },
      },
    } });
    const policy: ResolvedPolicy = { version: 1, setup: [], checks: [{ name: "unit", argv: ["bun", "test"] }], groups: { migration: [], contract: [] },
      paths: { tests: [], docs: [], ui: [], migration: [], contract: [] }, locales: [], heldOut: false, files: [], envProbe: [], programs: ["bun"] };
    let trees = 0;
    const deps: VerifyDeps = { cfg: { ...DEFAULT_VERIFY_CFG, worktreeRoot: join(h.options.scratch, "trees") }, run: executor.run,
      git: { head: () => SHA, dirtyOwn: () => [], diff: () => "", isAncestor: () => true, show: () => undefined, apply: () => true,
        async worktreeAdd(_repo, revision) {
          const key = `verify-${++trees}`, path = join(h.options.scratch, "trees", key);
          expect((await executor.runOperation({ kind: "git", request: { kind: "prepareTree", key, revision } })).exit).toBe(0);
          mkdirSync(path, { recursive: true }); return { path };
        },
        async worktreeRemove(_repo, path) {
          return (await executor.runOperation({ kind: "git", request: { kind: "removeTree", key: path.split("/").at(-1)! } })).exit === 0;
        },
      },
      policyAtHead: () => ({ kind: "ok", hash: "frozen", policy }), slot: async () => () => {}, now: Date.now, record: () => 1,
      producers: { reproduction: async ctx => {
        const old = await ctx.prepare(base, "repro-base");
        if (!old.ok) return { evidence: [], unavailable: old.reason };
        const evidence = await ctx.exec("reproduction", "base reproduction", ["bun", "test"], 0, old.path);
        await ctx.release(old.path); return { evidence: [evidence] };
      } },
    };
    const outcome = await verify({ orderId: "order", project: "neo", folder: h.options.checkout, repoFolder: h.options.checkout,
      workKind: "bug", bug: true, size: "quick", brief: "fix", baseSha: base, frozen: { kind: "frozen", hash: "frozen", policy }, acceptance: [], trigger: "settle" }, deps);
    expect(outcome.result).toBe("pass");
    const creates = h.calls.filter(call => call.argv[5] === "create");
    const checks = creates.filter(call => call.argv.includes("CI=1"));
    expect(checks).toHaveLength(2);
    expect(checks.every(call => call.argv.includes("NEO_VERIFY=1"))).toBe(true);
    expect(checks.some(call => call.argv.includes(base))).toBe(true);
    expect(checks.some(call => call.argv.includes(SHA))).toBe(true);
    expect(checks.every(call => call.argv.some(arg => /^PATH=\/scratch\/trees\/verify-\d+\/node_modules\/\.bin:/.test(arg)))).toBe(true);
    expect(workspace.container).toBeUndefined();
    expect(operations).toBeGreaterThan(2);
  } finally { clearVerifyCache(); rmSync(root, { recursive: true, force: true }); }
});

test("frozen required/chained hook failures prevent a real fixture commit despite empty-clone defaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-executor-hooks-")), repo = join(root, "private"), snapshot = join(root, "hooks");
  mkdirSync(repo); mkdirSync(join(snapshot, ".githooks"), { recursive: true });
  const trustedEnv = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const out = spawnSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", env: trustedEnv });
    if (out.status !== 0) throw new Error("trusted fixture setup failed");
    return out.stdout.trim();
  };
  try {
    git("init", "-q", "-b", "neo/todo-1"); git("config", "user.name", "Fixture Operator"); git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(repo, "a.txt"), "base\n"); git("add", "a.txt"); git("commit", "-qm", "base");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "a.txt"), "changed\n"); git("add", "a.txt"); const tree = git("write-tree");
    const content = '#!/bin/sh\nkit="${NEO_SECURITY_KIT:-$HOME/.claude/security}"\nif test -f "$kit/scan.sh"; then\n  /bin/sh "$kit/scan.sh" staged "$(git rev-parse --show-toplevel)" || exit 1\nelse\n  printf "[security] warn: scan skipped\\n" >&2\nfi\nexit 0\n';
    const nestedContent = '#!/bin/sh\nprintf "required-hook-refused\\n" >&2\nexit 1\n';
    const dependencyRoot = join(snapshot, "tools", "security"), dependency = join(dependencyRoot, "scan.sh");
    mkdirSync(dependencyRoot, { recursive: true }); writeFileSync(dependency, nestedContent); chmodSync(dependency, 0o700);
    const source = join(snapshot, ".githooks", "pre-commit"); writeFileSync(source, content); chmodSync(source, 0o700);
    const h = await harness();
    h.options.hookPlan = freezeWorkspaceHookPlan({ snapshotRoot: snapshot, hooksPath: ".githooks", policyHash: "f".repeat(64), chainComplete: true,
      files: [{ path: ".githooks/pre-commit", content, executable: true }, { path: "tools/security/scan.sh", content: nestedContent, executable: true }],
      bindings: { NEO_SECURITY_KIT: { kind: "directory", path: "tools/security", requiredFiles: ["scan.sh"] } } });
    h.options.commitIdentity = { name: "Fixture Operator", email: "fixture@example.invalid" };
    h.paths[snapshot] = { realPath: snapshot, kind: "directory", ownerTrusted: true, workerWritable: false };
    h.paths[dependencyRoot] = { realPath: dependencyRoot, kind: "directory", ownerTrusted: true, workerWritable: false };
    h.paths[dependency] = { realPath: dependency, kind: "file", ownerTrusted: true, workerWritable: false, size: Buffer.byteLength(nestedContent), links: 1, executable: true };
    h.paths[source] = { realPath: source, kind: "file", ownerTrusted: true, workerWritable: false, size: Buffer.byteLength(content), links: 1, executable: true };
    let command: string[] = [], environment: Record<string, string> = {};
    let executed: ReturnType<typeof spawnSync> | undefined;
    const original = h.deps.run;
    h.deps.run = async (argv, opts) => {
      if (argv[5] === "create") {
        command = argv.slice(argv.indexOf(image) + 1).map(arg => arg.replaceAll("/workspace", repo).replaceAll("/neo-hook-source", snapshot));
        argv.forEach((arg, i) => { if (arg === "--env") { const text = argv[i + 1]!, cut = text.indexOf("="); environment[text.slice(0, cut)] = text.slice(cut + 1).replaceAll("/neo-hook-source", snapshot); } });
      }
      if (argv[5] === "wait") {
        await original(argv, opts);
        executed = spawnSync("/bin/sh", command, { cwd: repo, env: environment, encoding: "utf8" });
        return result(`${executed.status}\n`);
      }
      if (argv[5] === "logs") return { ...result(String(executed?.stdout ?? "")), stderr: String(executed?.stderr ?? "") };
      return original(argv, opts);
    };
    const controller = makeMainContainerController(h.options, h.deps);
    await controller.create({ kind: "commit", message: "must be refused", paths: ["a.txt"], expectedTree: tree }, identity);
    await controller.start(ID, identity);
    const outcome = await controller.wait(ID, identity);
    expect(outcome.exit).toBe(1);
    expect(outcome.stderr).toContain("required-hook-refused");
    expect(outcome.stderr).not.toContain("scan skipped");
    expect(h.calls.some(call => call.argv.includes("NEO_SECURITY_KIT=/neo-hook-source/tools/security"))).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(h.calls.some(call => call.argv.some(arg => arg === `type=bind,src=${source},dst=/neo-hook-source/.githooks/pre-commit,readonly`))).toBe(true);
    await controller.remove(ID, identity);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing or incomplete hook plans refuse instead of treating absent hooks as success", async () => {
  const h = await harness(); delete h.options.hookPlan;
  await expect(makeMainContainerController(h.options, h.deps).create(check, identity)).rejects.toThrow("hook");
  expect(h.calls).toHaveLength(0);
  expect(() => freezeWorkspaceHookPlan({ snapshotRoot: "/engine/hooks", hooksPath: ".githooks", policyHash: "f".repeat(64), files: [], chainComplete: false })).toThrow();
});

test("frozen dependency bindings are path-only, captured and part of the accepted hook digest", () => {
  const input = { snapshotRoot: "/engine/hooks", hooksPath: ".githooks", policyHash: "f".repeat(64), chainComplete: true,
    files: [{ path: "tools/security/scan.sh", content: "#!/bin/sh\nexit 1\n", executable: true }] };
  const plan = freezeWorkspaceHookPlan({ ...input, bindings: { NEO_SECURITY_KIT: { kind: "directory", path: "tools/security", requiredFiles: ["scan.sh"] } } });
  expect(plan.bindings.NEO_SECURITY_KIT).toEqual({ kind: "directory", path: "tools/security", requiredFiles: ["scan.sh"] });
  const other = freezeWorkspaceHookPlan({ ...input, bindings: { NEO_HOOK_TOOLS: { kind: "directory", path: "tools/security", requiredFiles: ["scan.sh"] } } });
  expect(other.digest).not.toBe(plan.digest);
  for (const name of ["PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "SSH_AUTH_SOCK", "NEO_API_TOKEN", "NEO_DOCKER_SOCKET",
    "PORT", "NEO_PORTS", "NEO_TODO_ID", "NEO_WORKSPACE_ID", "COMPOSE_PROJECT_NAME", "LANG", "LANGUAGE",
    "LC_ALL", "LC_CTYPE", "LC_CUSTOM", "CI", "NEO_VERIFY", "NEO_ENV", "NEO_ORDER_ID", "NEO_WORK_CLASS"]) {
    expect(() => freezeWorkspaceHookPlan({ ...input, bindings: { [name]: { kind: "file", path: "tools/security/scan.sh" } } })).toThrow();
  }
  expect(() => freezeWorkspaceHookPlan({ ...input, bindings: { NEO_SECURITY_KIT: { kind: "directory", path: "tools/security", requiredFiles: ["missing.sh"] } } })).toThrow();
  expect(() => freezeWorkspaceHookPlan({ ...input, bindings: { NEO_HOOK: { kind: "file", path: "/host/secret" } } })).toThrow();
});

test("warning or incomplete trusted-gate results cannot authorize a controlled commit", async () => {
  const h = await harness(); h.options.commitIdentity = { name: "Fixture Operator", email: "fixture@example.invalid" };
  h.deps.authorizeCommit = (async () => ({ ok: true, security: { status: "incomplete", missingParts: ["docker"] } })) as unknown as NonNullable<MainContainerDeps["authorizeCommit"]>;
  await expect(makeMainContainerController(h.options, h.deps).create({ kind: "commit", message: "requires real clearance", paths: ["src/a.ts"], expectedTree: SHA }, identity)).rejects.toThrow();
  expect(h.calls).toHaveLength(0);
});

test("bound dependency directories must exist as trusted exact snapshot directories before create", async () => {
  const h = await harness(), content = "#!/bin/sh\nexit 1\n", file = "/engine/hooks/tools/security/scan.sh", directory = "/engine/hooks/tools/security";
  h.options.hookPlan = freezeWorkspaceHookPlan({ snapshotRoot: "/engine/hooks", hooksPath: ".githooks", policyHash: "f".repeat(64), chainComplete: true,
    files: [{ path: "tools/security/scan.sh", content, executable: true }],
    bindings: { NEO_SECURITY_KIT: { kind: "directory", path: "tools/security", requiredFiles: ["scan.sh"] } } });
  h.paths[file] = { realPath: file, kind: "file", ownerTrusted: true, workerWritable: false, size: Buffer.byteLength(content), links: 1, executable: true };
  const deps: MainContainerDeps = { ...h.deps, readTrustedHookFile: async () => new TextEncoder().encode(content) };
  await expect(makeMainContainerController(h.options, deps).create(check, identity)).rejects.toThrow();
  h.paths[directory] = { realPath: directory, kind: "symlink", ownerTrusted: true, workerWritable: false };
  await expect(makeMainContainerController(h.options, deps).create(check, identity)).rejects.toThrow();
  expect(h.calls).toHaveLength(0);
  h.paths[directory] = { realPath: directory, kind: "directory", ownerTrusted: true, workerWritable: false };
  await makeMainContainerController(h.options, deps).create({ kind: "git", request: { kind: "head" } }, identity);
  const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
  expect(argv).toContain("NEO_SECURITY_KIT=/neo-hook-source/tools/security");
  expect(argv).toContain(`type=bind,src=${file},dst=/neo-hook-source/tools/security/scan.sh,readonly`);
});

test("staged-tree clearance reuses complete fresh filtered SecuritySignals and exact frozen identities", async () => {
  for (const variant of ["unavailable", "incomplete", "high", "critical", "stale-tree", "stale-hooks", "stale-policy"] as const) {
    const h = await harness(); h.options.commitIdentity = { name: "Fixture Operator", email: "fixture@example.invalid" };
    h.deps.authorizeCommit = async input => ({ ok: true, clearance: {
      treeSha: variant === "stale-tree" ? "e".repeat(40) : input.expectedTree,
      hookPlanDigest: variant === "stale-hooks" ? "e".repeat(64) : input.hookPlanDigest,
      policyHash: variant === "stale-policy" ? "e".repeat(64) : input.policyHash,
      signals: { available: variant !== "unavailable", incomplete: variant === "incomplete",
        findings: variant === "high" || variant === "critical" ? [{ severity: variant.toUpperCase(), text: "synthetic new finding" }] : [] },
    } });
    await expect(makeMainContainerController(h.options, h.deps).create({ kind: "commit", message: "checked", paths: ["src/a.ts"], expectedTree: SHA }, identity)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  }
});

test("Docker always uses the effective engine uid/gid instead of image USER or ambient identity", async () => {
  const h = await harness(), original = h.deps.run;
  h.deps.run = async (argv, opts) => argv[5] === "image"
    ? result(JSON.stringify([{ RepoDigests: [image], Config: { User: "0:0" } }])) : original(argv, opts);
  await makeMainContainerController(h.options, { ...h.deps, engineIdentity: { uid: 1000, gid: 1000 } }).create(check, identity);
  expect(h.calls.find(call => call.argv[5] === "create")!.argv).toContain("--user=1000:1000");
  const mapped = await harness(); mapped.options.containerIdentity = { uid: 0, gid: 0 };
  await makeMainContainerController(mapped.options, { ...mapped.deps, engineIdentity: { uid: 1000, gid: 1000 } }).create(check, identity);
  expect(mapped.calls.find(call => call.argv[5] === "create")!.argv).toContain("--user=0:0");
  for (const value of [{ uid: -1, gid: 0 }, { uid: 0, gid: 4294967295 }, { uid: "root", gid: 0 }, { uid: 0, gid: 0, userns: "host" }]) {
    expect(() => makeMainContainerController({ ...h.options, containerIdentity: value } as MainCheckExecutorOptions, h.deps)).toThrow();
  }
  expect(() => makeMainContainerController(h.options, { ...h.deps, engineIdentity: { uid: -1, gid: 1000 } })).toThrow();
});

test("shell exec option sentinels cannot masquerade as frozen check executables", async () => {
  for (const executable of ["--", "-c", "-"]) {
    const h = await harness();
    await expect(makeMainContainerController(h.options, h.deps).create({ ...check, frozenCheck: { name: "must execute", argv: [executable] } }, identity)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
    let launches = 0;
    const adapter = makeMainCheckExecutor(h.options, { ...h.deps, lifetime: async () => { launches++; return { ok: true, value: { ...result(), containerId: ID, image } }; } });
    expect(await adapter.run([executable], { cwd: h.options.checkout })).toMatchObject({ exit: null, spawnError: "workspace executor unavailable" });
    expect(launches).toBe(0);
  }
  const h = await harness();
  expect((await makeMainContainerController(h.options, h.deps).create({ ...check, frozenCheck: { name: "explicit relative executable", argv: ["./-fixture"] } }, identity)).kind).toBe("present");
});

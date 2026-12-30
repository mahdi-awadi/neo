import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  makeMainContainerController, makeMainCheckExecutor, validateLocalDockerEndpoint, freezeWorkspaceHookPlan,
  type MainContainerOperation, type WorkspaceGitRequest, type ExecutorPathFacts, type MainCheckExecutorOptions, type MainContainerDeps,
} from "../src/engine/main-check-executor";
import { createWorkspaceOperationLock, workspaceContainerLabels, type WorkspaceContainerIdentity, type WorkspaceOperationLease } from "../src/engine/main-workspace-resources";
import { openLedger } from "../src/engine/ledger";
import type { MainWorkspace } from "../src/engine/main-workspace-types";
import { clearVerifyCache, verify, type VerifyDeps } from "../src/engine/verify";
import { measureChangeSnapshot, realGuardFiles } from "../src/engine/size-guard";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "../src/engine/order-size";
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
    { kind: "git", request: { kind: "fileInventory", mode: "--stage" } },
    { kind: "git", request: { kind: "fileInventory", argv: ["--debug"] } },
    { kind: "git", request: { kind: "fileInventory", treeKey: "../foreign" } },
    { kind: "git", request: { kind: "numstat", base: "HEAD" } },
    { kind: "git", request: { kind: "numstat", base: SHA, argv: ["--ext-diff"] } },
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


test("executor threads the explicit operation lease through durable cleanup without reacquiring its queue", async () => {
  const h = await harness(), ledger = openLedger(":memory:");
  const todo = ledger.addTodo({ project: "neo", folder: h.options.projectFolder, brief: "lease", workClass: "background", createdBy: "company" }, 1);
  const reservation = { rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: h.options.projectFolder,
    path: h.options.checkout, branch: "neo/todo-1", baseBranch: "dev", baseSha: SHA, ports: [40000], namespace: "neo-todo-1",
    at: 2, projectCapacity: 1, hostCapacity: 1, activeProjectRuns: 0, activeHostRuns: 0 };
  const first = ledger.reserveMainWorkspace(reservation); if ("refused" in first) throw new Error(first.refused);
  expect(ledger.settleWorkspacePreparation(first, "reserved", "retained", 3)).toBe(true);
  const workspace = ledger.reserveMainWorkspace({ ...reservation, at: 4 }); if ("refused" in workspace) throw new Error(workspace.refused);
  expect(ledger.setMainWorkspace(workspace, "reserved", { state: "running", orderId: "order", updatedAt: 5 })).toBe(true);
  const lock = createWorkspaceOperationLock(), originalRun = lock.run.bind(lock);
  let inside = false, reacquired = 0, operationId = 0;
  lock.run = async (root, work) => { if (inside) { reacquired++; throw new Error("lease tried to reacquire its queue"); } return originalRun(root, work); };
  const executor = makeMainCheckExecutor(h.options, { ...h.deps, resourceDeps: {
    ledger, lock, operationId: () => `lease-op-${++operationId}`, now: () => 10, attention: () => {},
  } });
  let expired: WorkspaceOperationLease | undefined;
  await lock.withLease(todo.id, async lease => {
    expired = lease; inside = true;
    try { expect((await executor.runOperation(check, lease)).exit).toBe(0); }
    finally { inside = false; }
  });
  expect(reacquired).toBe(0); expect(ledger.mainWorkspaceForTodo(todo.id)?.container).toBeUndefined();
  const before = h.calls.length;
  await expect(executor.runOperation(check, expired)).rejects.toThrow();
  expect(h.calls).toHaveLength(before);
});

for (const intent of ["stageIntent", "commit"] as const) {
  for (const present of [true, false]) {
    test(`${intent} treats requested filenames literally (${present ? "existing brackets" : "missing bracket filename"})`, async () => {
      const root = mkdtempSync(join(tmpdir(), "neo-executor-literal-intent-")), repo = join(root, "fixture"), snapshot = join(root, "hooks");
      mkdirSync(repo); mkdirSync(join(snapshot, ".git", "hooks"), { recursive: true });
      const environment = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) => {
        const out = spawnSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", env: environment });
        if (out.status !== 0) throw new Error("trusted literal-path fixture setup failed");
        return out.stdout;
      };
      try {
        git("init", "-q", "-b", "neo/todo-1"); git("config", "user.name", "Fixture Operator"); git("config", "user.email", "fixture@example.invalid");
        for (const name of ["a[1].ts", "a1.ts", "missing2.ts"]) writeFileSync(join(repo, name), "base\n");
        git("--literal-pathspecs", "add", "--", "a[1].ts", "a1.ts", "missing2.ts"); git("commit", "-qm", "base");
        for (const name of ["a[1].ts", "a1.ts", "missing2.ts"]) writeFileSync(join(repo, name), "changed\n");
        const path = present ? "a[1].ts" : "missing[2].ts";
        // A prior successful stageIntent supplies the approved tree for a controlled commit.
        if (intent === "commit" && present) git("--literal-pathspecs", "add", "--", path);
        const tree = git("write-tree").trim(), before = git("rev-parse", "HEAD").trim();
        const h = await harness(); h.options.commitIdentity = { name: "Fixture Operator", email: "fixture@example.invalid" };
        const operation: MainContainerOperation = intent === "stageIntent"
          ? { kind: "git", request: { kind: "stageIntent", paths: [path] } }
          : { kind: "commit", message: "literal intent", expectedTree: tree, paths: [path] };
        await makeMainContainerController(h.options, h.deps).create(operation, identity);
        const create = h.calls.find(call => call.argv[5] === "create")!;
        // Execute only the reviewed generated script in this trusted temporary fixture. This is
        // a Git semantics regression, not Docker containment or a project-runtime invocation.
        const command = create.argv.slice(create.argv.indexOf(image) + 1).map(arg => arg.replaceAll("/workspace", repo).replaceAll("/neo-hook-source", snapshot));
        const executed = spawnSync("/bin/sh", command, { cwd: repo, env: environment, encoding: "utf8" });
        if (present) {
          expect(executed.status).toBe(0);
          if (intent === "commit") expect(git("diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "HEAD")).toBe("a[1].ts\0");
          else expect(git("diff", "--cached", "--name-only", "-z")).toBe("a[1].ts\0");
        } else {
          expect(executed.status).not.toBe(0);
          expect(git("diff", "--cached", "--name-only", "-z")).toBe("");
          expect(git("rev-parse", "HEAD").trim()).toBe(before);
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test("intent literal staging does not change engine-generated diff exclusion pathspecs", async () => {
  const h = await harness(), pathspec = ":(exclude,glob)tests/**";
  await makeMainContainerController(h.options, h.deps).create({ kind: "git", request: { kind: "diff", base: SHA, head: SHA, paths: [".", pathspec], full: true } }, identity);
  const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
  expect(argv).toContain(pathspec);
  expect(argv.join(" ")).not.toContain("--literal-pathspecs");
});


function readOnlyGitFixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-executor-read-facts-")), repo = join(root, "fixture"), snapshot = join(root, "hooks");
  mkdirSync(repo); mkdirSync(snapshot);
  const environment: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args: string[], input?: string) => {
    const out = spawnSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", env: environment, input });
    if (out.status !== 0) throw new Error("trusted read-only fact fixture setup failed");
    return out.stdout;
  };
  git(["init", "-q", "-b", "neo/todo-1"]); git(["config", "user.name", "Fixture Operator"]); git(["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(repo, "a.txt"), "base\n"); git(["add", "a.txt"]); git(["commit", "-qm", "base"]);
  const initial = git(["rev-parse", "HEAD"]).trim();
  async function executeOperation(operation: MainContainerOperation) {
    const h = await harness();
    if (operation.kind === "commit") h.options.commitIdentity = { name: "Fixture Operator", email: "fixture@example.invalid" };
    await makeMainContainerController(h.options, h.deps).create(operation, identity);
    const argv = h.calls.find(call => call.argv[5] === "create")!.argv;
    const command = argv.slice(argv.indexOf(image) + 1).map(arg => arg.replaceAll("/workspace", repo).replaceAll("/neo-hook-source", snapshot));
    return spawnSync("/bin/sh", command, { cwd: repo, env: environment, encoding: "utf8" });
  }
  return { root, repo, environment, git, initial, executeOperation, execute: (request: WorkspaceGitRequest) => executeOperation({ kind: "git", request }), close: () => rmSync(root, { recursive: true, force: true }) };
}

for (const kind of ["dirty", "facts", "fileInventory", "numstat"] as const) {
  test(`read-only ${kind} cannot invoke fsmonitor or rewrite the index/HEAD`, async () => {
    const f = readOnlyGitFixture();
    try {
      const marker = join(f.root, "fsmonitor-ran"), helper = join(f.root, "fsmonitor.sh");
      const tree = f.git(["write-tree"]).trim(), next = f.git(["commit-tree", tree, "-p", f.initial], "helper mutation\n").trim();
      f.environment.NEO_FIXTURE_REPO = f.repo; f.environment.NEO_FIXTURE_MARKER = marker; f.environment.NEO_FIXTURE_NEXT = next;
      writeFileSync(helper, '#!/bin/sh\nprintf ran > "$NEO_FIXTURE_MARKER"\ngit -C "$NEO_FIXTURE_REPO" -c core.fsmonitor=false update-ref HEAD "$NEO_FIXTURE_NEXT"\nprintf "fixture-token\\0"\n'); chmodSync(helper, 0o700);
      f.git(["config", "core.fsmonitor", helper]); f.git(["config", "core.fsmonitorHookVersion", "2"]);
      utimesSync(join(f.repo, "a.txt"), new Date(0), new Date(0));
      const index = readFileSync(join(f.repo, ".git", "index"));
      const executed = await f.execute(kind === "numstat" ? { kind, base: f.initial } : { kind });
      expect(executed.status).toBe(0); expect(existsSync(marker)).toBe(false);
      expect(f.git(["rev-parse", "HEAD"]).trim()).toBe(f.initial);
      expect(readFileSync(join(f.repo, ".git", "index")).equals(index)).toBe(true);
      if (kind === "facts") expect(executed.stdout.split("\0")[1]).toBe(f.initial);
    } finally { f.close(); }
  });
}

for (const driver of ["external", "textconv"] as const) {
  test(`read-only diff disables configured ${driver} programs`, async () => {
    const f = readOnlyGitFixture();
    try {
      const marker = join(f.root, `${driver}-ran`), helper = join(f.root, `${driver}.sh`);
      f.environment.NEO_FIXTURE_MARKER = marker;
      writeFileSync(helper, '#!/bin/sh\nprintf ran > "$NEO_FIXTURE_MARKER"\nprintf "synthetic helper output\\n"\n'); chmodSync(helper, 0o700);
      if (driver === "textconv") { writeFileSync(join(f.repo, ".gitattributes"), "a.txt diff=fixture\n"); f.git(["add", ".gitattributes"]); }
      writeFileSync(join(f.repo, "a.txt"), "changed\n"); f.git(["add", "a.txt"]); f.git(["commit", "-qm", "changed"]);
      const head = f.git(["rev-parse", "HEAD"]).trim();
      f.git(["config", driver === "external" ? "diff.external" : "diff.fixture.textconv", helper]);
      const executed = await f.execute({ kind: "diff", base: f.initial, head, full: true });
      expect(executed.status).toBe(0); expect(existsSync(marker)).toBe(false); expect(executed.stdout).toContain("diff --git");
      const numstat = await f.execute({ kind: "numstat", base: f.initial });
      expect(numstat.status).toBe(0); expect(existsSync(marker)).toBe(false); expect(numstat.stdout).toContain("a.txt\0");
    } finally { f.close(); }
  });
}

test("read-only facts do not invoke configured signature verification programs", async () => {
  const f = readOnlyGitFixture();
  try {
    const marker = join(f.root, "signature-helper-ran"), helper = join(f.root, "gpg.sh");
    f.environment.NEO_FIXTURE_MARKER = marker;
    writeFileSync(helper, '#!/bin/sh\nprintf ran > "$NEO_FIXTURE_MARKER"\nexit 1\n'); chmodSync(helper, 0o700);
    const commit = f.git(["cat-file", "commit", f.initial]);
    const signed = commit.replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n ZmFrZQ==\n -----END PGP SIGNATURE-----\n\n");
    const head = f.git(["hash-object", "-t", "commit", "-w", "--stdin"], signed).trim();
    f.git(["update-ref", "HEAD", head]); f.git(["config", "log.showSignature", "true"]); f.git(["config", "gpg.program", helper]);
    const executed = await f.execute({ kind: "facts" });
    expect(executed.status).toBe(0); expect(existsSync(marker)).toBe(false); expect(executed.stdout.split("\0")[1]).toBe(head);
  } finally { f.close(); }
});


const filterRefusal = "workspace_git_filters_unsupported\n";
for (const kind of ["head", "dirty", "branch", "ancestor", "diff", "show", "facts", "fileInventory", "numstat"] as const) {
  test(`read-only ${kind} refuses any configured clean/process driver without exposing values`, async () => {
    const f = readOnlyGitFixture();
    try {
      f.git(["config", "filter.unused.clean", "SYNTHETIC_CONFIG_VALUE"]);
      const request: WorkspaceGitRequest = kind === "numstat" ? { kind, base: f.initial } : kind === "diff" ? { kind, base: f.initial, head: f.initial }
        : kind === "ancestor" ? { kind, base: f.initial, head: f.initial }
        : kind === "show" ? { kind, revision: f.initial, path: "a.txt" } : { kind };
      const executed = await f.execute(request);
      expect(executed.status).not.toBe(0); expect(executed.stdout).toBe(""); expect(executed.stderr).toBe(filterRefusal);
      expect(executed.stderr).not.toContain("SYNTHETIC_CONFIG_VALUE");
    } finally { f.close(); }
  });
}

for (const driver of ["clean", "process"] as const) {
  test(`read-only facts reject ${driver} programs before they execute or hide changed content`, async () => {
    const f = readOnlyGitFixture();
    try {
      writeFileSync(join(f.repo, ".gitattributes"), "a.txt filter=fixture\n");
      f.git(["add", ".gitattributes"]); f.git(["commit", "-qm", "attributes"]);
      const head = f.git(["rev-parse", "HEAD"]).trim(), marker = join(f.root, `${driver}-ran`), helper = join(f.root, `${driver}.sh`);
      f.environment.NEO_FIXTURE_MARKER = marker;
      writeFileSync(helper, '#!/bin/sh\nprintf ran > "$NEO_FIXTURE_MARKER"\nprintf "base\\n"\n'); chmodSync(helper, 0o700);
      f.git(["config", `filter.fixture.${driver}`, helper]);
      writeFileSync(join(f.repo, "a.txt"), "evil\n"); utimesSync(join(f.repo, "a.txt"), new Date(0), new Date(0));
      const executed = await f.execute({ kind: "facts" });
      expect(existsSync(marker)).toBe(false); expect(executed.status).not.toBe(0);
      expect(executed.stdout).toBe(""); expect(executed.stderr).toBe(filterRefusal);
      expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("evil\n"); expect(f.git(["rev-parse", "HEAD"]).trim()).toBe(head);
    } finally { f.close(); }
  });
}

test("read-only driver guard rejects empty filter values and malformed configuration", async () => {
  const f = readOnlyGitFixture();
  try {
    f.git(["config", "filter.fixture.clean", ""]);
    const empty = await f.execute({ kind: "head" });
    expect(empty.status).not.toBe(0); expect(empty.stdout).toBe(""); expect(empty.stderr).toBe(filterRefusal);
    writeFileSync(join(f.repo, ".git", "config"), readFileSync(join(f.repo, ".git", "config"), "utf8") + "\n[malformed-SYNTHETIC_CONFIG_VALUE\n");
    const malformed = await f.execute({ kind: "facts" });
    expect(malformed.status).not.toBe(0); expect(malformed.stdout).toBe("");
    expect(malformed.stderr).toBe("workspace_git_configuration_unavailable\n"); expect(malformed.stderr).not.toContain(f.repo);
  } finally { f.close(); }
});

test("normal read facts suppress lazy fetch on both the config guard and actual query", async () => {
  const f = readOnlyGitFixture();
  try {
    const bin = join(f.root, "bin"), marker = join(f.root, "lazy-fetch-env"); mkdirSync(bin);
    f.environment.PATH = `${bin}:/usr/bin:/bin`; f.environment.NEO_FIXTURE_MARKER = marker;
    writeFileSync(join(bin, "git"), '#!/bin/sh\nprintf "%s\\n" "${GIT_NO_LAZY_FETCH:-unset}" >> "$NEO_FIXTURE_MARKER"\nexec /usr/bin/git "$@"\n'); chmodSync(join(bin, "git"), 0o700);
    const executed = await f.execute({ kind: "head" });
    expect(executed.status).toBe(0); expect(executed.stdout.trim()).toBe(f.initial);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(["1", "1"]);
  } finally { f.close(); }
});

for (const intent of ["stageIntent", "commit"] as const) {
  test(`mutating ${intent} retains configured clean-filter behavior`, async () => {
    const f = readOnlyGitFixture();
    try {
      writeFileSync(join(f.repo, ".gitattributes"), "a.txt filter=fixture\n"); f.git(["add", ".gitattributes"]); f.git(["commit", "-qm", "attributes"]);
      const marker = join(f.root, "mutating-clean-ran"), helper = join(f.root, "clean.sh"); f.environment.NEO_FIXTURE_MARKER = marker;
      writeFileSync(helper, '#!/bin/sh\nprintf ran > "$NEO_FIXTURE_MARKER"\ntr a-z A-Z\n'); chmodSync(helper, 0o700); f.git(["config", "filter.fixture.clean", helper]);
      writeFileSync(join(f.repo, "a.txt"), "changed\n");
      const blob = f.git(["hash-object", "-w", "--stdin"], "CHANGED\n").trim();
      f.git(["update-index", "--cacheinfo", "100644", blob, "a.txt"]); const tree = f.git(["write-tree"]).trim();
      const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths: ["a.txt"] } }
        : { kind: "commit", message: "keep actual filters", paths: ["a.txt"], expectedTree: tree });
      expect(executed.status).toBe(0); expect(existsSync(marker)).toBe(true);
      expect(f.git(["show", intent === "commit" ? "HEAD:a.txt" : ":a.txt"])).toBe("CHANGED\n");
    } finally { f.close(); }
  });
}

for (const intent of ["stageIntent", "commit"] as const) {
  for (const extra of ["modified", "deleted", "renamed"] as const) {
    test(`${intent} refuses unrequested staged ${extra} without changing index or requested work`, async () => {
      const f = readOnlyGitFixture();
      try {
        writeFileSync(join(f.repo, "extra.txt"), "extra\n"); f.git(["add", "extra.txt"]); f.git(["commit", "-qm", "extra base"]);
        writeFileSync(join(f.repo, "a.txt"), "requested\n");
        if (extra === "modified") { writeFileSync(join(f.repo, "extra.txt"), "changed\n"); f.git(["add", "extra.txt"]); }
        if (extra === "deleted") f.git(["rm", "extra.txt"]);
        if (extra === "renamed") f.git(["mv", "extra.txt", "destination.txt"]);
        const paths = extra === "renamed" ? ["a.txt", "destination.txt"] : ["a.txt"];
        const tree = f.git(["write-tree"]).trim(), head = f.git(["rev-parse", "HEAD"]), index = readFileSync(join(f.repo, ".git/index"));
        const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths } }
          : { kind: "commit", message: "refuse extras", paths, expectedTree: tree });
        expect(executed.status).not.toBe(0);
        expect(readFileSync(join(f.repo, ".git/index"))).toEqual(index);
        expect(f.git(["rev-parse", "HEAD"])).toBe(head);
        expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("requested\n");
      } finally { f.close(); }
    });
  }
}

test("structured tree and blob producers preserve literal names and distinguish absent blobs", async () => {
  const f = readOnlyGitFixture();
  try {
    const path = ":(glob)a[*].txt"; writeFileSync(join(f.repo, path), "literal\0bytes\n");
    f.git(["--literal-pathspecs", "add", "--", path]); f.git(["commit", "-qm", "literal"]);
    const revision = f.git(["rev-parse", "HEAD"]).trim();
    const inventory = await f.execute({ kind: "treeEntries", revision } as WorkspaceGitRequest);
    expect(inventory.status).toBe(0); expect(inventory.stdout).toContain(`\t${path}\0`);
    const blob = await f.execute({ kind: "blob", revision, path } as WorkspaceGitRequest);
    expect(blob.status).toBe(0); expect(blob.stdout).toBe("present\0literal\0bytes\n");
    const absent = await f.execute({ kind: "blob", revision, path: "missing" } as WorkspaceGitRequest);
    expect(absent.status).toBe(0); expect(absent.stdout).toBe("absent\0");
    const failed = await f.execute({ kind: "blob", revision: SHA, path: "missing" } as WorkspaceGitRequest);
    expect(failed.status).not.toBe(0); expect(failed.stdout).not.toBe("absent\0");
  } finally { f.close(); }
});

for (const intent of ["stageIntent", "commit"] as const) {
  test(`${intent} allows requested existing stage and literal colon/metachar paths while preserving hooks`, async () => {
    const f = readOnlyGitFixture();
    try {
      const paths = [":(glob)a[*].txt", "a.txt"];
      writeFileSync(join(f.repo, paths[0]!), "literal\n"); writeFileSync(join(f.repo, "a.txt"), "requested\n");
      f.git(["--literal-pathspecs", "add", "--", ...paths]);
      const tree = f.git(["write-tree"]).trim();
      mkdirSync(join(f.root, "hooks/.git/hooks"), { recursive: true });
      const hook = join(f.root, "hooks/.git/hooks/pre-commit"), marker = join(f.root, "hook-ran");
      writeFileSync(hook, `#!/bin/sh\nprintf ran > '${marker}'\n`); chmodSync(hook, 0o700);
      const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths } }
        : { kind: "commit", message: "requested stage", paths, expectedTree: tree });
      expect(executed.status).toBe(0);
      expect(f.git(["write-tree"]).trim()).toBe(tree);
      if (intent === "commit") { expect(existsSync(marker)).toBe(true); expect(f.git(["rev-parse", "HEAD^{tree}"]).trim()).toBe(tree); }
    } finally { f.close(); }
  });
  test(`${intent} rejects staged descendants of a requested directory as nonliteral members`, async () => {
    const f = readOnlyGitFixture();
    try {
      mkdirSync(join(f.repo, "dir")); writeFileSync(join(f.repo, "dir/file"), "extra\n"); f.git(["add", "dir/file"]);
      const tree = f.git(["write-tree"]).trim(), index = readFileSync(join(f.repo, ".git/index"));
      const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths: ["dir"] } }
        : { kind: "commit", message: "refuse directory expansion", paths: ["dir"], expectedTree: tree });
      expect(executed.status).not.toBe(0); expect(readFileSync(join(f.repo, ".git/index"))).toEqual(index);
    } finally { f.close(); }
  });
}

test("facts fingerprint enumeration is deduplicated and stable across requested path order", async () => {
  const f = readOnlyGitFixture();
  try {
    writeFileSync(join(f.repo, "z.txt"), "z\n");
    const a = await f.execute({ kind: "facts", paths: ["z.txt", "a.txt", "z.txt"] });
    const b = await f.execute({ kind: "facts", paths: ["a.txt", "z.txt"] });
    expect(a.status).toBe(0); expect(b.status).toBe(0); expect(a.stdout).toBe(b.stdout);
  } finally { f.close(); }
});

for (const intent of ["stageIntent", "commit"] as const) {
  test(`${intent} allows fully requested already staged rename and deletion endpoints`, async () => {
    const f = readOnlyGitFixture();
    try {
      writeFileSync(join(f.repo, "deleted"), "base\n"); f.git(["add", "deleted"]); f.git(["commit", "-qm", "base deletion"]);
      f.git(["mv", "a.txt", "renamed"]); f.git(["rm", "deleted"]);
      const paths = ["a.txt", "renamed", "deleted"], tree = f.git(["write-tree"]).trim();
      const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths } }
        : { kind: "commit", message: "requested endpoints", paths, expectedTree: tree });
      expect(executed.status).toBe(0); expect(f.git(["write-tree"]).trim()).toBe(tree);
    } finally { f.close(); }
  });
}

for (const intent of ["stageIntent", "commit"] as const) {
  for (const hiddenBy of ["diff.ignoreSubmodules", "submodule.fixture.ignore"] as const) {
    test(`${intent} refuses staged gitlinks hidden by ${hiddenBy} before changing the index`, async () => {
      const f = readOnlyGitFixture();
      try {
        writeFileSync(join(f.repo, ".gitmodules"), '[submodule "fixture"]\n\tpath = link\n\turl = ./unused\n');
        f.git(["add", ".gitmodules"]);
        f.git(["update-index", "--add", "--cacheinfo", `160000,${f.initial},link`]);
        f.git(["commit", "-qm", "gitlink base"]);
        const next = f.git(["rev-parse", "HEAD"]).trim();
        f.git(["update-index", "--cacheinfo", `160000,${next},link`]);
        f.git(["config", hiddenBy, "all"]);
        expect(f.git(["diff", "--cached", "--name-only", "-z"])).toBe("");
        expect(f.git(["diff", "--cached", "--name-only", "--ignore-submodules=none", "-z"])).toBe("link\0");
        writeFileSync(join(f.repo, "a.txt"), "requested work remains unstaged\n");
        const tree = f.git(["write-tree"]).trim(), index = readFileSync(join(f.repo, ".git/index"));
        const executed = await f.executeOperation(intent === "stageIntent" ? { kind: "git", request: { kind: "stageIntent", paths: ["a.txt"] } }
          : { kind: "commit", message: "refuse hidden gitlink", paths: ["a.txt"], expectedTree: tree });
        expect(executed.status).not.toBe(0);
        expect(readFileSync(join(f.repo, ".git/index"))).toEqual(index);
        expect(f.git(["rev-parse", "HEAD"]).trim()).toBe(next);
        expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("requested work remains unstaged\n");
      } finally { f.close(); }
    });
  }
}

for (const kind of ["dirty", "facts"] as const) {
  for (const hiddenBy of ["diff.ignoreSubmodules", "submodule.fixture.ignore"] as const) {
    test(`${kind} reports dirty submodule content despite ${hiddenBy}`, async () => {
      const f = readOnlyGitFixture();
      try {
        const subrepo = join(f.repo, "link"); mkdirSync(subrepo);
        const subgit = (args: string[]) => {
          const out = spawnSync("/usr/bin/git", ["-C", subrepo, ...args], { env: f.environment, encoding: "utf8" });
          if (out.status !== 0) throw new Error("trusted submodule fixture setup failed");
          return out.stdout;
        };
        subgit(["init", "-q"]); writeFileSync(join(subrepo, "content"), "base\n"); subgit(["add", "content"]);
        subgit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"]);
        writeFileSync(join(f.repo, ".gitmodules"), '[submodule "fixture"]\n\tpath = link\n\turl = ./unused\n');
        f.git(["add", ".gitmodules"]); f.git(["update-index", "--add", "--cacheinfo", `160000,${subgit(["rev-parse", "HEAD"]).trim()},link`]);
        f.git(["commit", "-qm", "gitlink base"]); f.git(["config", hiddenBy, "all"]);
        writeFileSync(join(subrepo, "content"), "dirty submodule\n");
        expect(f.git(["status", "--porcelain=v1", "-z"])).toBe("");
        const index = readFileSync(join(f.repo, ".git/index"));
        const executed = await f.execute({ kind });
        expect(executed.status).toBe(0); expect(executed.stdout).toContain(" link\0");
        expect(readFileSync(join(f.repo, ".git/index"))).toEqual(index);
      } finally { f.close(); }
    });
  }
}

// Execute only the engine's fixed generated Git fragment against synthetic repositories.
test("file inventories include unchanged tracked and new UTF-8 names and exclude ignored files", async () => {
  const f = readOnlyGitFixture();
  try {
    writeFileSync(join(f.repo, "新\tname\n.txt"), "one\ntwo");
    writeFileSync(join(f.repo, ".gitignore"), "ignored\n");
    writeFileSync(join(f.repo, "ignored"), "secret");
    const all = await f.execute({ kind: "fileInventory" });
    expect(all.status).toBe(0);
    expect(all.stdout.split("\0").filter(Boolean).sort()).toEqual([".gitignore", "a.txt", "新\tname\n.txt"].sort());
    const untracked = await f.execute({ kind: "fileInventory", mode: "untracked" });
    expect(untracked.stdout.split("\0").filter(Boolean).sort()).toEqual([".gitignore", "新\tname\n.txt"].sort());
  } finally { f.close(); }
});

test("the sealed numstat keeps tabbed and non-ASCII names intact in creation facts", async () => {
  const f = readOnlyGitFixture();
  try {
    const name = "تجربة\trow.ts";
    writeFileSync(join(f.repo, name), "one\ntwo\n");
    f.git(["add", "--", name]);
    const diff = await f.execute({ kind: "numstat", base: f.initial });
    expect(diff.status).toBe(0);
    const measure = measureChangeSnapshot({
      folder: f.repo, rules: compileSizeRules(DEFAULT_SIZES_CFG, "fixture", []), prefix: "",
      diff: diff.stdout, untracked: [], files: realGuardFiles,
    });
    expect(measure.lines).toBe(2);
    expect([...measure.created]).toEqual([name]);
  } finally { f.close(); }
});

test("raw numstat feeds the existing run measure with baseline and line semantics", async () => {
  const f = readOnlyGitFixture();
  try {
    writeFileSync(join(f.repo, "a.txt"), "changed\nextra\n");
    writeFileSync(join(f.repo, "new.txt"), "new\nlast");
    const diff = await f.execute({ kind: "numstat", base: f.initial });
    const others = await f.execute({ kind: "fileInventory", mode: "untracked" });
    expect(diff.status).toBe(0); expect(diff.stdout).toContain("2\t1\ta.txt\0");
    const snapshot = {
      folder: f.repo, prefix: "", rules: compileSizeRules(DEFAULT_SIZES_CFG, "fixture", []),
      diff: diff.stdout, untracked: others.stdout.split("\0").filter(Boolean), files: realGuardFiles,
    };
    const measured = measureChangeSnapshot(snapshot);
    expect(measured?.lines).toBe(5); expect(measured?.created.has("new.txt")).toBe(true);
    const serviced = measureChangeSnapshot({
      ...snapshot, diff: "1\t0\tsvc/src/a.ts\0", untracked: ["svc/new.ts"],
      files: { exists: p => p === join(f.repo, "svc/Dockerfile"), read: () => "one\nlast" },
    });
    expect(serviced?.lines).toBe(3); expect([...serviced!.services]).toEqual(["svc"]);
    const owned = measureChangeSnapshot({ ...snapshot, baseline: { root: f.repo, own: p => p !== "a.txt" } });
    expect(owned?.lines).toBe(2); expect(owned?.files.has("a.txt")).toBe(false);
  } finally { f.close(); }
});

const consumerToken = {id:'12345678-1234-4234-8234-123456789abc',rootTodoId:1,sourceTodoId:2,sourceGeneration:3,requestedTodoId:4,requestedOrderId:'requested-order'};
async function consumerHarness(kind: 'source-read'|'checkout' = 'source-read') {
 const h=await harness();
 const {attempt,checkout,commitIdentity,...common}=h.options;
 h.paths['/retained/checkout']={realPath:'/retained/checkout',kind:'directory',ownerTrusted:true,workerWritable:true};
 const options: import('../src/engine/main-check-executor').ConsumerCheckExecutorOptions = {...common,consumer:consumerToken,purpose:kind==='source-read'?{kind,sourcePath:'/retained/checkout'}:{kind,checkoutPath:checkout}};
 return {...h,options};
}
test('consumer source-read mounts retained bytes readonly and scratch writable without hook/code mounts',async()=>{
 const h=await consumerHarness();
 const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');
 const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 const controller=makeConsumerContainerController(h.options,h.deps);
 const created=await controller.create({kind:'git',request:{kind:'head'}},consumerContainerIdentity(consumerToken,'op'));
 expect(created.kind).toBe('present');
 const call=h.calls.find(c=>c.argv.includes('create'))!.argv;
 expect(call).toContain('type=bind,src=/retained/checkout,dst=/workspace,readonly');
 expect(call).toContain('type=bind,src=/owned/scratch,dst=/scratch');
 expect(call.some(v=>v.includes('/neo-hook-source/'))).toBe(true); // fixed disabled-hook config only
 expect(call.filter(v=>v.startsWith('type=bind,')).length).toBe(2);
 expect(call).toContain(`neo.consumer.id=${consumerToken.id}`);
});
test('consumer purposes refuse mutation/publication/check source execution before Docker create',async()=>{
 const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');
 const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 const operations: MainContainerOperation[]=[check,{kind:'bootstrap',sourceBundle:'/owned/scratch/source.bundle',baseSha:SHA,branch:'neo/todo-1'},{kind:'commit',message:'x',paths:['a'],expectedTree:SHA},...(['prepareTree','removeTree','applyPatch','stageIntent'] as const).map(kind=>({kind:'git',request:{kind,revision:SHA,key:'tree',patchFile:'/owned/scratch/a',paths:['a']}} as MainContainerOperation))];
 for(const operation of operations){const h=await consumerHarness();await expect(makeConsumerContainerController(h.options,h.deps).create(operation,consumerContainerIdentity(consumerToken,'op'))).rejects.toThrow(); expect(h.calls).toHaveLength(0);}
 const h=await consumerHarness('checkout');
 await expect(makeConsumerContainerController(h.options,h.deps).create({kind:'export',branch:'neo/todo-1',expectedSha:SHA,outputBundle:'/owned/scratch/out'},consumerContainerIdentity(consumerToken,'op'))).rejects.toThrow();expect(h.calls).toHaveLength(0);
});
test('consumer checkout refuses a scratch tree pinned to another revision',async()=>{
 const h=await consumerHarness('checkout');
 const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');
 const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 await expect(makeConsumerContainerController(h.options,h.deps).create({kind:'git',request:{kind:'prepareTree',revision:'f'.repeat(40),key:'tree'}},consumerContainerIdentity(consumerToken,'op'))).rejects.toThrow();
 expect(h.calls).toHaveLength(0);
});
test('consumer factory rejects selecting its source as writable checkout or scratch',async()=>{
 const h=await consumerHarness();const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');
 for(const options of [{...h.options,scratch:'/retained/checkout'}, {...h.options,purpose:{kind:'checkout' as const,checkoutPath:'/retained/checkout'}}, {...h.options,purpose:{...h.options.purpose,mountMode:'rw'}}])expect(()=>makeConsumerContainerController(options,h.deps)).toThrow();expect(h.calls).toHaveLength(0);
});
test('consumer controller validates full UUID/token/order identity before Docker I/O',async()=>{
 const h=await consumerHarness();const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 for(const patch of [{id:'22345678-1234-4234-8234-123456789abc'},{sourceGeneration:4},{requestedOrderId:'foreign'}])await expect(makeConsumerContainerController(h.options,h.deps).create({kind:'git',request:{kind:'head'}},consumerContainerIdentity({...consumerToken,...patch},'op'))).rejects.toThrow();expect(h.calls).toHaveLength(0);
});
test('consumer executor requires active frozen ledger revision before running a check',async()=>{
 const h=await consumerHarness('checkout');const {makeConsumerCheckExecutor}=await import('../src/engine/main-check-executor');
 for(const current of [{...consumerToken,state:'reserved',revision:SHA},{...consumerToken,state:'quarantined',revision:SHA},{...consumerToken,state:'active',revision:'f'.repeat(40)}]){
  let calls=0;const executor=makeConsumerCheckExecutor(h.options,{...h.deps,resourceDeps:{ledger:{workspaceConsumer:()=>current}} as any,lifetime:async()=>{calls++;return {ok:true,value:{...result(),containerId:ID,image}};}});
  await expect(executor.runOperation(check)).rejects.toThrow('active consumer revision required');expect(calls).toBe(0);
 }
});

test('consumer checkout explicitly permits only frozen revision and proved baseline',async()=>{
 const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');
 const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 for(const revision of [SHA,'e'.repeat(40)]) for(const kind of ['check','prepareTree']){
  const h=await consumerHarness('checkout');
  const operation: MainContainerOperation=kind==='check'?{...check,revision}:{kind:'git',request:{kind:'prepareTree',revision,key:'baseline'}};
  await makeConsumerContainerController({...h.options,baselineRevision:'e'.repeat(40)},h.deps).create(operation,consumerContainerIdentity(consumerToken,'op'));
  expect(h.calls.length).toBeGreaterThan(0);
 }
 for(const revision of ['f'.repeat(40)]){
  const h=await consumerHarness('checkout');
  await expect(makeConsumerContainerController({...h.options,baselineRevision:'e'.repeat(40)},h.deps).create({...check,revision},consumerContainerIdentity(consumerToken,'op'))).rejects.toThrow();expect(h.calls).toHaveLength(0);
 }
 for(const baselineRevision of ['HEAD','--all']){ const h=await consumerHarness('checkout'); expect(()=>makeConsumerContainerController({...h.options,baselineRevision},h.deps)).toThrow();expect(h.calls).toHaveLength(0); }
 const h=await consumerHarness();expect(()=>makeConsumerContainerController({...h.options,baselineRevision:'e'.repeat(40)},h.deps)).toThrow();expect(h.calls).toHaveLength(0);
});

test('fixed commit log uses confined readonly Git guards and rejects arbitrary fields',async()=>{
 const h=await harness();const request:WorkspaceGitRequest={kind:'commitLog',start:SHA,end:'e'.repeat(40),notPushed:true};
 await makeMainContainerController(h.options,h.deps).create({kind:'git',request},identity);
 const argv=h.calls.find(call=>call.argv.includes('create'))!.argv;
 expect(argv).toContain('log');expect(argv).toContain('--no-ext-diff');expect(argv).toContain('--no-textconv');expect(argv).toContain('--no-show-signature');expect(argv).toContain('--no-merges');expect(argv).toContain('--name-only');expect(argv).toContain(`${SHA}..${'e'.repeat(40)}`);expect(argv).toContain('/workspace');
 expect(argv.join(' ')).toContain('GIT_NO_LAZY_FETCH=1');expect(argv.join(' ')).toContain('neo_git_filter_guard');expect(argv.join(' ')).toContain('--no-pager');expect(argv.join(' ')).toContain('core.fsmonitor=false');
 for(const request of [{kind:'commitLog',start:SHA,end:SHA,argv:['--all']},{kind:'commitLog',start:'HEAD',end:SHA},{kind:'commitLog',start:SHA,end:SHA,notPushed:'yes'},{kind:'commitLog',start:SHA,end:SHA,treeKey:'foreign'}]){
  const x=await harness();await expect(makeMainContainerController(x.options,x.deps).create({kind:'git',request} as MainContainerOperation,identity)).rejects.toThrow();expect(x.calls).toHaveLength(0);
 }
 const consumer=await consumerHarness();const {makeConsumerContainerController}=await import('../src/engine/main-check-executor');const {consumerContainerIdentity}=await import('../src/engine/main-workspace-consumer-resources');
 await makeConsumerContainerController(consumer.options,consumer.deps).create({kind:'git',request},consumerContainerIdentity(consumerToken,'op'));
 const readArgv=consumer.calls.find(call=>call.argv.includes('create'))!.argv;expect(readArgv).toContain('type=bind,src=/retained/checkout,dst=/workspace,readonly');
});
test('fixed changed paths has only a SHA base, bounded readonly guard and no caller pathspec',async()=>{
 const h=await harness();await makeMainContainerController(h.options,h.deps).create({kind:'git',request:{kind:'changedPaths',base:SHA}},identity);
 const argv=h.calls.find(call=>call.argv.includes('create'))!.argv;
 for(const arg of ['diff','--name-only','-z','--relative','--diff-filter=d',`${SHA}..HEAD`])expect(argv).toContain(arg);
 expect(argv.join(' ')).toContain('neo_git_filter_guard');expect(argv.join(' ')).toContain('GIT_NO_LAZY_FETCH=1');
 for(const request of [{kind:'changedPaths',base:'HEAD'},{kind:'changedPaths',base:SHA,paths:['plans/**']},{kind:'changedPaths',base:SHA,argv:['--all']},{kind:'changedPaths',base:SHA,treeKey:'foreign'}]){const x=await harness();await expect(makeMainContainerController(x.options,x.deps).create({kind:'git',request} as any,identity)).rejects.toThrow();expect(x.calls).toHaveLength(0);}
});

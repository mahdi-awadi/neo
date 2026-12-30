import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, symlink, chmod, link } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { runCommand } from "../src/engine/run-command";
import { createWorkspaceOperationLock, runUnderLease, type WorkspaceOperationLease } from "../src/engine/main-workspace-resources";
import { makeMainCheckout, makeCanonicalHookReader, type MainImportApproval, type MainCheckoutDurabilityEvent } from "../src/engine/main-checkout";
import type { MainWorkspace, BoundWorkspaceAttempt } from "../src/engine/main-workspace-types";
import type { MainContainerOperation, ContainerResult } from "../src/engine/main-check-executor";

// Each case builds a fresh Git repository. The import and recovery cases
// also create bundles, inspect hooks and recheck ownership at every step.
setDefaultTimeout(60_000);
const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
const result = (stdout = ""): ContainerResult => ({ exit: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 0, containerId: "a".repeat(64), image: "fixture" });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "neo-main-checkout-test-")); directories.push(root);
  const canonical = join(root, "project"), ownedRoot = join(root, "owned");
  await mkdir(canonical, { mode: 0o700 });
  const git = async (cwd: string, args: string[]) => {
    const out = await runCommand(["/usr/bin/git", "-C", cwd, ...args], { cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, replaceEnv: true });
    if (out.exit !== 0) throw new Error(`fixture Git failed: ${args[0]}`);
    return out.stdout.trim();
  };
  await git(canonical, ["init", "--initial-branch=dev"]);
  await git(canonical, ["config", "user.name", "Fixture"]);
  await git(canonical, ["config", "user.email", "fixture@example.invalid"]);
  await writeFile(join(canonical, "README.md"), "base\n");
  await git(canonical, ["add", "README.md"]); await git(canonical, ["commit", "-m", "base"]);
  const baseSha = await git(canonical, ["rev-parse", "HEAD"]);
  const ledger = openLedger(":memory:");
  const todo = ledger.addTodo({ project: "project", folder: canonical, brief: "work", workClass: "background", createdBy: "company" }, 1);
  let workspace: MainWorkspace;
  let head = baseSha, branch = `neo/todo-${todo.id}`, dirty = "";
  let exportBundle: string | undefined;
  const operations: MainContainerOperation[] = [], hostCwds: string[] = [];
  const hookReader = makeCanonicalHookReader({ gitBinary: "/usr/bin/git", canonicalGitHome: root, maxOutputChars: 20000, controlTimeoutMs: 0 });
  const canonicalHooks = (await hookReader(canonical))!;
  let approval: MainImportApproval = { canonicalHooks, headSha: baseSha, baseSha, verification: "pass", hooks: "passed", security: { status: "complete", blocking: false }, policyIdentity: "fixture-policy" };
  let afterRef: (() => void) | undefined;
  let interruptBeforeRef = false;
  const lock = createWorkspaceOperationLock();
  let canonicalGate: (() => Promise<void>) | undefined;
  let lastLease: WorkspaceOperationLease | undefined;
  const durabilityEvents: MainCheckoutDurabilityEvent[] = [], trace: string[] = [];
  let durabilityFault: ((event: MainCheckoutDurabilityEvent) => void | Promise<void>) | undefined;
  const beginImport = ledger.beginWorkspaceImport.bind(ledger);
  ledger.beginWorkspaceImport = (...args) => { trace.push("journal"); return beginImport(...args); };
  const checkout = makeMainCheckout({ ownedRoot, gitBinary: "/usr/bin/git", maxBundleBytes: 1024 * 1024, maxOutputChars: 20000, controlTimeoutMs: 0 }, {
    ledger, lock, now: () => 10,
    canonicalLock: { run: async (_folder, work) => { await canonicalGate?.(); return work(); } },
    readCanonicalHooks: async w => hookReader(w.projectFolder),
    async run(argv, options) {
      const index = argv.indexOf("-C"); const cwd = index === -1 ? options.cwd : argv[index + 1]!;
      hostCwds.push(cwd);
      if (interruptBeforeRef && cwd === canonical && argv.includes("update-ref")) { interruptBeforeRef = false; throw new Error("simulated interruption before CAS"); }
      if (workspace && (cwd === workspace.path || cwd.startsWith(`${workspace.path}/`))) throw new Error("host private Git tripwire");
      return runCommand(argv, options);
    },
    async privateRun(w, operation, lease?: WorkspaceOperationLease) {
      if (lease) lastLease = lease;
      const perform = async () => {
      trace.push(`private:${operation.kind}`);
      operations.push(operation);
      if (operation.kind === "bootstrap") {
        await mkdir(join(w.path, ".git", "objects", "info"), { recursive: true });
        await writeFile(join(w.path, ".git", "config"), "");
        await writeFile(join(w.path, "README.md"), "base\n");
        return result();
      }
      if (operation.kind === "git") {
        if (operation.request.kind === "head") return result(`${head}\n`);
        if (operation.request.kind === "branch") return result(`${branch}\n`);
        if (operation.request.kind === "dirty") return result(dirty);
        if (operation.request.kind === "ancestor") return result();
      }
      if (operation.kind === "export" && exportBundle) { await copyFile(exportBundle, operation.outputBundle); return result(); }
      throw new Error("unexpected fake private operation");
      };
      return lease ? runUnderLease(lock, w.rootTodoId, lease, perform) : lock.run(w.rootTodoId, perform);
    },
    approveImport: async () => approval,
    afterRefUpdate: () => afterRef?.(),
    async onDurabilityEvent(event) {
      durabilityEvents.push(event); trace.push(`${event.kind}:${event.phase}:${event.target ?? event.path}`);
      await durabilityFault?.(event);
    },
  });
  const paths = checkout.paths(canonical, todo.id);
  const reserved = ledger.reserveMainWorkspace({ rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: canonical, path: paths.checkout,
    branch, baseBranch: "dev", baseSha, ports: [40000, 40001], namespace: `neo-todo-${todo.id}`, at: 2,
    projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0 });
  if ("refused" in reserved) throw new Error(reserved.refused); workspace = reserved;
  const bound = (): BoundWorkspaceAttempt => ({ todoId: todo.id, orderId: "order-a", workspace: { rootTodoId: todo.id, currentTodoId: todo.id, generation: workspace.generation } });
  const finalize = () => {
    ledger.recordOrder({ id: "order-a", source: "neo", folder: canonical, task: "work", chatId: 1, createdAt: 3 });
    ledger.updateTodo(todo.id, { orderId: "order-a", status: "running" });
    expect(ledger.setMainWorkspace(bound().workspace, "reserved", { state: "running", orderId: "order-a", updatedAt: 4 })).toBe(true);
    expect(ledger.requireTodoFinalization(bound(), 5)).toBe(true);
    expect(ledger.finalizeTodoAttempt(bound(), "complete", 6)).toBe(true);
    expect(ledger.setMainWorkspace(bound(), "running", { state: "finalizing", updatedAt: 7 })).toBe(true);
    workspace = ledger.mainWorkspaceForTodo(todo.id)!;
  };
  const makeResult = async (ref = branch) => {
    const producer = join(root, `trusted-bundle-producer-${operations.length}`);
    await git(root, ["clone", "--no-hardlinks", "--", canonical, producer]);
    await git(producer, ["config", "user.name", "Fixture"]); await git(producer, ["config", "user.email", "fixture@example.invalid"]);
    await git(producer, ["switch", "-c", ref]); await writeFile(join(producer, "result.txt"), "result\n");
    await git(producer, ["add", "result.txt"]); await git(producer, ["commit", "-m", "result"]);
    head = await git(producer, ["rev-parse", "HEAD"]); exportBundle = join(root, "executor-result.bundle");
    await git(producer, ["bundle", "create", exportBundle, `refs/heads/${ref}`]);
    approval = { ...approval, headSha: head };
    return head;
  };
  return { root, canonical, ownedRoot, git, ledger, checkout, todo, paths, baseSha, operations, hostCwds, bound, finalize, makeResult,
    lock, canonicalGate: (gate: typeof canonicalGate) => { canonicalGate = gate; }, lastLease: () => lastLease,
    durabilityEvents, trace, durabilityFault: (fault: typeof durabilityFault) => { durabilityFault = fault; },
    workspace: () => workspace, head: () => head, dirty: (value: string) => { dirty = value; }, branch: (value: string) => { branch = value; },
    approval: (value: MainImportApproval) => { approval = value; }, afterRef: (fn: () => void) => { afterRef = fn; }, beforeRef: () => { interruptBeforeRef = true; } };
}

test("bootstrap uses pinned bundle and independent private Git with no host private execution", async () => {
  const f = await fixture();
  expect(await f.checkout.source(f.canonical)).toEqual({ branch: "dev", sha: f.baseSha });
  expect((await f.checkout.prepare(f.workspace())).kind).toBe("ready");
  expect(f.operations[0]).toMatchObject({ kind: "bootstrap", baseSha: f.baseSha, branch: `neo/todo-${f.todo.id}` });
  expect(f.hostCwds).not.toContain(f.paths.checkout);
  expect(f.operations.some(op => op.kind === "git" && op.request.kind === "branch")).toBe(true);

});

test("retry preserves dirty files and original base without recloning", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace());
  await writeFile(join(f.paths.checkout, "unfinished.txt"), "keep me"); f.dirty("?? unfinished.txt\0");
  expect(await f.checkout.inspect(f.workspace())).toMatchObject({ kind: "ready", headSha: f.baseSha, dirty: true });
  expect(await readFile(join(f.paths.checkout, "unfinished.txt"), "utf8")).toBe("keep me");
  expect(f.operations.filter(op => op.kind === "bootstrap")).toHaveLength(1);
});

test("foreign and symlink checkouts refuse instead of overwriting", async () => {
  const f = await fixture(); await mkdir(f.paths.checkout, { recursive: true });
  await writeFile(join(f.paths.checkout, "foreign.txt"), "foreign");
  expect((await f.checkout.prepare(f.workspace())).kind).toBe("foreign");
  expect(await readFile(join(f.paths.checkout, "foreign.txt"), "utf8")).toBe("foreign");
  expect(f.operations).toEqual([]);
});

test("linked metadata and alternate object stores are rejected without host Git", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace());
  await writeFile(join(f.paths.checkout, ".git", "commondir"), "/foreign");
  expect((await f.checkout.inspect(f.workspace())).kind).toBe("foreign");
  await rm(join(f.paths.checkout, ".git", "commondir"));
  await writeFile(join(f.paths.checkout, ".git", "objects", "info", "alternates"), "/foreign/objects");
  expect((await f.checkout.inspect(f.workspace())).kind).toBe("foreign");
});

test("verified result imports only the owned ref and leaves canonical checkout and hooks untouched", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect(await f.checkout.importResult(f.bound(), next)).toEqual({ ok: true, headSha: next });
  expect(await f.git(f.canonical, ["rev-parse", "HEAD"])).toBe(f.baseSha);
  expect(await f.git(f.canonical, ["rev-parse", `refs/heads/neo/todo-${f.todo.id}`])).toBe(next);
  expect(await readFile(join(f.canonical, "README.md"), "utf8")).toBe("base\n");
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)).toMatchObject({ importedSha: next });
});

test("journal reconciles a crash after ref CAS without exporting or overwriting again", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  f.afterRef(() => { throw new Error("simulated interruption"); });
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBe(next);
  const exports = f.operations.filter(op => op.kind === "export").length;
  expect(await f.checkout.recoverImport(f.bound())).toEqual({ ok: true, headSha: next });
  expect(f.operations.filter(op => op.kind === "export")).toHaveLength(exports);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBeUndefined();
});

test("third-party ref movement is quarantined and never overwritten", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  await f.git(f.canonical, ["update-ref", `refs/heads/neo/todo-${f.todo.id}`, f.baseSha]);
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(await f.git(f.canonical, ["rev-parse", `refs/heads/neo/todo-${f.todo.id}`])).toBe(f.baseSha);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("quarantined");
});

test("forged bundle refs and missing security proof cannot import objects as ready", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult("forged");
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.importedSha).toBeUndefined();
});

test("SDK transport directories are unique, neutral and separate from writable mounts", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace());
  const lead = await f.checkout.createSdkCwd(f.workspace(), "lead"), helper = await f.checkout.createSdkCwd(f.workspace(), "implementer");
  expect(lead).not.toBe(helper); expect(lead.startsWith(f.paths.checkout)).toBe(false); expect(lead.startsWith(f.paths.scratch)).toBe(false);
  await expect(readFile(join(lead, ".git"))).rejects.toThrow();
});


test("configured canonical reference hooks refuse without execution or suppression", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  const marker = join(f.root, "host-hook-ran");
  await writeFile(join(f.canonical, ".git", "hooks", "reference-transaction"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(f.canonical, ".git", "hooks", "reference-transaction"), 0o700);
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBeUndefined();
  await expect(readFile(marker)).rejects.toThrow();
});

test("missing private checkout is not retirement proof without an engine cleanup receipt", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
  await rm(f.paths.checkout, { recursive: true });
  expect(await f.checkout.recoveryDisposition(f.ledger.mainWorkspaceForTodo(f.todo.id)!)).toBeUndefined();
});

test("owned removal receipt recovers interruption after deletion but before ledger settlement", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
  const workspace = f.ledger.mainWorkspaceForTodo(f.todo.id)!;
  expect(await f.checkout.remove(workspace, next, () => false)).toEqual({ kind: "unavailable" });
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("finalizing");
  expect(await f.checkout.recoveryDisposition(workspace)).toBe("released");
});

test("same-basename projects never share checkout identity and symlink replacement is foreign", async () => {
  const f = await fixture();
  expect(f.checkout.paths("/one/shared", 1).checkout).not.toBe(f.checkout.paths("/two/shared", 1).checkout);
  await f.checkout.prepare(f.workspace()); await rm(f.paths.checkout, { recursive: true });
  await symlink(f.canonical, f.paths.checkout);
  expect((await f.checkout.inspect(f.workspace())).kind).toBe("foreign");
  expect(await readFile(join(f.canonical, "README.md"), "utf8")).toBe("base\n");
});

test("current canonical hook configuration must still match frozen approval before ref mutation", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  const changed = join(f.root, "changed-hook-directory"); await mkdir(changed, { mode: 0o700 });
  await f.git(f.canonical, ["config", "core.hooksPath", changed]);
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBeUndefined();
});

test("result import cannot proceed with absent or blocking revision-bound security facts", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  f.approval({ headSha: next, baseSha: f.baseSha, verification: "pass", hooks: "passed", policyIdentity: "test",
    canonicalHooks: { directory: join(f.canonical, ".git", "hooks"), configurationIdentity: "b".repeat(64) },
    security: { status: "complete", blocking: true } } as unknown as MainImportApproval);
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.operations.filter(op => op.kind === "export")).toHaveLength(0);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.importedSha).toBeUndefined();
});


test("journal resumes before-CAS interruption from frozen bundle without another private operation", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  f.beforeRef(); expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBe(next);
  const count = f.operations.length;
  expect(await f.checkout.recoverImport(f.bound())).toEqual({ ok: true, headSha: next });
  expect(f.operations).toHaveLength(count);
});

test("reservation-before-filesystem interruption can prove absence without opening private Git", async () => {
  const f = await fixture();
  expect(await f.checkout.recoveryDisposition(f.workspace())).toBe("released");
  expect(f.operations).toEqual([]);
});

test("pre-order retry exports its pinned original commit after canonical HEAD advances", async () => {
  const f = await fixture(); const original = f.workspace();
  expect(await f.checkout.recoveryDisposition(original)).toBe("released");
  expect(f.ledger.settleWorkspacePreparation(original, "reserved", "released", 3)).toBe(true);
  await writeFile(join(f.canonical, "later.txt"), "later canonical work\n");
  await f.git(f.canonical, ["add", "later.txt"]); await f.git(f.canonical, ["commit", "-m", "later canonical work"]);
  const later = await f.git(f.canonical, ["rev-parse", "HEAD"]);
  const retry = f.ledger.reserveMainWorkspace({ ...original, at: 4, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0 });
  if ("refused" in retry) throw new Error(retry.refused);
  expect((await f.checkout.prepare(retry)).kind).toBe("ready");
  const bootstrap = f.operations.find(op => op.kind === "bootstrap");
  if (!bootstrap || bootstrap.kind !== "bootstrap") throw new Error("missing bootstrap");
  expect(await f.git(f.canonical, ["bundle", "list-heads", bootstrap.sourceBundle])).toBe(`${f.baseSha} HEAD`);
  expect(await f.git(f.canonical, ["rev-parse", "HEAD"])).toBe(later);
  expect(retry.baseSha).toBe(f.baseSha);
});

test("missing pinned canonical object is unavailable rather than a foreign checkout", async () => {
  const f = await fixture();
  const todo = f.ledger.addTodo({ project: "project", folder: f.canonical, brief: "missing base", workClass: "background", createdBy: "company" }, 3);
  const path = f.checkout.paths(f.canonical, todo.id).checkout;
  const w = f.ledger.reserveMainWorkspace({ ...f.workspace(), rootTodoId: todo.id, currentTodoId: todo.id, path, branch: `neo/todo-${todo.id}`,
    baseSha: "e".repeat(40), at: 4, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0 });
  if ("refused" in w) throw new Error(w.refused);
  expect((await f.checkout.prepare(w)).kind).toBe("unavailable");
  expect(f.operations).toEqual([]);
});


test("owner publication syncs file then directory before the first private operation", async () => {
  const f = await fixture(); expect((await f.checkout.prepare(f.workspace())).kind).toBe("ready");
  const owner = join(f.paths.control, "owner.json");
  const file = f.trace.indexOf(`file_sync:after:${owner}`), publication = f.trace.indexOf(`publish:after:${owner}`);
  const directory = f.trace.indexOf(`directory_sync:after:${owner}`), bootstrap = f.trace.indexOf("private:bootstrap");
  expect(file).toBeGreaterThanOrEqual(0); expect(publication).toBeGreaterThan(file);
  expect(directory).toBeGreaterThan(publication); expect(bootstrap).toBeGreaterThan(directory);
});

for (const failure of ["file_sync", "directory_sync"] as const) {
  test(`owner ${failure} failure cannot establish preparation; matching retry syncs again`, async () => {
    const f = await fixture(); const owner = join(f.paths.control, "owner.json");
    f.durabilityFault(event => { if (event.kind === failure && event.phase === "before" && event.target === owner) throw new Error("simulated EIO"); });
    expect((await f.checkout.prepare(f.workspace())).kind).not.toBe("ready"); expect(f.operations).toEqual([]);
    f.durabilityFault(undefined); f.trace.length = 0;
    expect((await f.checkout.prepare(f.workspace())).kind).toBe("ready");
    expect(f.trace).toContain(`file_sync:after:${owner}`); expect(f.trace).toContain(`directory_sync:after:${owner}`);
  });
  test(`frozen bundle ${failure} failure preserves private work and leaves no import journal`, async () => {
    const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
    const bundle = join(f.paths.control, `result-${next}.bundle`);
    f.durabilityFault(event => { if (event.kind === failure && event.phase === "before" && event.target === bundle) throw new Error("simulated EIO"); });
    expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(false);
    expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.pendingImportSha).toBeUndefined();
    expect(await readFile(join(f.paths.checkout, "README.md"), "utf8")).toBe("base\n");
    f.durabilityFault(undefined); f.trace.length = 0;
    expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
    const file = f.trace.indexOf(`file_sync:after:${bundle}`), directory = f.trace.indexOf(`directory_sync:after:${bundle}`);
    expect(file).toBeGreaterThanOrEqual(0); expect(directory).toBeGreaterThan(file); expect(f.trace.indexOf("journal")).toBeGreaterThan(directory);
  });
  test(`retirement receipt ${failure} failure preserves checkout and cannot settle`, async () => {
    const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
    expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
    let settled = false;
    f.durabilityFault(event => { if (event.kind === failure && event.phase === "before" && event.target?.includes("/retire-")) throw new Error("simulated EIO"); });
    expect(await f.checkout.remove(f.ledger.mainWorkspaceForTodo(f.todo.id)!, next, () => { settled = true; return true; })).toEqual({ kind: "unavailable" });
    expect(settled).toBe(false); expect(await readFile(join(f.paths.checkout, "README.md"), "utf8")).toBe("base\n");
    f.durabilityFault(undefined); f.trace.length = 0;
    expect(await f.checkout.remove(f.ledger.mainWorkspaceForTodo(f.todo.id)!, next, disposition => f.ledger.settleWorkspaceAttempt(f.bound(), disposition, 12))).toEqual({ kind: "removed" });
    expect(f.trace.some(value => value.startsWith("file_sync:after:") && value.includes("/retire-"))).toBe(true);
    expect(f.trace.some(value => value.startsWith("directory_sync:after:") && value.includes("/retire-"))).toBe(true);
  });
}

test("control ancestry directory-sync failure cannot publish ownership", async () => {
  const f = await fixture();
  f.durabilityFault(event => { if (event.kind === "directory_sync" && event.phase === "before" && event.path === join(f.paths.engineRoot, "control")) throw new Error("simulated directory EIO"); });
  expect((await f.checkout.prepare(f.workspace())).kind).not.toBe("ready"); expect(f.operations).toEqual([]);
  await expect(readFile(join(f.paths.control, "owner.json"))).rejects.toThrow();
});


test("publication crash aliases are repaired only inside owned control metadata", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace());
  const marker = join(f.paths.control, "owner.json"), alias = `${marker}.publish-11111111-1111-4111-8111-111111111111.tmp`;
  await link(marker, alias);
  expect((await f.checkout.inspect(f.workspace())).kind).toBe("ready");
  await expect(readFile(alias)).rejects.toThrow();
  const unknown = join(f.paths.control, "unowned-alias"); await link(marker, unknown);
  expect((await f.checkout.inspect(f.workspace())).kind).toBe("foreign");
  expect(await readFile(unknown, "utf8")).toBe(await readFile(marker, "utf8"));
});


test("an edit queued before the final lease is freshly inspected and retained", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
  let entered!: () => void, release!: () => void;
  const atCanonical = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.canonicalGate(() => { entered(); return gate; });
  const removal = f.checkout.remove(f.ledger.mainWorkspaceForTodo(f.todo.id)!, next, disposition => f.ledger.settleWorkspaceAttempt(f.bound(), disposition, 13));
  await atCanonical;
  await f.lock.run(f.todo.id, async () => { await writeFile(join(f.paths.checkout, "intervening.txt"), "preserve this work"); f.dirty("?? intervening.txt\0"); });
  release();
  expect(await removal).toEqual({ kind: "retained" });
  expect(await readFile(join(f.paths.checkout, "intervening.txt"), "utf8")).toBe("preserve this work");
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("retained");
});

test("terminal seal denies late leased work and keeps an ordinary writer queued through settlement", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
  let queued: Promise<void> | undefined, writerStarted = false, lateStarted = false, writerState: string | undefined;
  f.durabilityFault(async event => {
    if (event.kind !== "file_sync" || event.phase !== "before" || !event.target?.includes("/retire-") || queued) return;
    const lease = f.lastLease(); if (!lease) throw new Error("missing final inspection lease");
    await expect(runUnderLease(f.lock, f.todo.id, lease, async () => { lateStarted = true; })).rejects.toThrow("sealed");
    queued = f.lock.run(f.todo.id, async () => {
      writerStarted = true; writerState = f.ledger.mainWorkspaceForTodo(f.todo.id)?.state;
      // The real edit handler likewise rechecks ownership after acquiring the root queue.
      expect(f.ledger.readTodoAttemptFinalization(f.bound())).toBeUndefined();
    });
    await Promise.resolve(); expect(writerStarted).toBe(false);
  });
  expect(await f.checkout.remove(f.ledger.mainWorkspaceForTodo(f.todo.id)!, next, disposition => f.ledger.settleWorkspaceAttempt(f.bound(), disposition, 13)))
    .toEqual({ kind: "removed" });
  await queued; expect(writerStarted).toBe(true); expect(writerState).toBe("released"); expect(lateStarted).toBe(false);
});

test('released imported continuation bootstraps B while preserving original base A',async()=>{
  const f=await fixture();expect((await f.checkout.prepare(f.workspace())).kind).toBe('ready');
  const b=await f.makeResult();f.finalize();expect((await f.checkout.importResult(f.bound(),b)).ok).toBe(true);
  const current=f.ledger.mainWorkspaceForTodo(f.todo.id)!;
  expect(await f.checkout.remove(current,b,disposition=>f.ledger.settleWorkspaceAttempt(f.bound(),disposition,10))).toEqual({kind:'removed'});
  const restored=f.ledger.reserveMainWorkspace({rootTodoId:current.rootTodoId,currentTodoId:current.currentTodoId,projectFolder:current.projectFolder,path:current.path,branch:current.branch,baseBranch:current.baseBranch,baseSha:current.baseSha,ports:current.ports,namespace:current.namespace,at:11,projectCapacity:2,hostCapacity:2,activeProjectRuns:0,activeHostRuns:0});
  if('refused'in restored)throw Error(restored.refused);
  expect(restored.baseSha).toBe(f.baseSha);expect(restored.importedSha).toBe(b);
  expect((await f.checkout.prepare(restored)).kind).toBe('ready');
  const bootstrap=f.operations.filter(op=>op.kind==='bootstrap').at(-1)!;expect(bootstrap.kind==='bootstrap'&&bootstrap.baseSha).toBe(b);
});

test('released imported source refuses moved B before bootstrap',async()=>{
  const f=await fixture();await f.checkout.prepare(f.workspace());const b=await f.makeResult();f.finalize();await f.checkout.importResult(f.bound(),b);
  const current=f.ledger.mainWorkspaceForTodo(f.todo.id)!;await f.checkout.remove(current,b,disposition=>f.ledger.settleWorkspaceAttempt(f.bound(),disposition,10));
  const restored=f.ledger.reserveMainWorkspace({rootTodoId:current.rootTodoId,currentTodoId:current.currentTodoId,projectFolder:current.projectFolder,path:current.path,branch:current.branch,baseBranch:current.baseBranch,baseSha:current.baseSha,ports:current.ports,namespace:current.namespace,at:11,projectCapacity:2,hostCapacity:2,activeProjectRuns:0,activeHostRuns:0});if('refused'in restored)throw Error(restored.refused);
  await f.git(f.canonical,['update-ref',`refs/heads/${current.branch}`,f.baseSha,b]);const before=f.operations.filter(op=>op.kind==='bootstrap').length;
  expect((await f.checkout.prepare(restored)).kind).toBe('unavailable');expect(f.operations.filter(op=>op.kind==='bootstrap')).toHaveLength(before);
});

test("ADR-0120: discard removes a finalized attempt that was never imported; nothing reaches the canonical repository", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); await f.makeResult();
  const workspace = f.ledger.mainWorkspaceForTodo(f.todo.id)!;
  expect(await f.checkout.discard!(workspace, disposition => f.ledger.settleWorkspaceAttempt(f.bound(), disposition, 12))).toEqual({ kind: "removed" });
  await expect(readFile(join(f.paths.checkout, "README.md"))).rejects.toThrow();
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)).toMatchObject({ state: "released" });
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.importedSha).toBeUndefined();
  expect(await f.git(f.canonical, ["rev-parse", "HEAD"])).toBe(f.baseSha);
  expect(await f.git(f.canonical, ["for-each-ref", `refs/heads/neo/todo-${f.todo.id}`])).toBe("");
});

test("ADR-0120: discard refuses an imported attempt and keeps the checkout", async () => {
  const f = await fixture(); await f.checkout.prepare(f.workspace()); f.finalize(); const next = await f.makeResult();
  expect((await f.checkout.importResult(f.bound(), next)).ok).toBe(true);
  let settled = false;
  expect(await f.checkout.discard!(f.ledger.mainWorkspaceForTodo(f.todo.id)!, () => { settled = true; return true; })).toEqual({ kind: "unavailable" });
  expect(settled).toBe(false); expect(await readFile(join(f.paths.checkout, "README.md"), "utf8")).toBe("base\n");
});

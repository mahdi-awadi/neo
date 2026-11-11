import { describe, expect, test } from "bun:test";
import { createMainWorkspaceGit } from "../src/engine/main-workspace-git";
import type { ProducerCtx } from "../src/engine/verify";
import type { VerifyFiles } from "../src/engine/verify-files";
import { makeProducers } from "../src/engine/verify-producers";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { ContainerResult, WorkspaceGitRequest } from "../src/engine/main-check-executor";
import { createWorkspaceOperationLock, runUnderLease, type WorkspaceOperationLock, type WorkspaceOperationLease } from "../src/engine/main-workspace-resources";
const SHA = "a".repeat(40), OTHER = "b".repeat(40), ROOT = "/private/clone", SCRATCH = "/owned/scratch";
const result = (stdout = "", extra: Partial<ContainerResult> = {}): ContainerResult => ({ stdout, stderr: "", exit: 0, durationMs: 1, timedOut: false, truncated: false, containerId: "container", image: "image", ...extra });
function fixture(cfg = {}, lock?: WorkspaceOperationLock) {
  let active = true, inLease = false;
  const calls: WorkspaceGitRequest[] = [], leases: (WorkspaceOperationLease | undefined)[] = [];
  let reply = async (_r: WorkspaceGitRequest): Promise<ContainerResult> => result();
  let cleanups = 0;
  const lease = {} as WorkspaceOperationLease;
  const api = createMainWorkspaceGit({
    attempt: { rootTodoId: 1, currentTodoId: 2, generation: 3, expectedOrderId: "order" }, path: ROOT, scratchRoot: SCRATCH,
    canonicalRepoKey: "canonical-key", cfg: { ...DEFAULT_VERIFY_CFG, worktreeRoot: `${SCRATCH}/trees`, ...cfg },
    isCurrent: a => active && a.expectedOrderId === "order",
    lock: lock ?? { async run(_id, work) { return work(); }, async withLease(_id, work) { if (inLease) throw Error("recursive lock"); inLease = true; try { return await work(lease); } finally { inLease = false; } } },
    async runOperation(op, supplied) { if (op.kind !== "git") throw Error("unexpected operation"); calls.push(op.request); leases.push(supplied); return lock ? supplied ? runUnderLease(lock, 1, supplied, () => reply(op.request)) : lock.run(1, () => reply(op.request)) : reply(op.request); },
    async writePatch(patch) { expect(patch).toBe("patch"); return { path: `${SCRATCH}/inputs/patch`, async cleanup() { cleanups++; } }; },
  });
  return { ...api, calls, leases, lease, stale() { active = false; }, reply(fn: typeof reply) { reply = fn; }, cleanups: () => cleanups };
}
const entry = (p: string) => `100644 blob ${SHA}\t${p}\0`;
const facts = (status = "", pairs = "") => `/workspace\0${SHA}\0aaaaaaa subject\0${status}\0${"1"}\0${pairs}`;

describe("attempt-bound private Git adapter", () => {
  test("head, diff and ancestry use bounded structured operations", async () => {
    const f = fixture();
    f.reply(async r => result(r.kind === "head" ? `${SHA}\n` : r.kind === "diff" ? "diff" : ""));
    expect(await f.git.head(ROOT)).toBe(SHA);
    expect(await f.git.diff(ROOT, SHA, OTHER, ["a\tß"], true)).toBe("diff");
    expect(await f.git.isAncestor(ROOT, SHA, OTHER)).toBe(true);
    expect(await f.git.head("/elsewhere")).toBeUndefined();
    expect(await f.git.diff(ROOT, "HEAD", SHA)).toBeUndefined();
    f.reply(async () => result(SHA, { truncated: true }));
    expect(await f.git.head(ROOT)).toBeUndefined();
    expect(await f.git.isAncestor(ROOT, SHA, OTHER)).toBe(false);
  });
  test("status preserves unicode and both rename endpoints; scratch filters only verify dirty", async () => {
    const f = fixture();
    f.reply(async () => result("R  renamed\t新\0old\nname\0?? .neo/scratch/a\0"));
    expect(await f.git.dirtyOwn(ROOT)).toEqual(["renamed\t新", "old\nname"]);
    for (const bad of ["?M a\0", "!  a\0", "M  truncated", "R  dest\0", "?? ../escape\0", "?? a\0junk\0"]) {
      f.reply(async () => result(bad)); expect(await f.git.dirtyOwn(ROOT)).toBeUndefined();
    }
  });
  test("show distinguishes proven absence, missing listed blobs and broken inventory", async () => {
    const f = fixture();
    f.reply(async r => result(r.kind === "treeEntries" ? entry("a") : "present\0hello\0bytes"));
    expect(await f.git.show(ROOT, SHA, "a")).toBe("hello\0bytes");
    f.reply(async r => result(r.kind === "treeEntries" ? entry("a") : "absent\0"));
    expect(await f.git.show(ROOT, SHA, "missing")).toBeUndefined();
    expect(await f.policyAtHead(ROOT, SHA)).toEqual({ kind: "none" });
    f.reply(async r => result(r.kind === "treeEntries" ? entry(".neo/checks.json") : "absent\0"));
    expect((await f.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
    f.reply(async () => result(entry("a").slice(0, -1)));
    expect((await f.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
  });
  test("policy collects defaults, package aliases and dependsOn before synchronous resolution", async () => {
    const f = fixture();
    const files: Record<string, string> = { ".neo/checks.json": JSON.stringify({ version: 1, checks: [{ name: "test", run: "test" }], dependsOn: ["custom/config"] }), "package.json": '{"scripts":{"test":"bun test"}}', "bunfig.toml": "[test]", "custom/config": "yes" };
    f.reply(async r => result(r.kind === "treeEntries" ? Object.keys(files).map(entry).join("") : r.kind === "blob" ? `present\0${files[r.path]}` : ""));
    const p = await f.policyAtHead(ROOT, SHA); expect(p.kind).toBe("ok");
    if (p.kind === "ok") expect(p.policy.files.map(x => x.path)).toEqual([".neo/checks.json", "bunfig.toml", "custom/config"]);
    f.reply(async r => result(r.kind === "treeEntries" ? Object.keys(files).map(entry).join("") : r.kind === "blob" && r.path === "custom/config" ? "absent\0" : r.kind === "blob" ? `present\0${files[r.path]}` : ""));
    expect((await f.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
  });
  test("refresh uses one lease, retains baseline fingerprints and invalidates on failure", async () => {
    const f = fixture(); let hash = SHA, status = " M file\0";
    f.reply(async r => result(r.kind === "dirty" ? status : facts(status, `file\0${hash}\0`)));
    await f.refreshFacts(); expect(f.leases).toEqual([f.lease, f.lease]);
    expect(f.commitFinishGit.status(ROOT)).toEqual(["file"]);
    expect(f.commitFinishGit.root(ROOT)).toBe(ROOT);
    expect(f.commitFinishGit.repoKey(ROOT)).toBe("canonical-key");
    expect(f.commitFinishGit.fingerprint(`${ROOT}/file`)).toBe(SHA);
    hash = OTHER; status = ""; await f.refreshFacts();
    expect(f.commitFinishGit.fingerprint(`${ROOT}/file`)).toBe(OTHER);
    expect(f.calls.at(-1)).toEqual({ kind: "facts", paths: ["file"] });
    f.reply(async () => result("", { exit: 1 })); await f.refreshFacts();
    expect(f.commitFinishGit.status(ROOT)).toBeUndefined(); expect(f.commitFinishGit.head(ROOT)).toBeUndefined();
    expect(f.commitFinishGit.inRepo?.(ROOT)).toBe(true);
  });
  test("omitted new dirty paths and truncated or malformed facts never look clean", async () => {
    for (const bad of [facts("?? new\0"), facts().slice(0, -1), `/wrong\0${SHA}\0aaaaaaa subject\0\0${"1"}\0`, facts("R  dest\0"), facts("?? file\0", `file\0${SHA}`)]) {
      const f = fixture(); f.reply(async r => result(r.kind === "dirty" ? "" : bad));
      await f.refreshFacts(); expect(f.commitFinishGit.status(ROOT)).toBeUndefined();
    }
  });
  test("scratch registration rejects arbitrary folders; apply always awaits owned input cleanup", async () => {
    const f = fixture();
    expect("error" in await f.git.worktreeAdd(ROOT, SHA, "/unowned", "key")).toBe(true);
    const made = await f.git.worktreeAdd(ROOT, SHA, `${SCRATCH}/trees`, "../../evil");
    expect("path" in made).toBe(true); if (!("path" in made)) return;
    expect(made.path.startsWith(`${SCRATCH}/trees/verify-`)).toBe(true);
    expect(await f.git.apply("/unregistered", "patch")).toBe(false);
    expect(await f.git.apply(made.path, "patch")).toBe(true); expect(f.cleanups()).toBe(1);
    f.reply(async () => result("", { exit: 1 }));
    expect(await f.git.apply(made.path, "patch")).toBe(false); expect(f.cleanups()).toBe(2);
    f.reply(async () => result()); expect(await f.git.worktreeRemove(ROOT, made.path)).toBe(true);
    expect(await f.git.apply(made.path, "patch")).toBe(false);
  });
  test("stale generations invalidate async results and synchronous snapshots", async () => {
    const f = fixture(); f.reply(async r => result(r.kind === "dirty" ? "" : facts())); await f.refreshFacts();
    expect(f.commitFinishGit.status(ROOT)).toEqual([]); f.stale();
    expect(f.commitFinishGit.status(ROOT)).toBeUndefined(); expect(await f.git.head(ROOT)).toBeUndefined();
    expect((await f.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
  });
  test("bounded policy collection refuses aggregate bytes and failed optional blob reads", async () => {
    const files = { ".neo/checks.json": '{"version":1,"checks":[{"name":"test","run":["bun","test"]}]}', "package.json": "{}" };
    const f = fixture({ gitMaxBytes: 300, policyFileMaxBytes: 80 });
    f.reply(async r => result(r.kind === "treeEntries" ? Object.keys(files).map(entry).join("") : r.kind === "blob" && r.path === "package.json" ? "" : r.kind === "blob" ? `present\0${files[r.path as keyof typeof files]}` : "", r.kind === "blob" && r.path === "package.json" ? { exit: 1 } : {}));
    expect((await f.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
    const bounded = fixture({ gitMaxBytes: 50 });
    bounded.reply(async () => result(entry(".neo/checks.json")));
    expect((await bounded.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
    const aggregate = fixture({ gitMaxBytes: 300, policyFileMaxBytes: 200 });
    const many: Record<string, string> = { ".neo/checks.json": JSON.stringify({ version: 1, checks: [{ name: "test", run: ["bun", "test"] }], dependsOn: ["custom"] }), "package.json": " ".repeat(160), custom: " ".repeat(160) };
    aggregate.reply(async r => result(r.kind === "treeEntries" ? Object.keys(many).map(entry).join("") : r.kind === "blob" ? `present\0${many[r.path]}` : ""));
    expect((await aggregate.policyAtHead(ROOT, SHA)).kind).toBe("invalid");
  });
  test("new dirty paths receive fingerprints and failure invalidates snapshots before its await", async () => {
    const f = fixture();
    f.reply(async r => result(r.kind === "dirty" ? "?? 新\tfile\0" : facts("?? 新\tfile\0", `新\tfile\0${SHA}\0`)));
    await f.refreshFacts();
    expect(f.commitFinishGit.fingerprint(`${ROOT}/新\tfile`)).toBe(SHA);
    expect(f.commitFinishGit.headLine(ROOT)).toBe("aaaaaaa subject");
    expect(f.commitFinishGit.ignored?.(ROOT)).toBe(false);
    let release!: () => void;
    const pending = new Promise<void>(r => { release = r; });
    f.reply(async () => { await pending; return result("", { truncated: true }); });
    const refreshing = f.refreshFacts();
    expect(f.commitFinishGit.status(ROOT)).toBeUndefined();
    release(); await refreshing;
    expect(f.commitFinishGit.status(ROOT)).toBeUndefined();
  });
  test("staleness after dispatch fails closed and failed scratch preparation cleans its generated key", async () => {
    const f = fixture(); f.reply(async () => { f.stale(); return result(SHA); });
    expect(await f.git.head(ROOT)).toBeUndefined();
    const scratch = fixture(); scratch.reply(async r => result("", r.kind === "prepareTree" ? { exit: 1 } : {}));
    expect("error" in await scratch.git.worktreeAdd(ROOT, SHA, `${SCRATCH}/trees`, "unused")).toBe(true);
    expect(scratch.calls.map(r => r.kind)).toEqual(["prepareTree", "removeTree"]);
    const a = scratch.calls[0], b = scratch.calls[1];
    if (a?.kind === "prepareTree" && b?.kind === "removeTree") expect(a.key).toBe(b.key);
  });

  test("real held-out producer maps its declared .work root and preserves code-only pathspecs", async () => {
    const heldRoot = "/trusted/held-out";
    const f = fixture({ heldOut: { root: heldRoot } });
    const overlays: string[] = [], executed: string[] = [];
    f.reply(async r => result(r.kind === "diff" ? "patch" : ""));
    const files = new Proxy({} as VerifyFiles, { get(_target, key) {
      if (key === "overlayHeldOut") return async (overlay: string, target: string) => { expect(overlay).toBe("/trusted/suite"); overlays.push(target); };
      throw Error(`unexpected host filesystem operation: ${String(key)}`);
    } });
    const producer = makeProducers({ git: f.git, files, heldOut: () => ({ overlayDir: "/trusted/suite", run: [["bun", "test", "private.test.ts"]] }) }).heldout!;
    const ctx: ProducerCtx = {
      input: { orderId: "order", project: "project", folder: ROOT, repoFolder: ROOT, workKind: "feature", size: "standard", brief: "private verification", frozen: { kind: "none", why: "no_checks", detail: "fixture" }, acceptance: [], trigger: "settle" },
      cfg: { ...DEFAULT_VERIFY_CFG, worktreeRoot: `${SCRATCH}/trees`, heldOut: { root: heldRoot } },
      head: OTHER, baseSha: SHA, touched: ["src/main.ts", "tests/own.test.ts"], diff: "patch", findings: [], evidence: [],
      policy: { version: 1, setup: [], checks: [], groups: { migration: [], contract: [] }, paths: { tests: ["tests/**", "**/*.test.ts"], docs: [], ui: [], migration: [], contract: [] }, locales: [], heldOut: true, files: [], envProbe: [], programs: [] },
      async exec(kind, name, argv, _timeout, cwd) { expect(argv).toEqual(["bun", "test", "private.test.ts"]); executed.push(cwd!); return { kind, name, source: "engine", ok: true, exit: 0 }; },
      async execOut() { throw Error("unexpected execOut"); }, async prepare() { throw Error("unexpected prepare"); }, registerWorktree() {}, async release(path) { await f.git.worktreeRemove(ROOT, path); },
    };
    const out = await producer(ctx);
    expect(out.unavailable).toBeUndefined();
    expect(out.evidence).toEqual([{ kind: "heldout", name: "heldout-1", source: "engine", ok: true, exit: 0, private: true }]);
    expect(f.calls.map(r => r.kind)).toEqual(["prepareTree", "diff", "applyPatch", "removeTree"]);
    expect(f.calls[1]).toEqual({ kind: "diff", base: SHA, head: OTHER, paths: [".", ":(exclude,glob)tests/**", ":(exclude,glob)**/*.test.ts"], full: true });
    expect(overlays).toEqual(executed); expect(executed).toHaveLength(1);
    expect(executed[0]!.startsWith(`${SCRATCH}/trees/verify-`)).toBe(true);
    expect(f.cleanups()).toBe(1);
    expect(await f.git.apply(executed[0]!, "patch")).toBe(false);
    expect("error" in await f.git.worktreeAdd(ROOT, SHA, `${heldRoot}/other`, "key")).toBe(true);
  });
  test("diff pathspecs keep repository glob semantics without acquiring filesystem authority", async () => {
    const f = fixture(); f.reply(async () => result("patch"));
    expect(await f.git.diff(ROOT, SHA, OTHER, [".", ":(glob)**/*.test.ts", ":(exclude,glob)tests/**"], true)).toBe("patch");
    for (const invalid of ["/etc/passwd", "../secret", ":(glob)/etc/**", ":(exclude,glob)../secret", ":(literal)../secret", "a\0b"]) {
      const before = f.calls.length;
      expect(await f.git.diff(ROOT, SHA, OTHER, [invalid], true)).toBeUndefined();
      expect(f.calls).toHaveLength(before);
    }
  });

  test("SHA-256 Git object ids roundtrip through every revision and facts reader", async () => {
    const oid = "c".repeat(64), base = "d".repeat(64), f = fixture();
    const checks = '{"version":1,"checks":[{"name":"test","run":["bun","test"]}]}';
    f.reply(async r => {
      switch (r.kind) {
        case "head": return result(`${oid}\n`);
        case "treeEntries": return result(`100644 blob ${oid}\t.neo/checks.json\0`);
        case "blob": return result(r.path === ".neo/checks.json" ? `present\0${checks}` : "absent\0");
        case "dirty": return result(" M file\0");
        case "facts": return result(`/workspace\0${oid}\0${oid} subject\0 M file\0\0${"1"}\0file\0${oid}\0`);
        case "diff": return result("patch");
        default: return result();
      }
    });
    expect(await f.git.head(ROOT)).toBe(oid);
    expect(await f.git.show(ROOT, oid, ".neo/checks.json")).toBe(checks);
    expect((await f.policyAtHead(ROOT, oid)).kind).toBe("ok");
    expect(await f.git.diff(ROOT, base, oid)).toBe("patch");
    expect(await f.git.isAncestor(ROOT, base, oid)).toBe(true);
    const made = await f.git.worktreeAdd(ROOT, oid, `${SCRATCH}/trees`, "unused");
    expect("path" in made).toBe(true);
    if ("path" in made) expect(await f.git.worktreeRemove(ROOT, made.path)).toBe(true);
    await f.refreshFacts();
    expect(f.commitFinishGit.head(ROOT)).toBe(oid);
    expect(f.commitFinishGit.headLine(ROOT)).toBe(`${oid} subject`);
    expect(f.commitFinishGit.fingerprint(`${ROOT}/file`)).toBe(oid);
    expect(f.commitFinishGit.status(ROOT)).toEqual(["file"]);
  });

  test("file fact reads preserve framed UTF-8 names and refuse failed, truncated, oversized or stale evidence", async () => {
    const f = fixture({ gitMaxBytes: 32 });
    f.reply(async r => result(r.kind === "fileInventory" ? "a\0新\tname\n\0a\0" : "1\t2\ta\0"));
    const inventory = await f.fileInventory(ROOT);
    expect(inventory).toEqual(["a", "新\tname\n"]); expect(Object.isFrozen(inventory)).toBe(true);
    expect(await f.numstat(ROOT, SHA)).toBe("1\t2\ta\0");
    expect(f.calls).toEqual([{ kind: "fileInventory" }, { kind: "numstat", base: SHA }]);
    for (const bad of [result("unterminated"), result("../foreign\0"), result("a\0\0"), result("a\0", { exit: 1 }), result("a\0", { truncated: true }), result("新".repeat(11) + "\0")]) {
      f.reply(async () => bad); await expect(f.fileInventory(ROOT, "untracked")).rejects.toThrow();
    }
    f.reply(async () => result("", { timedOut: true })); await expect(f.numstat(ROOT, SHA)).rejects.toThrow();
    await expect(f.numstat(ROOT, "HEAD")).rejects.toThrow();
    f.stale(); await expect(f.fileInventory(ROOT)).rejects.toThrow();
  });

  test("one immutable registry exposes readiness and retains uncertain trees for cleanup", async () => {
    const f = fixture(); let duringPrepare: ReturnType<typeof f.registeredTrees> = [];
    f.reply(async r => {
      if (r.kind === "prepareTree") {
        duringPrepare = f.registeredTrees();
        expect(duringPrepare[0]?.state).toBe("uncertain");
        expect(() => f.resolveTree(duringPrepare[0]!.path)).toThrow();
      }
      return result();
    });
    const made = await f.git.worktreeAdd(ROOT, SHA, `${SCRATCH}/trees`, "unused");
    if (!("path" in made)) throw Error("fixture preparation failed");
    expect(duringPrepare[0]?.state).toBe("uncertain");
    const registered = f.registeredTrees(); expect(registered[0]).toMatchObject({ path: made.path, revision: SHA, state: "ready" });
    expect(Object.isFrozen(registered)).toBe(true); expect(Object.isFrozen(registered[0])).toBe(true);
    expect(f.resolveTree(made.path)).toEqual({ treeKey: registered[0]!.key });
    f.reply(async () => result("", { exit: 1 }));
    expect(await f.git.worktreeRemove(ROOT, made.path)).toBe(false);
    expect(f.registeredTrees()[0]?.state).toBe("uncertain");
    expect(await f.git.head(made.path)).toBeUndefined();
    await expect(f.fileInventory(made.path)).rejects.toThrow();
    f.reply(async () => result()); expect(await f.git.worktreeRemove(ROOT, made.path)).toBe(true);
    expect(f.registeredTrees()).toEqual([]);
    f.reply(async () => result("", { exit: 1 }));
    expect("error" in await f.git.worktreeAdd(ROOT, SHA, `${SCRATCH}/trees`, "unused")).toBe(true);
    expect(f.registeredTrees()[0]?.state).toBe("uncertain");
    expect(() => f.resolveTree("/unknown")).toThrow();
  });

  test("external fact refresh validates opaque leases without recursive locking", async () => {
    const lock = createWorkspaceOperationLock(), f = fixture({}, lock);
    f.reply(async r => result(r.kind === "dirty" ? "" : facts()));
    // Mock the same individually registered operations used by the production executor.
    let expired!: WorkspaceOperationLease;
    await lock.withLease(1, async lease => {
      expired = lease;
      await f.refreshFacts(lease);
      expect(f.commitFinishGit.head(ROOT)).toBe(SHA);
    });
    const count = f.calls.length;
    await f.refreshFacts(expired); expect(f.calls).toHaveLength(count); expect(f.commitFinishGit.head(ROOT)).toBeUndefined();
    await f.refreshFacts({} as WorkspaceOperationLease); expect(f.calls).toHaveLength(count);
    await lock.withLease(1, async lease => {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const pending = runUnderLease(lock, 1, lease, async () => wait);
      await f.refreshFacts(lease); expect(f.calls).toHaveLength(count);
      release(); await pending;
    });
    await f.refreshFacts(); expect(f.commitFinishGit.head(ROOT)).toBe(SHA);
  });

  test("queued removal supersedes a pending preparation and failed cleanup remains uncertain", async () => {
    const f = fixture({}, createWorkspaceOperationLock());
    let prepared!: () => void, entered!: () => void;
    const preparation = new Promise<void>(resolve => { prepared = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    f.reply(async r => {
      if (r.kind === "prepareTree") { entered(); await preparation; return result(); }
      if (r.kind === "removeTree") return result("", { exit: 1 });
      return result();
    });
    const adding = f.git.worktreeAdd(ROOT, SHA, `${SCRATCH}/trees`, "unused");
    await started;
    const target = f.registeredTrees()[0]!.path;
    const removing = f.git.worktreeRemove(ROOT, target);
    expect(f.registeredTrees()[0]?.state).toBe("uncertain");
    prepared();
    expect("error" in await adding).toBe(true);
    expect(await removing).toBe(false);
    expect(f.registeredTrees()[0]?.state).toBe("uncertain");
    expect(() => f.resolveTree(target)).toThrow();
    expect(await f.git.head(target)).toBeUndefined();
    await expect(f.fileInventory(target)).rejects.toThrow();
    await expect(f.numstat(target, SHA)).rejects.toThrow();
    expect(f.calls.map(r => r.kind)).toEqual(["prepareTree", "removeTree"]);
  });

});

test('actual Git registry preserves frozen engine classification across uncertain and ready replacement',async()=>{
 const f=fixture();let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 f.reply(async request=>{if(request.kind==='prepareTree'){entered();await gate;}return result();});
 const metadata={purpose:'verification-public' as const,reviewedOrderId:'order'};
 const creating=f.git.worktreeAdd(ROOT,SHA,`${SCRATCH}/trees`,'B',metadata);await ready;
 const uncertain=f.registeredTrees()[0]!;expect(uncertain.state).toBe('uncertain');expect(uncertain.metadata).toEqual(metadata);metadata.reviewedOrderId='attacker';expect(uncertain.metadata?.purpose==='verification-public'&&uncertain.metadata.reviewedOrderId).toBe('order');
 release();const made=await creating;if('error'in made)throw Error(made.error);const published=f.registeredTrees()[0]!;expect(published).not.toBe(uncertain);expect(published.metadata).toBe(uncertain.metadata);expect(Object.isFrozen(published.metadata)).toBe(true);
 expect(await f.git.worktreeRemove(ROOT,made.path)).toBe(true);expect(f.registeredTrees()).toHaveLength(0);
 const before=f.calls.length;expect(await f.git.worktreeAdd(ROOT,SHA,`${SCRATCH}/trees`,'bad',{purpose:'wrong'} as any)).toHaveProperty('error');expect(f.calls.length).toBe(before);
});

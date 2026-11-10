import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeProducers } from "../src/engine/verify-producers";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { clearVerifyCache, verify, type VerifyDeps, type VerifyGit, type VerifyInput } from "../src/engine/verify";
import type { ResolvedPolicy } from "../src/engine/verify-policy";

const roots: string[] = [];
afterEach(() => { clearVerifyCache(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const HEAD = "a".repeat(40), BASE = "b".repeat(40);
const DIFF = "diff --git a/src/a.ts b/src/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function rig(heldOut = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-async-verify-")); roots.push(root);
  const events: string[] = [];
  const policy: ResolvedPolicy = {
    version: 1, setup: [], checks: [{ name: "unit", argv: ["unit"], alias: "test" }],
    groups: { migration: [], contract: [] }, paths: { tests: ["tests/**"], docs: ["docs/**"], ui: [], migration: [], contract: [] },
    locales: [], heldOut, files: [], envProbe: [], programs: ["unit"],
  };
  let trees = 0;
  const git: VerifyGit = {
    head: async () => { events.push("head"); return HEAD; },
    dirtyOwn: async () => { events.push("dirty"); return []; },
    diff: async () => { events.push("diff"); return DIFF; },
    isAncestor: async () => { events.push("ancestor"); return true; },
    show: async () => { events.push("show"); return '{"scripts":{"test":"unit"}}'; },
    worktreeAdd: async () => { const path = join(root, `tree-${++trees}`); mkdirSync(path); events.push(`add:${path}`); return { path }; },
    worktreeRemove: async (_repo, path) => { events.push(`remove:${path}`); return true; },
    apply: async () => { events.push("apply"); return true; },
  };
  const input: VerifyInput = {
    orderId: "async-order", project: "p", folder: join(root, "private"), repoFolder: join(root, "private"),
    workKind: "chore", size: "quick", brief: "change", baseSha: BASE,
    frozen: { kind: "frozen", hash: "frozen", policy }, acceptance: [], trigger: "settle", ownPaths: ["src/a.ts"],
  };
  const deps: VerifyDeps = {
    cfg: { ...DEFAULT_VERIFY_CFG, worktreeRoot: root }, git,
    policyAtHead: async () => { events.push("policy"); return { kind: "ok", hash: "frozen", policy }; },
    run: async () => { events.push("run"); return { exit: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, truncated: false }; },
    slot: async () => () => { events.push("slot-release"); }, now: Date.now, record: () => 1,
  };
  return { root, events, git, input, deps, policy };
}

test("verification awaits asynchronous Git and frozen-policy facts before checks", async () => {
  const r = rig();
  const result = await verify(r.input, r.deps);
  expect(result.result).toBe("pass");
  expect(result.headSha).toBe(HEAD);
  expect(result.findings).toEqual([]);
  expect(r.events.slice(0, 7)).toEqual(["head", "dirty", "diff", "ancestor", "policy", "show", "show"]);
  expect(r.events.filter((e) => e === "run")).toHaveLength(1);
  expect(r.events.at(-1)).toBe("slot-release");
  expect(r.events.at(-2)).toStartWith("remove:");
});

test("asynchronous unknown dirty state fails closed before commands", async () => {
  const r = rig(); r.git.dirtyOwn = async () => undefined;
  const result = await verify(r.input, r.deps);
  expect(result.result).toBe("unavailable");
  expect(result.reason).toBe("cannot read the working tree state");
  expect(r.events).not.toContain("run");
});

test("asynchronous ancestry failure remains a history-rewrite finding", async () => {
  const r = rig(); r.git.isAncestor = async () => false;
  const result = await verify(r.input, r.deps);
  expect(result.findings.some((finding) => finding.rule === "history_rewritten")).toBe(true);
});

test("verification awaits cleanup before releasing its slot or publishing the result", async () => {
  const r = rig();
  // Isolate the cleanup seam from the independently asynchronous Git-fact test.
  r.git.head = () => HEAD; r.git.dirtyOwn = () => []; r.git.diff = () => DIFF; r.git.isAncestor = () => true;
  r.git.show = () => '{"scripts":{"test":"unit"}}';
  r.deps.policyAtHead = () => ({ kind: "ok", hash: "frozen", policy: r.policy });
  r.git.worktreeAdd = () => { const path = join(r.root, "sync-tree"); mkdirSync(path); return { path }; };
  const entered = deferred<void>(), removed = deferred<boolean>();
  r.git.worktreeRemove = async () => { entered.resolve(); return removed.promise; };
  let finished = false;
  const pending = verify(r.input, r.deps).then((value) => { finished = true; return value; });
  await entered.promise; await Promise.resolve();
  expect(finished).toBe(false);
  expect(r.events).not.toContain("slot-release");
  removed.resolve(true);
  expect((await pending).result).toBe("pass");
  expect(r.events.at(-1)).toBe("slot-release");
});

test("held-out async apply refusal is unavailable and its checkout is cleaned before release", async () => {
  const r = rig(true);
  r.git.apply = async () => { r.events.push("apply-refused"); return false; };
  r.deps.heldOutAvailable = () => true;
  r.deps.producers = makeProducers({ git: r.git, heldOut: () => ({ run: [["held-out"]] }) });
  const result = await verify(r.input, r.deps);
  expect(result.result).toBe("unavailable");
  expect(result.reason).toContain("code-only patch does not apply");
  expect(r.events).toContain("apply-refused");
  expect(r.events.filter((e) => e.startsWith("remove:"))).toHaveLength(2);
  expect(r.events.at(-1)).toBe("slot-release");
});

test("asynchronous producer cleanup completes before verification is recorded or returned", async () => {
  const r = rig(); r.input.workKind = "ui";
  const entered = deferred<void>(), cleaned = deferred<void>();
  let recorded = false, finished = false;
  r.deps.record = () => { recorded = true; return 1; };
  r.deps.producers = {
    captures: async () => ({
      evidence: [{ kind: "capture", name: "screen", source: "engine", ok: true }],
      cleanup: async () => { entered.resolve(); await cleaned.promise; },
    }),
  };
  const pending = verify(r.input, r.deps).then((value) => { finished = true; return value; });
  await entered.promise; await Promise.resolve();
  expect(recorded).toBe(false);
  expect(finished).toBe(false);
  cleaned.resolve();
  expect((await pending).result).toBe("pass");
  expect(recorded).toBe(true);
});

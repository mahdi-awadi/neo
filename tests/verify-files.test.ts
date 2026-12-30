import { expect, test } from "bun:test";
import { verify, clearVerifyCache, type VerifyDeps, type VerifyInput } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";

test("injected asynchronous file service restores frozen policy before running and reuses a code-only result without reading captures", async () => {
  clearVerifyCache();
  const events: string[] = [];
  const policy = { version: 1, setup: [], checks: [{ name: "test", argv: ["test"] }], groups: { migration: [], contract: [] }, paths: { tests: [], docs: [], ui: [], migration: [], contract: [] }, locales: [], heldOut: false, files: [{path: "checks.json", content: "frozen", sha256: "f"}], envProbe: [], programs: ["test"] };
  const input = { orderId: "file-tripwire", project: "p", folder: "/no-host/private", repoFolder: "/no-host/private", evidenceInbox: "/no-host/inbox", workKind: "chore", size: "quick", brief: "change", baseSha: "b".repeat(40), frozen: { kind: "frozen", hash: "f", policy }, acceptance: [], trigger: "settle" } as VerifyInput;
  const deps = { cfg: DEFAULT_VERIFY_CFG, git: { head: () => "a".repeat(40), diff: () => "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n", isAncestor: () => true, worktreeAdd: () => ({path: "/no-host/tree"}), worktreeRemove: () => true }, policyAtHead: () => ({ kind: "ok", hash: "f", policy }), files: { captureFingerprint: async () => { throw Error("unexpected inbox scan"); }, restoreFrozenFiles: async () => { await Promise.resolve(); events.push("restore"); return ["checks.json"]; } }, run: async () => { expect(events.at(-1)).toBe("restore"); return {exit: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, truncated: false}; }, slot: async () => () => {}, now: Date.now, record: () => 1 } as unknown as VerifyDeps;
  expect((await verify(input, deps)).result).toBe("pass");
  expect(events).toEqual(["restore"]);
  expect((await verify(input, deps)).result).toBe("pass");
  expect(events).toEqual(["restore"]);
  input.acceptance = [{id: "accept", kind: "required-auto", check: ["accept"]}] as VerifyInput["acceptance"];
  deps.producers = {acceptance: async (ctx) => {
    const prepared = await ctx.prepare(input.baseSha!, "reproduction-tripwire");
    expect(prepared.ok).toBe(true);
    if (prepared.ok) await ctx.release(prepared.path);
    return {evidence: [{kind: "acceptance", name: "accept", ok: true, source: "engine"}]};
  }};
  input.trigger = "reverify";
  expect((await verify(input, deps)).result).toBe("pass");
  expect(events).toEqual(["restore", "restore", "restore"]);
});

import { createHash } from "node:crypto";
import { makeProducers, type ProducerDeps } from "../src/engine/verify-producers";
import type { ProducerCtx } from "../src/engine/verify";
import type { VerifyFiles } from "../src/engine/verify-files";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
function producerRig() {
  const events: string[] = [];
  const files: VerifyFiles = {
    restoreFrozenFiles: async () => [],
    removeJunit: async () => {},
    readJunit: async () => "missing" as const,
    captureFingerprint: async () => "fingerprint",
    writeContract: async () => { await Promise.resolve(); events.push("contract"); },
    overlayHeldOut: async () => { await Promise.resolve(); events.push("overlay"); },
    captureManifest: async () => ({ text: JSON.stringify({ captures: [{ screen: "home", phase: "after", locale: "en", dir: "ltr", file: "screen.png", new: true, consoleErrors: 0, failedRequests: 0 }] }) }),
    captureFile: async () => ({bytes: png, sha256: hash(png)}),
    removeInbox: async () => { await Promise.resolve(); events.push("remove-inbox"); },
    existingFiles: async () => { await Promise.resolve(); events.push("exists"); return ["a.ts"]; },
  };
  const ctx = {
    input: { orderId: "o", project: "p", folder: "/absent/private", repoFolder: "/absent/private", evidenceInbox: "/absent/inbox", acceptance: [] }, cfg: { ...DEFAULT_VERIFY_CFG, captureLocales: ["en"], securitySignals: { ...DEFAULT_VERIFY_CFG.securitySignals, enabled: true } },
    head: "a".repeat(40), baseSha: "b".repeat(40), worktree: "/absent/tree", touched: ["a.ts", "deleted.ts"], diff: "", findings: [], evidence: [],
    exec: async (kind: string, name: string) => { events.push("exec"); return {kind, name, ok: true, source: "engine", exit: 0}; },
  } as unknown as ProducerCtx;
  const git = {worktreeAdd: async () => ({path: "/absent/held"}), diff: async () => "", worktreeRemove: async () => {events.push("remove-tree"); return true;}} as unknown as VerifyDeps["git"];
  // The engine's ctx owns tree bookkeeping: producers register a tree they made and release it (removal) when done.
  Object.assign(ctx, { registerWorktree: () => {}, release: async (path: string) => { await git.worktreeRemove("/absent/private", path); } });
  const deps: ProducerDeps = { files, git };
  return {events, files, ctx, deps};
}

test("private captures require byte store, validate snapshots, and await inbox cleanup", async () => {
  const r = producerRig();
  let stored = 0;
  r.deps.evidenceStore = { put: () => {throw new Error("host put forbidden");} };
  const missing = await makeProducers(r.deps).captures!(r.ctx);
  expect(missing.unavailable).toContain("putBytes unavailable");
  r.deps.evidenceStore.putBytes = async (_order, bytes) => { await Promise.resolve(); stored++; return {ref: "evidence:1", sha256: hash(bytes)}; };
  const good = await makeProducers(r.deps).captures!(r.ctx);
  expect(good.evidence[0]?.ok).toBe(true);
  expect(stored).toBe(1);
  expect(r.events).not.toContain("remove-inbox");
  await good.cleanup!();
  expect(r.events).toContain("remove-inbox");
  r.files.captureFile = async () => ({bytes: png, sha256: "forged"});
  expect((await makeProducers(r.deps).captures!(r.ctx)).unavailable).toContain("snapshot hash mismatch");
  expect(stored).toBe(1);
});

test("capture persistence cannot attribute another hash to approved bytes", async () => {
  const r = producerRig();
  r.deps.evidenceStore = { put: () => { throw Error("path persistence forbidden"); },
    putBytes: () => ({ ref: "crossed-receipt", sha256: "wrong" }) };
  const result = await makeProducers(r.deps).captures!(r.ctx);
  expect(result.unavailable).toContain("stored hash mismatch");
  expect(result.evidence).toEqual([]);
});

test("capture validation retains image, locale, and manifest limits before byte storage", async () => {
  const r = producerRig();
  r.deps.evidenceStore = {put: () => {throw new Error("host store");}, putBytes: () => {throw new Error("invalid snapshot stored");}};
  r.files.captureFile = async () => ({bytes: new Uint8Array([0]), sha256: hash(new Uint8Array([0]))});
  expect((await makeProducers(r.deps).captures!(r.ctx)).blocked).toContain("not a PNG or JPEG");
  r.files.captureFile = async () => ({bytes: png, sha256: hash(png)});
  r.ctx.cfg = {...r.ctx.cfg, captureLocales: ["en", "ar"]};
  expect((await makeProducers(r.deps).captures!(r.ctx)).blocked).toContain("no after capture for ar");
  r.files.captureManifest = async () => ({text: "x".repeat(r.ctx.cfg.gitMaxBytes + 1)});
  expect((await makeProducers(r.deps).captures!(r.ctx)).blocked).toContain("over the limit");
});

test("held-out overlay awaits file service before running and removing tree", async () => {
  const r = producerRig(); r.deps.heldOut = () => ({overlayDir: "/absent/trusted", run: [["test"]]});
  expect((await makeProducers(r.deps).heldout!(r.ctx)).evidence[0]?.ok).toBe(true);
  expect(r.events).toEqual(["overlay", "exec", "remove-tree"]);
});

test("review awaits confined existence inventory before scan and reviewer", async () => {
  const r = producerRig();
  r.deps.securityScan = async (_tree, paths) => {expect(paths).toEqual(["a.ts"]); expect(r.events).toEqual(["exists"]); r.events.push("scan"); return {available: true, incomplete: false, findings: []};};
  r.deps.review = async () => {expect(r.events).toEqual(["exists", "scan"]); return {called: true, deficiencies: [], costUsd: 0};};
  expect((await makeProducers(r.deps).review!(r.ctx)).evidence.at(-1)?.ok).toBe(true);
});

test("sided contracts await injected write before executing", async () => {
  const r = producerRig();
  r.ctx.policy = {groups: {contract: [{name: "compat", argv: ["check", "{contract}"], side: "consumer"}]}} as unknown as ProducerCtx["policy"];
  r.ctx.input.contract = {envs: ["dev"], provides: [], consumes: [{api: "api", contract: {dev: {path: "api.json", text: "{}", hash: "h"}}}]} as unknown as ProducerCtx["input"]["contract"];
  expect((await makeProducers(r.deps).contract!(r.ctx)).evidence[0]?.ok).toBe(true);
  expect(r.events).toEqual(["contract", "exec"]);
});

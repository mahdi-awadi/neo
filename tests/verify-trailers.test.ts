// W7 T23 (spec §8.5, T.8): the W1 evidence `trailers` for the trailer mode `require`.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runCommand } from "../src/engine/run-command";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { realPolicyGit, resolvePolicy, type Frozen } from "../src/engine/verify-policy";
import type { Verification } from "../src/engine/verdict";
import { trailerLines, type TrailerSet } from "../src/engine/trailers";
import { clearVerifyCache, createVerifySlots, failureBrief, realVerifyGit, verify, type TrailerCheck, type VerifyDeps, type VerifyInput } from "../src/engine/verify";
import { requiredEvidence, type ProfileInput } from "../src/engine/verify-profile";
import { makeProducers } from "../src/engine/verify-producers";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const SET: TrailerSet = { trace: "m4f2", todo: 1189, plan: "none" };
const sha = (c: string) => c.repeat(40);

const profile = (o: Partial<ProfileInput> = {}): ProfileInput => ({
  workKind: "chore", size: "quick", claim: "ready", touched: ["src/x.ts"], heldOutAvailable: false, autoItems: 0, cfg: DEFAULT_VERIFY_CFG, ...o,
});

describe("requiredEvidence: trailers", () => {
  test("added only when the profile asks for it", () => {
    expect(requiredEvidence(profile())).not.toContain("trailers");
    expect(requiredEvidence(profile({ trailers: false }))).not.toContain("trailers");
    expect(requiredEvidence(profile({ trailers: true }))).toEqual(["checks", "trailers"]);
  });
  test("an investigate order (nothing to commit) never needs it", () => {
    expect(requiredEvidence(profile({ trailers: true, workKind: "investigate", touched: [] }))).not.toContain("trailers");
  });
});

interface Repo { dir: string; base: string; head: string }
function mkRepo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "neo-vtrail-")) + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "ok", run: ["sh", "-c", "exit 0"] }], paths: { tests: ["tests/**"], docs: ["docs/**"] } }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

function harness(): { deps: VerifyDeps; cfg: VerifyCfg; rows: Verification[] } {
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-vtrail-root-")) };
  const rows: Verification[] = [];
  const git = realVerifyGit(cfg);
  const deps: VerifyDeps = {
    cfg, run: runCommand, git, policyAtHead: (f, s) => resolvePolicy(f, s, realPolicyGit, cfg),
    producers: makeProducers({ git }),
    record: (v) => { rows.push(v); return rows.length; }, slot: createVerifySlots(1), now: Date.now,
  };
  return { deps, cfg, rows };
}

function input(r: Repo, cfg: VerifyCfg, over: Partial<VerifyInput> = {}): VerifyInput {
  const p = resolvePolicy(r.dir, r.base, realPolicyGit, cfg);
  if (p.kind !== "ok") throw new Error("policy");
  const frozen: Frozen = { kind: "frozen", hash: p.hash, policy: p.policy };
  return { orderId: "ord-1", project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "chore", size: "quick", brief: "do", baseSha: r.base, frozen, acceptance: [], trigger: "settle", ...over };
}

afterEach(() => clearVerifyCache());

describe("verify: trailers evidence (T.8)", () => {
  test("all commits carry the set -> pass, with trailers evidence", async () => {
    const r = mkRepo();
    const h = harness();
    const check: TrailerCheck = { ok: [sha("a")], carried: [], missing: [] };
    const v = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: check }), h.deps);
    expect(v.result).toBe("pass");
    expect(v.evidence.find((e) => e.kind === "trailers")).toMatchObject({ name: "trailers", source: "engine", ok: true });
  });
  test("carried commits are accepted", async () => {
    const r = mkRepo();
    const h = harness();
    const v = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: { ok: [], carried: [sha("b")], missing: [] } }), h.deps);
    expect(v.result).toBe("pass");
  });
  test("a missing commit -> fail; the reason names the shas and the brief carries the exact lines", async () => {
    const r = mkRepo();
    const h = harness();
    const v = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: { ok: [], carried: [], missing: [sha("a"), sha("b")] } }), h.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("aaaaaaa");
    expect(v.reason).toContain("bbbbbbb");
    const brief = failureBrief(v, { n: 1, of: 2 });
    for (const l of trailerLines(SET)) expect(brief).toContain(l);
  });
  test("more than 10 missing: ten shas, then +N", async () => {
    const r = mkRepo();
    const h = harness();
    const missing = "0123456789abcdef".slice(0, 13).split("").map(sha);
    const v = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: { ok: [], carried: [], missing } }), h.deps);
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("+3");
    expect(v.reason).not.toContain("ccccccc, ddddddd, eeeeeee");
  });
  test("git could not be read (no check result) -> unavailable, never a pass", async () => {
    const r = mkRepo();
    const h = harness();
    const v = await verify(input(r, h.cfg, { trailers: SET }), h.deps);
    expect(v.result).toBe("unavailable");
  });
  test("no trailer set on the input (mode not require) -> no trailers evidence", async () => {
    const r = mkRepo();
    const h = harness();
    const v = await verify(input(r, h.cfg), h.deps);
    expect(v.result).toBe("pass");
    expect(v.evidence.some((e) => e.kind === "trailers")).toBe(false);
  });
  test("a changed check result is not served from the verification cache", async () => {
    const r = mkRepo();
    const h = harness();
    const bad = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: { ok: [], carried: [], missing: [sha("a")] } }), h.deps);
    const good = await verify(input(r, h.cfg, { trailers: SET, trailerCheck: { ok: [sha("a")], carried: [], missing: [] } }), h.deps);
    expect(bad.result).toBe("fail");
    expect(good.result).toBe("pass");
  });
});

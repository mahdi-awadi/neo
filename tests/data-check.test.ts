// The data kind's check (ADR-0121, plan P5 5.4): the manifest, the command rule, and two runs through the real verify().
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dataProducer, parseDataManifest } from "../src/engine/data-check";
import { governorAllows } from "../src/engine/acceptance";
import { DEFAULT_KINDS_CFG } from "../src/engine/work-kinds";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { realPolicyGit, resolvePolicy, type Frozen } from "../src/engine/verify-policy";
import { runCommand } from "../src/engine/run-command";

describe("manifest", () => {
  test("valid and invalid shapes", () => {
    expect(parseDataManifest('{"run":["bun","q.ts"],"output":"out/n.json","chart":"out/c.svg"}')).toEqual({ run: ["bun", "q.ts"], output: "out/n.json", chart: "out/c.svg" });
    expect(parseDataManifest("nope")).toContain("not valid JSON");
    expect(parseDataManifest('{"run":[],"output":"a","chart":"b"}')).toContain('"run"');
    expect(parseDataManifest('{"run":["x"],"output":"../etc/passwd","chart":"b"}')).toContain('"output"');
    expect(parseDataManifest('{"run":["x"],"output":"a","chart":"/abs.png"}')).toContain('"chart"');
  });
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';

function repo(script: string, committed: string, o: { programs?: string[]; chart?: string } = {}): { dir: string; base: string; frozen: (cfg: VerifyCfg) => Frozen } {
  const dir = mkdtempSync(join(tmpdir(), "neo-data-")) + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).stdout.trim();
  g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  // The policy's programs are the first words of its commands.
  const checks = (o.programs ?? ["bun"]).map((p, k) => ({ name: `c${k}`, run: p === "bun" ? ["bun", "--version"] : p === "rm" ? ["rm", "-f", "no-such-file"] : [p, "--version"] }));
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({ version: 1, checks }));
  g("add", "-A"); g("commit", "-qm", "init");
  const base = g("rev-parse", "HEAD");
  mkdirSync(join(dir, "q"));
  writeFileSync(join(dir, "q/run.ts"), script);
  writeFileSync(join(dir, "q/n.json"), committed);
  writeFileSync(join(dir, "q/c.svg"), o.chart ?? SVG);
  g("add", "-A"); g("commit", "-qm", "data");
  return { dir, base, frozen: (cfg) => {
    const p = resolvePolicy(dir, base, realPolicyGit, cfg);
    if (p.kind !== "ok") return { kind: "none", why: "no_checks", detail: JSON.stringify(p) };
    return { kind: "frozen", hash: p.hash, policy: p.policy };
  } };
}

async function run(script: string, committed: string, o: { programs?: string[]; manifest?: unknown; chart?: string } = {}) {
  const r = repo(script, committed, o);
  const inbox = join(r.dir, ".neo/evidence/run1");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "data.json"), JSON.stringify(o.manifest ?? { run: ["bun", "q/run.ts"], output: "q/n.json", chart: "q/c.svg" }));
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-wt-")) };
  const deps: VerifyDeps = {
    cfg, git: realVerifyGit(cfg), run: runCommand,
    policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    producers: { rerun: dataProducer({ cfg: () => DEFAULT_KINDS_CFG.data, allowed: (folder, argv) => governorAllows(folder)(argv) }) },
    record: () => 1, slot: createVerifySlots(1), now: Date.now,
  };
  clearVerifyCache();
  return verify({
    orderId: `ord-${Math.random().toString(36).slice(2, 10)}`, project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "data", size: "quick",
    brief: "b", baseSha: r.base, frozen: r.frozen(cfg), acceptance: [], trigger: "settle", evidenceInbox: inbox,
    claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
  }, deps);
}

const STABLE = 'await Bun.write("q/n.json", JSON.stringify({ total: 42 }));\n';
const FLAKY = 'await Bun.write("q/n.json", JSON.stringify({ total: Math.random() }));\n';

describe("data producer in verify()", () => {
  test("a reproducible script that matches the committed numbers, with a chart, passes", async () => {
    const v = await run(STABLE, JSON.stringify({ total: 42 }));
    expect(v.required).toEqual(["checks", "rerun"]); // the script is code: the project's checks run too
    expect(v.result).toBe("pass");
    expect(v.evidence.filter((e) => e.kind === "rerun").map((e) => e.name)).toEqual(["run 1", "run 2", "numbers", "chart"]);
  });
  test("numbers that change between runs fail", async () => {
    const v = await run(FLAKY, "{}");
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("differs");
  });
  test("numbers that differ from the committed file fail", async () => {
    const v = await run(STABLE, JSON.stringify({ total: 41 }));
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("committed");
  });
  test("a missing chart fails", async () => {
    const v = await run(STABLE, JSON.stringify({ total: 42 }), { chart: "not a chart" });
    expect(v.result).toBe("fail");
    expect(v.reason).toContain("PNG or SVG");
  });
  test("a program outside the policy, or a risky command, is never run", async () => {
    const v = await run(STABLE, JSON.stringify({ total: 42 }), { programs: ["git"] });
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("not one of the policy's programs");
    const w = await run(STABLE, JSON.stringify({ total: 42 }), { programs: ["bun", "rm"], manifest: { run: ["rm", "-rf", "q"], output: "q/n.json", chart: "q/c.svg" } });
    expect(w.result).toBe("blocked");
    expect(w.reason).toContain("governor");
  });
  test("no manifest: blocked", async () => {
    const v = await run(STABLE, "{}", { manifest: "x" });
    expect(v.result).toBe("blocked");
  });
});

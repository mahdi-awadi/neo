// W5 T18 (ADR-0096, AC I.1): the revision check of a deploy through the real hub, a real temp git repo and a fake runner.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import type { NeoConfig } from "../src/config";
import { findEvidence } from "../src/engine/deploy-evidence";
import { clearVerifyCache } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { createVerifyHub } from "../src/engine/verify-hub";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const ok = { exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };

function mkRepo(): { dir: string; base: string; head: string } {
  const dir = tmp("neo-rev-") + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  mkdirSync(join(dir, "db/migrations"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev"); sh(dir, "config", "user.email", "t@t"); sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({
    version: 1, checks: [{ name: "unit", run: ["unit-test"] }], groups: { migration: [{ name: "mig", run: ["mig-check"] }] },
    paths: { tests: ["tests/**"], docs: ["docs/**"], migration: ["db/migrations/**"] },
  }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "db/migrations/001.sql"), "select 1;\n");
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

function rig(failCmd?: string) {
  const neo = tmp("neo-folder-");
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("neo-revwt-"), evidenceDir: join(neo, "ev"), heldOut: { root: join(neo, "held") }, mode: "enforce" };
  const ledger = openLedger(":memory:");
  const calls: string[] = [];
  let reviews = 0;
  const hub = createVerifyHub({
    ledger, cfg: () => ({ verify: cfg } as unknown as NeoConfig),
    run: async (argv) => { calls.push(argv.join(" ")); return argv.join(" ") === failCmd ? { ...ok, exit: 1 } : ok; },
    review: (async () => { reviews++; return { called: true, deficiencies: [], costUsd: 0 }; }) as never,
    runOrder: (async () => { throw new Error("no real runs"); }) as never,
    neoFolder: neo, now: () => Date.now(),
  });
  return { ledger, hub, calls, reviews: () => reviews };
}

afterEach(() => clearVerifyCache());

describe("hub.verifyRevision", () => {
  test("records a revision row for deploy:7, runs checks and the migration group, no claim and no reviewer", async () => {
    const r = mkRepo(); const h = rig();
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const out = await h.hub.verifyRevision({ deployId: 7, project: "proj", folder: r.dir, sha: r.head, baseSha: r.base });
    expect(out.result).toBe("pass");
    expect(h.calls).toContain("unit-test");
    expect(h.calls).toContain("mig-check");
    expect(h.reviews()).toBe(0);
    const rows = h.ledger.verificationsForOrder("deploy:7");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "revision", result: "pass", headSha: r.head, project: "proj" });
    expect(rows[0]!.required).toEqual(["checks", "migration"]);
    // the lookup finds exactly that sha and policy hash, and nothing else
    expect(findEvidence(h.ledger, r.dir, r.head, rows[0]!.policyHash!)).toBeDefined();
    expect(findEvidence(h.ledger, r.dir, r.base, rows[0]!.policyHash!)).toBeUndefined();
    expect(findEvidence(h.ledger, r.dir, r.head, "other")).toBeUndefined();
  });

  test("a failing check is a fail row and is not evidence", async () => {
    const r = mkRepo(); const h = rig("unit-test");
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const out = await h.hub.verifyRevision({ deployId: 8, project: "proj", folder: r.dir, sha: r.head, baseSha: r.base });
    expect(out.result).toBe("fail");
    const row = h.ledger.verificationsForOrder("deploy:8")[0]!;
    expect(findEvidence(h.ledger, r.dir, r.head, row.policyHash ?? "x")).toBeUndefined();
  });

  test("an unaccepted policy is blocked, never a pass", async () => {
    const r = mkRepo(); const h = rig();
    const out = await h.hub.verifyRevision({ deployId: 9, project: "proj", folder: r.dir, sha: r.head, baseSha: r.base });
    expect(out.result).not.toBe("pass");
  });
});

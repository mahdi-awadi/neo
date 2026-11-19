// ADR-0115 P1b T10 (1.9b, S9.4): the review vote for risky big orders. Real verify() on a temp repo, fake reviewers.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ReviewInput, ReviewResult } from "../src/engine/review";
import type { RunCommandResult } from "../src/engine/run-command";
import { DEFAULT_SIZES_CFG, compileSizeRules } from "../src/engine/order-size";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps, type VerifyInput } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { makeProducers } from "../src/engine/verify-producers";
import { realPolicyGit, resolvePolicy } from "../src/engine/verify-policy";
import type { OrderSize } from "../src/engine/order-size";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
function mkRepo(file: string) {
  const dir = mkdtempSync(join(tmpdir(), "neo-vote-")) + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev"); sh(dir, "config", "user.email", "t@t"); sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["unit-test"] }] }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), "line1\nline2\nline3\n");
  writeFileSync(join(dir, "other.ts"), "x\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

const on = (over: Partial<VerifyCfg["reviewVote"]> = {}): VerifyCfg => ({
  ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-vote-wt-")),
  review: { ...DEFAULT_VERIFY_CFG.review, enabled: true, minSize: "standard" },
  reviewVote: { ...DEFAULT_VERIFY_CFG.reviewVote, enabled: true, ...over },
});

type Rev = (i: ReviewInput, o?: { path?: string }) => ReviewResult;
function go(cfg: VerifyCfg, file: string, size: OrderSize, review: Rev) {
  const r = mkRepo(file);
  const calls: Array<{ path: string; diff: string }> = [];
  const run: VerifyDeps["run"] = async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }) as RunCommandResult;
  const git = realVerifyGit(cfg);
  const deps: VerifyDeps = {
    cfg, run, git, policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    producers: makeProducers({
      git, review: async (i, o) => { calls.push({ path: o?.path ?? "review", diff: i.diff }); return review(i, o); },
      sizeRules: (project) => compileSizeRules(DEFAULT_SIZES_CFG, project, []),
    }),
    record: () => 1, slot: createVerifySlots(1), now: Date.now,
  };
  const p = resolvePolicy(r.dir, r.base, realPolicyGit, cfg);
  if (p.kind !== "ok") throw new Error("policy");
  const input: VerifyInput = {
    orderId: "ord-vote-1", project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "feature", size, brief: "b",
    baseSha: r.base, frozen: { kind: "frozen", hash: p.hash, policy: p.policy }, acceptance: [], trigger: "settle",
    claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
  };
  return { calls, v: verify(input, deps), r };
}
afterEach(() => clearVerifyCache());

const d = (file: string, line: number, text: string, severity: "blocker" | "major" = "major") => ({ severity, file, line, text });

describe("review vote (S9.4)", () => {
  test("S9.4 vote only for big + rule hit + knob; three permuted diffs; 2-of-3 kept", async () => {
    let n = 0;
    const answers = [
      [d("src/auth/login.ts", 2, "token never expires", "blocker"), d("other.ts", 1, "a lonely nit")],
      [d("src/auth/login.ts", 3, "the token does not expire", "major")],
      [],
    ];
    const t = go(on(), "src/auth/login.ts", "big", () => ({ called: true, costUsd: 0, deficiencies: answers[n++]! }));
    const v = await t.v;
    expect(t.calls.map((c) => c.path)).toEqual(["review-vote", "review-vote", "review-vote"]);
    expect(v.result).toBe("fail");
    const ev = v.evidence.find((e) => e.kind === "review");
    expect(ev?.name).toBe("review-vote");
    expect(ev?.note).toBe("3 of 3 passes · 1 kept");
    expect(ev?.excerpt).toContain("token never expires");
    expect(ev?.excerpt).not.toContain("lonely");
    const rows = v.reviewFindings ?? [];
    expect(rows.map((x) => [x.profile, x.pass, x.kept])).toEqual([["review-vote", 1, true], ["review-vote", 1, false], ["review-vote", 2, true]]);
  });
  test("each pass sees the same hunks in its own seeded order", async () => {
    const t = go(on(), "src/auth/login.ts", "big", () => ({ called: true, costUsd: 0, deficiencies: [] }));
    const v = await t.v;
    expect(v.result).toBe("pass");
    const sorted = (s: string) => s.split("\n").sort().join("\n");
    for (const c of t.calls) expect(sorted(c.diff)).toBe(sorted(t.calls[0]!.diff));
  });
  test("not big, no rule hit, or knob off → one plain review", async () => {
    for (const [cfg, file, size] of [[on(), "src/auth/login.ts", "standard"], [on(), "src/util.ts", "big"], [{ ...on(), reviewVote: DEFAULT_VERIFY_CFG.reviewVote }, "src/auth/login.ts", "big"]] as const) {
      clearVerifyCache();
      const t = go(cfg, file, size, () => ({ called: true, costUsd: 0, deficiencies: [] }));
      await t.v;
      expect(t.calls.map((c) => c.path)).toEqual(["review"]);
    }
  });
  test("fewer than quorum passes answered → unavailable", async () => {
    let n = 0;
    const t = go(on(), "src/billing/charge.ts", "big", () => (n++ === 0 ? { called: true, costUsd: 0, deficiencies: [] } : { called: false, costUsd: 0, deficiencies: [], error: "budget reserve" }));
    const v = await t.v;
    expect(v.result).toBe("unavailable");
    expect(v.reason).toBe("review vote: 1 of 3 passes");
  });
  test("settle off by default: a singleton blocker is dropped; settle opus confirms it with one review run", async () => {
    expect(DEFAULT_VERIFY_CFG.reviewVote.settle).toBe("off");
    const one = [[d("src/auth/login.ts", 2, "sql injection in the login query", "blocker")], [], []];
    let n = 0;
    const off = go(on(), "src/auth/login.ts", "big", () => ({ called: true, costUsd: 0, deficiencies: one[n++]! }));
    expect((await off.v).result).toBe("pass");
    clearVerifyCache();
    n = 0;
    const settle = go(on({ settle: "opus" }), "src/auth/login.ts", "big", (_i, o) =>
      o?.path === "review" ? { called: true, costUsd: 0, deficiencies: [d("src/auth/login.ts", 2, "sql injection in login query", "blocker")] } : { called: true, costUsd: 0, deficiencies: one[n++]! });
    const v = await settle.v;
    expect(settle.calls.map((c) => c.path)).toEqual(["review-vote", "review-vote", "review-vote", "review"]);
    expect(v.reason).toBe("review vote: 3 of 3 passes · 1 kept");
    expect(v.result).toBe("fail");
    expect(v.reviewFindings?.some((x) => x.profile === "review-settle" && x.kept)).toBe(true);
    expect(v.reviewFindings?.find((x) => x.profile === "review-vote")?.kept).toBe(true);
  });
});

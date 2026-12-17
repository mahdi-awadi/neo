// verify-hub.ts (W1 T16, ADR-0085): the adapter on DispatchDeps.verify. Real ledger (:memory:), real temp git repos,
// a fake `run` (commands), a fake `review` and a fake meter.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, readFileSync, symlinkSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import type { Ledger } from "../src/engine/ledger";
import type { NeoConfig } from "../src/config";
import type { RunCommandResult } from "../src/engine/run-command";
import type { ReviewInput, ReviewResult } from "../src/engine/review";
import type { Claim } from "../src/engine/verdict";
import { clearVerifyCache, type VerifyInput } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { createVerifyHub, freezeAndReconcile } from "../src/engine/verify-hub";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

const policyJson = (cmd: string) => JSON.stringify({ version: 1, checks: [{ name: "unit", run: [cmd] }], paths: { tests: ["tests/**"], docs: ["docs/**"] } });

interface Repo { dir: string; base: string; head: string }
function mkRepo(policyCmd = "unit-test", extra: Record<string, unknown> = {}): Repo {
  const dir = tmp("neo-hub-") + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({ ...JSON.parse(policyJson(policyCmd)), ...extra }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}
const commitPolicy = (r: Repo, cmd: string): string => {
  writeFileSync(join(r.dir, ".neo/checks.json"), policyJson(cmd));
  sh(r.dir, "add", "-A");
  sh(r.dir, "commit", "-qm", "policy");
  return sh(r.dir, "rev-parse", "HEAD");
};

const ok = (stdout = ""): RunCommandResult => ({ exit: 0, stdout, stderr: "", timedOut: false, truncated: false, durationMs: 1 });

interface Rig {
  ledger: Ledger; cfg: VerifyCfg; calls: Array<{ argv: string[]; cwd: string }>; reviews: ReviewInput[]; signals: Array<AbortSignal | undefined>;
  held: { value: boolean }; hub: ReturnType<typeof createVerifyHub>; evidenceDir: string; heldRoot: string; neo: string;
}
function rig(over: {
  cfg?: Partial<VerifyCfg>; run?: (argv: string[], cwd: string) => RunCommandResult | Promise<RunCommandResult>; review?: ReviewResult; reservedAlways?: boolean;
  /** ADR-0115: a review answer per call, extra hub deps and more NeoConfig. */
  reviewFn?: (i: ReviewInput, rd: { path?: string }) => ReviewResult; hubExtra?: Record<string, unknown>; neoCfg?: Record<string, unknown>;
} = {}): Rig {
  const neo = tmp("neo-folder-");
  const evidenceDir = join(neo, "ev");
  const heldRoot = join(neo, "held");
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("neo-hubwt-"), evidenceDir, heldOut: { root: heldRoot }, mode: "enforce", ...over.cfg };
  const ledger = openLedger(":memory:");
  const calls: Rig["calls"] = [];
  const reviews: ReviewInput[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const held = { value: over.reservedAlways ?? false };
  const hub = createVerifyHub({
    ledger, cfg: () => ({ verify: cfg, ...(over.neoCfg ?? {}) } as unknown as NeoConfig),
    run: async (argv, opts) => { calls.push({ argv, cwd: opts.cwd }); return over.run ? over.run(argv, opts.cwd) : ok(); },
    review: (async (i: ReviewInput, rd: { signal?: AbortSignal; path?: string }) => { reviews.push(i); signals.push(rd.signal); return over.reviewFn ? over.reviewFn(i, rd) : over.review ?? { called: true, deficiencies: [], costUsd: 0 }; }) as never,
    ...(over.hubExtra ?? {}),
    runOrder: (async () => { throw new Error("no real runs in tests"); }) as never,
    meter: { shouldThrottleBackground: () => held.value, note: () => {} } as never,
    neoFolder: neo, now: () => Date.now(),
  });
  return { ledger, cfg, calls, reviews, signals, held, hub, evidenceDir, heldRoot, neo };
}
const claim = (over: Partial<Claim> = {}): Claim => ({ status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [], ...over });
const policyItems = (l: Ledger) => l.attentionRows("proj", "verify").filter((r) => r.kind === "policy_changed");

function vin(r: Repo, h: Rig, over: Partial<VerifyInput> & { workClass?: "interactive" | "background" } = {}): VerifyInput & { workClass?: "interactive" | "background" } {
  const frozen = h.hub.freeze(r.dir, r.base, "proj");
  return { orderId: "ord-hub-0001", project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "chore", size: "quick", brief: "do", baseSha: r.base, frozen, acceptance: [], trigger: "settle", ...over };
}

afterEach(() => clearVerifyCache());

describe("modeFor and claims", () => {
  test("modeFor reads the live config; a project's own mode wins", () => {
    const h = rig({ cfg: { mode: "observe", projects: { proj: { mode: "enforce" } } } });
    expect(h.hub.modeFor("proj")).toBe("enforce");
    expect(h.hub.modeFor("other")).toBe("observe");
    h.cfg.mode = "off";
    expect(h.hub.modeFor("other")).toBe("off");
  });
  test("recordClaim writes the event claim_recorded; latestClaim reads the newest", () => {
    const h = rig();
    h.hub.recordClaim("o1", "/f", claim({ summary: "first" }), 1000);
    h.hub.recordClaim("o1", "/f", claim({ summary: "second" }), 2000);
    expect(h.ledger.listEvents({ kind: "claim_recorded", orderId: "o1" }).length).toBe(2);
    expect(h.hub.latestClaim("o1")?.summary).toBe("second");
    expect(h.hub.latestClaim("none")).toBeUndefined();
  });
  test("reverify of an unknown order is refused (T24 built it; the placeholder is gone)", async () => {
    const h = rig();
    expect(await h.hub.reverify("o1", "operator")).toMatchObject({ ok: false, text: expect.stringContaining("no todo") });
  });
});

describe("freeze and the policy_changed item (AC 1.2.6, 1.2.7)", () => {
  test("1.2.6: no checks file raises nothing; an unaccepted policy raises one item; a second freeze refreshes the same row", () => {
    const h = rig();
    const none = tmp("neo-nocheck-") + "/proj";
    mkdirSync(none, { recursive: true });
    sh(none, "init", "-q", "-b", "dev"); sh(none, "config", "user.email", "t@t"); sh(none, "config", "user.name", "t");
    writeFileSync(join(none, "a"), "a"); sh(none, "add", "-A"); sh(none, "commit", "-qm", "i");
    const f0 = h.hub.freeze(none, sh(none, "rev-parse", "HEAD"), "proj");
    expect(f0).toMatchObject({ kind: "none", why: "no_checks" });
    expect(policyItems(h.ledger)).toHaveLength(0);

    const r = mkRepo();
    const f1 = h.hub.freeze(r.dir, r.base, "proj");
    expect(f1).toMatchObject({ kind: "none", why: "unaccepted" });
    const items = policyItems(h.ledger);
    expect(items).toHaveLength(1);
    expect(items[0]!.key).toBe(r.dir);
    expect(items[0]!.facts).toMatchObject({ hash: (f1 as { resolvedHash: string }).resolvedHash, from: "", lines: "" });
    const f2 = h.hub.freeze(r.dir, r.base, "proj");
    expect(f2).toMatchObject({ kind: "none", why: "unaccepted" });
    expect(policyItems(h.ledger)).toHaveLength(1);
    expect(policyItems(h.ledger)[0]!.id).toBe(items[0]!.id);
  });

  test("1.2.6: accepted and equal resolves the item; drift refreshes facts with the diff; invalid carries the error", () => {
    const h = rig();
    const r = mkRepo();
    const first = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, first.resolvedHash, "operator");
    expect(h.hub.freeze(r.dir, r.base, "proj")).toMatchObject({ kind: "frozen", hash: first.resolvedHash });
    expect(policyItems(h.ledger).every((x) => x.resolvedAt !== undefined)).toBe(true);

    const sha2 = commitPolicy(r, "other-test");
    const f = h.hub.freeze(r.dir, sha2, "proj");
    expect(f).toMatchObject({ kind: "frozen", hash: first.resolvedHash });
    const open = policyItems(h.ledger).filter((x) => x.resolvedAt === undefined);
    expect(open).toHaveLength(1);
    const facts = open[0]!.facts as { hash: string; from: string; lines: string };
    expect(facts.from).toBe(first.resolvedHash);
    expect(facts.hash).not.toBe(first.resolvedHash);
    expect(facts.lines.length).toBeGreaterThan(0);
    expect(typeof facts.lines).toBe("string");

    writeFileSync(join(r.dir, ".neo/checks.json"), "{ not json");
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "bad");
    const bad = h.hub.freeze(r.dir, sh(r.dir, "rev-parse", "HEAD"), "proj");
    expect(bad).toMatchObject({ kind: "frozen", hash: first.resolvedHash });
    const open2 = policyItems(h.ledger).filter((x) => x.resolvedAt === undefined);
    expect(open2).toHaveLength(1);
    expect((open2[0]!.facts as unknown as { error?: string }).error).toBeTruthy();
  });

  test("1.2.7: the next freeze keeps the old policy; after acceptPolicy the one after freezes the new one", () => {
    const h = rig();
    const r = mkRepo();
    const a = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, a.resolvedHash, "operator");
    const sha2 = commitPolicy(r, "changed-test");
    const during = h.hub.freeze(r.dir, sha2, "proj");
    expect(during).toMatchObject({ kind: "frozen", hash: a.resolvedHash });
    const newHash = (during as { drift: { hash: string } }).drift.hash;
    h.ledger.acceptPolicy(r.dir, newHash, "operator");
    const after = h.hub.freeze(r.dir, sha2, "proj");
    expect(after).toMatchObject({ kind: "frozen", hash: newHash });
    expect((after as { drift?: unknown }).drift).toBeUndefined();
  });

  test("a policy_changed reconcile leaves the todo-keyed verify items alone", () => {
    const h = rig();
    const r = mkRepo();
    h.ledger.insertAttention({ project: "proj", folder: r.dir, source: "verify", kind: "acceptance", key: "todo:7", title: "t", severity: "high" }, 1);
    h.ledger.insertAttention({ project: "proj", folder: r.dir, source: "verify", kind: "verify_unavailable", key: "todo:8", title: "t", severity: "high" }, 1);
    h.hub.freeze(r.dir, r.base, "proj");
    const a = h.ledger.attentionRows("proj", "verify").find((x) => x.key === "todo:7")!;
    const b = h.ledger.attentionRows("proj", "verify").find((x) => x.key === "todo:8")!;
    expect(a.resolvedAt).toBeUndefined();
    expect(b.resolvedAt).toBeUndefined();
  });

  test("freezeAndReconcile is the free function the hub uses", () => {
    const h = rig();
    const r = mkRepo();
    const f = freezeAndReconcile({ ledger: h.ledger, cfg: h.cfg, now: 5 }, r.dir, r.base, "proj");
    expect(f.kind).toBe("none");
    expect(policyItems(h.ledger)).toHaveLength(1);
  });
});

describe("verify wiring", () => {
  function accepted(h: Rig, r: Repo): void {
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
  }

  test("a verification is recorded in the ledger and ends with the event verification_end", async () => {
    const h = rig();
    const r = mkRepo();
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h));
    expect(v.result).toBe("pass");
    expect(v.id).toBeGreaterThan(0);
    expect(h.ledger.verificationsForOrder("ord-hub-0001")).toHaveLength(1);
    expect(h.ledger.listEvents({ kind: "verification_end", orderId: "ord-hub-0001" })).toHaveLength(1);
  });

  test("acceptance passes are written into the todo's passes with the verification id", async () => {
    const h = rig();
    const r = mkRepo();
    writeFileSync(join(r.dir, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["unit-test"] }, { name: "acc", run: ["acc-check"] }] }));
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "p2");
    const base = sh(r.dir, "rev-parse", "HEAD");
    writeFileSync(join(r.dir, "more.ts"), "export const y = 2;\n");
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "c2");
    const f = h.hub.freeze(r.dir, base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const todo = h.ledger.addTodo({ project: "proj", folder: r.dir, brief: "b", workClass: "interactive", createdBy: "operator", acceptance: [{ id: "a1", text: "t", kind: "required-auto", check: ["acc-check"] }] } as never);
    const v = await h.hub.verify({ ...vin(r, h, { baseSha: base, todoId: todo.id, acceptance: [{ id: "a1", text: "t", kind: "required-auto", check: ["acc-check"] }] }), frozen: h.hub.freeze(r.dir, base, "proj") });
    expect(v.result).toBe("pass");
    const passes = h.ledger.todoById(todo.id)!.passes;
    expect(passes.a1).toMatchObject({ by: "engine", verificationId: v.id });
  });

  test("a background review held by the interactive reserve is not started: unavailable, budget reserve", async () => {
    const h = rig({ reservedAlways: true });
    const r = mkRepo();
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "background" }));
    expect(v.required).toContain("review");
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("budget reserve");
    expect(h.reviews).toHaveLength(0);
  });

  test("the verification's abort signal reaches the review run", async () => {
    const h = rig();
    const r = mkRepo();
    accepted(h, r);
    const ctl = new AbortController();
    await h.hub.verify({ ...vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }), signal: ctl.signal });
    expect(h.signals).toEqual([ctl.signal]);
  });

  test("an interactive review runs even when the reserve is held", async () => {
    const h = rig({ reservedAlways: true });
    const r = mkRepo();
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    expect(h.reviews).toHaveLength(1);
    expect(v.result).toBe("pass");
  });

  test("1.8.8: no security report in the worktree reads as signals unavailable; the scan runs as scanPath file <worktree> <files>", async () => {
    const h = rig();
    const r = mkRepo();
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    const scan = h.calls.find((c) => c.argv[1] === "file");
    expect(scan).toBeDefined();
    expect(scan!.argv[0]).toBe(join(homedir(), ".claude/security/scan.sh"));
    expect(scan!.argv[2]).toBe(scan!.cwd);
    expect(scan!.argv.slice(3)).toContain("src.ts");
    expect(v.evidence.find((e) => e.kind === "signals")?.note).toBe("signals unavailable");
    expect(h.reviews[0]!.signals?.available).toBe(false);
  });

  test("1.8.8: the newest write-*.json report is read into the signals", async () => {
    const h = rig({
      run: (argv, cwd) => {
        if (argv[1] === "file") {
          const dir = join(cwd, ".security/reports");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "write-20260101-000000.json"), JSON.stringify({ findings: [{ severity: "low", file: "old.ts", line: 1, message: "old" }] }));
          writeFileSync(join(dir, "write-20260102-000000.json"), JSON.stringify({ incomplete: [], findings: [{ severity: "high", file: "src.ts", line: 3, message: "bad thing" }] }));
        }
        return ok();
      },
    });
    const r = mkRepo();
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    expect(v.evidence.find((e) => e.kind === "signals")?.note).toBe("1 findings");
    expect(h.reviews[0]!.signals).toMatchObject({ available: true, incomplete: false });
    expect(h.reviews[0]!.signals!.findings[0]).toMatchObject({ severity: "high", file: "src.ts", line: 3, text: "bad thing" });
  });

  test("a failed scan command is signals unavailable, never clean", async () => {
    const h = rig({ run: (argv) => (argv[1] === "file" ? { ...ok(), exit: 1 } : ok()) });
    const r = mkRepo();
    accepted(h, r);
    await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    expect(h.reviews[0]!.signals?.available).toBe(false);
  });
});

describe("solo review reuse", () => {
  const tokens = { input: 120, output: 25, cacheRead: 40, cacheCreation: 8 };
  const probe = { envProbe: [["compiler", "--version"]] };
  const acceptance: VerifyInput["acceptance"] = [{ id: "a1", kind: "required-auto", text: "works", check: ["unit-test"] }];
  const solo = (reuseInSolo: boolean, run: (argv: string[]) => RunCommandResult, enabled = true) => rig({
    neoCfg: { solo: { enabled } },
    cfg: {
      review: { ...DEFAULT_VERIFY_CFG.review, reuseInSolo },
      securitySignals: { ...DEFAULT_VERIFY_CFG.securitySignals, enabled: false },
    },
    review: { called: true, tokens, costUsd: 0, deficiencies: [] }, run,
  });
  function order(h: Rig, r: Repo) {
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    return vin(r, h, { workKind: "feature", size: "standard", workClass: "interactive", claim: claim(), acceptance });
  }
  function suite(h: Rig) {
    const dir = join(h.heldRoot, "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ run: [["hidden-test"]] }));
  }

  test("paired replay saves one review with identical acceptance, detects private regression and invalidates lockfile change", async () => {
    const r = mkRepo("unit-test", { ...probe, heldOut: true });
    let fail = false;
    const run = ([cmd]: string[]) => cmd === "hidden-test" ? { ...ok("private-result"), exit: fail ? 1 : 0 } : ok("v1");
    const arms = [false, true].map((on) => {
      const h = solo(on, run);
      suite(h);
      return { h, input: order(h, r), outcomes: [] as Awaited<ReturnType<Rig["hub"]["verify"]>>[] };
    });
    for (const step of ["first", "duplicate", "hidden-failure", "recovered", "lockfile"]) {
      fail = step === "hidden-failure";
      if (step === "lockfile") {
        writeFileSync(join(r.dir, "bun.lock"), "new-version\n");
        sh(r.dir, "add", "-A");
        sh(r.dir, "commit", "-qm", "change lockfile");
      }
      for (const arm of arms) arm.outcomes.push(await arm.h.hub.verify(arm.input));
    }
    const proof = arms.map(({ h, input, outcomes }) => {
      expect(outcomes.map((v) => v.result)).toEqual(["pass", "pass", "fail", "pass", "pass"]);
      expect(outcomes[2]!.evidence.some((e) => e.private && !e.ok)).toBe(true);
      expect(outcomes[4]!.headSha).not.toBe(outcomes[3]!.headSha);
      expect(h.reviews.every((i) => !JSON.stringify(i).includes("private-result") && !i.evidence.some((e) => e.private))).toBe(true);
      expect(h.calls.filter((c) => c.argv[0] === "hidden-test")).toHaveLength(5);
      expect(h.calls.filter((c) => c.argv[0] === "unit-test")).toHaveLength(10);
      expect(h.ledger.verificationsForOrder(input.orderId)).toHaveLength(5);
      const accepted = outcomes.map((v) => [input.acceptance, v.acceptancePasses, v.result]);
      return { calls: h.reviews.length, acceptanceHash: createHash("sha256").update(JSON.stringify(accepted)).digest("hex"),
        tokens: (["input", "output", "cacheRead", "cacheCreation"] as const).map((k) => outcomes.reduce((t, v) => t + (v.tokens?.[k] ?? 0), 0)) };
    });
    const revisions = arms.map((arm) => arm.outcomes.map((v) => [v.headSha, v.policyHash]));
    expect(revisions[0]).toEqual(revisions[1]);
    expect(proof[0]!.acceptanceHash).toEqual(proof[1]!.acceptanceHash);
    expect(proof[0]!.acceptanceHash).toBe("26c817f944c82ccd570fe617a9046d72df4b8c997de7f8d2bbde0726a78d277b");
    expect(proof.map((p) => [p.calls, ...p.tokens])).toEqual([[4, 480, 100, 160, 32], [3, 360, 75, 120, 24]]);
    const { h, outcomes } = arms[1]!;
    const duplicate = h.ledger.verificationById(outcomes[1]!.id!)!;
    expect(duplicate.evidence.find((e) => e.kind === "review")).toMatchObject({ ok: true, reusedFrom: outcomes[0]!.id });
    expect(outcomes[1]!.tokens).toBeUndefined();
  });

  test("eligibility binds project, toolchain, acceptance and check output, bypassing operator reverify", async () => {
    const r = mkRepo("unit-test", probe);
    const other = { ...r, dir: join(tmp("neo-peer-"), "proj") };
    sh(r.dir, "clone", "-q", "--local", r.dir, other.dir);
    expect(sh(other.dir, "rev-parse", "HEAD")).toBe(r.head);
    let version = "v1", output = "a", durationMs = 0;
    const h = solo(true, ([cmd]) => ({ ...ok(cmd === "compiler" ? version : output), durationMs: ++durationMs }));
    const i = order(h, r);
    const verify = (input = i) => h.hub.verify(input);
    await verify();
    await verify();
    expect(h.reviews).toHaveLength(1);
    version = "v2";
    await verify();
    output = "b";
    await verify();
    await verify({ ...i, acceptance: [{ ...acceptance[0]!, text: "different" }] });
    await verify({ ...i, trigger: "reverify" });
    await verify();
    await verify(order(h, other)); // same project name, order id, filenames and revision, different folder
    expect(h.reviews).toHaveLength(7);
  });

  test("the source must be recorded, approved and clean, including after a change of policy", async () => {
    const r = mkRepo("unit-test", probe);
    let write = false;
    const h = rig({
      neoCfg: { solo: { enabled: true } },
      cfg: { review: { ...DEFAULT_VERIFY_CFG.review, reuseInSolo: true }, securitySignals: { ...DEFAULT_VERIFY_CFG.securitySignals, enabled: false } },
      run: ([cmd], cwd) => {
        if (write && cmd === "unit-test") writeFileSync(join(cwd, "src.ts"), "dirty");
        return ok("v1");
      },
    });
    const i = order(h, r);
    const v1 = await h.hub.verify(i);
    const v2 = await h.hub.verify(i);
    expect(v2.evidence.find((e) => e.kind === "review")?.reusedFrom).toBe(v1.id);
    write = true;
    await h.hub.verify(i);
    write = false;
    await h.hub.verify(i);
    expect(h.reviews).toHaveLength(3);
    const next = commitPolicy(r, "new-check");
    const f = h.hub.freeze(r.dir, next, "proj");
    if (f.kind !== "frozen" || !f.drift) throw new Error("expected a new policy");
    h.ledger.acceptPolicy(r.dir, f.drift.hash, "operator");
    // Simulate an order still bound to the older, immutable revision and start policy.
    const pinned = { ...i, endHead: r.head, endClean: true };
    await h.hub.verify(pinned);
    await h.hub.verify(pinned);
    expect(h.reviews).toHaveLength(5);
  });

  test("losing a required held-out suite during a run cannot authorize a review or a pass", async () => {
    const r = mkRepo("unit-test", { ...probe, heldOut: true });
    let lose = false;
    const h = solo(true, () => {
      if (lose) writeFileSync(join(h.heldRoot, "proj", "run.json"), "{}");
      return ok("v1");
    });
    suite(h);
    const i = order(h, r);
    expect((await h.hub.verify(i)).result).toBe("pass");
    lose = true;
    expect((await h.hub.verify(i)).result).toBe("unavailable");
    expect(h.reviews).toHaveLength(1);
  });

  test("a vote policy or unavailable security scan disables plain review reuse", async () => {
    const h = solo(true, () => ok("v1"));
    const i = order(h, mkRepo("unit-test", probe));
    h.cfg.reviewVote = { ...h.cfg.reviewVote, enabled: true };
    await h.hub.verify(i);
    await h.hub.verify(i);
    h.cfg.reviewVote = { ...h.cfg.reviewVote, enabled: false };
    h.cfg.securitySignals = { ...h.cfg.securitySignals, enabled: true };
    await h.hub.verify(i);
    await h.hub.verify(i);
    expect(h.reviews).toHaveLength(4);
  });

  test("a dirty source lockfile at the same HEAD cannot reuse the previous review", async () => {
    const r = mkRepo("unit-test", probe);
    const h = solo(true, () => ok("v1"));
    const i = order(h, r);
    await h.hub.verify(i);
    writeFileSync(join(r.dir, "bun.lock"), "uncommitted change\n");
    await h.hub.verify(i);
    expect(h.reviews).toHaveLength(2);
    expect((await h.hub.verify({ ...i, ownPaths: ["bun.lock"] })).result).toBe("blocked");
  });

  test("a missing probe still reruns held-out checks, even with identical HEAD", async () => {
    let fail = false;
    const h = solo(true, ([cmd]) => ({ ...ok(), exit: fail && cmd === "hidden-test" ? 1 : 0 }));
    suite(h);
    const i = order(h, mkRepo("unit-test", { heldOut: true }));
    expect((await h.hub.verify(i)).result).toBe("pass");
    expect((await h.hub.verify(i)).result).toBe("pass");
    expect(h.reviews).toHaveLength(2);
    fail = true;
    expect((await h.hub.verify(i)).result).toBe("fail");
  });

  test("untrusted probes, incomplete evidence and disabled solo never seed reuse", async () => {
    const r = mkRepo("unit-test", probe);
    for (const value of [ok(" "), { ...ok("v1"), exit: 1 }, { ...ok("v1"), truncated: true }, { ...ok("v1"), timedOut: true }]) {
      const h = solo(true, ([cmd]) => cmd === "compiler" ? value : ok());
      const i = order(h, r);
      await h.hub.verify(i);
      await h.hub.verify(i);
      expect(h.reviews).toHaveLength(2);
    }
    const normal = solo(true, () => ok("v1"), false);
    const i = order(normal, r);
    await normal.hub.verify(i);
    await normal.hub.verify(i);
    expect(normal.reviews).toHaveLength(2);
  });
});

describe("held-out suites, roots and programs", () => {
  test("heldOutRoots lists the resolved root and its .work", () => {
    const h = rig();
    expect(h.hub.heldOutRoots()).toEqual([h.heldRoot, join(h.heldRoot, ".work")]);
  });

  test("a project's suite is read from <root>/<project>/run.json with an overlay folder; it drives heldOutAvailable", async () => {
    const h = rig();
    const r = mkRepo("unit-test", { heldOut: true });
    const proj = join(h.heldRoot, "proj");
    mkdirSync(join(proj, "overlay"), { recursive: true });
    writeFileSync(join(proj, "overlay", "held.test.ts"), "x");
    writeFileSync(join(proj, "run.json"), JSON.stringify({ run: [["held-run", "a"]], timeoutMs: 1234 }));
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    expect(v.required).toContain("heldout");
    const ho = h.calls.find((c) => c.argv[0] === "held-run");
    expect(ho).toBeDefined();
    expect(ho!.cwd.startsWith(join(h.heldRoot, ".work"))).toBe(true);
  });

  test("a missing or broken run.json is no suite (and a project name with a path separator is none)", async () => {
    const h = rig();
    mkdirSync(join(h.heldRoot, "proj"), { recursive: true });
    writeFileSync(join(h.heldRoot, "proj", "run.json"), "{ nope");
    // reached through verify's heldOutAvailable: with no suite the profile never asks for heldout
    const r = mkRepo();
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", workClass: "interactive" }));
    expect(v.required).not.toContain("heldout");
    const v2 = await h.hub.verify({ ...vin(r, h, { orderId: "ord-hub-0002", workKind: "feature", size: "big", workClass: "interactive" }), project: "../etc" });
    expect(v2.required).not.toContain("heldout");
  });

  test("acceptancePrograms are the accepted policy's programs; undefined when none is accepted", () => {
    const h = rig();
    const r = mkRepo();
    expect(h.hub.acceptancePrograms(r.dir)).toBeUndefined();
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    expect(h.hub.acceptancePrograms(r.dir)).toEqual(["unit-test"]);
  });
});

describe("the evidence store and its prune cadence", () => {
  test("putBytes snapshots bytes, derives image names and MIME, and reuses identical content", async () => {
    const { createEvidenceStore } = await import("../src/engine/verify-hub");
    const { fileKind } = await import("../src/engine/file-kind");
    const root = tmp("neo-bytes-");
    const store = createEvidenceStore(() => root);
    for (const [bytes, ext, mime] of [
      [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 42]), "png", "image/png"],
      [Buffer.from([255, 216, 255, 224, 42]), "jpg", "image/jpeg"],
      [Buffer.from("ordinary bytes"), "bin", "application/octet-stream"],
    ] as const) {
      const snapshot = Buffer.from(bytes);
      const hash = createHash("sha256").update(snapshot).digest("hex");
      const pending = store.putBytes!("ord-byte", bytes);
      bytes.fill(0);
      const out = await pending;
      expect(out).toEqual({ ref: join(root, "ord-byte", `${hash}.${ext}`), sha256: hash });
      if ("error" in out) throw new Error(out.error);
      expect(readFileSync(out.ref)).toEqual(snapshot);
      expect(fileKind(out.ref, readFileSync(out.ref)).mime).toBe(mime);
      expect(await store.putBytes!("ord-byte", snapshot)).toEqual(out);
    }
    expect(readdirSync(join(root, "ord-byte"))).toHaveLength(3);
    expect("error" in await store.putBytes!("../escape", Buffer.from("x"))).toBe(true);
  });

  test("store refuses directory aliases, symlinks, hardlinks, and mismatched hash destinations", async () => {
    const { createEvidenceStore } = await import("../src/engine/verify-hub");
    const root = tmp("neo-byte-alias-");
    const outside = tmp("neo-outside-");
    const store = createEvidenceStore(() => root);
    const bytes = Buffer.from("content");
    const hash = createHash("sha256").update(bytes).digest("hex");
    symlinkSync(outside, join(root, "ord-alias"));
    expect("error" in await store.putBytes!("ord-alias", bytes)).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    for (const kind of ["symlink", "hardlink", "directory", "mismatch"]) {
      const folder = join(root, kind);
      mkdirSync(folder);
      const target = join(folder, `${hash}.bin`);
      const foreign = join(outside, kind);
      writeFileSync(foreign, bytes);
      if (kind === "symlink") symlinkSync(foreign, target);
      else if (kind === "hardlink") linkSync(foreign, target);
      else if (kind === "directory") mkdirSync(target);
      else writeFileSync(target, "different");
      expect("error" in await store.putBytes!(kind, bytes)).toBe(true);
      expect(readFileSync(foreign)).toEqual(bytes);
    }
  });

  test("canonical put preserves its basename collision rule without overwriting a second collision", async () => {
    const { createEvidenceStore } = await import("../src/engine/verify-hub");
    const root = tmp("neo-collision-");
    const store = createEvidenceStore(() => root);
    const src = join(tmp("neo-source-"), "shot.png");
    writeFileSync(src, "first");
    const first = store.put("ord", src);
    writeFileSync(src, "second");
    const hash = createHash("sha256").update("second").digest("hex");
    const second = store.put("ord", src);
    expect(second).toEqual({ ref: join(root, "ord", `${hash.slice(0, 8)}-shot.png`), sha256: hash });
    expect(store.put("ord", src)).toEqual(second);
    if ("error" in first || "error" in second) throw new Error("store failed");
    expect(readFileSync(first.ref, "utf8")).toBe("first");
    writeFileSync(second.ref, "tampered");
    expect("error" in store.put("ord", src)).toBe(true);
    expect(readFileSync(second.ref, "utf8")).toBe("tampered");
  });
  test("put copies under <evidenceDir>/<orderId>/<file> with the sha256", async () => {
    const h = rig();
    const src = join(tmp("neo-cap-"), "shot.png");
    writeFileSync(src, "pixels");
    const { createEvidenceStore } = await import("../src/engine/verify-hub");
    const store = createEvidenceStore(() => h.cfg.evidenceDir);
    const put = store.put("ord-1", src);
    expect(put).toEqual({ ref: join(h.evidenceDir, "ord-1", "shot.png"), sha256: createHash("sha256").update("pixels").digest("hex") });
    expect(readdirSync(join(h.evidenceDir, "ord-1"))).toEqual(["shot.png"]);
    expect("error" in store.put("../x", src)).toBe(true);
    expect("error" in store.put("ord-1", join(tmpdir(), "no-such-file-xyz"))).toBe(true);
  });

  test("every 50 records the store folders older than excerptKeepDays are removed", async () => {
    const h = rig({ cfg: { excerptKeepDays: 1 } });
    const r = mkRepo();
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const oldDir = join(h.evidenceDir, "old-order");
    const newDir = join(h.evidenceDir, "new-order");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(oldDir, "a.png"), "x");
    const past = new Date(Date.now() - 5 * 86_400_000);
    utimesSync(oldDir, past, past);
    for (let n = 1; n <= 49; n++) {
      await h.hub.verify(vin(r, h, { orderId: `ord-prune-${n}` }));
      expect(existsSync(oldDir)).toBe(true);
    }
    await h.hub.verify(vin(r, h, { orderId: "ord-prune-50" }));
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(newDir)).toBe(true);
  }, 120_000);
});

describe("T24: reverify (spec 7.4)", () => {
  function ended(h: Rig, r: Repo, over: { claim?: Claim | null; acceptPolicy?: boolean; workKind?: string } = {}) {
    if (over.acceptPolicy !== false) {
      const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
      h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    }
    const todo = h.ledger.addTodo({ project: "proj", folder: r.dir, brief: "b", workClass: "interactive", createdBy: "operator", workKind: over.workKind ?? "chore", size: "quick" } as never);
    const orderId = "ord-rv-0001";
    h.ledger.updateTodo(todo.id, { orderId });
    h.ledger.recordOrder({ id: orderId, source: "neo", folder: r.dir, task: "t", chatId: 1, createdAt: 1 });
    h.ledger.setOrderStart(orderId, { todoId: todo.id, baseSha: r.base, verifyMode: "enforce" });
    h.ledger.recordOutcome(orderId, "done", "worker summary", 2);
    if (over.claim !== null) h.hub.recordClaim(orderId, r.dir, over.claim ?? claim(), 1);
    return { todo, orderId };
  }

  test("C.1 verifies the folder's current HEAD with trigger reverify, records the row, the outcome and the event; never runs a worker", async () => {
    const h = rig();
    const r = mkRepo();
    const { orderId, todo } = ended(h, r);
    const out = await h.hub.reverify(orderId, "operator");
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) return;
    expect(out.end).toMatchObject({ verdict: "ready", claim: "ready" });
    expect(out.end.verificationId).toBeGreaterThan(0);
    expect(out.text).toContain(r.head.slice(0, 7));
    const rows = h.ledger.verificationsForOrder(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "reverify", result: "pass", headSha: r.head, baseSha: r.base, todoId: todo.id });
    expect(h.ledger.orderFacts(orderId)).toMatchObject({ verdictReason: expect.any(String) });
    expect(h.ledger.listEvents({ kind: "reverify", orderId })[0]?.data).toMatchObject({ todo: todo.id, by: "operator" });
    expect(h.reviews).toHaveLength(0); // chore/quick: no reviewer, and no worker run at all
  });

  test("W2 final review: the bug flag is the order's frozen one; a flag turned on later does not reach an old order", async () => {
    const h = rig({ cfg: { bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: true } } });
    const r = mkRepo();
    const { orderId } = ended(h, r, { workKind: "bug" });
    const out = await h.hub.reverify(orderId, "operator");
    expect(out.ok).toBe(true);
    const row = h.ledger.verificationsForOrder(orderId)[0]!;
    expect(row.required).not.toContain("reproduction");
    expect(row.reason).not.toContain("no cause recorded");
  });
  test("W2 final review: an order that started with the bug flow on re-verifies with it", async () => {
    const h = rig({ cfg: { bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: false } } });
    const r = mkRepo();
    const { orderId } = ended(h, r, { workKind: "bug" });
    h.ledger.recordEvent("bug_flow", { orderId, folder: r.dir, data: { project: "proj" } });
    await h.hub.reverify(orderId, "operator");
    const row = h.ledger.verificationsForOrder(orderId)[0]!;
    expect(row.required).toContain("reproduction");
  });
  test("reverify never uses the cache: a second call records a second row", async () => {
    const h = rig();
    const r = mkRepo();
    const { orderId } = ended(h, r);
    await h.hub.reverify(orderId, "operator");
    const unit1 = h.calls.length;
    await h.hub.reverify(orderId, "company");
    expect(h.ledger.verificationsForOrder(orderId)).toHaveLength(2);
    expect(h.calls.length).toBeGreaterThan(unit1);
  });

  test("a failing check gives verdict failed; an unaccepted policy gives blocked (policy not accepted)", async () => {
    const h = rig({ run: () => ({ ...ok(), exit: 1 }) });
    const r = mkRepo();
    const a = ended(h, r);
    const out = await h.hub.reverify(a.orderId, "operator");
    expect(out.ok && out.end.verdict).toBe("failed");
    const h2 = rig();
    const r2 = mkRepo();
    const b = ended(h2, r2, { acceptPolicy: false });
    const out2 = await h2.hub.reverify(b.orderId, "operator");
    expect(out2.ok && out2.end.verdict).toBe("blocked");
  });

  test("review finding 1: a code side lane is never verified at the main checkout: refused, no verification row", async () => {
    const h = rig();
    const r = mkRepo();
    const { orderId, todo } = ended(h, r);
    h.ledger.updateTodo(todo.id, { lane: "side", laneKind: "code" } as never);
    const out = await h.hub.reverify(orderId, "operator");
    expect(out).toMatchObject({ ok: false, text: expect.stringContaining("lane") });
    expect(h.ledger.verificationsForOrder(orderId)).toHaveLength(0);
    expect(h.calls).toHaveLength(0);
  });

  test("review finding 4: the claim is read from the outcome first; the pruned events table is only a fallback", async () => {
    const h = rig();
    const r = mkRepo();
    const { orderId } = ended(h, r, { claim: null });
    h.ledger.setOrderEnd(orderId, { claim: claim() });
    const out = await h.hub.reverify(orderId, "operator");
    expect(out).toMatchObject({ ok: true });
  });

  test("refusals: unknown order, an order with no todo, no claim, a git error", async () => {
    const h = rig();
    const r = mkRepo();
    expect(await h.hub.reverify("nope", "operator")).toMatchObject({ ok: false });
    const noClaim = ended(h, r, { claim: null });
    expect(await h.hub.reverify(noClaim.orderId, "operator")).toMatchObject({ ok: false, text: expect.stringContaining("claim") });
    // folder missing: HEAD cannot be read
    const t2 = h.ledger.addTodo({ project: "proj", folder: "/nonexistent/dir", brief: "b", workClass: "interactive", createdBy: "operator" } as never);
    h.ledger.updateTodo(t2.id, { orderId: "ord-nogit" });
    h.ledger.recordOrder({ id: "ord-nogit", source: "neo", folder: "/nonexistent/dir", task: "t", chatId: 1, createdAt: 1 });
    h.ledger.setOrderStart("ord-nogit", { todoId: t2.id });
    h.hub.recordClaim("ord-nogit", "/nonexistent/dir", claim(), 1);
    expect(await h.hub.reverify("ord-nogit", "operator")).toMatchObject({ ok: false, text: expect.stringContaining("HEAD") });
  });
});

// ---- W2 T22 (ADR-0086, AC 2.4.1 supported half, 2.2.3 hub half): causes in the hub ----
import { runCommand } from "../src/engine/run-command";
import type { NewCause } from "../src/engine/ledger";

describe("causes in the hub (T22)", () => {
  const REPRO = { reproduce: { run: ["sh", "-c", 'for f in "$@"; do sh "$f" || exit 1; done', "sh", "{files}"] } };
  const suspected = (over: Partial<NewCause> = {}): NewCause => ({
    orderId: "ord-hub-0001", todoId: 3, project: "proj", folder: "/f", kind: "suspected", file: "src/lib.txt", line: 1,
    body: { status: "suspected", file: "src/lib.txt", line: 1, condition: "reads buggy", firstWrongState: "buggy", whyUpstream: "source", observations: [], distinguishingExperiment: "cat", rejected: [] },
    ...over,
  });
  const noDefect = (): NewCause => ({ orderId: "ord-hub-0001", todoId: 3, project: "proj", folder: "/f", kind: "no_defect", body: { noDefectFound: { summary: "works", observations: [] } } });

  // A rig whose `run` really runs the reproduction runner (the fake `run` of rig() cannot).
  function accept(h: Rig, r: Repo): void {
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
  }
  function bugRig(bugOn: boolean) {
    const h = rig({ cfg: { projects: bugOn ? { proj: { bug: true } } : {} } });
    const reviews: ReviewInput[] = [];
    const hub = createVerifyHub({
      ledger: h.ledger, cfg: () => ({ verify: h.cfg } as unknown as NeoConfig),
      run: async (argv, opts) => (argv[0] === "sh" ? runCommand(argv, { ...opts, timeoutMs: 20_000 }) : ok()),
      review: (async (i: ReviewInput) => { reviews.push(i); return { called: true, deficiencies: [], costUsd: 0 }; }) as never,
      runOrder: (async () => { throw new Error("no real runs"); }) as never,
      neoFolder: h.neo, now: () => Date.now(),
    });
    return { ...h, hub, reviews };
  }
  function fixRepo(h: Rig): Repo {
    const r = mkRepo("true", REPRO);
    accept(h, r);
    mkdirSync(join(r.dir, "src"), { recursive: true });
    mkdirSync(join(r.dir, "tests"), { recursive: true });
    writeFileSync(join(r.dir, "src/lib.txt"), "fixed\n");
    writeFileSync(join(r.dir, "tests/bug.sh"), 'grep -q fixed src/lib.txt || { echo "AssertionError: expected fixed"; exit 1; }\n');
    sh(r.dir, "add", "-A");
    sh(r.dir, "commit", "-qm", "fix");
    return r;
  }

  test("recordCause writes revisions and the cause_recorded event; latestCause and causeOpen read them", () => {
    const h = rig();
    const a = h.hub.recordCause(suspected());
    const b = h.hub.recordCause(suspected());
    expect([a.revision, b.revision]).toEqual([1, 2]);
    expect(h.ledger.listEvents({ kind: "cause_recorded", orderId: "ord-hub-0001" }).length).toBe(2);
    expect(h.hub.latestCause({ todoId: 3, orderId: "ord-hub-0001" })?.id).toBe(b.id);
    expect(h.hub.causeOpen({ todoId: 3, orderId: "ord-hub-0001" })).toBe(true);
    expect(h.hub.causeOpen({ orderId: "none" })).toBe(false);
  });

  test("causeOpen is false for a lone no-defect row", () => {
    const h = rig();
    h.hub.recordCause(noDefect());
    expect(h.hub.causeOpen({ todoId: 3, orderId: "ord-hub-0001" })).toBe(false);
  });

  test("bugFor follows verify.bug.enabled and the project's own flag", () => {
    expect(rig().hub.bugFor("proj")).toBe(false);
    expect(rig({ cfg: { projects: { proj: { bug: true } } } }).hub.bugFor("proj")).toBe(true);
    const on = rig({ cfg: { bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: true } } });
    expect(on.hub.bugFor("any")).toBe(true);
  });

  test("a passing reproduction marks the cause supported, bound to the verification, with an event; the hub fills bug and cause", async () => {
    const h = bugRig(true);
    const r = fixRepo(h);
    const c = h.hub.recordCause(suspected());
    const v = await h.hub.verify(vin(r, h, { workKind: "bug", size: "standard", todoId: 3, claim: claim() }));
    expect(v.result).toBe("pass");
    expect(v.evidence.find((e) => e.name === "reproduced")?.ok).toBe(true);
    expect(h.reviews[0]?.cause?.id).toBe(c.id);
    const row = h.ledger.causeById(c.id)!;
    expect(row.status).toBe("supported");
    expect(row.supportedBy).toBe(v.id);
    expect(h.ledger.listEvents({ kind: "cause_supported", orderId: "ord-hub-0001" }).length).toBe(1);
  }, 30_000);

  test("a failed reproduction leaves the cause suspected", async () => {
    const h = bugRig(true);
    const r = mkRepo("true", REPRO);
    accept(h, r);
    const c = h.hub.recordCause(suspected());
    const v = await h.hub.verify(vin(r, h, { workKind: "bug", size: "standard", todoId: 3, claim: claim() }));
    expect(v.result).toBe("blocked");
    expect(v.reason).toContain("no regression test");
    expect(h.ledger.causeById(c.id)!.status).toBe("suspected");
    expect(h.ledger.listEvents({ kind: "cause_supported" }).length).toBe(0);
  }, 30_000);

  test("with verify.bug off nothing changes: no reproduction required, the cause stays unread", async () => {
    const h = bugRig(false);
    const r = fixRepo(h);
    const c = h.hub.recordCause(suspected());
    const v = await h.hub.verify(vin(r, h, { workKind: "bug", size: "standard", todoId: 3, claim: claim() }));
    expect(v.required).not.toContain("reproduction");
    expect(v.result).toBe("pass");
    expect(h.reviews[0]?.cause).toBeUndefined();
    expect(h.ledger.causeById(c.id)!.status).toBe("suspected");
  }, 30_000);
});

describe("ADR-0115 P1b T11: findings, tester and vote wiring", () => {
  function accepted(h: Rig, r: Repo): void {
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
  }
  const reviewOn = { review: { ...DEFAULT_VERIFY_CFG.review, enabled: true, minSize: "standard" as const } };
  const def = (file: string, line: number, text: string) => ({ severity: "major" as const, file, line, text });
  const todoOf = (h: Rig, r: Repo) => h.ledger.addTodo({ project: "proj", folder: r.dir, brief: "b", workClass: "interactive", createdBy: "operator" } as never);

  test("findings stored with verification id, todo, profile, kept", async () => {
    const h = rig({ cfg: reviewOn, reviewFn: () => ({ called: true, costUsd: 0, deficiencies: [def("src.ts", 1, "no test for x")] }) });
    const r = mkRepo();
    accepted(h, r);
    const t = todoOf(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "standard", claim: claim(), todoId: t.id, workClass: "interactive" }));
    expect(v.result).toBe("fail");
    const rows = h.ledger.openFindings({ todoId: t.id, orderId: "ord-hub-0001" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ verificationId: v.id, todoId: t.id, profile: "review", pass: 0, kept: true, file: "src.ts", line: 1, headSha: r.head, status: "open" });
  });

  test("a later review at a new head resolves fixed / persisted / dropped; same head resolves nothing", async () => {
    let answer = [def("src.ts", 1, "x is never checked"), def("a.txt", 1, "a is wrong"), def("other.ts", 40, "a stray finding")];
    const h = rig({ cfg: reviewOn, reviewFn: () => ({ called: true, costUsd: 0, deficiencies: answer }) });
    const r = mkRepo();
    writeFileSync(join(r.dir, "other.ts"), Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n") + "\n");
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "other");
    const h1 = sh(r.dir, "rev-parse", "HEAD");
    accepted(h, r);
    const t = todoOf(h, r);
    const at = (head: string) => h.hub.verify(vin(r, h, { workKind: "feature", size: "standard", claim: claim(), todoId: t.id, workClass: "interactive", endHead: head, endClean: true }));
    await at(h1);
    expect(h.ledger.openFindings({ todoId: t.id, orderId: "x" })).toHaveLength(3);
    clearVerifyCache();
    await at(h1); // same head: nothing resolves (the rows of the second review are new open rows)
    const same = h.ledger.openFindings({ todoId: t.id, orderId: "x" });
    expect(same).toHaveLength(6);
    // Fix src.ts line 1; keep a.txt reported; other.ts untouched and not reported again.
    writeFileSync(join(r.dir, "src.ts"), "export const x = 2;\n");
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "fix");
    const h2 = sh(r.dir, "rev-parse", "HEAD");
    answer = [def("a.txt", 1, "a is wrong")];
    clearVerifyCache();
    const v2 = await at(h2);
    const all = h.ledger.findingStats({ since: 0, until: Date.now() + 1 });
    const byStatus = (st: string) => all.filter((x) => x.status === st).length;
    expect(byStatus("fixed")).toBe(2);
    expect(byStatus("persisted")).toBe(2);
    expect(byStatus("dropped")).toBe(2);
    expect(byStatus("open")).toBe(1); // the new a.txt row of v2
    expect(v2.id).toBeGreaterThan(0);
  });

  test("codex own-work: tester unavailable unless tester.provider is claude", async () => {
    const testerCfg = { tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
    const items = [{ id: "a1", text: "t", kind: "required-tester" as const, surface: "ui" as const, visible: true }];
    let ran = 0;
    const extra = {
      runTester: async () => { ran++; return { called: true, items: [{ id: "a1", result: "unknown", note: "x" }], requests: [], costUsd: 0 }; },
      startApp: async () => ({ ok: true, url: "http://127.0.0.1:1", stop: async () => {}, log: () => "" }),
      playwright: { command: "playwright-mcp", args: [] },
    };
    const app = { app: { start: ["true"], url: "http://127.0.0.1:{port}", ready: { path: "/" } } };
    const h = rig({ cfg: testerCfg, neoCfg: { providers: { ownWork: "codex" } }, hubExtra: extra });
    const r = mkRepo("unit-test", app);
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "chore", claim: claim(), acceptance: items, workClass: "interactive" }));
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("codex");
    expect(ran).toBe(0);
    clearVerifyCache();
    const h2 = rig({ cfg: { tester: { ...testerCfg.tester, provider: "claude" } }, neoCfg: { providers: { ownWork: "codex" } }, hubExtra: extra });
    accepted(h2, r);
    const v2 = await h2.hub.verify(vin(r, h2, { workKind: "chore", claim: claim(), acceptance: items, workClass: "interactive" }));
    expect(ran).toBe(1);
    expect(v2.reason).toBe("missing evidence: tester could not check a1");
  });

  test("budget reserve holds the tester and the vote (unavailable)", async () => {
    const testerCfg = { tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
    let ran = 0;
    const extra = {
      runTester: async () => { ran++; return { called: true, items: [], requests: [], costUsd: 0 }; },
      startApp: async () => ({ ok: true, url: "http://127.0.0.1:1", stop: async () => {}, log: () => "" }),
      playwright: { command: "playwright-mcp", args: [] },
    };
    const h = rig({ cfg: testerCfg, reservedAlways: true, hubExtra: extra });
    const r = mkRepo("unit-test", { app: { start: ["true"], url: "http://127.0.0.1:{port}", ready: { path: "/" } } });
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "chore", claim: claim(), acceptance: [{ id: "a1", text: "t", kind: "required-tester", surface: "api" }], workClass: "background" }));
    expect(v.result).toBe("unavailable");
    expect(v.reason).toContain("budget reserve");
    expect(ran).toBe(0);

    const paths: string[] = [];
    const hv = rig({ cfg: { ...reviewOn, reviewVote: { ...DEFAULT_VERIFY_CFG.reviewVote, enabled: true } }, reservedAlways: true, reviewFn: (_i, rd) => { paths.push(rd.path ?? "review"); return { called: true, costUsd: 0, deficiencies: [] }; } });
    const rv = mkRepo();
    writeFileSync(join(rv.dir, "login.ts"), "export const login = 1;\n");
    sh(rv.dir, "add", "-A"); sh(rv.dir, "commit", "-qm", "auth");
    accepted(hv, rv);
    const vv = await hv.hub.verify(vin(rv, hv, { workKind: "feature", size: "big", claim: claim(), workClass: "background", endHead: sh(rv.dir, "rev-parse", "HEAD"), endClean: true }));
    expect(vv.result).toBe("unavailable");
    expect(vv.reason).toBe("review vote: 0 of 3 passes");
    expect(paths).toEqual([]);
  });

  test("the vote runs on path review-vote for a big risky order; scorecardReader reads the ledger", async () => {
    const paths: string[] = [];
    const h = rig({ cfg: { ...reviewOn, reviewVote: { ...DEFAULT_VERIFY_CFG.reviewVote, enabled: true } }, reviewFn: (_i, rd) => { paths.push(rd.path ?? "review"); return { called: true, costUsd: 0, deficiencies: [] }; } });
    const r = mkRepo();
    writeFileSync(join(r.dir, "login.ts"), "export const login = 1;\n");
    sh(r.dir, "add", "-A"); sh(r.dir, "commit", "-qm", "auth");
    accepted(h, r);
    const v = await h.hub.verify(vin(r, h, { workKind: "feature", size: "big", claim: claim(), workClass: "interactive", endHead: sh(r.dir, "rev-parse", "HEAD"), endClean: true }));
    expect(v.result).toBe("pass");
    expect(paths).toEqual(["review-vote", "review-vote", "review-vote"]);
    const reader = h.hub.scorecardReader();
    expect(typeof reader.verifiedRows).toBe("function");
    expect(reader.verificationsForOrder("ord-hub-0001")).toHaveLength(1);
  });
});

describe("ADR-0115 P1b T12: reverify keeps the done-contract rule", () => {
  test("a reverify of an order with no agreed item is blocked, like its run", async () => {
    const h = rig({ cfg: { acceptance: { ...DEFAULT_VERIFY_CFG.acceptance, workerItems: true, minSize: "standard" } } });
    const r = mkRepo();
    const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
    h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const todo = h.ledger.addTodo({ project: "proj", folder: r.dir, brief: "b", workClass: "interactive", createdBy: "operator", workKind: "chore", size: "standard",
      acceptance: [{ id: "a1", text: "late", kind: "info", origin: "worker", phase: "late" }] } as never);
    const orderId = "ord-rv-c001";
    h.ledger.updateTodo(todo.id, { orderId });
    h.ledger.recordOrder({ id: orderId, source: "neo", folder: r.dir, task: "t", chatId: 1, createdAt: 1 });
    h.ledger.setOrderStart(orderId, { todoId: todo.id, baseSha: r.base, verifyMode: "enforce" });
    h.ledger.recordOutcome(orderId, "done", "s", 2);
    h.hub.recordClaim(orderId, r.dir, claim(), 1);
    const out = await h.hub.reverify(orderId, "operator");
    expect(out.ok).toBe(true);
    expect(h.ledger.verificationsForOrder(orderId).at(-1)?.reason).toBe("no acceptance items agreed before the first code edit");
  });
});

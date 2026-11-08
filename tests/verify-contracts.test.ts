// W6 T13 (ADR-0103): contract evidence in verification: exit codes only, contexts, compatibility cells, the leg profile.
// Real temp git repos and a fake runner; nothing leaves the process.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { NeoConfig } from "../src/config";
import type { CatalogEntry } from "../src/engine/catalog";
import type { ContractCtxDeps, ContractText } from "../src/engine/contracts";
import { openLedger } from "../src/engine/ledger";
import { clearVerifyCache } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { createVerifyHub } from "../src/engine/verify-hub";
import { requiredEvidence } from "../src/engine/verify-profile";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const okRun = { exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };

type Group = Array<Record<string, unknown>>;
function mkRepo(contract: Group): { dir: string; base: string; head: string } {
  const dir = tmp("neo-vc-") + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  mkdirSync(join(dir, "api"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev"); sh(dir, "config", "user.email", "t@t"); sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({
    version: 1, setup: [{ name: "install", run: ["do-setup"] }], checks: [{ name: "unit", run: ["unit-test"] }], groups: { contract },
    paths: { tests: ["tests/**"], docs: ["docs/**"], contract: ["api/**"] },
  }));
  writeFileSync(join(dir, "api/openapi.yaml"), "v1\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "api/openapi.yaml"), "v2\n");
  writeFileSync(join(dir, "src.ts"), "export const x = 1;\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "change");
  return { dir, base, head: sh(dir, "rev-parse", "HEAD") };
}

const SHA = "a".repeat(40);
const entry = (): CatalogEntry => ({
  v: 1, name: "proj", type: "service", lifecycle: "production",
  provides: [{ name: "shop-api", type: "openapi", lifecycle: "production", contract: "api/openapi.yaml" }],
  consumes: ["auth-api"], dependsOn: [],
});
function ctxDeps(): ContractCtxDeps {
  const show = (_f: string, s: string, p: string) => (p === "api/openapi.yaml" ? `text@${s.slice(0, 4)}` : "auth-spec");
  const providerOf = (api: string) => (api === "auth-api" ? { project: "auth", folder: "/auth", type: "openapi" as const, path: "spec.json" } : { project: "proj", folder: "/proj", type: "openapi" as const, path: "api/openapi.yaml" });
  const liveSha = async () => SHA;
  return { entry: (p) => (p === "proj" ? entry() : undefined), providerOf, show, liveSha, maxFileBytes: 1000, baseline: { liveSha, show, maxFileBytes: 1000, providerOf, sanctioned: async () => undefined } };
}

function rig(exits: Record<string, number | "spawn"> = {}, wired = true) {
  const neo = tmp("neo-folder-");
  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("neo-vcwt-"), evidenceDir: join(neo, "ev"), heldOut: { root: join(neo, "held") }, mode: "enforce", review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
  const ledger = openLedger(":memory:");
  const calls: string[][] = [];
  const hub = createVerifyHub({
    ledger, cfg: () => ({ verify: cfg } as unknown as NeoConfig),
    run: async (argv) => {
      calls.push(argv);
      const e = exits[argv[0]!];
      if (e === "spawn") return { ...okRun, exit: null, spawnError: "ENOENT" };
      return e === undefined ? okRun : { ...okRun, exit: e };
    },
    review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never,
    runOrder: (async () => { throw new Error("no real runs"); }) as never,
    neoFolder: neo, now: () => Date.now(),
    ...(wired ? { contracts: { deps: ctxDeps, primaryEnv: () => undefined } } : {}),
  });
  return { ledger, hub, calls };
}
const accept = (h: ReturnType<typeof rig>, r: { dir: string; base: string }) => {
  const f = h.hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string };
  h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
  return h.hub.freeze(r.dir, r.base, "proj");
};
const orderIn = (r: { dir: string; base: string; head: string }, frozen: ReturnType<typeof accept>, over: Record<string, unknown> = {}) => ({
  orderId: `o-${Math.random().toString(36).slice(2)}`, project: "proj", folder: r.dir, repoFolder: r.dir, workKind: "contract" as const,
  size: "standard" as const, brief: "", baseSha: r.base, endHead: r.head, endClean: true, frozen, acceptance: [], trigger: "settle" as const, ...over,
});

const PROVIDER = { name: "oas-diff", run: ["diff-tool", "{base}", "{head}", "--env={env}"], side: "provider" };
const CONSUMER = { name: "pact", run: ["pact-tool", "{contract}", "{api}"], side: "consumer", apis: ["auth-api"] };

afterEach(() => clearVerifyCache());

describe("exit codes only (6.4.3)", () => {
  test.each([[0, "pass"], [1, "fail"], [2, "fail"], [125, "unavailable"], [126, "unavailable"], [127, "unavailable"], ["spawn", "unavailable"]] as const)(
    "provider check exit %s is %s", async (exit, want) => {
      const r = mkRepo([PROVIDER]); const h = rig({ "diff-tool": exit });
      const out = await h.hub.verify(orderIn(r, accept(h, r)));
      expect(out.result).toBe(want);
      const ev = out.evidence.find((e) => e.kind === "contract" && e.name.startsWith("oas-diff"));
      expect(ev?.ok).toBe(want === "pass");
    });
  test("the output is evidence only: output text never decides", async () => {
    const r = mkRepo([PROVIDER]);
    const neo = tmp("neo-f-"); const ledger = openLedger(":memory:");
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("w-"), evidenceDir: join(neo, "e"), heldOut: { root: join(neo, "h") }, review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
    const hub = createVerifyHub({
      ledger, cfg: () => ({ verify: cfg } as unknown as NeoConfig),
      run: async (argv) => (argv[0] === "diff-tool" ? { ...okRun, stdout: "BREAKING CHANGE: all is lost", exit: 0 } : okRun),
      review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never, runOrder: (async () => { throw new Error("x"); }) as never,
      neoFolder: neo, now: () => Date.now(), contracts: { deps: ctxDeps },
    });
    const f = hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string }; ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const out = await hub.verify(orderIn(r, hub.freeze(r.dir, r.base, "proj")));
    expect(out.result).toBe("pass");
  });
});

describe("contexts (6.4.4)", () => {
  test("order: {base} from the base commit, {env} the primary environment (dev by default)", async () => {
    const r = mkRepo([PROVIDER]); const h = rig();
    const out = await h.hub.verify(orderIn(r, accept(h, r)));
    expect(out.result).toBe("pass");
    const call = h.calls.find((c) => c[0] === "diff-tool")!;
    expect(call).toEqual(["diff-tool", ".neo/contracts/shop-api/dev-base.yaml", "api/openapi.yaml", "--env=dev"]);
    expect(out.required).toContain("contract");
  });
  test("a leg verifies against each target environment; identical commands on one contract share one run", async () => {
    const r = mkRepo([{ name: "oas-diff", run: ["diff-tool", "{base}", "{head}"], side: "provider" }]); const h = rig();
    const out = await h.hub.verify(orderIn(r, accept(h, r), { leg: true, envs: ["dev", "prod"], legInfo: { changesetId: 1, role: "provider" } }));
    expect(out.result).toBe("pass");
    // the base paths differ per environment, so two runs
    expect(h.calls.filter((c) => c[0] === "diff-tool")).toHaveLength(2);
  });
  test("same argv and same contract in two environments runs once", async () => {
    const r = mkRepo([{ name: "lint", run: ["lint-tool", "{head}"], side: "provider" }]); const h = rig();
    const out = await h.hub.verify(orderIn(r, accept(h, r), { leg: true, envs: ["dev", "prod"], legInfo: { changesetId: 1, role: "provider" } }));
    expect(out.result).toBe("pass");
    expect(h.calls.filter((c) => c[0] === "lint-tool")).toHaveLength(1);
  });
  test("a contract leg skips provider-side checks with a note and still runs consumer-side ones", async () => {
    const r = mkRepo([PROVIDER, CONSUMER]); const h = rig();
    const out = await h.hub.verify(orderIn(r, accept(h, r), { workKind: "chore", leg: true, envs: ["prod"], legInfo: { changesetId: 1, role: "contract" } }));
    expect(out.result).toBe("pass");
    expect(h.calls.some((c) => c[0] === "diff-tool")).toBe(false);
    expect(h.calls.find((c) => c[0] === "pact-tool")).toEqual(["pact-tool", ".neo/contracts/auth-api/prod-contract.json", "auth-api"]);
    expect(out.evidence.find((e) => e.name === "oas-diff")?.note).toContain("removes the old contract");
    expect(out.required).toContain("contract");
  });
  test("a provider check failing against a live contract fails the leg verification (6.4.8)", async () => {
    const r = mkRepo([PROVIDER]); const h = rig({ "diff-tool": 1 });
    const out = await h.hub.verify(orderIn(r, accept(h, r), { workKind: "feature", leg: true, envs: ["staging", "prod"], legInfo: { changesetId: 1, role: "provider" } }));
    expect(out.result).toBe("fail");
  });
  test("a revision check uses the deploy's environment", async () => {
    const r = mkRepo([PROVIDER]); const h = rig(); accept(h, r);
    const out = await h.hub.verifyRevision({ deployId: 3, project: "proj", folder: r.dir, sha: r.head, baseSha: r.base, env: "staging" });
    expect(out.result).toBe("pass");
    expect(h.calls.find((c) => c[0] === "diff-tool")?.[3]).toBe("--env=staging");
  });
  test("a sided check without a wired context is unavailable, never a pass", async () => {
    const r = mkRepo([PROVIDER]); const h = rig({}, false);
    const out = await h.hub.verify(orderIn(r, accept(h, r)));
    expect(out.result).toBe("unavailable");
    expect(h.calls.some((c) => c[0] === "diff-tool")).toBe(false);
  });
  test("missing data (an unknown live version) is unavailable with its reason", async () => {
    const r = mkRepo([CONSUMER]);
    const h = rig();
    const deps = ctxDeps(); deps.liveSha = async () => undefined;
    const hub = createVerifyHub({
      ledger: h.ledger, cfg: () => ({ verify: { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("w-"), evidenceDir: tmp("e-"), heldOut: { root: tmp("h-") }, review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } } } as unknown as NeoConfig),
      run: async () => okRun, review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never, runOrder: (async () => { throw new Error("x"); }) as never,
      neoFolder: tmp("n-"), now: () => Date.now(), contracts: { deps: () => deps },
    });
    const f = hub.freeze(r.dir, r.base, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const out = await hub.verify(orderIn(r, hub.freeze(r.dir, r.base, "proj")));
    expect(out.result).toBe("unavailable");
    expect(out.reason).toContain("unknown");
  });
  test("defaults unchanged: an unsided contract check runs as before, no context needed", async () => {
    const r = mkRepo([{ name: "plain", run: ["plain-check"] }]); const h = rig({}, false);
    const out = await h.hub.verify(orderIn(r, accept(h, r)));
    expect(out.result).toBe("pass");
    expect(h.calls.find((c) => c[0] === "plain-check")).toEqual(["plain-check"]);
  });
});

describe("leg and cell profile (I.1)", () => {
  const base = { workKind: "chore" as const, size: "standard" as const, claim: "ready" as const, touched: ["a.ts"], heldOutAvailable: false, autoItems: 0, cfg: DEFAULT_VERIFY_CFG };
  test("a leg adds contract on top of its work kind's evidence", () => {
    expect(requiredEvidence(base)).toEqual(["checks", "review"]);
    expect(requiredEvidence({ ...base, leg: true })).toEqual(["checks", "contract", "review"]);
    expect(requiredEvidence({ ...base, leg: true, workKind: "contract" })).toEqual(["checks", "contract", "review"]);
  });
  test("a cell requires contract only", () => {
    expect(requiredEvidence({ ...base, cell: true })).toEqual(["contract"]);
  });
});

describe("compatibility cells (6.4.6)", () => {
  const text = (hash = "h1"): ContractText => ({ api: "auth-api", type: "openapi", project: "auth", sha: SHA, path: "spec.json", text: "spec", hash });
  const cellOf = (r: { dir: string; head: string }, c = text()) => ({ consumer: "proj", folder: r.dir, sha: r.head, api: "auth-api", env: "prod" as const, contract: c });

  test("a miss runs setup then only consumer-side checks for the API; the second need runs nothing", async () => {
    const r = mkRepo([PROVIDER, CONSUMER, { name: "other", run: ["other-tool", "{contract}"], side: "consumer", apis: ["billing-api"] }, { name: "plain", run: ["plain-check"] }]);
    const h = rig(); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const a = await h.hub.verifyCell(cellOf(r));
    expect(a).toMatchObject({ result: "pass", cached: false });
    expect(h.calls.map((c) => c[0])).toEqual(["do-setup", "pact-tool"]);
    expect(h.calls[1]).toEqual(["pact-tool", ".neo/contracts/auth-api/prod-contract.json", "auth-api"]);
    const n = h.calls.length;
    const b = await h.hub.verifyCell(cellOf(r));
    expect(b).toMatchObject({ result: "pass", cached: true });
    expect(h.calls).toHaveLength(n);
    expect(h.ledger.cellsForApi("auth-api")).toHaveLength(1);
    const v = h.ledger.cellsForApi("auth-api")[0]!;
    expect(v).toMatchObject({ consumer: "proj", env: "prod", result: "pass", provider: "auth", providerSha: SHA });
  });
  test("the verification row has trigger compat and requires contract only", async () => {
    const r = mkRepo([CONSUMER]); const h = rig(); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const out = await h.hub.verifyCell(cellOf(r));
    const frozen = h.hub.freezeAt(r.dir, r.head) as { hash: string };
    const key = { consumer: "proj", consumerSha: r.head, api: "auth-api", contractHash: "h1", env: "prod", policyHash: frozen.hash };
    const id = new Bun.CryptoHasher("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
    const rows = h.ledger.verificationsForOrder(`compat-${id}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "compat", required: ["contract"], result: "pass" });
    expect(out.verificationId).toBe(rows[0]!.id);
  });
  test("a failing consumer check is a fail row, kept", async () => {
    const r = mkRepo([CONSUMER]); const h = rig({ "pact-tool": 1 }); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    expect((await h.hub.verifyCell(cellOf(r))).result).toBe("fail");
    expect(h.ledger.cellsForApi("auth-api")[0]!.result).toBe("fail");
  });
  test("an unavailable cell runs again after the retry time, not before", async () => {
    const r = mkRepo([CONSUMER]); const h = rig({ "pact-tool": 127 }); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    expect((await h.hub.verifyCell(cellOf(r))).result).toBe("unavailable");
    const n = h.calls.length;
    expect((await h.hub.verifyCell(cellOf(r))).cached).toBe(true);
    expect(h.calls).toHaveLength(n);
    const row = h.ledger.cellsForApi("auth-api")[0]!;
    h.ledger.cellPut({ ...row, at: row.at - h.hub.cfg().contracts.matrix.unavailableRetryMs - 1 });
    expect((await h.hub.verifyCell(cellOf(r))).cached).toBe(false);
    expect(h.calls.length).toBeGreaterThan(n);
  });
  test("a consumer without a consumer-side check for the API is unchecked and writes no row", async () => {
    const r = mkRepo([PROVIDER, { name: "other", run: ["other-tool", "{contract}"], side: "consumer", apis: ["billing-api"] }]);
    const h = rig(); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    expect((await h.hub.verifyCell(cellOf(r))).result).toBe("unchecked");
    expect(h.ledger.cellsForApi("auth-api")).toEqual([]);
    expect(h.calls).toEqual([]);
  });
  test("freezeAt refuses a policy hash that was never accepted and raises no policy_changed item", async () => {
    const r = mkRepo([CONSUMER]); const h = rig();
    const out = await h.hub.verifyCell(cellOf(r));
    expect(out).toMatchObject({ result: "unavailable", reason: "the checks at this commit were never accepted" });
    expect(h.calls).toEqual([]);
    expect(h.ledger.attentionRows("proj", "verify")).toEqual([]);
    expect(h.hub.freezeAt(r.dir, r.head).kind).toBe("none");
  });
  test("freezeAt freezes the exact policy of an accepted hash at an older commit", async () => {
    const r = mkRepo([CONSUMER]); const h = rig(); accept(h, r);
    const f = h.hub.freezeAt(r.dir, r.head);
    expect(f.kind).toBe("frozen");
  });
  test("a failing setup makes the cell unavailable, not a fail", async () => {
    const r = mkRepo([CONSUMER]); const h = rig({ "do-setup": 1 }); const f = h.hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; h.ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    expect((await h.hub.verifyCell(cellOf(r))).result).toBe("unavailable");
  });
});

describe("review: a timed-out cell is unavailable, not a fail for good", () => {
  test("the cell is stored unavailable and runs again once the retry window has passed", async () => {
    const r = mkRepo([CONSUMER]);
    const neo = tmp("neo-folder-");
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: tmp("neo-vcwt-"), evidenceDir: join(neo, "ev"), heldOut: { root: join(neo, "held") }, mode: "enforce", review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
    const ledger = openLedger(":memory:");
    let hang = true;
    const clock = { t: Date.now() };
    const calls: string[][] = [];
    const hub = createVerifyHub({
      ledger, cfg: () => ({ verify: cfg } as unknown as NeoConfig),
      run: async (argv) => { calls.push(argv); return argv[0] === "pact-tool" && hang ? { ...okRun, exit: null, timedOut: true } : okRun; },
      review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never, runOrder: (async () => { throw new Error("x"); }) as never,
      neoFolder: neo, now: () => clock.t, contracts: { deps: ctxDeps, primaryEnv: () => undefined },
    });
    const f = hub.freeze(r.dir, r.head, "proj") as { resolvedHash: string }; ledger.acceptPolicy(r.dir, f.resolvedHash, "operator");
    const text: ContractText = { api: "auth-api", type: "openapi", project: "auth", sha: SHA, path: "spec.json", text: "spec", hash: "h1" };
    const cell = { consumer: "proj", folder: r.dir, sha: r.head, api: "auth-api", env: "prod" as const, contract: text };
    const a = await hub.verifyCell(cell);
    expect(a.result).toBe("unavailable");
    expect(ledger.cellsForApi("auth-api").map((c) => c.result)).toEqual(["unavailable"]);
    hang = false;
    clock.t += cfg.contracts.matrix.unavailableRetryMs + 1;
    const n = calls.filter((c) => c[0] === "pact-tool").length;
    const b = await hub.verifyCell(cell);
    expect(b).toMatchObject({ result: "pass", cached: false });
    expect(calls.filter((c) => c[0] === "pact-tool").length).toBe(n + 1);
  });
});

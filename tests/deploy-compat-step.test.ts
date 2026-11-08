import { beforeEach, describe, expect, test } from "bun:test";
import { basename, dirname } from "node:path";
import { cardText, cardView } from "../src/engine/deploy-card";
import { DEFAULT_DEPLOY_CFG, type DeployCfg, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import { createDeployRunner, type Caller, type CompatCellPlan, type DeployCompat, type DeployRunnerWithIdle, type ProposeInput } from "../src/engine/deploy-runner";
import { manifestHash } from "../src/engine/deploy-manifest";
import { openLedger, type CompatCellKey, type DeployRow, type Ledger } from "../src/engine/ledger";
import { createProjectRegistry } from "../src/engine/project-registry";

const SHA = "9f8e7d6a".repeat(5);
const D = (c: string) => `sha256:${c.repeat(64)}`;
const NOW = 1_800_000_000_000;
const OP: Caller = { kind: "operator", by: "neo" };
const CS: Caller = { kind: "engine", by: "changeset:12" };
const rawHost: RawHost = {
  env: "prod", local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: "/root/.ssh/test-key", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc" },
};
const rawEnv: RawEnvironment = {
  host: "prod-1", owner: "neo", fromBranch: "main", domains: [], deployedVersionPath: "version", imageTag: "{sha7}",
  identity: "label", prodConfigGlobs: [],
};
const statusData = {
  host: "prod-1", env: "prod", platform: "linux/amd64",
  projects: { shop: { driver: "compose", backup: true, services: [{ name: "api", repo: "ghcr.io/acme/shop-api" }] } },
};
const key = (consumer: string): CompatCellKey => ({ consumer, consumerSha: "c".repeat(40), api: "shop-api", contractHash: "h1", env: "prod", policyHash: "ph" });
const cell = (project: string, withKey = true): CompatCellPlan =>
  ({ project, api: "shop-api", role: "provider", env: "prod", ...(withKey ? { key: key(project) } : {}) });

interface H {
  runner: DeployRunnerWithIdle; ledger: Ledger; folder: string; posts: DeployRow[]; notes: string[]; runs: string[]; plans: number;
  set: { cells?: CompatCellPlan[]; enabled: boolean; planThrows: boolean; runResult: Record<string, string>; runThrows: Set<string>; revision: number; revisionEnv?: string | undefined };
}
let h: H;

function build(withCompat = true): H {
  const ledger = openLedger(":memory:");
  const registry = createProjectRegistry({ hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } },
    { workRoot: "/work", isSecretPath: (p) => basename(dirname(p)) === ".ssh" });
  const folder = registry.target("shop", "prod")!.folder;
  ledger.ensureHostRow("prod-1", "prod", NOW);
  ledger.upsertHostStatus("prod-1", { shimVersion: "1.2.0", platform: "linux/amd64", status: statusData }, NOW);
  const posts: DeployRow[] = [];
  const notes: string[] = [];
  const runs: string[] = [];
  const set: H["set"] = { enabled: true, planThrows: false, runResult: {}, runThrows: new Set(), revision: 0 };
  const hh: H = { runner: undefined as never, ledger, folder, posts, notes, runs, plans: 0, set };
  const compat: DeployCompat = {
    enabled: () => set.enabled,
    plan: () => { hh.plans++; if (set.planThrows) throw new Error("graph unreadable"); return set.cells; },
    async run(c) {
      runs.push(c.project);
      if (set.runThrows.has(c.project)) throw new Error("boom");
      const result = set.runResult[c.project] ?? "pass";
      if (c.key && (result === "pass" || result === "fail")) ledger.cellPut({ ...c.key, provider: "shop", providerSha: SHA, result, at: NOW });
      return { result };
    },
    retryMs: () => 1_800_000,
  };
  hh.runner = createDeployRunner({
    ledger, registry,
    transport: { async call() { return { ok: true, res: { v: 1, ok: true, verb: "status", opId: "x", data: statusData, shim: { version: "1.2.0", build: "b" } } }; } } as never,
    async resolveImage(repo) { return { repo, digest: D("a"), revision: SHA }; },
    hub: { freeze: (() => { throw new Error("unused"); }) as never, async verifyRevision(i: { env?: string }) { set.revision++; set.revisionEnv = i.env; return { result: "pass", reason: "ok", headSha: SHA, policyHash: "ph", id: 77 } as never; } },
    git: { revParse: (_f, r) => (r === SHA.slice(0, 7) || r === SHA ? SHA : undefined), isAncestor: () => true, changedFiles: () => ["src/a.ts"], recent: () => [SHA] },
    cards: { async post(r) { posts.push(r); return { chatId: 1, messageId: 100 + posts.length }; }, async edit() {}, async note(_r, t) { notes.push(t); } },
    ...(withCompat ? { compat } : {}),
    cfg: () => ({ ...DEFAULT_DEPLOY_CFG, enabled: true } as DeployCfg), policyHash: () => "ph", claimsFor: () => [], migrationGlobs: () => ["migrations/**"],
    isAdmin: () => true, evidenceId: () => 5, projects: () => ["shop"], now: () => NOW,
  });
  return hh;
}
const withEvidence = () => h.ledger.recordVerification({
  orderId: "o1", trigger: "ready", workKind: "chore", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [],
  startedAt: 1, endedAt: 500, baseSha: "b", headSha: SHA, policyHash: "ph", envId: "e", folder: h.folder, project: "shop",
} as never);
const input = (over: Partial<ProposeInput> = {}): ProposeInput => ({ project: "shop", env: "prod", reason: "ship it", ref: SHA, ...over });
const rows = () => h.ledger.deploysFor("shop", "prod", 20);
const seed = (project: string, result: "pass" | "fail") => h.ledger.cellPut({ ...key(project), provider: "shop", providerSha: SHA, result, at: NOW });
const manifestOf = (r: { ok: boolean }) => h.ledger.deployById((r as unknown as { id: number }).id)!.manifest;

beforeEach(() => { h = build(); });

describe("compatibility step on proposals (AC 6.4.9)", () => {
  test("no dep, switch off, or no cells: today's proposal, no compatibility in the manifest", async () => {
    h = build(false); withEvidence();
    expect(manifestOf(await h.runner.propose(input(), OP)).compatibility).toBeUndefined();
    h = build(); withEvidence(); h.set.enabled = false; h.set.cells = [cell("shop-web")];
    expect(manifestOf(await h.runner.propose(input(), OP)).compatibility).toBeUndefined();
    expect(h.plans).toBe(0);
    h = build(); withEvidence(); h.set.cells = [];
    const r = await h.runner.propose(input(), OP);
    expect("compatibility" in manifestOf(r)).toBe(false);
    const row = h.ledger.deployById((r as { id: number }).id)!;
    expect(row.manifestHash).toBe(manifestHash(row.manifest));
  });

  test("all cells cached and passing: decided at once, proposed, compatibility in the manifest, no cell runs", async () => {
    withEvidence(); seed("shop-web", "pass");
    h.set.cells = [cell("shop-web"), cell("shop-app", false)];
    const r = await h.runner.propose(input(), OP);
    expect(r.ok && r.state).toBe("proposed");
    const row = h.ledger.deployById((r as { id: number }).id)!;
    expect(row.manifest.compatibility).toEqual([
      { project: "shop-web", api: "shop-api", role: "provider", env: "prod", result: "pass" },
      { project: "shop-app", api: "shop-api", role: "provider", env: "prod", result: "unchecked" },
    ]);
    expect(h.runs).toEqual([]);
    expect(h.posts.length).toBe(1);
    expect(cardText(row, NOW)).toContain("Compatibility in production: shop-web ✓ · shop-app not checked (no contract checks)");
    const v = cardView(row, NOW).lines.find((l) => l.key === "deploy.card.compatLine")!;
    expect(v.params).toMatchObject({ env: "prod", ok: ["shop-web"], unchecked: ["shop-app"], failed: [], unavailable: [] });
  });

  test("a cached failing cell ends the row failed with one thread line and no card", async () => {
    withEvidence(); seed("shop-web", "fail");
    h.set.cells = [cell("shop-web")];
    const r = await h.runner.propose(input(), OP);
    expect(r.ok).toBe(false);
    expect(rows()[0]!.state).toBe("failed");
    expect(h.posts).toEqual([]);
    expect(h.notes.length).toBe(1);
    expect(h.notes[0]).toContain("shop-web");
  });

  test("missing cells keep the row checking, run in the background, then the card comes", async () => {
    withEvidence();
    h.set.cells = [cell("shop-web")];
    const r = await h.runner.propose(input(), OP);
    expect(r.ok && r.state).toBe("checking");
    await h.runner.idle();
    const row = rows()[0]!;
    expect(row.state).toBe("proposed");
    expect(h.runs).toEqual(["shop-web"]);
    expect(row.manifest.compatibility![0]!.result).toBe("pass");
    expect(row.manifestHash).toBe(manifestHash(row.manifest));
    expect(h.posts.length).toBe(1);
    expect(h.set.revision).toBe(0); // evidence was found: no revision check
  });

  test("a background cell that fails ends the row failed, no card; a throw or odd result is unavailable, never a pass", async () => {
    withEvidence();
    h.set.cells = [cell("shop-web")]; h.set.runResult["shop-web"] = "fail";
    await h.runner.propose(input(), OP);
    await h.runner.idle();
    expect(rows()[0]!.state).toBe("failed");
    expect(h.posts).toEqual([]);
    expect(h.notes.length).toBe(1);
    h = build(); withEvidence();
    h.set.cells = [cell("shop-web"), cell("shop-app")]; h.set.runThrows.add("shop-web"); h.set.runResult["shop-app"] = "weird";
    await h.runner.propose(input(), OP);
    await h.runner.idle();
    const row = rows()[0]!;
    expect(row.state).toBe("proposed");
    expect(row.manifest.compatibility!.map((e) => e.result)).toEqual(["unavailable", "unavailable"]);
    expect(cardText(row, NOW)).toContain("shop-web not checked (could not run)");
  });

  test("with no evidence yet, the cells run first, then the revision check, then the card", async () => {
    h.set.cells = [cell("shop-web")];
    const r = await h.runner.propose(input(), OP);
    expect(r.ok && r.state).toBe("checking");
    await h.runner.idle();
    const row = rows()[0]!;
    expect(row.state).toBe("proposed");
    expect(h.set.revision).toBe(1);
    expect(row.manifest.compatibility![0]!.result).toBe("pass");
    expect("verificationId" in row.manifest.evidence).toBe(true);
  });

  test("the revision check is told the row's environment (its contract baseline is that environment's)", async () => {
    h.set.cells = [cell("shop-web")];
    await h.runner.propose(input(), OP);
    await h.runner.idle();
    expect(h.set.revision).toBe(1);
    expect(h.set.revisionEnv).toBe("prod");
  });

  test("a plan that throws refuses the proposal (fail closed)", async () => {
    withEvidence(); h.set.planThrows = true;
    const r = await h.runner.propose(input(), OP);
    expect(r.ok).toBe(false);
    expect(rows()).toEqual([]);
  });

  test("break-glass does not run the cells; a missing cell is a recorded skip, shown on the card", async () => {
    withEvidence(); seed("shop-web", "pass");
    h.set.cells = [cell("shop-web"), cell("shop-app")];
    const r = await h.runner.propose(input({ breakGlass: { reason: "customer outage right now" } }), OP);
    expect(r.ok).toBe(true);
    const row = h.ledger.deployById((r as { id: number }).id)!;
    expect(row.state).toBe("proposed");
    expect(h.runs).toEqual([]);
    expect(row.manifest.breakGlass!.skips).toContain("the compatibility check");
    expect(cardText(row, NOW)).toContain("the compatibility check");
    expect(row.manifest.compatibility!.map((e) => e.project)).toEqual(["shop-web"]);
  });

  test("break-glass with every cell cached and passing skips nothing", async () => {
    withEvidence(); seed("shop-web", "pass");
    h.set.cells = [cell("shop-web")];
    const r = await h.runner.propose(input({ breakGlass: { reason: "customer outage right now" } }), OP);
    expect(manifestOf(r).breakGlass!.skips).not.toContain("the compatibility check");
  });

  test("a rollback does not run the step", async () => {
    h.set.cells = [cell("shop-web")];
    const r = await h.runner.propose(input({ kind: "rollback" }), OP);
    expect(h.plans).toBe(0);
    expect(r.ok).toBe(false); // no previous version: refused for its own reason
  });
});

describe("the engine as a caller of propose (AC 6.2.14, W5 half)", () => {
  test("proposed_by is engine:changeset:<id>; the cause is kept; the card is still the operator's tap", async () => {
    withEvidence();
    const r = await h.runner.propose(input({ cause: { todoId: 7, thread: "cs-12" }, reason: "change-set 12 step 2 (shop-web)" }), CS);
    expect(r.ok && r.state).toBe("proposed");
    const row = h.ledger.deployById((r as { id: number }).id)!;
    expect(row.proposedBy).toBe("engine:changeset:12");
    expect(row.manifest.cause).toEqual({ todoId: 7, thread: "cs-12" });
    expect(row.state).toBe("proposed");
    expect(h.posts.length).toBe(1);
  });
  test("the engine cannot propose break-glass and must name itself", async () => {
    withEvidence();
    const a = await h.runner.propose(input({ breakGlass: { reason: "customer outage right now" }, cause: { thread: "cs-12" } }), CS);
    expect(a.ok).toBe(false);
    expect(a.text).toContain("engine");
    const b = await h.runner.propose(input(), { kind: "engine", by: " " });
    expect(b.ok).toBe(false);
    expect(rows()).toEqual([]);
  });
});

// WCCA W6 T22 (ADR-0103; AC 6.2.13 wiring): the daemon's catalogue, contract and change-set wiring, with fakes. The full daemon is
// never started and no server is contacted; the boot module is called the way the daemon calls it, and daemon.ts is read for what it
// wires. Everything is off by default: no catalogue / no change-sets = nothing built, no step, no handler, no surface hook.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry } from "../src/engine/catalog";
import {
  bootChangesets, compatChecker, contractDepsOf, hubContractsOf, legQueueOf, planDepsOf, scanCatalogDeps, workRootProjectExists,
  type ChangesetBootDeps,
} from "../src/engine/changeset-boot";
import { DEFAULT_CATALOG_CFG, DEFAULT_CHANGESETS_CFG } from "../src/engine/changeset-cfg";
import type { LegSubmit } from "../src/engine/changeset-runner";
import type { ChangesetPlan } from "../src/engine/changeset-types";
import { bootDeploy, bootRegistry, frontendDepsOf, type DeployBootConfig } from "../src/engine/deploy-boot";
import { DEFAULT_DEPLOY_CFG, DEFAULT_POLICY_CFG, type RawEnvironment, type RawHost } from "../src/engine/deploy-cfg";
import type { DeployCompat } from "../src/engine/deploy-runner";
import type { Environment } from "../src/engine/deploy-types";
import { fakeTransport } from "../src/engine/host-transport";
import { createGitRead } from "../src/engine/git-read";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import { setPolicy } from "../src/engine/governor";
import { DEFAULT_CONTRACTS_CFG, DEFAULT_VERIFY_CFG, type ContractsCfg } from "../src/engine/verify-cfg";
import { createVerifyHub } from "../src/engine/verify-hub";
import type { NeoConfig } from "../src/config";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const NOW = 1_800_000_000_000;
const work = mkdtempSync(join(tmpdir(), "w6wire-"));
const API = { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } as const;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function repo(name: string, contract = "v1\n"): string {
  const folder = join(work, `${Math.random().toString(36).slice(2, 8)}-${name}`);
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "openapi.yaml"), contract);
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "init");
  return folder;
}
function commit(folder: string, file: string, text: string): string {
  writeFileSync(join(folder, file), text);
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", `edit ${file}`);
  return git(folder, "rev-parse", "HEAD");
}
const entry = (name: string, type: CatalogEntry["type"], o: Partial<CatalogEntry> = {}): CatalogEntry =>
  ({ v: 1, name, type, lifecycle: "production", provides: [], consumes: [], dependsOn: [], ...o });

/** A registry with a real graph and `external` probe targets, so a project's live commit is `deploy:<project>:<env>` in the ledger. */
function world() {
  const ledger = openLedger(":memory:");
  const shop = repo("shop");
  const web = repo("shop-web");
  const accepted: AcceptedCatalog[] = [
    { project: "shop", folder: shop, hash: "h1", acceptedAt: 1, entry: entry("shop", "service", { provides: [API] }) },
    { project: "shop-web", folder: web, hash: "h2", acceptedAt: 1, entry: entry("shop-web", "website", { consumes: ["shop-api"] }) },
  ];
  const targetOf = (project: string, env: Environment) => ({ project, env, owner: "external" as const, deployedVersionUrl: "https://x/version", fromBranch: "main" });
  const registry = {
    graph: () => buildGraph(accepted, { projectExists: () => true }),
    target: (p: string, e: Environment) => targetOf(p, e) as never,
    targets: (p: string) => (["staging", "prod"] as const).map((e) => targetOf(p, e)) as never,
    primaryEnv: () => "prod" as Environment,
  };
  const setLive = (project: string, env: Environment, sha: string) => ledger.setMeta(`deploy:${project}:${env}`, { sha, at: NOW }, NOW);
  return { ledger, shop, web, accepted, registry, setLive };
}

const realGit = createGitRead({ timeoutMs: 10_000 });
afterEach(() => setPolicy());

describe("everything is off by default", () => {
  const base = (over: Partial<ChangesetBootDeps> = {}): ChangesetBootDeps => {
    const w = world();
    return {
      cfg: { workRoot: work }, ledger: w.ledger, registry: w.registry as never,
      hub: { verifyCell: async () => { throw new Error("unused"); }, acceptancePrograms: () => undefined },
      todo: { submit: async () => "x", retry: () => "x", cancel: () => "x", launcher: () => undefined },
      decisions: { ledger: w.ledger, raise: async () => "d", chatId: 1 }, say: () => {}, now: () => NOW, git: realGit,
      contracts: () => DEFAULT_CONTRACTS_CFG, log: () => {}, ...over,
    };
  };
  test("no config: no runner, no step, no surface hook", () => {
    const b = bootChangesets(base());
    expect(b.runner).toBeUndefined();
    expect(b.steps).toEqual([]);
    expect(b.web).toBeUndefined();
    expect(b.front).toEqual({ commands: {}, pipeline: {} });
  });
  test("changesets.enabled without catalog.enabled is refused with one line, and nothing is built", () => {
    const lines: string[] = [];
    const b = bootChangesets(base({ cfg: { workRoot: work, changesets: { ...DEFAULT_CHANGESETS_CFG, enabled: true } }, log: (l) => lines.push(l) }));
    expect(b.runner).toBeUndefined();
    expect(b.steps).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("needs catalog.enabled");
  });
  test("catalog on, change-sets off: the graph, the compat check and the what_changed graph only; no runner and no step", () => {
    const b = bootChangesets(base({ cfg: { workRoot: work, catalog: { ...DEFAULT_CATALOG_CFG, enabled: true, whatChangedDepth: 3 } } }));
    expect(b.runner).toBeUndefined();
    expect(b.steps).toEqual([]);
    expect(b.front.commands.changesets).toBeUndefined();
    expect(b.front.pipeline.changesets).toBeUndefined();
    expect(typeof b.front.commands.graph).toBe("function");
    expect(typeof b.front.commands.compat?.check).toBe("function");
    expect(b.front.pipeline.whatChangedGraph?.depth()).toBe(3);
    expect(b.front.pipeline.whatChangedGraph?.graph().projects()).toEqual(["shop", "shop-web"]);
  });
  test("the scan gets the catalogue config read live and the folder rule", () => {
    const cfg: { workRoot: string; catalog?: typeof DEFAULT_CATALOG_CFG } = { workRoot: work };
    const s = scanCatalogDeps(cfg);
    expect(s.cfg().enabled).toBe(false);
    cfg.catalog = { ...DEFAULT_CATALOG_CFG, enabled: true };
    expect(s.cfg().enabled).toBe(true);
    const folder = repo("exists");
    expect(workRootProjectExists(work)(folder.slice(work.length + 1))).toBe(true);
    for (const bad of ["../x", "/etc", "no-such-folder-here"]) expect(workRootProjectExists(work)(bad)).toBe(false);
  });
});

describe("the change-set runner at boot", () => {
  function on() {
    const w = world();
    const submitted: unknown[] = [];
    const said: string[] = [];
    const deps: ChangesetBootDeps = {
      cfg: { workRoot: work, catalog: { ...DEFAULT_CATALOG_CFG, enabled: true }, changesets: { ...DEFAULT_CHANGESETS_CFG, enabled: true } },
      ledger: w.ledger, registry: w.registry as never,
      hub: { verifyCell: async () => ({ result: "pass", reason: "ok", cached: false }), acceptancePrograms: () => undefined },
      todo: { submit: async (...a: unknown[]) => { submitted.push(a); return "queued"; }, retry: () => "retried", cancel: () => "cancelled", launcher: () => ({ deps: { tag: "ops" } as never, replyChat: 42 }) },
      decisions: { ledger: w.ledger, raise: async () => "d", chatId: 1 }, say: (t) => said.push(t), now: () => NOW, git: realGit,
      contracts: () => DEFAULT_CONTRACTS_CFG, log: () => {}, plan: () => ({ resolve: () => undefined, policy: () => undefined, realPath: () => undefined, acceptance: () => ({ ok: true, items: [] }) }),
    };
    return { w, deps, submitted, said, boot: bootChangesets(deps) };
  }
  test("builds the runner, one `changesets` heartbeat step, and every hook the surfaces need", async () => {
    const { boot, w } = on();
    expect(boot.runner).toBeDefined();
    expect(boot.steps.map(([n]) => n)).toEqual(["changesets"]);
    await boot.steps[0]![1](); // no change-set: the tick is a quiet no-op
    expect(boot.front.commands.changesets).toBe(boot.runner as never);
    expect(boot.web?.runner).toBe(boot.runner as never);
    const tool = boot.front.pipeline.changesets!;
    expect(tool.runner).toBe(boot.runner as never);
    expect(tool.cfg().enabled).toBe(true);
    expect(tool.stateOf(999)).toBeUndefined();
    const plan: ChangesetPlan = { v: 1, title: "t", kind: "additive", provider: "shop", apis: ["shop-api"], envs: ["prod"], legs: [], catalog: {}, policies: {} };
    const ins = w.ledger.insertChangeset({ title: "t", kind: "additive", provider: "shop", apis: ["shop-api"], envs: ["prod"], plan, planHash: "h", proposedBy: "company" }, [], 1);
    expect(tool.stateOf("id" in ins ? ins.id : ins.existing)).toBe("proposed");
  });
  test("a live config flip is honoured: the step is quiet again once change-sets are switched off", async () => {
    const { boot, deps } = on();
    deps.cfg.changesets = { ...DEFAULT_CHANGESETS_CFG, enabled: false };
    await expect(Promise.resolve(boot.steps[0]![1]())).resolves.toBeUndefined();
    expect(boot.front.pipeline.changesets!.cfg().enabled).toBe(false);
  });
  test("a build failure is reported once and leaves change-sets off", () => {
    const lines: string[] = [];
    const { deps } = on();
    const broken = { ...deps, log: (l: string) => lines.push(l) };
    Object.defineProperty(broken, "ledger", { get() { throw new Error("ledger gone"); } });
    const b = bootChangesets(broken);
    expect(b.runner).toBeUndefined();
    expect(b.steps).toEqual([]);
    expect(lines.some((l) => l.includes("NOT started"))).toBe(true);
  });
  test("the leg queue submits with the operator launcher's deps and chat; with none it refuses (fail closed, never a throw out of submit)", async () => {
    const { deps, submitted } = on();
    const p: LegSubmit = { project: "shop", brief: "b", workClass: "background", engineSize: "standard", workKind: "feature", acceptance: [], changesetLegId: 7, cause: { msgId: 1, threadId: 2 } };
    await legQueueOf(deps.todo).submit(p);
    const [spec, launchDeps, chat] = submitted[0] as [Record<string, unknown>, unknown, number];
    expect(spec).toMatchObject({ project: "shop", brief: "b", workClass: "background", engineSize: "standard", workKind: "feature", changesetLegId: 7, cause: { msgId: 1 } });
    expect(launchDeps).toEqual({ tag: "ops" });
    expect(chat).toBe(42);
    const none = legQueueOf({ ...deps.todo, launcher: () => undefined });
    await expect(none.submit(p)).rejects.toThrow("no todo launcher");
    expect(none.retry(3)).toBe("retried");
    expect(none.cancel(3)).toBe("cancelled");
  });
});

describe("the contracts dep of the verify hub", () => {
  test("entry and provider come from the accepted graph; production passes it to the hub (else sided checks are unavailable)", () => {
    const w = world();
    const c = hubContractsOf({ ledger: w.ledger, registry: w.registry as never, git: realGit, contracts: () => DEFAULT_CONTRACTS_CFG });
    expect(c.primaryEnv("shop")).toBe("prod");
    const d = c.deps();
    expect(d.entry("shop")?.name).toBe("shop");
    expect(d.entry("nobody")).toBeUndefined();
    expect(d.providerOf("shop-api")).toEqual({ project: "shop", folder: w.shop, type: "openapi", path: "openapi.yaml" });
    expect(d.providerOf("nope")).toBeUndefined();
    expect(daemon).toContain("contracts: hubContractsOf(");
  });
  test("show is bounded and refuses a bad sha or path; liveSha is the project's live commit, undefined when unknown", async () => {
    const w = world();
    const sha = git(w.shop, "rev-parse", "HEAD");
    const d = contractDepsOf({ ledger: w.ledger, registry: w.registry as never, git: realGit, contracts: () => ({ ...DEFAULT_CONTRACTS_CFG, maxFileBytes: 100 }) })();
    expect(d.show(w.shop, sha, "openapi.yaml")).toBe("v1\n");
    expect(d.show(w.shop, "--output=x", "openapi.yaml")).toBeUndefined();
    expect(d.show(w.shop, sha, "../etc/passwd")).toBeUndefined();
    expect(d.show(w.shop, sha, "-x")).toBeUndefined();
    expect(await d.liveSha("shop", "prod")).toBeUndefined();
    w.setLive("shop", "prod", sha);
    expect(await d.liveSha("shop", "prod")).toBe(sha);
    expect(await d.liveSha("nobody", "prod")).toBeUndefined();
  });
  test("sanctioned removal (spec 7.4): a contract leg of the deployed range whose gate covered the environment; fail closed otherwise", async () => {
    const w = world();
    const live = git(w.shop, "rev-parse", "HEAD");
    const legHead = commit(w.shop, "openapi.yaml", "v2 removed\n");
    const rangeHead = commit(w.shop, "other.txt", "more\n");
    const plan: ChangesetPlan = { v: 1, title: "t", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["prod"], legs: [], catalog: {}, policies: {} };
    const ins = w.ledger.insertChangeset(
      { title: "t", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["prod"], plan, planHash: "h", proposedBy: "company" },
      [{ key: "contract", seq: 3, project: "shop", folder: w.shop, role: "contract", after: [] }], 1);
    const csId = "id" in ins ? ins.id : ins.existing;
    w.ledger.transitionChangeset(csId, ["proposed"], "running", {}, 2);
    const leg = w.ledger.legsOf(csId)[0]!;
    const i = { provider: "shop", api: "shop-api", env: "prod" as Environment, liveSha: live, rangeHead };
    const ask = () => contractDepsOf({ ledger: w.ledger, registry: w.registry as never, git: realGit, contracts: () => DEFAULT_CONTRACTS_CFG })().baseline.sanctioned(i);
    expect(await ask()).toBeUndefined(); // no commit, no gate
    w.ledger.patchLeg(leg.id, leg.state, { headSha: legHead, gate: { cells: [{ consumer: "shop-web", env: "prod", result: "unavailable" }], confirmed: [] } }, 3);
    expect(await ask()).toBeUndefined(); // a cell that is neither a pass nor confirmed
    w.ledger.patchLeg(leg.id, leg.state, { gate: { cells: [{ consumer: "shop-web", env: "prod", result: "pass" }, { consumer: "shop-app", env: "staging", result: "fail" }], confirmed: [] } }, 4);
    expect(await ask()).toBe(legHead); // only the environment asked about counts
    w.ledger.patchLeg(leg.id, leg.state, { gate: { cells: [{ consumer: "shop-web", env: "prod", result: "unavailable" }], confirmed: [{ consumer: "shop-web", env: "prod", by: "operator", ref: "d", at: 1 }] } }, 5);
    expect(await ask()).toBe(legHead); // a confirmation covers it
    const outside = contractDepsOf({ ledger: w.ledger, registry: w.registry as never, git: realGit, contracts: () => DEFAULT_CONTRACTS_CFG })();
    expect(await outside.baseline.sanctioned({ ...i, liveSha: rangeHead })).toBeUndefined(); // the leg is already live: not in the range
    expect(await outside.baseline.sanctioned({ ...i, env: "staging" })).toBeUndefined(); // the change-set did not target it
    w.ledger.patchLeg(leg.id, leg.state, { gate: { cells: [], confirmed: [] } }, 6);
    expect(await ask()).toBeUndefined(); // no cell for the environment is no cover
  });
});

describe("the planner's reads", () => {
  const items = [{ id: "a1", text: "docs say amount", kind: "required-human" as const }, { id: "a2", text: "n/a", kind: "info" as const }];
  test("the stored AcceptanceItem shape (ids included) is accepted again; a required-auto item needs the accepted programs", () => {
    const w = world();
    const reads = planDepsOf({ workRoot: work, ledger: w.ledger, acceptancePrograms: () => undefined })();
    const folder = w.shop.slice(work.length + 1);
    expect(reads.acceptance(folder, items)).toEqual({ ok: true, items });
    expect(reads.acceptance(folder, undefined)).toEqual({ ok: true, items: [] });
    const auto = reads.acceptance(folder, [{ text: "t", kind: "required-auto", check: ["bun", "test"] }]);
    expect(auto.ok).toBe(false);
    const withPrograms = planDepsOf({ workRoot: work, ledger: w.ledger, acceptancePrograms: () => ["bun"] })();
    expect(withPrograms.acceptance(folder, [{ text: "t", kind: "required-auto", check: ["bun", "test"] }]).ok).toBe(true);
  });
  test("resolve needs a git folder under the work root; policy is the accepted one; realPath resolves symlinks and misses", () => {
    const w = world();
    const reads = planDepsOf({ workRoot: work, ledger: w.ledger, acceptancePrograms: () => undefined })();
    const name = w.shop.slice(work.length + 1);
    expect(reads.resolve(name)?.folder).toBe(w.shop);
    expect(reads.resolve(name)?.repo).toContain(".git");
    expect(reads.resolve("../x")).toBeUndefined();
    mkdirSync(join(work, "plain-folder"), { recursive: true });
    expect(reads.resolve("plain-folder")).toBeUndefined(); // not a git repository
    expect(reads.policy(w.shop)).toBeUndefined();
    w.ledger.savePolicy(w.shop, "hash1", { groups: { contract: [{ name: "p", run: ["x"], side: "provider" }, { name: "c", run: ["y"], side: "consumer", apis: ["shop-api"] }] } }, 1);
    w.ledger.acceptPolicy(w.shop, "hash1", "operator", 2);
    expect(reads.policy(w.shop)).toEqual({ hash: "hash1", contract: [{ side: "provider" }, { side: "consumer", apis: ["shop-api"] }] });
    expect(reads.realPath(w.shop, "openapi.yaml")).toContain("openapi.yaml");
    expect(reads.realPath(w.shop, "missing.yaml")).toBeUndefined();
  });
});

describe("/compat <api> check", () => {
  function setup(maxCells = 40, enabled = true) {
    const w = world();
    const contracts: ContractsCfg = { ...DEFAULT_CONTRACTS_CFG, matrix: { ...DEFAULT_CONTRACTS_CFG.matrix, maxCellsPerRun: maxCells, enabled } };
    const calls: Array<{ consumer: string; env: string; sha: string; hash: string }> = [];
    const cached = new Set<string>();
    const hub = { verifyCell: async (c: { consumer: string; env: string; sha: string; contract: { hash: string } }) => {
      calls.push({ consumer: c.consumer, env: c.env, sha: c.sha, hash: c.contract.hash });
      return { result: "pass" as const, reason: "ok", cached: cached.has(`${c.consumer}:${c.env}`) };
    } };
    const check = compatChecker({ ledger: w.ledger, registry: w.registry as never, git: realGit, hub, contracts: () => contracts });
    return { w, calls, cached, check };
  }
  test("review: matrix.enabled false runs no cell and says so", async () => {
    const { w, calls, check } = setup(40, false);
    const p = git(w.shop, "rev-parse", "HEAD");
    w.setLive("shop", "prod", p); w.setLive("shop-web", "prod", git(w.web, "rev-parse", "HEAD"));
    const r = await check.check("shop-api", undefined, "chat:1");
    expect(calls).toEqual([]);
    expect(r.text).toContain("matrix.enabled");
  });
  test("runs the provider's live contract against each consumer's live commit, per environment that has both", async () => {
    const { w, calls, check } = setup();
    const p = git(w.shop, "rev-parse", "HEAD");
    const c = git(w.web, "rev-parse", "HEAD");
    w.setLive("shop", "prod", p); w.setLive("shop-web", "prod", c);
    w.setLive("shop", "staging", p); // the consumer's staging version is unknown
    const r = await check.check("shop-api", undefined, "chat:1");
    expect(calls).toEqual([{ consumer: "shop-web", env: "prod", sha: c, hash: calls[0]!.hash }]);
    expect(r.text).toContain("shop-api:");
    expect(r.text).toContain("pass");
    expect(r.text).toContain("shop-web in staging: the live version is unknown");
    expect(w.ledger.listEvents({ kind: "compat_check", limit: 1 })[0]?.data).toMatchObject({ api: "shop-api", by: "chat:1", ran: 1 });
  });
  test("at most maxCellsPerRun new runs; a cached cell does not count; the rest is named", async () => {
    const { w, calls, cached, check } = setup(1);
    const p = git(w.shop, "rev-parse", "HEAD");
    const c = git(w.web, "rev-parse", "HEAD");
    for (const e of ["staging", "prod"] as const) { w.setLive("shop", e, p); w.setLive("shop-web", e, c); }
    cached.add("shop-web:staging");
    const r = await check.check("shop-api", undefined, "chat:1");
    expect(calls.map((x) => x.env)).toEqual(["staging", "prod"]); // staging was cached (free), prod was the one new run
    expect(r.text).toContain("(cached)");
    const again = setup(1);
    for (const e of ["staging", "prod"] as const) { again.w.setLive("shop", e, git(again.w.shop, "rev-parse", "HEAD")); again.w.setLive("shop-web", e, git(again.w.web, "rev-parse", "HEAD")); }
    const r2 = await again.check.check("shop-api", undefined, "chat:1");
    expect(again.calls).toHaveLength(1);
    expect(r2.text).toMatch(/1.* more cell\(s\) are left for the next run/);
  });
  test("an API with no accepted provider, and an environment with no live facts, answer in words", async () => {
    const { check } = setup();
    expect((await check.check("nope-api", undefined, "chat:1")).text).toContain("No accepted provider");
    expect((await check.check("shop-api", "prod", "chat:1")).text).toContain("no live x live cell to check");
  });
});

describe("hub.reverify of a leg order (T17 leftover)", () => {
  test("passes leg, legInfo and the change-set's environments; an ordinary order's call is unchanged", async () => {
    const ledger = openLedger(":memory:");
    const folder = repo("proj");
    const neo = mkdtempSync(join(tmpdir(), "w6neo-"));
    const verify = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "w6wt-")), evidenceDir: join(neo, "ev"), heldOut: { root: join(neo, "held") } };
    const hub = createVerifyHub({
      ledger, cfg: () => ({ verify } as unknown as NeoConfig), run: async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }),
      review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never, runOrder: (async () => { throw new Error("no real runs"); }) as never,
      neoFolder: neo, now: () => NOW,
    });
    const seen: Array<Record<string, unknown>> = [];
    const realVerify = hub.verify;
    hub.verify = (async (i: Record<string, unknown>) => {
      seen.push(i);
      return { ...(await realVerify(i as never)) };
    }) as never;
    const plan: ChangesetPlan = { v: 1, title: "t", kind: "breaking", provider: "proj", apis: ["shop-api"], envs: ["staging", "prod"], legs: [], catalog: {}, policies: {} };
    const ins = ledger.insertChangeset(
      { title: "t", kind: "breaking", provider: "proj", apis: ["shop-api"], envs: ["staging", "prod"], plan, planHash: "h", proposedBy: "company" },
      [{ key: "consumer:proj", seq: 2, project: "proj", folder, role: "consumer", after: [] }], 1);
    const csId = "id" in ins ? ins.id : ins.existing;
    const legRow = ledger.legsOf(csId)[0]!;
    const claim = { status: "ready", summary: "did it", ran: [], changed: [], ref: null, risks: [], assumptions: [] };
    const orderOf = (changesetLegId?: number) => {
      const todo = ledger.addTodo({ project: "proj", folder, brief: "leg brief", workClass: "background", createdBy: "company", ...(changesetLegId ? { changesetLegId } : {}) }, 2);
      const orderId = `order-${todo.id}-${Math.random().toString(36).slice(2, 8)}`;
      ledger.updateTodo(todo.id, { orderId });
      ledger.recordEvent("claim_recorded", { orderId, folder, data: claim as never });
      return { todo, orderId };
    };
    const leg = orderOf(legRow.id);
    ledger.patchLeg(legRow.id, legRow.state, { todoId: leg.todo.id }, 3);
    await hub.reverify(leg.orderId, "operator");
    expect(seen[0]).toMatchObject({ trigger: "reverify", leg: true, legInfo: { changesetId: csId, role: "consumer" }, envs: ["staging", "prod"] });
    const plain = orderOf();
    await hub.reverify(plain.orderId, "operator");
    expect(seen[1]).toMatchObject({ trigger: "reverify" });
    expect(seen[1]).not.toHaveProperty("leg");
    expect(seen[1]).not.toHaveProperty("legInfo");
    expect(seen[1]).not.toHaveProperty("envs");
  });
});

describe("W5 leftovers and the deploy compat dep", () => {
  const HK = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc";
  const rawHost: RawHost = {
    env: "prod", local: false, addresses: [], aliases: [], dockerContexts: ["main-ctx"], kubeContexts: [], platform: "linux/amd64",
    ssh: { address: "203.0.113.10", port: 22, user: "neo-deploy", key: "/root/.ssh/neo-deploy-prod-1", hostKey: HK },
  };
  const rawEnv: RawEnvironment = {
    host: "prod-1", owner: "neo", fromBranch: "main", domains: ["shop.example.com"], deployedVersionPath: "version", imageTag: "{sha7}",
    identity: "label", prodConfigGlobs: [],
  };
  const cfg: DeployBootConfig = {
    workRoot: work, hosts: { "prod-1": rawHost }, projects: { shop: { environments: { prod: rawEnv } } } as never,
    deploy: { ...DEFAULT_DEPLOY_CFG, enabled: true }, policy: { ...DEFAULT_POLICY_CFG }, neoEnv: { enabled: false },
  };
  const hub = { verifyRevision: async () => { throw new Error("unused"); }, freeze: () => { throw new Error("unused"); } } as never;
  function boot(over: Record<string, unknown> = {}) {
    const ledger = openLedger(":memory:");
    const registry = bootRegistry({ cfg, ledger, now: () => NOW, log: () => {} });
    const dir = mkdtempSync(join(tmpdir(), "w6kh-"));
    return { dir, boot: bootDeploy({
      cfg, ledger, registry, hub, now: () => NOW, knownHostsDir: join(dir, "known-hosts"), chatId: () => 1, isAdminId: () => false,
      transport: fakeTransport(() => ({ ok: false, error: { kind: "spawn", detail: "fake" } })), ...over,
    }) };
  }
  test("a host whose known-hosts file cannot be written is named at boot; the boot still succeeds", () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "w6kh2-"));
    mkdirSync(join(dir, "known-hosts", "prod-1"), { recursive: true }); // a folder where the file belongs: the write fails
    const r = boot({ knownHostsDir: join(dir, "known-hosts"), log: (l: string) => lines.push(l) });
    expect(r.boot).toBeDefined();
    expect(lines.filter((l) => l.includes("prod-1 skipped"))).toHaveLength(1);
    expect(boot({ log: (l: string) => lines.push(l) }).boot).toBeDefined();
    expect(lines.filter((l) => l.includes("skipped"))).toHaveLength(1);
  });
  test("compat is optional: a boot with and without it builds the runner", () => {
    const compat: DeployCompat = { enabled: () => false, plan: () => undefined, run: async () => ({ result: "pass" }), retryMs: () => 1 };
    expect(boot({ compat }).boot?.runner).toBeDefined();
    expect(boot().boot?.runner).toBeDefined();
  });
  test("the frontend bag carries the W6 hooks only when given", () => {
    const registry = bootRegistry({ cfg, ledger: openLedger(":memory:"), now: () => NOW, log: () => {} });
    const base = { rulesChanged: () => {}, audit: () => [], registry };
    expect(frontendDepsOf(base).changeset).toBeUndefined();
    const front = { commands: {}, pipeline: {} };
    expect(frontendDepsOf({ ...base, changeset: front }).changeset).toBe(front);
  });
});

describe("what daemon.ts wires", () => {
  test("the scan, the hub, the deploy compat, the runner step, the surfaces", () => {
    expect(daemon).toContain("catalog: scanCatalogDeps(cfg)");
    expect(daemon).toContain("contracts: hubContractsOf(");
    expect(daemon).toContain("compat: createDeployCompat(");
    expect(daemon).toContain("bootChangesets({");
    expect(daemon).toContain("compat: compatLoopSeam({ ledger, registry: projectRegistry, git: csGit, hub: verifyHub, contracts: contractsCfg })");
    expect(daemon).toContain("deployFront.changeset = changesetBoot.front");
    expect(daemon).toContain("...changesetBoot.front.pipeline");
    expect(daemon).toContain("changesets: changesetBoot.web");
    const deploySteps = daemon.indexOf("...(deployBoot?.steps ?? [])");
    const csSteps = daemon.indexOf("...changesetBoot.steps");
    const scheduler = daemon.indexOf('["scheduler"');
    expect(deploySteps).toBeGreaterThan(0);
    expect(csSteps).toBeGreaterThan(deploySteps); // after the W5 steps
    expect(csSteps).toBeLessThan(scheduler); // before the scheduler
  });
  test("the Telegram and console surfaces pass the bag through", () => {
    const tg = readFileSync(new URL("../src/frontends/telegram.ts", import.meta.url), "utf8");
    const web = readFileSync(new URL("../src/engine/web-channel.ts", import.meta.url), "utf8");
    expect(tg).toContain("reload?.deployFront?.changeset?.pipeline");
    expect(tg).toContain("reload?.deployFront?.changeset?.commands");
    expect(web).toContain("opts.deployFront?.changeset?.commands");
  });
});

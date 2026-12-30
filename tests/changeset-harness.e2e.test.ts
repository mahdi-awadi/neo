/**
 * The opt-in change-set harness (W6 T24, spec AC E.1, ADR-0103). Runs only with NEO_CHANGESET_HARNESS=1; git and bun only, no network, no
 * push. Real temporary git repositories for a provider and two consumers, real contract tools (shell scripts whose exit code is the
 * verdict), the REAL change-set runner and state machine, the REAL verify hub (leg verification and compatibility cells), the
 * real planner reads and a real ledger in a temp file. Only the worker is scripted: it commits in the leg's folder and reports.
 * The live facts are `deploy:<project>:<env>` meta rows, as for an `external` probe.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NeoConfig } from "../src/config";
import type { CatalogEntry } from "../src/engine/catalog";
import { bootChangesets, hubContractsOf } from "../src/engine/changeset-boot";
import { DEFAULT_CATALOG_CFG, DEFAULT_CHANGESETS_CFG } from "../src/engine/changeset-cfg";
import { approvalRef, contractText, legDecisionRef, type ChangesetRunnerWithIdle } from "../src/engine/changeset-runner";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import type { Environment } from "../src/engine/deploy-types";
import { answerEngineDecision, openEngineDecision, type EngineDecisionDeps } from "../src/engine/engine-decisions";
import { createGitRead } from "../src/engine/git-read";
import { openLedger, type ChangesetRow, type Ledger, type LegRow } from "../src/engine/ledger";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import type { ProjectRegistry } from "../src/engine/project-registry";
import { runCommand } from "../src/engine/run-command";
import { DEFAULT_CONTRACTS_CFG, DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { createVerifyHub, type VerifyHub } from "../src/engine/verify-hub";
import { clearVerifyCache } from "../src/engine/verify";
import { writeProof } from "./helpers/shop-rehearsal";

const ENABLED = process.env.NEO_CHANGESET_HARNESS === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T0 = 1_800_000_000_000;
const ENVS: Environment[] = ["staging", "prod"];
const API = { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } as const;
const TASK = "Change the price field to amount in every place it is used, then update the tests.";
const COMPANY = { kind: "company" as const, customerDriven: false, cause: { msgId: 5, threadId: 9 } };
const OLD = "price: int\n";
const BOTH = "price: int\namount: int\n";
const NEW = "amount: int\n";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(folder: string, files: Record<string, string>): string {
  for (const [f, t] of Object.entries(files)) writeFileSync(join(folder, f), t);
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", `edit ${Object.keys(files).join(",")}`);
  return git(folder, "rev-parse", "HEAD");
}
const entry = (name: string, type: CatalogEntry["type"], o: Partial<CatalogEntry> = {}): CatalogEntry =>
  ({ v: 1, name, type, lifecycle: "production", provides: [], consumes: [], dependsOn: [], ...o });

const leg = (project: string, role: string) => ({ project, role, task: TASK });
const breaking = () => ({
  title: "rename price to amount", kind: "breaking", apis: ["shop-api"], envs: ENVS,
  legs: [leg("shop", "expand"), leg("shop-web", "consumer"), leg("shop-admin", "consumer"), leg("shop", "contract")],
});

interface World {
  root: string; ledger: Ledger; hub: VerifyHub; runner: ChangesetRunnerWithIdle; decisions: EngineDecisionDeps;
  folders: Record<string, string>; said: Array<{ text: string; priority?: string }>; clock: { t: number };
  calls: string[][]; envs: Environment[];
}
let w: World;

function build(o: { library?: boolean; mobile?: boolean } = {}): World {
  const envs: Environment[] = o.mobile ? ["dev", ...ENVS] : ENVS;
  const root = mkdtempSync(join(tmpdir(), "neo-cs-e2e-"));
  const work = join(root, "work");
  const tools = join(root, "tools");
  const neo = join(root, "neo");
  mkdirSync(tools, { recursive: true });
  mkdirSync(neo, { recursive: true });
  const script = (name: string, body: string): string => {
    const p = join(tools, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  // Provider side: the new contract must still hold every line the live one has (an expand leg adds, never removes).
  const diff = script("contract-diff.sh", 'while IFS= read -r l; do grep -qxF "$l" "$2" || exit 1; done < "$1"');
  // Consumer side: the line the consumer uses ("usage.txt") must exist in the provider contract it runs against.
  const uses = script("contract-uses.sh", 'grep -qxF "$(cat usage.txt)" "$1"');
  const ok = script("unit.sh", "exit 0");

  const folders: Record<string, string> = {};
  const checks = (contract: unknown[]) => JSON.stringify({
    version: 1, checks: [{ name: "unit", run: [ok] }], groups: { contract },
    paths: { tests: ["tests/**"], docs: ["docs/**"], contract: ["openapi.yaml"] },
  });
  const repo = (name: string, files: Record<string, string>): void => {
    const f = join(work, name);
    mkdirSync(join(f, ".neo"), { recursive: true });
    git(f, "init", "-q", "-b", "main");
    for (const [p, t] of Object.entries(files)) writeFileSync(join(f, p), t);
    git(f, "add", "-A");
    git(f, "commit", "-q", "-m", "init");
    folders[name] = f;
  };
  mkdirSync(work, { recursive: true });
  repo("shop", { "openapi.yaml": OLD, ".neo/checks.json": checks([{ name: "compat", run: [diff, "{base}", "{head}"], side: "provider" }]) });
  const consumerChecks = checks([{ name: "uses-contract", run: [uses, "{contract}", "{api}"], side: "consumer", apis: ["shop-api"] }]);
  if (o.library) {
    // A library provider is live by a release tag on its remote: the first release holds the starting commit.
    const bare = join(root, "shop.git");
    git(root, "init", "-q", "--bare", bare);
    git(folders.shop!, "remote", "add", "origin", bare);
    git(folders.shop!, "tag", "v1");
    git(folders.shop!, "push", "-q", "origin", "main", "--tags");
  }
  repo("shop-web", { "usage.txt": OLD, ".neo/checks.json": consumerChecks });
  const others = o.mobile ? ["shop-android", "shop-ios"] : ["shop-admin"];
  for (const project of others) repo(project, { "usage.txt": OLD, ".neo/checks.json": consumerChecks });

  const accepted: AcceptedCatalog[] = [
    { project: "shop", folder: folders.shop!, hash: "h-shop", acceptedAt: 1, entry: entry("shop", o.library ? "library" : "service", { provides: [API] }) },
    { project: "shop-web", folder: folders["shop-web"]!, hash: "h-web", acceptedAt: 1, entry: entry("shop-web", "website", { consumes: ["shop-api"] }) },
    ...others.map(project => ({ project, folder: folders[project]!, hash: "h-" + project, acceptedAt: 1, entry: entry(project, o.mobile ? "app" : "website", { consumes: ["shop-api"] }) })),
  ];
  const targetOf = (project: string, env: Environment) => ({ project, env, owner: "external" as const, deployedVersionUrl: "https://x/version", fromBranch: "main" });
  const registry = {
    graph: () => buildGraph(accepted, { projectExists: () => true }),
    target: (p: string, e: Environment) => targetOf(p, e),
    targets: (p: string) => envs.map((e) => targetOf(p, e)),
    primaryEnv: () => "prod" as Environment,
  } as unknown as ProjectRegistry;

  const ledger = openLedger(join(root, "ledger.db"));
  const clock = { t: T0 };
  const gitRead = createGitRead({ timeoutMs: 10_000 });
  const contractsCfg = () => DEFAULT_CONTRACTS_CFG;
  const verify = { ...DEFAULT_VERIFY_CFG, worktreeRoot: join(root, "wt"), evidenceDir: join(neo, "ev"), heldOut: { root: join(neo, "held") }, mode: "enforce" as const, review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
  const calls: string[][] = [];
  const hub = createVerifyHub({
    ledger, cfg: () => ({ verify } as unknown as NeoConfig),
    run: (argv, o) => { calls.push(argv); return runCommand(argv, o); },
    review: (async () => ({ called: true, deficiencies: [], costUsd: 0 })) as never,
    runOrder: (async () => { throw new Error("no worker runs in the harness"); }) as never,
    neoFolder: neo, now: () => clock.t,
    contracts: hubContractsOf({ ledger, registry, git: gitRead, contracts: contractsCfg }),
  });
  // The accepted checks of every project (the operator's one-time acceptance).
  for (const p of Object.keys(folders)) {
    const f = hub.freeze(folders[p]!, git(folders[p]!, "rev-parse", "HEAD"), p) as { resolvedHash: string };
    ledger.acceptPolicy(folders[p]!, f.resolvedHash, "operator");
  }
  for (const p of Object.keys(folders)) markLive(ledger, clock, p, git(folders[p]!, "rev-parse", "HEAD"), envs);

  const said: World["said"] = [];
  const decisions: EngineDecisionDeps = { ledger, chatId: 7, now: () => clock.t, raise: (p) => raiseOperatorDecision({ ledger }, p), say: () => undefined };
  const boot = bootChangesets({
    cfg: { workRoot: work, catalog: { ...DEFAULT_CATALOG_CFG, enabled: true }, changesets: { ...DEFAULT_CHANGESETS_CFG, enabled: true } },
    ledger, registry, hub,
    todo: {
      async submit(spec: { project: string; brief: string; workClass: "background"; changesetLegId?: number }) {
        if (spec.changesetLegId !== undefined && ledger.openTodoForLeg(spec.changesetLegId)) return "open";
        ledger.addTodo({ project: spec.project, folder: folders[spec.project]!, brief: spec.brief, workClass: spec.workClass, createdBy: "company", ...(spec.changesetLegId !== undefined ? { changesetLegId: spec.changesetLegId } : {}) }, clock.t);
        return "queued";
      },
      retry: (id: number) => { ledger.updateTodo(id, { status: "queued" }); return "retried"; },
      cancel: (id: number) => { ledger.updateTodo(id, { status: "cancelled" }); return "cancelled"; },
      launcher: () => ({ deps: {} as never, replyChat: 7 }),
    } as never,
    decisions, say: (text, _c, priority) => { said.push({ text, ...(priority ? { priority } : {}) }); },
    now: () => clock.t, git: gitRead, contracts: contractsCfg, log: () => undefined,
  });
  if (!boot.runner) throw new Error("the change-set runner was not built");
  return { root, ledger, hub, runner: boot.runner, decisions, folders, said, clock, calls, envs };
}

function markLive(ledger: Ledger, clock: { t: number }, project: string, sha: string, envs: Environment[] = ENVS): void {
  for (const e of envs) ledger.setMeta(`deploy:${project}:${e}`, { sha, at: clock.t }, clock.t);
}

async function ticks(n = 1): Promise<void> {
  for (let i = 0; i < n; i++) { await w.runner.tick(); await w.runner.idle(); }
}
const cs = (id = 1): ChangesetRow => w.ledger.changesetById(id)!;
const legs = (id = 1): LegRow[] => w.ledger.legsOf(id);
const L = (key: string, id = 1): LegRow => legs(id).find((l) => l.key === key)!;
const state = (key: string) => L(key).state;

async function answer(kind: string, ref: string, optionId: string): Promise<void> {
  const dec = openEngineDecision(w.ledger, kind, ref);
  if (!dec) throw new Error(`no open decision ${kind}:${ref}`);
  const q = dec.spec!.questions[0]!;
  const label = q.options[q.optionIds!.indexOf(optionId)]!;
  w.ledger.resolveDecision(dec.id, label);
  answerEngineDecision(w.decisions, w.ledger.decisionById(dec.id)!, label);
  await sleep(40);
  await w.runner.idle();
}
async function createAndApprove(): Promise<void> {
  const r = await w.runner.create(breaking(), COMPANY);
  if (!r.ok) throw new Error(r.text);
  await answer("changeset", approvalRef(cs()), "approve");
}

let orderSeq = 0;
/**
 * The scripted worker: when the leg's todo is open it commits `files` in the leg's folder (none = no commit), the REAL hub verifies the
 * leg as a leg (the contract checks run for real), and the todo ends with the order verdict that follows. `fail` reports a failed leg.
 */
async function worker(key: string, o: { files?: Record<string, string>; fail?: boolean; expectContractFailure?: boolean } = {}) {
  const l = L(key);
  const todo = w.ledger.openTodoForLeg(l.id) ?? w.ledger.todoById(l.todoId!)!;
  const base = git(l.folder, "rev-parse", "HEAD");
  const head = o.fail || !o.files ? base : commit(l.folder, o.files);
  let verdict = "failed";
  const oid = `o-${l.id}-${++orderSeq}`;
  let verificationId: number | undefined;
  if (!o.fail) {
    const frozen = w.hub.freeze(l.folder, head, l.project);
    const v = await w.hub.verify({
      orderId: oid, project: l.project, folder: l.folder, repoFolder: l.folder, workKind: "feature", size: "standard", brief: TASK,
      baseSha: base, endHead: head, endClean: true, frozen, acceptance: [], trigger: "settle",
      leg: true, legInfo: { changesetId: l.changesetId, role: l.role }, envs: w.envs,
    });
    verificationId = v.id;
    if (o.expectContractFailure) expect(v.result).toBe("fail");
    else if (v.result === "pass") verdict = "ready";
    else throw new Error(`leg ${key} did not verify: ${v.result}: ${v.reason}`);
  }
  w.ledger.recordOrder({ id: oid, source: "neo", folder: l.folder, task: "t", chatId: -2, createdAt: T0 });
  w.ledger.setOrderStart(oid, { todoId: todo.id, baseSha: base });
  w.ledger.recordOutcome(oid, "done", "s", T0);
  w.ledger.setOrderEnd(oid, { verdict: verdict as "ready" | "failed", headSha: head, verificationId });
  w.ledger.updateTodo(todo.id, { status: verdict === "failed" ? "failed" : "done", orderId: oid });
  return { head, verdict, verificationId };
}
/** A leg's worker is done, the engine takes the leg to ready, then the project goes live with the commit (the probe sees it). */
async function goLive(key: string, files: Record<string, string>): Promise<string> {
  await ticks(2); // queued -> running
  const { head } = await worker(key, { files });
  await ticks(6); // settled -> gate -> ready
  expect(state(key)).toBe("ready");
  markLive(w.ledger, w.clock, L(key).project, head, w.envs);
  await ticks(3);
  return head;
}

/** A library leg is live when a release tag holds its commit: the release is cut and pushed by the operator (the test plays them). */
let releaseSeq = 1;
async function goLiveRelease(key: string, files: Record<string, string>): Promise<string> {
  await ticks(2);
  const { head } = await worker(key, { files });
  await ticks(6);
  git(L(key).folder, "tag", `v${++releaseSeq}`);
  git(L(key).folder, "push", "-q", "origin", "--tags");
  w.clock.t += 700_000; // past remoteReadEveryMs: the engine reads the tags again
  await ticks(3);
  return head;
}

// These cases build several repositories and run real subprocesses. Keep the
// individual Git and contract timeouts intact while budgeting for the full case.
const scenarioTimeoutMs = 120_000;
const d = describe.skipIf(!ENABLED);

d("W6 T24 change-set end to end (AC E.1)", () => {
  beforeEach(() => { clearVerifyCache(); w = build(); });
  afterEach(() => { rmSync(w.root, { recursive: true, force: true }); });

  test("a breaking change-set goes from create through approval, the legs in order, their gates, to done", async () => {
    // create: one card, nothing started
    const r = await w.runner.create(breaking(), COMPANY);
    expect(r.ok).toBe(true);
    expect(cs()).toMatchObject({ state: "proposed", kind: "breaking", provider: "shop" });
    expect(legs().every((l) => l.state === "held")).toBe(true);
    expect(w.ledger.listOpenDecisions().length).toBe(1);
    await ticks(2);
    expect(legs().every((l) => l.state === "held")).toBe(true); // nothing runs before the tap

    // approval
    await answer("changeset", approvalRef(cs()), "approve");
    expect(cs().state).toBe("running");

    // the expand leg first; the consumers wait for it to be live in every environment
    await ticks(2);
    expect(state("expand")).toBe("queued");
    expect(["consumer:shop-web", "consumer:shop-admin", "contract"].map(state)).toEqual(["held", "held", "held"]);
    const expandHead = await goLive("expand", { "openapi.yaml": BOTH });
    expect(state("expand")).toBe("live");
    expect(L("expand").gate!.cells.length).toBeGreaterThan(0); // the real hub ran each consumer against the expanded contract
    expect(L("expand").gate!.cells.every((c) => c.result === "pass")).toBe(true);
    expect(w.calls.some((c) => c[0]!.endsWith("contract-diff.sh"))).toBe(true); // the provider check ran for real

    // both consumers migrate, each live in its own environments
    await ticks(2);
    expect(["consumer:shop-web", "consumer:shop-admin"].map(state)).toEqual(["queued", "queued"]);
    expect(state("contract")).toBe("held");
    await ticks(1);
    const webHead = await goLive("consumer:shop-web", { "usage.txt": NEW });
    const adminHead = await goLive("consumer:shop-admin", { "usage.txt": NEW });
    expect(["consumer:shop-web", "consumer:shop-admin"].map(state)).toEqual(["live", "live"]);

    // the contract leg starts only after every consumer is live, and its gate checks each consumer's live commit
    await ticks(3);
    expect(state("contract")).toBe("queued");
    const contractHead = await goLive("contract", { "openapi.yaml": NEW });
    const cells = L("contract").gate!.cells;
    expect(cells.map((c) => `${c.consumer}:${c.env}:${c.result}`).sort()).toEqual([
      "shop-admin:prod:pass", "shop-admin:staging:pass", "shop-web:prod:pass", "shop-web:staging:pass",
    ]);
    expect([expandHead, webHead, adminHead, contractHead].every((h) => /^[0-9a-f]{40}$/.test(h))).toBe(true);

    // done: the one result line, no open decisions, nothing pushed
    await ticks(3);
    expect(cs().state).toBe("done");
    expect(legs().map((l) => l.state)).toEqual(Array(4).fill("live"));
    expect(w.said.filter((s) => s.priority === "result").length).toBe(1);
    expect(w.ledger.listOpenDecisions().filter((x) => x.orderId?.startsWith("engine:changeset-leg:")).length).toBe(0);
    expect(git(w.folders.shop!, "show", "HEAD:openapi.yaml")).toBe(NEW.trim());
  }, scenarioTimeoutMs);

  test("a consumer failure pauses only the contract leg and raises one decision; the other consumer goes on", async () => {
    await createAndApprove();
    await goLive("expand", { "openapi.yaml": BOTH });
    await ticks(3);
    expect(["consumer:shop-web", "consumer:shop-admin"].map(state)).toEqual(["queued", "queued"]);
    await worker("consumer:shop-web", { fail: true });
    await ticks(4);
    expect(state("consumer:shop-web")).toBe("failed");
    expect(state("contract")).toBe("paused");
    expect(state("consumer:shop-admin")).toBe("queued"); // not paused: it runs on
    const adminHead = await goLive("consumer:shop-admin", { "usage.txt": NEW });
    expect(state("consumer:shop-admin")).toBe("live");
    expect(git(w.folders["shop-admin"]!, "rev-parse", "HEAD")).toBe(adminHead);
    await ticks(3);
    // exactly one decision, on the failed leg, with the contract-leg options and no "finish without it"
    const open = w.ledger.listOpenDecisions().filter((x) => x.orderId?.startsWith("engine:changeset-leg:"));
    expect(open.length).toBe(1);
    const dec = openEngineDecision(w.ledger, "changeset-leg", legDecisionRef(1, "consumer:shop-web", "failed"))!;
    expect(dec).toBeDefined();
    expect(dec.spec!.questions[0]!.optionIds).not.toContain("skip");
    expect(state("contract")).toBe("paused");
    expect(w.ledger.openTodoForLeg(L("contract").id)).toBeUndefined();
    expect(cs().state).toBe("needs_operator");
  }, scenarioTimeoutMs);

  test("a consumer that did not migrate fails the contract leg's gate, naming it (real consumer check)", async () => {
    await createAndApprove();
    await goLive("expand", { "openapi.yaml": BOTH });
    await ticks(3);
    await goLive("consumer:shop-web", { "other.txt": "usage.txt left on the old name\n" }); // verifies against the expanded contract, then lives
    await goLive("consumer:shop-admin", { "usage.txt": NEW });
    await ticks(3);
    expect(state("contract")).toBe("queued");
    // the contract leg's own verification passes (the provider check is skipped for it); the gate then reads each consumer's live commit
    await ticks(2);
    await worker("contract", { files: { "openapi.yaml": NEW } });
    await ticks(6);
    expect(state("contract")).toBe("failed");
    expect(L("contract").reason).toContain("shop-web");
    expect(L("contract").gate!.cells.find((c) => c.consumer === "shop-admin" && c.env === "prod")!.result).toBe("pass");
    expect(L("contract").gate!.cells.find((c) => c.consumer === "shop-web" && c.env === "prod")!.result).toBe("fail");
  }, scenarioTimeoutMs);

  test("a cancel after the expand leg is live leaves it live; nothing starts afterwards and nothing is reverted", async () => {
    await createAndApprove();
    const expandHead = await goLive("expand", { "openapi.yaml": BOTH });
    await ticks(3);
    expect(state("expand")).toBe("live");
    w.said.length = 0;
    const r = w.runner.cancel(1, "neo");
    expect(r.ok).toBe(true);
    expect(cs().state).toBe("cancelled");
    expect(state("expand")).toBe("live");
    expect(["consumer:shop-web", "consumer:shop-admin", "contract"].map(state)).toEqual(["cancelled", "cancelled", "cancelled"]);
    await ticks(4);
    expect(state("expand")).toBe("live");
    // both contracts still work: the expanded contract is still the provider's head and is still what runs
    expect(git(w.folders.shop!, "rev-parse", "HEAD")).toBe(expandHead);
    expect(git(w.folders.shop!, "show", "HEAD:openapi.yaml")).toBe(BOTH.trim());
    expect(git(w.folders["shop-web"]!, "show", "HEAD:usage.txt")).toBe(OLD.trim());
    expect(w.said.filter((s) => s.priority === "result").length).toBe(1);
    expect(w.ledger.listOpenDecisions().length).toBe(0);
  }, scenarioTimeoutMs);

  test("a library provider is live by its release tag: the change-set reaches done (edges 14, 23)", async () => {
    rmSync(w.root, { recursive: true, force: true });
    clearVerifyCache(); releaseSeq = 1;
    w = build({ library: true });
    await createAndApprove();
    await ticks(2);
    expect(state("expand")).toBe("queued");
    await goLiveRelease("expand", { "openapi.yaml": BOTH });
    expect(state("expand")).toBe("live"); // not stopped at "expand did not verify: unavailable"
    expect(L("expand").gate!.cells.every((c) => c.result === "pass")).toBe(true);
    await ticks(3);
    expect(["consumer:shop-web", "consumer:shop-admin"].map(state)).toEqual(["queued", "queued"]);
    await goLive("consumer:shop-web", { "usage.txt": NEW });
    await goLive("consumer:shop-admin", { "usage.txt": NEW });
    await ticks(3);
    expect(state("contract")).toBe("queued");
    await goLiveRelease("contract", { "openapi.yaml": NEW });
    await ticks(3);
    expect(cs().state).toBe("done");
    expect(legs().map((l) => l.state)).toEqual(Array(4).fill("live"));
  }, scenarioTimeoutMs);
});

d("N25 shop with web and two mobile clients", () => {
  beforeEach(() => { clearVerifyCache(); w = build({ mobile: true }); });
  afterEach(() => { rmSync(w.root, { recursive: true, force: true }); });

  test("retry only a failed Android check, then refuse removal while iOS still reads price", async () => {
    const web = "consumer:shop-web", android = "consumer:shop-android", ios = "consumer:shop-ios";
    // Apps have no reliable live probe. Independently check specific client revisions and keep
    // the engine's unknown adoption state separate from these compatibility results.
    async function checkClients(sha: string) {
      const text = git(w.folders.shop!, "show", `${sha}:openapi.yaml`) + "\n";
      const contract = contractText(API.name, API.type, "shop", sha, API.contract, text);
      const cells = [];
      for (const consumer of ["shop-android", "shop-ios", "shop-web"]) {
        const folder = w.folders[consumer]!;
        const head = git(folder, "rev-parse", "HEAD");
        for (const env of w.envs) {
          const r = await w.hub.verifyCell({ consumer, folder, sha: head, env, api: API.name, contract });
          expect(w.ledger.verificationById(r.verificationId!)!).toMatchObject({ project: consumer, headSha: head, result: r.result });
          cells.push({ consumer, env, sha: head, result: r.result, verificationId: r.verificationId });
        }
      }
      return cells;
    }
    async function confirmApp(key: string, files: Record<string, string>) {
      const { head } = await worker(key, { files });
      await ticks(6);
      for (const env of w.envs) {
        expect(state(key)).toBe("ready");
        expect(w.runner.confirmLeg(1, key, env, "fixture-operator").ok).toBe(true);
        await ticks(2);
      }
      expect(state(key)).toBe("live");
      return head;
    }
    const plan = { ...breaking(), envs: w.envs, legs: [
      leg("shop", "expand"), ...["shop-web", "shop-android", "shop-ios"].map(p => leg(p, "consumer")), leg("shop", "contract"),
    ] };
    const created = await w.runner.create(plan, COMPANY);
    if (!created.ok) throw new Error(created.text);
    await answer("changeset", approvalRef(cs()), "approve");
    const expanded = await goLive("expand", { "openapi.yaml": BOTH });
    const expand = await checkClients(expanded);
    expect(expand).toHaveLength(9);
    expect(expand.filter(c => c.result !== "pass")).toEqual([]);

    // A real failing check on a new Android revision, with the other clients still using price.
    const broken = await worker(android, { files: { "usage.txt": "amount: string\n" }, expectContractFailure: true });
    const failure = w.ledger.verificationById(broken.verificationId!)!;
    expect(failure).toMatchObject({ project: "shop-android", headSha: broken.head, result: "fail" });
    expect(failure.evidence.some(e => e.kind === "contract" && !e.ok)).toBe(true);
    await ticks(4);
    expect([android, web, ios, "contract"].map(state)).toEqual(["failed", "queued", "queued", "paused"]);
    const webHead = await goLive(web, { "usage.txt": NEW });
    const iosHead = await confirmApp(ios, { "release.txt": "old field still required\n" });
    expect([web, ios, "contract"].map(state)).toEqual(["live", "live", "paused"]);
    expect(w.ledger.openTodoForLeg(L("contract").id)).toBeUndefined();

    const unchanged = () => ["expand", web, ios].map(key => {
      const { todoId, orderId, verificationId, attempts, headSha } = L(key);
      return { key, todoId, orderId, verificationId, attempts, headSha };
    });
    const before = unchanged();
    expect((await w.runner.retryLeg(1, android, "operator")).ok).toBe(true);
    expect((await w.runner.retryLeg(1, android, "operator")).ok).toBe(false);
    const androidHead = await confirmApp(android, { "usage.txt": NEW });
    await ticks(3);
    expect(unchanged()).toEqual(before);
    expect(state("contract")).toBe("queued");
    const passed = legs().filter(l => l.state === "live").map(l => {
      const v = w.ledger.verificationById(l.verificationId!)!;
      expect(v).toMatchObject({ project: l.project, orderId: l.orderId, headSha: l.headSha, result: "pass" });
      expect(v.evidence.some(e => e.kind === "contract" && e.ok)).toBe(true);
      return { project: l.project, sha: l.headSha, id: l.verificationId, attempts: l.attempts, tests: v.evidence.map(e => e.name) };
    });
    expect(passed).toHaveLength(4);

    // The candidate revision can be checked in isolation, but the live API must keep both fields.
    const candidate = await worker("contract", { files: { "openapi.yaml": NEW } });
    await ticks(6);
    const removal = await checkClients(candidate.head);
    expect(state("contract")).toBe("checking");
    const adoption = L("contract").gate!;
    expect(adoption.cells.filter(c => c.result === "unchecked")).toHaveLength(6);
    expect(adoption.confirmed).toEqual([]);
    expect(removal).toHaveLength(9);
    for (const env of w.envs) {
      const cells = removal.filter(c => c.env === env);
      expect(cells).toContainEqual(expect.objectContaining({ consumer: "shop-ios", sha: iosHead, result: "fail" }));
      expect(cells).toContainEqual(expect.objectContaining({ consumer: "shop-web", sha: webHead, result: "pass" }));
      expect(cells).toContainEqual(expect.objectContaining({ consumer: "shop-android", sha: androidHead, result: "pass" }));
      expect(w.ledger.getMeta(`deploy:shop:${env}`)?.value).toMatchObject({ sha: expanded });
    }
    expect(git(w.folders.shop!, "show", `${expanded}:openapi.yaml`)).toBe(BOTH.trim());
    await answer("changeset-leg", legDecisionRef(1, "contract", "coverage"), "keepBoth");
    expect(state("contract")).toBe("skipped");
    writeProof("compatibility", { expand, failure: { ...broken, result: failure.result }, passed, candidate, removal, adoption, action: "keepBoth", retained: expanded });
  }, scenarioTimeoutMs);
});

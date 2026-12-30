// W6 T14 (ADR-0103, spec §5, §6, §7.6-§7.8, §8): the change-set runner. Real git temp repositories where git matters
// (live containment, changed paths, handoff files); a fake todo queue over the real ledger; the real engine-decision path.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CatalogEntry } from "../src/engine/catalog";
import { DEFAULT_CHANGESETS_CFG, type ChangesetsCfg } from "../src/engine/changeset-cfg";
import {
  createChangesetRunner, createDeployCompat, evaluateGate, legDecisionRef, parseLegRef, approvalRef, liveShaOf,
  type ChangesetRunnerWithIdle, type LegSubmit,
} from "../src/engine/changeset-runner";
import { RESOURCES, createConsoleI18n } from "../src/frontends/web/i18n";
import { engineCardHtml } from "../src/frontends/web/pr-render";
import { answerEngineDecision, openEngineDecision, type EngineDecisionDeps } from "../src/engine/engine-decisions";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { nodeHandoffIo, type HandoffIo } from "../src/engine/handoff";
import { openLedger, type ChangesetRow, type Ledger, type LegRow } from "../src/engine/ledger";
import { createLiveGit, type LiveDeps } from "../src/engine/live-facts";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import { attentionClass } from "../src/engine/needs-you";
import { DEFAULT_CONTRACTS_CFG, type ContractsCfg } from "../src/engine/verify-cfg";
import type { CellResult } from "../src/engine/verify-hub";
import type { DeployTarget, Environment } from "../src/engine/deploy-types";
import type { Caller, ProposeInput } from "../src/engine/deploy-runner";

const T0 = 1_800_000_000_000;
const TASK = "Change the price field to amount in every place it is used, then update the tests.";
const API = { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function repo(root: string, name: string): string {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "openapi.yaml"), "v1\n");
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

interface World {
  root: string; ledger: Ledger; runner: ChangesetRunnerWithIdle; decisions: EngineDecisionDeps;
  said: Array<{ text: string; priority?: string }>; submits: LegSubmit[]; cells: Array<{ consumer: string; env: string; sha: string }>;
  cellResult: Record<string, CellResult["result"]>; clock: { t: number }; cfg: ChangesetsCfg; contracts: ContractsCfg;
  folders: Record<string, string>; targets: Record<string, Partial<DeployTarget>>; proposals: Array<{ p: ProposeInput; c: Caller }>;
  proposeReply: { ok: boolean }; gitCalls: string[][]; gitHook?: (args: string[], folder: string) => Promise<boolean>; replies: string[]; handoffIo: HandoffIo; accepted: AcceptedCatalog[]; policyContract: Array<{ side?: "provider" | "consumer" }>;
}
let w: World;

function build(over: { cfg?: Partial<ChangesetsCfg>; contracts?: Partial<ContractsCfg["matrix"]>; withDeploy?: boolean } = {}): World {
  const root = mkdtempSync(join(tmpdir(), "neo-cs-"));
  const folders: Record<string, string> = {};
  for (const p of ["shop", "shop-web", "shop-app", "reports"]) folders[p] = repo(root, p);
  const ledger = openLedger(":memory:");
  const clock = { t: T0 };
  const accepted: AcceptedCatalog[] = [
    { project: "shop", folder: folders.shop!, hash: "h-shop", acceptedAt: 1, entry: entry("shop", "service", { provides: [API] }) },
    { project: "shop-web", folder: folders["shop-web"]!, hash: "h-web", acceptedAt: 1, entry: entry("shop-web", "website", { consumes: ["shop-api"] }) },
    { project: "shop-app", folder: folders["shop-app"]!, hash: "h-app", acceptedAt: 1, entry: entry("shop-app", "app", { consumes: ["shop-api"] }) },
  ];
  const cfg: ChangesetsCfg = { ...DEFAULT_CHANGESETS_CFG, enabled: true, ...over.cfg };
  const contracts: ContractsCfg = { ...DEFAULT_CONTRACTS_CFG, matrix: { ...DEFAULT_CONTRACTS_CFG.matrix, ...over.contracts } };
  const targets: World["targets"] = {};
  for (const p of ["shop", "shop-web"]) for (const e of ["staging", "prod"]) targets[`${p}:${e}`] = { project: p, env: e as Environment, owner: "external", deployedVersionUrl: "https://x/version", fromBranch: "main" };
  const said: World["said"] = [];
  const submits: LegSubmit[] = [];
  const cells: World["cells"] = [];
  const cellResult: World["cellResult"] = {};
  const proposals: World["proposals"] = [];
  const proposeReply = { ok: true };
  const gitCalls: string[][] = [];
  const replies: string[] = [];
  const realGit = createGitRead({ timeoutMs: 10_000 });
  const git2: GitRead = { git: async (f, a) => { gitCalls.push(a); const hook = world.gitHook; if (hook && (await hook(a, f))) world.gitHook = undefined; return realGit.git(f, a); }, gh: async (f, a) => { gitCalls.push(["gh", ...a]); return realGit.gh(f, a); } };
  const liveGit = createLiveGit({ timeoutMs: 10_000 });
  const live: LiveDeps = {
    ledger, mergeShaOf: () => undefined, confirmation: () => undefined,
    git: {
      isAncestor: (f, a, b) => { gitCalls.push(["merge-base"]); return liveGit.isAncestor(f, a, b); },
      hasObject: liveGit.hasObject, remoteTip: liveGit.remoteTip,
      fetch: async (f) => { gitCalls.push(["fetch"]); return liveGit.fetch(f); },
      releaseTags: async (f) => { gitCalls.push(["ls-remote"]); return liveGit.releaseTags(f); },
    },
  };
  const handoffIo: HandoffIo = { fs: nodeHandoffIo.fs, git: (f, a) => { gitCalls.push(a); return nodeHandoffIo.git(f, a); } };
  const decisions: EngineDecisionDeps = {
    ledger, chatId: 7, now: () => clock.t, raise: (p) => raiseOperatorDecision({ ledger }, p), say: (_c, t) => { replies.push(t); },
  };
  const world = { replies, root, ledger, decisions, said, submits, cells, cellResult, clock, cfg, contracts, folders, targets, proposals, proposeReply, gitCalls, handoffIo, accepted, policyContract: [{ side: "provider" as const }, { side: "consumer" as const }] } as unknown as World;
  const registry = {
    graph: () => buildGraph(world.accepted, { projectExists: () => true }),
    target: (p: string, e: Environment) => world.targets[`${p}:${e}`] as DeployTarget | undefined,
    targets: (p: string) => Object.entries(world.targets).filter(([k]) => k.startsWith(`${p}:`)).map(([, v]) => v as DeployTarget),
  };
  world.runner = createChangesetRunner({
    ledger, registry, live, git: git2, handoff: handoffIo, decisions,
    queue: {
      async submit(p) {
        submits.push(p);
        if (ledger.openTodoForLeg(p.changesetLegId)) return "open";
        ledger.addTodo({ project: p.project, folder: folders[p.project]!, brief: p.brief, workClass: p.workClass, createdBy: "company", changesetLegId: p.changesetLegId }, clock.t);
        return "queued";
      },
      retry: (id) => { ledger.updateTodo(id, { status: "queued" }); return "retried"; },
      cancel: (id) => { ledger.updateTodo(id, { status: "cancelled" }); return "cancelled"; },
    },
    hub: {
      async verifyCell(i) {
        cells.push({ consumer: i.consumer, env: i.env, sha: i.sha });
        const result = cellResult[i.consumer] ?? "pass";
        if ((result as string) === "throw") throw new Error("the hub is down");
        return { result, reason: result === "pass" ? "ok" : `${result} for test`, cached: false };
      },
    },
    ...(over.withDeploy ? { deploy: { propose: async (p: ProposeInput, c: Caller) => { proposals.push({ p, c }); return world.proposeReply.ok ? { ok: true as const, id: proposals.length, state: "proposed" as const, text: "ok" } : { ok: false as const, text: "no image yet" }; } } } : {}),
    say: (text, _c, priority) => { said.push({ text, ...(priority ? { priority } : {}) }); },
    cfg: () => world.cfg, contracts: () => world.contracts, now: () => clock.t,
    plan: () => ({
      resolve: (p) => (folders[p] ? { folder: folders[p]!, repo: folders[p]! } : undefined),
      policy: (f) => ({ hash: `p-${f}`, contract: world.policyContract }),
      realPath: () => undefined,
      acceptance: () => ({ ok: true, items: [] }),
    }),
  });
  return world;
}

const leg = (project: string, role: string, extra = {}) => ({ project, role, task: TASK, ...extra });
const breaking = (extra = {}) => ({
  title: "rename price to amount", kind: "breaking", apis: ["shop-api"], envs: ["staging", "prod"],
  legs: [leg("shop", "expand"), leg("shop-web", "consumer"), leg("shop-app", "consumer"), leg("shop", "contract")], ...extra,
});
const breakingWeb = () => breaking({ legs: [leg("shop", "expand"), leg("shop-web", "consumer"), leg("shop", "contract")] });
const additive = () => ({
  title: "add a field", kind: "additive", apis: ["shop-api"], envs: ["prod"],
  legs: [leg("shop", "provider"), leg("shop-web", "consumer")],
});
const COMPANY = { kind: "company" as const, customerDriven: false, cause: { msgId: 5, threadId: 9 } };

async function ticks(n = 1): Promise<void> {
  for (let i = 0; i < n; i++) { await w.runner.tick(); await w.runner.idle(); }
}
const cs = (id = 1): ChangesetRow => w.ledger.changesetById(id)!;
const legs = (id = 1): LegRow[] => w.ledger.legsOf(id);
const L = (key: string, id = 1): LegRow => legs(id).find((l) => l.key === key)!;
const state = (key: string, id = 1) => L(key, id).state;
async function createAndApprove(req: unknown = breaking()): Promise<number> {
  const r = await w.runner.create(req, COMPANY);
  if (!r.ok) throw new Error(r.text);
  await answer("changeset", approvalRef(cs(r.id)), "approve");
  return r.id;
}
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
/** The leg's todo ends with an order that has `verdict`; a commit is made in the leg's folder when `commit` is set. */
let seq = 0;
function endLeg(key: string, o: { verdict?: "ready" | "failed" | "no_change_needed"; file?: string; text?: string; id?: number } = {}): string {
  const l = L(key, o.id ?? 1);
  const todo = w.ledger.openTodoForLeg(l.id) ?? w.ledger.todoById(l.todoId!)!;
  const base = git(l.folder, "rev-parse", "HEAD");
  const head = o.verdict === "no_change_needed" ? base : commit(l.folder, o.file ?? `change-${++seq}.txt`, o.text ?? `x${seq}`);
  const oid = `o-${l.id}-${++seq}`;
  w.ledger.recordOrder({ id: oid, source: "neo", folder: l.folder, task: "t", chatId: -2, createdAt: T0 });
  w.ledger.setOrderStart(oid, { todoId: todo.id, baseSha: base });
  w.ledger.recordOutcome(oid, "done", "s", T0);
  w.ledger.setOrderEnd(oid, { verdict: o.verdict ?? "ready", headSha: head });
  w.ledger.updateTodo(todo.id, { status: o.verdict === "failed" ? "failed" : "done", orderId: oid });
  return head;
}
function setLive(project: string, sha: string, envs: Environment[] = ["staging", "prod"]): void {
  for (const e of envs) w.ledger.setMeta(`deploy:${project}:${e}`, { sha, at: w.clock.t }, w.clock.t);
}
/** Run a leg all the way to live (probe sources). */
async function liveLeg(key: string, project: string, id = 1): Promise<string> {
  await ticks(2); // queued -> running
  const head = endLeg(key, { id });
  await ticks(6);
  setLive(project, head);
  await ticks(2);
  return head;
}

beforeEach(() => { w = build(); });
afterEach(() => { rmSync(w.root, { recursive: true, force: true }); });

describe("6.2.3 create", () => {
  test("review 20: the approval card renders in the Arabic catalogue with its step lines", async () => {
    await w.runner.create(breaking(), COMPANY);
    const card = openEngineDecision(w.ledger, "changeset", approvalRef(cs()))!;
    const i = createConsoleI18n("ar");
    const esc = (x: unknown): string => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    const fmt = {
      esc, ltr: (x: string | number) => `<bdi dir="ltr">${esc(x)}</bdi>`, iso: (x: string | number) => `<bdi>${esc(x)}</bdi>`,
      t: (k: string, v?: Record<string, unknown>) => i.t(k, v ?? {}), tx: (k: string, v?: Record<string, unknown>) => i.t(k, { ...v, interpolation: { escapeValue: false } }),
      date: (a: number) => String(a),
    };
    const h = engineCardHtml(card.spec as never, RESOURCES.ar.console, fmt as never);
    expect(h).not.toBe("");
    expect(h).toContain("<bdi>shop-web</bdi>");
    expect(h).not.toContain("{{");
  });
  test("a valid create inserts proposed + held legs, raises one card, queues nothing", async () => {
    const r = await w.runner.create(breaking(), COMPANY);
    expect(r.ok).toBe(true);
    expect(cs()).toMatchObject({ state: "proposed", kind: "breaking", provider: "shop", proposedBy: "company", threadId: 9, causeMsgId: 5 });
    expect(legs().map((l) => [l.key, l.state, l.seq])).toEqual([
      ["expand", "held", 1], ["consumer:shop-app", "held", 2], ["consumer:shop-web", "held", 2], ["contract", "held", 3],
    ]);
    const card = openEngineDecision(w.ledger, "changeset", approvalRef(cs()))!;
    expect(card.question).toContain("Change-set 1");
    expect(card.spec!.questions[0]!.options).toEqual(["Approve and start", "Reject"]);
    expect(w.ledger.listOpenDecisions().length).toBe(1);
    expect(w.submits).toEqual([]);
    expect(r.ok && r.text).toContain("cs-1");
    expect(w.ledger.listEvents({ kind: "changeset_proposed" }).length).toBe(1);
  });
  test("the card reads in plain words: steps, who is affected, the checks found, and that Neo pushes nothing", async () => {
    w.accepted = [...w.accepted, { project: "reports", folder: w.folders.reports!, hash: "h-rep", acceptedAt: 1, entry: entry("reports", "service", { dependsOn: [{ kind: "component", name: "shop" }] }) }];
    await w.runner.create(breaking(), COMPANY);
    const dec = openEngineDecision(w.ledger, "changeset", approvalRef(cs()))!;
    expect(dec.spec!.i18n!.titleKey).toBe("cs.card.title");
    const ctx = dec.spec!.context ?? "";
    expect(JSON.stringify(dec.spec)).toContain("shop serves the old and the new form side by side");
    expect(JSON.stringify(dec.spec)).toContain("Neo pushes, merges and deploys nothing");
    expect(JSON.stringify(dec.spec)).toContain("Checks found: shop compares contracts");
    expect(ctx === "" || typeof ctx === "string").toBe(true);
  });
  test("the same plan again returns the open one; a different plan supersedes it and closes its card", async () => {
    await w.runner.create(breaking(), COMPANY);
    const again = await w.runner.create(breaking(), COMPANY);
    expect(again).toMatchObject({ ok: true, id: 1 });
    expect(w.ledger.listOpenDecisions().length).toBe(1);
    const other = await w.runner.create(breaking({ title: "rename price to cost" }), COMPANY);
    expect(other).toMatchObject({ ok: true, id: 2 });
    expect(cs(1).state).toBe("superseded");
    expect(w.ledger.decisionById(w.ledger.listOpenDecisions()[0]!.id)!.question).toContain("Change-set 2");
    expect(w.ledger.listOpenDecisions().length).toBe(1);
  });
  test("a running change-set is never superseded: a second breaking plan on the API is refused", async () => {
    await createAndApprove();
    const r = await w.runner.create(breaking({ title: "another change" }), COMPANY);
    expect(r.ok).toBe(false);
    expect(cs(1).state).toBe("running");
  });
  test("a refusal records one event and no row; off, customer-driven and bad shapes are refused", async () => {
    const bad = await w.runner.create({ ...breaking(), apis: ["nope-api"] }, COMPANY);
    expect(bad.ok).toBe(false);
    expect(w.ledger.changesetsInStates(["proposed", "running"]).length).toBe(0);
    expect(w.ledger.listEvents({ kind: "changeset_refused" }).length).toBe(1);
    expect((await w.runner.create({ ...breaking(), seq: 1 }, COMPANY)).ok).toBe(false); // strict: no order argument
    expect((await w.runner.create(breaking(), { ...COMPANY, customerDriven: true })).ok).toBe(false);
    w.cfg = { ...w.cfg, enabled: false };
    expect((await w.runner.create(breaking(), COMPANY)).ok).toBe(false);
    expect(w.ledger.changesetsInStates(["proposed"]).length).toBe(0);
  });
  test("a title the card check refuses falls back to a plain one; the card still exists", async () => {
    const r = await w.runner.create(breaking({ title: "fix src/app/price_field.ts now" }), COMPANY);
    expect(r.ok).toBe(true);
    expect(w.ledger.listOpenDecisions().length).toBe(1);
  });
});

describe("6.2.4 approval", () => {
  test("a typed answer is refused; a tap moves proposed to running once; two taps make one move", async () => {
    await w.runner.create(breaking(), COMPANY);
    const ref = approvalRef(cs());
    const dec = openEngineDecision(w.ledger, "changeset", ref)!;
    answerEngineDecision(w.decisions, w.ledger.decisionById(dec.id)!, "yes please");
    await sleep(30);
    expect(cs().state).toBe("proposed");
    await answer("changeset", ref, "approve");
    expect(cs()).toMatchObject({ state: "running", approvedBy: "operator", approvedRef: ref });
    answerEngineDecision(w.decisions, w.ledger.decisionById(dec.id)!, "Approve and start");
    await sleep(30);
    expect(w.ledger.listEvents({ kind: "changeset_approved" }).length).toBe(1);
  });
  test("a stale hash is refused", async () => {
    await w.runner.create(breaking(), COMPANY);
    const dec = openEngineDecision(w.ledger, "changeset", approvalRef(cs()))!;
    // a card of another hash: forge the marker
    expect(dec.orderId).toBe(`engine:changeset:${approvalRef(cs())}`);
    const forged = { ...w.ledger.decisionById(dec.id)!, orderId: `engine:changeset:1:${"0".repeat(12)}` };
    answerEngineDecision(w.decisions, forged, "Approve and start");
    await sleep(30);
    expect(cs().state).toBe("proposed");
  });
  test("a re-check that fails supersedes the change-set with the reason, and the dispatcher gets one line", async () => {
    await w.runner.create(breaking(), COMPANY);
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app"); // the consumer left the graph
    w.said.length = 0;
    await answer("changeset", approvalRef(cs()), "approve");
    expect(cs().state).toBe("superseded");
    expect(cs().outcome).toBeTruthy();
    expect(w.said.length).toBe(1);
  });
  test("review: the legs of a rejected, expired or superseded change-set are cancelled, not left held", async () => {
    const allCancelled = (id: number) => legs(id).every((l) => l.state === "cancelled");
    await w.runner.create(breaking(), COMPANY);
    await w.runner.create(breaking({ title: "rename price to cost" }), COMPANY); // supersedes 1 at create
    expect(cs(1).state).toBe("superseded");
    expect(allCancelled(1)).toBe(true);
    await answer("changeset", approvalRef(cs(2)), "reject");
    expect(cs(2).state).toBe("rejected");
    expect(allCancelled(2)).toBe(true);
    w.cfg = { ...w.cfg, proposalTtlMs: 1000 };
    await w.runner.create(breaking({ title: "third try" }), COMPANY);
    w.clock.t += 5000;
    await ticks();
    expect(cs(3).state).toBe("expired");
    expect(allCancelled(3)).toBe(true);
    w.cfg = { ...w.cfg, proposalTtlMs: 0 };
    await w.runner.create(breaking({ title: "fourth try" }), COMPANY);
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    await answer("changeset", approvalRef(cs(4)), "approve");
    expect(cs(4).state).toBe("superseded");
    expect(allCancelled(4)).toBe(true);
  });
  test("a re-check that changes the plan supersedes it", async () => {
    await w.runner.create(breaking(), COMPANY);
    w.accepted = w.accepted.map((a) => (a.project === "shop-web" ? { ...a, hash: "h-web-2" } : a));
    await answer("changeset", approvalRef(cs()), "approve");
    expect(cs().state).toBe("superseded");
  });
  test("reject ends it rejected; the TTL expires a proposal; a TTL of 0 never does", async () => {
    await w.runner.create(breaking(), COMPANY);
    await answer("changeset", approvalRef(cs()), "reject");
    expect(cs().state).toBe("rejected");
    w.cfg = { ...w.cfg, proposalTtlMs: 1000 };
    await w.runner.create(breaking({ title: "second try" }), COMPANY);
    await ticks();
    expect(cs(2).state).toBe("proposed");
    w.clock.t += 5000;
    await ticks();
    expect(cs(2).state).toBe("expired");
    expect(w.ledger.listOpenDecisions().length).toBe(0);
    w.cfg = { ...w.cfg, proposalTtlMs: 0 };
    await w.runner.create(breaking({ title: "third try" }), COMPANY);
    w.clock.t += 10 ** 10;
    await ticks();
    expect(cs(3).state).toBe("proposed");
  });
  test("a proposed change-set whose card is missing gets it on the next tick, never a second", async () => {
    await w.runner.create(breaking(), COMPANY);
    const dec = openEngineDecision(w.ledger, "changeset", approvalRef(cs()))!;
    w.ledger.supersedeDecision(dec.id, "lost");
    await ticks();
    await ticks();
    expect(w.ledger.listOpenDecisions().length).toBe(1);
  });
});

describe("6.2.5 the leg hold and 6.2.13 crash safety", () => {
  test("at approval only the seq 1 leg is queued, with the leg's fields", async () => {
    await createAndApprove();
    await ticks();
    expect(state("expand")).toBe("queued");
    expect(["consumer:shop-web", "consumer:shop-app", "contract"].map((k) => state(k))).toEqual(["held", "held", "held"]);
    expect(w.submits.length).toBe(1);
    expect(w.submits[0]).toMatchObject({ project: "shop", brief: TASK, workClass: "background", engineSize: "standard", changesetLegId: L("expand").id, cause: { msgId: 5, threadId: 9 } });
    expect(w.ledger.openTodoForLeg(L("expand").id)?.id).toBe(L("expand").todoId);
  });
  test("two ticks at once make one todo", async () => {
    await createAndApprove();
    await Promise.all([w.runner.tick(), w.runner.tick(), w.runner.tick()]);
    expect(w.ledger.todoById(L("expand").todoId!)).toBeDefined();
    expect(w.ledger.legsOf(1).filter((l) => l.todoId !== undefined).length).toBe(1);
    expect(w.submits.length).toBe(1);
  });
  test("a crash between the submit and the leg update: the open todo is found and recorded, no second submit", async () => {
    const r = await w.runner.create(breaking(), COMPANY);
    expect(r.ok).toBe(true);
    // approved, and the submit happened (the todo exists), but the leg was never updated
    w.ledger.transitionChangeset(1, ["proposed"], "running", { approvedBy: "operator" }, T0);
    w.ledger.addTodo({ project: "shop", folder: w.folders.shop!, brief: TASK, workClass: "background", createdBy: "company", changesetLegId: L("expand").id }, T0);
    w.submits.length = 0;
    await ticks();
    expect(w.submits).toEqual([]);
    expect(state("expand")).toBe("queued");
    expect(L("expand").todoId).toBe(w.ledger.openTodoForLeg(L("expand").id)!.id);
  });
  test("ticking again with nothing changed adds no todo, no card and no decision", async () => {
    await createAndApprove();
    await ticks(4);
    const before = JSON.stringify([legs().map((l) => [l.key, l.state]), w.submits.length, w.ledger.listOpenDecisions().length]);
    await ticks(4);
    expect(JSON.stringify([legs().map((l) => [l.key, l.state]), w.submits.length, w.ledger.listOpenDecisions().length])).toBe(before);
  });
  test("a consumer waits until the expand leg is live in every target environment, then is queued once", async () => {
    await createAndApprove();
    await ticks(2);
    const head = endLeg("expand");
    await ticks(6);
    expect(state("expand")).toBe("ready");
    expect(w.submits.length).toBe(1);
    setLive("shop", head, ["staging"]); // only one of two environments
    await ticks(2);
    expect(state("expand")).toBe("ready");
    expect(state("consumer:shop-web")).toBe("held");
    setLive("shop", head);
    await ticks(2);
    expect(state("expand")).toBe("live");
    await ticks(2);
    expect(["consumer:shop-web", "consumer:shop-app"].map((k) => state(k))).toEqual(["queued", "queued"]);
    expect(w.submits.length).toBe(3);
    await ticks(3);
    expect(w.submits.length).toBe(3);
  });
});

describe("6.2.6 / 6.2.8 leg states from todo facts, live, done", () => {
  test("running, ready for a provider-side leg goes through the gate; no_change_needed is live", async () => {
    await createAndApprove();
    await ticks(2);
    w.ledger.updateTodo(L("expand").todoId!, { status: "running" });
    await ticks();
    expect(state("expand")).toBe("running");
    w.ledger.updateTodo(L("expand").todoId!, { status: "awaiting-acceptance" });
    await ticks();
    expect(state("expand")).toBe("running");
    endLeg("expand");
    await ticks();
    expect(["checking", "ready"]).toContain(state("expand"));
    await ticks(2);
    expect(state("expand")).toBe("ready");
    expect(L("expand").gate).toBeDefined();
  });
  test("the whole chain ends done: handoff files are gone and one result line is sent", async () => {
    await createAndApprove();
    const head = await liveLeg("expand", "shop");
    expect(state("expand")).toBe("live");
    await ticks(2);
    const web = endLeg("consumer:shop-web");
    endLeg("consumer:shop-app");
    await ticks(3);
    setLive("shop-web", web);
    // the app: source confirm -> a confirm decision per environment
    await ticks(3);
    for (const env of ["staging", "prod"]) await answer("changeset-leg", legDecisionRef(1, "consumer:shop-app", "confirm", env as Environment), "live");
    await ticks(4);
    expect(["consumer:shop-web", "consumer:shop-app"].map((k) => state(k))).toEqual(["live", "live"]);
    await ticks(2);
    expect(state("contract")).toBe("queued");
    const contract = endLeg("contract");
    await ticks(6);
    // shop-app is an app whose live version Neo cannot see: the gap is one coverage decision
    await answer("changeset-leg", legDecisionRef(1, "contract", "coverage"), "confirmAll");
    await ticks(3);
    setLive("shop", contract);
    await ticks(3);
    expect(head).toBeTruthy();
    expect(cs().state).toBe("done");
    expect(legs().every((l) => l.state === "live")).toBe(true);
    expect(w.said.filter((s) => s.priority === "result").length).toBe(1);
    for (const l of legs()) if (l.handoffPath) expect(existsSync(join(l.folder, l.handoffPath))).toBe(false);
  }, 30_000); // Four real Git commits, two environments and the full gate sequence.
});

describe("6.2.9 a failed leg: one decision, downstream paused, retry, skip, keep both", () => {
  async function failExpand(): Promise<void> {
    await createAndApprove();
    await ticks(2);
    endLeg("expand", { verdict: "failed" });
    await ticks(6);
  }
  test("the failed leg pauses only what depends on it and raises exactly one decision; the change-set needs the operator", async () => {
    await failExpand();
    expect(state("expand")).toBe("failed");
    expect(["consumer:shop-web", "consumer:shop-app", "contract"].map((k) => state(k))).toEqual(["paused", "paused", "paused"]);
    await ticks(3);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId?.startsWith("engine:changeset-leg:")).length).toBe(1);
    expect(cs().state).toBe("needs_operator");
    const dec = openEngineDecision(w.ledger, "changeset-leg", legDecisionRef(1, "expand", "failed"))!;
    expect(dec.spec!.questions[0]!.optionIds).toEqual(["retry", "cancel", "keep"]);
  });
  test("Retry runs the same todo again, returns paused legs to held, and the change-set runs again", async () => {
    await failExpand();
    await ticks();
    const todoId = L("expand").todoId;
    await answer("changeset-leg", legDecisionRef(1, "expand", "failed"), "retry");
    expect(state("expand")).toBe("queued");
    expect(L("expand").todoId).toBe(todoId);
    expect(w.ledger.todoById(todoId!)!.status).toBe("queued");
    await ticks(3);
    expect(["consumer:shop-web", "consumer:shop-app", "contract"].map((k) => state(k))).toEqual(["held", "held", "held"]);
    expect(cs().state).toBe("running");
    expect(w.ledger.listEvents({ kind: "changeset_decision" }).length).toBe(1);
  });
  test("a cancelled todo gets one new todo on Retry", async () => {
    await failExpand();
    await ticks();
    w.ledger.updateTodo(L("expand").todoId!, { status: "cancelled" });
    const r = await w.runner.retryLeg(1, "expand", "neo");
    expect(r.ok).toBe(true);
    expect(w.submits.length).toBe(2);
    expect(w.ledger.openTodoForLeg(L("expand").id)).toBeDefined();
    expect(state("expand")).toBe("queued");
  });
  test("Decide later closes the card and leaves the legs paused; the card does not come back on its own", async () => {
    await failExpand();
    await ticks();
    await answer("changeset-leg", legDecisionRef(1, "expand", "failed"), "keep");
    await ticks(3);
    expect(openEngineDecision(w.ledger, "changeset-leg", legDecisionRef(1, "expand", "failed"))).toBeUndefined();
    expect(["consumer:shop-web", "contract"].map((k) => state(k))).toEqual(["paused", "paused"]);
    expect(cs().state).toBe("running");
  });
  test("Decide later asks again only after notLiveNoticeHours, and never when that is 0", async () => {
    await failExpand();
    await ticks();
    const ref = legDecisionRef(1, "expand", "failed");
    await answer("changeset-leg", ref, "keep");
    w.clock.t += 49 * 3_600_000;
    await ticks(2);
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeDefined();
    await answer("changeset-leg", ref, "keep");
    w.cfg = { ...w.cfg, notLiveNoticeHours: 0 };
    w.clock.t += 500 * 3_600_000;
    await ticks(2);
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeUndefined();
  });
  test("Cancel from the card ends the change-set", async () => {
    await failExpand();
    await ticks();
    await answer("changeset-leg", legDecisionRef(1, "expand", "failed"), "cancel");
    expect(cs().state).toBe("cancelled");
    expect(["consumer:shop-web", "consumer:shop-app", "contract"].map((k) => state(k))).toEqual(["cancelled", "cancelled", "cancelled"]);
  });
  test("Finish without it appears only for an additive consumer leg and skips it; Keep both forms only for the contract leg and ends done", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    const id = await createAndApprove(additive());
    const head = await liveLeg("provider", "shop", id);
    expect(head).toBeTruthy();
    await ticks(2);
    endLeg("consumer:shop-web", { id, verdict: "failed" });
    await ticks(3);
    const ref = legDecisionRef(id, "consumer:shop-web", "failed");
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)!.spec!.questions[0]!.optionIds).toEqual(["retry", "skip", "cancel", "keep"]);
    await answer("changeset-leg", ref, "skip");
    expect(state("consumer:shop-web", id)).toBe("skipped");
    await ticks(2);
    expect(cs(id).state).toBe("done");
  });
  test("the contract leg offers Keep both forms, which skips it and ends the change-set done", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    for (const k of ["consumer:shop-web", "consumer:shop-app"]) w.ledger.transitionLeg(L(k).id, ["queued"], "skipped", {}, T0);
    await ticks(3);
    expect(state("contract")).toBe("queued");
    endLeg("contract", { verdict: "failed" });
    await ticks(6);
    const ref = legDecisionRef(1, "contract", "failed");
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)!.spec!.questions[0]!.optionIds).toEqual(["retry", "keepBoth", "cancel", "keep"]);
    await answer("changeset-leg", ref, "keepBoth");
    expect(state("contract")).toBe("skipped");
    await ticks(2);
    expect(cs().state).toBe("done");
  });
});

describe("6.2.10 confirm decisions", () => {
  async function appReady(): Promise<void> {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-web");
    const id = await createAndApprove({ ...breaking(), legs: [leg("shop", "expand"), leg("shop-app", "consumer"), leg("shop", "contract")] });
    await liveLeg("expand", "shop", id);
    await ticks(2);
    endLeg("consumer:shop-app", { id });
    await ticks(3);
  }
  test("a ready leg with the source confirm raises one confirm decision per environment; Not yet records nothing; It is live records for that leg and environment only", async () => {
    await appReady();
    expect(state("consumer:shop-app")).toBe("ready");
    const open = w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":confirm:"));
    expect(open.map((d) => d.orderId).sort()).toEqual([
      `engine:changeset-leg:${legDecisionRef(1, "consumer:shop-app", "confirm", "prod")}`,
      `engine:changeset-leg:${legDecisionRef(1, "consumer:shop-app", "confirm", "staging")}`,
    ]);
    await ticks(3);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":confirm:")).length).toBe(2);
    await answer("changeset-leg", legDecisionRef(1, "consumer:shop-app", "confirm", "staging"), "keep");
    await ticks(2);
    expect((L("consumer:shop-app").live ?? []).filter((f) => f.state === "live" && f.source === "confirm").length).toBe(0);
    await answer("changeset-leg", legDecisionRef(1, "consumer:shop-app", "confirm", "prod"), "live");
    await ticks(2);
    const fact = L("consumer:shop-app").live!.find((f) => f.env === "prod")!;
    expect(fact).toMatchObject({ source: "confirm", state: "live", by: "operator" });
    expect(L("consumer:shop-app").live!.find((f) => f.env === "staging")!.state).not.toBe("live");
    expect(state("consumer:shop-app")).toBe("ready");
    expect(w.ledger.listEvents({ kind: "changeset_live_confirmed" }).length).toBe(1);
  });
});

describe("6.2.11 regression watch", () => {
  test("a live leg whose environment now shows a commit without it moves to ready, dependents stay held, one regressed decision", async () => {
    await createAndApprove();
    const head = await liveLeg("expand", "shop");
    await ticks(2);
    expect(state("expand")).toBe("live");
    // a rollback: prod shows the old commit
    const old = git(w.folders.shop!, "rev-parse", `${head}~1`);
    setLive("shop", old, ["prod"]);
    await ticks(2);
    expect(state("expand")).toBe("ready");
    const ref = legDecisionRef(1, "expand", "regressed", "prod");
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeDefined();
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)!.spec!.questions[0]!.optionIds).toEqual(["keep", "cancel"]);
    // the consumers were already queued: they go on; the contract leg stays held
    expect(["consumer:shop-web", "consumer:shop-app", "contract"].map((k) => state(k))).toEqual(["queued", "queued", "held"]);
    expect(cs().state).toBe("needs_operator");
    await ticks(3);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":regressed:")).length).toBe(1);
  });
});

describe("6.2.12 cancel", () => {
  test("no leg starts; queued todos are cancelled; a running one ends normally; ready and live legs are untouched; one result line", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    expect(["consumer:shop-web", "consumer:shop-app"].map((k) => state(k))).toEqual(["queued", "queued"]);
    w.ledger.updateTodo(L("consumer:shop-web").todoId!, { status: "running" });
    await ticks();
    expect(state("consumer:shop-web")).toBe("running");
    w.said.length = 0;
    const r = w.runner.cancel(1, "neo");
    expect(r.ok).toBe(true);
    expect(cs().state).toBe("cancelled");
    expect(state("expand")).toBe("live");
    expect(state("consumer:shop-web")).toBe("running");
    expect(state("consumer:shop-app")).toBe("cancelled");
    expect(w.ledger.todoById(L("consumer:shop-app").todoId!)!.status).toBe("cancelled");
    expect(w.ledger.todoById(L("consumer:shop-web").todoId!)!.status).toBe("running");
    expect(state("contract")).toBe("cancelled");
    expect(w.said.filter((s) => s.priority === "result").length).toBe(1);
    const submits = w.submits.length;
    await ticks(3);
    expect(w.submits.length).toBe(submits);
    expect(w.runner.cancel(1, "neo").ok).toBe(false);
    expect(w.ledger.listOpenDecisions().length).toBe(0);
  });
  test("a proposed change-set can be cancelled and its card closes", async () => {
    await w.runner.create(breaking(), COMPANY);
    expect(w.runner.cancel(1, "company").ok).toBe(true);
    expect(w.ledger.listOpenDecisions().length).toBe(0);
    expect(cs().state).toBe("cancelled");
  });
});

describe("6.3.3 handoff files", () => {
  test("a consumer leg gets a file under .neo/handoffs, excluded from git; the ledger keeps the text; it is removed when the change-set ends", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    const web = L("consumer:shop-web");
    expect(web.handoffPath).toBe(".neo/handoffs/cs-1-consumer-shop-web.md");
    const file = join(web.folder, web.handoffPath!);
    expect(readFileSync(file, "utf8")).toContain("cs-1");
    expect(web.handoff).toContain("Handoff: change-set cs-1");
    expect(git(web.folder, "status", "--porcelain")).toBe("");
    expect(w.ledger.listEvents({ kind: "handoff_written" }).length).toBe(2);
    w.runner.cancel(1, "neo");
    expect(existsSync(file)).toBe(false);
    expect(L("consumer:shop-web").handoff).toContain("Handoff");
  });
  test("when the file cannot be written the brief carries the text and one handoff_failed event is recorded", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    const outside = mkdtempSync(join(tmpdir(), "neo-out-"));
    symlinkSync(outside, join(w.folders["shop-web"]!, ".neo")); // a .neo that leaves the project folder is refused
    await createAndApprove(breakingWeb());
    await liveLeg("expand", "shop");
    await ticks(2);
    expect(w.ledger.listEvents({ kind: "handoff_failed" }).length).toBe(1);
    const sent = w.submits.find((p) => p.project === "shop-web")!;
    expect(sent.brief).toContain(TASK);
    expect(sent.brief).toContain("Handoff: change-set cs-1");
    expect(L("consumer:shop-web").handoffPath).toBeUndefined();
    expect(existsSync(join(outside, "handoffs"))).toBe(false);
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("6.4.7 the contract leg's gate", () => {
  async function toContractGate(req: unknown = breaking(), afterExpand: () => void = () => undefined): Promise<void> {
    await createAndApprove(req);
    await liveLeg("expand", "shop");
    afterExpand();
    await ticks(2);
    for (const l of legs().filter((x) => x.role === "consumer")) w.ledger.transitionLeg(l.id, ["queued"], "live", { liveAt: T0 }, T0);
    await ticks(3);
    expect(state("contract")).toBe("queued");
    endLeg("contract");
    await ticks(6);
  }
  test("a pass, a confirmation or not_applicable for every (consumer, environment) makes it ready; a fail makes it failed", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    w.targets["shop-web:staging"] = undefined as never;
    delete w.targets["shop-web:staging"];
    const web = commit(w.folders["shop-web"]!, "w.txt", "w");
    setLive("shop-web", web, ["prod"]);
    // shop-web has a prod target only: staging is not applicable
    await toContractGate(breakingWeb());
    await ticks(3);
    expect(w.cells.map((c) => [c.consumer, c.env, c.sha])).toContainEqual(["shop-web", "prod", web]);
    expect(w.cells.some((c) => c.env === "staging" && c.consumer === "shop-web")).toBe(false);
    expect(L("contract").gate!.cells.find((c) => c.env === "staging")!.result).toBe("not_applicable");
    expect(state("contract")).toBe("ready");
  });
  test("a failing cell fails the leg with the cell named", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await toContractGate(breakingWeb(), () => { w.cellResult["shop-web"] = "fail"; });
    await ticks(3);
    expect(state("contract")).toBe("failed");
    expect(L("contract").reason).toContain("shop-web");
  });
  test("any gap opens one coverage decision listing them; Confirm all listed opens the gate; a consumer added later is covered", async () => {
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await toContractGate();
    await ticks(3);
    // shop-app is an app: its live version is unknown -> a gap
    expect(state("contract")).toBe("checking");
    const ref = legDecisionRef(1, "contract", "coverage");
    const dec = openEngineDecision(w.ledger, "changeset-leg", ref)!;
    expect(dec.spec!.questions[0]!.optionIds).toEqual(["confirmAll", "keepBoth", "keep"]);
    expect(dec.spec!.context ?? dec.question).toBeTruthy();
    await ticks(3);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId === `engine:changeset-leg:${ref}`).length).toBe(1);
    await answer("changeset-leg", ref, "confirmAll");
    await ticks(2);
    expect(state("contract")).toBe("ready");
    expect(L("contract").gate!.confirmed.length).toBeGreaterThan(0);
  });
  test("evaluateGate: a pass or not_applicable passes, a fail wins over a confirmation", () => {
    const rec = { cells: [{ consumer: "a", env: "prod" as const, result: "fail" as const }], confirmed: [{ consumer: "a", env: "prod" as const, by: "o", ref: "r", at: 1 }] };
    expect(evaluateGate("contract", rec).state).toBe("fail");
    expect(evaluateGate("expand", { cells: [{ consumer: "a", env: "prod", result: "unavailable" }], confirmed: [] }).state).toBe("pass");
    expect(evaluateGate("contract", { cells: [{ consumer: "a", env: "prod", result: "unchecked" }], confirmed: [] }).state).toBe("coverage");
  });
  test("maxCellsPerRun counts per gate: the rest are unavailable (matrix limit reached)", async () => {
    w.contracts = { ...w.contracts, matrix: { ...w.contracts.matrix, maxCellsPerRun: 1 } };
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(6);
    const cellsOf = L("expand").gate!.cells;
    expect(w.cells.length).toBe(1);
    expect(cellsOf.filter((c) => c.reason === "matrix limit reached").length).toBe(1);
    expect(state("expand")).toBe("ready"); // unchecked and unavailable never block a provider leg
  });
  test("review: matrix.enabled false runs no cell in the gate", async () => {
    w.contracts = { ...w.contracts, matrix: { ...w.contracts.matrix, enabled: false } };
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(6);
    expect(w.cells.length).toBe(0);
    expect(L("expand").gate!.cells).toEqual([]);
    expect(state("expand")).toBe("ready");
  });
  test("a provider leg whose consumer fails its cell fails", async () => {
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    w.cellResult["shop-web"] = "fail";
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(6);
    expect(state("expand")).toBe("failed");
    expect(L("expand").reason).toContain("fails its contract checks");
  });
});

describe("6.5.3 the run-time split", () => {
  test("two unordered legs that change different files raise no split decision", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    endLeg("consumer:shop-web", { file: "a.txt", text: "a" });
    endLeg("consumer:shop-app", { file: "b.txt", text: "b" });
    await ticks(4);
    expect(["consumer:shop-web", "consumer:shop-app"].map((k) => state(k))).toEqual(["ready", "ready"]);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":split")).length).toBe(0);
    expect(state("contract")).toBe("held");
  });
  test("two unordered legs whose commits change one real file pause the dependents and open one split decision; Keep going resumes", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    const shared = join(w.root, "shared-dir");
    mkdirSync(shared);
    writeFileSync(join(shared, "file.txt"), "0");
    symlinkSync(shared, join(w.folders["shop-web"]!, "shared"));
    symlinkSync(shared, join(w.folders["shop-app"]!, "shared"));
    git(w.folders["shop-web"]!, "add", "-A"); git(w.folders["shop-web"]!, "commit", "-q", "-m", "link");
    git(w.folders["shop-app"]!, "add", "-A"); git(w.folders["shop-app"]!, "commit", "-q", "-m", "link");
    // each leg's commit touches a different path in its repo that resolves to one real file
    const webBase = git(w.folders["shop-web"]!, "rev-parse", "HEAD");
    const appBase = git(w.folders["shop-app"]!, "rev-parse", "HEAD");
    symlinkSync(join(shared, "file.txt"), join(w.folders["shop-web"]!, "a.txt"));
    symlinkSync(join(shared, "file.txt"), join(w.folders["shop-app"]!, "b.txt"));
    const webHead = commitAll(w.folders["shop-web"]!);
    const appHead = commitAll(w.folders["shop-app"]!);
    endLegWith("consumer:shop-web", webBase, webHead);
    endLegWith("consumer:shop-app", appBase, appHead);
    await ticks(3);
    const open = w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":split"));
    expect(open.length).toBe(1);
    expect(state("contract")).toBe("paused");
    expect(cs().state).toBe("needs_operator");
    await ticks(3);
    expect(w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":split")).length).toBe(1);
    expect(state("contract")).toBe("paused");
    await answer("changeset-leg", legDecisionRef(1, "consumer:shop-web", "split"), "continue");
    await ticks(2);
    expect(state("contract")).toBe("held");
  });
});

function commitAll(folder: string): string {
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "work");
  return git(folder, "rev-parse", "HEAD");
}
function endLegWith(key: string, base: string, head: string): void {
  const l = L(key);
  const todo = w.ledger.openTodoForLeg(l.id) ?? w.ledger.todoById(l.todoId!)!;
  const oid = `o-${l.id}-${++seq}`;
  w.ledger.recordOrder({ id: oid, source: "neo", folder: l.folder, task: "t", chatId: -2, createdAt: T0 });
  w.ledger.setOrderStart(oid, { todoId: todo.id, baseSha: base });
  w.ledger.recordOutcome(oid, "done", "s", T0);
  w.ledger.setOrderEnd(oid, { verdict: "ready", headSha: head });
  w.ledger.updateTodo(todo.id, { status: "done", orderId: oid });
}

describe("5.9 ready legs and deploy proposals", () => {
  beforeEach(() => {
    rmSync(w.root, { recursive: true, force: true });
    w = build({ withDeploy: true });
    for (const e of ["staging", "prod"]) w.targets[`shop:${e}`] = { project: "shop", env: e as Environment, owner: "neo", fromBranch: "main" };
  });
  test("a ready owner:neo leg on its fromBranch gets one proposal per environment, in order, with the engine caller", async () => {
    await createAndApprove();
    await ticks(2);
    const head = endLeg("expand");
    await ticks(6);
    expect(w.proposals.map((p) => p.p.env)).toEqual(["staging"]);
    expect(w.proposals[0]!.c).toEqual({ kind: "engine", by: "changeset:1" });
    expect(w.proposals[0]!.p).toMatchObject({ project: "shop", ref: "ready", cause: { todoId: L("expand").todoId, thread: "9" } });
    await ticks(3);
    expect(w.proposals.length).toBe(1);
    setLive("shop", head, ["staging"]);
    w.ledger.setMeta("deploy-live:shop:staging", { sha: head, at: T0 }, T0);
    await ticks(3);
    expect(w.proposals.map((p) => p.p.env)).toEqual(["staging", "prod"]);
  });
  test("a refusal is recorded and tried again only after proposeRetryMs", async () => {
    w.proposeReply.ok = false;
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(6);
    expect(w.proposals.length).toBe(1);
    expect(L("expand").proposals!.staging!.refusal).toBe("no image yet");
    await ticks(2);
    expect(w.proposals.length).toBe(1);
    w.clock.t += w.cfg.proposeRetryMs + 1;
    w.proposeReply.ok = true;
    await ticks(2);
    expect(w.proposals.length).toBe(2);
  });
  test("a leg whose commit is not on fromBranch is not proposed", async () => {
    await createAndApprove();
    await ticks(2);
    git(w.folders.shop!, "checkout", "-q", "-b", "work");
    endLeg("expand");
    await ticks(6);
    expect(w.proposals).toEqual([]);
  });
  test("changesets.proposeDeploys off proposes nothing", async () => {
    w.cfg = { ...w.cfg, proposeDeploys: false };
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(6);
    expect(w.proposals).toEqual([]);
  });
});

describe("5.9 the not-live notice", () => {
  test("after notLiveNoticeHours a changeset_not_live item is raised once and resolved when the leg is live", async () => {
    await createAndApprove();
    await ticks(2);
    const head = endLeg("expand");
    await ticks(6);
    w.clock.t += 49 * 3_600_000;
    await ticks(3);
    const rows = w.ledger.attentionRows("shop", "changeset").filter((r) => r.kind === "changeset_not_live");
    expect(rows.map((r) => r.facts?.env).sort()).toEqual(["prod", "staging"]); // one per environment, raised once
    expect(rows.every((r) => r.resolvedAt === undefined)).toBe(true);
    expect(rows[0]!.facts).toMatchObject({ project: "shop" });
    setLive("shop", head);
    await ticks(3);
    expect(w.ledger.attentionRows("shop", "changeset").filter((r) => r.kind === "changeset_not_live" && r.resolvedAt === undefined).length).toBe(0);
  });
});

describe("SEC.3 no write to a remote", () => {
  test("every git call of a whole run is a read, fetch, ls-remote or the exclude append; nothing pushes, merges, pulls, commits or tags", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(3);
    w.runner.cancel(1, "neo");
    const forbidden = ["push", "merge", "pull", "commit", "tag", "checkout", "reset", "rebase", "add", "gh"];
    const subs = new Set(w.gitCalls.map((a) => a[0] === "-C" ? a[2]! : a[0]!));
    for (const f of forbidden) expect(subs.has(f)).toBe(false);
    for (const s of subs) expect(["rev-parse", "remote", "cat-file", "show", "diff", "merge-base", "fetch", "ls-remote", "for-each-ref", "config", "branch", "symbolic-ref"]).toContain(s);
  });
});

describe("refs", () => {
  test("a leg ref round-trips, including keys with a colon", () => {
    for (const [why, env] of [["failed", undefined], ["coverage", undefined], ["split", undefined], ["confirm", "prod"], ["regressed", "staging"]] as const) {
      const ref = legDecisionRef(12, why === "coverage" ? "contract" : "consumer:shop-web", why, env);
      expect(parseLegRef(ref)).toMatchObject({ id: 12, why, ...(env ? { env } : {}) });
    }
    expect(parseLegRef("12:x:bogus")).toBeUndefined();
    expect(parseLegRef("12:x:confirm:mars")).toBeUndefined();
  });
});

describe("the compat dep for the deploy runner (spec 7.8)", () => {
  const frozen = (covers: boolean) => ({ kind: "frozen" as const, hash: "ph", policy: { groups: { contract: covers ? [{ side: "consumer" }] : [{ side: "provider" }] } } }) as never;
  function dep(opts: { covers?: boolean; enabled?: boolean } = {}) {
    const runs: unknown[] = [];
    const registry = { graph: () => buildGraph(w.accepted, { projectExists: () => true }), target: (p: string, e: Environment) => w.targets[`${p}:${e}`] as DeployTarget | undefined, targets: (p: string) => Object.entries(w.targets).filter(([k]) => k.startsWith(`${p}:`)).map(([, v]) => v as DeployTarget) };
    const c = createDeployCompat({
      ledger: w.ledger, registry, git: createGitRead({ timeoutMs: 10_000 }), catalogEnabled: () => opts.enabled ?? true, contracts: () => w.contracts,
      hub: { freezeAt: () => frozen(opts.covers ?? true), verifyCell: async (i) => { runs.push(i); return { result: "pass", reason: "ok", cached: false }; } },
    });
    return { c, runs };
  }
  test("enabled needs the catalogue, the matrix and onProposal; retryMs is the matrix retry", () => {
    expect(dep().c.enabled()).toBe(true);
    expect(dep({ enabled: false }).c.enabled()).toBe(false);
    w.contracts = { ...w.contracts, matrix: { ...w.contracts.matrix, onProposal: false } };
    expect(dep().c.enabled()).toBe(false);
    expect(dep().c.retryMs()).toBe(w.contracts.matrix.unavailableRetryMs);
  });
  test("as a provider: a changed contract file gives a cell per consumer with a live commit, keyed by the contract hash and the policy hash", async () => {
    const live = git(w.folders.shop!, "rev-parse", "HEAD");
    const next = commit(w.folders.shop!, "openapi.yaml", "v2\n");
    const web = git(w.folders["shop-web"]!, "rev-parse", "HEAD");
    setLive("shop-web", web, ["prod"]);
    const { c, runs } = dep();
    const cells = (await c.plan({ project: "shop", folder: w.folders.shop!, env: "prod", sha: next, liveSha: live }))!;
    expect(cells.length).toBe(1);
    expect(cells[0]).toMatchObject({ project: "shop-web", api: "shop-api", role: "provider", env: "prod", key: { consumer: "shop-web", consumerSha: web, api: "shop-api", policyHash: "ph" } });
    expect(cells[0]!.key!.contractHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await c.run(cells[0]!)).toMatchObject({ result: "pass" });
    expect(runs.length).toBe(1);
  });
  test("an unchanged contract file gives no cell; a consumer without consumer-side checks gets a cell without a key", async () => {
    const live = git(w.folders.shop!, "rev-parse", "HEAD");
    const same = commit(w.folders.shop!, "other.txt", "x");
    setLive("shop-web", git(w.folders["shop-web"]!, "rev-parse", "HEAD"), ["prod"]);
    expect(await dep().c.plan({ project: "shop", folder: w.folders.shop!, env: "prod", sha: same, liveSha: live })).toEqual([]);
    const next = commit(w.folders.shop!, "openapi.yaml", "v3\n");
    const cells = (await dep({ covers: false }).c.plan({ project: "shop", folder: w.folders.shop!, env: "prod", sha: next, liveSha: live }))!;
    expect(cells[0]!.key).toBeUndefined();
  });
  test("as a consumer: one cell against the provider's live contract; a run for a cell the memo lost is unavailable, never a pass", async () => {
    setLive("shop", git(w.folders.shop!, "rev-parse", "HEAD"), ["prod"]);
    const sha = git(w.folders["shop-web"]!, "rev-parse", "HEAD");
    const { c, runs } = dep();
    const cells = (await c.plan({ project: "shop-web", folder: w.folders["shop-web"]!, env: "prod", sha }))!;
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ project: "shop", role: "consumer", key: { consumer: "shop-web", consumerSha: sha } });
    expect(await dep().c.run(cells[0]!)).toMatchObject({ result: "unavailable" });
    expect(runs.length).toBe(0);
    expect(await c.run(cells[0]!)).toMatchObject({ result: "pass" });
  });
  test("a project without a catalogue entry has no cells", async () => {
    expect(await dep().c.plan({ project: "reports", folder: w.folders.reports!, env: "prod", sha: "a".repeat(40) })).toBeUndefined();
  });
});

describe("status", () => {
  test("lists open change-sets and gives one sheet with its legs", async () => {
    await w.runner.create(breaking(), COMPANY);
    const v = w.runner.status();
    expect(v.list.map((f) => f.id)).toEqual([1]);
    const one = w.runner.status(1);
    expect(one.sheet!.legs.length).toBe(4);
    expect(one.sheet!.affected).toBeUndefined();
    expect(one.legs!.length).toBe(4);
    expect(w.runner.status(99).list).toEqual([]);
  });
});

// ---- W6 final review findings ----

describe("review: a continuation keeps the leg's verdict source", () => {
  test("the leg reads the open continuation first, then the newest finished one; its verdict moves the leg", async () => {
    await createAndApprove();
    await ticks(2);
    const first = w.ledger.openTodoForLeg(L("expand").id)!;
    // a checkpoint handoff: a second todo carries the leg now; the first ended with no verdict of its own
    const second = w.ledger.addTodo({ project: "shop", folder: w.folders.shop!, brief: "continue", workClass: "background", createdBy: "company" }, T0);
    w.ledger.moveLegLink(first.id, second.id);
    w.ledger.updateTodo(first.id, { status: "done" });
    w.ledger.updateTodo(second.id, { status: "running" });
    await ticks(2);
    expect(state("expand")).toBe("running"); // not failed "no verdict": the continuation is the leg's todo
    const base = git(w.folders.shop!, "rev-parse", "HEAD");
    const head = commit(w.folders.shop!, "cont.txt", "x");
    w.ledger.recordOrder({ id: "o-cont", source: "neo", folder: w.folders.shop!, task: "t", chatId: -2, createdAt: T0 });
    w.ledger.setOrderStart("o-cont", { todoId: second.id, baseSha: base });
    w.ledger.recordOutcome("o-cont", "done", "s", T0);
    w.ledger.setOrderEnd("o-cont", { verdict: "ready", headSha: head });
    w.ledger.updateTodo(second.id, { status: "done", orderId: "o-cont" });
    await ticks(4);
    expect(["checking", "ready", "live"]).toContain(state("expand"));
    expect(L("expand").headSha).toBe(head);
  });
});

describe("review: the remote source reads the base branch, not the checked-out one", () => {
  test("a push of the checked-out dev branch is not live while origin/main lacks the commit", async () => {
    w.targets = {};
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    const shop = w.folders.shop!;
    const bare = join(w.root, "shop.git");
    git(w.root, "init", "-q", "--bare", bare);
    git(shop, "remote", "add", "origin", bare);
    git(shop, "push", "-q", "origin", "main");
    git(shop, "checkout", "-q", "-b", "dev");
    const id = await createAndApprove({ title: "add a field", kind: "additive", apis: ["shop-api"], envs: ["prod"], legs: [leg("shop", "provider"), leg("shop-web", "consumer")] });
    await ticks(2);
    endLeg("provider", { id });
    await ticks(6);
    git(shop, "push", "-q", "origin", "dev");
    await ticks(3);
    expect(L("provider", id).live?.find((f) => f.env === "prod")?.state).toBe("not_live");
    expect(state("provider", id)).not.toBe("live");
    expect(state("consumer:shop-web", id)).toBe("held");
  });
});

describe("review: a library or a confirm provider has a live commit", () => {
  const libEntry = () => [{ project: "lib", folder: "", hash: "h", acceptedAt: 1, entry: entry("lib", "library") }];
  test("a library provider is live at its newest release tag", async () => {
    const folder = w.folders.shop!;
    const first = git(folder, "rev-parse", "HEAD");
    git(folder, "tag", "v1");
    const second = commit(folder, "r.txt", "r");
    git(folder, "tag", "-a", "v2", "-m", "v2");
    const accepted = libEntry().map((a) => ({ ...a, folder }));
    const registry = { graph: () => buildGraph(accepted, { projectExists: () => true }), target: () => undefined, targets: () => [] };
    const r = await liveShaOf({ ledger: w.ledger, registry: registry as never, git: createGitRead({ timeoutMs: 5000 }) }, "lib", folder, "prod", "provider");
    expect(r).toEqual({ sha: second });
    expect(second).not.toBe(first);
  });
  test("a library with no tag is unknown; a confirm provider is live at its confirmed leg head", async () => {
    const folder = w.folders.shop!;
    const env = { ledger: w.ledger, registry: { graph: () => buildGraph(w.accepted, { projectExists: () => true }), target: () => undefined, targets: () => [] } as never, git: createGitRead({ timeoutMs: 5000 }) };
    // shop-app is an app: its source is confirm
    expect(await liveShaOf(env, "shop-app", w.folders["shop-app"]!, "prod", "provider")).toBe("unknown");
    w.accepted = w.accepted.filter((a) => a.project !== "shop-web");
    await createAndApprove(breaking({ legs: [leg("shop", "expand"), leg("shop-app", "consumer"), leg("shop", "contract")] }));
    const appLeg = L("consumer:shop-app");
    const head = commit(w.folders["shop-app"]!, "a.txt", "a");
    w.ledger.patchLeg(appLeg.id, appLeg.state, { headSha: head, live: [{ env: "prod", source: "confirm", state: "live", by: "operator", ref: "d1", at: T0 }] }, T0);
    expect(await liveShaOf(env, "shop-app", w.folders["shop-app"]!, "prod", "provider")).toEqual({ sha: head });
    expect(await liveShaOf(env, "shop-app", w.folders["shop-app"]!, "staging", "provider")).toBe("unknown");
    expect(await liveShaOf(env, "shop-app", w.folders["shop-app"]!, "prod")).toBe("unknown"); // as a consumer it stays a gap to confirm
    void folder;
  });
});

describe("review: a cancel while the handoff is built", () => {
  test("the cancelled change-set submits no consumer and leaves no open todo", async () => {
    const id = await createAndApprove();
    await ticks(2);
    const head = endLeg("expand", { id });
    await ticks(6);
    setLive("shop", head);
    w.submits.length = 0;
    w.gitHook = async (a) => { if (a[0] !== "diff") return false; w.runner.cancel(id, "neo"); return true; };
    await ticks(3);
    expect(cs(id).state).toBe("cancelled");
    expect(legs(id).filter((l) => ["queued", "running"].includes(l.state))).toEqual([]);
    expect(legs(id).map((l) => w.ledger.openTodoForLeg(l.id)?.id).filter((x) => x !== undefined)).toEqual([]);
    expect(w.submits.length).toBe(0);
  });
});

describe("review: a stale tap after Retry", () => {
  async function failContract(): Promise<string> {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    for (const k of ["consumer:shop-web", "consumer:shop-app"]) w.ledger.transitionLeg(L(k).id, ["queued"], "skipped", {}, T0);
    await ticks(3);
    endLeg("contract", { verdict: "failed" });
    await ticks(6);
    return legDecisionRef(1, "contract", "failed");
  }
  test("/changeset retry closes the failed card, and a late Keep both forms changes nothing", async () => {
    const ref = await failContract();
    const stale = openEngineDecision(w.ledger, "changeset-leg", ref)!;
    const label = stale.spec!.questions[0]!.options[stale.spec!.questions[0]!.optionIds!.indexOf("keepBoth")]!;
    const r = await w.runner.retryLeg(1, "contract", "web:1");
    expect(r.ok).toBe(true);
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeUndefined();
    // the row the user still sees on screen: the tap reaches the handler anyway
    answerEngineDecision(w.decisions, stale, label);
    await sleep(40);
    await w.runner.idle();
    expect(state("contract")).toBe("queued");
    expect(cs().state).not.toBe("done");
    expect(w.ledger.openTodoForLeg(L("contract").id)).toBeDefined();
  });
});

describe("review: Keep both forms names the removal commit that stays", () => {
  test("on a failed-gate card the reply holds the short sha, says to revert it, and one needs-you item is raised", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await createAndApprove(breakingWeb());
    await liveLeg("expand", "shop");
    await ticks(2);
    for (const l of legs().filter((x) => x.role === "consumer")) w.ledger.transitionLeg(l.id, ["queued"], "live", { liveAt: T0 }, T0);
    await ticks(3);
    const removal = endLeg("contract");
    w.cellResult["shop-web"] = "fail";
    await ticks(8);
    expect(state("contract")).toBe("failed");
    const ref = legDecisionRef(1, "contract", "failed");
    w.replies.length = 0;
    await answer("changeset-leg", ref, "keepBoth");
    expect(state("contract")).toBe("skipped");
    const reply = w.replies.join("\n");
    expect(reply).toContain(removal.slice(0, 7));
    expect(reply).toContain("Revert");
    expect(reply).not.toContain("nothing removed");
    const items = w.ledger.attentionRows("shop", "changeset").filter((r) => r.kind === "changeset_removal_kept" && r.resolvedAt === undefined);
    expect(items.length).toBe(1);
    expect(attentionClass("changeset_removal_kept")).toBe("needs_you");
  });
});

// ---------------------------------------------------------------------------------------------------------
// W6 review, second round (findings 9, 11, 14, 15, 17, 19, 22)

describe("review: a Retry that lands during fact gathering", () => {
  test("the stale todo fact does not undo it: the leg stays queued", async () => {
    const id = await createAndApprove({ title: "add a field", kind: "additive", apis: ["shop-api"], envs: ["prod"], legs: [leg("shop", "provider"), leg("shop-web", "consumer"), leg("shop-app", "consumer")] });
    await liveLeg("provider", "shop", id);
    await ticks(2);
    endLeg("consumer:shop-app", { id, verdict: "failed" });
    endLeg("consumer:shop-web", { id });
    await ticks(4);
    expect(state("consumer:shop-app", id)).toBe("failed");
    // The failed leg's facts are read first; retry while the next leg reads its actual probe fact.
    // Explicit probes no longer need an unrelated Git remote/branch discovery query.
    const readMeta = w.ledger.getMeta.bind(w.ledger);
    let fired = false;
    let retried: ReturnType<ChangesetRunnerWithIdle["retryLeg"]> | undefined;
    w.ledger.getMeta = (key) => {
      const fact = readMeta(key);
      if (!fired && key === "deploy:shop-web:prod") {
        fired = true;
        retried = w.runner.retryLeg(id, "consumer:shop-app", "web:1");
      }
      return fact;
    };
    try {
      await ticks(1);
      expect(fired).toBe(true);
      expect(await retried).toMatchObject({ ok: true });
      expect(state("consumer:shop-app", id)).toBe("queued");
      expect(w.ledger.todoById(L("consumer:shop-app", id).todoId!)!.status).toBe("queued");
    } finally { w.ledger.getMeta = readMeta; }
  });
});

describe("review: Keep going on an additive split", () => {
  test("no leg is paused, yet one tap is remembered and the card stays closed", async () => {
    const id = await createAndApprove({ title: "add a field", kind: "additive", apis: ["shop-api"], envs: ["prod"], legs: [leg("shop", "provider"), leg("shop-web", "consumer"), leg("shop-app", "consumer")] });
    await liveLeg("provider", "shop", id);
    await ticks(2);
    const shared = join(w.root, "shared-dir");
    mkdirSync(shared);
    writeFileSync(join(shared, "file.txt"), "0");
    const webBase = git(w.folders["shop-web"]!, "rev-parse", "HEAD");
    const appBase = git(w.folders["shop-app"]!, "rev-parse", "HEAD");
    symlinkSync(join(shared, "file.txt"), join(w.folders["shop-web"]!, "a.txt"));
    symlinkSync(join(shared, "file.txt"), join(w.folders["shop-app"]!, "b.txt"));
    const webHead = commitAll(w.folders["shop-web"]!);
    const appHead = commitAll(w.folders["shop-app"]!);
    endLegWith("consumer:shop-web", webBase, webHead);
    endLegWith("consumer:shop-app", appBase, appHead);
    await ticks(4);
    const open = () => w.ledger.listOpenDecisions().filter((d) => d.orderId?.includes(":split"));
    expect(open().length).toBe(1);
    expect(legs(id).some((l) => l.state === "paused")).toBe(false);
    const ref = open()[0]!.orderId!.replace("engine:changeset-leg:", "");
    await answer("changeset-leg", ref, "continue");
    await ticks(3);
    expect(open().length).toBe(0);
    await ticks(3);
    expect(open().length).toBe(0);
  });
});

describe("review: Wait on a coverage card", () => {
  test("the gate runs again when the wait ends, and a fixed check makes the leg ready", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    const id = await createAndApprove(breakingWeb());
    await liveLeg("expand", "shop", id);
    await liveLeg("consumer:shop-web", "shop-web", id);
    await ticks(2);
    w.cellResult["shop-web"] = "unavailable";
    endLeg("contract", { id });
    await ticks(6);
    const ref = legDecisionRef(id, "contract", "coverage");
    expect(state("contract", id)).toBe("checking");
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeDefined();
    await answer("changeset-leg", ref, "keep");
    w.cellResult["shop-web"] = "pass";
    const before = w.cells.length;
    w.clock.t += 49 * HOUR;
    await ticks(4);
    expect(w.cells.length).toBeGreaterThan(before);
    expect(state("contract", id)).toBe("ready");
  }, 30_000); // Real repositories and two rounds through the compatibility gate.
});

describe("review: a throwing hub never passes a leg gate", () => {
  test("the gate is left unset and tried again next tick; the leg reaches ready only when the hub answers", async () => {
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    w.cellResult["shop-web"] = "throw" as never;
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(8);
    expect(state("expand")).toBe("checking");
    expect(L("expand").gate).toBeFalsy();
    w.cellResult["shop-web"] = "pass";
    await ticks(4);
    expect(state("expand")).toBe("ready");
  });
});

describe("review: a cancel does not lose the result of a running leg", () => {
  test("a running leg records its head after the todo ends", async () => {
    await createAndApprove();
    await liveLeg("expand", "shop");
    await ticks(2);
    w.ledger.updateTodo(L("consumer:shop-web").todoId!, { status: "running" });
    await ticks();
    expect(state("consumer:shop-web")).toBe("running");
    w.runner.cancel(1, "neo");
    const head = endLeg("consumer:shop-web");
    await ticks(3);
    expect(L("consumer:shop-web").headSha).toBe(head);
    expect(state("consumer:shop-web")).toBe("ready");
    expect(cs().state).toBe("cancelled");
    expect(state("contract")).toBe("cancelled");
  });
  test("a checking leg of a cancelled change-set finishes its gate and leaves checking", async () => {
    setLive("shop-web", commit(w.folders["shop-web"]!, "w.txt", "w"));
    await createAndApprove();
    await ticks(2);
    endLeg("expand");
    await ticks(2);
    expect(state("expand")).toBe("checking");
    w.runner.cancel(1, "neo");
    await ticks(6);
    expect(state("expand")).toBe("ready");
  });
});

describe("review: a crash after the submit keeps the handoff record", () => {
  test("a throw on the move to queued still records the path and the text; a cancel then removes the file", async () => {
    await createAndApprove();
    const orig = w.ledger.transitionLeg;
    const webId = L("consumer:shop-web").id;
    let crashed = false;
    (w.ledger as { transitionLeg: unknown }).transitionLeg = (lid: number, from: string[], to: string, p: object, at: number) => {
      if (!crashed && lid === webId && to === "queued") { crashed = true; throw new Error("crash"); }
      return (orig as never as (...a: unknown[]) => boolean)(lid, from, to, p, at);
    };
    await liveLeg("expand", "shop");
    await ticks(2);
    (w.ledger as { transitionLeg: unknown }).transitionLeg = orig;
    await ticks(2);
    expect(crashed).toBe(true);
    const l = L("consumer:shop-web");
    expect(l.state).toBe("queued");
    expect(l.handoffPath).toBeTruthy();
    expect(l.handoff).toBeTruthy();
    expect(existsSync(join(l.folder, l.handoffPath!))).toBe(true);
    w.runner.cancel(1, "neo");
    expect(existsSync(join(l.folder, l.handoffPath!))).toBe(false);
  });
});

describe("review: confirm a ready leg by command", () => {
  test("a confirm-source leg turns live although Not yet hid its card for good", async () => {
    w.cfg = { ...w.cfg, notLiveNoticeHours: 0 };
    w.accepted = w.accepted.filter((a) => a.project !== "shop-web");
    const id = await createAndApprove({ ...breaking(), envs: ["prod"], legs: [leg("shop", "expand"), leg("shop-app", "consumer"), leg("shop", "contract")] });
    await liveLeg("expand", "shop", id);
    await ticks(2);
    endLeg("consumer:shop-app", { id });
    await ticks(3);
    const ref = legDecisionRef(id, "consumer:shop-app", "confirm", "prod");
    await answer("changeset-leg", ref, "keep");
    w.clock.t += 365 * 24 * HOUR;
    await ticks(3);
    expect(openEngineDecision(w.ledger, "changeset-leg", ref)).toBeUndefined();
    const r = await w.runner.confirmLeg(id, "consumer:shop-app", "prod", "web:1");
    expect(r.ok).toBe(true);
    await ticks(3);
    expect(state("consumer:shop-app", id)).toBe("live");
  });
  test("a probe-source leg that shows nothing live is confirmed by the operator and stays live", async () => {
    w.accepted = w.accepted.filter((a) => a.project !== "shop-app");
    const id = await createAndApprove({ ...breakingWeb(), envs: ["prod"] });
    await liveLeg("expand", "shop", id);
    await ticks(2);
    endLeg("consumer:shop-web", { id });
    await ticks(4);
    expect(state("consumer:shop-web", id)).toBe("ready");
    const r = await w.runner.confirmLeg(id, "consumer:shop-web", "prod", "web:1");
    expect(r.ok).toBe(true);
    await ticks(3);
    expect(state("consumer:shop-web", id)).toBe("live");
  });
  test("it refuses a leg that is not ready, an unknown environment and a change-set that ended", async () => {
    const id = await createAndApprove();
    expect((await w.runner.confirmLeg(id, "contract", "prod", "x")).ok).toBe(false);
    expect((await w.runner.confirmLeg(id, "expand", "dev", "x")).ok).toBe(false);
    expect((await w.runner.confirmLeg(id, "nope", "prod", "x")).ok).toBe(false);
    w.runner.cancel(id, "neo");
    expect((await w.runner.confirmLeg(id, "expand", "prod", "x")).ok).toBe(false);
  });
});

describe("live source discovery reads only facts needed by the selected source", () => {
  test("explicit and non-remote sources do not inspect remotes or branches", async () => {
    const project = "source-fixture";
    const folder = w.folders.shop!;
    const cases = [
      { type: "service", target: { owner: "neo" }, expected: "unknown" },
      { type: "website", target: { owner: "external", deployedVersionUrl: "https://fixture.invalid/version" }, expected: "unknown" },
      { type: "service", target: { owner: "external" }, expected: "unknown" },
      { type: "app", expected: "unknown" },
      { type: "library", expected: "unknown" },
      { type: "service", elsewhere: true, expected: "na" },
      { type: "service", legacyProbe: true, expected: "unknown" },
    ] as const;
    for (const fixture of cases) {
      const calls: string[][] = [];
      const registry = {
        graph: () => ({ entry: () => ({ entry: { type: fixture.type } }) }),
        target: (_project: string, env: Environment) => "target" in fixture && env === "prod" ? fixture.target : undefined,
        targets: () => "elsewhere" in fixture ? [{ owner: "external" }] : [],
      };
      if ("legacyProbe" in fixture) w.ledger.setMeta(`deploy:${project}`, { source: "legacy" }, T0);
      const read: GitRead = { git: async (_folder, args) => { calls.push(args); return { ok: true, out: "origin\n" }; }, gh: async () => ({ ok: false, out: "" }) };
      expect(await liveShaOf({ ledger: w.ledger, registry: registry as never, git: read }, project, folder, "prod")).toBe(fixture.expected);
      expect(calls).toEqual([]);
    }
  });

  test("remote fallback discovers and validates the base branch afresh on every read", async () => {
    const head = git(w.folders.shop!, "rev-parse", "HEAD");
    let remote = false;
    const calls: string[][] = [];
    const registry = { graph: () => ({ entry: () => ({ entry: { type: "service" } }) }), target: () => undefined, targets: () => [] };
    const read: GitRead = { git: async (_folder, args) => {
      calls.push(args);
      if (args[0] === "remote") return { ok: true, out: remote ? "origin\n" : "" };
      if (args[0] === "symbolic-ref") return { ok: true, out: "origin/main\n" };
      if (args.join(" ") === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}") return { ok: true, out: head };
      return { ok: false, out: "" };
    }, gh: async () => ({ ok: false, out: "" }) };
    const env = { ledger: w.ledger, registry: registry as never, git: read };
    expect(await liveShaOf(env, "source-fixture", w.folders.shop!, "prod")).toBe("unknown");
    expect(calls).toEqual([["remote"]]);
    remote = true; calls.length = 0;
    expect(await liveShaOf(env, "source-fixture", w.folders.shop!, "prod")).toEqual({ sha: head });
    expect(calls).toEqual([["remote"], ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"]]);
  });

  test("ready and live probe legs avoid unused branch discovery on each tick", async () => {
    for (const target of Object.values(w.targets)) delete target.fromBranch;
    await createAndApprove();
    await liveLeg("expand", "shop");
    w.gitCalls.length = 0;
    await ticks(2);
    expect(w.gitCalls.filter((args) => args[0] === "remote")).toEqual([]);
    expect(w.gitCalls.filter((args) => args[0] === "symbolic-ref" || (args[0] === "rev-parse" && (args.includes("--abbrev-ref") || args.some((arg) => arg.startsWith("refs/remotes/origin/")))))).toEqual([]);
  });
});

test("per-environment probe containment remains authoritative with distinct configured branches", async () => {
  w.targets["shop:staging"]!.fromBranch = "staging-base";
  w.targets["shop:prod"]!.fromBranch = "prod-base";
  await createAndApprove(); await ticks(2);
  const before = git(w.folders.shop!, "rev-parse", "HEAD");
  const head = endLeg("expand"); await ticks(4);
  setLive("shop", head, ["staging"]); setLive("shop", before, ["prod"]);
  w.gitCalls.length = 0; await ticks(2);
  const facts = L("expand").live!;
  expect(facts.find((fact) => fact.env === "staging")).toMatchObject({ source: "probe", state: "live", sha: head });
  expect(facts.find((fact) => fact.env === "prod")).toMatchObject({ source: "probe", state: "not_live", sha: before });
  expect(state("expand")).not.toBe("live");
  expect(w.gitCalls.filter((args) => args[0] === "merge-base").length).toBeGreaterThan(0);
  expect(w.gitCalls.filter((args) => args[0] === "remote" || args[0] === "symbolic-ref")).toEqual([]);
  // A fresh tick must see the new probe rather than caching the previous not-live fact.
  setLive("shop", head, ["prod"]); await ticks(2);
  expect(state("expand")).toBe("live");
});

for (const update of ["target", "legacy-probe"] as const) test(`remote discovery honors a ${update} change before its awaited result returns`, async () => {
  const project = "source-race"; const head = git(w.folders.shop!, "rev-parse", "HEAD");
  let target: { owner: string; deployedVersionUrl: string } | undefined;
  const calls: string[][] = []; let release!: () => void;
  const discovery = new Promise<void>((resolve) => { release = resolve; });
  const registry = { graph: () => ({ entry: () => ({ entry: { type: "service" } }) }), target: () => target, targets: () => target ? [target] : [] };
  const read: GitRead = { git: async (_folder, args) => {
    calls.push(args);
    if (args[0] === "remote") { await discovery; return { ok: true, out: "origin\n" }; }
    return { ok: true, out: args[0] === "symbolic-ref" ? "origin/main\n" : "0".repeat(40) };
  }, gh: async () => ({ ok: false, out: "" }) };
  const pending = liveShaOf({ ledger: w.ledger, registry: registry as never, git: read }, project, w.folders.shop!, "prod");
  expect(calls).toEqual([["remote"]]);
  if (update === "target") {
    target = { owner: "external", deployedVersionUrl: "https://fixture.invalid/version" };
    w.ledger.setMeta(`deploy:${project}:prod`, { sha: head, at: T0 }, T0);
  } else w.ledger.setMeta(`deploy:${project}`, { sha: head, at: T0 }, T0);
  release();
  expect(await pending).toEqual({ sha: head });
  expect(calls).toEqual([["remote"]]); // the newly selected probe never reads the stale remote branch
});

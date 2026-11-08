// WCCA W6 T17 (ADR-0103; AC I.1, I.4, SEC.1): the leg order, the change_set tool and the what_changed dependencies wiring.
// The harness is the one of dispatch-verify.test.ts.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { REPLAY_CHAT } from "../src/engine/chats";
import { CONSULT_CHAT } from "../src/engine/consult";
import { registeredCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { REPLAY_DEPS_CLASS, replayToolDeps } from "../src/engine/replay";
import { DEFAULT_CHANGESETS_CFG } from "../src/engine/changeset-cfg";
import { LEG_START } from "../src/engine/brief-sections";
import type { ChangesetToolDeps } from "../src/engine/changeset-tool";
import type { ChangesetPlan } from "../src/engine/changeset-types";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { DEFAULT_DECISION_SETTLE } from "../src/engine/decision-settle";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Claim, Verification } from "../src/engine/verdict";
import { DEFAULT_WHAT_CHANGED_CFG } from "../src/engine/diagnose-cfg";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { DEFAULT_LANES_CFG } from "../src/engine/lanes";
import { VERIFICATION_START } from "../src/engine/brief-sections";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

function project(): { root: string; dir: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-dv-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir, head: sh(dir, "rev-parse", "HEAD") };
}

const claim = (status: Claim["status"] = "ready"): Claim => ({ status, summary: "did it", ran: [], changed: [], ref: null, risks: [], assumptions: [] });
const FROZEN = {
  kind: "frozen", hash: "h1",
  policy: { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [], paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } },
} as never;

interface HubRig {
  hub: VerifyHub;
  calls: HubVerifyInput[];
  freezes: Array<[string, string, string]>;
  claims: Map<string, Claim>;
  results: Array<Verification | (() => Promise<Verification>)>;
}

function fakeHub(mode: VerifyMode, head: string, cfg: Partial<typeof DEFAULT_VERIFY_CFG> = {}): HubRig {
  const calls: HubVerifyInput[] = [];
  const freezes: Array<[string, string, string]> = [];
  const claims = new Map<string, Claim>();
  const results: HubRig["results"] = [];
  let n = 0;
  const ok: Verification = {
    orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: true }], findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
  };
  const hub = {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, mode, ...cfg }),
    modeFor: () => mode,
    freeze: (f: string, sha: string, p: string) => (freezes.push([f, sha, p]), FROZEN),
    recordClaim: (id: string, _f: string, c: Claim) => void claims.set(id, c),
    latestClaim: (id: string) => claims.get(id),
    verify: async (i: HubVerifyInput) => {
      calls.push(i);
      const r = results[Math.min(n++, results.length - 1)];
      return r === undefined ? { ...ok, orderId: i.orderId, trigger: i.trigger } : typeof r === "function" ? r() : { ...r, orderId: i.orderId, trigger: i.trigger };
    },
    reverify: async () => ({ ok: false as const, text: "n/a" }),
    acceptancePrograms: () => undefined,
    heldOutRoots: () => [],
  } as unknown as VerifyHub;
  return { hub, calls, freezes, claims, results };
}

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const replies: Array<{ text: string; priority?: string }> = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const d: DispatchDeps = {
    ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, text, _p, priority) => void replies.push({ text, priority }),
    askApproval: async () => "deny",
    ...over,
  };
  return { d, replies };
}

function drivenStart() {
  const ctl: { h?: RunHandlers; runDeps?: Record<string, unknown>; order?: Order; closes: number; followUps: string[]; active: boolean; interrupts: number; resolve?: (r: RunResult) => void } =
    { closes: 0, followUps: [], active: false, interrupts: 0 };
  const start = (o: Order, h: RunHandlers, runDeps?: Record<string, unknown>) => {
    ctl.h = h;
    ctl.order = o;
    ctl.runDeps = runDeps;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0,
      active: () => ctl.active,
      interrupt: async () => void ctl.interrupts++,
      close: () => void ctl.closes++,
      closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };
const toolNames = (ctl: { runDeps?: Record<string, unknown> }): string[] => {
  const neo = (ctl.runDeps?.mcpServers as Record<string, { instance?: { _registeredTools?: Record<string, unknown> } }> | undefined)?.neo;
  return Object.keys(neo?.instance?._registeredTools ?? {});
};

/** A turn that ends, then settles (what the SDK stream does at a finish). */
const finishTurn = async (ctl: ReturnType<typeof drivenStart>["ctl"], r: RunResult = good) => {
  ctl.h!.onTurnComplete!(r);
  ctl.h!.onSettled!();
  await wait();
};


// ---- the leg order (I.1) -------------------------------------------------------------------------------------------

function legRig(d: DispatchDeps, root: string) {
  const plan: ChangesetPlan = { v: 1, title: "rename price", kind: "breaking", provider: "shop-api", apis: ["orders"], envs: ["staging", "prod"], legs: [], catalog: {}, policies: {} };
  const ins = d.ledger.insertChangeset(
    { title: "rename price", kind: "breaking", provider: "shop-api", apis: ["orders"], envs: ["staging", "prod"], plan, planHash: "h", proposedBy: "company" },
    [
      { key: "expand", seq: 1, project: "shop-api", folder: join(root, "shop-api"), role: "expand", after: [] },
      { key: "consumer:proj", seq: 2, project: "proj", folder: join(root, "proj"), role: "consumer", after: ["expand"] },
    ], 1);
  const id = "id" in ins ? ins.id : ins.existing;
  const [expand, consumer] = d.ledger.legsOf(id);
  d.ledger.patchLeg(expand!.id, "held", { live: [{ env: "staging", source: "probe", state: "live", sha: "9f8e7d6c5b4a3210" }] }, 2);
  const todo = d.ledger.addTodo({ project: "proj", folder: join(root, "proj"), brief: "leg brief", workClass: "background", createdBy: "company", changesetLegId: consumer!.id }, 3);
  return { csId: id, todoId: todo.id };
}

test("I.1 a leg order in a project whose mode is off runs enforce, with the leg section after the verification section", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub });
  const { csId, todoId } = legRig(d, root);
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId });
  await wait();
  expect(d.ledger.orderFacts(ctl.order!.id)).toMatchObject({ todoId, verifyMode: "enforce" });
  const task = ctl.order!.task;
  expect(task.indexOf(VERIFICATION_START)).toBeGreaterThan(task.indexOf("build it"));
  expect(task.indexOf(LEG_START)).toBeGreaterThan(task.indexOf(VERIFICATION_START));
  expect(task).toContain(`step 2 of 2 of change-set cs-${csId} "rename price"`);
  expect(task).toContain("shop-api serves the old and the new form; it is live in staging (9f8e7d6)");
  expect(task).toContain("project_notes ask to shop-api");
  expect(toolNames(ctl)).toContain("report");
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  expect(rig.calls).toHaveLength(1);
  expect(rig.calls[0]).toMatchObject({ leg: true, legInfo: { changesetId: csId, role: "consumer" }, envs: ["staging", "prod"] });
  ctl.resolve!(good);
  await wait();
});

test("I.1 an order with no leg (the same project, mode off) is byte for byte today's: no leg section, no leg fields on the verify call", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub });
  const todo = d.ledger.addTodo({ project: "proj", folder: join(root, "proj"), brief: "x", workClass: "background", createdBy: "company" }, 3);
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: todo.id });
  await wait();
  expect(ctl.order!.task).not.toContain(LEG_START);
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  expect("leg" in rig.calls[0]!).toBe(false);
  expect("legInfo" in rig.calls[0]!).toBe(false);
  expect("envs" in rig.calls[0]!).toBe(false);
  ctl.resolve!(good);
  await wait();
});

test("I.1 a leg todo run for a customer chat or a replay is never a leg order", async () => {
  const { root, head } = project();
  const rig = fakeHub("off", head);
  const { d } = makeDeps({ verify: rig.hub, customerSandboxCheck: () => undefined });
  const { todoId } = legRig(d, root);
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, CUSTOMER_CHAT, { start: start as never, root, todoId });
  await wait();
  expect(ctl.order!.task).not.toContain(LEG_START);
  ctl.resolve!(good);
  await wait();
});

// ---- the change_set tool (SEC.1, I.4) ------------------------------------------------------------------------------

type Reply = { content: Array<{ type: string; text: string }>; isError?: boolean };
type Tool = { handler: (a: unknown, extra?: unknown) => Promise<Reply> };
const toolsOf = (s: Record<string, unknown>): Record<string, Tool> =>
  (s.neo as { instance: { _registeredTools: Record<string, Tool> } }).instance._registeredTools;
const has = (s: Record<string, unknown>): boolean => "change_set" in toolsOf(s);
const text = (r: Reply): string => r.content.map((c) => c.text).join("\n");

function csBuild(over: { enabled?: boolean; state?: "proposed" | "running" } = {}) {
  const created: Array<{ raw: unknown; caller: unknown }> = [];
  const cancels: Array<[number, string]> = [];
  const cs: ChangesetToolDeps = {
    runner: {
      create: async (raw, caller) => (created.push({ raw, caller }), { ok: true as const, id: 12, text: "Proposed cs-12 (breaking, orders): 2 legs in 2 steps. The operator approves it on its card; nothing starts before that." }),
      status: (id) => (id === undefined ? { list: [] } : { list: [], ...(id === 12 ? { sheet: { id: 12, title: "rename", kind: "breaking" as const, provider: "api", apis: ["orders"], envs: ["dev"], state: "proposed" as const, planHash: "h", legs: [] } } : {}) }),
      cancel: (id, by) => (cancels.push([id, by]), { ok: true, text: `Cancelled ${id}.` }),
    },
    cfg: () => ({ ...DEFAULT_CHANGESETS_CFG, enabled: over.enabled ?? true }),
    stateOf: (id) => (id === 12 ? over.state ?? "proposed" : undefined),
  };
  const deps: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny", changesets: cs,
  };
  return { deps, created, cancels };
}
const LEGS = [
  { project: "shop-api", role: "expand", task: "Serve both price and amount in the orders response, keep price working." },
  { project: "shop-web", role: "consumer", task: "Read amount instead of price in every orders call, then run the checks." },
];
const company = (d: DispatchDeps, chat = 7, extra: Record<string, unknown> = {}) => neoMcpServers(d, chat, { dispatch: true, folder: "/work/company", sessionId: "s1", orderId: "o1", ...extra });

describe("change_set attachment (SEC.1)", () => {
  test("the company on an operator path gets it", () => {
    expect(has(company(csBuild().deps))).toBe(true);
  });
  test("off unless changesets.enabled, and without the dep", () => {
    expect(has(company(csBuild({ enabled: false }).deps))).toBe(false);
    expect(has(company({ ...csBuild().deps, changesets: undefined }))).toBe(false);
  });
  test("absent on a project session, a consult, the customer chat and a replay chat", () => {
    const { deps } = csBuild();
    expect(has(neoMcpServers(deps, 7, { dispatch: false, folder: "/work/shop", projectName: "shop", sessionId: "s1", orderId: "o1" }))).toBe(false);
    expect(has(neoMcpServers(deps as never, CONSULT_CHAT, { profile: "consult", dispatch: false, folder: "/work/shop" }))).toBe(false);
    expect(has(neoMcpServers(deps, CUSTOMER_CHAT, { dispatch: true, folder: "/work/company" }))).toBe(false);
    expect(has(neoMcpServers(deps, REPLAY_CHAT, { dispatch: true, folder: "/work/company" }))).toBe(false);
  });
  test("ingress and a replay strip the dep (and a replay classifies it)", () => {
    const { deps } = csBuild();
    expect(ingressToolDeps({ ...deps, cfg: { workRoot: "/work" }, neoFolder: "/home/neo" } as unknown as IngressDeps).changesets).toBeUndefined();
    expect(ingressToolDeps({ ...deps, cfg: { workRoot: "/work" }, neoFolder: "/home/neo" } as unknown as IngressDeps).whatChangedGraph).toBeUndefined();
    expect(REPLAY_DEPS_CLASS.changesets).toBe("stripped");
    expect(replayToolDeps(deps, { reply: () => {}, report: () => {}, intervention: () => {} } as never).changesets).toBeUndefined();
  });
  test("I.4 a Codex company session gets it through the bridge", () => {
    const reg = registeredCodexMcpTools(company(csBuild().deps).neo as never)!;
    expect(reg).toContain("change_set");
  });
});

describe("change_set calls", () => {
  const call = (s: Record<string, unknown>, a: Record<string, unknown>) => toolsOf(s).change_set!.handler(a);
  test("create hands the runner the request and the company caller; the reply is the runner's text", async () => {
    const { deps, created } = csBuild();
    const r = await call(company(deps), { action: "create", title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS });
    expect(text(r)).toContain("Proposed cs-12");
    expect(r.isError).toBeUndefined();
    expect(created).toHaveLength(1);
    expect(created[0]!.raw).toMatchObject({ title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS });
    expect(created[0]!.caller).toMatchObject({ kind: "company", customerDriven: false, sessionId: "s1", orderId: "o1" });
  });
  test("create with missing fields is refused and the runner is not called", async () => {
    const { deps, created } = csBuild();
    const r = await call(company(deps), { action: "create", title: "x y z" });
    expect(r.isError).toBe(true);
    expect(created).toHaveLength(0);
  });
  test("list and show report; show of an unknown number is an error", async () => {
    const { deps } = csBuild();
    expect(text(await call(company(deps), { action: "list" }))).toContain("No open change-sets");
    expect(text(await call(company(deps), { action: "show", id: 12 }))).toContain("rename");
    expect((await call(company(deps), { action: "show", id: 99 })).isError).toBe(true);
    expect((await call(company(deps), { action: "show" })).isError).toBe(true);
  });
  test("the company may cancel a proposed change-set only", async () => {
    const a = csBuild();
    expect(text(await call(company(a.deps), { action: "cancel", id: 12 }))).toBe("Cancelled 12.");
    expect(a.cancels).toEqual([[12, "company"]]);
    const b = csBuild({ state: "running" });
    const r = await call(company(b.deps), { action: "cancel", id: 12 });
    expect(r.isError).toBe(true);
    expect(b.cancels).toHaveLength(0);
    expect((await call(company(b.deps), { action: "cancel", id: 77 })).isError).toBe(true);
  });
  test("a customer-driven session is refused on every action", async () => {
    const { deps, created } = csBuild();
    deps.registry.add({ id: "s1", name: "company", folder: "/work/company", task: "t" } as never);
    deps.registry.markCustomerDriven("s1");
    const s = company(deps);
    for (const a of ["create", "list", "show", "cancel"]) {
      const r = await call(s, { action: a, id: 12, title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("customer input");
    }
    expect(created).toHaveLength(0);
  });
  test("a thread of ingress (customer) origin is refused", async () => {
    const { deps, created } = csBuild();
    const trace = createTrace({ ledger: deps.ledger, registry: deps.registry, now: () => 1000, settleCfg: () => DEFAULT_DECISION_SETTLE });
    const cause = trace.root({ origin: "ingress", title: "ingress brief" });
    const r = await call(company({ ...deps, trace }), { action: "create", title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS, thread: trace.ref(cause.msgId) });
    expect(r.isError).toBe(true);
    expect(created).toHaveLength(0);
  });
  test("a runner refusal is an error reply; a thrown runner is a plain refusal", async () => {
    const { deps } = csBuild();
    deps.changesets!.runner.create = async () => ({ ok: false as const, text: "a leg is missing" });
    const r = await call(company(deps), { action: "create", title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("a leg is missing");
    deps.changesets!.runner.create = async () => { throw new Error("boom /secret/path"); };
    const t = await call(company(deps), { action: "create", title: "rename price", kind: "breaking", apis: ["orders"], legs: LEGS });
    expect(t.isError).toBe(true);
    expect(text(t)).not.toContain("secret");
  });
});

// ---- what_changed with the graph (T16 wiring) -----------------------------------------------------------------------

describe("what_changed dependencies wiring", () => {
  const wc = (graph?: unknown) => {
    const { deps } = csBuild();
    return { ...deps, changesets: undefined, whatChanged: { ...DEFAULT_WHAT_CHANGED_CFG, enabled: true }, ...(graph ? { whatChangedGraph: graph as never } : {}) } as DispatchDeps;
  };
  test("without a graph the argument set is today's; with one it gains `dependencies`", () => {
    const schemaKeys = (s: Record<string, unknown>) => Object.keys(((toolsOf(s).what_changed as unknown as { inputSchema?: { shape?: Record<string, unknown> } }).inputSchema?.shape) ?? {}).sort();
    const plain = schemaKeys(neoMcpServers(wc(), 7, { dispatch: false, folder: "/work/shop", projectName: "shop" }));
    expect(plain).toEqual(["project", "since", "until"]);
    const graph = { graph: () => ({ entry: () => undefined, dependencies: () => [] }), depth: () => 1 };
    expect(schemaKeys(neoMcpServers(wc(graph), 7, { dispatch: false, folder: "/work/shop", projectName: "shop" }))).toEqual(["dependencies", "project", "since", "until"]);
  });
});

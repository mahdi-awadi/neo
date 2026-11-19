// WCCA W1 T18 (spec §6.5, §7.4, §9.1): the `report` tool, work kind and acceptance on the company tools.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOMER_CHAT, neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { sweepLaneWorktrees } from "../src/engine/lane-worktree";
import { WORK_KINDS, type Claim } from "../src/engine/verdict";
import type { VerifyHub } from "../src/engine/verify-hub";
import type { Frozen } from "../src/engine/verify-policy";
import type { VerifyMode } from "../src/engine/verify-cfg";

type Res = { content: Array<{ text?: string }>; isError?: boolean };
type Tool = { description: string; inputSchema: { parse: (v: unknown) => unknown }; handler: (a: Record<string, unknown>, x: unknown) => Promise<Res> };
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("");
const regOf = (servers: Record<string, unknown>) => (servers.neo as { instance: { _registeredTools: Record<string, Tool> } }).instance._registeredTools;

function repo(): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-report-"));
  const sh = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  sh("init", "-q");
  writeFileSync(join(dir, "a.txt"), "x");
  sh("add", "."); sh("commit", "-q", "-m", "one");
  return { dir, head: new TextDecoder().decode(sh("rev-parse", "HEAD").stdout).trim() };
}

const frozen: Frozen = {
  kind: "frozen", hash: "h",
  policy: { checks: [{ name: "unit", argv: ["bun", "test"] }, { name: "types", argv: ["bunx", "tsc"] }], programs: ["bun"] } as never,
};

function fakeHub(mode: VerifyMode = "enforce") {
  const claims: Array<{ orderId: string; folder: string; claim: Claim }> = [];
  const reverified: Array<[string, string]> = [];
  const hub = {
    modeFor: () => mode,
    recordClaim: (orderId: string, folder: string, claim: Claim) => void claims.push({ orderId, folder, claim }),
    acceptancePrograms: () => ["bun"],
    cfg: () => ({}),
  } as unknown as VerifyHub;
  return { hub, claims, reverified };
}

function deps(over: Partial<DispatchDeps> = {}): DispatchDeps & { submitted: Array<Record<string, unknown>>; reverifyCalls: Array<[number, string]> } {
  const submitted: Array<Record<string, unknown>> = [];
  const reverifyCalls: Array<[number, string]> = [];
  return Object.assign({
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny" as const,
    todo: {
      submit: async (p: Record<string, unknown>) => (submitted.push(p), "queued"),
      reverify: async (id: number, by: string) => (reverifyCalls.push([id, by]), "reverified"),
    } as never,
    ...over,
  }, { submitted, reverifyCalls });
}

describe("report tool attachment (spec §6.5, §9.1)", () => {
  const base = { dispatch: false, folder: "/tmp", orderId: "o1" };
  const verify = { mode: "enforce" as const, frozen };
  test("1.1.7 attached with a hub, opts.verify and an order", () => {
    const { hub } = fakeHub();
    expect(regOf(neoMcpServers(deps({ verify: hub }), 1, { ...base, verify }))["report"]).toBeDefined();
  });
  test("1.1.7 absent without a hub, without opts.verify (mode off), for a consult and for a customer chat", () => {
    const { hub } = fakeHub();
    expect(regOf(neoMcpServers(deps(), 1, { ...base, verify }))["report"]).toBeUndefined();
    expect(regOf(neoMcpServers(deps({ verify: hub }), 1, base))["report"]).toBeUndefined();
    expect(regOf(neoMcpServers(deps({ verify: hub }), 1, { ...base, verify, orderId: undefined }))["report"]).toBeUndefined();
    expect(regOf(neoMcpServers(deps({ verify: hub }), CUSTOMER_CHAT, { ...base, verify }))["report"]).toBeUndefined();
    expect(regOf(neoMcpServers(deps({ verify: hub }), 1, { ...base, verify, profile: "consult" }))["report"]).toBeUndefined();
  });
  test("ingress deps carry no hub, so there is no report tool (firewall)", () => {
    const { hub } = fakeHub();
    const d = ingressToolDeps({ ...deps({ verify: hub }), cfg: { workRoot: "/tmp" } } as unknown as IngressDeps);
    expect(d.verify).toBeUndefined();
    expect(regOf(neoMcpServers(d, 1, { ...base, verify }))["report"]).toBeUndefined();
  });
});

describe("report handler", () => {
  test("1.1.8 a valid call records one claim for the run's order; a ready reply names HEAD and the checks", async () => {
    const { dir, head } = repo();
    const { hub, claims } = fakeHub();
    const report = regOf(neoMcpServers(deps({ verify: hub }), 1, { dispatch: false, folder: dir, orderId: "o1", verify: { mode: "enforce", frozen } }))["report"]!;
    const r = await report.handler({ status: "ready", summary: "done", ref: { commit: head.slice(0, 9) }, acceptance: [{ kind: "info" }], passes: { a1: true } }, {});
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain(head.slice(0, 7));
    expect(text(r)).toContain("unit, types");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ orderId: "o1", folder: dir, claim: { status: "ready", summary: "done" } });
    expect(Object.keys(claims[0]!.claim)).not.toContain("acceptance"); // 1.9.5: unknown fields are ignored
    expect(Object.keys(claims[0]!.claim)).not.toContain("passes");
  });
  test("a non-ready claim replies 'Recorded. End your turn now.'", async () => {
    const { hub, claims } = fakeHub();
    const report = regOf(neoMcpServers(deps({ verify: hub }), 1, { dispatch: false, folder: "/tmp", orderId: "o1", verify: { mode: "observe", frozen } }))["report"]!;
    expect(text(await report.handler({ status: "blocked", summary: "stuck" }, {}))).toBe("Recorded. End your turn now.");
    expect(claims).toHaveLength(1);
  });
  test("problems and an unknown ref.commit are errors, as a bulleted list, and nothing is recorded", async () => {
    const { dir } = repo();
    const { hub, claims } = fakeHub();
    const report = regOf(neoMcpServers(deps({ verify: hub }), 1, { dispatch: false, folder: dir, orderId: "o1", verify: { mode: "enforce", frozen } }))["report"]!;
    const bad = await report.handler({ status: "ready|blocked", summary: "" }, {});
    expect(bad.isError).toBe(true);
    expect(text(bad)).toMatch(/^- /m);
    const ghost = await report.handler({ status: "ready", summary: "x", ref: { commit: "deadbee" } }, {});
    expect(ghost.isError).toBe(true);
    expect(text(ghost)).toContain("deadbee");
    expect(claims).toEqual([]);
  });
});

describe("work kind and acceptance on dispatch / todo add (spec §7.4)", () => {
  const manual = { kind: "required-auto", text: "tests pass", check: ["bun", "test"] };
  function tools(mode: VerifyMode = "enforce") {
    const root = mkdtempSync(join(tmpdir(), "neo-root-"));
    mkdirSync(join(root, "p"));
    const d = deps({ verify: fakeHub(mode).hub, workRoot: root });
    const reg = regOf(neoMcpServers(d, 1, { dispatch: true, folder: "/home/neo/agent" }));
    return { dispatch: reg["dispatch"]!, todo: reg["todo"]!, d };
  }
  test("workKind is an enum of WORK_KINDS and optional; descriptions carry the guides", () => {
    const { dispatch, todo } = tools();
    expect(() => dispatch.inputSchema.parse({ project: "p", task: "x" })).not.toThrow();
    for (const k of WORK_KINDS) expect(() => dispatch.inputSchema.parse({ project: "p", task: "x", workKind: k })).not.toThrow();
    expect(() => dispatch.inputSchema.parse({ project: "p", task: "x", workKind: "mystery" })).toThrow();
    expect(() => todo.inputSchema.parse({ action: "add", project: "p", task: "x", workKind: "bug" })).not.toThrow();
    for (const t of [dispatch, todo]) { expect(t.description).toContain("required-auto"); expect(t.description).toContain("investigate"); }
  });
  test("1.9.1 invalid acceptance: nothing is queued and the reply lists the problems", async () => {
    const { dispatch, todo, d } = tools();
    const bad = [{ kind: "required-auto", text: "no check" }, { kind: "info", text: "x", check: ["bun"] }];
    const r = text(await dispatch.handler({ project: "p", task: "x", acceptance: bad }, {}));
    expect(r).toContain("a1");
    expect(r).toContain("a2");
    const r2 = text(await todo.handler({ action: "add", project: "p", task: "x", acceptance: bad }, {}));
    expect(r2).toContain("a1");
    expect(d.submitted).toEqual([]);
  });
  test("valid acceptance and workKind reach the queue", async () => {
    const { dispatch, todo, d } = tools();
    await dispatch.handler({ project: "p", task: "x", workKind: "ui", acceptance: [manual] }, {});
    await todo.handler({ action: "add", project: "p", task: "x", workKind: "bug" }, {});
    expect(d.submitted[0]).toMatchObject({ workKind: "ui", acceptance: [{ id: "a1", kind: "required-auto", check: ["bun", "test"] }] });
    expect(d.submitted[1]).toMatchObject({ workKind: "bug" });
    expect(d.submitted[1]!.acceptance).toBeUndefined();
  });
  test("plan v2 T.4: goal: true on dispatch / todo add reaches the queue as execution goal; absent = none", async () => {
    const { dispatch, todo, d } = tools();
    await dispatch.handler({ project: "p", task: "x", goal: true }, {});
    await todo.handler({ action: "add", project: "p", task: "y", goal: true }, {});
    await todo.handler({ action: "add", project: "p", task: "z" }, {});
    expect(d.submitted[0]).toMatchObject({ execution: "goal" });
    expect(d.submitted[1]).toMatchObject({ execution: "goal" });
    expect(d.submitted[2]!.execution).toBeUndefined();
  });
  test("1.9.7 mode off: items are stored and the reply says they are not checked", async () => {
    const { dispatch, d } = tools("off");
    const r = text(await dispatch.handler({ project: "p", task: "x", acceptance: [{ kind: "info", text: "looks fine" }] }, {}));
    expect(r).toContain("queued");
    expect(r.toLowerCase()).toContain("not checked");
    expect(d.submitted[0]).toMatchObject({ acceptance: [{ id: "a1", kind: "info" }] });
  });
  test("mode enforce: the reply has no 'not checked' note", async () => {
    const { dispatch } = tools("enforce");
    expect(text(await dispatch.handler({ project: "p", task: "x", acceptance: [{ kind: "info", text: "ok" }] }, {}))).toBe("queued");
  });
  test("todo verify calls todo.reverify(id, 'company'); it needs an id", async () => {
    const { todo, d } = tools();
    expect(text(await todo.handler({ action: "verify", id: 7 }, {}))).toBe("reverified");
    expect(d.reverifyCalls).toEqual([[7, "company"]]);
    expect(text(await todo.handler({ action: "verify" }, {}))).toContain("`id`");
  });
  test("no hub: the tools are today's (no workKind or acceptance, no verify action)", () => {
    const reg = regOf(neoMcpServers(deps(), 1, { dispatch: true, folder: "/home/neo/agent" }));
    const shape = (reg["dispatch"]!.inputSchema as unknown as { shape?: Record<string, unknown> }).shape;
    if (shape) { expect(shape.workKind).toBeUndefined(); expect(shape.acceptance).toBeUndefined(); }
    expect(() => reg["todo"]!.inputSchema.parse({ action: "verify", id: 1 })).toThrow();
  });
});

test("boot sweep: sweepLaneWorktrees with force removes a dirty verification worktree under a fake root", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-vroot-"));
  mkdirSync(join(root, "wt-1"));
  const calls: string[][] = [];
  const run = (_f: string, args: string[]) => (calls.push(args), args[0] === "status" ? " M a.txt\n" : args[0] === "rev-parse" ? "/tmp/main-repo/.git\n" : "");
  const r = sweepLaneWorktrees(root, new Set(), run, { force: true });
  expect(r.removed.length).toBe(1);
  expect(calls.some((c) => c[0] === "worktree" && c.includes("--force"))).toBe(true);
});

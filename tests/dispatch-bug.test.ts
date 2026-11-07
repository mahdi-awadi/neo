// WCCA W2 T25 (ADR-0086): dispatch wiring of the bug flow: the `cause` tool, the cause gate, the bug lines,
// `what_changed` on operator paths. A fake hub and a fake start drive the run (the pattern of dispatch-verify.test.ts).
import { test, expect, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, neoMcpServers, type DispatchDeps } from "../src/engine/dispatch";
import { ingressToolDeps, type IngressDeps } from "../src/engine/ingress";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import { DEFAULT_WHAT_CHANGED_CFG } from "../src/engine/diagnose-cfg";
import type { VerifyHub } from "../src/engine/verify-hub";
import type { NewCause } from "../src/engine/ledger";
import type { WorkKind } from "../src/engine/verdict";
import type { CauseGateCtx } from "../src/engine/cause";
import { VERIFICATION_START } from "../src/engine/brief-sections";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

function project(): { root: string; dir: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-db-"));
  const dir = join(root, "proj");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(root, "other"));
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "src", "cart.ts"), "export const a = 1;\nexport const b = 2;\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir, head: sh(dir, "rev-parse", "HEAD") };
}

const FROZEN = {
  kind: "frozen", hash: "h1",
  policy: {
    setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [],
    paths: { tests: ["tests/**"], docs: ["docs/**"], ui: [], migration: [], contract: [] },
    reproduce: { run: ["bun", "test", "tests/repro.test.ts"] },
  },
} as never;

interface Rig { hub: VerifyHub; recorded: NewCause[]; open: Array<{ todoId?: number; orderId: string }> }

/** A hub with the W2 methods. `bug` is the answer of bugFor; `withBugMethods: false` is a hub as W1 left it. */
function fakeHub(mode: VerifyMode, ledger: DispatchDeps["ledger"], o: { bug?: boolean; withBugMethods?: boolean; causeGate?: boolean; faultyFinish?: boolean } = {}): Rig {
  const recorded: NewCause[] = [];
  const open: Rig["open"] = [];
  const base = {
    // `faultyFinish`: building the verify finish throws (the Stop hook's limit is read while it is built).
    cfg: () => ({
      ...DEFAULT_VERIFY_CFG, mode, bug: { ...DEFAULT_VERIFY_CFG.bug, causeGate: o.causeGate ?? true },
      ...(o.faultyFinish ? { stopHook: { enabled: true, get maxContinues(): number { throw new Error("boom"); } } } : {}),
    }),
    modeFor: () => mode,
    freeze: () => FROZEN,
    recordClaim: () => {},
    latestClaim: () => undefined,
    verify: async () => { throw new Error("not used"); },
    reverify: async () => ({ ok: false as const, text: "n/a" }),
    acceptancePrograms: () => undefined,
    heldOutRoots: () => [],
  };
  const bugMethods = {
    bugFor: () => o.bug ?? false,
    recordCause: (c: NewCause) => (recorded.push(c), ledger.recordCause(c, 1)),
    causeOpen: (ref: { todoId?: number; orderId: string }) => (open.push(ref), ledger.hasSuspectedCause(ref)),
  };
  return { hub: { ...base, ...(o.withBugMethods === false ? {} : bugMethods) } as unknown as VerifyHub, recorded, open };
}

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const ledger = openLedger(":memory:");
  const d: DispatchDeps = {
    ledger, registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    ...over,
  };
  return d;
}

function drivenStart() {
  const ctl: { h?: RunHandlers; runDeps?: Record<string, unknown>; order?: Order; resolve?: (r: RunResult) => void } = {};
  const start = (o: Order, h: RunHandlers, runDeps?: Record<string, unknown>) => {
    ctl.h = h; ctl.order = o; ctl.runDeps = runDeps;
    return {
      followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };

type Res = { content: Array<{ text?: string }>; isError?: boolean };
type Tool = { handler: (a: Record<string, unknown>, x: unknown) => Promise<Res> };
const regOf = (servers: Record<string, unknown> | undefined) =>
  ((servers?.neo as { instance?: { _registeredTools?: Record<string, Tool> } } | undefined)?.instance?._registeredTools ?? {});
const toolsOf = (ctl: { runDeps?: Record<string, unknown> }) => regOf(ctl.runDeps?.mcpServers as Record<string, unknown>);
const text = (r: Res) => r.content.map((c) => c.text ?? "").join("");

async function run(o: {
  mode: VerifyMode; kind?: WorkKind; bug?: boolean; withBugMethods?: boolean; causeGate?: boolean; codex?: boolean;
  lane?: { kind: "read-only" | "code"; todoId?: number }; whatChanged?: boolean; faultyFinish?: boolean; chat?: number; noHub?: boolean;
}) {
  const { root, head } = project();
  const d = makeDeps({
    ...(o.codex ? { providers: { ownWork: "codex" } as never } : {}),
    customerSandboxCheck: () => undefined, // the OS sandbox is "installed" here
    ...(o.whatChanged ? { whatChanged: { ...DEFAULT_WHAT_CHANGED_CFG, enabled: true } } : {}),
  });
  const rig = fakeHub(o.mode, d.ledger, { bug: o.bug, withBugMethods: o.withBugMethods, causeGate: o.causeGate, faultyFinish: o.faultyFinish });
  if (!o.noHub) d.verify = rig.hub;
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "fix the total", d, o.chat ?? 1, {
    start: start as never, root, todoId: 7, workKind: o.kind ?? "bug", ...(o.lane ? { lane: o.lane } : {}),
  });
  await wait();
  return { d, rig, ctl, root, head, end: async () => { ctl.resolve!(good); await wait(); } };
}

const causeArgs = (over: Record<string, unknown> = {}) => ({
  status: "suspected", file: "src/cart.ts", line: 2, condition: "the total is read before the discount",
  firstWrongState: "total is 10 before the discount", whyUpstream: "every later figure reads it",
  observations: [{ kind: "log", ref: "app.log", excerpt: "total=10" }],
  distinguishingExperiment: "apply the discount first and compare", rejected: ["rounding"], ...over,
});

describe("the bug flow in dispatch (AC 2.1.1)", () => {
  test("a feature order: no cause tool, no gate, no bug lines, no reproduction", async () => {
    const r = await run({ mode: "enforce", kind: "feature", bug: true });
    expect(Object.keys(toolsOf(r.ctl))).toContain("report");
    expect(Object.keys(toolsOf(r.ctl))).not.toContain("cause");
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    expect(r.ctl.order!.task).not.toContain("- Bug:");
    expect(r.ctl.order!.task).not.toContain("reproduction");
    await r.end();
  });

  test("a bug order with the flow off: byte for byte the W1 order, no cause tool, no gate", async () => {
    const off = await run({ mode: "enforce", bug: false });
    const w1 = await run({ mode: "enforce", withBugMethods: false });
    expect(Object.keys(toolsOf(off.ctl))).not.toContain("cause");
    expect(off.ctl.runDeps?.causeGate).toBeUndefined();
    expect(off.ctl.order!.task).toBe(w1.ctl.order!.task);
    expect(off.ctl.order!.task).not.toContain("reproduction");
    expect(off.d.ledger.listEvents({ kind: "cause_gate_unavailable" })).toHaveLength(0);
    await off.end(); await w1.end();
  });

  test("a bug order, flow on, enforce: cause tool, bug lines, reproduction required, a gate that denies", async () => {
    const r = await run({ mode: "enforce", bug: true });
    expect(Object.keys(toolsOf(r.ctl))).toEqual(expect.arrayContaining(["report", "cause"]));
    const task = r.ctl.order!.task;
    expect(task.indexOf(VERIFICATION_START)).toBeGreaterThan(task.indexOf("fix the total"));
    expect(task).toContain("- Bug: find the cause before you change code");
    expect(task).toContain("Until then Neo refuses code edits; tests (tests/**)");
    expect(task).toContain("`bun test tests/repro.test.ts`");
    const g = r.ctl.runDeps?.causeGate as CauseGateCtx;
    expect(g.mode).toBe("enforce");
    expect(g.root).toBe(r.ctl.order!.folder);
    expect(g.allow).toEqual(expect.arrayContaining(["tests/**", "docs/**", ...DEFAULT_VERIFY_CFG.scratchGlobs]));
    await r.end();
  });

  test("W2 final review: the order's bug flag is frozen as a bug_flow event at its start; flow off records none", async () => {
    const on = await run({ mode: "enforce", bug: true });
    expect(on.d.ledger.listEvents({ kind: "bug_flow", orderId: on.ctl.order!.id }).length).toBe(1);
    await on.end();
    const off = await run({ mode: "enforce", bug: false });
    expect(off.d.ledger.listEvents({ kind: "bug_flow" }).length).toBe(0);
    await off.end();
  });

  test("W2 final review: a verify finish that cannot be built leaves no cause gate (no deadlock without the cause tool)", async () => {
    const r = await run({ mode: "enforce", bug: true, faultyFinish: true });
    expect(Object.keys(toolsOf(r.ctl))).not.toContain("cause");
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    await r.end();
  });

  test("observe: the cause tool and the gate context (mode observe), observe wording", async () => {
    const r = await run({ mode: "observe", bug: true });
    expect(Object.keys(toolsOf(r.ctl))).toContain("cause");
    expect((r.ctl.runDeps?.causeGate as CauseGateCtx).mode).toBe("observe");
    expect(r.ctl.order!.task).toContain("Neo notes code edits made before it.");
    await r.end();
  });

  test("verify.bug.causeGate false keeps the tool and drops the gate", async () => {
    const r = await run({ mode: "enforce", bug: true, causeGate: false });
    expect(Object.keys(toolsOf(r.ctl))).toContain("cause");
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    await r.end();
  });

  test("mode off: no flow at all", async () => {
    const r = await run({ mode: "off", bug: true });
    expect(Object.keys(toolsOf(r.ctl))).not.toContain("cause");
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    await r.end();
  });

  test("a customer chat or no hub: nothing", async () => {
    const c = await run({ mode: "enforce", bug: true, chat: CUSTOMER_CHAT });
    expect(Object.keys(toolsOf(c.ctl))).not.toContain("cause");
    expect(c.ctl.runDeps?.causeGate).toBeUndefined();
    const n = await run({ mode: "enforce", bug: true, noHub: true });
    expect(Object.keys(toolsOf(n.ctl))).not.toContain("cause");
    expect(n.ctl.runDeps?.causeGate).toBeUndefined();
    await c.end(); await n.end();
  });

  test("a Codex read-only lane gets no tools and no gate", async () => {
    const r = await run({ mode: "enforce", bug: true, codex: true, lane: { kind: "read-only", todoId: 7 } });
    expect(Object.keys(toolsOf(r.ctl))).toEqual([]);
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    expect(r.d.ledger.listEvents({ kind: "cause_gate_unavailable" })).toHaveLength(0);
    await r.end();
  });
});

describe("the cause tool and the gate at run time (AC 2.2.5)", () => {
  test("a call stores a row, a bad one returns every problem, and open() turns true", async () => {
    const r = await run({ mode: "enforce", bug: true });
    const g = r.ctl.runDeps?.causeGate as CauseGateCtx;
    expect(g.open()).toBe(false);
    const bad = await toolsOf(r.ctl).cause!.handler({ status: "supported", file: "nope.ts", line: 0 }, {});
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("- ");
    expect(text(bad).split("\n").length).toBeGreaterThan(2);
    expect(r.rig.recorded).toHaveLength(0);
    expect(g.open()).toBe(false);
    const ok = await toolsOf(r.ctl).cause!.handler(causeArgs(), {});
    expect(ok.isError).toBeUndefined();
    expect(text(ok)).toContain("Cause recorded");
    expect(text(ok)).toContain("You may now edit code.");
    expect(r.rig.recorded).toHaveLength(1);
    expect(r.rig.recorded[0]).toMatchObject({ todoId: 7, project: "proj", kind: "suspected", file: "src/cart.ts", line: 2, headSha: r.head });
    expect(r.rig.recorded[0]!.orderId).toBe(r.ctl.order!.id);
    expect(g.open()).toBe(true);
    await r.end();
  });

  test("observe reply does not promise the edit permission", async () => {
    const r = await run({ mode: "observe", bug: true });
    const ok = await toolsOf(r.ctl).cause!.handler(causeArgs(), {});
    expect(text(ok)).toContain("Neo notes code edits made before a cause.");
    await r.end();
  });

  test("two blocks of one path record one cause_gate event", async () => {
    const r = await run({ mode: "enforce", bug: true });
    const g = r.ctl.runDeps?.causeGate as CauseGateCtx;
    g.onBlock!("Edit", "src/cart.ts");
    g.onBlock!("Write", "src/cart.ts");
    g.onBlock!("Edit", "src/other.ts");
    const ev = r.d.ledger.listEvents({ kind: "cause_gate" });
    expect(ev).toHaveLength(2);
    expect(ev.map((e) => (e.data as { path: string }).path).sort()).toEqual(["src/cart.ts", "src/other.ts"]);
    expect(ev[0]!.data).toMatchObject({ mode: "enforce" });
    await r.end();
  });

  test("a Codex bug order has the cause tool, no gate, and records cause_gate_unavailable once", async () => {
    const r = await run({ mode: "enforce", bug: true, codex: true });
    expect(Object.keys(toolsOf(r.ctl))).toContain("cause");
    expect(r.ctl.runDeps?.causeGate).toBeUndefined();
    expect(r.d.ledger.listEvents({ kind: "cause_gate_unavailable" })).toHaveLength(1);
    await r.end();
  });

  test("a Codex bug order with the gate off records nothing", async () => {
    const r = await run({ mode: "enforce", bug: true, codex: true, causeGate: false });
    expect(r.d.ledger.listEvents({ kind: "cause_gate_unavailable" })).toHaveLength(0);
    await r.end();
  });
});

describe("the cause tool presence matrix (neoMcpServers)", () => {
  const bugOpts = { testGlobs: ["tests/**"], scratchGlobs: [".neo/scratch/**"], maxBytes: 100000 };
  const mk = (over: Partial<DispatchDeps> = {}) => {
    const d = makeDeps(over);
    d.verify = fakeHub("enforce", d.ledger, { bug: true }).hub;
    return d;
  };
  const verify = { mode: "enforce" as const, frozen: FROZEN, bug: bugOpts, todoId: 1 };
  const base = { dispatch: false, folder: "/tmp", projectName: "x", orderId: "o1", sessionId: "s1" };

  test("present with hub, verify.bug, order id", () => {
    expect(regOf(neoMcpServers(mk(), 1, { ...base, verify }))["cause"]).toBeDefined();
  });
  test("absent without verify.bug, without a hub, without an order, on a customer chat, on a consult", () => {
    const { bug: _b, ...noBug } = verify;
    expect(regOf(neoMcpServers(mk(), 1, { ...base, verify: noBug }))["cause"]).toBeUndefined();
    expect(regOf(neoMcpServers(makeDeps(), 1, { ...base, verify }))["cause"]).toBeUndefined();
    expect(regOf(neoMcpServers(mk(), 1, { ...base, verify, orderId: undefined }))["cause"]).toBeUndefined();
    expect(regOf(neoMcpServers(mk(), CUSTOMER_CHAT, { ...base, verify }))["cause"]).toBeUndefined();
    expect(regOf(neoMcpServers(mk(), 1, { ...base, verify, profile: "consult" }))["cause"]).toBeUndefined();
  });
  test("absent on the ingress path", () => {
    const ing = ingressToolDeps({ ...mk(), cfg: { workRoot: "/home" } } as unknown as IngressDeps);
    expect(regOf(neoMcpServers(ing, 1, { ...base, verify }))["cause"]).toBeUndefined();
    expect(ing.whatChanged).toBeUndefined();
  });
});

describe("what_changed on operator paths (AC 2.5.7)", () => {
  const wc = { ...DEFAULT_WHAT_CHANGED_CFG, enabled: true };
  const base = (folder: string) => ({ dispatch: false, folder, projectName: "proj", orderId: "o1", sessionId: "s1" });

  test("presence matrix", () => {
    const { dir } = project();
    expect(regOf(neoMcpServers(makeDeps({ whatChanged: wc }), 1, base(dir)))["what_changed"]).toBeDefined();
    expect(regOf(neoMcpServers(makeDeps(), 1, base(dir)))["what_changed"]).toBeUndefined();
    expect(regOf(neoMcpServers(makeDeps({ whatChanged: { ...wc, enabled: false } }), 1, base(dir)))["what_changed"]).toBeUndefined();
    expect(regOf(neoMcpServers(makeDeps({ whatChanged: wc }), CUSTOMER_CHAT, base(dir)))["what_changed"]).toBeUndefined();
    expect(regOf(neoMcpServers(makeDeps({ whatChanged: wc }), 1, { ...base(dir), profile: "consult" }))["what_changed"]).toBeUndefined();
    const ing = ingressToolDeps({ ...makeDeps({ whatChanged: wc }), cfg: { workRoot: "/home" } } as unknown as IngressDeps);
    expect(regOf(neoMcpServers(ing, 1, base(dir)))["what_changed"]).toBeUndefined();
  });

  test("a call reads the session's folder and records the event; an unknown project is an error text", async () => {
    const { root, dir, head } = project();
    const d = makeDeps({ whatChanged: wc, workRoot: root });
    const tools = regOf(neoMcpServers(d, 1, base(dir)));
    const ok = await tools.what_changed!.handler({ since: head }, {});
    expect(ok.isError).toBeUndefined();
    expect(text(ok).length).toBeGreaterThan(0);
    expect(d.ledger.listEvents({ kind: "what_changed" })).toHaveLength(1);
    const other = await tools.what_changed!.handler({ since: head, project: "other" }, {});
    expect(other.isError).toBeUndefined();
    const unknown = await tools.what_changed!.handler({ since: head, project: "nope-nothing" }, {});
    expect(text(unknown)).toContain("unknown project");
    expect(d.ledger.listEvents({ kind: "what_changed" })).toHaveLength(2);
  });

  test("a bug order with what_changed on names the tool in its section", async () => {
    const r = await run({ mode: "enforce", bug: true, whatChanged: true });
    expect(r.ctl.order!.task).toContain("`what_changed` lists commits");
    expect(Object.keys(toolsOf(r.ctl))).toContain("what_changed");
    await r.end();
  });
});

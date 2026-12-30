// WCCA W1 T20 (ADR-0085): dispatch starts, briefs, settles and ends an order through the verification hub.
// A fake hub stands in for the verification; the fake `start` drives the run (the pattern of
// dispatch-commit-finish.test.ts).
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, type DispatchDeps, type TodoEnd } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { DEFAULT_DECISION_SETTLE } from "../src/engine/decision-settle";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { workerSelection } from "../src/engine/context-policy";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Claim, Verification } from "../src/engine/verdict";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { DEFAULT_LANES_CFG } from "../src/engine/lanes";
import { REPORT_FINISH, VERBATIM_START, VERIFICATION_START } from "../src/engine/brief-sections";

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
  let didStart!: () => void;
  const started = new Promise<void>((resolve) => (didStart = resolve));
  const start = (o: Order, h: RunHandlers, runDeps: RunDeps = {}) => {
    ctl.h = h;
    ctl.order = o;
    ctl.runDeps = runDeps as Record<string, unknown>;
    didStart();
    let launchReported = false;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0,
      active: () => ctl.active,
      interrupt: async () => {
        ctl.interrupts++;
        ctl.resolve?.({ ...good, ok: false, summary: "interrupted" });
      },
      close: () => void ctl.closes++,
      closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = (result) => {
        if (result.sessionId && !launchReported) {
          launchReported = true;
          const selection = workerSelection(runDeps);
          h.onEvent?.("worker_context_launch", { sdkSessionId: result.sessionId, ...selection,
            orderSize: selection.contextTokens === 1000000 ? "big" : "ordinary" });
        }
        res(result);
      })),
    };
  };
  return { ctl, start, started };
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

test("mode off: the order task equals today's, only todo_id is recorded, no report tool, no Stop hook (1.2.9, 1.6.1)", async () => {
  const { root, head } = project();
  const plain = makeDeps();
  const a = drivenStart();
  await dispatchToProject("proj", "build it", plain.d, 1, { start: a.start as never, root, todoId: 7 });
  await wait();
  const rig = fakeHub("off", head);
  const withHub = makeDeps({ verify: rig.hub });
  const b = drivenStart();
  await dispatchToProject("proj", "build it", withHub.d, 1, { start: b.start as never, root, todoId: 7 });
  await wait();
  expect(b.ctl.order!.task).toBe(a.ctl.order!.task);
  expect(withHub.d.ledger.orderFacts(b.ctl.order!.id)).toEqual({ todoId: 7, baseSha: head }); // W3 F.7: a run in a git folder records its base even with verification off
  expect(rig.freezes).toHaveLength(0);
  expect(toolNames(b.ctl)).not.toContain("report");
  expect(b.ctl.h!.onStop).toBeUndefined();
  b.ctl.resolve!(good);
  await wait();
});

test("observe: start facts, the verification section after the brief, the report tool (1.2.9)", async () => {
  const { root, head } = project();
  const rig = fakeHub("observe", head);
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, workKind: "bug" });
  await wait();
  expect(rig.freezes).toEqual([[join(root, "proj"), head, "proj"]]);
  expect(d.ledger.orderFacts(ctl.order!.id)).toEqual({ todoId: 7, workKind: "bug", baseSha: head, policyHash: "h1", verifyMode: "observe" });
  const task = ctl.order!.task;
  expect(task.indexOf(VERIFICATION_START)).toBeGreaterThan(task.indexOf("build it"));
  expect(task).toContain("Work kind: bug");
  expect(toolNames(ctl)).toContain("report");
  expect(ctl.h!.onStop).toBeUndefined(); // observe: never a Stop hook
  ctl.resolve!(good);
  await wait();
});

test("verbatim order: only the operator's own message, before the verification section (1.13.1, 1.13.2)", async () => {
  const { root, head } = project();
  const run = async (opts: { enabled: boolean; engine?: boolean; chat?: number; cut?: boolean }) => {
    const rig = fakeHub("observe", head);
    const { d } = makeDeps({ verify: rig.hub, customerSandboxCheck: () => undefined, verbatimOrder: { enabled: opts.enabled, maxChars: opts.cut ? 10 : 4000 } });
    const trace = createTrace({ ledger: d.ledger, registry: d.registry, now: () => 1000, settleCfg: () => DEFAULT_DECISION_SETTLE });
    const cause = trace.inbound({ chatId: 7, text: "please fix the wallet totals now", surface: "telegram" });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "brief text", d, opts.chat ?? 1, { start: start as never, root, cause: opts.engine ? { ...cause, engine: true } : cause });
    await wait();
    const task = ctl.order!.task;
    ctl.resolve!(good);
    await wait();
    return { task };
  };
  const on = await run({ enabled: true });
  expect(on.task.indexOf(VERBATIM_START)).toBeGreaterThan(on.task.indexOf("brief text"));
  expect(on.task.indexOf(VERIFICATION_START)).toBeGreaterThan(on.task.indexOf(VERBATIM_START));
  expect(on.task).toContain("please fix the wallet totals now");
  const cut = await run({ enabled: true, cut: true });
  expect(cut.task).toContain("[… cut at 10 characters]");
  expect((await run({ enabled: false })).task).not.toContain(VERBATIM_START);
  expect((await run({ enabled: true, engine: true })).task).not.toContain(VERBATIM_START);
  const customer = await run({ enabled: true, chat: CUSTOMER_CHAT });
  expect(customer.task).not.toContain(VERBATIM_START);
  expect(customer.task).not.toContain(VERIFICATION_START); // a customer chat is always off
});

test("enforce: no claim → REPORT_FINISH once, then unreported on every surface (1.3.1, 1.3.2)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const ends: TodoEnd[] = [];
  const { d, replies } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  await finishTurn(ctl);
  expect(ctl.followUps).toEqual([REPORT_FINISH]);
  expect(ctl.closes).toBe(0);
  await finishTurn(ctl);
  expect(ctl.followUps).toHaveLength(1); // never a second ask
  expect(ctl.closes).toBe(1);
  expect(rig.calls).toHaveLength(0);
  ctl.resolve!(good);
  await wait();
  expect(ends[0]!.verdict).toMatchObject({ verdict: "unreported" });
  expect(replies.find((r) => r.text.startsWith("proj finished:"))?.text).toContain("verdict: unreported");
  expect(replies.find((r) => r.text.startsWith("proj finished:"))?.priority).toBe("alert");
  expect(d.ledger.pendingDispatcherReports()[0]?.text ?? "").toContain("verdict: unreported");
  expect(d.ledger.orderFacts(ctl.order!.id)).toMatchObject({ verdict: "unreported" });
});

test("enforce: a ready claim is verified at the settle, closes, and the end holds both old and new fields (1.3.5, F.2)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const ends: TodoEnd[] = [];
  const { d, replies } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  expect(rig.calls).toHaveLength(1);
  expect(rig.calls[0]).toMatchObject({ trigger: "settle", todoId: 7, project: "proj", baseSha: head });
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await wait();
  expect(ends[0]!.verdict).toMatchObject({ verdict: "ready", claim: "ready" });
  const line = replies.find((r) => r.text.startsWith("proj finished:"));
  expect(line?.text).toContain("verdict: ready");
  expect(line?.priority).toBe("result");
  const end = d.ledger.listEvents({ kind: "dispatch_end" })[0]!.data as Record<string, unknown>;
  expect(end).toMatchObject({ ok: true, verdict: "ready", claim: "ready" });
  const facts = d.ledger.orderFacts(ctl.order!.id);
  expect(facts).toMatchObject({ verdict: "ready", headSha: head, claim: { status: "ready" } });
  expect(d.ledger.listEvents({ kind: "verify_started" })).toHaveLength(1);
});

test("enforce: a failing check sends the failure brief twice into the same session, then the verdict is failed (1.4.4)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const bad: Verification = {
    orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "fail", reason: "check failed: test",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, excerpt: "boom" }],
    findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
  };
  rig.results.push(bad);
  const ends: TodoEnd[] = [];
  const { d, replies } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  await finishTurn(ctl);
  expect(ctl.followUps).toHaveLength(2);
  expect(ctl.followUps[0]).toContain("boom");
  expect(ctl.closes).toBe(0);
  await finishTurn(ctl);
  expect(ctl.followUps).toHaveLength(2);
  expect(ctl.closes).toBe(1);
  expect(rig.calls).toHaveLength(3);
  ctl.resolve!(good);
  await wait();
  expect(ends[0]!.verdict).toMatchObject({ verdict: "failed" });
  expect(replies.find((r) => r.text.startsWith("proj finished:"))?.priority).toBe("alert");
});

test("enforce: a failed claim runs no verification and ends failed (1.3.4)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const ends: TodoEnd[] = [];
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  rig.claims.set(ctl.order!.id, claim("failed"));
  await finishTurn(ctl);
  expect(rig.calls).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await wait();
  expect(ends[0]!.verdict).toMatchObject({ verdict: "failed" });
});

test("enforce: a stall-aborted run keeps failure `stall` and records unreported (1.3.7)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const ends: TodoEnd[] = [];
  const { d } = makeDeps({ verify: rig.hub, dispatchStallMs: 40, dispatchGraceMs: 20, dispatchProgressMs: 0 });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait(400);
  expect(ctl.interrupts).toBe(1);
  expect(ends[0]).toMatchObject({ ok: false, failure: "stall", verdict: { verdict: "unreported" } });
  expect(d.ledger.orderFacts(ctl.order!.id)).toMatchObject({ verdict: "unreported" });
});

test("the stall clock is held while a verification runs (1.4.9)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  rig.results.push(async () => {
    await gate;
    return { orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok", evidence: [], findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1 };
  });
  const { d } = makeDeps({ verify: rig.hub, dispatchStallMs: 100, dispatchGraceMs: 20, dispatchProgressMs: 0 });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  rig.claims.set(ctl.order!.id, claim("ready"));
  ctl.h!.onHeartbeat!();
  ctl.h!.onTurnComplete!(good);
  ctl.h!.onSettled!();
  await wait(450); // four stall windows
  expect(ctl.followUps).toHaveLength(0); // no wrap-up
  expect(ctl.interrupts).toBe(0);
  release();
  await wait();
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await wait();
});

test("a turn in flight when the verification ends keeps the run open; the next settle closes it", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  rig.claims.set(ctl.order!.id, claim("ready"));
  ctl.active = true;
  await finishTurn(ctl);
  expect(ctl.closes).toBe(0);
  ctl.active = false;
  await finishTurn(ctl);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await wait();
});

test("no verdict and no report finish: a Codex read-only lane (1.3.6); a delivered brief (1.13.2)", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  const ends: TodoEnd[] = [];
  const { d } = makeDeps({ verify: rig.hub, providers: { ownWork: "codex" } as never });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "look around", d, 1, { start: start as never, root, todoId: 7, lane: { kind: "read-only", todoId: 7 }, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  expect(toolNames(ctl)).not.toContain("report");
  await finishTurn(ctl);
  expect(ctl.followUps).toHaveLength(0);
  expect(ctl.closes).toBe(1);
  ctl.resolve!(good);
  await wait();
  expect(ends[0]!.verdict).toBeUndefined();
  expect(d.ledger.orderFacts(ctl.order!.id).verdict).toBeUndefined();
});

test("an explicit interactive brief delivered into a live session gets no sections (1.13.2)", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub, verbatimOrder: { enabled: true, maxChars: 4000 } });
  const trace = createTrace({ ledger: d.ledger, registry: d.registry, now: () => 1000, settleCfg: () => DEFAULT_DECISION_SETTLE });
  const { ctl, start, started } = drivenStart();
  const enqueue = (brief: string) => d.ledger.addTodo({
    project: "proj", folder: dir, brief, workClass: "interactive", createdBy: "operator",
  });
  const first = enqueue("first");
  const unrelated = enqueue("independent task");
  let starts = 0;
  const run = (order: Order, handlers: RunHandlers, deps?: RunDeps) => {
    starts++;
    return start(order, handlers, deps);
  };
  await dispatchToProject("proj", first.brief, d, 1, {
    start: run as never, root, todoId: first.id, workClass: "interactive",
    cause: trace.inbound({ chatId: 1, text: "start the first task", surface: "telegram" }),
  });
  await started;
  try {
    expect(ctl.order?.task).toContain(VERIFICATION_START);
    expect(ctl.order?.task).toContain(VERBATIM_START);
    let refused: string | undefined;
    await dispatchToProject("proj", unrelated.brief, d, 1, {
      start: run as never, root, todoId: unrelated.id, workClass: "interactive",
      hooks: { onRefused: reason => { refused = reason; } },
    });
    expect(refused).toBe("busy");
    expect(d.ledger.todoById(unrelated.id)).toEqual(unrelated);
    expect(ctl.followUps).toHaveLength(0);

    let delivered: string | undefined;
    await dispatchToProject("proj", "second brief", d, 1, {
      start: run as never, root, workClass: "interactive",
      cause: trace.inbound({ chatId: 1, text: "clarify my first task", surface: "telegram" }),
      hooks: { onLaunched: (_order, mode) => { delivered = mode; } },
    });
    expect(delivered).toBe("delivered");
    expect(starts).toBe(1);
    expect(ctl.followUps.some((text) => text.includes("second brief"))).toBe(true);
    expect(ctl.followUps.join("\n")).not.toContain(VERIFICATION_START);
    expect(ctl.followUps.join("\n")).not.toContain(VERBATIM_START);
  } finally {
    ctl.resolve!(good);
    await wait();
  }
});

test("Stop hook: enforce + Claude + stopHook only; its timeout is ceil(total/1000)+60; Codex gets one stop_hook_unavailable (1.6.1, 1.6.6)", async () => {
  const { root, head } = project();
  const mk = async (mode: VerifyMode, stopHook: boolean, codex = false) => {
    const rig = fakeHub(mode, head, { stopHook: { enabled: stopHook, maxContinues: 8 }, totalTimeoutMs: 90_500 });
    const { d } = makeDeps({ verify: rig.hub, ...(codex ? { providers: { ownWork: "codex" } as never } : {}) });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "x", d, 1, { start: start as never, root });
    await wait();
    ctl.resolve!(good);
    await wait();
    return { ctl, d };
  };
  const on = await mk("enforce", true);
  expect(typeof on.ctl.h!.onStop).toBe("function");
  expect(on.ctl.h!.stopHookTimeoutS).toBe(Math.ceil(90_500 / 1000) + 60);
  expect((await mk("enforce", false)).ctl.h!.onStop).toBeUndefined();
  expect((await mk("observe", true)).ctl.h!.onStop).toBeUndefined();
  const codex = await mk("enforce", true, true);
  expect(codex.ctl.h!.onStop).toBeUndefined();
  expect(codex.d.ledger.listEvents({ kind: "stop_hook_unavailable" })).toHaveLength(1);
});

test("observe: the todo end is today's; the verification starts after onEnd; one 🔎 line only on disagreement", async () => {
  const { root, head } = project();
  const drive = async (result: "pass" | "fail") => {
    const rig = fakeHub("observe", head);
    rig.results.push({
      orderId: "x", trigger: "observe", workKind: "feature", required: ["checks"], result, reason: result === "fail" ? "check failed: test" : "ok",
      evidence: [{ kind: "check", name: "test", source: "engine", ok: result === "pass" }], findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
    });
    const ends: TodoEnd[] = [];
    const phases: string[] = [];
    let callsAtEnd = -1;
    const { d, replies } = makeDeps({ verify: rig.hub });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: {
      onQueuePhase: (phase) => phases.push(phase),
      onEnd: (e) => { callsAtEnd = rig.calls.length; phases.push("reported"); ends.push(e); },
    } });
    await wait();
    rig.claims.set(ctl.order!.id, claim("ready"));
    await finishTurn(ctl);
    expect(rig.calls).toHaveLength(0); // observe: nothing at the settle
    expect(ctl.closes).toBe(1);
    ctl.resolve!(good);
    await wait(60);
    return { rig, ends, phases, callsAtEnd, replies, d, id: ctl.order!.id };
  };
  const agree = await drive("pass");
  expect(agree.phases).toEqual(["started", "reported", "verifying", "verified"]);
  expect(agree.ends[0]!.verdict).toBeUndefined();
  expect(agree.ends[0]).toMatchObject({ ok: true });
  expect(agree.callsAtEnd).toBe(0);
  expect(agree.rig.calls).toHaveLength(1);
  expect(agree.rig.calls[0]!.trigger).toBe("observe");
  expect(agree.replies.filter((r) => r.text.includes("🔎"))).toHaveLength(0);
  expect(agree.replies.find((r) => r.text.startsWith("proj finished:"))?.text).not.toContain("verdict:");
  expect(agree.d.ledger.orderFacts(agree.id)).toMatchObject({ verdict: "ready" });
  const differ = await drive("fail");
  expect(differ.phases).toEqual(["started", "reported", "verifying", "closed"]);
  const lines = differ.replies.filter((r) => r.text.includes("🔎"));
  expect(lines).toHaveLength(1);
  expect(lines[0]!.text).toContain("claimed ready; Neo's check: failed");
  expect(differ.ends[0]!.verdict).toBeUndefined();
  expect(differ.d.ledger.orderFacts(differ.id)).toMatchObject({ verdict: "failed" });
});

test("the pipeline hands config verbatimOrder and the verify hub to every dispatch", async () => {
  const { dispatchDepsFrom } = await import("../src/engine/pipeline");
  const verbatimOrder = { enabled: true, maxChars: 123 };
  const hub = { modeFor: () => "off" } as never;
  const deps = dispatchDepsFrom({ cfg: { verbatimOrder }, verify: hub } as never);
  expect(deps.verbatimOrder).toEqual(verbatimOrder);
  expect(deps.verify).toBe(hub);
});

test("the pipeline hands config noProgress and the consult runner to every dispatch", async () => {
  const { dispatchDepsFrom } = await import("../src/engine/pipeline");
  const noProgress = { enabled: true, repeat: 3, consult: true, maxPerRun: 2, noteMaxChars: 1500, commandPattern: "x" };
  const consult = (async () => ({ ok: true, text: "" })) as never;
  const deps = dispatchDepsFrom({ cfg: { noProgress }, consult } as never);
  expect(deps.noProgress).toEqual(noProgress);
  expect(deps.consult).toBe(consult);
});

// ---- Review findings (WCCA W1 review round) ----
const POLICY_UI = {
  kind: "frozen", hash: "h2",
  policy: { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: ["ar", "en"], paths: { tests: [], docs: [], ui: ["src/ui/**"], migration: [], contract: [] } },
} as never;

test("F1: a todo's retry verifies from the todo's FIRST order base, not the new HEAD", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub });
  const a = drivenStart();
  let firstEnded!: () => void;
  const firstEnd = new Promise<void>((resolve) => (firstEnded = resolve));
  await dispatchToProject("proj", "build it", d, 1, { start: a.start as never, root, todoId: 7, hooks: { onEnd: () => firstEnded() } });
  await a.started;
  writeFileSync(join(dir, "b.ts"), "b\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "attempt one");
  const head2 = sh(dir, "rev-parse", "HEAD");
  a.ctl.resolve!({ ...good, ok: false, summary: "stalled" });
  await firstEnd;
  const b = drivenStart();
  let refused: string | undefined;
  await dispatchToProject("proj", "build it again", d, 1, { start: b.start as never, root, todoId: 7,
    hooks: { onRefused: (reason) => { refused = reason; } } });
  expect(refused).toBeUndefined();
  await b.started;
  expect(d.ledger.orderFacts(b.ctl.order!.id).baseSha).toBe(head);
  rig.claims.set(b.ctl.order!.id, claim("ready"));
  await finishTurn(b.ctl);
  expect(rig.calls.at(-1)!.baseSha).toBe(head);
  expect(head2).not.toBe(head);
  b.ctl.resolve!(good);
  await wait();
});

test("F2: verify calls carry the run's own paths only: a foreign dirty file is not among them", async () => {
  const { root, dir, head } = project();
  writeFileSync(join(dir, "foreign.ts"), "operator's own\n");
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  writeFileSync(join(dir, "mine.ts"), "mine\n");
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  const own = (rig.calls[0] as unknown as { ownPaths?: string[] }).ownPaths;
  expect(own).toContain("mine.ts");
  expect(own).not.toContain("foreign.ts");
  ctl.resolve!(good);
  await wait();
});

test("F3: the brief names the UI captures when the frozen policy has UI paths", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  (rig.hub as unknown as { freeze: () => unknown }).freeze = () => POLICY_UI;
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "restyle it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  expect(ctl.order!.task).toContain("- UI: captures in .neo/evidence/");
  ctl.resolve!(good);
  await wait();
});

test("F4: observe pins the end HEAD and tree at the end, before onEnd lets the next todo move them", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("observe", head);
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  let atEnd = "";
  await dispatchToProject("proj", "build it", d, 1, {
    start: start as never, root, todoId: 7,
    hooks: { onEnd: () => { atEnd = sh(dir, "rev-parse", "HEAD"); writeFileSync(join(dir, "next.ts"), "n\n"); sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "next todo"); } },
  });
  await wait();
  writeFileSync(join(dir, "mine.ts"), "m\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "mine");
  const mine = sh(dir, "rev-parse", "HEAD");
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  ctl.resolve!(good);
  await wait(80);
  const call = rig.calls[0] as unknown as { endHead?: string; endClean?: boolean };
  expect(atEnd).toBe(mine);
  expect(call.endHead).toBe(mine);
  expect(call.endClean).toBe(true);
});

test("F5: a cut during a verify-fix turn is a cut, even after the commit finish's first end", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("enforce", head);
  rig.results.push({
    orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "fail", reason: "check failed: test",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, excerpt: "boom" }],
    findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1,
  });
  const ends: TodoEnd[] = [];
  const { d } = makeDeps({ verify: rig.hub, commitFinish: DEFAULT_COMMIT_FINISH_CFG });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: (e) => void ends.push(e) } });
  await wait();
  writeFileSync(join(dir, "b.ts"), "b\n");
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl); // commit finish nudge
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "b");
  await finishTurn(ctl); // verify fails → follow-up
  expect(ctl.followUps.some((f) => f.includes("boom"))).toBe(true);
  ctl.resolve!({ ok: false, sessionId: "s1", summary: "cut", costUsd: 0, apiError: "overloaded" });
  await wait();
  expect(ends[0]!.ok).toBe(false);
  expect(ends[0]!.failure).toBe("api:overloaded");
});

test("F6: /kill (the control's interrupt) aborts a running verification", async () => {
  const { root, head } = project();
  const rig = fakeHub("enforce", head);
  let sig: AbortSignal | undefined;
  rig.hub.verify = (async (i: HubVerifyInput) => {
    sig = i.signal;
    await new Promise((r) => setTimeout(r, 200));
    return { orderId: i.orderId, trigger: i.trigger, workKind: "feature", required: ["checks"], result: "unavailable", reason: "aborted", evidence: [], findings: [], headSha: head, envId: "e", startedAt: 0, endedAt: 1 } as Verification;
  }) as never;
  const { d } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  rig.claims.set(ctl.order!.id, claim("ready"));
  ctl.h!.onTurnComplete!(good);
  ctl.h!.onSettled!();
  await wait(30);
  expect(sig).toBeDefined();
  expect(sig!.aborted).toBe(false);
  await d.registry.getControl(d.registry.findByName("proj")!.id)!.interrupt();
  expect(sig!.aborted).toBe(true);
  ctl.resolve!(good);
  await wait(250);
});

test("F7: after a commit finish the outcome stores the run's final tokens", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("enforce", head);
  const { d } = makeDeps({ verify: rig.hub, commitFinish: DEFAULT_COMMIT_FINISH_CFG });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7 });
  await wait();
  writeFileSync(join(dir, "b.ts"), "b\n");
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl, { ...good, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } });
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "b");
  await finishTurn(ctl);
  ctl.resolve!({ ...good, tokens: { input: 50, output: 9, cacheRead: 0, cacheCreation: 0 } });
  await wait();
  expect(d.ledger.orderFacts(ctl.order!.id).tokens).toEqual({ input: 50, output: 9, cacheRead: 0, cacheCreation: 0 });
});

test("F7: the report reply names the run's own HEAD (a code lane's worktree), not the main checkout", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("enforce", head);
  const wtRoot = mkdtempSync(join(tmpdir(), "neo-dv-wt-"));
  const { d } = makeDeps({ verify: rig.hub, lanes: { ...DEFAULT_LANES_CFG, worktreeRoot: wtRoot } });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, lane: { kind: "code", todoId: 9 } });
  await wait();
  const lane = ctl.order!.folder;
  expect(lane).not.toBe(dir);
  writeFileSync(join(lane, "l.ts"), "l\n");
  sh(lane, "add", "-A");
  sh(lane, "commit", "-qm", "lane work");
  const laneHead = sh(lane, "rev-parse", "HEAD");
  const neo = (ctl.runDeps?.mcpServers as Record<string, { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> } }>).neo;
  const out = await neo.instance._registeredTools.report!.handler({ status: "ready", summary: "ok" }, {});
  expect(out.content[0]!.text).toContain(laneHead.slice(0, 7));
  expect(out.content[0]!.text).not.toContain(head.slice(0, 7));
  ctl.resolve!(good);
  await wait();
});

// ADR-0115 P1b T13 (S6.1): no silent end in observe, and the contract line.
const observeNoClaim = async (cfg: Partial<typeof DEFAULT_VERIFY_CFG>, end: RunResult = good) => {
  const { root, head } = project();
  const rig = fakeHub("observe", head, cfg);
  const { d, replies } = makeDeps({ verify: rig.hub });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, hooks: { onEnd: () => {} } });
  await wait();
  await finishTurn(ctl);
  ctl.resolve!(end);
  await wait(60);
  return { replies, d, id: ctl.order!.id };
};

test("S6.1 observe + knob: result line and dispatcher report say 'report: none — unreported'; no 🔎 line for it", async () => {
  const r = await observeNoClaim({ observeUnreportedLine: true });
  const result = r.replies.find((x) => x.text.startsWith("proj finished:"))!;
  expect(result.text).toBe("proj finished: all done\nreport: none — unreported");
  expect(r.d.ledger.pendingDispatcherReports()[0]?.text ?? "").toContain("report: none — unreported");
  expect(r.replies.filter((x) => x.text.includes("🔎"))).toHaveLength(0);
  expect(r.d.ledger.orderFacts(r.id)).toMatchObject({ verdict: "unreported" });
});

test("S6.1 knob off: byte-identical output (the result line alone, then the 🔎 line)", async () => {
  const r = await observeNoClaim({});
  expect(r.replies.find((x) => x.text.startsWith("proj finished:"))!.text).toBe("proj finished: all done");
  expect(r.d.ledger.pendingDispatcherReports()[0]?.text ?? "").not.toContain("report: none");
  const lines = r.replies.filter((x) => x.text.includes("🔎"));
  expect(lines).toHaveLength(1);
  expect(lines[0]!.text).toContain("claimed nothing; Neo's check: unreported");
});

test("S6.1 a cut run names its failure", async () => {
  const r = await observeNoClaim({ observeUnreportedLine: true }, { ...good, ok: false, summary: "boom" });
  const result = r.replies.find((x) => x.text.startsWith("proj:"))!;
  expect(result.text).toMatch(/\nreport: none — unreported \(run cut: [a-z_:]+\)$/);
  expect(r.replies.filter((x) => x.text.includes("🔎"))).toHaveLength(0);
});

test("ADR-0115 the contract line is in the brief only with the rule on for the order's size", async () => {
  const brief = async (cfg: Partial<typeof DEFAULT_VERIFY_CFG>, size?: "quick" | "standard" | "big") => {
    const { root, head } = project();
    const rig = fakeHub("observe", head, cfg);
    const { d } = makeDeps({ verify: rig.hub });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, ...(size ? { size } : {}) });
    await wait();
    const task = ctl.order!.task;
    ctl.resolve!(good);
    await wait();
    return task;
  };
  const LINE = "Call `acceptance` first, before any code edit.";
  const on = { acceptance: { ...DEFAULT_VERIFY_CFG.acceptance, workerItems: true, minSize: "standard" as const } };
  expect(await brief(on, "standard")).toContain(LINE);
  expect(await brief(on, "big")).toContain(LINE);
  expect(await brief(on, "quick")).not.toContain(LINE);
  expect(await brief({}, "standard")).not.toContain(LINE);
});

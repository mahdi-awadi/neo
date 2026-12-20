// Plan v2 Q.1: the result of a code order links its evidence (an engine-written file sent with send_file).
// Knob `resultEvidence.enabled` off = today's output, byte for byte. Harness copied from dispatch-verify.test.ts.
import { test, expect } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { workerSelection } from "../src/engine/context-policy";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Claim, Verification } from "../src/engine/verdict";
import { DEFAULT_PROOF_CFG } from "../src/engine/proof-cfg";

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


const ON = { ...DEFAULT_PROOF_CFG.resultEvidence, enabled: true };

test("a slow evidence upload cannot retain the slot after the observation is recorded", async () => {
  const { root, dir, head } = project();
  const rig = fakeHub("observe", head, { evidenceDir: mkdtempSync(join(tmpdir(), "neo-ev-")) });
  const delivery = Promise.withResolvers<void>();
  const order: string[] = [];
  let path = "";
  const { d } = makeDeps({
    verify: rig.hub, resultEvidence: () => ON,
    sendFile: async (_chat, file) => { path = file; order.push("sending"); await delivery.promise; },
  });
  const todo = d.ledger.addTodo({ project: "proj", folder: dir, brief: "build", workClass: "background", createdBy: "company" });
  const { ctl, start, started } = drivenStart();
  try {
    await dispatchToProject("proj", "build", d, 1, {
      root, start: start as never, todoId: todo.id, hooks: {
        onLaunched: orderId => {
          d.ledger.updateTodo(todo.id, { status: "running", orderId });
          if (!d.ledger.requireTodoFinalization({ orderId, todoId: todo.id }, Date.now())) throw Error("missing hold");
        },
        onEnd: () => { order.push("end"); d.ledger.updateTodo(todo.id, { status: "done" }); },
        onFinalized: () => { order.push("final"); },
      },
    });
    await started;
    rig.claims.set(ctl.order!.id, claim("ready"));
    await finishTurn(ctl);
    ctl.resolve!(good);
    await waitForObservation("evidence sent", () => !!path);
    expect(existsSync(path)).toBe(true);
    expect(d.ledger.orderFacts(ctl.order!.id).verdict).toBeDefined();
    await waitForObservation("finalize while upload is pending", () => order.includes("final"));
    expect(order).toEqual(["end", "sending", "final"]);
  } finally { delivery.resolve(); }
});

async function runOnce(mode: VerifyMode, opts: { evidence?: boolean; chat?: number; commit?: boolean } = {}) {
  const { root, dir, head } = project();
  const evDir = mkdtempSync(join(tmpdir(), "neo-ev-"));
  const rig = fakeHub(mode, head, { evidenceDir: evDir });
  const files: Array<{ chatId: number; path: string; caption?: string }> = [];
  const { d, replies } = makeDeps({
    verify: rig.hub,
    customerSandboxCheck: () => undefined,
    sendFile: (chatId, path, caption) => void files.push({ chatId, path, caption }),
    ...(opts.evidence ? { resultEvidence: () => ON } : {}),
  });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, opts.chat ?? 1, { start: start as never, root, todoId: 7, hooks: { onEnd: () => {} } });
  await wait();
  if (opts.commit !== false) {
    writeFileSync(join(dir, "b.ts"), "b\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "b");
    const now = sh(dir, "rev-parse", "HEAD");
    rig.results.push({
      orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "pass", reason: "ok",
      evidence: [{ kind: "check", name: "test", source: "engine", ok: true }], findings: [], headSha: now, envId: "e", startedAt: 0, endedAt: 1,
    });
  }
  rig.claims.set(ctl.order!.id, claim("ready"));
  await finishTurn(ctl);
  ctl.resolve!({ ...good, costUsd: 0.5 });
  // Wait for the result line, then for anything after it (the observe check and its file).
  for (let i = 0; i < 200 && !replies.some((x) => x.text.startsWith("proj finished:")); i++) await wait(10);
  await wait(150);
  return { replies, files, d, id: ctl.order!.id, evDir };
}

test("Q.1 enforce + knob: the result line links the evidence, and one evidence file is sent", async () => {
  const r = await runOnce("enforce", { evidence: true });
  const line = r.replies.find((x) => x.text.startsWith("proj finished:"))!;
  expect(line.text).toContain("verdict: ready");
  expect(line.text).toMatch(/\n📎 evidence: verdict ready · checks 1\/1 passed · 1 commit · \$0\.50 \(file sent\)$/);
  expect(r.files).toHaveLength(1);
  expect(r.files[0]!.path.startsWith(r.evDir)).toBe(true);
  expect(existsSync(r.files[0]!.path)).toBe(true);
  const text = readFileSync(r.files[0]!.path, "utf8");
  expect(text).toContain("# Evidence: proj, todo #7");
  expect(text).toContain("- check test: passed");
  expect(r.files[0]!.caption).toContain("evidence: verdict ready");
}, 30_000);

test("Q.1 knob off: byte-identical result line, no file", async () => {
  const off = await runOnce("enforce");
  const line = off.replies.find((x) => x.text.startsWith("proj finished:"))!;
  expect(line.text).not.toContain("evidence");
  expect(off.files).toHaveLength(0);
  const on = await runOnce("enforce", { evidence: true });
  const onLine = on.replies.find((x) => x.text.startsWith("proj finished:"))!;
  const mask = (t?: string) => (t ?? "").replace(/[0-9a-f]{7,40}/g, "SHA");
  expect(mask(onLine.text.split("\n📎")[0])).toBe(mask(line.text));
  expect(mask(off.d.ledger.pendingDispatcherReports()[0]?.text)).toBe(mask(on.d.ledger.pendingDispatcherReports()[0]?.text));
}, 30_000);

test("Q.1 observe + knob: the result line is unchanged; the file goes out after the check", async () => {
  const r = await runOnce("observe", { evidence: true });
  const line = r.replies.find((x) => x.text.startsWith("proj finished:"))!;
  expect(line.text).toBe("proj finished: all done");
  expect(r.files).toHaveLength(1);
  expect(r.files[0]!.caption).toContain("evidence: verdict ready");
}, 30_000);

test("Q.1 a run with no commit and verify off sends nothing (not a code order)", async () => {
  const r = await runOnce("off", { evidence: true, commit: false });
  expect(r.files).toHaveLength(0);
  expect(r.replies.find((x) => x.text.startsWith("proj finished:"))!.text).toBe("proj finished: all done");
}, 30_000);

test("Q.1 verify off, a run with a commit: evidence of the commit and the spend", async () => {
  const r = await runOnce("off", { evidence: true });
  expect(r.replies.find((x) => x.text.startsWith("proj finished:"))!.text).toBe("proj finished: all done\n📎 evidence: 1 commit · $0.50 (file sent)");
  expect(r.files).toHaveLength(1);
}, 30_000);

test("Q.1 a customer order never gets an evidence file", async () => {
  const r = await runOnce("off", { evidence: true, chat: CUSTOMER_CHAT });
  expect(r.files).toHaveLength(0);
}, 30_000);

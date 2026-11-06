// ADR-0093: a customer dispatch always runs as a fenced customer session of its own, beside the main lane.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dispatchToProject, CUSTOMER_CHAT, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { customerPreamble, DEFAULT_CUSTOMER_SESSIONS_CFG } from "../src/engine/customer-session";
import type { RunResult, RunDeps } from "../src/engine/session-runner";
import type { Order } from "../src/types";

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const replies: Array<{ chat: number; text: string }> = [];
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (chat, text) => void replies.push({ chat, text }),
    askApproval: async () => "deny",
    ...over,
  };
  return { d, replies };
}
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function recordingStart(opts: { throwOnStart?: boolean } = {}) {
  const runs: Array<{ order: Order; deps: RunDeps; finish: (r?: Partial<RunResult>) => void }> = [];
  const start = (order: Order, _h: unknown, deps: RunDeps) => {
    if (opts.throwOnStart) throw new Error("no worker");
    let finish!: (r?: Partial<RunResult>) => void;
    const done = new Promise<RunResult>((res) => (finish = (r) => res({ ok: true, sessionId: `s-${runs.length}`, summary: "done", costUsd: 0, ...r })));
    runs.push({ order: { ...order }, deps, finish });
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, close: () => {}, active: () => true, done };
  };
  return { runs, start };
}

function project(git = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-dc-"));
  const folder = join(root, "gold");
  mkdirSync(folder);
  if (git) {
    const g = (...a: string[]) => spawnSync("git", ["-C", folder, ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "dev"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    writeFileSync(join(folder, "a.txt"), "a\n"); g("add", "-A"); g("commit", "-qm", "init");
  }
  return { root, folder };
}

/** The project's main session, mid-turn. */
function busyMain(d: DispatchDeps, folder: string, sdk = "") {
  const followUps: string[] = [];
  const s = d.registry.add({ id: "main", source: "neo", folder, task: "build", chatId: SUB_CHAT, createdAt: 0 }, 0);
  if (sdk) d.registry.setSdkSessionId(s.id, sdk);
  let queued = 0;
  d.registry.attachControl(s.id, { followUp: (t: string) => void followUps.push(t), interrupt: async () => {}, queued: () => queued, active: () => true } as never);
  return { s, followUps, queued: () => queued };
}

test("CF.7 a customer dispatch while the main session is in a turn enters nothing and marks nothing", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  const main = busyMain(d, folder);
  const { runs, start } = recordingStart();
  await dispatchToProject("gold", "what is the status?", d, CUSTOMER_CHAT, { start: start as never, root });
  await settle();
  expect(main.followUps).toEqual([]);
  expect(main.queued()).toBe(0);
  expect(runs).toHaveLength(1);
  expect(d.registry.get(main.s.id)?.customerDriven).toBeUndefined();
  expect(d.registry.list().map((s) => s.name)).toContain("gold-customer");
  expect(d.registry.findByFolder(folder)?.id).toBe(main.s.id);
});

test("CF.8 an idle main session with a sdk id is not resumed; the order is a customer order", async () => {
  const { root, folder } = project();
  const { d } = makeDeps();
  d.ledger.recordOrder({ id: "old", source: "neo", folder, task: "x", chatId: SUB_CHAT, createdAt: 0 });
  d.ledger.recordSession("old", "sdk-main");
  const main = d.registry.add({ id: "main", source: "neo", folder, task: "build", chatId: SUB_CHAT, createdAt: 0 }, 0);
  d.registry.setSdkSessionId(main.id, "op-1");
  d.registry.setStatus(main.id, "idle");
  const before = d.ledger.lastSessionFor(folder, SUB_CHAT);
  const { runs, start } = recordingStart();
  await dispatchToProject("gold", "answer", d, CUSTOMER_CHAT, { start: start as never, root });
  await settle();
  expect(runs[0]!.deps.resume).toBeUndefined();
  expect(runs[0]!.order.chatId).toBe(CUSTOMER_CHAT);
  runs[0]!.finish({ sessionId: "cust-sess" });
  await settle();
  expect(d.ledger.lastSessionFor(folder, SUB_CHAT)).toBe(before);
  expect(d.registry.get(main.id)?.sdkSessionId).toBe("op-1");
  expect(d.registry.get(main.id)?.status).toBe("idle");
});

test("CF.9 no kind is read-only in the project folder; code runs in a customer/ worktree", async () => {
  const p = project(true);
  const wtRoot = mkdtempSync(join(tmpdir(), "neo-dc-wt-"));
  const { d } = makeDeps({ lanes: { enabled: true, maxSidePerProject: 1, maxDispatchesHost: 3, worktreeRoot: wtRoot, noLaneClassifier: "none" } as never });
  const a = recordingStart();
  await dispatchToProject("gold", "look", d, CUSTOMER_CHAT, { start: a.start as never, root: p.root });
  await settle();
  expect(a.runs[0]!.deps.lane).toEqual({ kind: "read-only", projectFolder: p.folder, customer: true });
  expect(a.runs[0]!.order.folder).toBe(p.folder);
  a.runs[0]!.finish();
  await settle();
  const ends: Array<{ lane?: { branch: string } }> = [];
  await dispatchToProject("gold", "fix", d, CUSTOMER_CHAT, { start: a.start as never, root: p.root, lane: { kind: "code", todoId: 5 }, hooks: { onEnd: (e) => void ends.push(e as never) } });
  await settle(60);
  expect(a.runs[1]!.deps.lane).toEqual({ kind: "code", projectFolder: p.folder, todoId: 5, customer: true });
  expect(a.runs[1]!.order.folder).toBe(join(wtRoot, "gold-side-5"));
  a.runs[1]!.finish();
  await settle(100);
  expect(ends[0]?.lane?.branch).toBe("customer/5");
});

test("CF.10 refusals start nothing and record customer_fence", async () => {
  const cases: Array<[string, Partial<DispatchDeps>, { kind: "code" | "read-only" }, boolean]> = [
    ["codex code", { providers: { ownWork: "codex" } as never }, { kind: "code" }, true],
    ["non-git code", {}, { kind: "code" }, false],
    ["off", { customerSessions: { ...DEFAULT_CUSTOMER_SESSIONS_CFG, maxPerProject: 0 } }, { kind: "read-only" }, false],
  ];
  for (const [, over, lane, git] of cases) {
    const p = project(git);
    const { d } = makeDeps(over);
    const { runs, start } = recordingStart();
    const refused: string[] = [];
    const out = await dispatchToProject("gold", "x", d, CUSTOMER_CHAT, { start: start as never, root: p.root, lane, hooks: { onRefused: (r) => void refused.push(r) } });
    expect(out.startsWith("Not started:")).toBe(true);
    expect(runs).toHaveLength(0);
    expect(refused).toEqual(["customer_fence"]);
    expect(d.registry.list()).toHaveLength(0);
  }
});

test("CF.10b a second customer session waits (customer_wait), not kept", async () => {
  const p = project();
  const { d } = makeDeps();
  const { runs, start } = recordingStart();
  await dispatchToProject("gold", "one", d, CUSTOMER_CHAT, { start: start as never, root: p.root });
  const refused: string[] = [];
  const out = await dispatchToProject("gold", "two", d, CUSTOMER_CHAT, { start: start as never, root: p.root, hooks: { onRefused: (r) => void refused.push(r) } });
  expect(out).toContain("Not started now:");
  expect(out).toContain("The brief was not kept.");
  expect(refused).toEqual(["customer_wait"]);
  expect(runs).toHaveLength(1);
});

test("CF.11 the started brief begins with the customer preamble, env and the write block", async () => {
  const p = project();
  const { d } = makeDeps();
  const { runs, start } = recordingStart();
  await dispatchToProject("gold", "answer the customer", d, CUSTOMER_CHAT, { start: start as never, root: p.root });
  await settle();
  expect(runs[0]!.order.task).toContain(customerPreamble("read-only", "gold"));
  expect(runs[0]!.deps.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  expect(runs[0]!.deps.blockOutsideWrites).toBe(true);
});

test("CF.12 + CF.13 no dispatcher report on ok, failed or failed-start; the result goes to the customer chat; the entry is removed", async () => {
  for (const mode of ["ok", "fail", "throw"] as const) {
    const p = project();
    const { d, replies } = makeDeps();
    const company = d.registry.add({ id: "co", source: "neo", folder: "/home/neo/agent", task: "", chatId: 1, createdAt: 0 }, 0);
    const delivered: string[] = [];
    d.registry.attachControl(company.id, { followUp: (t: string) => void delivered.push(t), interrupt: async () => {}, queued: () => 0, active: () => false } as never);
    const { runs, start } = recordingStart({ throwOnStart: mode === "throw" });
    await dispatchToProject("gold", "x", d, CUSTOMER_CHAT, { start: start as never, root: p.root });
    await settle();
    if (mode !== "throw") {
      expect(d.registry.list().some((s) => s.lane?.customer)).toBe(true);
      runs[0]!.finish(mode === "fail" ? { ok: false, summary: "broke" } : {});
      await settle(60);
    }
    expect(d.ledger.pendingDispatcherReports()).toHaveLength(0);
    expect(delivered).toEqual([]);
    expect(replies.some((r) => r.chat === CUSTOMER_CHAT && /gold-customer/.test(r.text))).toBe(true);
    expect(d.registry.list().some((s) => s.lane?.customer)).toBe(false);
  }
});

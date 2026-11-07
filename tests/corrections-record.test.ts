// Recording corrections (WCCA W7 T30, spec §10.1, C.1-C.3): a pointer, never text; never blocks a run.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteCorrection, noteDenyCorrection, patientApproval } from "../src/engine/escalation";
import { handleCommand } from "../src/engine/commands";
import { handleMessage } from "../src/engine/pipeline";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { openTrustStore } from "../src/engine/trust";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";
import type { Order } from "../src/types";

const patience = { approvalRemindMs: 0, approvalTimeoutMs: 0 };
const say = () => {};

test("C.1 an operator Deny calls onOperatorDeny once; an Allow does not", async () => {
  let n = 0;
  await patientApproval(async () => "deny", "r", { patience, say, onOperatorDeny: () => void n++ });
  await patientApproval(async () => "allow", "r", { patience, say, onOperatorDeny: () => void n++ });
  expect(n).toBe(1);
});

test("C.1 a timeout deny and an aborted run are not corrections", async () => {
  let n = 0;
  const never = (signal: AbortSignal) => new Promise<"allow" | "deny">((res) => signal.addEventListener("abort", () => res("deny")));
  await patientApproval(never, "r", { patience: { approvalRemindMs: 0, approvalTimeoutMs: 5 }, say, onOperatorDeny: () => void n++ });
  const ac = new AbortController();
  const p = patientApproval(never, "r", { patience, say, onOperatorDeny: () => void n++, signal: ac.signal });
  ac.abort();
  await p;
  expect(n).toBe(0);
});

test("C.1 a throwing onOperatorDeny does not change the verdict", async () => {
  const v = await patientApproval(async () => "deny", "r", { patience, say, onOperatorDeny: () => { throw new Error("x"); } });
  expect(v).toBe("deny");
});

test("C.1 the deny row holds tool and pattern, no text; the group key and event follow", () => {
  const ledger = openLedger(":memory:");
  const env = { ledger, now: () => 1000 };
  const id = noteDenyCorrection(env, { tool: "Bash", input: { command: "git push origin main" }, project: "alpha", folder: "/w/alpha", orderId: "o1", threadId: 4 });
  const [row] = ledger.correctionsSince(0);
  expect(row).toMatchObject({ id, kind: "deny", project: "alpha", tool: "Bash", pattern: "git push", orderId: "o1", threadId: 4, at: 1000, groupKey: "deny|alpha|Bash|git push" });
  expect(row!.note).toBeUndefined();
  expect(ledger.listEvents({ kind: "correction_recorded" })).toHaveLength(1);
});

test("C.1 a secret-shaped pattern becomes the tool name", () => {
  const ledger = openLedger(":memory:");
  noteDenyCorrection({ ledger, now: () => 1 }, { tool: "Bash", input: { command: "git sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }, project: "a", folder: "/w/a" });
  expect(ledger.correctionsSince(0)[0]!.pattern).toBe("Bash");
});

test("C.1 customer work and corrections.record=false record none; a ledger fault does not throw", () => {
  const ledger = openLedger(":memory:");
  const base = { tool: "Bash", input: { command: "rm -rf x" }, project: "a", folder: "/w/a" };
  expect(noteDenyCorrection({ ledger, now: () => 1 }, { ...base, customer: true })).toBeUndefined();
  expect(noteDenyCorrection({ ledger, cfg: { record: false, followUpWindowMs: 0 }, now: () => 1 }, base)).toBeUndefined();
  const broken: any = { recordCorrection: () => { throw new Error("db"); }, recordEvent: () => {} };
  expect(() => noteCorrection({ ledger: broken, now: () => 1 }, { kind: "kill", project: "a" })).not.toThrow();
  expect(ledger.correctionsSince(0)).toHaveLength(0);
});

function order(folder: string, source: "neo" | "customer" = "neo"): Order {
  return { id: `o-${folder}`, folder, task: "t", source, chatId: 1, createdAt: 0 } as Order;
}
function cmdDeps() {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const deps: any = { registry, ledger, trust: openTrustStore(":memory:"), cfg: { providers: { ownWork: "claude" } }, now: () => 5000 };
  return { ledger, registry, deps };
}

test("C.2 /kill records one kill row; the company and an unknown name record none", () => {
  const { ledger, registry, deps } = cmdDeps();
  registry.add(order("/w/alpha"), 0);
  const company = registry.add({ ...order("/w/co"), source: "neo" } as Order, 0);
  registry.setDefault(company.id);
  handleCommand("/kill nope", 1, deps);
  handleCommand(`/kill ${company.name}`, 1, deps);
  expect(ledger.correctionsSince(0)).toHaveLength(0);
  const alpha = registry.list().find((s) => s.order.folder === "/w/alpha")!;
  handleCommand(`/kill ${alpha.name}`, 1, deps);
  const rows = ledger.correctionsSince(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "kill", project: alpha.name, folder: "/w/alpha", orderId: "o-/w/alpha", groupKey: `kill|${alpha.name}`, at: 5000 });
});

function pipeDeps(corrections?: any) {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const followUps: string[] = [];
  const start = () => ({ followUp: (t: string) => void followUps.push(t), interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done: new Promise<never>(() => {}), steersMidTurn: true });
  const deps: any = {
    cfg: { contextPolicy: { handoffTimeoutMs: 0 }, workers: {}, ...(corrections ? { corrections } : {}) }, ledger, registry, meter: undefined,
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "allow", start, now: () => 10_000,
  };
  return { ledger, registry, deps, followUps };
}

async function followUp(window: number | undefined, resultAt: number | undefined) {
  const { ledger, registry, deps } = pipeDeps(window === undefined ? undefined : { record: true, followUpWindowMs: window });
  const s = registry.add(order(mkdtempSync(join(tmpdir(), "corr-"))), 0);
  registry.setStatus(s.id, "running");
  if (resultAt !== undefined) ledger.insertMessage({ chatId: 1, role: "assistant", content: "done", at: resultAt, project: s.name, kind: "result" });
  registry.setFocus(1, s.id, "once");
  await handleMessage("also fix the footer", 1, deps, "neo", { msgId: 77, threadId: 3 });
  return { rows: ledger.correctionsSince(0), name: s.name };
}

test("C.3 with the window 0 (the default) no follow_up row", async () => {
  expect((await followUp(undefined, 9_000)).rows).toHaveLength(0);
});

test("C.3 inside the window after the result: one follow_up with the message id; outside: none", async () => {
  const hit = await followUp(5_000, 9_000);
  expect(hit.rows).toHaveLength(1);
  expect(hit.rows[0]).toMatchObject({ kind: "follow_up", project: hit.name, msgId: 77, threadId: 3, groupKey: `text|${hit.name}` });
  expect((await followUp(5_000, 1_000)).rows).toHaveLength(0);
  expect((await followUp(5_000, undefined)).rows).toHaveLength(0);
});

test("C.1 pipeline wiring: an operator Deny of a worker's tool call records one deny row", async () => {
  const { ledger, deps } = pipeDeps();
  let h: any;
  deps.start = (_o: Order, handlers: unknown) => ((h = handlers), { followUp() {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done: new Promise<never>(() => {}) });
  deps.cfg = { ...deps.cfg, providers: { ownWork: "claude" }, models: DEFAULT_MODELS, faults: DEFAULT_FAULTS, health: DEFAULT_HEALTH, updates: DEFAULT_UPDATES, workerShell: DEFAULT_WORKER_SHELL, workerEnv: {} };
  deps.askApproval = async () => "deny";
  const dir = mkdtempSync(join(tmpdir(), "corr-"));
  await handleMessage(`/open ${dir} go`, 3, deps);
  await h.onEscalation("risky shell command: git push", undefined, { tool: "Bash", input: { command: "git push" } });
  const rows = ledger.correctionsSince(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "deny", tool: "Bash", pattern: "git push" });
});

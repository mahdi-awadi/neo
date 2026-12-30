// ADR-0093: the placement seam, its config and the customer lane flag.
import { test, expect } from "bun:test";
import { deliverToSession } from "../src/engine/pipeline";
import { handleCommand, selectProject } from "../src/engine/commands";
import { deliverIntoFolder } from "../src/engine/reply-routing";
import { openLedger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";
import { createRegistry } from "../src/engine/registry";
import { createLaneWorktree } from "../src/engine/lane-worktree";
import {
  CUSTOMER_ENV,
  CUSTOMER_SESSION_REFUSAL,
  DEFAULT_CUSTOMER_SESSIONS_CFG,
  NO_DISPATCHER,
  customerMergeBrief,
  customerPreamble,
  customerSessionName,
  placeCustomerBrief,
  readCustomerSessionsCfg,
  type CustomerPlaceInput,
  type CustomerSessionsCfg,
} from "../src/engine/customer-session";
import type { Order } from "../src/types";

test("CF.1 the config reader keeps the defaults for bad values", () => {
  expect(readCustomerSessionsCfg(undefined)).toEqual({ maxPerProject: 1, defaultKind: "read-only", branchPrefix: "customer/" });
  for (const bad of [{ maxPerProject: -1 }, { maxPerProject: 1.5 }, { defaultKind: "write" }, { branchPrefix: "" },
                     { branchPrefix: "customer" }, { branchPrefix: "cu stomer/" }, { branchPrefix: "../x/" }])
    expect(readCustomerSessionsCfg(bad)).toEqual(DEFAULT_CUSTOMER_SESSIONS_CFG);
  expect(readCustomerSessionsCfg({ maxPerProject: 0 }).maxPerProject).toBe(0);
  expect(readCustomerSessionsCfg({ defaultKind: "test", branchPrefix: "cust/" })).toEqual({ maxPerProject: 1, defaultKind: "test", branchPrefix: "cust/" });
});

test("CF.2 placeCustomerBrief: first match wins", () => {
  const cfg = DEFAULT_CUSTOMER_SESSIONS_CFG, lanes = { maxDispatchesHost: 3 };
  const base: CustomerPlaceInput = { codex: false, gitRepo: true, running: 0, hostRunning: 0 };
  const rows: Array<[Partial<CustomerPlaceInput>, Partial<CustomerSessionsCfg>, "start" | "wait" | "refuse"]> = [
    [{}, { maxPerProject: 0 }, "refuse"], [{ codex: true, kind: "code" }, {}, "refuse"], [{ codex: true, kind: "read-only" }, {}, "refuse"],
    [{ kind: "code", gitRepo: false }, {}, "refuse"], [{ kind: "read-only", gitRepo: false }, {}, "start"],
    [{ hold: "engine reloading" }, {}, "wait"], [{ running: 1 }, {}, "wait"], [{ hostRunning: 3 }, {}, "wait"],
  ];
  for (const [i, c, want] of rows) expect(Object.keys(placeCustomerBrief({ ...base, ...i }, { ...cfg, ...c }, lanes))[0]).toBe(want);
  expect(placeCustomerBrief(base, cfg, lanes)).toEqual({ start: { kind: "read-only", worktree: false } });
  expect(placeCustomerBrief({ ...base, kind: "code" }, cfg, lanes)).toEqual({ start: { kind: "code", worktree: true } });
  // Security review: ops and test are refused for customers (their shell is not confined to the session).
  expect(placeCustomerBrief(base, { ...cfg, defaultKind: "test" }, lanes)).toHaveProperty("refuse");
  expect(placeCustomerBrief({ ...base, kind: "ops" }, cfg, lanes)).toHaveProperty("refuse");
  // A missing OS sandbox and a protected target refuse before anything else.
  expect(placeCustomerBrief({ ...base, sandboxMissing: "bwrap not installed" }, cfg, lanes)).toHaveProperty("refuse");
  expect(placeCustomerBrief({ ...base, protectedTarget: "never Neo's repo" }, cfg, lanes)).toHaveProperty("refuse");
});

test("a refusal outranks a wait (row order)", () => {
  const r = placeCustomerBrief({ codex: true, kind: "code", gitRepo: true, running: 5, hostRunning: 9, hold: "x" }, DEFAULT_CUSTOMER_SESSIONS_CFG, { maxDispatchesHost: 3 });
  expect("refuse" in r).toBe(true);
});

function order(folder: string): Order {
  return { id: crypto.randomUUID(), source: "neo", folder, task: "t", chatId: 1, createdAt: 1 };
}

test("registry: a customer lane is named <project>-customer, marked customerDriven, and is not a main entry", () => {
  const reg = createRegistry();
  const a = reg.add(order("/home/gold"), 1, { lane: { kind: "code", projectFolder: "/home/gold", customer: true } });
  expect(a.name).toBe("gold-customer");
  expect(a.customerDriven).toBe(true);
  const b = reg.add(order("/home/gold"), 2, { lane: { kind: "read-only", projectFolder: "/home/gold", customer: true } });
  expect(b.name).toBe("gold-customer-2");
  expect(reg.findByFolder("/home/gold")).toBeUndefined();
  const side = reg.add(order("/home/gold"), 3, { lane: { kind: "ops", projectFolder: "/home/gold" } });
  expect(side.name).toBe("gold-side-ops");
  expect(side.customerDriven).toBeUndefined();
});

test("createLaneWorktree: branchPrefix makes customer/<key>, default stays side/<key>", () => {
  const calls: string[][] = [];
  const run = (_cwd: string, args: string[]): string | undefined => {
    calls.push(args);
    if (args[0] === "rev-parse" && args.includes("--verify")) return undefined; // the branch does not exist yet
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return "dev\n";
    if (args[0] === "rev-parse") return "abc123\n";
    if (args[0] === "worktree") return "";
    return undefined;
  };
  const root = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "cf-wt-"));
  const wt = createLaneWorktree("/home/gold", "k1", root, run as never, { branchPrefix: "customer/" });
  if ("error" in wt) throw new Error(wt.error);
  expect(wt.branch).toBe("customer/k1");
  expect(calls.some((c) => c[0] === "worktree" && c[1] === "add" && c[2] === "-b" && c[3] === "customer/k1")).toBe(true);
  calls.length = 0;
  const wt2 = createLaneWorktree("/home/gold", "k2", root, run as never);
  if ("error" in wt2) throw new Error(wt2.error);
  expect(wt2.branch).toBe("side/k2");
});

test("customerMergeBrief names the branch, base and todo id only", () => {
  const b = customerMergeBrief("customer/k1", "dev", 7);
  expect(b).toContain("customer/k1");
  expect(b).toContain("dev");
  expect(b).toContain("#7");
});

test("customerPreamble names the kind, worktree and the fence", () => {
  const p = customerPreamble("code", "gold", { path: "/tmp/neo-lanes/gold-side-k1", branch: "customer/k1", base: "dev" });
  expect(p).toContain("code");
  expect(p).toContain("/tmp/neo-lanes/gold-side-k1");
  expect(p).toContain("customer/k1");
  expect(p).toMatch(/no operator tools/i);
  expect(p).toMatch(/risky actions are denied/i);
  expect(p).toMatch(/result goes to the operator/i);
  expect(customerPreamble("read-only", "gold")).not.toContain("customer/");
});

test("constants: name, env and the dispatcher that delivers nowhere", async () => {
  expect(customerSessionName("gold")).toBe("gold-customer");
  expect(CUSTOMER_ENV).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  expect(await NO_DISPATCHER.deliver("x", { wake: true })).toBe(true);
});

// ── Task 6: never the other way (CF.14-CF.16) ───────────────────────────────────────────────────
function withCustomer() {
  const registry = createRegistry();
  const main = registry.add({ id: "m", source: "neo", folder: "/home/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  const cust = registry.add({ id: "c", source: "neo", folder: "/home/gold", task: "t", chatId: -1, createdAt: 0 }, 0, { lane: { kind: "read-only", projectFolder: "/home/gold", customer: true } });
  return { registry, main, cust };
}

test("CF.14 deliverToSession refuses a customer session before any follow-up or start", async () => {
  const { registry, cust } = withCustomer();
  const calls: string[] = [];
  registry.attachControl(cust.id, { followUp: () => void calls.push("followUp"), interrupt: async () => {}, queued: () => 0, active: () => true } as never);
  const out = await deliverToSession(cust, "hi", 7, { registry } as never, undefined, { now: () => 1, start: (() => { calls.push("start"); throw new Error("no"); }) as never });
  expect(out).toEqual({ kind: "refused", text: CUSTOMER_SESSION_REFUSAL("gold-customer") });
  expect(calls).toEqual([]);
});

test("CF.15 /use, /pin and a tapped project leave the focus unset and reply with the refusal", () => {
  const { registry, cust } = withCustomer();
  const d = { registry, ledger: openLedger(":memory:"), trust: openTrustStore(":memory:"), now: () => 1 } as never;
  const refusal = CUSTOMER_SESSION_REFUSAL("gold-customer");
  expect(handleCommand("/use gold-customer", 7, d)!.text).toBe(refusal);
  expect(handleCommand("/pin gold-customer", 7, d)!.text).toBe(refusal);
  expect(registry.getFocus(7)).toBeUndefined();
  expect(selectProject(cust.id, 7, d).text).toBe(refusal);
  expect(registry.getFocus(7)).toBeUndefined();
});

test("CF.16 a folder delivery focuses the main entry, never the customer one", () => {
  const { registry, main } = withCustomer();
  const ledger = openLedger(":memory:");
  deliverIntoFolder({ registry, ledger } as never, "/home/gold", 7, "x");
  expect(registry.getFocus(7)?.session.id).toBe(main.id);
  expect(registry.findByFolder("/home/gold")?.id).toBe(main.id);
});

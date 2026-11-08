// WCCA W6 T17 (spec §9, §11): the todo carries its change-set leg; one open todo per leg; the LegQueue wrapper.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { CUSTOMER_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { createLegQueue, createTodoQueue } from "../src/engine/todo-queue";
import type { ChangesetPlan } from "../src/engine/changeset-types";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "neo-todo-leg-"));
  mkdirSync(join(root, "shop"));
  const ledger = openLedger(":memory:");
  const plan: ChangesetPlan = { v: 1, title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], legs: [], catalog: {}, policies: {} };
  const ins = ledger.insertChangeset(
    { title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], plan, planHash: "h", proposedBy: "company" },
    [{ key: "provider", seq: 1, project: "shop", folder: join(root, "shop"), role: "provider", after: [] }], 1,
  );
  const legId = ledger.legsOf("id" in ins ? ins.id : ins.existing)[0]!.id;
  const registry = createRegistry();
  const deps: DispatchDeps = {
    ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", workRoot: root,
  };
  const never = () => ({ followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done: new Promise<never>(() => {}) });
  const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: never as never, now: () => 1_000 } });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  return { ledger, deps, queue, legId };
}
const P = { project: "shop", brief: "do the leg", workClass: "background" as const };

test("submit stores changesetLegId on the todo and the ledger finds it as the leg's open todo", async () => {
  const { ledger, deps, queue, legId } = setup();
  await queue.submit({ ...P, changesetLegId: legId, engineSize: "standard", workKind: "contract" }, deps, 1);
  const open = ledger.openTodoForLeg(legId);
  expect(open?.changesetLegId).toBe(legId);
  expect(open?.workKind).toBe("contract");
  expect(ledger.legByTodo(open!.id)?.id).toBe(legId);
});

test("a second submit for the same leg makes no todo and names the open one", async () => {
  const { ledger, deps, queue, legId } = setup();
  await queue.submit({ ...P, changesetLegId: legId }, deps, 1);
  const first = ledger.openTodoForLeg(legId)!;
  const out = await queue.submit({ ...P, changesetLegId: legId }, deps, 1);
  expect(out).toContain(`#${first.id}`);
  expect(out).toContain("no second one was made");
  expect(ledger.listTodos({ folder: first.folder, statuses: ["queued", "running"] })).toHaveLength(1);
});

test("a customer chat never queues a leg", async () => {
  const { ledger, deps, queue, legId } = setup();
  const out = await queue.submit({ ...P, changesetLegId: legId }, deps, CUSTOMER_CHAT);
  expect(out).toContain("operator work");
  expect(ledger.openTodoForLeg(legId)).toBeUndefined();
});

test("a todo without a leg is unchanged: no changesetLegId on the row", async () => {
  const { ledger, deps, queue } = setup();
  await queue.submit(P, deps, 1);
  const t = ledger.listTodos({ statuses: ["queued", "running"] })[0]!;
  expect("changesetLegId" in t).toBe(false);
});

test("LegQueue: submit passes the leg fields with the launcher's deps and chat; retry and cancel delegate; a customer launcher is refused", async () => {
  const calls: unknown[][] = [];
  const queue = {
    submit: async (...a: unknown[]) => (calls.push(a), "ok"),
    retry: (id: number) => `retry ${id}`, cancel: (id: number) => `cancel ${id}`,
  };
  const deps = {} as DispatchDeps;
  const lq = createLegQueue(queue as never, () => ({ deps, replyChat: 5 }));
  await lq.submit({ project: "shop", brief: "b", workClass: "background", engineSize: "big", workKind: "contract", acceptance: [], changesetLegId: 9, cause: { msgId: 1, threadId: 2 } });
  expect(calls[0]![0]).toMatchObject({ project: "shop", brief: "b", workClass: "background", engineSize: "big", workKind: "contract", changesetLegId: 9, cause: { msgId: 1, threadId: 2 } });
  expect(calls[0]![1]).toBe(deps);
  expect(calls[0]![2]).toBe(5);
  expect(lq.retry(3)).toBe("retry 3");
  expect(lq.cancel(4)).toBe("cancel 4");
  const cust = createLegQueue(queue as never, () => ({ deps, replyChat: CUSTOMER_CHAT }));
  expect(String(await cust.submit({ project: "shop", brief: "b", workClass: "background", engineSize: "big", workKind: "contract", acceptance: [], changesetLegId: 9 }))).toContain("operator work");
  expect(calls).toHaveLength(1);
});

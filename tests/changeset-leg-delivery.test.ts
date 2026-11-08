// W6 review finding 23: a change-set leg is never delivered into an open session; it stays queued (Neo cannot verify it there).
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { DispatchDeps } from "../src/engine/dispatch";
import { createTodoQueue } from "../src/engine/todo-queue";
import type { ChangesetPlan } from "../src/engine/changeset-types";

const plan: ChangesetPlan = { v: 1, title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], legs: [], catalog: {}, policies: {} };
const settle = () => new Promise((r) => setTimeout(r, 40));

for (const workClass of ["interactive", "background"] as const) {
  test(`a leg todo (${workClass}) is not delivered into an idle open session: it stays queued, nothing is delivered`, async () => {
    const root = mkdtempSync(join(tmpdir(), "neo-todo-"));
    const folder = join(root, "shop");
    mkdirSync(folder);
    const ledger = openLedger(":memory:");
    const ins = ledger.insertChangeset(
      { title: "t", kind: "additive", provider: "shop", apis: ["orders"], envs: ["dev"], plan, planHash: "h", proposedBy: "company" },
      [{ key: "provider", seq: 1, project: "shop", folder, role: "provider", after: [] }], 1,
    );
    const legId = ledger.legsOf("id" in ins ? ins.id : ins.existing)[0]!.id;
    const registry = createRegistry();
    const deliveries: string[] = [];
    const deps: DispatchDeps = {
      ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
      reply: () => {}, askApproval: async () => "deny", workRoot: root,
    };
    const s = registry.add({ id: "op", source: "neo", folder, task: "chat", chatId: 1, createdAt: 1 } as never, 1);
    registry.setStatus(s.id, "running");
    registry.attachControl(s.id, { followUp: (b: string) => void deliveries.push(b), queued: () => 0, active: () => false, closed: () => false, close: () => {}, interrupt: async () => {}, done: new Promise(() => {}) } as never);
    const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: (() => { throw new Error("no run"); }) as never, now: () => 1_000 } });
    queue.setLauncher(() => ({ deps, replyChat: 1 }));
    const P = { project: "shop", brief: "the leg brief", workClass, changesetLegId: legId, engineSize: "standard" as const, workKind: "contract" as const };
    await queue.submit(P, deps, 1);
    await settle();
    await queue.submit(P, deps, 1);
    await settle();
    const todos = ledger.listTodos({ statuses: ["queued", "running", "done", "failed", "cancelled"] });
    expect(todos.length).toBe(1);
    expect(todos[0]!.status).toBe("queued");
    expect(ledger.openTodoForLeg(legId)?.id).toBe(todos[0]!.id);
    expect(deliveries.length).toBe(0);
  });
}

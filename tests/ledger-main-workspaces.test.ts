import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
test("workspace ownership rejects stale generations and permits repeated internal port labels", () => {
  const l = openLedger(":memory:");
  const todo = l.addTodo({
    project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company"
  }, 1);
  const input = {
    rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "abc", ports: [40000], namespace: "neo1", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  };
  const w = l.reserveMainWorkspace(input);
  expect("refused" in w).toBe(false);
  if ("refused" in w)
    return;
  expect(l.setMainWorkspace({
    rootTodoId: todo.id, currentTodoId: todo.id, generation: w.generation - 1
  }, "reserved", {
    state: "running", updatedAt: 3
  })).toBe(false);
  const other = l.addTodo({
    project: "p", folder: "/p", brief: "other", workClass: "background", createdBy: "company"
  }, 3);
  expect("refused" in l.reserveMainWorkspace({
    ...input, rootTodoId: other.id, currentTodoId: other.id, path: "/w2", branch: "neo/2"
  })).toBe(false);
});
test("continuation keeps old owner through verification and resource settlement", () => {
  const l = openLedger(":memory:");
  const todo = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const t = l.addTodo(todo, 1);
  const w = l.reserveMainWorkspace({
    rootTodoId: t.id, currentTodoId: t.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "abc", ports: [40000], namespace: "n", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  });
  if ("refused" in w)
    throw new Error(w.refused);
  const attempt = {
    rootTodoId: t.id, currentTodoId: t.id, generation: w.generation
  };
  expect(l.setMainWorkspace(attempt, "reserved", {
    state: "running", orderId: "a", updatedAt: 3
  })).toBe(true);
  l.recordOrder({
    id: "a", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 3
  });
  l.updateTodo(t.id, {
    status: "running", orderId: "a"
  });
  expect(l.requireTodoFinalization({
    todoId: t.id, orderId: "a", workspace: attempt
  }, 4)).toBe(true);
  expect(() => l.continueTodo(t.id, {
    ...todo, brief: "next"
  }, 5)).toThrow();
  const next = l.continueTodo(t.id, {
    ...todo, brief: "next"
  }, 5, attempt);
  expect(l.continueTodo(t.id, {
    ...todo, brief: "next"
  }, 5, attempt).id).toBe(next.id);
  expect(() => l.continueTodo(t.id, {
    ...todo, brief: "different"
  }, 5, attempt)).toThrow();
  expect(l.mainWorkspaceForTodo(t.id)).toMatchObject({
    currentTodoId: t.id, nextTodoId: next.id
  });
  expect(l.setMainWorkspace({
    todoId: t.id, orderId: "a", workspace: attempt
  }, "running", {
    state: "finalizing", updatedAt: 6
  })).toBe(true);
  expect(l.finalizeTodoAttempt({
    todoId: t.id, orderId: "a", workspace: attempt
  }, "complete", 7)).toBe(true);
  expect(l.mainWorkspaceForTodo(next.id)).toMatchObject({
    currentTodoId: t.id, nextTodoId: next.id, state: "finalizing", ports: [40000]
  });
  const bound = {
    todoId: t.id, orderId: "a", workspace: attempt
  };
  expect(l.setMainWorkspace(bound, "finalizing", {
    ports: [], updatedAt: 9
  } as never)).toBe(false);
  expect(l.settleWorkspaceAttempt(bound, "retained", 10)).toBe(true);
  expect(l.mainWorkspaceForTodo(next.id)).toMatchObject({
    currentTodoId: next.id, state: "retained", ports: [40000]
  });
  expect(l.setMainWorkspace(bound, "retained", {
    ports: [], updatedAt: 11
  } as never)).toBe(false);
});
test("old generation cannot mutate a running retry", () => {
  const l = openLedger(":memory:");
  const t = l.addTodo({
    project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company"
  }, 1);
  const input = {
    rootTodoId: t.id, currentTodoId: t.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [40000], namespace: "n", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  };
  const first = l.reserveMainWorkspace(input);
  if ("refused" in first)
    throw new Error(first.refused);
  const a = {
    rootTodoId: t.id, currentTodoId: t.id, generation: first.generation
  };
  expect(l.setMainWorkspace(a, "reserved", {
    state: "running", updatedAt: 3
  })).toBe(true);
  l.recordOrder({
    id: "a", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 3
  });
  l.updateTodo(t.id, {
    status: "running", orderId: "a"
  });
  expect(l.setMainWorkspace(a, "running", {
    orderId: "a", updatedAt: 4
  })).toBe(true);
  const bound = {
    todoId: t.id, orderId: "a", workspace: a
  };
  expect(l.requireTodoFinalization(bound, 4)).toBe(true);
  expect(l.setMainWorkspace(bound, "running", {
    state: "finalizing", updatedAt: 4
  })).toBe(true);
  expect(l.finalizeTodoAttempt(bound, "complete", 4)).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "retained", 4)).toBe(true);
  const second = l.reserveMainWorkspace({
    ...input, at: 5
  });
  if ("refused" in second)
    throw new Error(second.refused);
  const b = {
    ...a, generation: second.generation
  };
  expect(b.generation).toBeGreaterThan(a.generation);
  expect(l.setMainWorkspace(b, "reserved", {
    state: "running", updatedAt: 6
  })).toBe(true);
  expect(l.setMainWorkspace(a, "running", {
    state: "released", ports: [], updatedAt: 7
  } as never)).toBe(false);
  expect(l.mainWorkspaceForTodo(t.id)).toMatchObject({
    state: "running", generation: b.generation, ports: [40000]
  });
  const other = l.addTodo({
    project: "p", folder: "/p", brief: "other", workClass: "background", createdBy: "company"
  }, 8);
  expect("refused" in l.reserveMainWorkspace({
    ...input, rootTodoId: other.id, currentTodoId: other.id, path: "/w2", branch: "neo/2", at: 9
  })).toBe(false);
});
test("reservation counts supplied non-workspace runs and fails closed on invalid counts", () => {
  const l = openLedger(":memory:");
  const t = l.addTodo({
    project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company"
  }, 1);
  const input = {
    rootTodoId: t.id, currentTodoId: t.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [], namespace: "n", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 1, activeHostRuns: 2
  };
  expect("refused" in l.reserveMainWorkspace(input)).toBe(true);
  expect("refused" in l.reserveMainWorkspace({
    ...input, activeHostRuns: 1
  })).toBe(false);
});
const rec = {
  project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
};
function fixture(path = ":memory:") {
  const l = openLedger(path);
  const t = l.addTodo(rec, 1);
  const input = {
    rootTodoId: t.id, currentTodoId: t.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [40000], namespace: "n", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  };
  const w = l.reserveMainWorkspace(input);
  if ("refused" in w)
    throw new Error(w.refused);
  const a = {
    rootTodoId: t.id, currentTodoId: t.id, generation: w.generation
  };
  const bind = () => { l.recordOrder({
    id: "a", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 3
  }); l.updateTodo(t.id, {
    status: "running", orderId: "a"
  }); return l.setMainWorkspace(a, "reserved", {
    state: "running", orderId: "a", updatedAt: 3
  }); };
  return {
    l, t, input, a, bind, bound: {
      todoId: t.id, orderId: "a", workspace: a
    }
  };
}
test("container operations bind exact attempt order and immutable operation identity", () => {
  const { l, t, a, bind } = fixture();
  const bootstrap = {
    ...a, expectedOrderId: null
  };
  expect(l.reserveWorkspaceContainer(bootstrap, "boot", "neo-boot", 3)).toBe(true);
  expect(l.reserveWorkspaceContainer(bootstrap, "boot", "neo-boot", 3)).toBe(false);
  expect(l.reserveWorkspaceContainer({
    ...a, expectedOrderId: "a"
  }, "other", "neo-other", 3)).toBe(false);
  expect(bind()).toBe(false);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "reserved", "running", "id")).toBe(false);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "reserved", "created", "")).toBe(false);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "reserved", "created", "id")).toBe(true);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "created", "running", "foreign")).toBe(false);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "created", "running")).toBe(true);
  expect(l.clearWorkspaceContainer(bootstrap, "boot")).toBe(false);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "running", "unknown")).toBe(true);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "unknown", "removed")).toBe(true);
  expect(l.transitionWorkspaceContainer(bootstrap, "boot", "removed", "created", "id")).toBe(false);
  expect(l.clearWorkspaceContainer({
    ...bootstrap, generation: 0
  }, "boot")).toBe(false);
  expect(l.clearWorkspaceContainer(bootstrap, "old")).toBe(false);
  expect(l.clearWorkspaceContainer(bootstrap, "boot")).toBe(true);
  expect(bind()).toBe(true);
  expect(l.reserveWorkspaceContainer(bootstrap, "stale", "neo-stale", 4)).toBe(false);
  const bound = {
    ...a, expectedOrderId: "a"
  };
  expect(l.reserveWorkspaceContainer(bound, "check", "neo-check", 4)).toBe(true);
  expect(l.clearWorkspaceContainer(bound, "boot")).toBe(false);
  expect(l.transitionWorkspaceContainer(bound, "boot", "reserved", "removed")).toBe(false);
  expect(l.transitionWorkspaceContainer(bound, "check", "reserved", "removed")).toBe(true);
  expect(l.clearWorkspaceContainer(bound, "check")).toBe(true);
  expect(l.mainWorkspaceForTodo(t.id)?.container).toBeUndefined();
});
test("settlement retains old identity until container and import journal clear", () => {
  const { l, t, a, bind, bound } = fixture();
  expect(bind()).toBe(true);
  expect(l.requireTodoFinalization(bound, 4)).toBe(true);
  const resource = {
    ...a, expectedOrderId: "a"
  };
  expect(l.reserveWorkspaceContainer(resource, "op", "neo-op", 4)).toBe(true);
  const next = l.continueTodo(t.id, {
    ...rec, brief: "next"
  }, 5, a);
  expect(l.setMainWorkspace(bound, "running", {
    state: "finalizing", updatedAt: 6
  })).toBe(true);
  expect(l.finalizeTodoAttempt(bound, "complete", 7)).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "retained", 8)).toBe(false);
  expect(l.beginWorkspaceImport(bound, null, "b".repeat(40), 8)).toBe(false);
  expect(l.transitionWorkspaceContainer(resource, "op", "reserved", "removed")).toBe(true);
  expect(l.clearWorkspaceContainer(resource, "op")).toBe(true);
  expect(l.beginWorkspaceImport(bound, null, "b".repeat(40), 8)).toBe(true);
  expect(l.reserveWorkspaceContainer(resource, "during-import", "neo-during-import", 8)).toBe(false);
  expect(l.beginWorkspaceImport(bound, null, "b".repeat(40), 8)).toBe(true);
  expect(l.beginWorkspaceImport(bound, null, "c".repeat(40), 8)).toBe(false);
  expect(l.completeWorkspaceImport(bound, "c".repeat(40), 9)).toBe(false);
  expect(l.settleWorkspaceAttempt(bound, "retained", 9)).toBe(false);
  expect(l.settleWorkspaceAttempt(bound, "quarantined", 9)).toBe(true);
  expect(l.mainWorkspaceForTodo(next.id)).toMatchObject({
    currentTodoId: t.id, nextTodoId: next.id, orderId: "a", pendingImportSha: "b".repeat(40)
  });
  expect(l.completeWorkspaceImport(bound, "b".repeat(40), 10)).toBe(true);
  expect(l.completeWorkspaceImport(bound, "b".repeat(40), 10)).toBe(true);
  expect(l.beginWorkspaceImport(bound, null, "c".repeat(40), 11)).toBe(false);
  expect(l.settleWorkspaceAttempt(bound, "retained", 12)).toBe(true);
  expect(l.mainWorkspaceForTodo(next.id)).toMatchObject({
    currentTodoId: next.id, state: "retained", importedSha: "b".repeat(40)
  });
  expect(l.completeWorkspaceImport(bound, "b".repeat(40), 13)).toBe(false);
});
test("bound continuation rejects todo order mismatch before insertion", () => {
  const { l, t, a, bind } = fixture();
  expect(bind()).toBe(true);
  l.updateTodo(t.id, {
    orderId: "new"
  });
  expect(() => l.continueTodo(t.id, {
    ...rec, brief: "next"
  }, 5, a)).toThrow("stale workspace attempt");
  expect(l.listTodos({})).toHaveLength(1);
});
test("container state graph and empty identities fail closed", () => {
  const { l, a } = fixture();
  const r = {
    ...a, expectedOrderId: null
  };
  expect(l.reserveWorkspaceContainer(r, "", "name", 1)).toBe(false);
  expect(l.reserveWorkspaceContainer(r, "op", "", 1)).toBe(false);
  expect(l.reserveWorkspaceContainer(r, "op", "name", 1)).toBe(true);
  expect(l.transitionWorkspaceContainer(r, "op", "reserved", "unknown")).toBe(true);
  expect(l.transitionWorkspaceContainer(r, "op", "unknown", "running")).toBe(false);
  expect(l.transitionWorkspaceContainer(r, "op", "unknown", "running", "id")).toBe(true);
  expect(l.transitionWorkspaceContainer(r, "op", "running", "created", "id")).toBe(false);
});


test("pending workspace recovery projects only the current exact binding across reopen", () => {
  const path = join(mkdtempSync(join(tmpdir(), "neo-workspace-recovery-")), "ledger.db");
  const { l, t, a, bind, bound } = fixture(path);
  expect(bind()).toBe(true);
  expect(l.requireTodoFinalization(bound, 4)).toBe(true);
  const reopened = openLedger(path);
  expect(reopened.listPendingTodoFinalizations(1)).toEqual([{
    todoId: t.id, orderId: "a", orderCreatedAt: 3, endRecorded: false, workspace: a,
  }]);
  l.recordOutcome("a", "done", "verified", 5);
  expect(reopened.listPendingTodoFinalizations(1)[0].endRecorded).toBe(true);
  const db = new Database(path);
  db.query("UPDATE todo_workspaces SET generation=generation+1").run();
  expect(reopened.listPendingTodoFinalizations(1)).toEqual([{
    todoId: t.id, orderId: "a", orderCreatedAt: 3, endRecorded: true, ownershipUnavailable: "mismatch",
  }]);
  db.query("DELETE FROM todo_workspaces").run();
  expect(reopened.listPendingTodoFinalizations(1)).toEqual([{
    todoId: t.id, orderId: "a", orderCreatedAt: 3, endRecorded: true, ownershipUnavailable: "missing",
  }]);
  db.close();
});

test("quarantined outstanding containers keep project and host capacity reserved", () => {
  const { l, input, a, bind, bound } = fixture();
  expect(bind()).toBe(true);
  expect(l.requireTodoFinalization(bound, 4)).toBe(true);
  expect(l.reserveWorkspaceContainer({ ...a, expectedOrderId: "a" }, "op", "neo-op", 4)).toBe(true);
  expect(l.setMainWorkspace(bound, "running", { state: "finalizing", updatedAt: 5 })).toBe(true);
  expect(l.finalizeTodoAttempt(bound, "complete", 6)).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "quarantined", 7)).toBe(true);
  const next = l.addTodo(rec, 8);
  const reservation = { ...input, rootTodoId: next.id, currentTodoId: next.id, path: "/next", branch: "neo/next" };
  expect("refused" in l.reserveMainWorkspace({ ...reservation, hostCapacity: 1 })).toBe(true);
  expect("refused" in l.reserveMainWorkspace({ ...reservation, projectCapacity: 1 })).toBe(true);
  expect(l.transitionWorkspaceContainer({ ...a, expectedOrderId: "a" }, "op", "reserved", "removed")).toBe(true);
  expect(l.clearWorkspaceContainer({ ...a, expectedOrderId: "a" }, "op")).toBe(true);
  // Positive container cleanup is necessary, but unresolved ownership still holds the slot.
  expect("refused" in l.reserveMainWorkspace({ ...reservation, hostCapacity: 1, projectCapacity: 1 })).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "retained", 9)).toBe(true);
  expect("refused" in l.reserveMainWorkspace({ ...reservation, hostCapacity: 1, projectCapacity: 1 })).toBe(false);
});

test("unbound preparation quarantine settles only after observed cleanup and fences old generations", () => {
  const { l, input, a } = fixture();
  const resource = { ...a, expectedOrderId: null };
  expect(l.reserveWorkspaceContainer(resource, "bootstrap", "neo-bootstrap", 3)).toBe(true);
  expect(l.setMainWorkspace(a, "reserved", { state: "retained", updatedAt: 4 })).toBe(false);
  expect(l.setMainWorkspace(a, "reserved", { state: "quarantined", updatedAt: 4 })).toBe(true);
  expect(l.settleWorkspacePreparation(a, "reserved", "retained", 5)).toBe(false);
  expect(l.settleWorkspacePreparation(a, "quarantined", "retained", 5)).toBe(false);
  expect(l.transitionWorkspaceContainer(resource, "bootstrap", "reserved", "removed")).toBe(true);
  expect(l.clearWorkspaceContainer(resource, "bootstrap")).toBe(true);
  expect(l.settleWorkspacePreparation(a, "quarantined", "retained", 6)).toBe(true);
  const next = l.reserveMainWorkspace({ ...input, at: 7 });
  if ("refused" in next) throw new Error(next.refused);
  expect(next.generation).toBe(a.generation + 1);
  expect(l.settleWorkspacePreparation(a, "reserved", "released", 8)).toBe(false);
  const current = { ...a, generation: next.generation };
  expect(l.settleWorkspacePreparation(current, "reserved", "released", 9)).toBe(true);
  expect(l.mainWorkspaceForTodo(a.currentTodoId)).toMatchObject({ state: "released", generation: next.generation });
});

test("preparation settlement cannot retire bound verification ownership or pending continuation", () => {
  const bound = fixture();
  expect(bound.bind()).toBe(true);
  expect(bound.l.setMainWorkspace(bound.bound, "running", { state: "quarantined", updatedAt: 4 })).toBe(true);
  expect(bound.l.settleWorkspacePreparation(bound.a, "quarantined", "retained", 5)).toBe(false);
  const preparing = fixture();
  preparing.l.continueTodo(preparing.t.id, { ...rec, brief: "next" }, 3, preparing.a);
  expect(preparing.l.settleWorkspacePreparation(preparing.a, "reserved", "retained", 4)).toBe(false);
});

test("preparation settlement refuses incomplete import and verification-consumer facts", () => {
  const path = join(mkdtempSync(join(tmpdir(), "neo-preparation-settle-")), "ledger.db");
  const { l, t, a } = fixture(path);
  const db = new Database(path);
  db.query("UPDATE todo_workspaces SET pending_import_sha=?").run("b".repeat(40));
  expect(l.settleWorkspacePreparation(a, "reserved", "released", 3)).toBe(false);
  db.query("UPDATE todo_workspaces SET pending_import_sha=NULL").run();
  l.recordOrder({ id: "consumer", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 3 });
  db.query("UPDATE orders SET finalization_todo_id=?,finalization_required=1,finalization_workspace_root=?,finalization_workspace_generation=? WHERE id='consumer'").run(t.id, a.rootTodoId, a.generation);
  expect(l.settleWorkspacePreparation(a, "reserved", "released", 4)).toBe(false);
  db.query("UPDATE orders SET finalization_result='complete',finalized_at=5 WHERE id='consumer'").run();
  expect(l.settleWorkspacePreparation(a, "reserved", "released", 6)).toBe(false);
  db.close();
});

test("finalization reader proves only the exact registered and currently bound workspace attempt", () => {
  const ledger = openLedger(":memory:");
  const todo = ledger.addTodo({ project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company" }, 1);
  const workspace = ledger.reserveMainWorkspace({
    rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: "/p", path: "/w", branch: `neo/todo-${todo.id}`,
    baseBranch: "dev", baseSha: "a".repeat(40), ports: [40000], namespace: `neo-todo-${todo.id}`, at: 2,
    projectCapacity: 1, hostCapacity: 1, activeProjectRuns: 0, activeHostRuns: 0,
  });
  if ("refused" in workspace) throw new Error(workspace.refused);
  const attempt = { todoId: todo.id, orderId: "reader-a", workspace: { rootTodoId: todo.id, currentTodoId: todo.id, generation: workspace.generation } };
  ledger.recordOrder({ id: attempt.orderId, source: "neo", folder: "/p", task: "work", chatId: 1, createdAt: 3 });
  ledger.updateTodo(todo.id, { orderId: attempt.orderId, status: "running" });
  expect(ledger.setMainWorkspace(attempt.workspace, "reserved", { state: "running", orderId: attempt.orderId, updatedAt: 3 })).toBe(true);
  expect(ledger.readTodoAttemptFinalization(attempt)).toBeUndefined();
  expect(ledger.requireTodoFinalization(attempt, 4)).toBe(true);
  expect(ledger.readTodoAttemptFinalization(attempt)).toBeUndefined();
  expect(ledger.finalizeTodoAttempt(attempt, "complete", 5)).toBe(true);
  expect(ledger.readTodoAttemptFinalization(attempt)).toBe("complete");
  expect(ledger.readTodoAttemptFinalization({ ...attempt, todoId: todo.id + 1 })).toBeUndefined();
  expect(ledger.readTodoAttemptFinalization({ ...attempt, workspace: { ...attempt.workspace, generation: workspace.generation + 1 } })).toBeUndefined();
  expect(ledger.readTodoAttemptFinalization({ todoId: todo.id, orderId: attempt.orderId })).toBeUndefined();
  expect(ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 6 })).toBe(true);
  expect(ledger.settleWorkspaceAttempt(attempt, "retained", 7)).toBe(true);
  expect(ledger.readTodoAttemptFinalization(attempt)).toBeUndefined();
});

test("canonical finalization reader stays order-bound after a later retry", () => {
  const ledger = openLedger(":memory:");
  const todo = ledger.addTodo({ project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company" }, 1);
  const attempt = { todoId: todo.id, orderId: "canonical-reader-a" };
  ledger.recordOrder({ id: attempt.orderId, source: "neo", folder: "/p", task: "work", chatId: 1, createdAt: 2 });
  ledger.updateTodo(todo.id, { orderId: attempt.orderId, status: "running" });
  expect(ledger.requireTodoFinalization(attempt, 3)).toBe(true);
  expect(ledger.finalizeTodoAttempt(attempt, "unavailable", 4)).toBe(true);
  ledger.updateTodo(todo.id, { orderId: "canonical-reader-b", status: "running" });
  expect(ledger.readTodoAttemptFinalization(attempt)).toBe("unavailable");
  expect(ledger.readTodoAttemptFinalization({ ...attempt, orderId: "canonical-reader-b" })).toBeUndefined();
  expect(ledger.readTodoAttemptFinalization({ ...attempt, todoId: todo.id + 1 })).toBeUndefined();
});

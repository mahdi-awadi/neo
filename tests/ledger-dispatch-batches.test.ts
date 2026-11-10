import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
test("batch admission is atomic and keyed by payload", () => {
  const l = openLedger(":memory:");
  const todo = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const input = {
    caller: {
      parentOrderId: "parent", source: "neo" as const, company: true as const, workClass: "background" as const
    }, requestKey: "key", requestHash: "hash", children: [todo], synthesis: {
      ...todo, brief: "synthesize"
    }
  };
  const first = l.admitDispatchBatch(input, 1);
  expect(first.ok).toBe(true);
  expect(l.admitDispatchBatch(input, 2)).toMatchObject({
    ...first, reused: true
  });
  expect(l.admitDispatchBatch({
    ...input, requestHash: "changed"
  }, 3).ok).toBe(false);
  expect(l.listTodos({}).length).toBe(2);
});
test("canonical finalization and continuation hold release until every consumer finishes", () => {
  const l = openLedger(":memory:");
  const todo = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const input = {
    caller: {
      parentOrderId: "parent", source: "neo" as const, company: true as const, workClass: "background" as const
    }, requestKey: "k", requestHash: "h", children: [todo], synthesis: {
      ...todo, brief: "synthesis"
    }
  };
  const b = l.admitDispatchBatch(input, 1);
  if (!b.ok)
    throw new Error(b.reason);
  const [id] = b.children;
  const order = (id: string) => ({
    id, source: "neo" as const, folder: "/p", task: "t", chatId: 1, createdAt: 1
  });
  l.recordOrder(order("a"));
  l.updateTodo(id, {
    status: "running", orderId: "a"
  });
  expect(l.requireTodoFinalization({
    todoId: id, orderId: "a"
  }, 2)).toBe(true);
  l.recordOrder(order("a"));
  const child = l.continueTodo(id, {
    ...todo, brief: "continued"
  }, 3);
  l.updateTodo(id, {
    status: "done"
  });
  l.recordOrder(order("b"));
  l.updateTodo(child.id, {
    status: "done", orderId: "b"
  });
  expect(l.requireTodoFinalization({
    todoId: child.id, orderId: "b"
  }, 4)).toBe(true);
  const outcomes = [{
      ordinal: 0, rootTodoId: id, currentTodoId: child.id, todoIds: [id, child.id], status: "done" as const, orderId: "b", summary: "done", evidenceRefs: [], retainedWorkspace: false
    }];
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 5)).toBe(false);
  expect(l.finalizeTodoAttempt({
    todoId: child.id, orderId: "b"
  }, "complete", 6)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 7)).toBe(false);
  expect(l.finalizeTodoAttempt({
    todoId: id, orderId: "a"
  }, "complete", 8)).toBe(true);
  expect(l.finalizeTodoAttempt({
    todoId: id, orderId: "a"
  }, "complete", 9)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 10)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 11)).toBe(false);
});
test("failed sibling remains failed while same-root ancestor is closed", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const, cause: {
      threadId: 1, msgId: 1
    }
  };
  const b = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t, t], synthesis: t
  }, 1);
  if (!b.ok)
    throw new Error(b.reason);
  const [a, old] = b.children;
  l.updateTodo(a, {
    status: "failed", endedAt: 2
  });
  l.updateTodo(old, {
    status: "failed", endedAt: 2
  });
  const child = l.continueTodo(old, {
    ...t, brief: "next"
  }, 3);
  expect(l.closeSupersededTodos(1, "/p", child.id, 4)).toEqual([old]);
  expect(l.todoById(a)?.status).toBe("failed");
});
test("retention keeps batch, workspace and continuation graphs while pruning unrelated history", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const unrelated = l.addTodo(t, 1);
  l.updateTodo(unrelated.id, {
    status: "done"
  });
  const pending = l.addTodo(t, 1);
  l.recordOrder({
    id: "pending", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1
  });
  l.updateTodo(pending.id, {
    status: "done", orderId: "pending"
  });
  expect(l.requireTodoFinalization({
    todoId: pending.id, orderId: "pending"
  }, 1)).toBe(true);
  const batch = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: t
  }, 2);
  if (!batch.ok)
    throw new Error(batch.reason);
  const root = batch.children[0];
  const next = l.continueTodo(root, {
    ...t, brief: "next"
  }, 3);
  const last = l.continueTodo(next.id, {
    ...t, brief: "last"
  }, 4);
  l.updateTodo(root, {
    status: "done"
  });
  l.updateTodo(next.id, {
    status: "done"
  });
  const w = l.reserveMainWorkspace({
    rootTodoId: root, currentTodoId: last.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [], namespace: "n", at: 5, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  });
  expect("refused" in w).toBe(false);
  for (let i = 0; i < 1002; i++) {
    const x = l.addTodo(t, 6 + i);
    l.updateTodo(x.id, {
      status: "done"
    });
  }
  expect(l.todoById(unrelated.id)).toBeUndefined();
  expect(l.todoById(pending.id)).toBeDefined();
  expect(l.todoById(root)).toBeDefined();
  expect(l.todoById(next.id)).toBeDefined();
  expect(l.todoById(last.id)).toBeDefined();
  expect(l.todoById(batch.synthesis)).toBeDefined();
});
test("failed admission rolls back all inserted todos", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const, prLinkId: 123, prRound: 1
  };
  expect(() => l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: t
  }, 1)).toThrow();
  expect(l.listTodos({})).toEqual([]);
  expect(l.listWaitingDispatchBatches()).toEqual([]);
});
test("a stale canonical callback cannot finalize a newer retry", () => {
  const l = openLedger(":memory:");
  const t = l.addTodo({
    project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company"
  }, 1);
  const order = (id: string) => ({
    id, source: "neo" as const, folder: "/p", task: "t", chatId: 1, createdAt: 1
  });
  l.recordOrder(order("a"));
  l.recordOrder(order("b"));
  l.updateTodo(t.id, {
    status: "running", orderId: "a"
  });
  expect(l.requireTodoFinalization({
    todoId: t.id, orderId: "a"
  }, 2)).toBe(true);
  l.updateTodo(t.id, {
    status: "running", orderId: "b"
  });
  expect(l.requireTodoFinalization({
    todoId: t.id, orderId: "b"
  }, 3)).toBe(true);
  expect(l.listPendingTodoFinalizations(10).map(a => a.orderId)).toEqual(["a", "b"]);
  expect(l.finalizeTodoAttempt({
    todoId: t.id, orderId: "a"
  }, "unavailable", 4)).toBe(true);
  expect(l.listPendingTodoFinalizations(10).map(a => a.orderId)).toEqual(["b"]);
  expect(l.finalizeTodoAttempt({
    todoId: t.id, orderId: "b"
  }, "complete", 5)).toBe(true);
});
test("failed continuation creates no orphan and preserves membership", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const, prLinkId: 123, prRound: 1
  };
  const b = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: {
      ...t, prCont: true
    }
  }, 1);
  if (!b.ok)
    throw new Error(b.reason);
  expect(() => l.continueTodo(b.children[0], t, 2)).toThrow();
  expect(l.listTodos({})).toHaveLength(2);
  expect(l.dispatchBatchForTodo(b.children[0])?.members[0].currentTodoId).toBe(b.children[0]);
});
test("terminal attempted child without required order registration remains held", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const b = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: t
  }, 1);
  if (!b.ok)
    throw new Error(b.reason);
  const id = b.children[0];
  l.recordOrder({
    id: "a", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1
  });
  l.updateTodo(id, {
    status: "done", orderId: "a"
  });
  const outcomes = [{
      ordinal: 0, rootTodoId: id, currentTodoId: id, todoIds: [id], status: "done" as const, orderId: "a", summary: "done", evidenceRefs: [], retainedWorkspace: false
    }];
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 2)).toBe(false);
  expect(l.requireTodoFinalization({
    todoId: id, orderId: "a"
  }, 3)).toBe(true);
  expect(l.finalizeTodoAttempt({
    todoId: id, orderId: "a"
  }, "not_required", 4)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 5)).toBe(true);
});
test("batch waits for workspace settlement and quarantined leases", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const b = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: t
  }, 1);
  if (!b.ok)
    throw new Error(b.reason);
  const id = b.children[0];
  const w = l.reserveMainWorkspace({
    rootTodoId: id, currentTodoId: id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [40000], namespace: "n", at: 2, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  });
  if ("refused" in w)
    throw new Error(w.refused);
  const a = {
    rootTodoId: id, currentTodoId: id, generation: w.generation
  };
  const bound = {
    todoId: id, orderId: "a", workspace: a
  };
  l.recordOrder({
    id: "a", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1
  });
  l.updateTodo(id, {
    status: "done", orderId: "a"
  });
  expect(l.setMainWorkspace(a, "reserved", {
    state: "running", orderId: "a", updatedAt: 3
  })).toBe(true);
  expect(l.requireTodoFinalization(bound, 4)).toBe(true);
  expect(l.setMainWorkspace(bound, "running", {
    state: "finalizing", updatedAt: 5
  })).toBe(true);
  expect(l.finalizeTodoAttempt(bound, "complete", 6)).toBe(true);
  const outcomes = [{
      ordinal: 0, rootTodoId: id, currentTodoId: id, todoIds: [id], status: "done" as const, orderId: "a", summary: "done", evidenceRefs: [], retainedWorkspace: false
    }];
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 7)).toBe(false);
  expect(l.reserveWorkspaceContainer({
    ...a, expectedOrderId: "a"
  }, "op", "neo-op", 8)).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "retained", 8)).toBe(false);
  expect(l.settleWorkspaceAttempt(bound, "quarantined", 9)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 10)).toBe(false);
  expect("refused" in l.reserveMainWorkspace({
    rootTodoId: id, currentTodoId: id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a", ports: [], namespace: "n", at: 11, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0
  })).toBe(true);
  expect(l.transitionWorkspaceContainer({
    ...a, expectedOrderId: "a"
  }, "op", "reserved", "removed")).toBe(true);
  expect(l.clearWorkspaceContainer({
    ...a, expectedOrderId: "a"
  }, "op")).toBe(true);
  expect(l.settleWorkspaceAttempt(bound, "retained", 13)).toBe(true);
  expect(l.releaseDispatchBatch(b.id, outcomes, "report", 14)).toBe(true);
});
test("caller digest cannot hide changed normalized content", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const input = {
    caller: {
      parentOrderId: "p", source: "neo" as const, company: true as const, workClass: "background" as const
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: {
      ...t, brief: "synthesis"
    }
  };
  expect(l.admitDispatchBatch(input, 1).ok).toBe(true);
  expect(l.admitDispatchBatch({
    ...input, children: [{
        ...t, brief: "changed"
      }]
  }, 2).ok).toBe(false);
  expect(l.admitDispatchBatch({
    ...input, synthesis: {
      ...t, brief: "changed"
    }
  }, 2).ok).toBe(false);
  expect(l.admitDispatchBatch({
    ...input, children: [{
        createdBy: "company", brief: "work", folder: "/p", workClass: "background", project: "p", execution: "auto"
      }]
  }, 2)).toMatchObject({
    ok: true, reused: true
  });
  expect(l.listTodos({})).toHaveLength(2);
});
test("same-status retry cannot release an earlier order snapshot", () => {
  const l = openLedger(":memory:");
  const t = {
    project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const
  };
  const b = l.admitDispatchBatch({
    caller: {
      parentOrderId: "p", source: "neo", company: true, workClass: "background"
    }, requestKey: "k", requestHash: "h", children: [t], synthesis: t
  }, 1);
  if (!b.ok)
    throw Error(b.reason);
  const id = b.children[0];
  for (const orderId of ["a", "b"]) {
    l.recordOrder({
      id: orderId, source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1
    });
    l.updateTodo(id, {
      status: "done", orderId
    });
    expect(l.requireTodoFinalization({
      todoId: id, orderId
    }, 2)).toBe(true);
    expect(l.finalizeTodoAttempt({
      todoId: id, orderId
    }, "complete", 3)).toBe(true);
  }
  const out = {
    ordinal: 0, rootTodoId: id, currentTodoId: id, todoIds: [id], status: "done" as const, orderId: "a", summary: "done", evidenceRefs: [], retainedWorkspace: false
  };
  expect(l.releaseDispatchBatch(b.id, [out], "stale", 4)).toBe(false);
  expect(l.releaseDispatchBatch(b.id, [{
      ...out, orderId: "b"
    }], "current", 5)).toBe(true);
});
test("pending finalization projection is oldest-first, caller-bounded and durable-end based", () => {
  const l = openLedger(":memory:");
  const t = l.addTodo({
    project: "p", folder: "/p", brief: "work", workClass: "background", createdBy: "company"
  }, 1);
  for (let i = 0; i < 1003; i++) {
    const id = String(i).padStart(4, "0");
    l.recordOrder({
      id, source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1003 - i
    });
    l.updateTodo(t.id, {
      orderId: id, status: "done"
    });
    expect(l.requireTodoFinalization({
      todoId: t.id, orderId: id
    }, 2)).toBe(true);
  }
  l.recordOutcome("1002", "done", "done", 5);
  expect(l.listPendingTodoFinalizations(1)).toEqual([{
      orderId: "1002", todoId: t.id, orderCreatedAt: 1, endRecorded: true
    }]);
  expect(l.listPendingTodoFinalizations(1003)).toHaveLength(1003);
  expect(l.listPendingTodoFinalizations(2)[1]).toMatchObject({
    orderId: "1001", orderCreatedAt: 2, endRecorded: false
  });
  expect(l.listPendingTodoFinalizations(0)).toEqual([]);
});

test("retention preserves finalized order foreign keys without blocking normal status updates", () => {
  const l = openLedger(":memory:");
  const todo = { project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const };
  const kept = l.addTodo(todo, 1);
  l.recordOrder({ id: "finished", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 1 });
  l.updateTodo(kept.id, { status: "done", orderId: "finished" });
  expect(l.requireTodoFinalization({ todoId: kept.id, orderId: "finished" }, 2)).toBe(true);
  expect(l.finalizeTodoAttempt({ todoId: kept.id, orderId: "finished" }, "complete", 3)).toBe(true);
  for (let i = 0; i < 1002; i++) {
    const next = l.addTodo(todo, i + 4);
    l.updateTodo(next.id, { status: "done" });
  }
  expect(l.todoById(kept.id)).toBeDefined();
});
test("batch cancellation is caller-bound and atomic, leaves retries and running children untouched", () => {
  const l = openLedger(":memory:");
  const todo = { project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const };
  const b = l.admitDispatchBatch({ caller: { parentOrderId: "parent", source: "neo", company: true, workClass: "background" }, requestKey: "cancel", requestHash: "h", children: [todo, todo, todo], synthesis: todo }, 1);
  if (!b.ok) throw Error(b.reason);
  l.updateTodo(b.children[0]!, { status: "running" }); l.updateTodo(b.children[1]!, { status: "retry" });
  expect(l.cancelDispatchBatch(b.id, "foreign", 2).ok).toBe(false);
  expect(l.todoById(b.synthesis)!.status).toBe("queued"); expect(l.todoById(b.children[2]!)!.status).toBe("queued");
  expect(l.cancelDispatchBatch(b.id, "parent", 3)).toMatchObject({ ok: true, runningChildren: [b.children[0]!] });
  expect(l.todoById(b.children[0]!)!.status).toBe("running"); expect(l.todoById(b.children[1]!)!.status).toBe("retry");
  expect(l.todoById(b.children[2]!)!.status).toBe("cancelled"); expect(l.todoById(b.synthesis)!.status).toBe("cancelled");
  expect(l.cancelDispatchBatch(b.id, "parent", 4)).toMatchObject({ ok: true, reused: true });
  expect(l.releaseDispatchBatch(b.id, [], "cannot release", 5)).toBe(false);
});

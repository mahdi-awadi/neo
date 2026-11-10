import { expect, test } from "bun:test";
import {
  createWorkspaceOperationLock,
  reconcileWorkspaceContainer,
  withWorkspaceContainer,
  workspaceContainerEnv,
  workspaceContainerLabels,
  type ContainerObservation,
  type MainWorkspaceResourceDeps,
  type WorkspaceContainerIdentity,
} from "../src/engine/main-workspace-resources";
import type { MainWorkspace, WorkspaceResourceAttempt } from "../src/engine/main-workspace-types";

const attempt: WorkspaceResourceAttempt = { rootTodoId: 11, currentTodoId: 12, generation: 3, expectedOrderId: "order-a" };
const owned = (): MainWorkspace => ({
  rootTodoId: 11, currentTodoId: 12, generation: 3, orderId: "order-a", projectFolder: "/projects/neo",
  path: "/owned/neo", branch: "neo/todo-11", baseBranch: "dev", baseSha: "a".repeat(40),
  state: "running", ports: [40000, 40001], namespace: "neo-todo-11", createdAt: 1, updatedAt: 1,
});

function fixture() {
  let workspace = owned();
  let observed: ContainerObservation = { kind: "absent" };
  const calls: string[] = [];
  const alerts: string[] = [];
  let identity: WorkspaceContainerIdentity;
  const present = (state: "created" | "running" = "created"): ContainerObservation => ({
    kind: "present", id: "container-1", name: identity.name, labels: workspaceContainerLabels(identity), state,
  });
  const matches = (a: WorkspaceResourceAttempt) => a.rootTodoId === workspace.rootTodoId
    && a.currentTodoId === workspace.currentTodoId && a.generation === workspace.generation
    && a.expectedOrderId === (workspace.orderId ?? null);
  const deps: MainWorkspaceResourceDeps<{ kind: "check" }, string> = {
    ledger: {
      mainWorkspaceForTodo: () => structuredClone(workspace),
      reserveWorkspaceContainer(a, opId, name) {
        calls.push("reserve");
        if (!matches(a) || workspace.container) return false;
        workspace.container = { opId, name, state: "reserved", generation: a.generation, todoId: a.currentTodoId, expectedOrderId: a.expectedOrderId };
        return true;
      },
      transitionWorkspaceContainer(a, opId, expected, next, containerId) {
        if (!matches(a) || workspace.container?.opId !== opId || workspace.container.state !== expected) return false;
        calls.push(`transition:${next}`);
        workspace.container = { ...workspace.container, state: next, ...(containerId ? { containerId } : {}) };
        return true;
      },
      clearWorkspaceContainer(a, opId) {
        if (!matches(a) || workspace.container?.opId !== opId || workspace.container.state !== "removed") return false;
        calls.push("clear");
        delete workspace.container;
        return true;
      },
      setMainWorkspace(a, expected, patch) {
        const resource = "workspace" in a ? { ...a.workspace, expectedOrderId: a.orderId } : { ...a, expectedOrderId: null };
        if (!matches(resource) || workspace.state !== expected) return false;
        calls.push("quarantine");
        workspace = { ...workspace, ...patch };
        return true;
      },
    },
    controller: {
      async create(_operation, i) {
        calls.push("create");
        identity = i;
        observed = present();
        return observed;
      },
      async start(id) {
        calls.push(`start:${id}`);
        observed = present("running");
        return observed;
      },
      async wait(id) { calls.push(`wait:${id}`); return "checked"; },
      async inspect(i) { calls.push("inspect"); identity = i; return observed; },
      async remove(id) { calls.push(`remove:${id}`); observed = { kind: "absent" }; },
    },
    lock: createWorkspaceOperationLock(),
    now: () => 9,
    operationId: () => "operation-1",
    attention: (_a, reason) => { alerts.push(reason); },
  };
  return {
    deps, calls, alerts, present,
    get workspace() { return workspace; },
    set workspace(value: MainWorkspace) { workspace = value; },
    set observed(value: ContainerObservation) { observed = value; },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

test("reservation precedes create and confirmed removal precedes clear", async () => {
  const f = fixture();
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: true, value: "checked" });
  expect(f.calls).toEqual(["reserve", "create", "transition:created", "start:container-1", "transition:running", "wait:container-1", "inspect", "remove:container-1", "inspect", "transition:removed", "clear"]);
  expect(f.workspace.container).toBeUndefined();
  expect(f.alerts).toEqual([]);
});

test("failed execution still removes the owned container and its children", async () => {
  const f = fixture();
  f.deps.controller.wait = async () => { throw new Error("PRIVATE_DETAILS"); };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "operation_failed" });
  expect(f.calls).toContain("remove:container-1");
  expect(f.workspace.container).toBeUndefined();
  expect(JSON.stringify(f.alerts)).not.toContain("PRIVATE_DETAILS");
});

test("create-before-id-record crash adopts only matching observed identity", async () => {
  const f = fixture();
  f.deps.controller.create = async (_operation, identity) => {
    f.observed = { kind: "present", id: "recovered", name: identity.name, labels: workspaceContainerLabels(identity), state: "created" };
    throw new Error("create transport interrupted");
  };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "operation_failed" });
  expect(f.calls).toContain("remove:recovered");
  expect(f.workspace.container).toBeUndefined();
});

test("confirmed absence after failed create clears reservation without removal", async () => {
  const f = fixture();
  f.deps.controller.create = async () => { throw new Error("failed create"); };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "operation_failed" });
  expect(f.workspace.container).toBeUndefined();
  expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
});

test("Docker unreachability retains operation and quarantines without guessing absence", async () => {
  const f = fixture();
  f.deps.controller.inspect = async () => ({ kind: "unknown" });
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "cleanup_unavailable" });
  expect(f.workspace.container?.state).toBe("unknown");
  expect(f.workspace.state).toBe("quarantined");
  expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  expect(f.alerts).toEqual(["cleanup_unavailable"]);
  expect(await reconcileWorkspaceContainer(attempt, f.deps)).toBe("quarantined");
  expect(f.alerts).toHaveLength(1);
});

test("foreign container with matching name is never stopped", async () => {
  const f = fixture();
  f.deps.controller.inspect = async (identity) => ({
    kind: "present", id: "foreign", name: identity.name,
    labels: { ...workspaceContainerLabels(identity), "neo.workspace.generation": "99" }, state: "running",
  });
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "container_identity_mismatch" });
  expect(f.workspace.state).toBe("quarantined");
  expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
});

test("same-label replacement id cannot replace recorded immutable id", async () => {
  const f = fixture();
  f.deps.controller.inspect = async (identity) => ({ kind: "present", id: "replacement", name: identity.name, labels: workspaceContainerLabels(identity), state: "running" });
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "container_identity_mismatch" });
  expect(f.workspace.container?.containerId).toBe("container-1");
  expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
});

test("removal response alone is not proof: inspect must confirm absence", async () => {
  const f = fixture();
  f.deps.controller.remove = async () => { f.calls.push("remove-attempted"); };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "cleanup_unavailable" });
  expect(f.workspace.container).toBeDefined();
  expect(f.workspace.state).toBe("quarantined");
});

test("old callbacks never remove or clear new generation or same-generation operation", async () => {
  for (const change of ["generation", "operation"] as const) {
    const f = fixture();
    f.deps.controller.wait = async () => {
      const container = f.workspace.container!;
      f.workspace = change === "generation"
        ? { ...f.workspace, generation: 4, container: { ...container, generation: 4, opId: "new-op" } }
        : { ...f.workspace, container: { ...container, opId: "new-op" } };
      return "checked";
    };
    expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "stale_attempt" });
    expect(f.workspace.container?.opId).toBe("new-op");
    expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
    expect(f.alerts).toEqual([]);
  }
});

test("existing operation and exact order binding prevent overlapping launches", async () => {
  const f = fixture();
  expect(await withWorkspaceContainer({ ...attempt, expectedOrderId: null }, { kind: "check" }, f.deps))
    .toEqual({ ok: false, reason: "stale_attempt" });
  f.workspace.container = { opId: "other", name: "other", state: "reserved", generation: 3, todoId: 12, expectedOrderId: "order-a" };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps))
    .toEqual({ ok: false, reason: "operation_busy" });
  expect(f.calls).toEqual([]);
});

test("operation and file activity share the workspace lock without blocking other roots", async () => {
  const f = fixture();
  const started = deferred();
  const finish = deferred();
  f.deps.controller.wait = async () => { started.resolve(); await finish.promise; return "checked"; };
  const operation = withWorkspaceContainer(attempt, { kind: "check" }, f.deps);
  await started.promise;
  let edit = false;
  const editing = f.deps.lock.run(attempt.rootTodoId, async () => { edit = true; });
  await f.deps.lock.run(99, async () => { expect(edit).toBe(false); });
  finish.resolve();
  await operation;
  await editing;
  expect(edit).toBe(true);
});

test("recovery observes and removes exact owned crash state once without launching work", async () => {
  const f = fixture();
  const identity: WorkspaceContainerIdentity = { ...attempt, opId: "crashed", name: "neo-main-11-3-crashed" };
  f.workspace.container = { opId: identity.opId, name: identity.name, state: "reserved", generation: 3, todoId: 12, expectedOrderId: "order-a" };
  f.observed = { kind: "present", id: "crash-container", name: identity.name, labels: workspaceContainerLabels(identity), state: "running" };
  expect(await reconcileWorkspaceContainer(attempt, f.deps)).toBe("clear");
  expect(await reconcileWorkspaceContainer(attempt, f.deps)).toBe("clear");
  expect(f.calls).toContain("remove:crash-container");
  expect(f.calls.filter((call) => call.startsWith("remove:"))).toHaveLength(1);
  expect(f.calls).not.toContain("create");
  expect(f.calls).not.toContain("wait:crash-container");
});

test("unbound bootstrap operation can clean up before order binding", async () => {
  const f = fixture();
  delete f.workspace.orderId;
  expect(await withWorkspaceContainer({ ...attempt, expectedOrderId: null }, { kind: "check" }, f.deps))
    .toEqual({ ok: true, value: "checked" });
  expect(f.workspace.container).toBeUndefined();
});

test("container environment contains only engine identities and repeatable internal labels", () => {
  const env = workspaceContainerEnv(owned(), attempt);
  expect(env).toEqual({ PORT: "40000", NEO_PORTS: "[40000,40001]", NEO_TODO_ID: "12", NEO_WORKSPACE_ID: "11", COMPOSE_PROJECT_NAME: "neo-todo-11" });
  expect(workspaceContainerEnv({ ...owned(), rootTodoId: 21, namespace: "neo-todo-21" }, { ...attempt, rootTodoId: 21 }).PORT).toBe("40000");
  expect(() => workspaceContainerEnv({ ...owned(), namespace: "caller-override" }, attempt)).toThrow();
  expect(() => workspaceContainerEnv({ ...owned(), ports: [] }, attempt)).toThrow();
  expect(() => workspaceContainerEnv({ ...owned(), ports: [40000, 40002] }, attempt)).toThrow();
});


test("fast operation observed exited after start still waits for its real result", async () => {
  const f = fixture();
  f.deps.controller.start = async (_id, identity) => {
    const exited: ContainerObservation = { kind: "present", id: "container-1", name: identity.name, labels: workspaceContainerLabels(identity), state: "exited" };
    f.observed = exited;
    return exited;
  };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: true, value: "checked" });
  expect(f.calls).toContain("wait:container-1");
  expect(f.calls).toContain("remove:container-1");
});

test("start failure still cleans the exact created container", async () => {
  const f = fixture();
  f.deps.controller.start = async () => { throw new Error("start interrupted"); };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "operation_failed" });
  expect(f.calls).toContain("remove:container-1");
  expect(f.workspace.container).toBeUndefined();
});

test("failed removal retains immutable resource identity for recovery", async () => {
  const f = fixture();
  f.deps.controller.remove = async () => { throw new Error("remove interrupted"); };
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "cleanup_unavailable" });
  expect(f.workspace.container?.containerId).toBe("container-1");
  expect(f.workspace.state).toBe("quarantined");
});

test("stale create or start callback cannot start or wait a replacement", async () => {
  for (const phase of ["create", "start"] as const) {
    const f = fixture();
    if (phase === "create") {
      f.deps.controller.create = async (operation, identity) => {
        const created: ContainerObservation = { kind: "present", id: "container-1", name: identity.name, labels: workspaceContainerLabels(identity), state: "created" };
        f.workspace = { ...f.workspace, generation: 4 };
        return created;
      };
    } else {
      f.deps.controller.start = async (_id, identity) => {
        f.workspace = { ...f.workspace, generation: 4 };
        return { kind: "present", id: "container-1", name: identity.name, labels: workspaceContainerLabels(identity), state: "running" };
      };
    }
    expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "stale_attempt" });
    expect(f.calls).not.toContain("wait:container-1");
    if (phase === "create") expect(f.calls).not.toContain("start:container-1");
    expect(f.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  }
});

test("invalid engine operation ids refuse before reserving or creating", async () => {
  const f = fixture();
  f.deps.operationId = () => "bad/id";
  expect(await withWorkspaceContainer(attempt, { kind: "check" }, f.deps)).toEqual({ ok: false, reason: "invalid_operation_identity" });
  expect(f.calls).toEqual([]);
});

test("recovery removes owned exited or dead containers without starting them", async () => {
  for (const state of ["exited", "dead"] as const) {
    const f = fixture();
    const identity: WorkspaceContainerIdentity = { ...attempt, opId: "finished", name: "neo-main-11-3-finished" };
    f.workspace.container = { opId: identity.opId, name: identity.name, state: "reserved", generation: 3, todoId: 12, expectedOrderId: "order-a" };
    f.observed = { kind: "present", id: "finished-container", name: identity.name, labels: workspaceContainerLabels(identity), state };
    expect(await reconcileWorkspaceContainer(attempt, f.deps)).toBe("clear");
    expect(f.calls).toContain("remove:finished-container");
    expect(f.calls.some((call) => call.startsWith("start:"))).toBe(false);
  }
});

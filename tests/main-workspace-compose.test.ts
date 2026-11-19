// W8 composition (ADR-0109, ADR-0120 amendment 4): the daemon's MainWorkspaceDeps. Fake resources only: an injected
// container lifetime and socket facts; no real Docker, no model, no network.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { readParallelCfg } from "../src/engine/parallel-cfg";
import { composeMainWorkspace } from "../src/engine/main-workspace-compose";
import { createQueueMainWorkspace } from "../src/engine/queue-main-workspace";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { ExecutorPathFacts, MainContainerOperation } from "../src/engine/main-check-executor";

const image = `ghcr.io/neo/checks@sha256:${"a".repeat(64)}`;
const SHA = "b".repeat(40);
const socket: ExecutorPathFacts = { realPath: "/run/neo/docker.sock", kind: "socket", ownerTrusted: true, workerWritable: false };
const host = { localDockerHost: "unix:///run/neo/docker.sock", ownedRoot: "/var/lib/neo/w8", gitBinary: "/usr/bin/git", dockerBinary: "/usr/bin/docker",
  dockerConfigDir: "/var/lib/neo/docker", gitHome: "/var/lib/neo/git-home", checkImages: { p: image } };

function fixture(o: { raw?: Record<string, unknown>; socket?: ExecutorPathFacts | undefined; stdout?: string } = {}) {
  const ledger = openLedger(":memory:"), cfg = readParallelCfg(o.raw ?? host, () => {});
  const ops: MainContainerOperation[] = [];
  const composed = composeMainWorkspace({
    ledger, cfg, verifyCfg: () => DEFAULT_VERIFY_CFG, now: () => 10,
    pathFacts: async () => ("socket" in o ? o.socket : socket), attention: () => {},
    lifetime: async (operation) => {
      ops.push(operation);
      return { ok: true, value: { exit: 0, stdout: o.stdout ?? "", stderr: "", timedOut: false, truncated: false, durationMs: 1, containerId: "c".repeat(64), image } };
    },
  });
  const reserve = () => {
    const todo = ledger.addTodo({ project: "p", folder: "/p", brief: "x", workClass: "background", createdBy: "company" }, 1);
    const row = ledger.reserveMainWorkspace({ rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: "/p", path: join("/var/lib/neo/w8/main/checkouts", String(todo.id)),
      branch: `neo/todo-${todo.id}`, baseBranch: "dev", baseSha: SHA, ports: [40000], namespace: `neo-todo-${todo.id}`, at: 1,
      projectCapacity: 2, hostCapacity: 4, activeProjectRuns: 0, activeHostRuns: 0 });
    if ("refused" in row) throw Error(row.refused);
    return row;
  };
  return { ledger, cfg, composed, ops, reserve };
}

describe("W8 composition", () => {
  test("any unset host setting: nothing is composed (W8 stays unavailable)", () => {
    for (const key of ["localDockerHost", "ownedRoot", "gitBinary", "dockerBinary", "dockerConfigDir", "gitHome"]) {
      const raw: Record<string, unknown> = { ...host }; delete raw[key];
      expect(fixture({ raw }).composed).toBeUndefined();
    }
  });

  test("composed: the queue accepts the resources (same ledger and config), once", () => {
    const f = fixture();
    const deps = f.composed!.deps;
    expect(deps.ledger).toBe(f.ledger);
    expect(deps.cfg).toBe(f.cfg);
    const admission = createQueueMainWorkspace({ ledger: f.ledger, registry: createRegistry(), cfg: f.cfg, now: () => 10,
      facts: () => { throw Error("not read"); } });
    admission.attachWorkspace(deps);
    expect(() => admission.attachWorkspace(deps)).toThrow("workspace_resources_already_attached");
    // A capacity used without the queue's live admission refuses every reservation.
    expect(deps.capacity.project).toBe(0);
  });

  test("changed lines: W8's private numstat through the sealed executor, summed by the size guard's parser", async () => {
    const f = fixture({ stdout: "3\t1\tsrc/a.ts\0-\t-\timg.png\0" + "2\t0\t\0old.ts\0new.ts\0" });
    const row = f.reserve();
    expect(await f.composed!.changedLines(row)).toBe(6);
    expect(f.ops).toEqual([{ kind: "git", request: { kind: "numstat", base: SHA } }]);
  });

  test("changed lines fail closed: an untrusted socket or a replaced attempt is not measured", async () => {
    const f = fixture({ socket: { ...socket, workerWritable: true } });
    const row = f.reserve();
    await expect(f.composed!.changedLines(row)).rejects.toThrow();
    expect(f.ops).toEqual([]);
    const g = fixture();
    const other = g.reserve();
    await expect(g.composed!.changedLines({ ...other, generation: other.generation + 1 })).rejects.toThrow();
    expect(g.ops).toEqual([]);
    // No check image for the owning todo's project: no private run.
    const h = fixture({ raw: { ...host, checkImages: { other: image } } });
    await expect(h.composed!.changedLines(h.reserve())).rejects.toThrow("check image unavailable");
    expect(h.ops).toEqual([]);
  });

  test("resource reconcile: no recorded container is clear; a recorded one with an unreachable executor is quarantined", async () => {
    const f = fixture({ socket: undefined });
    const row = f.reserve();
    const attempt = { ...row, expectedOrderId: null };
    expect(await f.composed!.deps.reconcileResources(attempt)).toBe("clear");
    expect(f.ledger.reserveWorkspaceContainer(attempt, "op1", `neo-main-${row.rootTodoId}-${row.generation}-op1`, 2)).toBe(true);
    expect(await f.composed!.deps.reconcileResources(attempt)).toBe("quarantined");
    expect(f.ledger.mainWorkspaceForTodo(row.currentTodoId)?.state).toBe("quarantined");
  });
});

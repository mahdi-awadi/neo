import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { readParallelCfg } from "../src/engine/parallel-cfg";
import { createWorkspaceOperationLock } from "../src/engine/main-workspace-resources";
import { prepareMainWorkspace, settleMainWorkspace, recoverMainWorkspaces, type MainWorkspaceDeps } from "../src/engine/main-workspace";
import type { MainCheckout, CheckoutInspection } from "../src/engine/main-checkout";
import type { BoundWorkspaceAttempt, MainWorkspace } from "../src/engine/main-workspace-types";

function fixture() {
  const ledger = openLedger(":memory:"), lock = createWorkspaceOperationLock();
  const todo = ledger.addTodo({ project: "p", folder: "/project/p", brief: "work", workClass: "background", createdBy: "company" }, 1);
  let facts: CheckoutInspection = { kind: "ready", headSha: "a".repeat(40), dirty: false };
  let disposition: "retained" | "released" | undefined = "retained";
  let failPrepare = false;
  const effects: string[] = [], attention: string[] = [];
  const paths = (folder: string, id: number) => ({ engineRoot: "/owned/main", checkout: `/owned/main/${encodeURIComponent(folder)}/${id}`,
    scratch: `/owned/scratch/${id}`, control: `/owned/control/${id}`, sdkRoot: `/owned/sdk/${id}` });
  const checkout: MainCheckout = {
    paths, source: async () => ({ branch: "dev", sha: "a".repeat(40) }),
    async prepare(w) { effects.push(`prepare:${w.generation}`); return failPrepare ? { kind: "foreign" } : facts; },
    async inspect() { effects.push("inspect"); return facts; }, recoveryDisposition: async () => disposition,
    async importResult(attempt, headSha) {
      effects.push("import");
      expect(ledger.beginWorkspaceImport(attempt, ledger.mainWorkspaceForTodo(todo.id)?.importedSha ?? null, headSha, 10)).toBe(true);
      expect(ledger.completeWorkspaceImport(attempt, headSha, 11)).toBe(true);
      return { ok: true, headSha };
    },
    async recoverImport(attempt) {
      const pending = ledger.mainWorkspaceForTodo(attempt.todoId)?.pendingImportSha;
      return pending && ledger.completeWorkspaceImport(attempt, pending, 11) ? { ok: true, headSha: pending } : { ok: false, reason: "missing" };
    },
    async remove(w, headSha, commit) {
      effects.push("remove");
      return lock.run(w.rootTodoId, async () => commit("released") ? { kind: "removed" } : { kind: "unavailable" });
    },
    async createSdkCwd(w) { effects.push("sdk"); return `/owned/sdk/${w.rootTodoId}/${w.generation}/unique`; },
  };
  const deps: MainWorkspaceDeps = { ledger, checkout, lock, cfg: readParallelCfg(undefined, () => {}), now: () => 10,
    capacity: { project: 2, host: 4, activeProjectRuns: 0, activeHostRuns: 0 }, attention: async (_w, reason) => { attention.push(reason); },
    reconcileResources: async () => "clear" };
  const bind = (w: MainWorkspace, finalize = true) => {
    const attempt: BoundWorkspaceAttempt = { todoId: todo.id, orderId: "order-a", workspace: { rootTodoId: w.rootTodoId, currentTodoId: w.currentTodoId, generation: w.generation } };
    ledger.recordOrder({ id: "order-a", source: "neo", folder: todo.folder, task: todo.brief, chatId: 1, createdAt: 2 });
    ledger.updateTodo(todo.id, { status: "running", orderId: "order-a" });
    expect(ledger.setMainWorkspace(attempt.workspace, "reserved", { state: "running", orderId: "order-a", updatedAt: 3 })).toBe(true);
    expect(ledger.requireTodoFinalization(attempt, 4)).toBe(true);
    if (finalize) expect(ledger.finalizeTodoAttempt(attempt, "complete", 5)).toBe(true);
    return attempt;
  };
  return { ledger, todo, deps, effects, attention, bind, facts: (v: CheckoutInspection) => { facts = v; },
    disposition: (v: typeof disposition) => { disposition = v; }, failPrepare: (v: boolean) => { failPrepare = v; } };
}

test("preparation reserves before private effects and returns distinct execution and SDK paths", async () => {
  const f = fixture(); const prepared = await prepareMainWorkspace(f.todo, f.deps);
  expect("wait" in prepared).toBe(false); if ("wait" in prepared) return;
  expect(prepared.state).toBe("reserved"); expect(prepared.generation).toBe(1);
  expect(prepared.path).not.toBe(f.todo.folder); expect(prepared.sdkCwd.startsWith(prepared.path)).toBe(false);
  expect(f.effects).toEqual(["prepare:1", "sdk"]);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("reserved");
});

test("retained retry preserves original base and advances generation before reinspection", async () => {
  const f = fixture(); const old = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in old) throw new Error(old.wait);
  expect(f.ledger.settleWorkspacePreparation(old, "reserved", "retained", 3)).toBe(true);
  const next = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in next) throw new Error(next.wait);
  expect(next.generation).toBe(old.generation + 1); expect(next.baseSha).toBe(old.baseSha); expect(next.path).toBe(old.path);
  expect(f.effects).toContain("prepare:2");
});

test("failed bootstrap quarantines without deleting and boot recovery permits a fresh attempt", async () => {
  const f = fixture(); f.failPrepare(true);
  expect(await prepareMainWorkspace(f.todo, f.deps)).toEqual({ wait: "workspace_preparation_unavailable" });
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("quarantined");
  expect(f.effects).not.toContain("remove");
  await recoverMainWorkspaces(f.deps);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("retained");
  f.failPrepare(false); const retry = await prepareMainWorkspace(f.todo, f.deps);
  expect("wait" in retry).toBe(false); if ("wait" in retry) return; expect(retry.generation).toBe(2);
});

test("settlement cannot touch a running checkout or unfinalized order", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w, false); const outcome = { success: true, verified: true, headSha: w.baseSha };
  await settleMainWorkspace(attempt, outcome, f.deps); expect(f.effects).not.toContain("inspect"); expect(f.effects).not.toContain("remove");
  expect(f.ledger.finalizeTodoAttempt(attempt, "complete", 5)).toBe(true);
  await settleMainWorkspace(attempt, outcome, f.deps); expect(f.effects).not.toContain("remove");
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("running");
});

test("verified clean completion imports then removes and settles under one owner", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w); expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 6 })).toBe(true);
  await settleMainWorkspace(attempt, { success: true, verified: true, headSha: w.baseSha }, f.deps);
  expect(f.effects.slice(-3)).toEqual(["inspect", "import", "remove"]);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("released");
});

test("dirty failed and continuation outcomes retain data and branch", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w); f.facts({ kind: "ready", headSha: w.baseSha, dirty: true });
  expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 6 })).toBe(true);
  await settleMainWorkspace(attempt, { success: false, verified: false, headSha: w.baseSha }, f.deps);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("retained"); expect(f.effects).not.toContain("remove");
});

test("stale finalizer cannot remove a new generation or another order", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w); expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 6 })).toBe(true);
  await settleMainWorkspace({ ...attempt, workspace: { ...attempt.workspace, generation: w.generation - 1 } }, { success: true, verified: true, headSha: w.baseSha }, f.deps);
  expect(f.effects).not.toContain("inspect"); expect(f.effects).not.toContain("remove");
});

test("unknown resource cleanup keeps quarantine and never transfers ownership", async () => {
  const f = fixture(); const prepared = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in prepared) throw new Error(prepared.wait);
  const attempt = { ...prepared, expectedOrderId: null };
  expect(f.ledger.reserveWorkspaceContainer(attempt, "op", "owned-op", 5)).toBe(true);
  expect(f.ledger.setMainWorkspace(prepared, "reserved", { state: "quarantined", updatedAt: 6 })).toBe(true);
  f.deps.reconcileResources = async () => "quarantined";
  await recoverMainWorkspaces(f.deps);
  const after = f.ledger.mainWorkspaceForTodo(f.todo.id)!;
  expect(after.state).toBe("quarantined"); expect(after.generation).toBe(prepared.generation); expect(after.container?.opId).toBe("op");
  expect(f.attention).toContain("workspace_recovery_unavailable");
});

test("continuation transfers only after finalization and retains the original checkout", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w);
  const next = f.ledger.continueTodo(f.todo.id, { project: "p", folder: f.todo.folder, brief: "continue", workClass: "background", createdBy: "company" }, 6, attempt.workspace);
  expect(f.ledger.mainWorkspaceForTodo(next.id)?.currentTodoId).toBe(f.todo.id);
  expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 7 })).toBe(true);
  await settleMainWorkspace(attempt, { success: true, verified: true, headSha: w.baseSha }, f.deps);
  expect(f.ledger.mainWorkspaceForTodo(next.id)).toMatchObject({ currentTodoId: next.id, state: "retained", baseSha: w.baseSha, path: w.path });
  expect(f.effects).not.toContain("remove"); expect(f.effects).not.toContain("import");
});

test("a recovery callback cannot quarantine ownership already transferred to a continuation", async () => {
  const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
  const attempt = f.bind(w);
  const next = f.ledger.continueTodo(f.todo.id, { project: "p", folder: f.todo.folder, brief: "continue", workClass: "background", createdBy: "company" }, 6, attempt.workspace);
  expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 7 })).toBe(true);
  const resource = { ...attempt.workspace, expectedOrderId: attempt.orderId };
  expect(f.ledger.reserveWorkspaceContainer(resource, "recover-op", "recover-owned", 8)).toBe(true);
  f.deps.reconcileResources = async () => {
    expect(f.ledger.transitionWorkspaceContainer(resource, "recover-op", "reserved", "removed")).toBe(true);
    expect(f.ledger.clearWorkspaceContainer(resource, "recover-op")).toBe(true);
    expect(f.ledger.settleWorkspaceAttempt(attempt, "retained", 9)).toBe(true);
    return "clear";
  };
  await recoverMainWorkspaces(f.deps);
  expect(f.ledger.mainWorkspaceForTodo(next.id)).toMatchObject({ currentTodoId: next.id, state: "retained", generation: w.generation });
  expect(f.attention).toEqual([]);
});

test("unbound absent preparation can retire and reserve a fresh generation", async () => {
  const f = fixture(); f.failPrepare(true); f.disposition("released");
  await prepareMainWorkspace(f.todo, f.deps); await recoverMainWorkspaces(f.deps);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe("released");
  f.failPrepare(false);
  const next = await prepareMainWorkspace(f.todo, f.deps);
  expect("wait" in next).toBe(false); if ("wait" in next) return;
  expect(next.generation).toBe(2); expect(next.baseSha).toBe("a".repeat(40));
});

test('an owned nonterminal plan beyond 1000 newer plans retains its source until terminal',async()=>{
  const f=fixture(),w=await prepareMainWorkspace(f.todo,f.deps);if('wait'in w)throw Error(w.wait);
  const attempt=f.bind(w);f.ledger.setMainWorkspace(attempt,'running',{state:'finalizing',updatedAt:6});
  const plan=f.ledger.upsertPlan({project:'p',folder:w.path,path:'plan.md',title:'held',sha256:'sha',status:'sent',stepsTotal:1,stepsDone:0,orderId:attempt.orderId,updatedAt:1});
  f.ledger.transaction(()=>{for(let i=0;i<1001;i++)f.ledger.upsertPlan({project:'p',folder:'/other',path:`plan-${i}.md`,title:'newer',sha256:'sha',status:'done',stepsTotal:1,stepsDone:1,updatedAt:10+i});});
  expect(f.ledger.listPlans(undefined,1000).some(p=>p.id===plan.id)).toBe(false);
  expect(f.ledger.hasNonterminalWorkspacePlan(w.rootTodoId)).toBe(true);
  await settleMainWorkspace(attempt,{success:true,verified:true,headSha:w.baseSha},f.deps);
  expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('retained');expect(f.effects).not.toContain('remove');
  f.ledger.upsertPlan({...plan,status:'done'});expect(f.ledger.hasNonterminalWorkspacePlan(w.rootTodoId)).toBe(false);
});

test('interrupted bound recovery retains from metadata without launching a fresh private inspector',async()=>{
 const f=fixture(),w=await prepareMainWorkspace(f.todo,f.deps);if('wait'in w)throw Error(w.wait);f.bind(w);
 f.deps.checkout.inspect=async()=>{throw Error('fresh recovery container forbidden');};await recoverMainWorkspaces(f.deps);
 expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('retained');expect(f.effects).not.toContain('inspect');expect(f.effects).not.toContain('import');expect(f.effects).not.toContain('remove');
});

test("ADR-0120: a discarded attempt is never imported; with the checkout's discard it is removed, without it retained", async () => {
  for (const has of [true, false]) {
    const f = fixture(); const w = await prepareMainWorkspace(f.todo, f.deps); if ("wait" in w) throw new Error(w.wait);
    if (has) f.deps.checkout.discard = async (ws, commit) => { f.effects.push("discard"); return commit("released") ? { kind: "removed" } : { kind: "unavailable" }; };
    const attempt = f.bind(w); expect(f.ledger.setMainWorkspace(attempt, "running", { state: "finalizing", updatedAt: 6 })).toBe(true);
    await settleMainWorkspace(attempt, { success: false, verified: false, headSha: w.baseSha, discard: true }, f.deps);
    expect(f.effects).not.toContain("import"); expect(f.effects).not.toContain("remove");
    expect(f.effects.includes("discard")).toBe(has);
    expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe(has ? "released" : "retained");
  }
});

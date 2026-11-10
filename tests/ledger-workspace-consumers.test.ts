import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import type { WorkspaceConsumerReservation } from "../src/engine/main-workspace-types";
function setup(path = ":memory:") {
    const l = openLedger(path);
    const todo = { project: "p", folder: "/p", brief: "work", workClass: "background" as const, createdBy: "company" as const };
    const t = l.addTodo(todo, 1);
    const ws = { rootTodoId: t.id, currentTodoId: t.id, projectFolder: "/p", path: "/w", branch: "neo/1", baseBranch: "main", baseSha: "a".repeat(40), ports: [], namespace: "n", at: 2, projectCapacity: 3, hostCapacity: 3, activeProjectRuns: 0, activeHostRuns: 0 };
    const w = l.reserveMainWorkspace(ws);
    if ('refused' in w)
        throw Error(w.refused);
    expect(l.settleWorkspacePreparation(w, "reserved", "retained", 3)).toBe(true);
    l.recordOrder({ id: "order", source: "neo", folder: "/p", task: "work", chatId: 1, createdAt: 1 });
    l.updateTodo(t.id, { status: "awaiting-acceptance", orderId: "order" });
    l.recordEvent("claim_recorded", { orderId: "order", at: 3, data: { status: "ready", summary: "done" } });
    const input: WorkspaceConsumerReservation = { id: crypto.randomUUID(), rootTodoId: t.id, sourceTodoId: t.id, sourceGeneration: w.generation, requestedTodoId: t.id, requestedOrderId: "order", kind: "reverify", expectedSourceState: "retained", storageRoot: "/consumers/one", at: 4, projectCapacity: 3, hostCapacity: 3, activeProjectRuns: 0, activeHostRuns: 0 };
    return { l, t, todo, w, ws, input };
}
test("consumer reservation is durable, idempotent, strict, and holds owner transactions", () => {
    const { l, w, ws, input, t, todo } = setup();
    const c = l.reserveWorkspaceConsumer(input);
    expect(c).not.toHaveProperty("refused");
    expect(l.reserveWorkspaceConsumer({ ...input, at: 8 })).toEqual(c);
    expect(l.reserveWorkspaceConsumer({ ...input, storageRoot: "/other" })).toHaveProperty("refused");
    expect(l.reserveWorkspaceConsumer({ ...input, id: crypto.randomUUID() })).toHaveProperty("refused");
    expect(l.reserveMainWorkspace(ws)).toHaveProperty("refused");
    expect(l.setMainWorkspace(w, "retained", { state: "reserved", updatedAt: 8 })).toBe(false);
    expect(l.reserveWorkspaceContainer({ ...w, expectedOrderId: null }, "op", "name", 8)).toBe(false);
    expect(() => l.continueTodo(t.id, todo, 8, w)).toThrow();
    expect(l.settleWorkspacePreparation(w, "retained" as never, "released", 8)).toBe(false);
    expect(l.activateWorkspaceConsumer(input, "b".repeat(40), 5)).toBe(true);
    expect(l.activateWorkspaceConsumer(input, "c".repeat(40), 5)).toBe(false);
    expect(l.activateWorkspaceConsumer({ ...input, requestedOrderId: "wrong" }, "b".repeat(40), 5)).toBe(false);
    expect(l.beginWorkspaceConsumerFinalization(input, 6)).toBe(true);
    expect(l.releaseWorkspaceConsumer(input, "complete", 7)).toBe(true);
    expect(l.workspaceConsumer(input.id)).toMatchObject({ state: "released", result: "complete", revision: "b".repeat(40) });
    expect(l.reserveMainWorkspace(ws)).not.toHaveProperty("refused");
});
test("consumer containers use CAS and cleanup never needs replacement source authority", () => {
    const { l, input } = setup();
    l.reserveWorkspaceConsumer(input);
    expect(l.reserveWorkspaceConsumerContainer(input, "op", "name", 5)).toBe(true);
    expect(l.transitionWorkspaceConsumerContainer(input, "op", "reserved", "running", "id")).toBe(false);
    expect(l.transitionWorkspaceConsumerContainer(input, "op", "reserved", "created", "id")).toBe(true);
    expect(l.beginWorkspaceConsumerFinalization(input, 6)).toBe(true);
    expect(l.releaseWorkspaceConsumer(input, "unavailable", 7)).toBe(false);
    expect(l.transitionWorkspaceConsumerContainer(input, "op", "created", "removed")).toBe(true);
    expect(l.clearWorkspaceConsumerContainer(input, "wrong")).toBe(false);
    expect(l.clearWorkspaceConsumerContainer(input, "op")).toBe(true);
    expect(l.releaseWorkspaceConsumer(input, "unavailable", 7)).toBe(true);
});
test("admission checks eligibility, success claim, immutable syntax and recovery cursor", () => {
    const { l, t, input } = setup();
    for (const patch of [{ id: "bad" }, { storageRoot: "/a/../b" }, { sourceGeneration: 0 }, { requestedTodoId: 999 }, { requestedOrderId: "missing" }])
        expect(l.reserveWorkspaceConsumer({ ...input, ...patch })).toHaveProperty("refused");
    l.updateTodo(t.id, { status: "done" });
    expect(l.reserveWorkspaceConsumer(input)).toHaveProperty("refused");
    l.updateTodo(t.id, { status: "failed", failure: "verify_unavailable" });
    expect(l.reserveWorkspaceConsumer(input)).not.toHaveProperty("refused");
    expect(l.listPendingWorkspaceConsumers(1)).toHaveLength(1);
    expect(l.listPendingWorkspaceConsumers(1, { updatedAt: 4, id: input.id })).toEqual([]);
    expect(l.activateWorkspaceConsumer(input, "abc", 5)).toBe(false);
});

function fileSetup() {
    const path = join(mkdtempSync(join(tmpdir(), 'w8-consumer-')), 'ledger.db');
    const fixture = setup(path), db = new Database(path);
    db.run('PRAGMA foreign_keys=ON');
    return { ...fixture, db };
}
test("SQL enforces result, revision, singleton, container shape and foreign keys", () => {
    const { l, input, db } = fileSetup();
    expect(l.reserveWorkspaceConsumer(input)).not.toHaveProperty('refused');
    for (const [column, value] of [['state', 'bogus'], ['result', 'complete'], ['released_at', 10], ['revision', 'abc'], ['requested_todo_id', 99999]])
        expect(() => db.query(`UPDATE workspace_consumers SET ${column}=? WHERE id=?`).run(value, input.id)).toThrow();
    for (const value of [{}, { opId: 'op', name: 'name', state: 'bogus' }, { opId: 'op', name: 'name', state: 'running' }, { opId: 'op', name: 'name', state: 'reserved', extra: 1 }, { opId: 1, name: 'name', state: 'reserved' }])
        expect(() => db.query(`UPDATE workspace_consumers SET container_json=? WHERE id=?`).run(JSON.stringify(value), input.id)).toThrow();
    expect(() => db.query(`INSERT INTO workspace_consumers SELECT ?,root_todo_id,source_todo_id,source_generation,requested_todo_id,requested_order_id,kind,expected_source_state,plan_id,plan_version,plan_sha256,?,revision,state,container_json,result,created_at,updated_at,released_at,effect_todo_id,effect_payload_hash FROM workspace_consumers WHERE id=?`).run(crypto.randomUUID(), '/different', input.id)).toThrow();
});
test("source mismatch denies active authority but permits exact quarantined cleanup", () => {
    const { l, input, db } = fileSetup();
    l.reserveWorkspaceConsumer(input);
    expect(l.reserveWorkspaceConsumerContainer(input, 'op', 'name', 5)).toBe(true);
    expect(l.transitionWorkspaceConsumerContainer(input, 'op', 'reserved', 'created', 'id')).toBe(true);
    db.query(`UPDATE todo_workspaces SET generation=generation+1`).run();
    expect(l.activateWorkspaceConsumer(input, 'a'.repeat(40), 6)).toBe(false);
    expect(l.transitionWorkspaceConsumerContainer(input, 'op', 'created', 'running')).toBe(false);
    for (const patch of [{ rootTodoId: 999 }, { sourceTodoId: 999 }, { sourceGeneration: 2 }, { requestedTodoId: 999 }, { requestedOrderId: 'other' }, { id: crypto.randomUUID() }]) {
        expect(l.quarantineWorkspaceConsumer({ ...input, ...patch }, 6)).toBe(false);
        expect(l.transitionWorkspaceConsumerContainer({ ...input, ...patch }, 'op', 'created', 'removed')).toBe(false);
    }
    expect(l.quarantineWorkspaceConsumer(input, 6)).toBe(true);
    expect(l.beginWorkspaceConsumerFinalization(input, 7)).toBe(false);
    expect(l.transitionWorkspaceConsumerContainer(input, 'op', 'created', 'removed')).toBe(true);
    expect(l.clearWorkspaceConsumerContainer(input, 'op')).toBe(true);
    expect(l.beginWorkspaceConsumerFinalization(input, 8)).toBe(true);
    expect(l.releaseWorkspaceConsumer(input, 'complete', 9)).toBe(false);
    expect(l.releaseWorkspaceConsumer(input, 'unavailable', 9)).toBe(true);
    expect(db.query(`SELECT generation FROM todo_workspaces`).get()).toEqual({ generation: 2 });
});
test("released sources require an imported revision and capacity includes consumer holds", () => {
    const { l, input, ws, todo, db } = fileSetup();
    db.query(`UPDATE todo_workspaces SET state='released'`).run();
    const released = { ...input, expectedSourceState: 'released' as const };
    expect(l.reserveWorkspaceConsumer(released)).toHaveProperty('refused');
    db.query(`UPDATE todo_workspaces SET imported_sha=?`).run('b'.repeat(40));
    expect(l.reserveWorkspaceConsumer(released)).not.toHaveProperty('refused');
    const t = l.addTodo({ ...todo, brief: 'second' }, 5);
    expect(l.reserveMainWorkspace({ ...ws, rootTodoId: t.id, currentTodoId: t.id, path: '/w2', branch: 'neo/2', projectCapacity: 1 })).toHaveProperty('refused');
    expect(() => l.updateTodo(input.requestedTodoId, { orderId: 'new' })).toThrow('held');
    expect(() => l.updateTodo(input.requestedTodoId, { status: 'retry' })).toThrow('held');
});
test("plan source validates durable writer linkage, private path, version and hash", () => {
    const { l, input, t, w, db } = fileSetup();
    expect(l.requireTodoFinalization({ todoId: t.id, orderId: 'order' }, 3)).toBe(false);
    db.query(`UPDATE orders SET finalization_todo_id=?,finalization_required=1,finalization_result='complete' WHERE id='order'`).run(t.id);
    const p = l.upsertPlan({ project: 'p', folder: w.path, path: 'plan.md', title: 'plan', sha256: 'a'.repeat(64), status: 'approved', stepsTotal: 1, stepsDone: 0, todoId: t.id, orderId: 'order', version: 1 });
    const plan = { ...input, kind: 'plan-source' as const, planId: p.id, planVersion: p.version, planSha256: p.sha256 };
    for (const patch of [{ planVersion: 99 }, { planSha256: 'b'.repeat(64) }, { planId: 999 }])
        expect(l.reserveWorkspaceConsumer({ ...plan, ...patch })).toHaveProperty('refused');
    // The writer order remains authoritative after a retry changed the todo's current order.
    l.updateTodo(t.id, { orderId: 'later' });
    expect(l.reserveWorkspaceConsumer(plan)).not.toHaveProperty('refused');
    expect(l.activateWorkspaceConsumer(plan, 'b'.repeat(40), 5)).toBe(true);
    expect(l.beginWorkspaceConsumerFinalization(plan, 6)).toBe(true);
    db.query(`UPDATE plans SET version=2 WHERE id=?`).run(p.id);
    expect(l.releaseWorkspaceConsumer(plan, 'complete', 7)).toBe(false);
    expect(l.releaseWorkspaceConsumer(plan, 'unavailable', 7)).toBe(true);
});
test("consumer history protects referenced todo graph past retention and pages advance fairly", () => {
    const { l, input, todo } = setup();
    l.reserveWorkspaceConsumer(input);
    l.updateTodo(input.requestedTodoId, { status: 'done' });
    for (let i = 0; i < 1005; i++) {
        const t = l.addTodo({ ...todo, brief: `extra${i}` }, i + 10);
        l.updateTodo(t.id, { status: 'done' });
    }
    expect(l.todoById(input.requestedTodoId)).toBeDefined();
    expect(l.workspaceConsumer(input.id)).toBeDefined();
    expect(l.listPendingWorkspaceConsumers(1)).toHaveLength(1);
    expect(l.listPendingWorkspaceConsumers(1, { updatedAt: 4, id: input.id })).toEqual([]);
    expect(() => l.listPendingWorkspaceConsumers(0)).toThrow();
});
function planFixture() {
    const f = fileSetup();
    f.db.query(`UPDATE orders SET finalization_todo_id=?,finalization_required=1,finalization_result='complete' WHERE id='order'`).run(f.t.id);
    const p = f.l.upsertPlan({ project: 'p', folder: f.w.path, path: 'plan.md', title: 'plan', sha256: 'a'.repeat(64), status: 'approved', stepsTotal: 1, stepsDone: 0, todoId: f.t.id, orderId: 'order', version: 1 });
    const input = { ...f.input, kind: 'plan-source' as const, planId: p.id, planVersion: p.version, planSha256: p.sha256 };
    expect(f.l.reserveWorkspaceConsumer(input)).not.toHaveProperty('refused');
    expect(f.l.activateWorkspaceConsumer(input, 'b'.repeat(40), 5)).toBe(true);
    expect(f.l.beginWorkspaceConsumerFinalization(input, 6)).toBe(true);
    return { ...f, input, p, next: { ...f.todo, brief: 'execute plan', planId: p.id } };
}
test('plan consumer effect transfers retired ownership and releases atomically once', () => {
    const { l, input, next, p, w, t } = planFixture();
    expect(() => l.continueTodo(t.id, next, 7, w)).toThrow('held');
    const child = l.continueWorkspaceConsumerPlan(input, next, 7);
    expect(child.continuationOf).toBe(t.id);
    expect(l.mainWorkspaceForTodo(child.id)).toMatchObject({ rootTodoId: t.id, currentTodoId: child.id, generation: w.generation, state: 'retained', baseSha: w.baseSha, path: w.path, branch: w.branch });
    expect(l.mainWorkspaceForTodo(child.id)?.nextTodoId).toBeUndefined();
    expect(l.planById(p.id)?.status).toBe('executing');
    expect(l.workspaceConsumer(input.id)).toMatchObject({ state: 'released', result: 'complete' });
    expect(l.continueWorkspaceConsumerPlan(input, next, 8).id).toBe(child.id);
    expect(() => l.continueWorkspaceConsumerPlan(input, { ...next, brief: 'different' }, 8)).toThrow('contradictory');
    expect(() => l.continueWorkspaceConsumerPlan({ ...input, sourceGeneration: 99 }, next, 8)).toThrow('unavailable');
});
test('plan effect rollback leaves the hold and no child after a failed plan write or release', () => {
    for (const target of ['plans', 'workspace_consumers']) {
        const { l, input, next, p, w, t, db } = planFixture();
        db.run(`CREATE TRIGGER fail_effect BEFORE UPDATE ON ${target} BEGIN SELECT RAISE(ABORT,'injected effect'); END`);
        expect(() => l.continueWorkspaceConsumerPlan(input, next, 7)).toThrow('injected effect');
        expect(l.workspaceConsumer(input.id)?.state).toBe('finalizing');
        expect(l.workspaceConsumer(input.id)?.effectTodoId).toBeUndefined();
        expect(l.workspaceConsumer(input.id)?.effectPayloadHash).toBeUndefined();
        expect(l.mainWorkspaceForTodo(t.id)).toMatchObject({ currentTodoId: t.id, state: 'retained' });
        expect(l.mainWorkspaceForTodo(t.id)?.nextTodoId).toBeUndefined();
        expect(l.planById(p.id)?.status).toBe('approved');
        expect(db.query(`SELECT id FROM project_todos WHERE continuation_of=?`).get(t.id)).toBeNull();
        expect(() => l.continueTodo(t.id, next, 8, w)).toThrow('held');
    }
});
test('plan effect refuses stale plan and noncanonical or foreign continuation payloads', () => {
    const { l, input, next, p, db } = planFixture();
    for (const patch of [{ folder: '/w' }, { project: 'other' }, { planId: 999 }, { createdBy: 'customer' }, { lane: 'side', laneKind: 'code' }, { continuationOf: 999 }])
        expect(() => l.continueWorkspaceConsumerPlan(input, { ...next, ...patch } as typeof next, 7)).toThrow('mismatch');
    db.query(`UPDATE plans SET sha256=? WHERE id=?`).run('c'.repeat(64), p.id);
    expect(() => l.continueWorkspaceConsumerPlan(input, next, 7)).toThrow('mismatch');
    expect(l.workspaceConsumer(input.id)?.state).toBe('finalizing');
        expect(l.workspaceConsumer(input.id)?.effectTodoId).toBeUndefined();
        expect(l.workspaceConsumer(input.id)?.effectPayloadHash).toBeUndefined();
});
test('recovery keysets move past unresolved consumers and preserve timestamp ties', () => {
    const { l, input, todo } = setup();
    l.reserveWorkspaceConsumer(input);
    const t = l.addTodo({ ...todo, brief: 'other root' }, 1);
    const w = l.reserveMainWorkspace({ rootTodoId: t.id, currentTodoId: t.id, projectFolder: '/p', path: '/w2', branch: 'neo/2', baseBranch: 'main', baseSha: 'a'.repeat(40), ports: [], namespace: 'n2', at: 2, projectCapacity: 3, hostCapacity: 3, activeProjectRuns: 0, activeHostRuns: 0 });
    if ('refused' in w)
        throw Error(w.refused);
    expect(l.settleWorkspacePreparation(w, 'reserved', 'retained', 3)).toBe(true);
    l.recordOrder({ id: 'second', source: 'neo', folder: '/p', task: 'work', chatId: 1, createdAt: 1 });
    l.updateTodo(t.id, { status: 'awaiting-acceptance', orderId: 'second' });
    l.recordEvent('claim_recorded', { orderId: 'second', data: { status: 'no_change_needed' } });
    const second = { ...input, id: crypto.randomUUID(), rootTodoId: t.id, sourceTodoId: t.id, requestedTodoId: t.id, requestedOrderId: 'second', storageRoot: '/consumers/two' };
    expect(l.reserveWorkspaceConsumer(second)).not.toHaveProperty('refused');
    const first = l.listPendingWorkspaceConsumers(1)[0]!;
    const next = l.listPendingWorkspaceConsumers(1, { updatedAt: first.updatedAt, id: first.id });
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(first.id);
    expect(l.listPendingWorkspaceConsumers(1, { updatedAt: next[0]!.updatedAt, id: next[0]!.id })).toEqual([]);
});
test('new pending finalization and bound import/settlement cannot bypass the root hold', () => {
    const { l, input, w, db } = fileSetup();
    l.reserveWorkspaceConsumer(input);
    const bound = { todoId: input.sourceTodoId, orderId: input.requestedOrderId, workspace: w };
    expect(l.requireTodoFinalization(bound, 5)).toBe(false);
    db.query(`UPDATE todo_workspaces SET state='finalizing',order_id=?`).run(input.requestedOrderId);
    db.query(`UPDATE orders SET finalization_required=1,finalization_result='complete',finalization_todo_id=?,finalization_workspace_root=?,finalization_workspace_generation=?`).run(w.currentTodoId, w.rootTodoId, w.generation);
    expect(l.setMainWorkspace(bound, 'finalizing', { state: 'quarantined', updatedAt: 6 })).toBe(false);
    expect(l.beginWorkspaceImport(bound, null, 'b'.repeat(40), 6)).toBe(false);
    db.query(`UPDATE todo_workspaces SET pending_import_sha=?`).run('b'.repeat(40));
    expect(l.completeWorkspaceImport(bound, 'b'.repeat(40), 6)).toBe(false);
    expect(l.settleWorkspaceAttempt(bound, 'retained', 6)).toBe(false);
});
test('plan writer A and execution B share owned ancestry after a completed continuation',()=>{
 const {l,input,next,p,t,db}=planFixture();
 db.query(`UPDATE orders SET todo_id=? WHERE id=?`).run(t.id,input.requestedOrderId);
 const child=l.continueWorkspaceConsumerPlan(input,next,7);
 db.query(`UPDATE plans SET status='approved' WHERE id=?`).run(p.id);
 const later={...input,id:crypto.randomUUID(),sourceTodoId:child.id,requestedTodoId:child.id,storageRoot:'/consumers/later',at:8};
 expect(l.reserveWorkspaceConsumer(later)).not.toHaveProperty('refused');
 expect(l.quarantineWorkspaceConsumer(later,9)).toBe(true);
 expect(l.beginWorkspaceConsumerFinalization(later,10)).toBe(true);
 expect(l.releaseWorkspaceConsumer(later,'cancelled',11)).toBe(true);
 const foreign=l.addTodo({...next,brief:'foreign root'},12);
 db.query(`UPDATE orders SET finalization_todo_id=?,todo_id=? WHERE id=?`).run(foreign.id,foreign.id,input.requestedOrderId);
 expect(l.reserveWorkspaceConsumer({...later,id:crypto.randomUUID(),storageRoot:'/consumers/foreign'})).toHaveProperty('refused');
});
test('plan completion receipt survives mutable child edits and rejects matching altered input',()=>{
 const {l,input,next}=planFixture();
 const child=l.continueWorkspaceConsumerPlan(input,next,7);
 l.updateTodo(child.id,{brief:'edited after completion',status:'done'});
 expect(l.continueWorkspaceConsumerPlan(input,next,8).id).toBe(child.id);
 expect(()=>l.continueWorkspaceConsumerPlan(input,{...next,brief:'edited after completion'},8)).toThrow('contradictory');
 expect(l.workspaceConsumer(input.id)).toMatchObject({effectTodoId:child.id});
 expect(l.workspaceConsumer(input.id)?.effectPayloadHash).toMatch(/^[a-f0-9]{64}$/);
});
test('completion receipt canonicalizes semantic defaults without trusting current child fields',()=>{
 const {l,input,next}=planFixture();
 const child=l.continueWorkspaceConsumerPlan(input,next,7);
 const equivalent={...next,execution:'auto' as const,lane:'main' as const,size:'big' as const,workKind:'feature' as const,acceptance:[],prCont:false,cause:undefined};
 expect(l.continueWorkspaceConsumerPlan(input,equivalent,8).id).toBe(child.id);
 expect(()=>l.continueWorkspaceConsumerPlan(input,{...equivalent,workClass:'interactive'},8)).toThrow('contradictory');
});
test('plan reads can complete without an Execute receipt and cannot Execute later through that token',()=>{
 const {l,input,next,db}=planFixture();
 expect(()=>db.query(`UPDATE workspace_consumers SET effect_todo_id=requested_todo_id WHERE id=?`).run(input.id)).toThrow();
 expect(l.releaseWorkspaceConsumer(input,'complete',7)).toBe(true);
 expect(l.workspaceConsumer(input.id)?.effectTodoId).toBeUndefined();
 expect(l.workspaceConsumer(input.id)?.effectPayloadHash).toBeUndefined();
 expect(()=>l.continueWorkspaceConsumerPlan(input,next,8)).toThrow('completed without continuation');
 expect(db.query(`SELECT id FROM project_todos WHERE continuation_of=?`).get(input.sourceTodoId)).toBeNull();
});
test('idle private plan status reads remain available after execution, completion and abandonment',()=>{
 const {l,input,p,db}=planFixture();
 expect(l.releaseWorkspaceConsumer(input,'complete',7)).toBe(true);
 for(const status of ['executing','done','abandoned']) {
  db.query(`UPDATE plans SET status=? WHERE id=?`).run(status,p.id);
  const read={...input,id:crypto.randomUUID(),storageRoot:`/consumers/read-${status}`,at:8};
  expect(l.reserveWorkspaceConsumer(read)).not.toHaveProperty('refused');
  expect(l.activateWorkspaceConsumer(read,'b'.repeat(40),9)).toBe(true);
  expect(l.beginWorkspaceConsumerFinalization(read,10)).toBe(true);
  expect(l.releaseWorkspaceConsumer(read,'complete',11)).toBe(true);
  expect(l.workspaceConsumer(read.id)?.effectTodoId).toBeUndefined();
 }
});
test('cleanup adoption records create-before-record resources without granting execution authority',()=>{
 for(const consumerState of ['reserved','active','finalizing','quarantined'] as const) {
  for(const resourceState of ['reserved','unknown'] as const) {
   for(const mismatch of [false,true]) {
    const {l,input,db}=fileSetup();
    expect(l.reserveWorkspaceConsumer(input)).not.toHaveProperty('refused');
    if(consumerState==='active') expect(l.activateWorkspaceConsumer(input,'b'.repeat(40),5)).toBe(true);
    expect(l.reserveWorkspaceConsumerContainer(input,'op','name',6)).toBe(true);
    if(resourceState==='unknown') expect(l.transitionWorkspaceConsumerContainer(input,'op','reserved','unknown')).toBe(true);
    if(consumerState==='finalizing') expect(l.beginWorkspaceConsumerFinalization(input,7)).toBe(true);
    if(consumerState==='quarantined') expect(l.quarantineWorkspaceConsumer(input,7)).toBe(true);
    if(mismatch) db.query(`UPDATE todo_workspaces SET generation=generation+1`).run();
    if(mismatch || consumerState==='finalizing' || consumerState==='quarantined') expect(l.transitionWorkspaceConsumerContainer(input,'op',resourceState,'created','observed-id')).toBe(false);
    expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op',resourceState,'name','observed-id')).toBe(true);
    expect(l.workspaceConsumer(input.id)?.container).toMatchObject({opId:'op',name:'name',state:'created',containerId:'observed-id'});
    expect(l.transitionWorkspaceConsumerContainer(input,'op','created','running')).toBe(false);
    expect(l.activateWorkspaceConsumer(input,'b'.repeat(40),8)).toBe(false);
    expect(l.reserveWorkspaceConsumerContainer(input,'other','other',8)).toBe(false);
    expect(l.transitionWorkspaceConsumerContainer(input,'op','created','removed')).toBe(true);
    expect(l.clearWorkspaceConsumerContainer(input,'op')).toBe(true);
    expect(l.beginWorkspaceConsumerFinalization(input,9)).toBe(true);
    expect(l.releaseWorkspaceConsumer(input,'unavailable',10)).toBe(true);
   }
  }
 }
});
test('cleanup adoption compares the complete token, resource identity and expected state',()=>{
 const {l,input}=setup();l.reserveWorkspaceConsumer(input);
 expect(l.reserveWorkspaceConsumerContainer(input,'op','name',5)).toBe(true);
 for(const patch of [{id:crypto.randomUUID()},{rootTodoId:999},{sourceTodoId:999},{sourceGeneration:999},{requestedTodoId:999},{requestedOrderId:'foreign'}])
  expect(l.adoptWorkspaceConsumerContainerForCleanup({...input,...patch},'op','reserved','name','id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'foreign','reserved','name','id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','reserved','foreign','id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','unknown','name','id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','reserved','name','invalid id')).toBe(false);
 expect(l.transitionWorkspaceConsumerContainer(input,'op','reserved','created','immutable-id')).toBe(true);
 expect(l.transitionWorkspaceConsumerContainer(input,'op','created','unknown')).toBe(true);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','unknown','name','replacement-id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','unknown','name','immutable-id')).toBe(true);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','unknown','name','immutable-id')).toBe(false);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','created','name','immutable-id')).toBe(false);
 expect(l.transitionWorkspaceConsumerContainer(input,'op','created','removed')).toBe(true);
 expect(l.clearWorkspaceConsumerContainer(input,'op')).toBe(true);
 expect(l.beginWorkspaceConsumerFinalization(input,6)).toBe(true);
 expect(l.releaseWorkspaceConsumer(input,'unavailable',7)).toBe(true);
 expect(l.adoptWorkspaceConsumerContainerForCleanup(input,'op','reserved','name','immutable-id')).toBe(false);
});

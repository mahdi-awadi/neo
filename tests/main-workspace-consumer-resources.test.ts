import { expect, test } from 'bun:test';
import { consumerContainerIdentity, consumerContainerLabels, makeConsumerContainerStore } from '../src/engine/main-workspace-consumer-resources';
import type { WorkspaceConsumerToken } from '../src/engine/main-workspace-types';
const token: WorkspaceConsumerToken = { id: '12345678-1234-4234-8234-123456789abc', rootTodoId: 1, sourceTodoId: 2, sourceGeneration: 3, requestedTodoId: 4, requestedOrderId: 'order' };
test('consumer UUID names and full labels separate resources from workspace attempts', () => {
    const identity = consumerContainerIdentity(token, 'op');
    expect(identity.name).toBe(`neo-consumer-${token.id}-op`);
    expect(consumerContainerLabels(identity)).toEqual({ 'neo.workspace.scope': 'workspace-consumer', 'neo.consumer.id': token.id, 'neo.consumer.root': '1', 'neo.consumer.source-todo': '2', 'neo.consumer.source-generation': '3', 'neo.consumer.requested-todo': '4', 'neo.consumer.requested-order': 'order', 'neo.consumer.operation': 'op' });
    expect(consumerContainerIdentity({ ...token, id: '22345678-1234-4234-8234-123456789abc' }, 'op').name).not.toBe(identity.name);
});
test('consumer store exact-token reads refuse stale generation and forged order', () => {
    const store = makeConsumerContainerStore({ workspaceConsumer: () => ({ ...token, state: 'active' }) } as any);
    expect(store.read(token)).toEqual({ quarantined: false, container: undefined });
    for (const changed of [{ sourceGeneration: 4 }, { requestedOrderId: 'forged' }, { requestedTodoId: 5 }, { id: 'forged' }])
        expect(store.read({ ...token, ...changed })).toBeUndefined();
});
import { openLedger } from '../src/engine/ledger';
import { createWorkspaceOperationLock, type ContainerObservation } from '../src/engine/main-workspace-resources';
import { withConsumerContainer, reconcileConsumerContainer, type ConsumerResourceDeps } from '../src/engine/main-workspace-consumer-resources';
function fixture() {
    const l = openLedger(':memory:');
    const todo = l.addTodo({ project: 'p', folder: '/p', brief: 'work', workClass: 'background', createdBy: 'company' }, 1);
    const w = l.reserveMainWorkspace({ rootTodoId: todo.id, currentTodoId: todo.id, projectFolder: '/p', path: '/w', branch: 'neo/1', baseBranch: 'main', baseSha: 'a'.repeat(40), ports: [], namespace: 'n', at: 2, projectCapacity: 3, hostCapacity: 3, activeProjectRuns: 0, activeHostRuns: 0 });
    if ('refused' in w)
        throw Error(w.refused);
    l.settleWorkspacePreparation(w, 'reserved', 'retained', 3);
    l.recordOrder({ id: 'order', source: 'neo', folder: '/p', task: 'work', chatId: 1, createdAt: 1 });
    l.updateTodo(todo.id, { status: 'awaiting-acceptance', orderId: 'order' });
    l.recordEvent('claim_recorded', { orderId: 'order', at: 3, data: { status: 'ready', summary: 'done' } });
    const t = { ...token, rootTodoId: todo.id, sourceTodoId: todo.id, sourceGeneration: w.generation, requestedTodoId: todo.id };
    const c = l.reserveWorkspaceConsumer({ ...t, kind: 'reverify', expectedSourceState: 'retained', storageRoot: '/consumers/one', at: 4, projectCapacity: 3, hostCapacity: 3, activeProjectRuns: 0, activeHostRuns: 0 });
    if ('refused' in c)
        throw Error(c.refused);
    let observed: ContainerObservation = { kind: 'absent' };
    const calls: string[] = [];
    const deps: ConsumerResourceDeps<string, string> = { ledger: l, lock: createWorkspaceOperationLock(), operationId: () => 'op', now: () => 5, attention: () => { calls.push('attention'); }, controller: {
            create: async (_op, i) => { calls.push('create'); return observed = { kind: 'present', id: 'container-id', name: i.name, labels: consumerContainerLabels(i), state: 'created' }; },
            start: async () => { calls.push('start'); if (observed.kind !== 'present')
                throw Error(); return observed = { ...observed, state: 'running' }; }, wait: async () => { calls.push('wait'); return 'done'; },
            inspect: async () => { calls.push('inspect'); return observed; }, remove: async () => { calls.push('remove'); observed = { kind: 'absent' }; },
        } };
    return { l, t, deps, calls, get observed() { return observed; }, set observed(value: ContainerObservation) { observed = value; } };
}
for (const state of ['finalizing', 'quarantined'] as const)
    test(`consumer ${state} refuses admission before create`, async () => {
        const f = fixture();
        if (state === 'finalizing')
            f.l.beginWorkspaceConsumerFinalization(f.t, 5);
        else
            f.l.quarantineWorkspaceConsumer(f.t, 5);
        expect(await withConsumerContainer(f.t, 'check', f.deps)).toEqual({ ok: false, reason: 'stale_attempt' });
        expect(f.calls).toEqual([]);
    });
test('consumer recovery adopts create-before-record and closes execution while removing exact resource', async () => {
    const f = fixture(), identity = consumerContainerIdentity(f.t, 'op');
    expect(f.l.reserveWorkspaceConsumerContainer(f.t, 'op', identity.name, 5)).toBe(true);
    f.observed = { kind: 'present', id: 'container-id', name: identity.name, labels: consumerContainerLabels(identity), state: 'created' };
    expect(await reconcileConsumerContainer(f.t, f.deps)).toBe('clear');
    expect(f.l.workspaceConsumer(f.t.id)).toMatchObject({ state: 'quarantined' });
    expect(f.l.workspaceConsumer(f.t.id)?.container).toBeUndefined();
    expect(f.calls).toEqual(['inspect', 'remove', 'inspect']);
    expect(await withConsumerContainer(f.t, 'check', f.deps)).toEqual({ ok: false, reason: 'stale_attempt' });
});
for (const kind of ['unknown', 'foreign'] as const)
    test(`consumer ${kind} cleanup quarantines without removal`, async () => {
        const f = fixture(), identity = consumerContainerIdentity(f.t, 'op');
        f.l.reserveWorkspaceConsumerContainer(f.t, 'op', identity.name, 5);
        f.observed = kind === 'unknown' ? { kind: 'unknown' } : { kind: 'present', id: 'container-id', name: identity.name, labels: { ...consumerContainerLabels(identity), 'neo.consumer.requested-order': 'forged' }, state: 'created' };
        expect(await reconcileConsumerContainer(f.t, f.deps)).toBe('quarantined');
        expect(f.calls).not.toContain('remove');
        expect(f.l.workspaceConsumer(f.t.id)?.state).toBe('quarantined');
    });
test('consumer supplied lease reconciles without nested lock acquisition', async () => {
    const f = fixture();
    let calls = 0;
    const run = f.deps.lock.run;
    f.deps.lock.run = async (...args) => { calls++; return run(...args); };
    await f.deps.lock.withLease(f.t.rootTodoId, async (lease) => { expect(await reconcileConsumerContainer(f.t, f.deps, lease)).toBe('clear'); });
    expect(calls).toBe(1);
});
test('consumer container runs and positively clears using its complete durable token', async () => {
    const f = fixture();
    expect(f.l.activateWorkspaceConsumer(f.t, 'a'.repeat(40), 5)).toBe(true);
    expect(await withConsumerContainer(f.t, 'check', f.deps)).toEqual({ ok: true, value: 'done' });
    expect(f.calls).toEqual(['create', 'start', 'wait', 'inspect', 'remove', 'inspect']);
    expect(f.l.workspaceConsumer(f.t.id)?.container).toBeUndefined();
});

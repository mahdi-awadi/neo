import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../src/engine/ledger';
import { DEFAULT_DISPATCH_MANY_CFG } from '../src/engine/parallel-cfg';
import { batchOutcomes, cancelDispatchBatch, reconcileDispatchBatches, submitDispatchBatch, synthesisBrief, BatchEvidenceCapError, BatchEvidenceCountError, type BatchDeps } from '../src/engine/dispatch-batch';
import type { BatchInput, BatchCaller } from '../src/engine/dispatch-batch-types';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'batch-')); roots.push(root); mkdirSync(join(root, 'p'));
  const ledger = openLedger(':memory:');
  const caller: BatchCaller = { parentOrderId: 'company-order', source: 'neo', company: true, workClass: 'background' };
  let enabled = true;
  const bounds = { reconcileBatchesPerPass: 10, maxContinuationDepth: 20, maxEvidenceRefsPerChild: 4, maxChildEvidenceChars: 500 };
  const deps: BatchDeps = { ledger, trustedCaller: caller, cfg: () => ({ ...DEFAULT_DISPATCH_MANY_CFG, ...bounds, enabled }),
    admission: { workRoot: root }, now: () => 10 };
  const input: BatchInput = { key: 'key', children: [{ project: 'p', task: 'A self-contained brief' }, { project: 'p', task: 'Independent B' }], synthesis: { project: 'p', task: 'Report each result' } };
  return { ledger, caller, deps, input, bounds, disable: () => { enabled = false; }, enable: () => { enabled = true; } };
}
test('all children validate before admission; unknown fields and projects cannot inject options', async () => {
  const f = fixture();
  expect((await submitDispatchBatch({ ...f.input, children: [...f.input.children, { project: 'missing', task: 'bad' }] }, f.caller, f.deps)).ok).toBe(false);
  expect((await submitDispatchBatch({ ...f.input, children: [{ ...f.input.children[0]!, lane: 'side' }] } as any, f.caller, f.deps)).ok).toBe(false);
  expect((await submitDispatchBatch({ ...f.input, children: [{ ...f.input.children[0]!, size: 'unbounded' }] } as any, f.caller, f.deps)).ok).toBe(false);
  expect((await submitDispatchBatch({ ...f.input, synthesis: { ...f.input.synthesis, acceptance: [{ text: 'run', kind: 'required-auto', check: ['curl'] }] } } as any, f.caller, f.deps)).ok).toBe(false);
  expect(f.ledger.listTodos({})).toHaveLength(0);
});
test('exact caller key idempotent; trusted lineage and work class inherited; children stay self-contained', async () => {
  const f = fixture(), result = await submitDispatchBatch(f.input, f.caller, f.deps); if (!result.ok) throw Error(result.reason);
  expect(await submitDispatchBatch(f.input, f.caller, f.deps)).toEqual({ ...result, reused: true });
  expect((await submitDispatchBatch({ ...f.input, synthesis: { ...f.input.synthesis, task: 'changed' } }, f.caller, f.deps)).ok).toBe(false);
  for (const id of result.children) expect(f.ledger.todoById(id)).toMatchObject({ workClass: 'background', createdBy: 'company', lane: 'main' });
  expect(f.ledger.todoById(result.children[0]!)!.brief).toBe(f.input.children[0]!.task);
  expect(f.ledger.todoById(result.synthesis)).toMatchObject({ execution: 'exclusive', workKind: 'investigate', size: 'standard' });
  expect(f.ledger.dispatchBatchById(result.id)!.caller.parentOrderId).toBe(f.caller.parentOrderId);
  for (const forged of [{ ...f.caller, source: 'customer' }, { ...f.caller, parentOrderId: '' }, { ...f.caller, parentOrderId: 'other' }, { ...f.caller, workClass: 'interactive' }, { ...f.caller, company: false }])
    expect((await submitDispatchBatch(f.input, forged as any, f.deps)).ok).toBe(false);
});
function finish(f: ReturnType<typeof fixture>, id: number, status: 'done' | 'failed' = 'done', order = `o${id}`) {
  f.ledger.recordOrder({ id: order, source: 'neo', folder: '/p', task: 'work', createdAt: 1, chatId: 1 });
  f.ledger.updateTodo(id, { status, orderId: order }); f.ledger.requireTodoFinalization({ todoId: id, orderId: order }, 2);
  return () => f.ledger.finalizeTodoAttempt({ todoId: id, orderId: order }, 'complete', 3);
}
test('failed and cancelled release once after order finalization; disabled retains immutable snapshot on late retry', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const finalize = finish(f, b.children[0]!, 'failed'); f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' });
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  finalize(); f.disable(); await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  f.enable(); await reconcileDispatchBatches(f.deps); const batch = f.ledger.dispatchBatchById(b.id)!;
  expect(batch.state).toBe('released'); expect(batch.outcomes!.map(o => o.status)).toEqual(['failed', 'cancelled']);
  f.ledger.updateTodo(b.children[0]!, { status: 'retry' }); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)).toEqual(batch);
});
test('continuations and stale canonical callbacks hold until every order consumer completes', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const old = b.children[0]!, finishOld = finish(f, old, 'done', 'old');
  const next = f.ledger.continueTodo(old, { project: 'p', folder: f.ledger.todoById(old)!.folder, brief: 'continue', workClass: 'background', createdBy: 'company' }, 4);
  const finishNext = finish(f, next.id, 'done', 'next'); f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' });
  finishOld(); await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  finishNext(); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)!.outcomes![0]!.todoIds).toEqual([old, next.id]);
});
test('retry waiting acceptance and running are never final', async () => {
  for (const status of ['retry', 'waiting', 'awaiting-acceptance', 'running', 'queued'] as const) {
    const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
    f.ledger.updateTodo(b.children[0]!, { status }); f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' });
    await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  }
});
test('cancel synthesis and queued children; running children remain; foreign caller refuses', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  f.ledger.updateTodo(b.children[0]!, { status: 'running' });
  expect((await cancelDispatchBatch(b.id, { ...f.caller, parentOrderId: 'other' }, f.deps)).ok).toBe(false);
  expect(await cancelDispatchBatch(b.id, f.caller, f.deps)).toMatchObject({ ok: true, runningChildren: [b.children[0]!] });
  expect(f.ledger.todoById(b.children[0]!)!.status).toBe('running'); expect(f.ledger.todoById(b.children[1]!)!.status).toBe('cancelled');
  expect(f.ledger.todoById(b.synthesis)!.status).toBe('cancelled'); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('cancelled');
});
test('bounded evidence uses structured fields only, redacts secrets and counts omitted sections', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled', result: 'RAW TRANSCRIPT NEVER INCLUDE' });
  const members = f.ledger.dispatchBatchById(b.id)!.members, todos = b.children.map(id => f.ledger.todoById(id)!);
  const outcomes = batchOutcomes(members, todos, new Map([[b.children[0]!, { headSha: 'a'.repeat(40), branch: 'neo/todo-1', evidenceRefs: ['https://example.org/evidence?token=secret'], summary: 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890', transcript: 'forbidden' } as any]]));
  if ('waiting' in outcomes) throw Error('unexpected hold');
  expect(() => synthesisBrief('Report', outcomes, 180)).toThrow(BatchEvidenceCapError);
  const brief = synthesisBrief('Report', outcomes, 1000);
  expect(brief.slice('Report\n\n'.length).length).toBeLessThanOrEqual(1000);
  expect(brief).not.toContain('RAW TRANSCRIPT'); expect(brief).not.toContain('sk-proj-'); expect(brief).not.toContain('token='); expect(brief).not.toContain('forbidden');
  expect(brief).toContain('omitted'); expect(brief).toContain('cancelled'); expect(brief).toContain('not merged/live');
});
test('direct synthesis todo cancellation only cancels automatic release, including while disabled', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  f.ledger.updateTodo(b.synthesis, { status: 'cancelled' }); f.disable(); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('cancelled');
  expect(f.ledger.todoById(b.children[0]!)!.status).toBe('queued');
});
test('bounded passes do not starve later batches behind long-running first batch', async () => {
  const f = fixture(); f.bounds.reconcileBatchesPerPass = 1;
  const first = await submitDispatchBatch(f.input, f.caller, f.deps), second = await submitDispatchBatch({ ...f.input, key: 'later' }, f.caller, f.deps);
  if (!first.ok || !second.ok) throw Error('admission');
  for (const id of second.children) f.ledger.updateTodo(id, { status: 'cancelled' });
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(second.id)!.state).toBe('waiting');
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(second.id)!.state).toBe('released');
});
test('recovery executes before release and while disabled without inferring todo success', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const finalize = finish(f, b.children[0]!), finalizeOther = finish(f, b.children[1]!);
  let recoveries = 0;
  f.deps.recoverFinalizations = async () => { recoveries++; finalize(); finalizeOther(); };
  f.disable(); await reconcileDispatchBatches(f.deps); expect(recoveries).toBe(1); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  f.enable(); await reconcileDispatchBatches(f.deps); expect(recoveries).toBe(2); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('released');
});
test('stale canonical retry finalizer settles only its order; release waits for current order', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const oldFinalizer = finish(f, b.children[0]!, 'failed', 'attempt-a');
  f.ledger.updateTodo(b.children[0]!, { status: 'retry' }); const currentFinalizer = finish(f, b.children[0]!, 'done', 'attempt-b');
  f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' }); oldFinalizer();
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  currentFinalizer(); await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('released');
});
test('ancestry bound holds instead of silently dropping ids', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const ancestorFinalizer = finish(f, b.children[0]!); ancestorFinalizer();
  const next = f.ledger.continueTodo(b.children[0]!, { project: 'p', folder: f.ledger.todoById(b.children[0]!)!.folder, brief: 'continue', workClass: 'background', createdBy: 'company' }, 3);
  finish(f, next.id)(); f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' }); f.bounds.maxContinuationDepth = 1;
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  f.bounds.maxContinuationDepth = 2; await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('released');
});
test('evidence is redacted before truncation can split a credential', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
  f.bounds.maxChildEvidenceChars = 12; f.deps.readEvidence = () => ({ summary: 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890' });
  await reconcileDispatchBatches(f.deps); const batch = f.ledger.dispatchBatchById(b.id)!;
  expect(batch.outcomes![0]!.summary).toContain('[withheld]'); expect(batch.outcomes![0]!.summary).not.toContain('sk-proj-');
});
test('identity spine too large explicitly holds; cap increase releases and evidence omission counts include reader bounds', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
  f.deps.cfg = () => ({ ...DEFAULT_DISPATCH_MANY_CFG, ...f.bounds, enabled: true, maxEvidenceChars: 1 });
  f.deps.readEvidence = () => ({ branch: 'neo/todo-owned', headSha: 'a'.repeat(40), evidenceRefs: Array.from({ length: 7 }, (_, i) => `evidence/${i}`) });
  await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  expect(f.ledger.todoById(b.synthesis)!.brief).toBe(f.input.synthesis.task);
  f.deps.cfg = () => ({ ...DEFAULT_DISPATCH_MANY_CFG, ...f.bounds, enabled: true }); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('released');
  expect(f.ledger.dispatchBatchById(b.id)!.outcomes![0]!.omittedEvidenceRefs).toBe(3);
  expect(f.ledger.todoById(b.synthesis)!.brief).toContain('6 refs');
});
test('same-root continuation cannot turn a failed sibling into a successful outcome', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  finish(f, b.children[0]!, 'failed')(); finish(f, b.children[1]!)();
  const next = f.ledger.continueTodo(b.children[1]!, { project: 'p', folder: f.ledger.todoById(b.children[1]!)!.folder, brief: 'continued', workClass: 'background', createdBy: 'company' }, 4);
  finish(f, next.id)(); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)!.outcomes!.map(o => o.status)).toEqual(['failed', 'done']);
});
test('finalized order still waits for workspace finalizing cleanup; missing exact head is explicit', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  const id = b.children[0]!, todo = f.ledger.todoById(id)!;
  const w = f.ledger.reserveMainWorkspace({ rootTodoId: id, currentTodoId: id, projectFolder: todo.folder, path: '/private', branch: `neo/todo-${id}`, baseBranch: 'main', baseSha: 'a'.repeat(40), ports: [40000], namespace: 'test', at: 1, projectCapacity: 2, hostCapacity: 2, activeProjectRuns: 0, activeHostRuns: 0 });
  if ('refused' in w) throw Error(w.refused);
  const attempt = { rootTodoId: id, currentTodoId: id, generation: w.generation }, bound = { todoId: id, orderId: 'workspace-order', workspace: attempt };
  f.ledger.recordOrder({ id: bound.orderId, source: 'neo', folder: todo.folder, task: 'work', chatId: 1, createdAt: 1 });
  f.ledger.setMainWorkspace(attempt, 'reserved', { state: 'running', orderId: bound.orderId, updatedAt: 2 });
  f.ledger.updateTodo(id, { status: 'done', orderId: bound.orderId }); f.ledger.requireTodoFinalization(bound, 2);
  f.ledger.setMainWorkspace(bound, 'running', { state: 'finalizing', updatedAt: 3 }); f.ledger.finalizeTodoAttempt(bound, 'unavailable', 4);
  f.ledger.updateTodo(b.children[1]!, { status: 'cancelled' }); await reconcileDispatchBatches(f.deps);
  expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
  expect(f.ledger.settleWorkspaceAttempt(bound, 'retained', 5)).toBe(true); await reconcileDispatchBatches(f.deps);
  const batch = f.ledger.dispatchBatchById(b.id)!; expect(batch.state).toBe('released');
  expect(batch.outcomes![0]!).toMatchObject({ retainedWorkspace: true, reason: 'Exact revision unavailable', branch: `neo/todo-${id}` });
  expect(batch.outcomes![0]!.headSha).toBeUndefined();
});
test('reader omission counts survive each field and sum with local trimming in snapshot and footer', async () => {
  for (const counts of [{ omittedRefs: 7 }, { omittedSections: 3 }, { omittedRefs: 7, omittedSections: 3 }]) {
    const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
    for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
    f.deps.readEvidence = todo => todo.id === b.children[0] ? { ...counts, summary: 'already bounded', evidenceRefs: ['kept'] } : {};
    await reconcileDispatchBatches(f.deps); const batch = f.ledger.dispatchBatchById(b.id)!;
    expect(batch.state).toBe('released');
    expect(batch.outcomes![0]!.omittedEvidenceRefs ?? 0).toBe(counts.omittedRefs ?? 0);
    expect(batch.outcomes![0]!.omittedEvidenceSections ?? 0).toBe(counts.omittedSections ?? 0);
    expect(f.ledger.todoById(b.synthesis)!.brief).toContain(`Evidence omitted: ${counts.omittedSections ?? 0} sections, ${counts.omittedRefs ?? 0} refs.`);
  }
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
  f.bounds.maxEvidenceRefsPerChild = 1; f.bounds.maxChildEvidenceChars = 20;
  f.deps.readEvidence = todo => todo.id === b.children[0] ? { omittedRefs: 7, omittedSections: 3, summary: 'A'.repeat(30), evidenceRefs: ['kept', 'trimmed'] } : {};
  await reconcileDispatchBatches(f.deps); const batch = f.ledger.dispatchBatchById(b.id)!;
  expect(batch.outcomes![0]).toMatchObject({ omittedEvidenceRefs: 8, omittedEvidenceSections: 4 });
  expect(f.ledger.todoById(b.synthesis)!.brief).toContain('Evidence omitted: 4 sections, 8 refs.');
});
test('malformed reader omission counts hold without leaking values; pure projection fails closed', async () => {
  for (const field of ['omittedRefs', 'omittedSections']) for (const value of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, true, false, 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890', {}]) {
    const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
    for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
    const bad = { [field]: value } as any; f.deps.readEvidence = () => bad;
    const batch = f.ledger.dispatchBatchById(b.id)!;
    expect(batchOutcomes(batch.members, b.children.map(id => f.ledger.todoById(id)!), new Map([[b.children[0]!, bad]]))).toEqual({ waiting: [b.children[0]!] });
    await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
    expect(f.ledger.todoById(b.synthesis)!.brief).toBe(f.input.synthesis.task);
    expect(f.ledger.listEvents({ kind: 'dispatch_batch_held', limit: 1 })[0]!.data).toEqual({ batchId: b.id, reason: 'invalid or overflowing evidence omission counts' });
  }
});
test('omission count overflow holds during local trimming or aggregate footer sums', async () => {
  for (const field of ['omittedRefs', 'omittedSections'] as const) for (const aggregate of [false, true]) {
    const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
    for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
    f.bounds.maxEvidenceRefsPerChild = 1; f.bounds.maxChildEvidenceChars = 20;
    f.deps.readEvidence = todo => aggregate ? { [field]: todo.id === b.children[0] ? Number.MAX_SAFE_INTEGER : 1 }
      : { [field]: Number.MAX_SAFE_INTEGER, ...(field === 'omittedRefs' ? { evidenceRefs: ['kept', 'trimmed'] } : { summary: 'A'.repeat(30) }) };
    await reconcileDispatchBatches(f.deps); expect(f.ledger.dispatchBatchById(b.id)!.state).toBe('waiting');
    expect(f.ledger.todoById(b.synthesis)!.brief).toBe(f.input.synthesis.task);
  }
});
test('pure synthesis rejects malformed snapshot counts with a constant redacted error', async () => {
  const f = fixture(), b = await submitDispatchBatch(f.input, f.caller, f.deps); if (!b.ok) throw Error(b.reason);
  for (const id of b.children) f.ledger.updateTodo(id, { status: 'cancelled' });
  const batch = f.ledger.dispatchBatchById(b.id)!, outcomes = batchOutcomes(batch.members, b.children.map(id => f.ledger.todoById(id)!), new Map());
  if ('waiting' in outcomes) throw Error('unexpected hold');
  for (const field of ['omittedEvidenceRefs', 'omittedEvidenceSections']) {
    expect(() => synthesisBrief('report', [{ ...outcomes[0]!, [field]: 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890' } as any], 2000)).toThrow(new BatchEvidenceCountError());
  }
});

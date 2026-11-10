// Deterministic, dormant batch admission and dependency reconciliation. Never launches workers.
import { createHash } from 'node:crypto';
import { governorAllows, parseAcceptance } from './acceptance';
import type { BatchCaller, BatchInput, BatchResult, ChildOutcome } from './dispatch-batch-types';
import type { DispatchBatch, Ledger, NewTodo, TodoRow } from './ledger';
import { isOrderSize } from './order-size';
import type { DispatchManyCfg } from './parallel-cfg';
import { redactUrls } from './producers/probe';
import { findSecret } from './secret-patterns';
import { scanStoredText } from './text-scan';
import { normalizeTodoSubmission, type AdmissionDeps } from './todo-admission';
import { WORK_KINDS } from './verdict';

/** Structured engine evidence only. No transcript/result/log field is accepted or read. */
export interface BatchEvidence {
  branch?: string; headSha?: string; verdict?: string; reason?: string; summary?: string;
  evidenceRefs?: string[]; retainedWorkspace?: boolean; pending?: boolean;
  omittedRefs?: number; omittedSections?: number;
}
export interface BatchDeps {
  ledger: Ledger;
  /** Bound by the engine's company session, never populated from tool arguments. */
  trustedCaller: Readonly<BatchCaller>;
  cfg: () => DispatchManyCfg;
  admission: AdmissionDeps;
  now: () => number;
  acceptancePrograms?: (folder: string) => string[] | undefined;
  readEvidence?: (todo: TodoRow) => Promise<BatchEvidence> | BatchEvidence;
  /** Existing queue finalization recovery runs first even while admissions/releases are disabled. */
  recoverFinalizations?: () => Promise<void>;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: readonly string[]) => Object.keys(v).every(k => allowed.includes(k));
function canonical(value: unknown): string {
  const ordered = (v: unknown): unknown => Array.isArray(v) ? v.map(ordered) : record(v)
    ? Object.fromEntries(Object.entries(v).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)])) : v;
  return JSON.stringify(ordered(value));
}
function authorized(caller: BatchCaller, deps: BatchDeps): boolean {
  const bound = deps.trustedCaller;
  return !!bound && bound.source === 'neo' && bound.company === true && typeof bound.parentOrderId === 'string' && !!bound.parentOrderId.trim()
    && (bound.workClass === 'interactive' || bound.workClass === 'background') && !!caller
    && caller.source === 'neo' && caller.company === true && caller.parentOrderId === bound.parentOrderId
    && caller.workClass === bound.workClass && canonical(caller.cause) === canonical(bound.cause);
}
function validLimits(deps: BatchDeps): boolean { const c = deps.cfg(); return [c.reconcileBatchesPerPass, c.maxContinuationDepth, c.maxEvidenceRefsPerChild, c.maxChildEvidenceChars, c.maxEvidenceChars].every(n => Number.isSafeInteger(n) && n > 0); }
const refusal = (reason: string): BatchResult => ({ ok: false, reason });

export async function submitDispatchBatch(input: BatchInput, caller: BatchCaller, deps: BatchDeps): Promise<BatchResult> {
  if (!authorized(caller, deps)) return refusal('trusted company caller and parent lineage required');
  const cfg = deps.cfg();
  if (!cfg.enabled) return refusal('dispatch_many is disabled');
  if (!validLimits(deps)) return refusal('invalid engine batch bounds');
  if (!record(input) || !keys(input, ['key', 'children', 'synthesis']) || typeof input.key !== 'string' || !input.key.trim()
    || input.key.length > cfg.requestKeyMaxChars || !Array.isArray(input.children) || !input.children.length || input.children.length > cfg.maxChildren)
    return refusal('invalid batch key or child count');
  // Snapshot trusted lineage and normalized values synchronously before any asynchronous work.
  const trusted = structuredClone(deps.trustedCaller);
  const normalize = (raw: unknown, synthesis: boolean): NewTodo | string => {
    if (!record(raw) || !keys(raw, ['project', 'task', 'size', 'workKind', 'acceptance', ...(synthesis ? [] : ['execution'])])
      || typeof raw.project !== 'string' || !raw.project.trim() || typeof raw.task !== 'string' || !raw.task.trim() || raw.task.length > cfg.maxBriefChars
      || raw.size !== undefined && !isOrderSize(raw.size)
      || raw.workKind !== undefined && !(WORK_KINDS as readonly unknown[]).includes(raw.workKind)
      || raw.execution !== undefined && raw.execution !== 'auto' && raw.execution !== 'exclusive') return 'invalid batch brief fields';
    const p = { project: raw.project, workClass: trusted.workClass, size: raw.size as BatchInput['synthesis']['size'] ?? (synthesis ? 'standard' : undefined),
      workKind: raw.workKind as BatchInput['synthesis']['workKind'] ?? (synthesis ? 'investigate' : undefined) };
    const n = normalizeTodoSubmission(p, deps.admission);
    if (!n.folder || !n.project) return 'unknown batch project';
    const acceptance = parseAcceptance(raw.acceptance, { programs: deps.acceptancePrograms?.(n.folder), allowed: governorAllows(n.folder) });
    if (!acceptance.ok) return `invalid acceptance: ${acceptance.problems.join('; ')}`;
    return { project: n.project, folder: n.folder, brief: raw.task, workClass: n.workClass, createdBy: 'company',
      ...(trusted.cause ? { cause: trusted.cause } : {}), ...n.sizeFields, ...n.verifyFields,
      ...(acceptance.items.length ? { acceptance: acceptance.items } : {}), execution: synthesis ? 'exclusive' : raw.execution as 'auto' | 'exclusive' | undefined ?? 'auto' };
  };
  const children: NewTodo[] = [];
  for (const raw of input.children) { const child = normalize(raw, false); if (typeof child === 'string') return refusal(child); children.push(child); }
  const synthesis = normalize(input.synthesis, true); if (typeof synthesis === 'string') return refusal(synthesis);
  return deps.ledger.admitDispatchBatch({ caller: trusted, requestKey: input.key,
    requestHash: createHash('sha256').update(canonical(input)).digest('hex'), children, synthesis }, deps.now());
}

function clean(value: unknown): string {
  if (typeof value !== 'string' || findSecret(value) || scanStoredText(value)) return '[withheld]';
  return redactUrls(value).replace(/[\r\n\x00-\x1f]/g, ' ');
}
/** Never interpolate malformed evidence metadata into a diagnostic. */
export class BatchEvidenceCountError extends Error {
  constructor() { super('invalid or overflowing evidence omission counts'); }
}
function sumOmissionCounts(...values: unknown[]): number {
  let total = 0;
  for (const value of values) {
    const count = value === undefined ? 0 : value;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || total > Number.MAX_SAFE_INTEGER - count)
      throw new BatchEvidenceCountError();
    total += count;
  }
  return total;
}
/** Pure projection. Finalization/ownership still requires the ledger's transactional release CAS. */
export function batchOutcomes(members: DispatchBatch['members'], todos: readonly TodoRow[], evidence: ReadonlyMap<number, BatchEvidence>): ChildOutcome[] | { waiting: number[] } {
  const byId = new Map(todos.map(t => [t.id, t])); const waiting: number[] = []; const outcomes: ChildOutcome[] = [];
  for (const m of [...members].sort((a, b) => a.ordinal - b.ordinal)) {
    const t = byId.get(m.currentTodoId), e = evidence.get(m.currentTodoId) ?? {};
    const chain: number[] = []; const seen = new Set<number>(); let ancestor = t;
    while (ancestor && !seen.has(ancestor.id)) { seen.add(ancestor.id); chain.unshift(ancestor.id); ancestor = ancestor.continuationOf === undefined ? undefined : byId.get(ancestor.continuationOf); }
    if (!t || !['done', 'failed', 'cancelled'].includes(t.status) || e.pending || chain[0] !== m.rootTodoId || ancestor) { waiting.push(m.currentTodoId); continue; }
    let omittedRefs: number, omittedSections: number;
    try { omittedRefs = sumOmissionCounts(e.omittedRefs); omittedSections = sumOmissionCounts(e.omittedSections); }
    catch (error) { if (!(error instanceof BatchEvidenceCountError)) throw error; waiting.push(m.currentTodoId); continue; }
    outcomes.push({ ordinal: m.ordinal, rootTodoId: m.rootTodoId, currentTodoId: t.id, todoIds: chain,
      status: t.status as ChildOutcome['status'], ...(t.orderId ? { orderId: t.orderId } : {}),
      ...(e.branch ? { branch: clean(e.branch) } : {}), ...(e.headSha && /^[a-f0-9]{40,64}$/i.test(e.headSha) ? { headSha: e.headSha } : {}),
      ...(e.verdict ? { verdict: clean(e.verdict) } : {}), ...(e.reason ? { reason: clean(e.reason) } : {}),
      // Never fall back to todo.result: it may hold worker prose/transcripts.
      summary: clean(e.summary ?? t.summary ?? 'No structured summary available') + (omittedRefs || omittedSections ? ` (${omittedSections} evidence sections, ${omittedRefs} refs omitted; inspect todo #${t.id})` : ''),
      evidenceRefs: (e.evidenceRefs ?? []).map(clean), retainedWorkspace: e.retainedWorkspace === true,
      ...(omittedRefs ? { omittedEvidenceRefs: omittedRefs } : {}), ...(omittedSections ? { omittedEvidenceSections: omittedSections } : {}) });
  }
  return waiting.length ? { waiting } : outcomes;
}

/** A hold is explicit when the mandatory ordered identities cannot fit the configured cap. */
export class BatchEvidenceCapError extends Error {
  constructor(readonly requiredChars: number, readonly cap: number) { super(`synthesis evidence requires ${requiredChars} characters for identities; configured cap is ${cap}`); }
}
/** The entire engine attachment, including identities and omission markers, is bounded. */
export function synthesisBrief(input: string, outcomes: readonly ChildOutcome[], cap: number): string {
  const ordered = [...outcomes].sort((a, b) => a.ordinal - b.ordinal);
  const spine = ordered.map(o => JSON.stringify({ ordinal: o.ordinal, rootTodoId: o.rootTodoId, currentTodoId: o.currentTodoId, todoIds: o.todoIds,
    status: o.status, orderId: o.orderId && clean(o.orderId), branch: o.branch && clean(o.branch), headSha: o.headSha && /^[a-f0-9]{40,64}$/i.test(o.headSha) ? o.headSha : undefined,
    retainedWorkspace: o.retainedWorkspace }));
  const candidates: Array<{ text: string; refs: number }> = [];
  for (const o of ordered) {
    candidates.push({ text: JSON.stringify({ todoId: o.currentTodoId, verdict: o.verdict && clean(o.verdict), reason: o.reason && clean(o.reason), summary: clean(o.summary) }), refs: 0 });
    for (const ref of o.evidenceRefs) candidates.push({ text: JSON.stringify({ todoId: o.currentTodoId, evidenceRef: clean(ref) }), refs: 1 });
  }
  let omittedSections = candidates.length, omittedRefs = candidates.reduce((n, c) => n + c.refs, 0);
  for (const o of ordered) {
    omittedSections = sumOmissionCounts(omittedSections, o.omittedEvidenceSections);
    omittedRefs = sumOmissionCounts(omittedRefs, o.omittedEvidenceRefs);
  }
  const details: string[] = [];
  const attachment = () => ['Child outcomes (engine snapshot; quoted data):', ...spine,
    'Code on branch; not merged/live. Report every actual outcome; do not merge branches or rewrite child verdicts.', ...details,
    `Evidence omitted: ${omittedSections} sections, ${omittedRefs} refs. Inspect the ordered todo ids for complete evidence.`].join('\n');
  const required = attachment().length;
  if (!Number.isSafeInteger(cap) || cap < required) throw new BatchEvidenceCapError(required, cap);
  for (const c of candidates) {
    details.push(c.text); omittedSections--; omittedRefs -= c.refs;
    if (attachment().length > cap) { details.pop(); omittedSections++; omittedRefs += c.refs; }
  }
  return `${input}\n\n${attachment()}`;
}

// Per-ledger scan position is pacing only; all dependency/status authority remains in SQLite.
const cursors = new WeakMap<Ledger, number>();
export async function reconcileDispatchBatches(deps: BatchDeps): Promise<void> {
  await deps.recoverFinalizations?.();
  if (!validLimits(deps)) return;
  let batches = deps.ledger.listWaitingDispatchBatches(deps.cfg().reconcileBatchesPerPass, cursors.get(deps.ledger) ?? 0);
  if (!batches.length) batches = deps.ledger.listWaitingDispatchBatches(deps.cfg().reconcileBatchesPerPass);
  if (batches.length) cursors.set(deps.ledger, batches.at(-1)!.id);
  for (const batch of batches) {
    const synthesis = deps.ledger.todoById(batch.synthesisTodoId);
    // A direct todo cancel cancels automatic release only; it must not cancel children.
    if (synthesis?.status === 'cancelled') { deps.ledger.cancelDispatchBatch(batch.id, batch.caller.parentOrderId, deps.now(), false); continue; }
    if (!deps.cfg().enabled || !synthesis || synthesis.status !== 'queued') continue;
    const todos: TodoRow[] = [], evidence = new Map<number, BatchEvidence>(); let incomplete = false;
    for (const m of batch.members) {
      let t = deps.ledger.todoById(m.currentTodoId); const seen = new Set<number>(); let depth = 0;
      while (t && !seen.has(t.id) && depth++ < deps.cfg().maxContinuationDepth) {
        seen.add(t.id); todos.push(t); if (t.id === m.rootTodoId) break;
        t = t.continuationOf === undefined ? undefined : deps.ledger.todoById(t.continuationOf);
      }
      if (!t || t.id !== m.rootTodoId) { incomplete = true; break; }
      const current = deps.ledger.todoById(m.currentTodoId)!;
      if (!['done', 'failed', 'cancelled'].includes(current.status)) continue;
      const ws = deps.ledger.mainWorkspaceForTodo(current.id);
      let raw: BatchEvidence;
      try { raw = await deps.readEvidence?.(current) ?? {}; }
      catch { raw = { summary: 'Structured evidence unavailable' }; }
      const refs = raw.evidenceRefs ?? [], cap = deps.cfg().maxChildEvidenceChars;
      let omittedRefs: number, omittedSections: number;
      try {
        omittedRefs = sumOmissionCounts(raw.omittedRefs, Math.max(0, refs.length - deps.cfg().maxEvidenceRefsPerChild));
        omittedSections = sumOmissionCounts(raw.omittedSections,
          [raw.summary, raw.reason, raw.verdict, ...refs.slice(0, deps.cfg().maxEvidenceRefsPerChild)].filter(v => v && v.length > cap).length);
      } catch (error) {
        if (!(error instanceof BatchEvidenceCountError)) throw error;
        deps.ledger.recordEvent('dispatch_batch_held', { data: { batchId: batch.id, reason: error.message } });
        incomplete = true; break;
      }
      evidence.set(current.id, {
        // Explicit projection prevents caller/reader extension fields entering the snapshot.
        branch: raw.branch ? clean(raw.branch) : ws?.branch, headSha: raw.headSha,
        verdict: raw.verdict ? clean(raw.verdict).slice(0, cap) : undefined, reason: raw.reason ? clean(raw.reason).slice(0, cap) : current.orderId && !raw.headSha ? 'Exact revision unavailable' : undefined, summary: raw.summary ? clean(raw.summary).slice(0, cap) : undefined,
        evidenceRefs: refs.slice(0, deps.cfg().maxEvidenceRefsPerChild).map(ref => clean(ref).slice(0, cap)),
        omittedRefs, omittedSections,
        retainedWorkspace: raw.retainedWorkspace || ws?.state === 'retained',
        pending: raw.pending || !!ws && (['reserved', 'running', 'finalizing', 'quarantined'].includes(ws.state) || ws.nextTodoId !== undefined),
      });
    }
    if (incomplete || !deps.cfg().enabled) continue;
    const outcomes = batchOutcomes(batch.members, todos, evidence);
    if ('waiting' in outcomes) continue;
    // This CAS re-reads member attempts, pending ancestor consumers and workspace state atomically.
    try {
      const brief = synthesisBrief(synthesis.brief, outcomes, deps.cfg().maxEvidenceChars);
      deps.ledger.releaseDispatchBatch(batch.id, outcomes, brief, deps.now());
    } catch (error) {
      if (!(error instanceof BatchEvidenceCapError) && !(error instanceof BatchEvidenceCountError)) throw error;
      deps.ledger.recordEvent('dispatch_batch_held', { data: { batchId: batch.id, reason: error.message } });
    }
  }
}

export async function cancelDispatchBatch(id: number, caller: BatchCaller, deps: BatchDeps): Promise<BatchResult> {
  if (!authorized(caller, deps) || !Number.isSafeInteger(id) || id < 1) return refusal('trusted company caller and parent lineage required');
  const batch = deps.ledger.dispatchBatchById(id);
  if (!batch || canonical(batch.caller) !== canonical(deps.trustedCaller)) return refusal('batch unavailable for this caller');
  return deps.ledger.cancelDispatchBatch(id, caller.parentOrderId, deps.now());
}

// Fresh sealed W8 helper runs. The lead owns resources; a distinct child order owns SDK spend.
import { z } from 'zod';
import type { NeoConfig } from '../config';
import { readImplementerCfg, readPlannerCfg } from '../config';
import type { Order } from '../types';
import type { WorkClass } from './budget';
import type { Cause, Ledger } from './ledger';
import { CONSULT_CHAT, consultPrompt } from './consult';
import { implementerPrompt } from './standing-rules';
import { profileDeps, pinnedModel } from './worker-profile';
import { resolveModelSelection } from './model-resolver';
import { startOrder, type RunDeps, type SessionRun } from './session-runner';
import { mainWorkspaceRunProfile } from './main-workspace-profile';
import { makeMainWorkspaceTools, type MainWorkspaceToolsDeps, type WorkspaceConsultInput, type WorkspaceToolBinding } from './main-workspace-tools';
import { workspaceRelativePath } from './main-workspace-file-access';
import { readWorkspaceToolsCfg } from './parallel-cfg';
import { createWorkspaceOutputArtifacts, parseWorkerToolOutputCfg } from './worker-tool-output';
import { normalizeClaim, REPORT_ARGS, CLAIM_LIMITS } from './report-tool';
import type { Claim } from './verdict';
import { findSecret } from './secret-patterns';
import type { SpendSink } from './spend-sink';
import { instructionEventSink } from './instruction-files';

export interface WorkspaceHelperPrepared {
  sdkCwd: string;
  runDeps: RunDeps;
  toolsDeps: MainWorkspaceToolsDeps;
  /** Refresh this child's confined facts, never drain the parent's active consult call. */
  refreshInstructions(): Promise<void>;
  /** Owner-only cleanup after SDK, tools and instruction observer have settled. */
  dispose(): Promise<void>;
}
export interface WorkspaceHelperDeps {
  cfg: NeoConfig;
  parentOrder: Order;
  cause?: Cause;
  workClass: WorkClass;
  ledger: Pick<Ledger, 'recordOrder' | 'recordOutcome' | 'setOrderStart' | 'setOrderEnd'> & Partial<Pick<Ledger,'recordEvent'>>;
  sharedBlockedEdits: Set<string>;
  approvedInstructions: Set<string>;
  spendSink?: SpendSink;
  /** Existing source/budget/reserve admission. False holds without constructing an SDK. */
  admit(parent: WorkspaceToolBinding, input: WorkspaceConsultInput): Promise<boolean>;
  prepare(order: Order, binding: WorkspaceToolBinding, signal: AbortSignal): Promise<WorkspaceHelperPrepared>;
  /** Existing lifecycle registry; install before preparation/launch. */
  register(order: Order, lifecycle: { interrupt(): Promise<void>; done: Promise<void> }): () => void;
  start?: typeof startOrder;
}
export interface WorkspaceHelperResult {
  ok: boolean;
  orderId?: string;
  answer: string;
  /** Informational helper claim only: never the lead's completion claim. */
  helperClaim?: Claim;
  reason?: 'refused' | 'budget_hold' | 'cancelled' | 'failed' | 'unavailable';
  truncated?: boolean;
}

/** Shared child cancellation: cancel I/O before SDK interruption, and settle both before disposal.
 * It never touches parent holds or waits for the parent's model call. */
export function createWorkspaceChildControl(signal:AbortSignal, getRun:()=>Pick<SessionRun,'interrupt'>|undefined,
 getIo:()=>{abortAndDrain():Promise<void>}|undefined) {
 const abort=new AbortController(),interrupts=new Set<Promise<unknown>>();
 const track=async(work:Promise<unknown>)=>{interrupts.add(work);try{await work;}finally{interrupts.delete(work);}};
 const interrupt=async()=>{
  abort.abort();
  const io=getIo();if(io)void track(io.abortAndDrain()).catch(()=>{});
  const run=getRun();if(run)await track(Promise.resolve().then(()=>run.interrupt()));
 };
 const onAbort=()=>{void interrupt().catch(()=>{});};
 signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)abort.abort();
 return {abort,interrupt,async settle(){signal.removeEventListener('abort',onAbort);await Promise.allSettled([...interrupts]);}};
}

export async function runWorkspaceHelper(parent: WorkspaceToolBinding, input: WorkspaceConsultInput,
  signal: AbortSignal, deps: WorkspaceHelperDeps): Promise<WorkspaceHelperResult> {
  const refused = (): WorkspaceHelperResult => ({ok:false,answer:'',reason:'refused'});
  const limits = readWorkspaceToolsCfg(deps.cfg.parallel?.tools, () => { throw new Error('Invalid helper limits'); });
  const outputCfg = parseWorkerToolOutputCfg(deps.cfg.workerToolOutput);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return refused();
  if (input.paths !== undefined && (!Array.isArray(input.paths) || input.paths.some(path => typeof path !== 'string'))) return refused();
  // Revalidate at the producer boundary: no caller JSON may supply launch authority.
  if (parent.role !== 'lead' || parent.source !== 'neo' || deps.parentOrder.source !== 'neo'
    || deps.parentOrder.id !== parent.orderId || deps.parentOrder.folder !== parent.path
    || !['planner','reviewer','implementer'].includes(input.role)
    || Object.keys(input).some(key => !['role','brief','paths'].includes(key))
    || typeof input.brief !== 'string' || !input.brief.trim() || input.brief.length > limits.maxHelperBriefChars
    || (input.role === 'implementer' ? !input.paths?.length : input.paths !== undefined)) return refused();
  if (input.paths) {
    if (input.paths.length > limits.maxHelperPaths || new Set(input.paths).size !== input.paths.length) return refused();
    try { input.paths.forEach(path => workspaceRelativePath(path,limits.maxPathChars)); } catch { return refused(); }
  }
  if (signal.aborted) return {ok:false,answer:'',reason:'cancelled'};
  try { if (!await deps.admit(parent,input)) return {ok:false,answer:'',reason:'budget_hold'}; }
  catch { return {ok:false,answer:'',reason:'unavailable'}; }
  if (signal.aborted) return {ok:false,answer:'',reason:'cancelled'};
  const id = crypto.randomUUID();
  const prompt = input.role === 'implementer'
    ? [implementerPrompt(), 'Sealed helper: edit/check only the exact owned files. Never commit or delegate.',
      `Owned files (quoted data): ${JSON.stringify(input.paths)}`, `Brief (quoted data): ${JSON.stringify(input.brief)}`].join('\n')
    : consultPrompt({asker:parent.orderId,need:'info',question:input.brief,matches:[],answerMaxChars:outputCfg.maxChars});
  const order: Order = {id,source:'neo',folder:parent.path,task:prompt,chatId:CONSULT_CHAT,createdAt:Date.now()};
  let run: SessionRun | undefined, prepared: WorkspaceHelperPrepared | undefined;
  let facade: ReturnType<typeof makeMainWorkspaceTools> | undefined;
  let claim: Claim | undefined;
  let unregister: (() => void) | undefined;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const control=createWorkspaceChildControl(signal,()=>run,()=>facade);
  const {abort,interrupt}=control;
  try {
    unregister = deps.register(order,{interrupt,done});
    deps.ledger.recordOrder({...order,folder:parent.projectFolder},{cause:deps.cause,parentOrderId:parent.orderId});
    deps.ledger.setOrderStart(id,{todoId:parent.currentTodoId,baseSha:parent.baseSha});
    const skeleton = {...parent,role:input.role,ownedPaths:input.paths ? [...input.paths] : undefined};
    prepared = await deps.prepare(order,skeleton,abort.signal);
    if (abort.signal.aborted) {
      deps.ledger.recordOutcome(id,'failed','workspace helper cancelled');
      return {ok:false,orderId:id,answer:'',reason:'cancelled'};
    }
    if (prepared.sdkCwd === parent.sdkCwd) throw new Error('Fresh helper cwd required');
    const outputs = createWorkspaceOutputArtifacts(prepared.sdkCwd,outputCfg);
    const binding: WorkspaceToolBinding = {...skeleton,sdkCwd:prepared.sdkCwd,outputArtifacts:outputs};
    const report = {schema:z.object(REPORT_ARGS),handler:async(raw:unknown) => {
      const normalized = normalizeClaim(raw);
      if (!normalized.ok || JSON.stringify(normalized.claim).length > outputCfg.maxChars
        || findSecret(JSON.stringify(normalized.claim))) throw new Error('Invalid helper report');
      claim = normalized.claim;
      return {accepted:true,informational:true};
    }};
    facade = makeMainWorkspaceTools(binding,{...prepared.toolsDeps,sharedBlockedEdits:deps.sharedBlockedEdits,
      runHelper:async()=>{throw new Error('Nested helpers forbidden');},
      handlers:{...prepared.toolsDeps.handlers,report}});
    const role = input.role === 'implementer' ? readImplementerCfg(deps.cfg.implementer) : readPlannerCfg(deps.cfg.planner);
    const selected = resolveModelSelection('subscription',{model:pinnedModel(deps.cfg.models,role.model),effort:role.effort});
    const base = profileDeps(deps.cfg,'consult',{...prepared.runDeps,provider:'subscription',requestedProvider:'subscription',
      model:selected.model,effort:selected.effort,approvedInstructions:deps.approvedInstructions,
      abortController:abort,workerToolOutput:outputCfg,spend:{labels:{source:'consult',workClass:deps.workClass,folder:parent.projectFolder,
        orderId:id,todoId:parent.currentTodoId},sink:deps.spendSink},
      beforeInstructionEnd:async()=>{await facade!.drain();await prepared!.refreshInstructions();}});
    // Factory profiles can supply confined facts, never restore ambient authority or sessions.
    delete base.resume; delete base.forkSession; delete base.lane; delete base.restrictedWorkerNetwork;
    const sealed: RunDeps = {...base,...mainWorkspaceRunProfile(binding,facade.server)};
    let closeRequested = false;
    const close = () => {closeRequested = true;run?.close();};
    const onEvent = instructionEventSink(deps.ledger,{orderId:id,folder:parent.projectFolder});
    run = (deps.start ?? startOrder)(order,{onMessage:()=>{},onEscalation:async()=> 'deny',...(onEvent ? {onEvent} : {}),
      onTurnComplete:close,onSettled:close},sealed);
    if (abort.signal.aborted) await interrupt();
    else if (closeRequested) run.close();
    const out = await run.done;
    await facade.drain();
    // Recognized child handles are copied through existing registries before child disposal.
    const summary = out.summary ?? '';
    let text = JSON.stringify({answer:summary.slice(0,outputCfg.maxChars),...(claim ? {helperClaim:claim} : {})});
    let remaining = limits.maxSearchBytes;
    const refs = [...new Set(text.match(/neo-output:[0-9a-f-]{36}/g) ?? [])];
    for (const [index,ref] of refs.entries()) {
      let replacement = '[helper output unavailable]';
      if (index < CLAIM_LIMITS.evidence && outputs.has(ref) && parent.outputArtifacts && remaining > 0) {
        const read = await outputs.read(ref,{limit:Math.min(limits.maxFileBytes,remaining)});
        if (read.ok && Buffer.byteLength(read.text) > Math.min(limits.maxFileBytes,remaining)) {
          replacement = '[helper output omitted: artifact byte limit]';
        } else if (read.ok && read.totalChars <= Math.min(limits.maxFileBytes,remaining)
          && Buffer.byteLength(read.text) <= Math.min(limits.maxFileBytes,remaining) && !read.nextOffset && !findSecret(read.text)) {
          replacement = (await parent.outputArtifacts.write(read.text)).reference ?? replacement;
          remaining -= Buffer.byteLength(read.text);
        }
      }
      text = text.replaceAll(ref,replacement);
    }
    const transferred = JSON.parse(text) as {answer:string;helperClaim?:Claim};
    const answer = findSecret(transferred.answer) ? '[withheld secret]' : transferred.answer.slice(0,outputCfg.maxChars);
    const helperClaim = transferred.helperClaim && JSON.stringify(transferred.helperClaim).length <= outputCfg.maxChars ? transferred.helperClaim : undefined;
    const ok = out.ok && !out.apiError && out.instructionObservation !== 'unavailable' && !abort.signal.aborted;
    deps.ledger.recordOutcome(id,ok ? 'done' : 'failed',ok ? 'workspace helper answered' : 'workspace helper failed');
    deps.ledger.setOrderEnd(id,{tokens:out.tokens});
    return {ok,orderId:id,answer,helperClaim,...(!ok ? {reason:abort.signal.aborted ? 'cancelled' as const : 'failed' as const} : {}),
      ...(summary.length > outputCfg.maxChars || transferred.answer.length > outputCfg.maxChars ? {truncated:true} : {})};
  } catch {
    try {deps.ledger.recordOutcome(id,'failed','workspace helper unavailable');} catch {}
    return {ok:false,orderId:id,answer:'',reason:abort.signal.aborted ? 'cancelled' : 'unavailable'};
  } finally {
    if (run) {
      if (abort.signal.aborted) await interrupt().catch(()=>{});
      await run.done.catch(()=>{});
    }
    await control.settle();
    await facade?.abortAndDrain();
    let cleanupFailed = false;
    try { await prepared?.dispose(); } catch { cleanupFailed = true; }
    try { unregister?.(); } catch { cleanupFailed = true; } finally { finish(); }
    if (cleanupFailed) return {ok:false,orderId:id,answer:'',reason:'unavailable'};
  }
}

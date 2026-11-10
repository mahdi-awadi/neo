// Scoped continuity for a sealed main-workspace lead. No SDK launch or project filesystem authority.
import { resolve } from 'node:path';
import { finalizeScopedHandoffNote, handoffPrompt, handoffNoteBody, missingSections, type ContextReason, type HandoffFacts, type ScopedHandoffNoteStore } from './context-policy';
import type { RunResult, SessionRun } from './session-runner';

import type { WorkspaceToolBinding } from './main-workspace-tools';
import { runUnderLease, type WorkspaceOperationLock } from './main-workspace-resources';

export type WorkspaceHandoffBinding = Pick<WorkspaceToolBinding,
  'source' | 'role' | 'projectFolder' | 'rootTodoId' | 'currentTodoId' | 'generation' | 'orderId'>;
/** Stable logical-root identity, explicitly distinct from a canonical folder's note key. */
export function workspaceHandoffScope(binding: WorkspaceHandoffBinding): string {
  return `main-workspace:${JSON.stringify([resolve(binding.projectFolder), binding.rootTodoId])}`;
}
export interface ManagedWorkspaceHandoff {
  arm(input: {sessionId: string; reason: ContextReason}): {handle: string; prompt: string};
  write(handle: string, content: string): Promise<void>;
  finish(input: {reply?: string; facts: HandoffFacts}): Promise<{complete: boolean}>;
  revoke(): void;
  /** Await every admitted publication before workspace settlement or successor launch. */
  drain(): Promise<void>;
}
export interface ManagedWorkspaceHandoffDeps {
  /** Exact attempt guard, including source, role, order, generation and current running state. */
  assertCurrent(binding: Readonly<WorkspaceHandoffBinding>): void;
  store: ScopedHandoffNoteStore;
  /** The same engine-owned logical-root lock used by every generation and settlement. */
  lock: WorkspaceOperationLock;
  /** Synchronous exact-session reset. Must never clear canonical/sibling project sessions. */
  clearContinuity(owner: {binding: Readonly<WorkspaceHandoffBinding>; sessionId: string}): void;
}
export function makeManagedWorkspaceHandoff(input: WorkspaceHandoffBinding, deps: ManagedWorkspaceHandoffDeps): ManagedWorkspaceHandoff {
  const binding = Object.freeze({...input});
  if (binding.source !== 'neo' || binding.role !== 'lead' || !binding.orderId || ![binding.rootTodoId,binding.currentTodoId].every(id=>Number.isSafeInteger(id)&&id>0) || !Number.isSafeInteger(binding.generation) || binding.generation < 1) throw new Error('Handoff requires a bound Neo lead');
  const scope = workspaceHandoffScope(binding);
  let armed: {sessionId:string;reason:ContextReason;handle:string;body?:string} | undefined;
  let revoked = false, complete = false;
  let finishing: Promise<{complete:boolean}> | undefined;
  function guard() { if (revoked) throw new Error('Revoked workspace handoff'); deps.assertCurrent(binding); }
  return {
    arm(value) {
      guard();
      if (!value.sessionId || armed || complete) throw new Error('Workspace handoff already armed or session missing');
      armed = {...value,handle:crypto.randomUUID()};
      return {handle:armed.handle,prompt:handoffPrompt(binding.projectFolder, `the lead-only workspace_handoff tool using handle ${armed.handle} (Neo's scoped note; replace its content)`)};
    },
    async write(handle,content) {
      guard();
      if (!armed || handle !== armed.handle || complete || finishing) throw new Error('Unarmed or invalid workspace handoff handle');
      armed.body = content;
    },
    finish(value) {
      if (finishing) return finishing;
      finishing = deps.lock.withLease(binding.rootTodoId, lease => runUnderLease(deps.lock,binding.rootTodoId,lease,async()=>{
        try {
          guard();
          if (complete) return {complete:true};
          if (!armed) return {complete:false};
          const fileBody = armed.body === undefined ? undefined : handoffNoteBody(armed.body);
          const replyBody = value.reply === undefined ? undefined : handoffNoteBody(value.reply);
          const body = fileBody && missingSections(fileBody).length === 0 ? fileBody : replyBody;
          if (!body || missingSections(body).length) return {complete:false};
          const owner = armed;
          const saved = await finalizeScopedHandoffNote(deps.store,scope,body,{...value.facts,reason:owner.reason});
          guard();
          if (!saved || armed !== owner) return {complete:false};
          deps.clearContinuity({binding,sessionId:owner.sessionId});
          complete = true;
          return {complete:true};
        } catch { return {complete:false}; }
      }));
      void finishing.finally(()=>{finishing=undefined;});
      return finishing;
    },
    revoke() { revoked=true; armed=undefined; },
    async drain() { await finishing; },
  };
}

export type WarmHandoffOutcome = {complete:boolean; reason:'complete'|'timeout'|'cancelled'|'closed'|'failed'};
/** Feed onTurnComplete from the existing RunHandlers. It is synchronous: no callback waits for
 * a future turn or for run.done while the input channel remains open. Call start after the old
 * turn's completion callback; that triggering completion must not be fed back as a handoff turn. */
export function makeWarmWorkspaceHandoff(deps: {
  handoff:ManagedWorkspaceHandoff; run:SessionRun; sessionId:string; reason:ContextReason;
  facts(signal:AbortSignal):Promise<HandoffFacts>; handoffTimeoutMs:number; signal?:AbortSignal;
}) {
  let started=false, ended=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let resolveDone!:(value:WarmHandoffOutcome)=>void;
  const done = new Promise<WarmHandoffOutcome>(resolve=>{resolveDone=resolve;});
  let turns = Promise.resolve();
  const cancellation=new AbortController();
  function cleanup() { clearTimeout(timer);deps.signal?.removeEventListener('abort',cancel); }
  async function end(reason:WarmHandoffOutcome['reason']) {
    if(ended)return;ended=true;cleanup();
    const complete=reason==='complete';
    cancellation.abort();
    if(!complete)deps.handoff.revoke();
    try { if(complete)deps.run.close();else await deps.run.interrupt(); } catch { /* drain still required */ }
    // Turn callbacks never await end(): draining their pending facts/publication cannot self-await.
    await turns;
    await deps.handoff.drain();
    try { await deps.run.done; } catch { /* closed runs can reject */ }
    resolveDone({complete,reason});
  }
  function cancel(){void end('cancelled');}
  return {
    done,
    start():boolean {
      if(started||ended)return false;
      if(deps.signal?.aborted){void end('cancelled');return false;}
      if(deps.run.closed()){void end('closed');return false;}
      try {
        const {prompt}=deps.handoff.arm({sessionId:deps.sessionId,reason:deps.reason});
        started=true;
        deps.signal?.addEventListener('abort',cancel,{once:true});
        if(deps.handoffTimeoutMs>0)timer=setTimeout(()=>void end('timeout'),deps.handoffTimeoutMs);
        deps.run.followUp(prompt,'after-turn');
        // Observe unexpected channel termination without waiting for it while the channel is open.
        void deps.run.done.then(()=>{if(!ended)void end('closed');},()=>{if(!ended)void end('failed');});
        return true;
      }catch{void end('failed');return false;}
    },
    onTurnComplete(result:RunResult):void {
      if(!started||ended||result.sessionId!==deps.sessionId)return;
      // Serialize duplicate callbacks without blocking the SDK's synchronous handler.
      turns=turns.then(async()=>{
        if(ended)return;
        try {
          const facts=await deps.facts(cancellation.signal);
          if(ended)return;
          const resultNote=await deps.handoff.finish({reply:result.summary,facts});
          if(!ended&&resultNote.complete)void end('complete');
        } catch { if(!ended)void end('failed'); }
      });
    },
    cancel,
  };
}

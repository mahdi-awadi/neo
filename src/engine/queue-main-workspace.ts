// Queue admission/lifecycle adapter. release remains the sole selector and SDK launcher.
// No daemon composition exists yet: the queue's absent adapter preserves the serial default.
import { randomUUID } from 'node:crypto';
import type { Ledger, TodoRow } from './ledger';
import type { Registry } from './registry';
import { decideMainPlacement, type MainPlacementFacts } from './main-slots';
import { prepareMainWorkspace, settleMainWorkspace, type MainWorkspaceDeps, type PreparedMainWorkspace, type MainWorkspaceOutcome } from './main-workspace';
import type { TodoAttempt, FinalizationResult } from './main-workspace-types';

export interface MainClaim {
  readonly kind:'todo'; readonly token:string; readonly todoId:number; readonly rootTodoId:number; readonly folder:string;
  readonly placement:'canonical'|'worktree';
}
export type QueueAdmissionFacts = Pick<MainPlacementFacts,'paused'|'conflict'|'draining'|'cooldown'|'reserve'|'handoff'|'commitFinish'>;
export interface QueueMainWorkspaceDeps {
  ledger:Ledger; registry:Registry; workspace:MainWorkspaceDeps;
  /** Live, synchronous config/provider/executor facts from the real composition. */
  facts(todo:TodoRow): Omit<MainPlacementFacts,keyof QueueAdmissionFacts | 'activeProjectRuns'|'reservedProjectRuns'|'activeHostRuns'|'reservedHostRuns'|'canonicalSession'|'ownedRetry'|'canonicalRetry'|'exclusiveRunActive'|'isQueueHead'|'exclusiveHead'|'unsupported'>;
  /** The caller supplies the existing pause/budget/handoff authority again after source awaits. */
}
export interface CanonicalOpenClaim {readonly kind:'canonical-open';readonly token:string;readonly folder:string}
interface CanonicalEntry {kind:'canonical-open';claim:CanonicalOpenClaim;orderId?:string}
interface Entry {kind:'todo';claim:MainClaim;todo:TodoRow;holds:()=>QueueAdmissionFacts;prepared?:PreparedMainWorkspace;attempt?:TodoAttempt}
export interface QueueMainWorkspace {
  hostRuns():number;
  /** New canonical pipeline opens call this before their first context/reply await. Existing
   * reusable sessions must be resolved by the caller first. No SDK/registry entry is fabricated. */
  claimCanonical(folder:string,facts:QueueAdmissionFacts & {hostCap:number}):CanonicalOpenClaim|{wait:string};
  bindCanonical(claim:CanonicalOpenClaim,orderId:string):boolean;
  releaseCanonical(claim:CanonicalOpenClaim):boolean;
  claim(todo:TodoRow,facts:QueueAdmissionFacts,readHolds:()=>QueueAdmissionFacts):MainClaim|{wait:string};
  preparing(todoId:number):boolean;
  placement(todoId:number):'canonical'|'worktree'|undefined;
  prepare(claim:MainClaim):Promise<PreparedMainWorkspace|undefined|{wait:string}>;
  recheck(claim:MainClaim):{wait:string}|undefined;
  launched(claim:MainClaim,attempt:TodoAttempt):void;
  refused(claim:MainClaim):Promise<void>;
  finalized(attempt:TodoAttempt,result:FinalizationResult,outcome:MainWorkspaceOutcome):Promise<void>;
}

export function createQueueMainWorkspace(deps:QueueMainWorkspaceDeps):QueueMainWorkspace {
  const {ledger,registry}=deps, claims=new Map<string,Entry|CanonicalEntry>();
  const entry=(claim:MainClaim):Entry|undefined=>{
    const e=claims.get(claim.token);return e?.kind==='todo'&&e.claim===claim?e:undefined;
  };
  function owners(exclude?:MainClaim) {
    const owners=new Map(ledger.mainAdmissionOwners().map(o=>[o.key,o]));
    if(exclude) {
      const w=ledger.mainWorkspaceForTodo(exclude.todoId);
      if(w?.currentTodoId===exclude.todoId && ['reserved','running','finalizing'].includes(w.state)) owners.delete(w.orderId?`order:${w.orderId}`:`workspace:${w.rootTodoId}`);
    }
    for(const s of registry.list()) {
      if(s.status!=='running') continue;
      const folder=s.mainWorkspace?.projectFolder ?? s.lane?.projectFolder ?? s.order.folder;
      if(!owners.has(`order:${s.id}`)) owners.set(`order:${s.id}`,{key:`order:${s.id}`,folder,durable:false,canonical:!s.mainWorkspace&&!s.lane&&s.order.source!=='customer',main:!!s.mainWorkspace||(!s.lane&&s.order.source!=='customer')});
    }
    for(const e of claims.values()) {
      if(e.claim===exclude) continue;
      if(e.kind==='canonical-open') {
        const key=e.orderId?`order:${e.orderId}`:`claim:${e.claim.token}`;
        if(!owners.has(key))owners.set(key,{key,folder:e.claim.folder,durable:false,canonical:true,main:true});
        continue;
      }
      const w=ledger.mainWorkspaceForTodo(e.todo.id);
      if(w && w.currentTodoId===e.todo.id && ['reserved','running','finalizing','quarantined'].includes(w.state)) continue;
      const key=e.attempt?`order:${e.attempt.orderId}`:`claim:${e.claim.token}`;
      if(!owners.has(key)) owners.set(key,{key,folder:e.claim.folder,durable:false,canonical:e.claim.placement==='canonical',main:true});
    }
    return owners;
  }
  function facts(todo:TodoRow,holds:QueueAdmissionFacts,exclude?:MainClaim) {
    const all=[...owners(exclude).values()], project=all.filter(o=>o.main&&o.folder===todo.folder);
    // Idle canonical handles preserve serial reuse, but drain before private pool admission.
    const session=registry.findByFolder(todo.folder);
    const canonical=project.some(o=>o.canonical && (!session || o.key!==`order:${session.id}` || session.status!=='idle'));
    const origin=ledger.mainTodoOrigin(todo.id), config=deps.facts(todo);
    const placement:MainPlacementFacts={...config,...holds,project:todo.project,projectFolder:todo.folder,
      activeProjectRuns:project.length,reservedProjectRuns:0,activeHostRuns:all.length,reservedHostRuns:0,
      canonicalSession:canonical?'active':session?'idle':'none',ownedRetry:origin==='worktree',canonicalRetry:origin==='canonical',
      isQueueHead:true,exclusiveHead:todo.execution==='exclusive'||todo.prLinkId!==undefined||todo.changesetLegId!==undefined,
      exclusiveRunActive:project.some(o=>o.canonical),unsupported:origin==='unknown'};
    // Canonical self/idle ownership is handled by the ordinary reuse guard in one-slot mode.
    if(config.configuredSlots===1 && !placement.ownedRetry && session?.status==='idle') placement.exclusiveRunActive=canonical;
    return {placement,external:all.filter(o=>!o.durable),projectExternal:project.filter(o=>!o.durable)};
  }
  function recheck(claim:MainClaim) {
    const e=entry(claim);if(!e || ledger.todoById(e.todo.id)?.status!=='queued') return {wait:'stale_workspace_claim'};
    const f=facts(e.todo,e.holds(),claim), result=decideMainPlacement(f.placement,deps.workspace.cfg);
    if(result.kind!=='wait' && f.placement.activeHostRuns>=f.placement.hostCap)return {wait:'host_capacity'};
    return result.kind==='wait'?{wait:result.reason}:result.kind!==claim.placement?{wait:'workspace_placement_changed'}:undefined;
  }
  return {
    hostRuns:()=>owners().size,
    claimCanonical(folder,holds) {
      if(holds.paused||holds.conflict||holds.draining||holds.cooldown||holds.reserve||holds.handoff||holds.commitFinish)return {wait:'canonical_open_held'};
      if(!Number.isSafeInteger(holds.hostCap)||holds.hostCap<1)return {wait:'invalid_facts'};
      const current=owners();
      for(const s of registry.list()) {
        if(s.status!=='running'&&s.status!=='idle')continue;
        if(s.lane || s.order.source==='customer')continue;
        const root=s.mainWorkspace?.projectFolder??s.order.folder;
        // Existing idle canonical handles must be reused or safely closed by the real caller.
        if(root===folder)return {wait:'canonical_session'};
      }
      if([...current.values()].some(o=>o.main&&o.folder===folder))return {wait:'canonical_pool_active'};
      if(current.size>=holds.hostCap)return {wait:'host_capacity'};
      const claim:CanonicalOpenClaim=Object.freeze({kind:'canonical-open',token:randomUUID(),folder});
      claims.set(claim.token,{kind:'canonical-open',claim});return claim;
    },
    bindCanonical(claim,orderId) {
      const e=claims.get(claim.token),s=registry.get(orderId);
      if(e?.kind!=='canonical-open'||e.claim!==claim||e.orderId||!s||s.order.folder!==claim.folder||s.mainWorkspace||s.lane)return false;
      e.orderId=orderId;return true;
    },
    releaseCanonical(claim) {
      const e=claims.get(claim.token);if(e?.kind!=='canonical-open'||e.claim!==claim)return false;
      claims.delete(claim.token);return true;
    },
    claim(todo,holds,readHolds) {
      const rootTodoId=ledger.mainWorkspaceForTodo(todo.id)?.rootTodoId??todo.id;
      if([...claims.values()].some(e=>e.kind==='todo'&&e.claim.rootTodoId===rootTodoId)) return {wait:'preparing'};
      const f=facts(todo,holds),result=decideMainPlacement(f.placement,deps.workspace.cfg);
      if(result.kind!=='wait' && f.placement.activeHostRuns>=f.placement.hostCap)return {wait:'host_capacity'};
      if(result.kind==='wait') return {wait:result.reason};
      const claim:MainClaim=Object.freeze({kind:'todo',token:randomUUID(),todoId:todo.id,rootTodoId,folder:todo.folder,placement:result.kind});
      claims.set(claim.token,{kind:'todo',claim,todo,holds:readHolds});return claim;
    },
    preparing(todoId){return [...claims.values()].some(e=>e.kind==='todo'&&e.todo.id===todoId);},
    placement(todoId){return [...claims.values()].find((e):e is Entry=>e.kind==='todo'&&e.todo.id===todoId)?.claim.placement;},
    recheck,
    async prepare(claim) {
      const e=entry(claim);if(!e)return {wait:'stale_workspace_claim'};
      if(claim.placement==='canonical') return recheck(claim);
      const result=await prepareMainWorkspace(e.todo,{...deps.workspace,admission:()=>{
        const held=recheck(claim);if(held)return held;
        const f=facts(e.todo,e.holds(),claim);
        return {project:f.placement.configuredSlots,host:f.placement.hostCap,activeProjectRuns:f.projectExternal.length,activeHostRuns:f.external.length};
      }});
      if('wait' in result) return result;
      // Reservation replaces this token synchronously; no await separates row visibility from attachment.
      if(entry(claim)!==e) return {wait:'stale_workspace_claim'};
      e.prepared=result;return result;
    },
    launched(claim,attempt) {
      const e=entry(claim);if(!e || e.attempt || attempt.todoId!==claim.todoId)throw Error('stale_workspace_claim');
      if(claim.placement==='worktree' && (!e.prepared || attempt.workspace?.rootTodoId!==claim.rootTodoId || attempt.workspace.generation!==e.prepared.generation))throw Error('workspace_attempt_mismatch');
      e.attempt=Object.freeze({...attempt,...(attempt.workspace?{workspace:Object.freeze({...attempt.workspace})}:{})});
      if(!ledger.requireTodoFinalization(e.attempt,deps.workspace.now()))throw Error('workspace_finalization_unavailable');
    },
    async refused(claim) {
      const e=entry(claim);if(!e || e.attempt)return;
      if(e.prepared) {
        const current=ledger.mainWorkspaceForTodo(e.todo.id);
        if(current?.generation===e.prepared.generation && current.state==='reserved' && !current.orderId)
          ledger.setMainWorkspace(current,'reserved',{state:'quarantined',updatedAt:deps.workspace.now()});
      }
      claims.delete(claim.token);
    },
    async finalized(attempt,result,outcome) {
      const e=[...claims.values()].find((e):e is Entry=>e.kind==='todo'&&e.attempt?.orderId===attempt.orderId&&e.attempt.todoId===attempt.todoId);
      if(e && (e.attempt?.workspace?.rootTodoId!==attempt.workspace?.rootTodoId || e.attempt?.workspace?.generation!==attempt.workspace?.generation || e.attempt?.workspace?.currentTodoId!==attempt.workspace?.currentTodoId))return;
      if(!ledger.finalizeTodoAttempt(attempt,result,deps.workspace.now()))return;
      if(attempt.workspace)await settleMainWorkspace({...attempt,workspace:attempt.workspace},outcome,deps.workspace);
      if(e)claims.delete(e.claim.token);
    },
  };
}

/** One bounded, rotating recovery pass. Unknown old orders cannot starve later ended attempts.
 * Composition calls this only after ordinary interrupted-order/todo recovery; it starts no worker. */
export function createQueueMainFinalizationRecovery(deps:QueueMainWorkspaceDeps) {
  let cursor:{orderCreatedAt:number;orderId:string}|undefined;
  return async ():Promise<void>=>{
    const rows=deps.ledger.listPendingTodoFinalizations(deps.workspace.cfg.recoveryFinalizationsPerPass,cursor);
    if(!rows.length){cursor=undefined;return;}
    for(const row of rows) {
      cursor={orderCreatedAt:row.orderCreatedAt,orderId:row.orderId};
      if(!row.endRecorded || row.ownershipUnavailable || deps.registry.get(row.orderId))continue;
      if(row.workspace) {
        const w=deps.ledger.mainWorkspaceForTodo(row.todoId);
        if(!w || deps.ledger.workspaceConsumerByRoot(w.rootTodoId))continue;
        if(await deps.workspace.reconcileResources({...row.workspace,expectedOrderId:row.orderId})!=='clear')continue;
        const current=deps.ledger.mainWorkspaceForTodo(row.todoId);
        if(!current || current.container || current.orderId!==row.orderId || current.generation!==row.workspace.generation)continue;
        // Recovery may inspect owned metadata and clean recorded resources, but may never
        // start a new private Git/check container to guess a lost process's terminal tree.
        if(current.state!=='quarantined' && !deps.ledger.setMainWorkspace({...row,workspace:row.workspace},current.state,{state:'quarantined',updatedAt:deps.workspace.now()}))continue;
      }
      if(!deps.ledger.finalizeTodoAttempt(row,'unavailable',deps.workspace.now()))continue;
      if(row.workspace)await settleMainWorkspace({...row,workspace:row.workspace},{success:false,verified:false},deps.workspace);
    }
  };
}

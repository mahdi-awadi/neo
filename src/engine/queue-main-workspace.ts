// Queue admission/lifecycle adapter. release remains the sole selector and SDK launcher.
// The daemon attaches W8 resources only when some project has parallelSlots > 1 (launch-admission.ts); absent = serial default.
import { REPLAY_CHAT } from './chats';
import { randomUUID } from 'node:crypto';
import type { Ledger, TodoRow } from './ledger';
import type { SessionInfo } from '../types';
import type { ParallelCfg } from './parallel-cfg';
import type { Registry } from './registry';
import { decideMainPlacement, type MainPlacementFacts } from './main-slots';
import { prepareMainWorkspace, settleMainWorkspace, type MainWorkspaceDeps, type PreparedMainWorkspace, type MainWorkspaceOutcome } from './main-workspace';
import type { TodoAttempt, FinalizationResult } from './main-workspace-types';
import { holderRefs, type HolderRef } from './queue-holder';

/** Why admission said no. A held project or a full host also names who holds it (ADR-0167). */
export interface Refusal {wait:string;holder?:HolderRef[];slots?:{used:number;cap:number}}
type Owner = {key:string;folder:string;durable:boolean;canonical:boolean;main:boolean;todoId?:number};
/** Placement waits that another run in the project causes. */
const PROJECT_HELD: ReadonlySet<string> = new Set(['exclusive_run','exclusive_drain','owned_retry_exclusive','canonical_session','canonical_pool_active','project_capacity','fifo_head']);

export interface MainClaim {
  readonly kind:'todo'; readonly token:string; readonly todoId:number; readonly rootTodoId:number; readonly folder:string;
  readonly placement:'canonical'|'worktree';
}
export type QueueAdmissionFacts = Pick<MainPlacementFacts,'paused'|'conflict'|'draining'|'cooldown'|'reserve'|'handoff'|'commitFinish'>;
export interface QueueMainWorkspaceDeps {
  ledger:Ledger; registry:Registry; workspace?:MainWorkspaceDeps; cfg?:ParallelCfg; now?:()=>number;
  /** Live, synchronous config/provider/executor facts from the real composition. */
  facts(todo:TodoRow): Omit<MainPlacementFacts,keyof QueueAdmissionFacts | 'activeProjectRuns'|'reservedProjectRuns'|'activeHostRuns'|'reservedHostRuns'|'canonicalSession'|'ownedRetry'|'canonicalRetry'|'exclusiveRunActive'|'isQueueHead'|'exclusiveHead'|'unsupported'>;
  /** The caller supplies the existing pause/budget/handoff authority again after source awaits. */
}
export interface CanonicalOpenClaim {readonly kind:'canonical-open';readonly token:string;readonly folder:string}
export interface HostClaim {readonly kind:'host';readonly token:string;readonly folder:string;readonly lane:'side'|'customer'|'pr'|'replay'}
interface Binding {orderId:string;session:SessionInfo}
interface CanonicalEntry {kind:'canonical-open';claim:CanonicalOpenClaim;resume?:SessionInfo;binding?:Binding;holds:QueueAdmissionFacts & {hostCap:number}}
interface HostEntry {kind:'host';claim:HostClaim;binding?:Binding;limits:{hostCap:number;projectCap?:number}}
interface Entry {kind:'todo';claim:MainClaim;todo:TodoRow;holds:()=>QueueAdmissionFacts;prepared?:PreparedMainWorkspace;attempt?:TodoAttempt;binding?:Binding;resume?:SessionInfo}
export interface QueueMainWorkspace {
  hostRuns():number;
  attachWorkspace(workspace:MainWorkspaceDeps):void;
  recoverFinalizations():Promise<void>;
  claimHost(folder:string,facts:{hostCap:number;lane:HostClaim['lane'];projectCap?:number}):HostClaim|Refusal;
  bindHost(claim:HostClaim,orderId:string,sessionId?:string):boolean;
  releaseHost(claim:HostClaim):boolean;
  recheckHost(claim:HostClaim,limits?:{hostCap:number;projectCap?:number}):Refusal|undefined;
  recheckCanonical(claim:CanonicalOpenClaim,holds?:QueueAdmissionFacts & {hostCap:number}):Refusal|undefined;
  adopt(claim:MainClaim,orderId:string,sessionId:string):boolean;
  recheckAdopted(claim:MainClaim,orderId:string,sessionId:string):Refusal|undefined;
  /** New canonical pipeline opens call this before their first context/reply await. Existing
   * reusable sessions must be resolved by the caller first. No SDK/registry entry is fabricated. */
  claimCanonical(folder:string,facts:QueueAdmissionFacts & {hostCap:number},resume?:SessionInfo):CanonicalOpenClaim|Refusal;
  bindCanonical(claim:CanonicalOpenClaim,orderId:string,sessionId?:string):boolean;
  releaseCanonical(claim:CanonicalOpenClaim):boolean;
  claim(todo:TodoRow,facts:QueueAdmissionFacts,readHolds:()=>QueueAdmissionFacts):MainClaim|Refusal;
  preparing(todoId:number):boolean;
  placement(todoId:number):'canonical'|'worktree'|undefined;
  prepare(claim:MainClaim):Promise<PreparedMainWorkspace|undefined|Refusal>;
  recheck(claim:MainClaim):Refusal|undefined;
  launched(claim:MainClaim,attempt:TodoAttempt):void;
  refused(claim:MainClaim):Promise<void>;
  finalized(attempt:TodoAttempt,result:FinalizationResult,outcome:MainWorkspaceOutcome):Promise<void>;
}

export function createQueueMainWorkspace(deps:QueueMainWorkspaceDeps):QueueMainWorkspace {
  const {ledger,registry}=deps, claims=new Map<string,Entry|CanonicalEntry|HostEntry>();
  let workspace=deps.workspace;
  const cfg=deps.cfg??workspace?.cfg, now=deps.now??workspace?.now;
  if(!cfg||!now)throw Error('admission_configuration_unavailable');
  if(workspace && (workspace.ledger!==ledger||workspace.cfg!==cfg))throw Error('foreign_workspace_resources');
  const recoverFinalizations=createQueueMainFinalizationRecovery({...deps,cfg,now,get workspace(){return workspace;}});
  const binding=(orderId:string,sessionId:string,folder:string):Binding|undefined=>{
    const session=registry.get(sessionId);
    return session && (session.mainWorkspace?.projectFolder??session.lane?.projectFolder??session.order.folder)===folder ? {orderId,session}:undefined;
  };
  const entry=(claim:MainClaim):Entry|undefined=>{
    const e=claims.get(claim.token);return e?.kind==='todo'&&e.claim===claim?e:undefined;
  };
  function owners(exclude?:MainClaim|CanonicalOpenClaim|HostClaim) {
    const owners=new Map<string,Owner>(ledger.mainAdmissionOwners().map(o=>[o.key,o]));
    const ownBinding=exclude?claims.get(exclude.token)?.binding:undefined;
    if(ownBinding)owners.delete(`order:${ownBinding.orderId}`);
    if(exclude?.kind==='todo') {
      const w=ledger.mainWorkspaceForTodo(exclude.todoId);
      if(w?.currentTodoId===exclude.todoId && ['reserved','running','finalizing'].includes(w.state)) owners.delete(w.orderId?`order:${w.orderId}`:`workspace:${w.rootTodoId}`);
    }
    for(const s of registry.list()) {
      if(s.status!=='running') continue;
      if(exclude&&claims.get(exclude.token)?.binding?.session===s)continue;
      const folder=s.mainWorkspace?.projectFolder ?? s.lane?.projectFolder ?? s.order.folder;
      const proven=[...claims.values()].find(e=>e.binding?.session===s);
      const key=`order:${proven?.binding?.orderId??s.id}`;
      if(!owners.has(key)) owners.set(key,{key,folder:proven?.claim.folder??folder,durable:false,canonical:proven?.kind!=='host'&&!s.mainWorkspace&&!s.lane&&s.order.source!=='customer',main:proven?.kind!=='host'&&(!!s.mainWorkspace||(!s.lane&&s.order.source!=='customer'))});
    }
    for(const e of claims.values()) {
      if(e.claim===exclude) continue;
      if(e.kind==='canonical-open'||e.kind==='host') {
        const key=e.binding?`order:${e.binding.orderId}`:`claim:${e.claim.token}`;
        if(!owners.has(key))owners.set(key,{key,folder:e.claim.folder,durable:false,canonical:e.kind==='canonical-open',main:e.kind==='canonical-open'});
        continue;
      }
      const w=ledger.mainWorkspaceForTodo(e.todo.id);
      if(w && w.currentTodoId===e.todo.id && ['reserved','running','finalizing','quarantined'].includes(w.state)) continue;
      const key=e.binding?`order:${e.binding.orderId}`:e.attempt?`order:${e.attempt.orderId}`:`claim:${e.claim.token}`;
      if(!owners.has(key)) owners.set(key,{key,folder:e.claim.folder,durable:false,canonical:e.claim.placement==='canonical',main:true,todoId:e.todo.id});
    }
    return owners;
  }
  const hostClass=(lane:HostClaim['lane'])=>lane==='pr'?'side':lane;
  /** The runs that count against a host lane's per-project cap. */
  function hostProjectRuns(folder:string,lane:HostClaim['lane'],exclude?:HostClaim):Array<{key:string;folder:string}> {
    const sessions=new Set<SessionInfo>(),runs:Array<{key:string;folder:string}>=[];
    const excluded=exclude?claims.get(exclude.token):undefined;
    if(excluded?.kind==='host'&&excluded.claim===exclude&&excluded.binding)sessions.add(excluded.binding.session);
    for(const e of claims.values())if(e.kind==='host'&&e.claim!==exclude&&e.claim.folder===folder&&hostClass(e.claim.lane)===hostClass(lane)){runs.push({key:e.binding?`order:${e.binding.orderId}`:`claim:${e.claim.token}`,folder});if(e.binding)sessions.add(e.binding.session);}
    for(const s of registry.list())if(s.status==='running'&&!sessions.has(s)&&(s.lane?.projectFolder??s.order.folder)===folder){
      if(lane==='customer'?(s.lane?.customer||s.customerDriven||s.order.source==='customer'):lane!=='replay'&&!!s.lane&&!s.lane.customer)runs.push({key:`order:${s.id}`,folder});
    }
    return runs;
  }
  /** A refusal for a held project or a full host names its holders, from the same facts that decided it. */
  const held=(wait:string,by:Iterable<{key:string;todoId?:number;folder?:string}>,cap?:number):Refusal=>{
    const list=[...by],holder=holderRefs(list,{ledger,registry,now:now!()});
    return {wait,...(holder.length?{holder}:{}),...(cap!==undefined?{slots:{used:list.length,cap}}:{})};
  };
  const hostFull=(by:Iterable<{key:string;todoId?:number;folder?:string}>,cap:number)=>held('host_capacity',by,cap);
  const placementWait=(wait:string,f:ReturnType<typeof facts>):Refusal=>
    wait==='host_capacity'?hostFull(f.all,f.placement.hostCap):PROJECT_HELD.has(wait)?held(wait,f.project):{wait};
  function recheckHost(claim:HostClaim,limits?:{hostCap:number;projectCap?:number}) {
    const e=claims.get(claim.token);if(e?.kind!=='host'||e.claim!==claim)return {wait:'stale_host_claim'};
    if(e.binding&&registry.get(e.binding.session.id)!==e.binding.session)return {wait:'stale_host_session'};
    const f=limits??e.limits;
    if(!Number.isSafeInteger(f.hostCap)||f.hostCap<1||f.projectCap!==undefined&&(!Number.isSafeInteger(f.projectCap)||f.projectCap<1))return {wait:'invalid_facts'};
    const others=owners(claim);
    if(others.size>=f.hostCap)return hostFull(others.values(),f.hostCap);
    const same=f.projectCap===undefined?[]:hostProjectRuns(claim.folder,claim.lane,claim);
    if(f.projectCap!==undefined&&same.length>=f.projectCap)return held('project_capacity',same);
  }
  function recheckCanonical(claim:CanonicalOpenClaim,holds?:QueueAdmissionFacts & {hostCap:number}) {
    const e=claims.get(claim.token);if(e?.kind!=='canonical-open'||e.claim!==claim)return {wait:'stale_canonical_claim'};
    const f=holds??e.holds;
    if(f.paused||f.conflict||f.draining||f.cooldown||f.reserve||f.handoff||f.commitFinish)return {wait:'canonical_open_held'};
    if(!Number.isSafeInteger(f.hostCap)||f.hostCap<1)return {wait:'invalid_facts'};
    if(e.binding?registry.get(e.binding.session.id)!==e.binding.session:e.resume&&(registry.get(e.resume.id)!==e.resume||e.resume.status!=='idle'))return {wait:'stale_resume_session'};
    const current=owners(claim);
    const holding=[...current.values()].filter(o=>o.main&&o.folder===claim.folder);
    if(holding.length)return held('canonical_pool_active',holding);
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
    return {placement,all,project,external:all.filter(o=>!o.durable),projectExternal:project.filter(o=>!o.durable)};
  }
  function recheck(claim:MainClaim) {
    const e=entry(claim);if(!e || ledger.todoById(e.todo.id)?.status!=='queued') return {wait:'stale_workspace_claim'};
    if (claim.placement === 'canonical' && registry.findByFolder(claim.folder) !== e.resume) return {wait:'stale_resume_session'};
    const f=facts(e.todo,e.holds(),claim), result=decideMainPlacement(f.placement,cfg!);
    if(result.kind!=='wait' && f.placement.activeHostRuns>=f.placement.hostCap)return hostFull(f.all,f.placement.hostCap);
    return result.kind==='wait'?placementWait(result.reason,f):result.kind!==claim.placement?{wait:'workspace_placement_changed'}:undefined;
  }
  return {
    hostRuns:()=>owners().size,
    recoverFinalizations,
    attachWorkspace(resources) {
      if(workspace)throw Error('workspace_resources_already_attached');
      if(resources.ledger!==ledger||resources.cfg!==cfg)throw Error('foreign_workspace_resources');
      workspace=resources;
    },
    claimHost(folder,f) {
      if(!Number.isSafeInteger(f.hostCap)||f.hostCap<1||f.projectCap!==undefined&&(!Number.isSafeInteger(f.projectCap)||f.projectCap<1))return {wait:'invalid_facts'};
      const all=owners();
      if(all.size>=f.hostCap)return hostFull(all.values(),f.hostCap);
      const same=f.projectCap===undefined?[]:hostProjectRuns(folder,f.lane);
      if(f.projectCap!==undefined&&same.length>=f.projectCap)return held('project_capacity',same);
      const claim:HostClaim=Object.freeze({kind:'host',token:randomUUID(),folder,lane:f.lane});
      claims.set(claim.token,{kind:'host',claim,limits:{hostCap:f.hostCap,projectCap:f.projectCap}});return claim;
    },
    recheckHost,recheckCanonical,
    bindHost(claim,orderId,sessionId=orderId) {
      const e=claims.get(claim.token),session=registry.get(sessionId),order=ledger.orderById(orderId);
      if(!session||!order||session.status!=='running'||session.id!==orderId||session.order.id!==orderId
        ||order.folder!==session.order.folder||order.source!==session.order.source||order.chatId!==session.order.chatId
        ||order.task!==session.order.task||order.createdAt!==session.order.createdAt)return false;
      if([...claims.values()].some(other=>other!==e&&other.binding&&(other.binding.orderId===orderId||other.binding.session===session)))return false;
      const b=claim.lane==='replay'
        ? session&&session.id===orderId&&session.order.id===orderId&&session.order.chatId===REPLAY_CHAT&&session.order.source==='neo'&&!session.lane&&!session.mainWorkspace?{orderId,session}:undefined
        : binding(orderId,sessionId,claim.folder);
      if(e?.kind!=='host'||e.claim!==claim||e.binding||!b)return false;
      const s=b.session;
      if(claim.lane==='customer'&&!s.lane?.customer&&!s.customerDriven)return false;
      if((claim.lane==='side'||claim.lane==='pr')&&(!s.lane||s.lane.customer||s.customerDriven||s.order.source!=='neo'||(s.lane.kind==='pr')!==(claim.lane==='pr')))return false;
      e.binding=b;return true;
    },
    releaseHost(claim) {const e=claims.get(claim.token);if(e?.kind!=='host'||e.claim!==claim)return false;claims.delete(claim.token);return true;},
    adopt(claim,orderId,sessionId) {
      const e=entry(claim),b=binding(orderId,sessionId,claim.folder),t=ledger.todoById(claim.todoId);
      if(!e||e.binding||!b||b.session.lane||b.session.status!=='running'||t?.orderId!==orderId||t.status!=='running'||(claim.placement==='worktree')!==!!b.session.mainWorkspace)return false;
      if (b.session !== e.resume) {
        if (b.session.id !== orderId || b.session.order.id !== orderId) return false;
        // An unrelated task gets a fresh SDK conversation in place of the captured idle entry.
        // A removal and independent reopen must never satisfy that claim.
        if (e.resume && (claim.placement !== 'canonical' || !registry.replacedIdle(e.resume, b.session))) return false;
      }
      if(claim.placement==='worktree') {
        const w=ledger.mainWorkspaceForTodo(claim.todoId),s=b.session.mainWorkspace;
        if(!e.prepared||!w||!s||w.rootTodoId!==claim.rootTodoId||w.currentTodoId!==claim.todoId||w.orderId!==orderId||w.state!=='running'||w.generation!==e.prepared.generation||s.rootTodoId!==w.rootTodoId||s.generation!==w.generation||s.path!==w.path)return false;
      }
      e.binding=b;return true;
    },
    recheckAdopted(claim,orderId,sessionId) {
      const e=entry(claim),t=ledger.todoById(claim.todoId),b=e?.binding;
      if(!e||!b||b.orderId!==orderId||b.session.id!==sessionId||registry.get(sessionId)!==b.session||t?.orderId!==orderId||t.status!=='running'||e.attempt&&e.attempt.orderId!==orderId)return {wait:'stale_workspace_claim'};
      if(claim.placement==='worktree') {
        const w=ledger.mainWorkspaceForTodo(claim.todoId);
        if(!e.prepared||!w||w.rootTodoId!==claim.rootTodoId||w.currentTodoId!==claim.todoId||w.orderId!==orderId||w.state!=='running'||w.generation!==e.prepared.generation)return {wait:'workspace_attempt_mismatch'};
      }
      const f=facts(e.todo,e.holds(),claim),result=decideMainPlacement(f.placement,cfg!);
      if(result.kind!=='wait'&&f.placement.activeHostRuns>=f.placement.hostCap)return hostFull(f.all,f.placement.hostCap);
      return result.kind==='wait'?placementWait(result.reason,f):result.kind!==claim.placement?{wait:'workspace_placement_changed'}:undefined;
    },
    claimCanonical(folder,holds,resume) {
      if(resume&&(registry.get(resume.id)!==resume||resume.status!=='idle'||resume.mainWorkspace||resume.lane||resume.order.source==='customer'||resume.order.folder!==folder))return {wait:'stale_resume_session'};
      if(holds.paused||holds.conflict||holds.draining||holds.cooldown||holds.reserve||holds.handoff||holds.commitFinish)return {wait:'canonical_open_held'};
      if(!Number.isSafeInteger(holds.hostCap)||holds.hostCap<1)return {wait:'invalid_facts'};
      const current=owners();
      for(const s of registry.list()) {
        if(s.status!=='running'&&s.status!=='idle')continue;
        if(s.lane || s.order.source==='customer')continue;
        const root=s.mainWorkspace?.projectFolder??s.order.folder;
        // Existing idle canonical handles must be reused or safely closed by the real caller.
        if(root===folder&&s!==resume)return held('canonical_session',[{key:`order:${s.id}`}]);
      }
      const holding=[...current.values()].filter(o=>o.main&&o.folder===folder);
      if(holding.length)return held('canonical_pool_active',holding);
      // The operator's own message is never held by the host cap: it counts todo runs, not a person (22-24 Nov).
      const claim:CanonicalOpenClaim=Object.freeze({kind:'canonical-open',token:randomUUID(),folder});
      claims.set(claim.token,{kind:'canonical-open',claim,resume,holds:{...holds}});return claim;
    },
    bindCanonical(claim,orderId,sessionId=orderId) {
      const e=claims.get(claim.token),b=binding(orderId,sessionId,claim.folder),order=ledger.orderById(orderId);
      if(!order||order.folder!==claim.folder||order.source!=='neo')return false;
      if(e?.kind!=='canonical-open'||e.claim!==claim||e.binding||!b||b.session.mainWorkspace||b.session.lane||b.session.order.source==='customer'||b.session.status!=='running'||(e.resume?e.resume!==b.session:b.session.order.id!==orderId))return false;
      e.binding=b;return true;
    },
    releaseCanonical(claim) {
      const e=claims.get(claim.token);if(e?.kind!=='canonical-open'||e.claim!==claim)return false;
      claims.delete(claim.token);return true;
    },
    claim(todo,holds,readHolds) {
      const rootTodoId=ledger.mainWorkspaceForTodo(todo.id)?.rootTodoId??todo.id;
      if([...claims.values()].some(e=>e.kind==='todo'&&e.claim.rootTodoId===rootTodoId)) return {wait:'preparing'};
      const f=facts(todo,holds),result=decideMainPlacement(f.placement,cfg!);
      if(result.kind!=='wait' && f.placement.activeHostRuns>=f.placement.hostCap)return hostFull(f.all,f.placement.hostCap);
      if(result.kind==='wait') return placementWait(!workspace&&['git_unavailable','sealed_profile_unavailable','local_executor_unavailable','check_image_missing','docker_unavailable','check_image_unavailable','frozen_checks_unavailable','port_range_unavailable'].includes(result.reason)?'main_workspace_unavailable':result.reason,f);
      if(result.kind==='worktree'&&!workspace)return {wait:'main_workspace_unavailable'};
      const claim:MainClaim=Object.freeze({kind:'todo',token:randomUUID(),todoId:todo.id,rootTodoId,folder:todo.folder,placement:result.kind});
      claims.set(claim.token,{kind:'todo',claim,todo,holds:readHolds,resume:result.kind==='canonical'?registry.findByFolder(todo.folder):undefined});return claim;
    },
    preparing(todoId){return [...claims.values()].some(e=>e.kind==='todo'&&e.todo.id===todoId);},
    placement(todoId){return [...claims.values()].find((e):e is Entry=>e.kind==='todo'&&e.todo.id===todoId)?.claim.placement;},
    recheck,
    async prepare(claim) {
      const e=entry(claim);if(!e)return {wait:'stale_workspace_claim'};
      if(claim.placement==='canonical') return recheck(claim);
      if(!workspace)return {wait:'main_workspace_unavailable'};
      const result=await prepareMainWorkspace(e.todo,{...workspace,admission:()=>{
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
      if(!ledger.requireTodoFinalization(e.attempt,now()))throw Error('workspace_finalization_unavailable');
    },
    async refused(claim) {
      const e=entry(claim);if(!e || e.attempt)return;
      if(e.prepared) {
        const current=ledger.mainWorkspaceForTodo(e.todo.id);
        if(current?.generation===e.prepared.generation && current.state==='reserved' && !current.orderId)
          ledger.setMainWorkspace(current,'reserved',{state:'quarantined',updatedAt:now()});
      }
      claims.delete(claim.token);
    },
    async finalized(attempt,result,outcome) {
      const e=[...claims.values()].find((e):e is Entry=>e.kind==='todo'&&e.attempt?.orderId===attempt.orderId&&e.attempt.todoId===attempt.todoId);
      if(e && (e.attempt?.workspace?.rootTodoId!==attempt.workspace?.rootTodoId || e.attempt?.workspace?.generation!==attempt.workspace?.generation || e.attempt?.workspace?.currentTodoId!==attempt.workspace?.currentTodoId))return;
      if(!ledger.finalizeTodoAttempt(attempt,result,now())) {
        // Recovery may have finalized this ended order first (as 'unavailable'). The attempt is then
        // closed in the ledger, so the in-memory claim must not outlive it: a stale claim holds the
        // folder's exclusive run for ever (#1427). Workspace attempts keep the recovery path.
        if(e && !attempt.workspace && ledger.readTodoAttemptFinalization(attempt)!==undefined)claims.delete(e.claim.token);
        return;
      }
      if(attempt.workspace)await settleMainWorkspace({...attempt,workspace:attempt.workspace},outcome,workspace!);
      if(e)claims.delete(e.claim.token);
    },
  };
}

/** One bounded, rotating recovery pass. Unknown old orders cannot starve later ended attempts.
 * Composition calls this only after ordinary interrupted-order/todo recovery; it starts no worker. */
export function createQueueMainFinalizationRecovery(deps:QueueMainWorkspaceDeps) {
  const cfg=deps.cfg??deps.workspace?.cfg,now=deps.now??deps.workspace?.now;
  if(!cfg||!now)throw Error('admission_configuration_unavailable');
  let cursor:{orderCreatedAt:number;orderId:string}|undefined;
  // Built once at boot. A /reload restores the interrupted todo session idle under its order id;
  // no finalizer of this process owns an order created before boot, so only a running session or
  // an order of this boot keeps recovery away (else the dead run holds the project slot for good).
  const bootAt=now();
  const owned=(row:{orderId:string;orderCreatedAt:number})=>{
    const s=deps.registry.get(row.orderId);
    return !!s && (s.status==='running' || row.orderCreatedAt>=bootAt);
  };
  return async ():Promise<void>=>{
    const workspace=deps.workspace;
    const rows=deps.ledger.listPendingTodoFinalizations(cfg.recoveryFinalizationsPerPass,cursor);
    if(!rows.length){cursor=undefined;return;}
    for(const row of rows) {
      cursor={orderCreatedAt:row.orderCreatedAt,orderId:row.orderId};
      if(!row.endRecorded || row.ownershipUnavailable || owned(row))continue;
      if(row.workspace) {
        if(!workspace)continue;
        const w=deps.ledger.mainWorkspaceForTodo(row.todoId);
        if(!w || deps.ledger.workspaceConsumerByRoot(w.rootTodoId))continue;
        if(await workspace!.reconcileResources({...row.workspace,expectedOrderId:row.orderId})!=='clear')continue;
        const current=deps.ledger.mainWorkspaceForTodo(row.todoId);
        if(!current || current.container || current.orderId!==row.orderId || current.generation!==row.workspace.generation)continue;
        // Recovery may inspect owned metadata and clean recorded resources, but may never
        // start a new private Git/check container to guess a lost process's terminal tree.
        if(current.state!=='quarantined' && !deps.ledger.setMainWorkspace({...row,workspace:row.workspace},current.state,{state:'quarantined',updatedAt:now()}))continue;
      }
      if(!deps.ledger.finalizeTodoAttempt(row,'unavailable',now()))continue;
      if(row.workspace)await settleMainWorkspace({...row,workspace:row.workspace},{success:false,verified:false},workspace!);
    }
  };
}

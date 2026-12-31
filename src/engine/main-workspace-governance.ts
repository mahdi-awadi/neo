// Trusted W8 policy adapter. Ephemeral file contents never cross its observer boundary.
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {lineDiff,type SizeGuard,type ChangeMeasure,type GuardFiles} from './size-guard';
import type {Touch} from './order-size';
import {workspaceRelativePath} from './main-workspace-file-access';
import type {PlanWatch} from './plan-watch';
import type {CheckpointWatch,ResumeProbe} from './context-checkpoint';
import {instructionFileOfPaths,instructionPathsVerdict,type InstructionGuard} from './instruction-files';
import {normalizeClaim} from './report-tool';
import type {Claim} from './verdict';
import type {WorkspaceOperationLease} from './main-workspace-resources';
import type {WorkspaceToolBinding,WorkspaceMutationIntent,WorkspaceEditAuthorization} from './main-workspace-tools';
export type WorkspaceGovernanceAction =
 | {kind:'read'|'search'|'fetch'|'cause'|'ask_operator'|'plan'|'handoff'|'acceptance'}
 | {kind:'check';checkId:string} | {kind:'commit';paths:readonly string[]}
 | {kind:'consult';role:'planner'|'reviewer'|'implementer'} | {kind:'report';claim:Claim};
export interface WorkspaceGovernanceFacts {measure:ChangeMeasure;snapshotGuardFiles:GuardFiles}
export interface MainWorkspaceGovernanceDeps {
 sizeGuard:Pick<SizeGuard,'steerTouch'|'recordTouch'>;
 planWatch:Pick<PlanWatch,'steerAction'|'written'>;
 checkpoint:Pick<CheckpointWatch,'steer'|'onSafeBoundary'>;
 resume:Pick<ResumeProbe,'onProductive'>;
 /** Must refresh the guard's confined measure and file snapshot atomically. Never reuse stale facts.
  * Caller supplies a lease when already held; otherwise this producer acquires one itself. */
 refresh(binding:WorkspaceToolBinding,lease?:WorkspaceOperationLease):Promise<WorkspaceGovernanceFacts|undefined>;
 isPlanPath(path:string):boolean;
 instructionGuard:InstructionGuard|null;
 approvedInstructions:Set<string>;
 approveInstruction(binding:WorkspaceToolBinding,request:{path:string;sha256:string;reason:string},signal:AbortSignal):Promise<boolean>;
}
const emptyTouch=():Touch=>({paths:[],commands:[],commit:false,planner:false});
const mutationTouch=(m:WorkspaceMutationIntent):Touch=>({...emptyTouch(),paths:m.effects.map(e=>({path:e.path,lines:lineDiff(e.oldContent??'',e.newContent??''),created:e.oldContent===null}))});
export function makeMainWorkspaceGovernance(deps:MainWorkspaceGovernanceDeps) {
 // Identity cache only deduplicates facade per-effect callbacks for this exact complete intent.
 const authorized=new WeakMap<WorkspaceMutationIntent,string>();
 const digest=(m:WorkspaceMutationIntent)=>createHash('sha256').update(JSON.stringify(m)).digest('hex');
 const deny=(reason:string|undefined)=>{if(reason) throw new Error(reason);};
 // Successful bytes are observed only against refreshed facts. Retain the small derived
 // receipt across a refresh failure so a later call cannot step past an unseen plan hold.
 const observed=new WeakSet<WorkspaceMutationIntent>();
 const pending:Array<{touch:Touch;plans:Array<{path:string;content:string;previous:string|null}>;productive:boolean;recorded:boolean;nextPlan:number}>=[];
 function flushObservations() {
  while(pending.length) {
   const observation=pending[0]!;
   if(!observation.recorded){deps.sizeGuard.recordTouch(observation.touch);observation.recorded=true;}
   while(observation.nextPlan<observation.plans.length){const write=observation.plans[observation.nextPlan]!;deps.planWatch.written(write.path,write.content,write.previous);observation.nextPlan++;}
   if(observation.productive)deps.resume.onProductive();
   pending.shift();
  }
 }

 async function refresh(binding:WorkspaceToolBinding,lease?:WorkspaceOperationLease) {
  const facts=await deps.refresh(binding,lease);
  if(!facts || !(facts.measure.files instanceof Map) || !(facts.measure.created instanceof Set)
   || !(facts.measure.services instanceof Set) || !(facts.measure.ignored instanceof Set)
   || !Number.isFinite(facts.measure.lines) || typeof facts.snapshotGuardFiles?.exists!=='function'
   || typeof facts.snapshotGuardFiles?.read!=='function') throw new Error('Fresh complete workspace governance facts unavailable');
  flushObservations();
 }
 function steer(touch:Touch,access:'read'|'plan'|'control'|'work',contextSafe=false) {
  deny(deps.sizeGuard.steerTouch(touch,access));deny(deps.planWatch.steerAction(access));
  // Existing checkpoint policy handles the precise stop reason; read is its trusted safe class.
  deny(deps.checkpoint.steer(contextSafe?'Read':'Write',{}));
 }
 return {
  /** End-of-run consumers call after model/helper admission has closed. */
  observePendingMutations(binding:WorkspaceToolBinding,lease?:WorkspaceOperationLease) {return refresh(binding,lease);},
  async authorizeEdit(binding:WorkspaceToolBinding,input:WorkspaceEditAuthorization,signal:AbortSignal) {
   const mutation=input.mutation, hash=digest(mutation);
   mutation.effects.forEach(effect=>workspaceRelativePath(effect.path));
   await refresh(binding);
   if(authorized.get(mutation)===hash) return;
   const plans=mutation.effects.every(e=>deps.isPlanPath(e.path));
   steer(mutationTouch(mutation),plans?'plan':'work');
   for(const effect of mutation.effects) {
    const guard=deps.instructionGuard;if(!guard) continue;
    const path=resolve(binding.projectFolder,effect.path);
    if(!instructionFileOfPaths([path],[binding.projectFolder],guard.cfg)) continue;
    const verdict=instructionPathsVerdict([path],'Edit',{old_string:effect.oldContent??'',new_string:effect.newContent??''},guard);
    if(verdict && 'deny' in verdict) throw new Error(verdict.deny);
    if(verdict && 'escalate' in verdict) {
     const sha256=createHash('sha256').update(JSON.stringify(effect)).digest('hex');
     if(!await deps.approveInstruction(binding,{path,sha256,reason:verdict.escalate},signal)) throw new Error('Instruction change not approved');
     if(signal.aborted || digest(mutation)!==hash) throw new Error('Instruction approval bytes changed');
     deps.approvedInstructions.add(resolve(binding.path,effect.path));
    }
   }
   if(signal.aborted || digest(mutation)!==hash) throw new Error('Mutation changed during authorization');
   authorized.set(mutation,hash);
  },
  async prepareMutationFence(binding:WorkspaceToolBinding,mutation:WorkspaceMutationIntent,lease:WorkspaceOperationLease) {
   const hash=digest(mutation);
   if(authorized.get(mutation)!==hash) throw new Error('Mutation lacks current byte-bound authorization');
   await refresh(binding,lease);
   const plans=mutation.effects.every(e=>deps.isPlanPath(e.path));
   // The facade invokes this synchronously adjacent to publication/unlink. No permission wait
   // or other asynchronous operation may occur between this recheck and the actual mutation.
   return () => {
    if(authorized.get(mutation)!==digest(mutation)) throw new Error('Mutation authorization bytes changed');
    steer(mutationTouch(mutation),plans?'plan':'work');
   };
  },
  async onMutation(binding:WorkspaceToolBinding,mutation:WorkspaceMutationIntent,lease?:WorkspaceOperationLease) {
   if(!observed.has(mutation)) {
    pending.push({touch:mutationTouch(mutation),plans:mutation.effects.flatMap(e=>e.newContent!==null && deps.isPlanPath(e.path)?[{path:e.path,content:e.newContent,previous:e.oldContent}]:[]),productive:mutation.effects.length>0,recorded:false,nextPlan:0});
    observed.add(mutation);
   }
   await refresh(binding,lease);
  },
  async beforeAction(binding:WorkspaceToolBinding,action:WorkspaceGovernanceAction,lease?:WorkspaceOperationLease) {
   await refresh(binding,lease);
   const touch=emptyTouch(); let access:'read'|'control'|'work'='control',safe=false;
   switch(action.kind) {
    case 'read':case 'search':case 'fetch':access='read';safe=true;break;
    case 'cause':case 'ask_operator':case 'plan':case 'handoff':case 'acceptance':safe=true;break;
    case 'report': {const normalized=normalizeClaim(action.claim);if(!normalized.ok) throw new Error('Malformed report');safe=true;break;}
    case 'consult':touch.planner=action.role==='planner';access=action.role==='implementer'?'work':'control';break;
    case 'commit':touch.commit=true;access='work';safe=true;break;
    case 'check':access='work';break;
    default:throw new Error('Unknown workspace governance action');
   }
   steer(touch,access,safe);
  },
  async afterCommit(binding:WorkspaceToolBinding,lease?:WorkspaceOperationLease) {
   await refresh(binding,lease);deps.checkpoint.onSafeBoundary();deps.resume.onProductive();
  },
 };
}

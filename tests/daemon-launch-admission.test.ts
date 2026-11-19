import {test,expect} from 'bun:test';
import {openLedger} from '../src/engine/ledger';
import {createRegistry} from '../src/engine/registry';
import {bootLaunchAdmission} from '../src/engine/launch-admission';
import {createTodoQueue} from '../src/engine/todo-queue';
import {readParallelCfg} from '../src/engine/parallel-cfg';
import type {QueueAdmissionFacts} from '../src/engine/queue-main-workspace';
const clear:QueueAdmissionFacts={paused:false,conflict:false,draining:false,cooldown:false,reserve:false,handoff:false,commitFinish:false};
test('real early daemon seam restores identities before an external await and queue shares its claims without resources',async()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 ledger.saveOpenSessions([{id:'stable',name:'project',source:'neo',folder:'/project',task:'old',chatId:1,createdAt:1,sdkSessionId:'sdk'}]);
 const cfg={companyFolder:'/company',providers:{ownWork:'subscription' as const,customerWork:'gemini' as const},parallel:readParallelCfg(undefined,()=>{})};
 const boot=bootLaunchAdmission({ledger,registry,cfg,now:()=>10});
 const queue=createTodoQueue({ledger,registry,mainWorkspace:boot.admission,onFailure:()=>'continue'});queue.recover({now:10});
 let resolve!:()=>void;const username=new Promise<void>(r=>resolve=r);
 const external=username.then(()=>registry.getDefault());
 expect(registry.getDefault()?.status).toBe('idle');expect(boot.restored.map(s=>s.id)).toEqual(['stable']);expect(registry.get('stable')?.sdkSessionId).toBe('sdk');
 const resume=boot.admission.claimCanonical('/project',{...clear,hostCap:3},registry.get('stable'));
 expect(resume).toHaveProperty('kind','canonical-open');
 const todo=ledger.addTodo({project:'project',folder:'/project',brief:'queued',workClass:'background',createdBy:'company'},11);
 expect(boot.admission.claim(todo,clear,()=>clear)).toHaveProperty('wait');
 expect(boot.admission.hostRuns()).toBe(1);
 resolve();expect(await external).toBe(registry.getDefault());expect(boot.admission.hostRuns()).toBe(1);
 if('wait'in resume)throw Error(resume.wait);boot.admission.releaseCanonical(resume);expect(boot.admission.hostRuns()).toBe(0);
});
test('early resource absence keeps parallel todo closed while one-slot canonical and host admission remain real',()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 const cfg={companyFolder:'/company',providers:{ownWork:'codex' as const,customerWork:'gemini' as const},parallelSlots:{parallel:2},parallel:readParallelCfg(undefined,()=>{})};
 const {admission}=bootLaunchAdmission({ledger,registry,cfg,now:()=>10});
 const serial=ledger.addTodo({project:'serial',folder:'/serial',brief:'x',workClass:'background',createdBy:'company'},11);
 const parallel=ledger.addTodo({project:'parallel',folder:'/parallel',brief:'x',workClass:'background',createdBy:'company'},11);
 expect(admission.claim(serial,clear,()=>clear)).toHaveProperty('placement','canonical');
 expect(admission.claim(parallel,clear,()=>clear)).toHaveProperty('wait');
 expect(ledger.listMainWorkspaces({})).toEqual([]);
 expect(admission.claimHost('/side',{hostCap:3,lane:'side',projectCap:1})).toHaveProperty('kind','host');
});
test('startup recovery follows ordinary todo recovery and settles only recorded canonical ends without starting work',async()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 const {recover,admission}=bootLaunchAdmission({ledger,registry,cfg:{companyFolder:'/company',providers:{ownWork:'subscription',customerWork:'gemini'}},now:()=>10});
 const queue=createTodoQueue({ledger,registry,mainWorkspace:admission,onFailure:()=> 'continue'});
 for(const id of ['unknown','ended']){
  const t=ledger.addTodo({project:id,folder:`/${id}`,brief:'work',workClass:'background',createdBy:'company'},1);
  ledger.recordOrder({id,folder:t.folder,task:'work',source:'neo',chatId:1,createdAt:2});ledger.updateTodo(t.id,{status:'running',orderId:id});ledger.requireTodoFinalization({todoId:t.id,orderId:id},3);
  if(id==='ended')ledger.recordOutcome(id,'done','done',4);
 }
 expect(admission.hostRuns()).toBe(2);queue.recover({now:10});await recover();
 expect(ledger.listPendingTodoFinalizations(10).map(r=>r.orderId)).toEqual(['unknown']);expect(registry.list()).toHaveLength(1);expect(registry.getDefault()?.status).toBe('idle');expect(ledger.listMainWorkspaces({})).toEqual([]);
});
// Bug (2026-11-19, eticket-v3 #1437): a restart cut a todo's canonical run short. Boot recovery recorded its
// dispatch_end ("interrupted: engine restart") but no outcome, so finalization recovery kept the order pending:
// it counted as an active run in the folder, and the re-queued todo waited on "exclusive run" behind itself.
test('a run the boot recovery recorded as interrupted by a restart is finalized, so its re-queued todo is not blocked by itself',async()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 const {recover,admission}=bootLaunchAdmission({ledger,registry,cfg:{companyFolder:'/company',providers:{ownWork:'subscription',customerWork:'gemini'}},now:()=>10});
 const t=ledger.addTodo({project:'p',folder:'/p',brief:'work',workClass:'background',createdBy:'company'},1);
 ledger.recordOrder({id:'cut',folder:'/p',task:'work',source:'neo',chatId:1,createdAt:2});ledger.updateTodo(t.id,{status:'queued',orderId:'cut'});ledger.requireTodoFinalization({todoId:t.id,orderId:'cut'},3);
 ledger.recordEvent('dispatch_end',{orderId:'cut',folder:'/p',data:{project:'p',ok:false,timedOut:false,interrupted:'engine restart'},at:5});
 expect(admission.hostRuns()).toBe(1);
 await recover();
 expect(ledger.listPendingTodoFinalizations(10)).toEqual([]);
 expect(admission.hostRuns()).toBe(0);
});
// Bug (2026-11-19 16:28, eticket-v3 #1437 again): a /reload drain cut the todo's run. Its own end recorded
// dispatch_end (ok, no "interrupted" mark) and the queue re-queued the todo with failure "reload", but no outcome
// was written. After the reboot, finalization recovery still saw no end, so the dead order held the folder and the
// re-queued todo waited on "exclusive drain" behind itself. Any recorded dispatch_end of a pre-boot order is an end.
test('a run a reload drain cut short (dispatch_end without an outcome) is finalized after the reboot, so its re-queued todo is not blocked by itself',async()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 const {recover,admission}=bootLaunchAdmission({ledger,registry,cfg:{companyFolder:'/company',providers:{ownWork:'subscription',customerWork:'gemini'}},now:()=>10});
 const t=ledger.addTodo({project:'p',folder:'/p',brief:'work',workClass:'background',createdBy:'company'},1);
 ledger.recordOrder({id:'drained',folder:'/p',task:'work',source:'neo',chatId:1,createdAt:2});ledger.updateTodo(t.id,{status:'queued',orderId:'drained'});ledger.requireTodoFinalization({todoId:t.id,orderId:'drained'},3);
 ledger.recordEvent('dispatch_end',{orderId:'drained',folder:'/p',data:{project:'p',ok:true,timedOut:false},at:5});
 expect(admission.hostRuns()).toBe(1);
 await recover();
 expect(ledger.listPendingTodoFinalizations(10)).toEqual([]);
 expect(admission.hostRuns()).toBe(0);
});
// ADR-0120 amendment 4: W8 is probed and composed only when some project has more than one slot.
const w8Throws={probes:()=>{throw Error('probe built');},compose:()=>{throw Error('composed');}};
test('today\'s config (no project over one slot): no probe, no composition, every fact false, placement unchanged',()=>{
 for(const parallelSlots of [undefined,{},{serial:1}] as (Record<string,number>|undefined)[]){
  const ledger=openLedger(':memory:'),registry=createRegistry();
  const cfg={companyFolder:'/company',providers:{ownWork:'subscription' as const,customerWork:'gemini' as const},parallelSlots,parallel:readParallelCfg(undefined,()=>{})};
  const boot=bootLaunchAdmission({ledger,registry,cfg,now:()=>10,w8:w8Throws});
  expect(boot.composed).toBeUndefined();
  const serial=ledger.addTodo({project:'serial',folder:'/serial',brief:'x',workClass:'background',createdBy:'company'},11);
  expect(boot.admission.claim(serial,clear,()=>clear)).toHaveProperty('placement','canonical');
 }
});
test('a project over one slot: facts come from the probes; without a sealed runtime the private worktree still waits',()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry(),seen:string[]=[];
 const parallel=readParallelCfg({checkImages:{parallel:`ghcr.io/neo/checks@sha256:${'a'.repeat(64)}`}},()=>{});
 const cfg={companyFolder:'/company',providers:{ownWork:'subscription' as const,customerWork:'gemini' as const},parallelSlots:{parallel:2},parallel};
 const facts={gitAvailable:true,sealedProfileAvailable:false,localExecutorAvailable:true,checkImageLocal:true,dockerAvailable:true,frozenChecksAvailable:true};
 const boot=bootLaunchAdmission({ledger,registry,cfg,now:()=>10,w8:{probes:(c)=>{expect(c).toBe(parallel);return {facts:(p,f)=>{seen.push(`${p}:${f}`);return facts;}};},compose:()=>undefined}});
 const t=ledger.addTodo({project:'parallel',folder:'/parallel',brief:'x',workClass:'background',createdBy:'company'},11);
 expect(boot.admission.claim(t,clear,()=>clear)).toEqual({wait:'main_workspace_unavailable'});
 expect(seen).toEqual(['parallel:/parallel']);
});
test('fake resources end to end: probed facts all true and composed resources attached place a private worktree',async()=>{
 const ledger=openLedger(':memory:'),registry=createRegistry();
 const parallel=readParallelCfg({checkImages:{parallel:`ghcr.io/neo/checks@sha256:${'a'.repeat(64)}`}},()=>{});
 const cfg={companyFolder:'/company',providers:{ownWork:'subscription' as const,customerWork:'gemini' as const},parallelSlots:{parallel:2},parallel};
 const facts={gitAvailable:true,sealedProfileAvailable:true,localExecutorAvailable:true,checkImageLocal:true,dockerAvailable:true,frozenChecksAvailable:true};
 let recovered=0;
 const deps:any={ledger,cfg:parallel,now:()=>10,capacity:{project:0,host:0,activeProjectRuns:0,activeHostRuns:0},lock:{},checkout:{},
  reconcileResources:async()=>{recovered++;return 'clear';},attention:()=>{}};
 const boot=bootLaunchAdmission({ledger,registry,cfg,now:()=>10,w8:{probes:()=>({facts:()=>facts}),compose:(c)=>{expect(c).toBe(parallel);return {deps,changedLines:async()=>0};}}});
 expect(boot.composed?.deps).toBe(deps);
 const t=ledger.addTodo({project:'parallel',folder:'/parallel',brief:'x',workClass:'background',createdBy:'company'},11);
 expect(boot.admission.claim(t,clear,()=>clear)).toHaveProperty('placement','worktree');
 await boot.recoverWorkspaces();expect(recovered).toBe(0);
});

import { expect, test } from 'bun:test';
import { dashboardSnapshot } from '../src/engine/dashboard';
import { openLedger } from '../src/engine/ledger';
import { drainAndPersist, restoreSessions } from '../src/engine/reload';
import { waitForObservation } from './helpers/observe';

test('admission counts pending canonical finalization after todo ended and excludes duplicate running order', () => {
  const l = openLedger(':memory:');
  const t = l.addTodo({project:'p',folder:'/p',brief:'x',workClass:'background',createdBy:'company'},1);
  l.recordOrder({id:'a',folder:'/p',task:'x',source:'neo',chatId:1,createdAt:2});
  l.updateTodo(t.id,{status:'running',orderId:'a'});
  expect(l.requireTodoFinalization({todoId:t.id,orderId:'a'},3)).toBe(true);
  expect(l.mainAdmissionOwners()).toEqual([{key:'order:a',folder:'/p',durable:false,canonical:true,main:true}]);
  l.updateTodo(t.id,{status:'done'});
  expect(l.mainAdmissionOwners()).toHaveLength(1);
  expect(l.finalizeTodoAttempt({todoId:t.id,orderId:'a'},'complete',4)).toBe(true);
  expect(l.mainAdmissionOwners()).toEqual([]);

});

test('pending finalization keyset advances past unknown oldest order', () => {
  const l=openLedger(':memory:');
  for(const id of ['a','b']) {
    const t=l.addTodo({project:'p',folder:'/p',brief:id,workClass:'background',createdBy:'company'},1);
    l.recordOrder({id,folder:'/p',task:id,source:'neo',chatId:1,createdAt:2});
    l.updateTodo(t.id,{orderId:id,status:'running'});
    expect(l.requireTodoFinalization({todoId:t.id,orderId:id},3)).toBe(true);
  }
  const first=l.listPendingTodoFinalizations(1)[0]!;
  expect(first.orderId).toBe('a');
  expect(l.listPendingTodoFinalizations(1,{orderCreatedAt:first.orderCreatedAt,orderId:first.orderId})[0]?.orderId).toBe('b');

});

import {createQueueMainWorkspace,createQueueMainFinalizationRecovery,type QueueAdmissionFacts} from '../src/engine/queue-main-workspace';
import {createRegistry} from '../src/engine/registry';
import {createWorkspaceOperationLock} from '../src/engine/main-workspace-resources';
import {readParallelCfg} from '../src/engine/parallel-cfg';
import type {MainWorkspaceDeps} from '../src/engine/main-workspace';
import type {MainCheckout} from '../src/engine/main-checkout';
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};}
const clear:QueueAdmissionFacts={paused:false,conflict:false,draining:false,cooldown:false,reserve:false,handoff:false,commitFinish:false};
/** A refusal that names its holders (ADR-0167). */
const held=(wait:string,keys:unknown[],slots?:{used:number;cap:number})=>({wait,holder:keys.map(key=>expect.objectContaining({key})),...(slots?{slots}:{})});
function controllerFixture(){
 const ledger=openLedger(':memory:'),registry=createRegistry();
 let slots=2,hostCap=4,holds={...clear};
 const sources=new Map<number,ReturnType<typeof deferred>>(),prepares:number[]=[];
 const checkout:MainCheckout={paths:(folder,id)=>({engineRoot:'/owned',checkout:`/owned/${id}`,scratch:`/scratch/${id}`,control:`/control/${id}`,sdkRoot:`/sdk/${id}`}),
  source:async folder=>{const id=folder==='/p'?1:2;await sources.get(id)?.promise;return {branch:'dev',sha:'a'.repeat(40)};},
  prepare:async w=>{prepares.push(w.rootTodoId);return {kind:'ready',headSha:w.baseSha,dirty:false};},inspect:async w=>({kind:'ready',headSha:w.baseSha,dirty:true}),
  recoveryDisposition:async()=> 'retained',importResult:async()=>({ok:false,reason:'no import'}),recoverImport:async()=>({ok:false,reason:'no import'}),remove:async()=>({kind:'unavailable'}),createSdkCwd:async w=>`/sdk/${w.rootTodoId}/${w.generation}`};
 const cfg=readParallelCfg({checkImages:{p:'registry.example/neo/check@sha256:'+'a'.repeat(64),q:'registry.example/neo/check@sha256:'+'a'.repeat(64)}},()=>{});
 const workspace:MainWorkspaceDeps={ledger,checkout,lock:createWorkspaceOperationLock(),cfg,capacity:{project:2,host:4,activeProjectRuns:0,activeHostRuns:0},now:()=>10,attention:()=>{},reconcileResources:async()=> 'clear'};
 const deps={ledger,registry,workspace,facts:(t:import('../src/engine/ledger').TodoRow)=>({project:t.project,projectFolder:t.folder,configuredSlots:slots,hostCap,provider:'subscription' as const,gitAvailable:true,sealedProfileAvailable:true,localExecutorAvailable:true,checkImageLocal:true,dockerAvailable:true,frozenChecksAvailable:true})};
 const controller=createQueueMainWorkspace(deps),todo=(folder='/p')=>ledger.addTodo({project:folder.slice(1),folder,brief:'work',workClass:'background',createdBy:'company'},1);
 const claim=(t:ReturnType<typeof todo>)=>{const r=controller.claim(t,holds,()=>holds);if('wait'in r)throw Error(r.wait);return r;};
 return {ledger,registry,workspace,deps,controller,todo,claim,sources,prepares,holds:(h:Partial<QueueAdmissionFacts>)=>holds={...holds,...h},slots:(n:number)=>slots=n,hostCap:(n:number)=>hostCap=n};
}
test('synchronous claims count source waits across projects and reserve without counting the token twice',async()=>{
 const f=controllerFixture();f.hostCap(2);f.sources.set(1,deferred());f.sources.set(2,deferred());
 const a=f.todo(),b=f.todo('/q'),c=f.todo('/q'),ca=f.claim(a),cb=f.claim(b);
 const pa=f.controller.prepare(ca),pb=f.controller.prepare(cb);
 expect(f.controller.claim(c,clear,()=>clear)).toEqual(held('host_capacity',['todo:1','todo:2'],{used:2,cap:2}));expect(f.prepares).toEqual([]);
 f.sources.get(2)!.resolve();const wb=await pb;expect(wb&&'wait'in wb).toBe(false);expect(f.prepares).toEqual([b.id]);
 f.sources.get(1)!.resolve();const wa=await pa;expect(wa&&'wait'in wa).toBe(false);expect(f.ledger.mainAdmissionOwners()).toHaveLength(2);
 expect(f.controller.recheck(ca)).toBeUndefined();expect(f.controller.recheck(cb)).toBeUndefined();
});
test('pause arriving during source read refuses before reservation and checkout side effects',async()=>{
 const f=controllerFixture();f.sources.set(1,deferred());const t=f.todo(),c=f.claim(t),p=f.controller.prepare(c);
 f.holds({paused:true});f.sources.get(1)!.resolve();expect(await p).toEqual({wait:'queue_paused'});
 expect(f.ledger.mainWorkspaceForTodo(t.id)).toBeUndefined();expect(f.prepares).toEqual([]);
});
test('canonical claim is a preparation barrier and canonical retry stays canonical after slot increase',async()=>{
 const f=controllerFixture();f.slots(1);const a=f.todo(),b=f.todo(),ca=f.claim(a);
 expect(ca.placement).toBe('canonical');f.slots(2);expect(f.controller.claim(b,clear,()=>clear)).toEqual(held('exclusive_run',['todo:1']));
 await f.controller.refused(ca);f.ledger.recordOrder({id:'old',folder:a.folder,task:a.brief,source:'neo',chatId:1,createdAt:1});f.ledger.updateTodo(a.id,{startedAt:1,orderId:'old'});
 expect(f.claim(a).placement).toBe('canonical');
});
test('private origin survives slot reduction; ambiguous legacy origin holds',async()=>{
 const f=controllerFixture();const t=f.todo(),c=f.claim(t),w=await f.controller.prepare(c);if(!w||'wait'in w)throw Error('prepare');
 await f.controller.refused(c);expect(f.ledger.settleWorkspacePreparation(w,'quarantined','retained',11)).toBe(true);
 f.slots(1);expect(f.claim(t).placement).toBe('worktree');
 const u=f.todo('/q');f.ledger.updateTodo(u.id,{startedAt:1,orderId:'unknown'});expect(f.controller.claim(u,clear,()=>clear)).toEqual({wait:'unsupported_state'});
});
test('registry and durable order are deduplicated at admission',async()=>{
 const f=controllerFixture(),t=f.todo(),c=f.claim(t),w=await f.controller.prepare(c);if(!w||'wait'in w)throw Error('prepare');
 const order={id:'a',folder:t.folder,task:t.brief,source:'neo' as const,chatId:1,createdAt:1};f.ledger.recordOrder(order);f.ledger.updateTodo(t.id,{status:'running',orderId:order.id});f.ledger.setMainWorkspace(w,'reserved',{state:'running',orderId:order.id,updatedAt:3});f.registry.add({...order,folder:w.path},1,{mainWorkspace:{...w,env:{}}});
 f.controller.launched(c,{todoId:t.id,orderId:order.id,workspace:w});expect(f.ledger.mainAdmissionOwners()).toHaveLength(1);
 const b=f.todo();expect(f.controller.claim(b,clear,()=>clear)).toHaveProperty('placement','worktree');
});
test('bounded recovery advances past unknown end without guessing it successful',async()=>{
 const f=controllerFixture();f.workspace.cfg.recoveryFinalizationsPerPass=1;
 for(const id of ['unknown','ended']){const t=f.todo();f.ledger.recordOrder({id,folder:t.folder,task:t.brief,source:'neo',chatId:1,createdAt:id==='unknown'?1:2});f.ledger.updateTodo(t.id,{status:'done',orderId:id});f.ledger.requireTodoFinalization({todoId:t.id,orderId:id},3);if(id==='ended')f.ledger.recordOutcome(id,'done','done',4);}
 const recover=createQueueMainFinalizationRecovery(f.deps);await recover();await recover();
 const pending=f.ledger.listPendingTodoFinalizations(10);expect(pending.map(r=>r.orderId)).toEqual(['unknown']);expect(pending[0]?.endRecorded).toBe(false);
});
test('a claim is released when recovery already finalized the order before the run did (stale exclusive_run gate, #1427)',async()=>{
 const f=controllerFixture();f.slots(1);
 const t=f.todo(),c=f.claim(t);
 f.ledger.recordOrder({id:'o1',folder:t.folder,task:t.brief,source:'neo',chatId:1,createdAt:2});f.ledger.updateTodo(t.id,{status:'running',orderId:'o1'});
 f.controller.launched(c,{todoId:t.id,orderId:'o1'});f.ledger.recordOutcome('o1','done','x',4);
 await createQueueMainFinalizationRecovery(f.deps)();
 expect(f.ledger.readTodoAttemptFinalization({todoId:t.id,orderId:'o1'})).toBe('unavailable');
 await f.controller.finalized({todoId:t.id,orderId:'o1'},'not_required',{success:true,verified:false});
 f.ledger.updateTodo(t.id,{status:'done'});
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toHaveProperty('placement','canonical');
});
// A /reload persists the interrupted todo session under its order id and the next boot restores it
// idle under that same id. Recovery must still finalize the previous boot's order, or the dead run
// holds the project slot for good (eticket-v3 #1437-#1444, 2026-11-19).
function restoredRun(f:ReturnType<typeof controllerFixture>,orderAt:number){
 const t=f.todo();
 f.ledger.recordOrder({id:'o1',folder:t.folder,task:t.brief,source:'neo',chatId:1,createdAt:orderAt});
 f.ledger.updateTodo(t.id,{status:'running',orderId:'o1'});f.ledger.requireTodoFinalization({todoId:t.id,orderId:'o1'},orderAt);
 f.ledger.recordOutcome('o1','done','resume notes saved',orderAt);f.ledger.updateTodo(t.id,{status:'queued'});
 f.registry.add({id:'o1',source:'neo',folder:t.folder,task:t.brief,chatId:1,createdAt:orderAt},orderAt);f.registry.setStatus('o1','idle');
 return t;
}
test('recovery finalizes a previous boot order whose session was restored idle under the same id (reload deadlock)',async()=>{
 const f=controllerFixture();f.slots(1);
 const t=restoredRun(f,2);
 expect(f.ledger.mainAdmissionOwners().map(o=>o.key)).toEqual(['order:o1']);
 await createQueueMainFinalizationRecovery(f.deps)();
 expect(f.ledger.readTodoAttemptFinalization({todoId:t.id,orderId:'o1'})).toBe('unavailable');
 expect(f.ledger.mainAdmissionOwners()).toEqual([]);
});
test('recovery still skips an order of this boot, and a restored session that is running again',async()=>{
 const f=controllerFixture();
 const t=restoredRun(f,20);
 await createQueueMainFinalizationRecovery(f.deps)();
 expect(f.ledger.readTodoAttemptFinalization({todoId:t.id,orderId:'o1'})).toBeUndefined();
 const g=controllerFixture(),u=restoredRun(g,2);g.registry.setStatus('o1','running');
 await createQueueMainFinalizationRecovery(g.deps)();
 expect(g.ledger.readTodoAttemptFinalization({todoId:u.id,orderId:'o1'})).toBeUndefined();
});

import {createTodoQueue} from '../src/engine/todo-queue';
import {createMeter} from '../src/engine/budget';
import {openTrustStore} from '../src/engine/trust';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {DispatchDeps} from '../src/engine/dispatch';
import type {RunResult} from '../src/engine/session-runner';
const turn=()=>new Promise<void>(r=>setTimeout(r,5));
function queueFixture(f:ReturnType<typeof controllerFixture>,reply:DispatchDeps['reply']=()=>{},extra:Partial<import('../src/engine/todo-queue').TodoQueueDeps>={}){
 const root=mkdtempSync('/tmp/neo-queue-workspace-');mkdirSync(join(root,'p'));
 const deps:DispatchDeps={ledger:f.ledger,registry:f.registry,meter:createMeter({windowBudgetUsd:100,reservePct:.2}),trust:openTrustStore(':memory:'),reply,askApproval:async()=> 'deny',workRoot:root};
 const runs:Array<{done:(value:RunResult)=>void;orderId:string;resume?:string}>=[];
 const queue=createTodoQueue({ledger:f.ledger,registry:f.registry,onFailure:()=> 'continue',mainWorkspace:f.controller,uncommitted:()=>[],dispatchOpts:{start:((order:any,handlers:any,deps:any)=>{
  let done!:(r:RunResult)=>void;let active=true;const promise=new Promise<RunResult>(r=>done=value=>{active=false;if(value.sessionId)handlers.onEvent?.('worker_context_launch',{sdkSessionId:value.sessionId,provider:deps.provider??'subscription',claudeBilling:deps.claudeAuth?.mode,model:deps.model,effort:deps.effort,orderSize:deps.orderSize,contextTokens:deps.contextTokens});r(value);});runs.push({done,orderId:order.id,resume:deps.resume});return {followUp(){},queued:()=>0,active:()=>active,closed:()=>false,close(){},interrupt:async()=>{},done:promise};
 }) as never},onFinalized:async()=>{finalized++;},...extra});
 let finalized=0;queue.setLauncher(()=>({deps,replyChat:1}));
 return {root,deps,queue,runs,finalized:()=>finalized,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
test('real queue releases its folder selection lock while two private source reads prepare independently; missing runtime fails closed',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{
 const gate=deferred();let reads=0;f.workspace.checkout.source=async()=>{reads++;await gate.promise;return {branch:'dev',sha:'a'.repeat(40)};};
 for(let i=0;i<3;i++)f.ledger.addTodo({project:'p',folder:join(q.root,'p'),brief:`work ${i}`,workClass:'background',createdBy:'company'},1);
 const pending=q.queue.pump();await turn();expect(reads).toBe(2);expect(f.prepares).toEqual([]);expect(f.ledger.mainAdmissionOwners()).toHaveLength(0);
 gate.resolve();await pending;await turn();expect(f.prepares).toHaveLength(2);expect(q.runs).toHaveLength(0);
 expect(f.ledger.listMainWorkspaces({states:['quarantined']})).toHaveLength(2);expect(f.ledger.listTodos({statuses:['queued']})).toHaveLength(3);
 }finally{q.cleanup();}
});
test('real queue canonical lifecycle holds its next row until onEnd returns and onFinalized settles',async()=>{
 const f=controllerFixture();f.slots(1);const gate=deferred(),ending=deferred();let hold=true;
 const q=queueFixture(f,async(_chat,text)=>{if(hold&&text.includes('next waits')){ending.resolve();await gate.promise;}});
 try{
 await q.queue.submit({project:'p',brief:'one',workClass:'background'},q.deps,1);
 await q.queue.submit({project:'p',brief:'two',workClass:'background'},q.deps,1);
 expect(q.runs).toHaveLength(1);expect(f.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);
 q.runs[0]!.done({ok:true,sessionId:'one',summary:'done',costUsd:0});await ending.promise;
 expect(f.ledger.listTodos({statuses:['done']})).toHaveLength(1);await q.queue.pump();expect(q.runs).toHaveLength(1);expect(q.finalized()).toBe(0);
 hold=false;gate.resolve();for(let i=0;i<30&&q.runs.length<2;i++)await turn();
 expect(q.finalized()).toBe(1);expect(q.runs).toHaveLength(2);expect(f.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);
 q.runs[1]!.done({ok:true,sessionId:'two',summary:'done',costUsd:0});for(let i=0;i<30&&q.finalized()<2;i++)await turn();expect(q.finalized()).toBe(2);
 }finally{gate.resolve();q.cleanup();}
});

for (const sameTask of [true, false]) test(`a ${sameTask ? "resumed" : "fresh unrelated"} main run leaves the other host slot available`, async () => {
  const f = controllerFixture();
  f.slots(1);
  f.hostCap(2);
  const q = queueFixture(f);
  const submit = (project: string) => q.queue.submit({ project, brief: "work", workClass: "background" }, q.deps, 1);
  const finish = (i: number) => q.runs[i]!.done({ ok: true, sessionId: `session-${i}`, provider: "subscription", summary: "done", costUsd: 0 });
  try {
    for (const project of ["q", "r"]) mkdirSync(join(q.root, project));
    await submit("p");
    const running = f.ledger.todoByOrder(q.runs[0]!.orderId)!;
    if (sameTask) {
      f.ledger.continueTodo(running.id, {
        project: "p", folder: running.folder, brief: "continue work", workClass: "background", createdBy: "company", size: running.size,
      }, Date.now());
    } else await submit("p");
    expect(q.runs).toHaveLength(1);
    finish(0);
    await waitForObservation("second p order starts", () => q.runs.length >= 2);
    const [first, second] = q.runs;
    expect(second!.orderId).not.toBe(first!.orderId);
    expect(second!.resume).toBe(sameTask ? "session-0" : undefined);
    expect(f.registry.findByFolder(join(q.root, "p"))?.id).toBe(sameTask ? first!.orderId : second!.orderId);
    expect(f.registry.list().map(s => s.name)).toEqual(["p"]);
    expect(f.controller.hostRuns()).toBe(1);
    expect(q.finalized()).toBe(1);
    await submit("q");
    expect(q.runs).toHaveLength(3);
    await submit("r");
    expect(q.runs).toHaveLength(3);
    expect(f.controller.hostRuns()).toBe(2);
    finish(2);
    await waitForObservation("r after the q slot frees", () => q.runs.length >= 4);
    expect(f.controller.hostRuns()).toBe(2);
    expect(f.ledger.todoByOrder(q.runs[3]!.orderId)?.project).toBe("r");
    finish(1);
    finish(3);
    await waitForObservation("all four finalizations", () => q.finalized() === 4);
    expect(f.controller.hostRuns()).toBe(0);
    expect(f.ledger.listTodos({ statuses: ["done"] })).toHaveLength(4);
    expect(q.runs).toHaveLength(4);
  } finally { q.cleanup(); }
});

for (const provider of ["codex", "subscription"] as const) test(`successive unrelated ${provider} todos keep one addressable project and separate SDK conversations`, async () => {
  const f = controllerFixture();
  f.slots(1);
  const q = queueFixture(f);
  q.deps.providers = { ownWork: provider, customerWork: "gemini" };
  const folder = join(q.root, "p");
  try {
    for (let i = 0; i < 4; i++) {
      await q.queue.submit({ project: "p", brief: `task ${i}`, workClass: "interactive" }, q.deps, 1);
      await waitForObservation("queued worker starts", () => q.runs.length > i);
      const current = q.runs[i]!;
      expect(current.resume).toBeUndefined();
      expect(f.registry.list().map(s => s.name)).toEqual(["p"]);
      const session = f.registry.findByName("p")!;
      expect(session).toBe(f.registry.findByFolder(folder)!);
      expect(session.id).toBe(current.orderId);
      expect(session.sdkSessionId).toBe("");
      expect(session.status).toBe("running");
      if (i === 0) {
        f.registry.setFocus(1, session.id, "pinned");
        f.registry.setFocus(0, session.id, "once");
      }
      expect(f.registry.getFocus(1)).toEqual({ session, mode: "pinned" });
      expect(f.registry.getFocus(0)).toEqual({ session, mode: "once" });
      expect(f.registry.getControl(session.id)).toBeDefined();
      const { projects } = dashboardSnapshot({ registry: f.registry, ledger: f.ledger, chatId: 0, reposRoot: q.root });
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        name: "p", id: current.orderId, folder, active: true,
        stop: { kind: "task", todoId: f.ledger.todoByOrder(current.orderId)!.id },
      });
      current.done({ ok: true, sessionId: `sdk-${i}`, provider, summary: "done", costUsd: 0 });
      await waitForObservation("worker finalizes", () => q.finalized() > i);
      expect(f.registry.list()).toHaveLength(1);
      expect(session.status).toBe("idle");
      expect(session.sdkSessionId).toBe(`sdk-${i}`);
      // The next operator message can still claim the single idle project.
      const open = f.controller.claimCanonical(folder, { ...clear, hostCap: 1 }, session);
      if ("wait" in open) throw Error(open.wait);
      f.controller.releaseCanonical(open);
    }
    expect(f.ledger.listTodos({ statuses: ["done"] })).toHaveLength(4);
    expect(f.controller.hostRuns()).toBe(0);
    const snapshot = await drainAndPersist({ registry: f.registry, ledger: f.ledger, drainMs: 0 });
    expect(snapshot.persisted).toBe(1);
    const restored = restoreSessions(createRegistry(), f.ledger);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ name: "p", id: q.runs[3]!.orderId, sdkSessionId: "sdk-3", sdkProvider: provider });
  } finally { q.cleanup(); }
});

test('real queue: an order finalized by recovery first still releases its claim and starts the next row (#1427)',async()=>{
 const f=controllerFixture();f.slots(1);const q=queueFixture(f);
 try{
 await q.queue.submit({project:'p',brief:'one',workClass:'background'},q.deps,1);
 await q.queue.submit({project:'p',brief:'two',workClass:'background'},q.deps,1);
 expect(q.runs).toHaveLength(1);
 const attempt={todoId:f.ledger.listTodos({statuses:['running']})[0]!.id,orderId:q.runs[0]!.orderId};
 expect(f.ledger.finalizeTodoAttempt(attempt,'unavailable',5)).toBe(true); // recovery got there first
 q.runs[0]!.done({ok:true,sessionId:'one',summary:'done',costUsd:0});
 for(let i=0;i<30&&q.runs.length<2;i++)await turn();
 expect(q.finalized()).toBe(1);expect(q.runs).toHaveLength(2);
 }finally{q.cleanup();}
});

test('shared canonical PREPARATION and private queue claims exclude each other before any await',async()=>{
 const f=controllerFixture(),t=f.todo();
 const opened=f.controller.claimCanonical('/p',{...clear,hostCap:4});if('wait'in opened)throw Error(opened.wait);
 expect(f.controller.claim(t,clear,()=>clear)).toEqual(held('exclusive_run',[expect.stringMatching(/^claim:/)]));
 expect(f.controller.claimCanonical('/p',{...clear,hostCap:4})).toEqual(held('canonical_pool_active',[expect.stringMatching(/^claim:/)]));
 expect(f.controller.releaseCanonical({...opened})).toBe(false);expect(f.controller.releaseCanonical(opened)).toBe(true);
 const privateClaim=f.claim(t);expect(f.controller.claimCanonical('/p',{...clear,hostCap:4})).toEqual(held('canonical_pool_active',['todo:1']));
 const prepared=await f.controller.prepare(privateClaim);expect(prepared&&'wait'in prepared).toBe(false);
 expect(f.controller.claimCanonical('/p',{...clear,hostCap:4})).toEqual(held('canonical_pool_active',['todo:1']));
});
test('canonical registry association deduplicates ownership and stale release cannot clear a replacement',()=>{
 const f=controllerFixture(),a=f.controller.claimCanonical('/p',{...clear,hostCap:1});if('wait'in a)throw Error(a.wait);
 expect(f.controller.bindCanonical(a,'missing')).toBe(false);
 const order={id:'opened',folder:'/p',task:'work',source:'neo' as const,chatId:1,createdAt:1};f.registry.add(order);f.ledger.recordOrder(order);
 expect(f.controller.bindCanonical(a,'opened')).toBe(true);expect(f.controller.releaseCanonical(a)).toBe(true);
 expect(f.controller.claimCanonical('/q',{...clear,hostCap:1})).toHaveProperty('kind','canonical-open');
 f.registry.remove('opened');const b=f.controller.claimCanonical('/p',{...clear,hostCap:1});if('wait'in b)throw Error(b.wait);
 expect(f.controller.releaseCanonical(a)).toBe(false);expect(f.controller.claimCanonical('/p',{...clear,hostCap:1})).toEqual(held('canonical_pool_active',[expect.stringMatching(/^claim:/)]));
 expect(f.controller.releaseCanonical(b)).toBe(true);
});
test('registry side/customer/provider owners count against the host cap for todos, never for the operator\'s own opens',()=>{
 const f=controllerFixture();f.hostCap(1);
 f.registry.add({id:'side',folder:'/side/path',task:'work',source:'customer',chatId:1,createdAt:1},1,{lane:{kind:'read-only',projectFolder:'/other',customer:true} as never});
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toEqual(held('host_capacity',['order:side'],{used:1,cap:1}));
 expect(f.controller.claimCanonical('/p',{...clear,hostCap:1})).toHaveProperty('kind','canonical-open');
});

import {makeMainWorkspaceRuntime} from '../src/engine/main-workspace-runtime';
import {runUnderLease} from '../src/engine/main-workspace-resources';
import {DEFAULT_VERIFY_CFG} from '../src/engine/verify-cfg';
import {compileSizeRules,DEFAULT_SIZES_CFG} from '../src/engine/order-size';
import {DEFAULT_INSTRUCTION_FILES_CFG} from '../src/engine/instruction-files';
import {realpathSync} from 'node:fs';
function installFixtureRuntime(f:ReturnType<typeof controllerFixture>,q:ReturnType<typeof queueFixture>){
 f.workspace.checkout.paths=(_folder,id)=>({engineRoot:join(q.root,'owned'),checkout:join(q.root,'owned',String(id)),scratch:join(q.root,'scratch',String(id)),control:join(q.root,'control',String(id)),sdkRoot:join(q.root,'sdk',String(id))});
 f.workspace.checkout.createSdkCwd=async w=>join(q.root,'sdk',String(w.rootTodoId),String(w.generation));
 q.deps.mainWorkspaceRuntime={assertVerificationSource:async()=>{throw Error('fixture verification disabled');},create:async request=>{
  const p=request.prepared,transport=join(q.root,'transport');for(const path of [p.path,p.scratch,p.sdkCwd,transport])mkdirSync(path,{recursive:true,mode:0o700});
  const input:any={workspace:f.ledger.mainWorkspaceForTodo(p.currentTodoId)!,leadOrder:request.order,canonicalFolder:request.canonicalFolder,sdkCwd:p.sdkCwd,scratchRoot:p.scratch,canonicalRepoKey:join(request.canonicalFolder,'.git'),cfg:{parallel:{tools:{}}},verifyCfg:DEFAULT_VERIFY_CFG,rules:compileSizeRules(DEFAULT_SIZES_CFG,p.path,[]),frozen:{kind:'none',why:'no_checks',detail:'fixture'},instructionGuard:{mode:'deny',cfg:DEFAULT_INSTRUCTION_FILES_CFG},instructionMemoryDir:false,instructionNames:['CLAUDE.md'],instructionDirectories:[],evidenceInboxes:[],trustedOverlays:[],executor:{endpoint:{uri:'unix:///engine/docker.sock',socket:'/engine/docker.sock'},dockerBinary:'/usr/bin/docker',dockerConfigDir:'/engine/config',projectFolder:request.canonicalFolder,ownedRoot:q.root,checkout:p.path,scratch:p.scratch,image:'registry.example/neo/workspace@sha256:'+'b'.repeat(64),resources:{memoryMb:512,cpus:1,pids:64,tmpMb:128},attempt:{...p,expectedOrderId:request.order.id},revision:p.baseSha,ports:p.ports,maxBundleBytes:1024,maxOutputChars:8192,controlTimeoutMs:1000}};
  return makeMainWorkspaceRuntime(input,{ledger:f.ledger,lock:f.workspace.lock,makeWatches:request.makeWatches,
   executorDeps:{pathFacts:async()=>{throw Error('host private Git forbidden');},lifetime:async(op:any,lease:any)=>{
    const inventory=op.kind==='git'&&op.request.kind==='fileInventory'&&op.request.mode!=='untracked'&&existsSync(join(p.path,bestOfPlanPath)) ? bestOfPlanPath+'\0' : '';
    const work=(l:any)=>runUnderLease(f.workspace.lock,p.rootTodoId,l,async()=>({ok:true as const,value:{containerId:'fixture',image:'fixture',exit:0,stdout:op.kind!=='git'?'':op.request.kind==='head'?p.baseSha+'\n':op.request.kind==='facts'?`/workspace\0${p.baseSha}\0aaaaaaa initial\0\0${1}\0`:inventory,stderr:'',timedOut:false,truncated:false,durationMs:0}}));
    return lease?work(lease):f.workspace.lock.withLease(p.rootTodoId,work);
   }},writePatch:async()=>{throw Error('unused');},isPlanPath:p=>p===bestOfPlanPath,approveInstruction:async()=>false,
   fetchPolicy:{assertAllowed:()=>{},authorize:async()=>{}},fetchTransport:{executable:realpathSync('/usr/bin/curl'),cwd:transport,scratchDirectory:transport,privateRoots:[p.path,request.canonicalFolder],env:{}},security:{neutralRoot:transport,scanPath:'/trusted/scan.sh',kitIdentity:'fixture',trustedPath:'/usr/bin:/bin',endpoint:input.executor.endpoint,policy:{policyHash:'fixture',files:[]}},materializeStagedTree:async()=>{throw Error('unused');},handoff:{store:{write:async()=>{}} as never,clearContinuity:()=>{}},helpers:{admit:async()=>false,prepare:async()=>{throw Error('unused');},register:()=>()=>{},ledger:{} as never,workClass:'background'},searchBinary:'/usr/bin/rg'});
 }};
}
test('real queue launches two confined fake SDK runs and finalizes each exact workspace before pumping',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{installFixtureRuntime(f,q);
 await Promise.all([q.queue.submit({project:'p',brief:'one',workClass:'background'},q.deps,1),q.queue.submit({project:'p',brief:'two',workClass:'background'},q.deps,1),q.queue.submit({project:'p',brief:'three',workClass:'background'},q.deps,1)]);
 for(let i=0;i<40&&q.runs.length<2;i++)await turn();expect(q.runs).toHaveLength(2);expect(f.ledger.listMainWorkspaces({states:['running']})).toHaveLength(2);
 const first=q.runs[0]!,firstTodo=f.ledger.todoByOrder(first.orderId)!;first.done({ok:false,sessionId:'private-one',summary:'failed A',costUsd:0});
 for(let i=0;i<60&&q.runs.length<3;i++)await turn();expect(q.runs).toHaveLength(3);expect(q.finalized()).toBe(1);expect(f.ledger.todoById(firstTodo.id)?.status).toBe('failed');expect(f.ledger.mainWorkspaceForTodo(firstTodo.id)?.state).toBe('retained');
 expect(f.ledger.listMainWorkspaces({states:['running']})).toHaveLength(2);expect(f.ledger.listPendingTodoFinalizations(10)).toHaveLength(2);
 for(const run of q.runs.slice(1))run.done({ok:true,sessionId:`private-${run.orderId}`,summary:'done',costUsd:0});for(let i=0;i<60&&q.finalized()<3;i++)await turn();expect(q.finalized()).toBe(3);expect(f.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{q.cleanup();}
});

test('nonreleased durable consumer blocks canonical open and consumes host capacity without an active source slot',async()=>{
 const f=controllerFixture(),t=f.todo(),claim=f.claim(t),w=await f.controller.prepare(claim);if(!w||'wait'in w)throw Error('prepare');
 await f.controller.refused(claim);f.ledger.settleWorkspacePreparation(w,'quarantined','retained',11);
 f.ledger.recordOrder({id:'consumer-source',folder:t.folder,task:t.brief,source:'neo',chatId:1,createdAt:1});f.ledger.updateTodo(t.id,{status:'awaiting-acceptance',orderId:'consumer-source'});f.ledger.recordEvent('claim_recorded',{orderId:'consumer-source',at:3,data:{status:'ready',summary:'done'}});
 const consumer=f.ledger.reserveWorkspaceConsumer({id:crypto.randomUUID(),rootTodoId:t.id,sourceTodoId:t.id,sourceGeneration:w.generation,requestedTodoId:t.id,requestedOrderId:'consumer-source',kind:'reverify',expectedSourceState:'retained',storageRoot:'/consumer/one',at:12,projectCapacity:2,hostCapacity:2,activeProjectRuns:0,activeHostRuns:0});
 expect(consumer).not.toHaveProperty('refused');expect(f.ledger.mainAdmissionOwners()).toHaveLength(1);
 f.hostCap(1);expect(f.controller.claim(f.todo('/q'),clear,()=>clear)).toEqual(held('host_capacity',[expect.stringMatching(/^consumer:/)],{used:1,cap:1}));expect(f.controller.claimCanonical('/p',{...clear,hostCap:4})).toEqual(held('canonical_pool_active',[expect.stringMatching(/^consumer:/)]));
});
test('old finalizer cannot settle a same-row replacement generation',async()=>{
 const f=controllerFixture(),t=f.todo(),claim=f.claim(t),w=await f.controller.prepare(claim);if(!w||'wait'in w)throw Error('prepare');
 f.ledger.recordOrder({id:'first',folder:t.folder,task:t.brief,source:'neo',chatId:1,createdAt:2});f.ledger.updateTodo(t.id,{status:'running',orderId:'first'});f.ledger.setMainWorkspace(w,'reserved',{state:'running',orderId:'first',updatedAt:3});const a={todoId:t.id,orderId:'first',workspace:{rootTodoId:w.rootTodoId,currentTodoId:t.id,generation:w.generation}};
 f.controller.launched(claim,a);f.ledger.setMainWorkspace(a,'running',{state:'finalizing',updatedAt:4});f.ledger.updateTodo(t.id,{status:'queued'});await f.controller.finalized(a,'complete',{success:false,verified:false});
 const replacement=f.claim(f.ledger.todoById(t.id)!),next=await f.controller.prepare(replacement);if(!next||'wait'in next)throw Error('prepare replacement');
 expect(next.generation).toBe(w.generation+1);await f.controller.finalized(a,'complete',{success:true,verified:true,headSha:w.baseSha});expect(f.ledger.mainWorkspaceForTodo(t.id)?.state).toBe('reserved');expect(f.ledger.mainWorkspaceForTodo(t.id)?.generation).toBe(next.generation);expect(f.controller.preparing(t.id)).toBe(true);
});

test('exclusive submission survives real normalization and remains a FIFO canonical barrier',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{
 q.queue.pause('p');await q.queue.submit({project:'p',brief:'exclusive',workClass:'background',execution:'exclusive'},q.deps,1);
 const t=f.ledger.listTodos({statuses:['queued']})[0]!;expect(t.execution).toBe('exclusive');
 f.ledger.setTodoPaused(t.folder,null);const c=f.claim(t);expect(c.placement).toBe('canonical');
 const sibling=f.ledger.addTodo({project:'p',folder:t.folder,brief:'later',workClass:'background',createdBy:'company'},2);expect(f.controller.claim(sibling,clear,()=>clear)).toEqual(held('exclusive_run',['todo:1']));
 }finally{q.cleanup();}
});

test('real pump prepares distinct projects concurrently through the same host claim authority',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{mkdirSync(join(q.root,'q'));f.hostCap(2);
 const gate=deferred();const reached:string[]=[];f.workspace.checkout.source=async folder=>{reached.push(folder);await gate.promise;return {branch:'dev',sha:'a'.repeat(40)};};
 for(const project of ['p','q'])f.ledger.addTodo({project,folder:join(q.root,project),brief:'work',workClass:'background',createdBy:'company'},1);
 const pump=q.queue.pump();await turn();expect(reached.sort()).toEqual([join(q.root,'p'),join(q.root,'q')]);gate.resolve();await pump;
 expect(f.prepares).toHaveLength(2);expect(q.runs).toHaveLength(0);
 }finally{q.cleanup();}
});

test('waiting synthesis beyond the global recovery page stays held while batches are disabled',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{f.slots(1);let target:ReturnType<typeof f.ledger.admitDispatchBatch>|undefined;
 for(let i=0;i<102;i++){
  const folder=i===101?join(q.root,'p'):`/outside-${i}`;
  const b=f.ledger.admitDispatchBatch({caller:{parentOrderId:'parent',source:'neo',company:true,workClass:'background'},requestKey:`overflow-${i}`,requestHash:`hash-${i}`,children:[{project:'child',folder:'/child',brief:'child',workClass:'background',createdBy:'company'}],synthesis:{project:i===101?'p':`outside-${i}`,folder,brief:'synthesis',workClass:'background',createdBy:'company'}},i);
  if(i===101)target=b;else f.ledger.setTodoPaused(folder,'outside test',1);
 }
 f.ledger.setTodoPaused('/child','outside test',1);await q.queue.pump();
 expect(q.runs).toHaveLength(0);if(!target?.ok)throw Error('batch admission');expect(f.ledger.todoById(target.synthesis)?.status).toBe('queued');expect(f.ledger.todoById(target.children[0]!)?.status).toBe('queued');expect(f.ledger.dispatchBatchById(target.id)?.state).toBe('waiting');
 }finally{q.cleanup();}
});
test('side customer and independent PR review occupy the host but leave the main project slot free',()=>{
 for(const kind of ['read-only','customer','pr'] as const){const f=controllerFixture();f.slots(1);f.hostCap(10);
  f.registry.add({id:kind,folder:'/side/path',task:'review',source:kind==='customer'?'customer':'neo',chatId:1,createdAt:1},1,{lane:{kind:kind==='customer'?'code':kind,projectFolder:'/p',todoId:999,...(kind==='customer'?{customer:true}:{})} as never});
  expect(f.controller.claim(f.todo(),clear,()=>clear)).toHaveProperty('placement','canonical');
  const g=controllerFixture();g.slots(1);g.registry.add({id:kind,folder:'/side/path',task:'review',source:kind==='customer'?'customer':'neo',chatId:1,createdAt:1},1,{lane:{kind:kind==='customer'?'code':kind,projectFolder:'/p',todoId:999,...(kind==='customer'?{customer:true}:{})} as never});
  const opened=g.controller.claimCanonical('/p',{...clear,hostCap:10});expect(opened).toHaveProperty('kind','canonical-open');
 }
});
test('side host ownership still enforces capacity for main claims and canonical opens',()=>{
 const f=controllerFixture();f.slots(1);f.hostCap(1);f.registry.add({id:'side-cap',folder:'/side/path',task:'read',source:'neo',chatId:1,createdAt:1},1,{lane:{kind:'read-only',projectFolder:'/p',todoId:999} as never});
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toEqual(held('host_capacity',['order:side-cap'],{used:1,cap:1}));expect(f.controller.claimCanonical('/p',{...clear,hostCap:1})).toHaveProperty('kind','canonical-open');
});

test('durable side finalization and customer rows retain host-only classification after registry removal',()=>{
 const f=controllerFixture();f.slots(1);f.hostCap(10);
 for(const [id,createdBy] of [['side','company'],['customer','customer']] as const){
  const t=f.ledger.addTodo({project:'p',folder:'/p',brief:'auxiliary',workClass:'background',createdBy,lane:'side',laneKind:'read-only'},1);
  f.ledger.recordOrder({id,folder:'/p',task:t.brief,source:createdBy==='customer'?'customer':'neo',chatId:1,createdAt:2});f.ledger.updateTodo(t.id,{orderId:id,status:'running'});expect(f.ledger.requireTodoFinalization({todoId:t.id,orderId:id},3)).toBe(true);f.ledger.updateTodo(t.id,{status:'done'});
 }
 expect(f.ledger.mainAdmissionOwners().map(o=>({main:o.main,canonical:o.canonical}))).toEqual([{main:false,canonical:false},{main:false,canonical:false}]);expect(f.controller.hostRuns()).toBe(2);expect(f.ledger.hasPendingTodoFinalization('/p')).toBe(false);
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toHaveProperty('placement','canonical');
});
test('canonical main PR registry owner and exclusive preparation remain project barriers',()=>{
 const f=controllerFixture();f.slots(1);f.registry.add({id:'canonical-pr-round',folder:'/p',task:'main PR round',source:'neo',chatId:1,createdAt:1});
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toEqual(held('exclusive_run',['order:canonical-pr-round']));expect(f.controller.claimCanonical('/p',{...clear,hostCap:10})).toEqual(held('canonical_session',['order:canonical-pr-round']));
 const g=controllerFixture(),exclusive=g.ledger.addTodo({project:'p',folder:'/p',brief:'exclusive',workClass:'background',createdBy:'company',execution:'exclusive'},1);expect(g.claim(exclusive).placement).toBe('canonical');expect(g.controller.claim(g.todo(),clear,()=>clear)).toEqual(held('exclusive_run',['todo:1']));expect(g.controller.claimCanonical('/p',{...clear,hostCap:10})).toEqual(held('canonical_pool_active',['todo:1']));
});
test('exact waiting synthesis guard permits its child and respects cancelled batch rows',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{f.slots(1);
 const batch=f.ledger.admitDispatchBatch({caller:{parentOrderId:'parent',source:'neo',company:true,workClass:'background'},requestKey:'child-exact',requestHash:'hash',children:[{project:'p',folder:join(q.root,'p'),brief:'child',workClass:'background',createdBy:'company'}],synthesis:{project:'outside',folder:'/outside',brief:'synthesis',workClass:'background',createdBy:'company'}},1);if(!batch.ok)throw Error('admit');f.ledger.setTodoPaused('/outside','outside test',1);
 await q.queue.pump();expect(q.runs).toHaveLength(1);expect(f.ledger.todoById(batch.children[0]!)?.status).toBe('running');expect(f.ledger.todoById(batch.synthesis)?.status).toBe('queued');
 q.runs[0]!.done({ok:true,sessionId:'batch-child',summary:'done',costUsd:0});for(let i=0;i<40&&q.finalized()<1;i++)await turn();expect(q.finalized()).toBe(1);
 expect(f.ledger.cancelDispatchBatch(batch.id,'parent',3).ok).toBe(true);await q.queue.pump();expect(q.runs).toHaveLength(1);expect(f.ledger.todoById(batch.synthesis)?.status).toBe('cancelled');expect(f.ledger.todoById(batch.children[0]!)?.status).toBe('done');
 }finally{q.cleanup();}
});

test('early controller admits canonical and host claims, holds private work until exact resource attachment',async()=>{
 const f=controllerFixture();
 const early=createQueueMainWorkspace({...f.deps,workspace:undefined,cfg:f.workspace.cfg,now:f.workspace.now});
 const c=early.claimCanonical('/early',{...clear,hostCap:4});expect(c).toHaveProperty('kind','canonical-open');
 const h=early.claimHost('/side',{hostCap:4,lane:'side',projectCap:1});expect(h).toHaveProperty('kind','host');
 expect(early.hostRuns()).toBe(2);
 expect(early.claim(f.todo(),clear,()=>clear)).toEqual({wait:'main_workspace_unavailable'});expect(f.prepares).toEqual([]);
 expect(()=>early.attachWorkspace({...f.workspace,ledger:openLedger(':memory:')})).toThrow('foreign_workspace_resources');
 early.attachWorkspace(f.workspace);expect(early.hostRuns()).toBe(2);expect(()=>early.attachWorkspace(f.workspace)).toThrow();
 expect(early.claim(f.todo(),clear,()=>clear)).toHaveProperty('placement','worktree');
});
test('resume binds the exact stable session and deduplicates a distinct new order against ledger ownership',()=>{
 const f=controllerFixture();const old={id:'stable',folder:'/p',task:'old',source:'neo' as const,chatId:1,createdAt:1};
 const s=f.registry.add(old);f.registry.setStatus(s.id,'idle');
 expect(f.controller.claimCanonical('/p',{...clear,hostCap:2},{...s})).toEqual({wait:'stale_resume_session'});
 const c=f.controller.claimCanonical('/p',{...clear,hostCap:2},s);if('wait'in c)throw Error(c.wait);
 expect(f.controller.claimCanonical('/p',{...clear,hostCap:2},s)).toHaveProperty('wait');
 const t=f.todo();f.ledger.recordOrder({...old,id:'new'});f.ledger.updateTodo(t.id,{status:'running',orderId:'new'});f.ledger.requireTodoFinalization({todoId:t.id,orderId:'new'},2);
 f.registry.setStatus(s.id,'running');expect(f.controller.bindCanonical({...c},'new',s.id)).toBe(false);
 expect(f.controller.bindCanonical(c,'new',s.id)).toBe(true);expect(f.controller.hostRuns()).toBe(1);
 expect(f.controller.releaseCanonical({...c})).toBe(false);expect(f.controller.releaseCanonical(c)).toBe(true);expect(f.controller.releaseCanonical(c)).toBe(false);
});
test('host preparation claims reserve final capacity and reject forged release or binding',()=>{
 const f=controllerFixture(),a=f.controller.claimHost('/p',{hostCap:1,lane:'side',projectCap:1});if('wait'in a)throw Error(a.wait);
 expect(f.controller.claimHost('/q',{hostCap:1,lane:'customer'})).toEqual(held('host_capacity',[expect.stringMatching(/^claim:/)],{used:1,cap:1}));
 expect(f.controller.releaseHost({...a})).toBe(false);expect(f.controller.bindHost(a,'missing')).toBe(false);
 expect(f.controller.releaseHost(a)).toBe(true);expect(f.controller.hostRuns()).toBe(0);
});

test('shared host project cap includes side plus PR preparations and bound closing ownership',()=>{
 const f=controllerFixture();const a=f.controller.claimHost('/p',{hostCap:4,lane:'side',projectCap:1});if('wait'in a)throw Error(a.wait);
 expect(f.controller.claimHost('/p',{hostCap:4,lane:'pr',projectCap:1})).toEqual(held('project_capacity',[expect.stringMatching(/^claim:/)]));
 const s=f.registry.add({id:'side',folder:'/private-side',task:'x',source:'neo',chatId:1,createdAt:1},1,{lane:{kind:'code',projectFolder:'/p'}});
 f.ledger.recordOrder(s.order);expect(f.controller.bindHost(a,s.id)).toBe(true);expect(f.controller.hostRuns()).toBe(1);
 f.registry.setStatus(s.id,'idle');expect(f.controller.claimHost('/p',{hostCap:4,lane:'pr',projectCap:1})).toEqual(held('project_capacity',['order:side']));
 f.registry.remove(s.id);expect(f.controller.recheckHost(a)).toEqual({wait:'stale_host_session'});expect(f.controller.hostRuns()).toBe(1);
 f.controller.releaseHost(a);expect(f.controller.hostRuns()).toBe(0);
});
test('canonical resume rechecks exact captured session after an await and stale release cannot free its successor',()=>{
 const f=controllerFixture(),old={id:'stable',folder:'/p',task:'x',source:'neo' as const,chatId:1,createdAt:1};
 const s=f.registry.add(old);f.registry.setStatus(s.id,'idle');const a=f.controller.claimCanonical('/p',{...clear,hostCap:4},s);if('wait'in a)throw Error(a.wait);
 f.registry.remove(s.id);const replacement=f.registry.add(old);f.registry.setStatus(replacement.id,'idle');
 expect(f.controller.recheckCanonical(a)).toEqual({wait:'stale_resume_session'});expect(f.controller.bindCanonical(a,'new',replacement.id)).toBe(false);
 f.controller.releaseCanonical(a);const b=f.controller.claimCanonical('/p',{...clear,hostCap:4},replacement);if('wait'in b)throw Error(b.wait);
 expect(f.controller.releaseCanonical(a)).toBe(false);expect(f.controller.hostRuns()).toBe(1);
});
import {REPLAY_CHAT,SUB_CHAT} from '../src/engine/chats';
test('trusted isolated replay binds actual replay provenance and occupies host without main-slot exclusivity',()=>{
 const f=controllerFixture(),a=f.controller.claimHost('/p',{hostCap:4,lane:'replay'});if('wait'in a)throw Error(a.wait);
 const bad=f.registry.add({id:'wrong',folder:'/isolated',task:'x',source:'neo',chatId:1,createdAt:1});
 expect(f.controller.bindHost(a,bad.id)).toBe(false);f.registry.remove(bad.id);
 const s=f.registry.add({id:'replay',folder:'/isolated',task:'x',source:'neo',chatId:REPLAY_CHAT,createdAt:1});
 f.ledger.recordOrder(s.order);expect(f.controller.bindHost(a,s.id)).toBe(true);expect(f.controller.hostRuns()).toBe(1);
 expect(f.controller.claim(f.todo(),clear,()=>clear)).toHaveProperty('placement','worktree');
});

test('queue canonical adoption validates actual todo association and exact captured stable session through startup',()=>{
 const f=controllerFixture();f.slots(1);
 const old={id:'stable-q',folder:'/p',task:'old',source:'neo' as const,chatId:1,createdAt:1};
 const s=f.registry.add(old);f.registry.setStatus(s.id,'idle');const t=f.todo(),c=f.claim(t);
 expect(f.controller.adopt(c,'new',s.id)).toBe(false);
 f.ledger.recordOrder({...old,id:'new'});f.ledger.updateTodo(t.id,{orderId:'new',status:'running'});f.registry.setStatus(s.id,'running');
 expect(f.controller.adopt({...c},'new',s.id)).toBe(false);expect(f.controller.adopt(c,'new',s.id)).toBe(true);
 expect(f.controller.hostRuns()).toBe(1);expect(f.controller.recheckAdopted(c,'new',s.id)).toBeUndefined();
 f.holds({draining:true});expect(f.controller.recheckAdopted(c,'new',s.id)).toEqual({wait:'engine_draining'});
 f.registry.remove(s.id);f.registry.add(old);expect(f.controller.recheckAdopted(c,'new',s.id)).toEqual({wait:'stale_workspace_claim'});
});
for (const priorState of ["idle", "active", "replaced"] as const) {
 test(`a fresh canonical todo can adopt only the replacement of its captured idle handle (${priorState})`,()=>{
  const f=controllerFixture();f.slots(1);
  const old={id:'prior',folder:'/p',task:'old',source:'neo' as const,chatId:SUB_CHAT,createdAt:1};
  const idle=f.registry.add(old);f.registry.setStatus(idle.id,'idle');
  const todo=f.todo(),claim=f.claim(todo);
  if(priorState==='active')f.registry.setStatus(idle.id,'running');
  if(priorState==='replaced'){
   f.registry.remove(idle.id);
   f.registry.setStatus(f.registry.add(old).id,'idle');
  }
  const fresh={...old,id:'fresh',task:'different task',createdAt:2};
  f.ledger.recordOrder(fresh);f.ledger.updateTodo(todo.id,{orderId:fresh.id,status:'running'});
  f.controller.launched(claim,{todoId:todo.id,orderId:fresh.id});
  if(priorState!=='idle'){
   expect(() => f.registry.add(fresh, 2, { replaceIdle: idle })).toThrow();
   expect(f.controller.adopt(claim,fresh.id,fresh.id)).toBe(false);
   return;
  }
  f.registry.add(fresh, 2, { replaceIdle: idle });
  expect(f.controller.adopt(claim,fresh.id,fresh.id)).toBe(true);
  expect(f.registry.get(idle.id)).toBeUndefined();
  expect(f.controller.recheckAdopted(claim,fresh.id,fresh.id)).toBeUndefined();
  expect(f.controller.hostRuns()).toBe(1);
 });
}
test("a fresh order cannot bind a claim after removal and independent reopening of its captured idle project", () => {
  const f = controllerFixture();
  f.slots(1);
  const old = { id: "prior", folder: "/p", task: "old", source: "neo" as const, chatId: SUB_CHAT, createdAt: 1 };
  const prior = f.registry.add(old);
  f.registry.setStatus(prior.id, "idle");
  const todo = f.todo(), claim = f.claim(todo);
  f.registry.remove(prior.id);
  const fresh = { ...old, id: "fresh", createdAt: 2 };
  f.ledger.recordOrder(fresh);
  f.ledger.updateTodo(todo.id, { orderId: fresh.id, status: "running" });
  f.registry.add(fresh);
  expect(f.controller.adopt(claim, fresh.id, fresh.id)).toBe(false);
});
test('canonical binding requires persisted exact canonical order/source and rejects arbitrary attempt ids',()=>{
 const f=controllerFixture(),order={id:'stable',folder:'/p',task:'old',source:'neo' as const,chatId:1,createdAt:1};const s=f.registry.add(order);f.registry.setStatus(s.id,'idle');
 const c=f.controller.claimCanonical('/p',{...clear,hostCap:4},s);if('wait'in c)throw Error(c.wait);f.registry.setStatus(s.id,'running');
 expect(f.controller.bindCanonical(c,'missing',s.id)).toBe(false);
 f.ledger.recordOrder({...order,id:'foreign',folder:'/q'});expect(f.controller.bindCanonical(c,'foreign',s.id)).toBe(false);
 f.ledger.recordOrder({...order,id:'customer',source:'customer'});expect(f.controller.bindCanonical(c,'customer',s.id)).toBe(false);
 f.ledger.recordOrder({...order,id:'actual'});expect(f.controller.bindCanonical(c,'actual',s.id)).toBe(true);
});
test('host binding rejects fabricated shared order ids before ownership deduplication',()=>{
 const f=controllerFixture();
 const a=f.controller.claimHost('/p',{hostCap:4,lane:'side',projectCap:1}),b=f.controller.claimHost('/q',{hostCap:4,lane:'side',projectCap:1});if('wait'in a||'wait'in b)throw Error('claim');
 const s=f.registry.add({id:'side-a',folder:'/private-a',task:'x',source:'neo',chatId:1,createdAt:1},1,{lane:{kind:'code',projectFolder:'/p'}});
 const t=f.registry.add({id:'side-b',folder:'/private-b',task:'x',source:'neo',chatId:1,createdAt:1},1,{lane:{kind:'code',projectFolder:'/q'}});
 expect(f.controller.bindHost(a,'fabricated',s.id)).toBe(false);expect(f.controller.bindHost(b,'fabricated',t.id)).toBe(false);expect(f.controller.hostRuns()).toBe(4);
 f.ledger.recordOrder(s.order);f.ledger.recordOrder(t.order);
 expect(f.controller.bindHost(a,t.order.id,s.id)).toBe(false);expect(f.controller.bindHost(a,s.order.id,t.id)).toBe(false);expect(f.controller.bindHost({...a},s.id)).toBe(false);
 expect(f.controller.bindHost(a,s.id)).toBe(true);expect(f.controller.bindHost(b,t.id)).toBe(true);expect(f.controller.hostRuns()).toBe(2);
});
test('bound host recheck excludes only its own exact Registry identity at project capacity one',()=>{
 const f=controllerFixture(),a=f.controller.claimHost('/p',{hostCap:4,lane:'side',projectCap:1});if('wait'in a)throw Error(a.wait);
 const order={id:'exact-side',folder:'/side',task:'x',source:'neo' as const,chatId:1,createdAt:1};f.ledger.recordOrder(order);const s=f.registry.add(order,1,{lane:{kind:'code',projectFolder:'/p'}});
 expect(f.controller.bindHost(a,order.id,s.id)).toBe(true);expect(f.controller.recheckHost(a)).toBeUndefined();
 const second=f.registry.add({...order,id:'other-side'},1,{lane:{kind:'pr',projectFolder:'/p'}});expect(f.controller.recheckHost(a)).toEqual(held('project_capacity',['order:other-side']));
 f.registry.remove(second.id);expect(f.controller.recheckHost(a)).toBeUndefined();
 const c=f.controller.claimHost('/p',{hostCap:4,lane:'pr',projectCap:2});if('wait'in c)throw Error(c.wait);expect(f.controller.recheckHost(a)).toEqual(held('project_capacity',[expect.stringMatching(/^claim:/)]));f.controller.releaseHost(c);
 const duplicate=f.controller.claimHost('/p',{hostCap:4,lane:'side',projectCap:2});if('wait'in duplicate)throw Error(duplicate.wait);
 expect(f.controller.bindHost(duplicate,order.id,s.id)).toBe(false);f.controller.releaseHost(duplicate);expect(f.controller.recheckHost(a)).toBeUndefined();
});
test('host binding validates persisted identity and actual side/customer/PR/replay provenance before deduplication',()=>{
 for(const lane of ['side','customer','pr','replay'] as const){
  const f=controllerFixture(),claim=f.controller.claimHost('/p',{hostCap:4,lane,projectCap:1});if('wait'in claim)throw Error(claim.wait);
  const order={id:`host-${lane}`,folder:'/isolated',task:'actual',source:'neo' as const,chatId:lane==='replay'?REPLAY_CHAT:1,createdAt:1};
  const session=f.registry.add(order,1,lane==='replay'?undefined:{lane:{kind:lane==='pr'?'pr':'code',projectFolder:'/p',...(lane==='customer'?{customer:true as const}:{})}});
  expect(f.controller.bindHost(claim,order.id,session.id)).toBe(false);
  f.ledger.recordOrder({...order,folder:'/different'});expect(f.controller.bindHost(claim,order.id,session.id)).toBe(false);
  // A separate real ledger/session pair proves the valid path; persisted identity is immutable.
  const g=controllerFixture(),valid=g.controller.claimHost('/p',{hostCap:4,lane,projectCap:1});if('wait'in valid)throw Error(valid.wait);
  g.ledger.recordOrder(order);const actual=g.registry.add(order,1,lane==='replay'?undefined:{lane:{kind:lane==='pr'?'pr':'code',projectFolder:'/p',...(lane==='customer'?{customer:true as const}:{})}});
  expect(g.controller.bindHost(valid,order.id,actual.id)).toBe(true);expect(g.controller.recheckHost(valid)).toBeUndefined();expect(g.controller.hostRuns()).toBe(1);
  expect(g.controller.bindHost({...valid},order.id,actual.id)).toBe(false);
 }
 const f=controllerFixture(),pr=f.controller.claimHost('/p',{hostCap:4,lane:'pr'});if('wait'in pr)throw Error(pr.wait);
 const order={id:'side-only',folder:'/isolated',task:'x',source:'neo' as const,chatId:1,createdAt:1};f.ledger.recordOrder(order);f.registry.add(order,1,{lane:{kind:'code',projectFolder:'/p'}});expect(f.controller.bindHost(pr,order.id)).toBe(false);
 const customer=f.controller.claimHost('/p',{hostCap:4,lane:'customer'});if('wait'in customer)throw Error(customer.wait);expect(f.controller.bindHost(customer,order.id)).toBe(false);
});

// ---- Plan v2 Q.4 (ADR-0120): best of N through the real queue, real admission and two W8 worktrees ----
import {DEFAULT_BEST_OF_N} from '../src/engine/best-of-n';
import type {BestOfNQueueSeam} from '../src/engine/best-of-n-queue';
import {applyPlanAction,DEFAULT_PLANS_CFG,exactPlanHash,recordPlanReview,reviewHash} from '../src/engine/plans';
const bestOfPlanPath='docs/superpowers/plans/fixture.md';
async function approveFixturePlan(f:ReturnType<typeof controllerFixture>,q:ReturnType<typeof queueFixture>,title:string, options:{
 checkoutText?:(text:string,todoId:number)=>string;
 afterPrepare?:(source:string,todoId:number)=>void;
 expectAccepted?:boolean;
}={}){
 const folder=join(q.root,'p'),source=join(folder,bestOfPlanPath),content=`# ${title}\n- [ ] Make and verify the change.\n`;
 mkdirSync(join(source,'..'),{recursive:true});writeFileSync(source,content);
 const plan=f.ledger.upsertPlan({project:'p',folder,path:bestOfPlanPath,title,source:'neo',status:'sent',gate:'approval',version:1,
  sha256:reviewHash(content),sentSha256:reviewHash(content),exactSha256:exactPlanHash(content),stepsTotal:1,stepsDone:0});
 recordPlanReview(f.ledger,plan,content);
 const previousPrepare=f.workspace.checkout.prepare;
 f.workspace.checkout.prepare=async workspace=>{
  const result=await previousPrepare(workspace);
  if(result.kind==='ready'){
   const copy=join(workspace.path,bestOfPlanPath),text=readFileSync(source,'utf8');
   mkdirSync(join(copy,'..'),{recursive:true});writeFileSync(copy,options.checkoutText?.(text,workspace.currentTodoId)??text);
   options.afterPrepare?.(source,workspace.currentTodoId);
  }
  return result;
 };
 const approved=await applyPlanAction({ledger:f.ledger,cfg:DEFAULT_PLANS_CFG,todo:q.queue,registry:f.registry},plan.id,'approve',plan.version,{by:{via:'web'}});
 expect(approved.ok).toBe(options.expectAccepted??true);
 return plan;
}
const riskyBig=():BestOfNQueueSeam['facts']=>()=>({size:'big',verifyMode:'enforce',riskHits:['auth'],pace:{ok:true,reason:'on pace'},configuredSlots:2});
function landingCheckout(f:ReturnType<typeof controllerFixture>){
 const imports:number[]=[],discards:number[]=[];
 f.workspace.checkout.inspect=async w=>({kind:'ready',headSha:w.baseSha,dirty:false});
 f.workspace.checkout.importResult=async(attempt,head)=>{imports.push(attempt.todoId);
  if(!f.ledger.beginWorkspaceImport(attempt,null,head,20)||!f.ledger.completeWorkspaceImport(attempt,head,21))return {ok:false,reason:'ledger'};return {ok:true,headSha:head};};
 f.workspace.checkout.remove=async(_w,_head,settle)=>settle('released')?{kind:'removed'}:{kind:'unavailable'};
 f.workspace.checkout.discard=async(w,settle)=>{discards.push(w.currentTodoId);return settle('released')?{kind:'removed'}:{kind:'unavailable'};};
 // What each attempt's settlement was told. Only an outcome with verified true may import (W8, settleMainWorkspace).
 const outcomes:Array<[number,import('../src/engine/main-workspace').MainWorkspaceOutcome]>=[];
 const fin=f.controller.finalized;f.controller.finalized=async(a,r,o)=>{outcomes.push([a.todoId,o]);return fin(a,r,o);};
 return {imports,discards,outcomes};
}
/** Neo's check, faked at the ledger: the order's recorded outcome says `verdict`, with a stored verification. */
function checkSays(f:ReturnType<typeof controllerFixture>,verdicts:Map<string,'ready'|'failed'>){
 const record=f.ledger.recordOutcome.bind(f.ledger);
 f.ledger.recordOutcome=(orderId,status,summary,at)=>{record(orderId,status,summary,at);const v=verdicts.get(orderId);if(!v)return;
  const t=f.ledger.todoByOrder(orderId)!;
  const id=f.ledger.recordVerification({orderId,folder:t.folder,project:t.project,todoId:t.id,trigger:'settle',workKind:'feature',required:['review'],headSha:'a'.repeat(40),envId:'e',result:v==='ready'?'pass':'fail',reason:'fixture',evidence:[],findings:[],startedAt:1,endedAt:2});
  f.ledger.setOrderEnd(orderId,{verdict:v,verificationId:id});};
}
const settled=async(q:{finalized():number},n:number)=>{for(let i=0;i<80&&q.finalized()<n;i++)await turn();};

test('Q.4: an eligible order runs two attempts in two worktrees; the verified sibling lands alone, attempt 1 is discarded and removed',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
 try{installFixtureRuntime(f,q);const land=landingCheckout(f),verdicts=new Map<string,'ready'|'failed'>();checkSays(f,verdicts);
 const plan=await approveFixturePlan(f,q,'change the login check');
 for(let i=0;i<40&&q.runs.length<2;i++)await turn();
 expect(q.runs).toHaveLength(2);
 const [one,two]=q.runs.map(r=>f.ledger.todoByOrder(r.orderId)!);
 expect(two!.bestOf).toBe(one!.id);expect(one!.bestOf).toBeUndefined();expect(one!.workClass).toBe('interactive');expect(two!.workClass).toBe('background');expect(two!.brief).toBe(one!.brief);
 expect(one!.planId).toBe(plan.id);expect(two!.planId).toBeUndefined();expect(f.ledger.planById(plan.id)?.todoId).toBe(one!.id);
 const running=f.ledger.listMainWorkspaces({states:['running']});
 expect(running).toHaveLength(2);expect(new Set(running.map(w=>w.path)).size).toBe(2); // never two attempts in one folder
 expect(f.ledger.listEvents({kind:'todo_best_of_n_fork',limit:10})).toHaveLength(1);
 verdicts.set(q.runs[0]!.orderId,'failed');verdicts.set(q.runs[1]!.orderId,'ready');
 q.runs[0]!.done({ok:true,sessionId:'attempt-one',summary:'one done',costUsd:0});
 for(let i=0;i<20;i++)await turn();
 // Attempt 1 ended, but nothing is finished or settled before its sibling ends.
 expect(f.ledger.todoById(one!.id)?.status).toBe('running');expect(land.imports).toEqual([]);expect(land.discards).toEqual([]);
 q.runs[1]!.done({ok:true,sessionId:'attempt-two',summary:'two done',costUsd:0});
 await settled(q,2);
 // Exactly one attempt is settled as verified (the one W8 may import); the other is discarded and removed, never imported.
 expect(land.outcomes).toEqual([[two!.id,{success:true,verified:true,headSha:'a'.repeat(40)}],[one!.id,{success:false,verified:false,discard:true}]]);
 expect(land.discards).toEqual([one!.id]);expect(land.imports).not.toContain(one!.id);
 expect(f.ledger.mainWorkspaceForTodo(one!.id)).toMatchObject({state:'released'});expect(f.ledger.mainWorkspaceForTodo(one!.id)?.importedSha).toBeUndefined();
 // The fixture runtime has no private verification consumer (finalization 'not_required'), so W8 keeps the kept
 // attempt retained here instead of importing it; with Neo's check composed the same outcome imports (main-workspace.test).
 expect(f.ledger.mainWorkspaceForTodo(two!.id)?.state).toBe('retained');
 expect(f.ledger.todoById(two!.id)).toMatchObject({status:'done'});expect(f.ledger.todoById(two!.id)?.bestOf).toBeUndefined();
 expect(f.ledger.todoById(one!.id)?.status).toBe('cancelled');expect(f.ledger.todoById(one!.id)?.result).toContain(`attempt 2 (#${two!.id}) was kept`);
 const picked=f.ledger.listEvents({kind:'todo_best_of_n_picked',limit:10});expect(picked).toHaveLength(1);expect(picked[0]!.data).toMatchObject({id:one!.id,winner:two!.id,attempt:2,reason:'only attempt 2 was verified'});
 expect(f.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{q.cleanup();}
});

test('Q.4: two verified attempts: attempt 1 kept on a full tie, it lands, the sibling is discarded',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
 try{installFixtureRuntime(f,q);const land=landingCheckout(f),verdicts=new Map<string,'ready'|'failed'>();checkSays(f,verdicts);
 await approveFixturePlan(f,q,'move money');
 for(let i=0;i<40&&q.runs.length<2;i++)await turn();expect(q.runs).toHaveLength(2);
 const [one,two]=q.runs.map(r=>f.ledger.todoByOrder(r.orderId)!);
 for(const r of q.runs)verdicts.set(r.orderId,'ready');
 q.runs[1]!.done({ok:true,sessionId:'b',summary:'b',costUsd:0});q.runs[0]!.done({ok:true,sessionId:'a',summary:'a',costUsd:0});
 await settled(q,2);
 expect(land.outcomes.map(([id,o])=>[id,o.verified,o.discard??false])).toEqual([[one!.id,true,false],[two!.id,false,true]]);
 expect(land.discards).toEqual([two!.id]);expect(f.ledger.mainWorkspaceForTodo(two!.id)?.state).toBe('released');
 expect(f.ledger.todoById(one!.id)?.status).toBe('done');expect(f.ledger.todoById(two!.id)?.status).toBe('cancelled');
 }finally{q.cleanup();}
});

test('Q.4: the seam measures each attempt\'s changed lines before the pick; a failed measure is absent, never 0',async()=>{
 const measured:number[]=[];
 const changedLines=async(w:import('../src/engine/main-workspace-types').MainWorkspace)=>{measured.push(w.currentTodoId);if(measured.length===1)return 12;throw Error('numstat failed');};
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig(),changedLines})});
 try{installFixtureRuntime(f,q);landingCheckout(f);const verdicts=new Map<string,'ready'|'failed'>();checkSays(f,verdicts);
 await approveFixturePlan(f,q,'move money');
 for(let i=0;i<40&&q.runs.length<2;i++)await turn();expect(q.runs).toHaveLength(2);
 const [one,two]=q.runs.map(r=>f.ledger.todoByOrder(r.orderId)!);
 for(const r of q.runs)verdicts.set(r.orderId,'ready');
 q.runs[0]!.done({ok:true,sessionId:'a',summary:'a',costUsd:0});for(let i=0;i<20;i++)await turn();
 q.runs[1]!.done({ok:true,sessionId:'b',summary:'b',costUsd:0});
 await settled(q,2);
 expect(measured.sort()).toEqual([one!.id,two!.id].sort());
 const facts=f.ledger.listEvents({kind:'todo_best_of_n_picked',limit:10})[0]!.data!.facts as Array<{attempt:number;changedLines?:number}>;
 const byAttempt=new Map(facts.map(x=>[x.attempt,x]));
 expect(byAttempt.get(1)?.changedLines).toBe(12);expect('changedLines' in byAttempt.get(2)!).toBe(false);
 }finally{q.cleanup();}
});

test('Q.4: off (absent seam, or enabled false) is the same single run: no sibling, no best-of-N event, same rows',async()=>{
 const shape=async(extra:Partial<import('../src/engine/todo-queue').TodoQueueDeps>)=>{
  const f=controllerFixture(),q=queueFixture(f,()=>{},extra);
  try{installFixtureRuntime(f,q);landingCheckout(f);
  let reads=0;const seam=extra.bestOfN;if(seam)extra.bestOfN=()=>{reads++;return seam();};
  await approveFixturePlan(f,q,'change the login check');
  for(let i=0;i<20;i++)await turn();
  const runs=q.runs.length;q.runs[0]?.done({ok:true,sessionId:'only',summary:'done',costUsd:0});await settled(q,1);
  const strip=(r:any)=>{const {createdAt,startedAt,endedAt,orderId,folder,...rest}=r;return rest;};
  return {runs,reads,todos:f.ledger.listTodos({}).map(strip),events:f.ledger.listEvents({limit:1000}).map(e=>e.kind).filter(k=>k.startsWith('todo_')).sort(),
   workspaces:f.ledger.listMainWorkspaces({states:['reserved','running','finalizing','retained','released','quarantined']}).map(w=>w.state)};
  }finally{q.cleanup();}
 };
 const absent=await shape({}),off=await shape({bestOfN:()=>({cfg:DEFAULT_BEST_OF_N,facts:()=>{throw Error('read while off');}})});
 expect(absent.runs).toBe(1);expect(off.runs).toBe(1);
 const {reads:_a,...a}=absent,{reads:_o,...o}=off;expect(o).toEqual(a);
 expect(a.events.some(k=>k.includes('best_of_n'))).toBe(false);
});

test('Q.4: on but not eligible (or W8 cannot place two) runs once and says why in one event',async()=>{
 for(const [facts,why] of [[()=>({size:'standard',verifyMode:'enforce',riskHits:['auth'],pace:{ok:true,reason:'x'},configuredSlots:2}),'not a big order'],
   [()=>({size:'big',verifyMode:'enforce',riskHits:['auth'],pace:{ok:false,reason:'behind'},configuredSlots:2}),'not on pace: behind'],
   [()=>({size:'big',verifyMode:'enforce',riskHits:['auth'],pace:undefined,configuredSlots:2}),'the weekly pace is unknown']] as const){
  const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:facts as never})});
  try{installFixtureRuntime(f,q);
  await approveFixturePlan(f,q,'x');for(let i=0;i<20;i++)await turn();
  expect(q.runs).toHaveLength(1);expect(f.ledger.listTodos({}).some(t=>t.bestOf!==undefined)).toBe(false);
  expect(f.ledger.listEvents({kind:'todo_best_of_n_once',limit:10})[0]?.data?.reason).toBe(why);
  }finally{q.cleanup();}
 }
 // W8 has one slot left: the sibling claim waits, its row is cancelled, the order runs once.
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
 try{installFixtureRuntime(f,q);f.hostCap(1);
 await approveFixturePlan(f,q,'x');for(let i=0;i<20;i++)await turn();
 expect(q.runs).toHaveLength(1);const sib=f.ledger.listTodos({}).find(t=>t.bestOf!==undefined);expect(sib?.status).toBe('cancelled');
 expect(String(f.ledger.listEvents({kind:'todo_best_of_n_once',limit:10})[0]?.data?.reason)).toContain('W8 cannot place 2 worktrees');
 }finally{q.cleanup();}
});

test('Q.4: a sibling row found without its group (after a restart) is cancelled, never run alone',async()=>{
 const f=controllerFixture(),q=queueFixture(f);try{installFixtureRuntime(f,q);
 const folder=join(q.root,'p');const t=f.ledger.addTodo({project:'p',folder,brief:'x',workClass:'background',createdBy:'company',size:'big'},1);
 f.ledger.updateTodo(t.id,{status:'cancelled'});
 const sib=f.ledger.addTodo({project:'p',folder,brief:'x',workClass:'background',createdBy:'company',size:'big',bestOf:t.id},2);
 await q.queue.pump();for(let i=0;i<10;i++)await turn();
 expect(q.runs).toHaveLength(0);expect(f.ledger.todoById(sib.id)?.status).toBe('cancelled');
 expect(f.ledger.listEvents({kind:'todo_best_of_n_orphan',limit:10})).toHaveLength(1);
 }finally{q.cleanup();}
});

test('Q.4: no approved plan, or a goal todo, runs once',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
 try{installFixtureRuntime(f,q);
 await q.queue.submit({project:'p',brief:'x',workClass:'background',size:'big'},q.deps,1);for(let i=0;i<20;i++)await turn();
 expect(q.runs).toHaveLength(1);expect(f.ledger.listEvents({kind:'todo_best_of_n_once',limit:10})[0]?.data?.reason).toBe('not the execution todo of an approved plan');
 }finally{q.cleanup();}
});

test('Q.4: a hold that arrives while the siblings prepare is read again: no attempt starts, nothing stays claimed',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
 try{installFixtureRuntime(f,q);
 const prep=f.workspace.checkout.prepare;let calls=0;f.workspace.checkout.prepare=async w=>{const r=await prep(w);if(++calls===2)q.queue.pause('p');return r;};
 await approveFixturePlan(f,q,'x');for(let i=0;i<20;i++)await turn();
 expect(q.runs).toHaveLength(0);
 const [t,sib]=f.ledger.listTodos({}).sort((a,b)=>a.id-b.id);
 expect(t!.status).toBe('queued');expect(sib!.bestOf).toBe(t!.id);expect(sib!.status).toBe('cancelled');
 expect(f.controller.preparing(t!.id)).toBe(false);expect(f.controller.preparing(sib!.id)).toBe(false);
 }finally{q.cleanup();}
});

for(const change of ['private checkout bytes','canonical approval during sibling preparation'] as const) {
 test(`Q.4: changed ${change} cannot start an attempt`,async()=>{
  const f=controllerFixture(),q=queueFixture(f,()=>{},{bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()})});
  try{
   installFixtureRuntime(f,q);
   let prepared=0;
   await approveFixturePlan(f,q,'Review the exact plan',{
    ...(change==='private checkout bytes' ? {checkoutText:(text:string)=>text+'\nUnreviewed local edit.\n'} : {
     expectAccepted:false,
     afterPrepare:(source:string)=>{if(++prepared===2)writeFileSync(source,readFileSync(source,'utf8')+'\nUnreviewed canonical edit.\n');},
    }),
   });
   await waitForObservation('plan boundary settles the refused group or launches an attempt',()=>{
    const root=f.ledger.listTodos({}).find(t=>t.bestOf===undefined);
    const refused=root?.status==='cancelled'||root?.status==='failed';
    const liveCheckouts=f.ledger.listMainWorkspaces({states:['reserved','running']});
    return q.runs.length>0 || refused&&liveCheckouts.length===0;
   });
   if(change==='canonical approval during sibling preparation')expect(prepared).toBe(2);
   expect(q.runs).toHaveLength(0);
   expect(f.ledger.listMainWorkspaces({states:['reserved','running']})).toHaveLength(0);
   for(const todo of f.ledger.listTodos({}))expect(f.controller.preparing(todo.id)).toBe(false);
  }finally{q.cleanup();}
 });
}

test('Q.4: a refused sibling cannot win when the root exceeds the group wait',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{
  bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true,siblingWaitMs:40},facts:riskyBig()}),
 });
 try{
  installFixtureRuntime(f,q);
  const land=landingCheckout(f);
  const plan=await approveFixturePlan(f,q,'Review the exact plan',{
   checkoutText:(text,todoId)=>f.ledger.todoById(todoId)?.bestOf===undefined?text:text+'\nUnreviewed sibling bytes.\n',
  });
  await waitForObservation('best of N picks after the root times out',()=>f.ledger.listEvents({kind:'todo_best_of_n_picked',limit:1}).length===1);
  expect(q.runs).toHaveLength(1);
  const root=f.ledger.todoByOrder(q.runs[0]!.orderId)!;
  const picked=f.ledger.listEvents({kind:'todo_best_of_n_picked',limit:1})[0]!;
  expect(picked.data).toMatchObject({winner:root.id,attempt:1,facts:[
   expect.objectContaining({attempt:1,ended:'aborted'}),
   expect.objectContaining({attempt:2,ended:'crashed'}),
  ]});
  q.runs[0]!.done({ok:false,sessionId:'root',summary:'root stopped after the group wait',costUsd:0});
  await settled(q,2);
  const replacement=f.ledger.planById(plan.id);
  expect(replacement).toMatchObject({status:'draft',source:'external'});
  expect(replacement?.version).toBeGreaterThan(plan.version);
  expect(replacement?.todoId).toBeUndefined();
  expect(land.imports).toEqual([]);
 }finally{q.cleanup();}
});

test('Q.4: a real root worker failure keeps normal failure handling when a sibling is refused',async()=>{
 const f=controllerFixture(),q=queueFixture(f,()=>{},{
  bestOfN:()=>({cfg:{...DEFAULT_BEST_OF_N,enabled:true},facts:riskyBig()}),
 });
 try{
  installFixtureRuntime(f,q);
  const plan=await approveFixturePlan(f,q,'Review the exact plan',{
   checkoutText:(text,todoId)=>f.ledger.todoById(todoId)?.bestOf===undefined?text:text+'\nUnreviewed sibling bytes.\n',
  });
  await waitForObservation('the authorized root starts',()=>q.runs.length===1);
  const root=f.ledger.todoByOrder(q.runs[0]!.orderId)!;
  q.runs[0]!.done({ok:false,sessionId:'root',summary:'root worker reported a failure',costUsd:0});
  await settled(q,2);
  expect(f.ledger.todoById(root.id)).toMatchObject({status:'failed',result:expect.stringContaining('root worker reported a failure')});
  expect(f.ledger.planById(plan.id)).toMatchObject({status:'executing',version:plan.version,todoId:root.id});
 }finally{q.cleanup();}
});

test('a todo that first ran as a side lane (order in a neo-lanes worktree) and was moved to the main lane is not unsupported', () => {
  const l = openLedger(':memory:');
  const t = l.addTodo({project:'p',folder:'/p',brief:'x',workClass:'background',createdBy:'company'},1);
  l.recordOrder({id:'side',folder:'/tmp/neo-lanes/p-side-1',task:'x',source:'neo',chatId:1,createdAt:2});
  l.updateTodo(t.id,{status:'queued',orderId:'side',startedAt:2});
  expect(l.mainTodoOrigin(t.id)).toBe('canonical');
  const u = l.addTodo({project:'p',folder:'/p',brief:'y',workClass:'background',createdBy:'company'},1);
  l.recordOrder({id:'other',folder:'/elsewhere',task:'y',source:'neo',chatId:1,createdAt:2});
  l.updateTodo(u.id,{status:'queued',orderId:'other',startedAt:2});
  expect(l.mainTodoOrigin(u.id)).toBe('unknown');
});

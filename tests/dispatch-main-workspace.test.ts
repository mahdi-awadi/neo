import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {dispatchToProject,CUSTOMER_CHAT,type DispatchDeps} from '../src/engine/dispatch';
import {createRegistry} from '../src/engine/registry';
import {openLedger} from '../src/engine/ledger';
import {createMeter} from '../src/engine/budget';
import {openTrustStore} from '../src/engine/trust';
import type {PreparedMainWorkspace} from '../src/engine/main-workspace';
const SHA='a'.repeat(40);
function emitLaunch(handlers:any,deps:any,sdkSessionId:string){
 const big=deps.orderSize==='big'&&deps.contextTokens===1000000;
 handlers.onEvent?.('worker_context_launch',{sdkSessionId,provider:deps.provider??'subscription',model:deps.model,effort:deps.effort,orderSize:big?'big':'ordinary',contextTokens:big?1000000:200000});
}

function fixture(){
 const root=mkdtempSync('/tmp/neo-private-dispatch-'),canonical=join(root,'project');mkdirSync(canonical);
 const ledger=openLedger(':memory:');const todo=ledger.addTodo({project:'project',folder:canonical,brief:'work',workClass:'background',createdBy:'company'},1);
 const row=ledger.reserveMainWorkspace({rootTodoId:todo.id,currentTodoId:todo.id,projectFolder:canonical,path:join(root,'private'),branch:`neo/todo-${todo.id}`,baseBranch:'dev',baseSha:SHA,ports:[40000],namespace:`neo-todo-${todo.id}`,at:1,projectCapacity:2,hostCapacity:4,activeProjectRuns:0,activeHostRuns:0});
 if('refused' in row)throw Error(row.refused);
 const prepared:PreparedMainWorkspace={...row,sdkCwd:join(root,'sdk'),scratch:join(root,'scratch')};
 const deps:DispatchDeps={ledger,registry:createRegistry(),meter:createMeter({windowBudgetUsd:100,reservePct:0.2}),trust:openTrustStore(':memory:'),reply:()=>{},askApproval:async()=> 'deny'};
 return {root,canonical,todo,prepared,deps,cleanup:()=>{rmSync(root,{recursive:true,force:true});}};
}
test('a prepared private workspace refuses before acceptance without the actual runtime producer',async()=>{
 const f=fixture();try{let launches=0,starts=0;let refused:string|undefined;
 const result=await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,hooks:{onLaunched:()=>{launches++;},onRefused:r=>{refused=r;},onFinalized:()=>{}},start:(()=>{starts++;throw Error('SDK must not start');}) as never});
 expect(result).toContain('Not started');expect(refused).toBe('main_workspace_runtime');expect(launches).toBe(0);expect(starts).toBe(0);expect(f.deps.ledger.listRecent(20)).toHaveLength(0);expect(f.deps.registry.list()).toHaveLength(0);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('reserved');
 }finally{f.cleanup();}
});
import {makeMainWorkspaceRuntime,type MainWorkspaceRuntimeDeps,type MainWorkspaceRuntimeInput} from '../src/engine/main-workspace-runtime';
import {createWorkspaceOperationLock,runUnderLease} from '../src/engine/main-workspace-resources';
import {DEFAULT_PLANS_CFG} from '../src/engine/plans';
import {DEFAULT_VERIFY_CFG} from '../src/engine/verify-cfg';
import {compileSizeRules,DEFAULT_SIZES_CFG} from '../src/engine/order-size';
import {DEFAULT_INSTRUCTION_FILES_CFG} from '../src/engine/instruction-files';
import {realpathSync,existsSync,writeFileSync} from 'node:fs';
import type {Order} from '../src/types';
import {assertSdkStartAllowed,type RunResult} from '../src/engine/session-runner';
function runtimeProducer(f:ReturnType<typeof fixture>,before?:()=>void,configure?:(deps:MainWorkspaceRuntimeDeps)=>void,configureInput?:(input:MainWorkspaceRuntimeInput)=>void){
 let made:Awaited<ReturnType<typeof makeMainWorkspaceRuntime>>|undefined,calls=0;
 const lock=createWorkspaceOperationLock();
 for(const p of [f.prepared.path,f.prepared.sdkCwd,f.prepared.scratch,join(f.root,'transport')])mkdirSync(p,{recursive:true,mode:0o700});
 f.deps.mainWorkspaceRuntime={assertVerificationSource:async()=>{throw Error('verification not configured');},create:async request=>{
  calls++;before?.();const workspace=f.deps.ledger.mainWorkspaceForTodo(f.todo.id)!;
  const input:MainWorkspaceRuntimeInput={workspace,leadOrder:request.order,canonicalFolder:f.canonical,sdkCwd:f.prepared.sdkCwd,scratchRoot:f.prepared.scratch,canonicalRepoKey:join(f.canonical,'.git'),cfg:{parallel:{tools:{}}} as any,verifyCfg:DEFAULT_VERIFY_CFG,
   rules:compileSizeRules(DEFAULT_SIZES_CFG,f.prepared.path,[]),frozen:{kind:'none',why:'no_checks',detail:'no checks'},instructionGuard:{mode:'deny',cfg:DEFAULT_INSTRUCTION_FILES_CFG} as any,instructionMemoryDir:false,instructionNames:['CLAUDE.md'],instructionDirectories:[],evidenceInboxes:[],trustedOverlays:[],
   executor:{endpoint:{uri:'unix:///engine/docker.sock',socket:'/engine/docker.sock'} as any,dockerBinary:'/usr/bin/docker',dockerConfigDir:'/engine/config',projectFolder:f.canonical,ownedRoot:f.root,checkout:f.prepared.path,scratch:f.prepared.scratch,image:'registry.example/neo/workspace@sha256:'+'b'.repeat(64),resources:{memoryMb:512,cpus:1,pids:64,tmpMb:128},attempt:{...request.prepared,expectedOrderId:request.order.id},revision:SHA,ports:[...workspace.ports],maxBundleBytes:1024,maxOutputChars:8192,controlTimeoutMs:1000}};
  configureInput?.(input);
  const deps:MainWorkspaceRuntimeDeps={ledger:f.deps.ledger,lock,makeWatches:request.makeWatches,
   executorDeps:{pathFacts:async()=>{throw Error('host private Git forbidden');},lifetime:async(op,lease)=>{
    const paths=['plan.md','src.ts'].filter(p=>existsSync(join(f.prepared.path,p)));
    let stdout='';
    if(op.kind==='git'){
      const request=op.request;
      if(request.kind==='head')stdout=SHA+'\n';
      else if(request.kind==='fileInventory')stdout=paths.map(p=>p+'\0').join('');
      else if(request.kind==='dirty')stdout=paths.map(p=>'?? '+p+'\0').join('');
      else if(request.kind==='facts')stdout=`/workspace\0${SHA}\0aaaaaaa initial\0${paths.map(p=>'?? '+p+'\0').join('')}\0${'1'}\0${(request.paths??[]).map(p=>p+'\0'+(existsSync(join(f.prepared.path,p))?SHA:'missing')+'\0').join('')}`;
    }
    const work=(l:any)=>runUnderLease(lock,f.todo.id,l,async()=>({ok:true as const,value:{containerId:'owned',image:'image',exit:0,stdout,stderr:'',timedOut:false,truncated:false,durationMs:0}}));return lease?work(lease):lock.withLease(f.todo.id,work);}},
   writePatch:async()=>{throw Error('not requested');},isPlanPath:p=>p==='plan.md',approveInstruction:async()=>false,
   fetchPolicy:{assertAllowed:()=>{},authorize:async()=>{}},fetchTransport:{executable:realpathSync('/usr/bin/curl'),cwd:join(f.root,'transport'),scratchDirectory:join(f.root,'transport'),privateRoots:[f.prepared.path,f.canonical],env:{}},
   security:{neutralRoot:join(f.root,'transport'),scanPath:'/trusted/scan.sh',kitIdentity:'kit',trustedPath:'/usr/bin:/bin',endpoint:input.executor.endpoint,policy:{policyHash:'policy',files:[]}},materializeStagedTree:async()=>{throw Error('not requested');},handoff:{store:{write:async()=>{}} as any,clearContinuity:()=>{}},helpers:{admit:async()=>false,prepare:async()=>{throw Error('not admitted');},register:()=>()=>{},ledger:{} as any,workClass:'background'},searchBinary:'/usr/bin/rg'};
  configure?.(deps);made=await makeMainWorkspaceRuntime(input,deps);return made;
 }};
 return {runtime:()=>made,calls:()=>calls};
}
test('real runtime uses private SDK folder, canonical ledger and exact sealed dependencies after durable launch binding',async()=>{
 const f=fixture();try{
 let launched=false,seen:Order|undefined;let resolveFinal!:()=>void;const final=new Promise<void>(r=>resolveFinal=r);
 const p=runtimeProducer(f,()=>{expect(launched).toBe(true);const pending=f.deps.ledger.listPendingTodoFinalizations(10);expect(pending).toHaveLength(1);expect(f.deps.ledger.todoById(f.todo.id)?.orderId).toBe(pending[0]!.orderId);});
 const start=((order:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,'private-sdk');seen={...order};expect(deps).toBe(p.runtime()!.runDeps);expect(Object.keys((deps as any).mcpServers)).toEqual(['neo_workspace']);expect((deps as any).tools).toEqual([]);return {followUp(){},queued:()=>0,interrupt:async()=>{},close(){},done:Promise.resolve<RunResult>({ok:true,summary:'done',sessionId:'private-sdk',costUsd:0})};}) as never;
 const result=await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start,hooks:{onLaunched:id=>{launched=true;f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id});},onEnd:end=>{expect(end.attempt?.todoId).toBe(f.todo.id);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('finalizing');expect(p.runtime()!.commitFinishGit.head(f.prepared.path)).toBe(SHA);},onFinalized:(attempt,result)=>{expect(result).toBe('not_required');expect(f.deps.ledger.readTodoAttemptFinalization(attempt)).toBe('not_required');resolveFinal();}}});
 expect(result).toContain('dispatched');await final;expect(p.calls()).toBe(1);expect(seen?.folder).toBe(f.prepared.path);expect(f.deps.ledger.listRecent(1)[0]!.folder).toBe(f.canonical);expect(f.deps.ledger.orderFacts(seen!.id).baseSha).toBe(SHA);expect(f.deps.ledger.orderFacts(seen!.id).headSha).toBe(SHA);
 }finally{f.cleanup();}
});
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}

test('private SDK start checks bind the owned checkout and read its bytes again at provider start', async () => {
  const f = fixture();
  const final = deferred<void>();
  const reviewed = '# Reviewed private plan\n';
  const observations: Array<string | undefined> = [];
  let started = false;
  let failure: string | undefined;
  let checkScope = false;
  const producer = runtimeProducer(f);
  const planPath = join(f.prepared.path, 'plan.md');
  writeFileSync(join(f.canonical, 'plan.md'), '# Different canonical plan\n');
  writeFileSync(planPath, reviewed);
  try {
    await dispatchToProject('project', 'work', f.deps, 1, {
      root: f.root, todoId: f.todo.id, mainWorkspace: f.prepared,
      hooks: {
        onLaunched() {},
        beforeSdkStart: (orderId, readPlan, workspace) => {
          checkScope = f.deps.ledger.todoById(f.todo.id)?.orderId === orderId &&
            workspace?.rootTodoId === f.prepared.rootTodoId &&
            workspace.currentTodoId === f.todo.id && workspace.generation === f.prepared.generation;
          const text = readPlan?.('plan.md', 1024);
          observations.push(text);
          return text === reviewed ? undefined : { reason: 'plan_version_changed', text: 'Review the current plan.' };
        },
        onEnd: end => { failure = end.failure; },
        onFinalized: () => { final.resolve(); },
      },
      start: (_order, _handlers, deps) => {
        writeFileSync(planPath, '# Changed after dispatch validation\n');
        assertSdkStartAllowed(deps?.beforeSdkStart);
        started = true;
        throw Error('The private SDK should not start');
      },
    });
    await final.promise;
    expect(producer.calls()).toBe(1);
    expect(checkScope).toBe(true);
    expect(observations).toEqual([reviewed, '# Changed after dispatch validation\n']);
    expect(failure).toBe('plan_version_changed');
    expect(started).toBe(false);
  } finally { f.cleanup(); }
});

for(const failureAt of ['factory','SDK'] as const)test(`${failureAt} failure after binding drains and finalizes its exact attempt`,async()=>{
 const f=fixture();try{const p=runtimeProducer(f);if(failureAt==='factory')f.deps.mainWorkspaceRuntime!.create=async()=>{throw Error('factory failed');};
 const final=deferred<void>();const ends:any[]=[],finals:any[]=[];
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:(()=>{throw Error('SDK failed');}) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:end=>{ends.push(end);},onFinalized:(attempt,result)=>{finals.push({attempt,result});final.resolve();}}});
 await final.promise;expect(ends).toHaveLength(1);expect(ends[0].failure).toBe('launch');expect(ends[0].attempt.workspace.generation).toBe(f.prepared.generation);expect(finals).toHaveLength(1);expect(finals[0].result).toBe('unavailable');expect(f.deps.ledger.readTodoAttemptFinalization(finals[0].attempt)).toBe('unavailable');expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('finalizing');
 if(p.runtime()){await new Promise(r=>setTimeout(r,0));expect(()=>p.runtime()!.commitFinishGit.head(f.prepared.path)).toThrow();}
 }finally{f.cleanup();}
});
test('background factory wait preserves accepted pending ownership and avoids all canonical session reuse',async()=>{
 const f=fixture();try{const original={id:'canonical-open',folder:f.canonical,source:'neo' as const,task:'old',chatId:1,createdAt:1};const canonical=f.deps.registry.add(original);f.deps.registry.setSdkSessionId(canonical.id,'canonical-sdk','subscription');
 const p=runtimeProducer(f),create=f.deps.mainWorkspaceRuntime!.create,gate=deferred<void>(),final=deferred<void>();let starts=0;
 f.deps.mainWorkspaceRuntime!.create=async input=>{await gate.promise;return create(input);};
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_o:Order,handlers:any,deps:any)=>{starts++;expect(deps.resume).toBeUndefined();handlers.onEvent('worker_context_launch',{sdkSessionId:'fresh-private',provider:deps.provider??'subscription',model:deps.model,effort:deps.effort,orderSize:deps.orderSize==='big'&&deps.contextTokens===1000000?'big':'ordinary',contextTokens:deps.orderSize==='big'&&deps.contextTokens===1000000?1000000:200000});return {followUp(){},queued:()=>0,interrupt:async()=>{},close(){},done:Promise.resolve({ok:true,summary:'done',sessionId:'fresh-private',costUsd:0})};}) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{final.resolve();}}});
 expect(starts).toBe(0);expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);expect(f.deps.registry.list().filter(s=>s.mainWorkspace)).toHaveLength(1);expect(f.deps.registry.findByFolder(f.canonical)?.id).toBe(canonical.id);gate.resolve();await final.promise;expect(p.calls()).toBe(1);expect(starts).toBe(1);expect(f.deps.registry.get(canonical.id)?.sdkSessionId).toBe('canonical-sdk');
 }finally{f.cleanup();}
});
for(const mode of ['customer','side','replay','team','codex','fork'] as const)test(`private admission rejects ${mode} before order acceptance`,async()=>{
 const f=fixture();try{runtimeProducer(f);let refused:string|undefined,launches=0;
 if(mode==='codex')f.deps.providers={ownWork:'codex',customerWork:'gemini'};
 const opts:any={root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,hooks:{onLaunched:()=>{launches++;},onEnd:()=>{},onFinalized:()=>{},onRefused:(r:string)=>{refused=r;}}};
 if(mode==='side')opts.lane={kind:'code'};if(mode==='replay')opts.replay={};if(mode==='team')opts.team='frontend-backend';if(mode==='fork')opts.forkFrom={provider:'subscription',sessionId:'old'};
 const result=await dispatchToProject('project','work',f.deps,mode==='customer'?CUSTOMER_CHAT:1,opts);
 expect(result).toContain('Not started');expect(refused).toBe('main_workspace_mode');expect(launches).toBe(0);expect(f.deps.ledger.listRecent(10)).toHaveLength(0);
 }finally{f.cleanup();}
});
import {createVerifyHub} from '../src/engine/verify-hub';
import type {NeoConfig} from '../src/config';
import type {WorkspaceVerificationBundle} from '../src/engine/workspace-verification';
test('real hub observe waits for onEnd, keeps confined source alive, and finalizes after resolver refusal',async()=>{
 const f=fixture();try{const p=runtimeProducer(f);const observed=deferred<void>(),release=deferred<void>(),endReturn=deferred<void>(),final=deferred<void>();let endReturned=false,resolved=0,finalized=false;let finalStatus:string|undefined;const events:string[]=[];
 let admitting=false;
 const resolver=async():Promise<WorkspaceVerificationBundle>=>{
  const runtime=p.runtime()!;
  if(admitting)return {canonicalProjectFolder:f.canonical,folder:f.prepared.path,repoFolder:f.prepared.path,run:runtime.run,git:runtime.git,files:runtime.files,policyAtHead:runtime.policyAtHead,
   heldOut:()=>undefined,securityScan:async()=>{throw Error('scanner unavailable');},review:async()=>{throw Error('reviewer unavailable');},contractContext:async()=>{throw Error('contract source unavailable');}};
  resolved++;events.push('observe');expect(endReturned).toBe(true);expect(runtime.commitFinishGit.head(f.prepared.path)).toBe(SHA);observed.resolve();await release.promise;throw Error('complete source deliberately unavailable');
 };
 const cfg={...DEFAULT_VERIFY_CFG,mode:'observe' as const,evidenceDir:join(f.root,'evidence')};
 f.deps.verify=createVerifyHub({ledger:f.deps.ledger,cfg:()=>({verify:cfg} as NeoConfig),neoFolder:f.root,now:()=>100,resolveWorkspaceSource:resolver,
  run:async()=>{throw Error('HOST command forbidden');},review:async()=>{throw Error('HOST reviewer forbidden');},runOrder:async()=>{throw Error('HOST SDK forbidden');}});
 f.deps.mainWorkspaceRuntime!.assertVerificationSource=async({runtime,ref})=>{
  expect(runtime).toBe(p.runtime()!);expect(ref.kind).toBe('running');admitting=true;
  try{const bundle=await resolver();expect(bundle.folder).toBe(runtime.owner.path);for(const method of [bundle.run,bundle.policyAtHead,bundle.heldOut,bundle.securityScan,bundle.review,bundle.contractContext,...Object.values(bundle.git),...Object.values(bundle.files)])expect(typeof method).toBe('function');}finally{admitting=false;}
 };
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((order:Order,handlers:any,deps:any)=>{handlers.onEvent('worker_context_launch',{sdkSessionId:'private-observe',provider:deps.provider??'subscription',model:deps.model,effort:deps.effort,orderSize:'ordinary',contextTokens:200000});f.deps.verify!.recordClaim(order.id,f.canonical,{status:'ready',summary:'done',ran:[],changed:[],ref:null,risks:[],assumptions:[]},1);return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{},done:Promise.resolve({ok:true,summary:'done',sessionId:'private-observe',costUsd:0})};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:async()=>{events.push('onEnd');await endReturn.promise;endReturned=true;events.push('onEnd-return');},onFinalized:(_attempt,result)=>{events.push('finalized');finalStatus=result;finalized=true;final.resolve();}}});
 await new Promise(r=>setTimeout(r,20));expect(resolved).toBe(0);expect(finalized).toBe(false);endReturn.resolve();await observed.promise;expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);expect(finalized).toBe(false);release.resolve();await final.promise;expect(events).toEqual(['onEnd','onEnd-return','observe','finalized']);expect(finalStatus).toBe('unavailable');expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{f.cleanup();}
});
test('private binding rollback leaves reservation and todo queued when durable finalization fails',async()=>{
 const f=fixture();try{runtimeProducer(f);f.deps.ledger.requireTodoFinalization=()=>false;let launched=false,refused:string|undefined;
 const result=await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,hooks:{onLaunched:()=>{launched=true;},onEnd:()=>{},onFinalized:()=>{},onRefused:r=>{refused=r;}}});
 expect(result).toContain('Not started');expect(refused).toBe('main_workspace_binding');expect(launched).toBe(false);expect(f.deps.ledger.listRecent(10)).toHaveLength(0);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('reserved');expect(f.deps.ledger.todoById(f.todo.id)?.status).toBe('queued');
 }finally{f.cleanup();}
});
test('private enforce refuses missing complete source after binding through failed launch finalization',async()=>{
 const f=fixture();try{runtimeProducer(f);let starts=0;const final=deferred<void>();const ends:any[]=[];
 f.deps.verify=createVerifyHub({ledger:f.deps.ledger,cfg:()=>({verify:{...DEFAULT_VERIFY_CFG,mode:'enforce'}} as NeoConfig),neoFolder:f.root,now:()=>1,run:async()=>{throw Error('HOST command');},review:async()=>{throw Error('HOST reviewer');},runOrder:async()=>{throw Error('HOST SDK');}});
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:(()=>{starts++;throw Error('unexpected SDK');}) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:e=>{ends.push(e);},onFinalized:(_a,result)=>{expect(result).toBe('unavailable');final.resolve();}}});
 await final.promise;expect(starts).toBe(0);expect(ends).toHaveLength(1);expect(ends[0].failure).toBe('launch');expect(ends[0].summary).toContain('verification not configured');
 }finally{f.cleanup();}
});
test('canonical todo with finalization hook waits for onEnd and durably finalizes its canonical attempt',async()=>{
 const f=fixture();try{
 // This todo has a reserved private source, so use an independent ordinary canonical todo.
 const todo=f.deps.ledger.addTodo({project:'project',folder:f.canonical,brief:'canonical',workClass:'background',createdBy:'company'},1),final=deferred<void>(),events:string[]=[];
 await dispatchToProject('project','canonical',f.deps,1,{root:f.root,todoId:todo.id,start:((order:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,'canonical');expect(order.folder).toBe(f.canonical);expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{},done:Promise.resolve({ok:true,summary:'done',sessionId:'canonical',costUsd:0})};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(todo.id,{status:'running',orderId:id}),onEnd:e=>{expect(e.attempt?.workspace).toBeUndefined();events.push('end');},onFinalized:(a,r)=>{expect(a.workspace).toBeUndefined();expect(f.deps.ledger.readTodoAttemptFinalization(a)).toBe(r);events.push('final');final.resolve();}}});
 await final.promise;expect(events).toEqual(['end','final']);expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{f.cleanup();}
});
async function connectRuntime(runtime:Awaited<ReturnType<typeof makeMainWorkspaceRuntime>>){
 const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
 const client=new Client({name:'dispatch-main-fixture',version:'1'}),[ct,st]=InMemoryTransport.createLinkedPair();const server=(runtime.runDeps.mainWorkspace!.server as any).instance;await server.connect(st);await client.connect(ct);return {client,close:async()=>{await client.close();await server.close();}};
}
for(const failure of ['none','refresh','card'] as const)test(`actual facade plan approval blocks later work${failure==='refresh'?' after post-publication refresh recovery':failure==='card'?' while the review card is unavailable':''}`,async()=>{
 const failAfterPublication=failure==='refresh';
 const f=fixture();let connection:Awaited<ReturnType<typeof connectRuntime>>|undefined;try{
 const cards:any[]=[],final=deferred<void>(),started=deferred<void>(),done=deferred<RunResult>();
 let cardUnavailable=failure==='card';
 f.deps.postPlan=async card=>{if(cardUnavailable)throw Error('review card unavailable');cards.push(card);return {chatId:1,messageId:1};};f.deps.sizes=DEFAULT_SIZES_CFG;f.deps.plans={...DEFAULT_PLANS_CFG,paths:['plan.md']};
 const p=runtimeProducer(f,undefined,deps=>{
 let failed=false;const lifetime=deps.executorDeps.lifetime!;
 deps.executorDeps.lifetime=async(op,lease)=>{if(failAfterPublication&&!failed&&op.kind==='git'&&op.request.kind==='facts'&&existsSync(join(f.prepared.path,'plan.md'))){failed=true;return {ok:true,value:{containerId:'owned',image:'image',exit:1,stdout:'',stderr:'facts unavailable',timedOut:false,truncated:false,durationMs:0}};}return lifetime(op,lease);};
 deps.security.policy={policyHash:'policy',files:[{path:'.security/config.json',content:'{}',sha256:createHash('sha256').update('{}').digest('hex')}]};deps.security.run=async(argv,opts)=>{if(argv.includes('/trusted/scan.sh')){mkdirSync(join(opts.cwd,'.security/reports'),{recursive:true});writeFileSync(join(opts.cwd,'.security/reports/write-fresh.json'),JSON.stringify({reportProtocol:'neo-security-report-v1',incomplete:[],findings:[]}));}return {exit:0,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};};});
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,size:'big',start:((_o:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,'private-plan');expect(deps).toBe(p.runtime()!.runDeps);started.resolve();return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{},done:done.promise};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{final.resolve();}}});
 await started.promise;connection=await connectRuntime(p.runtime()!);const list=await connection.client.listTools();expect(list.tools.map(t=>t.name)).not.toContain('Bash');
 const content='---\napproval: required\n---\n# Plan\n- [ ] Do work\n';
 const expectedSha256=createHash('sha256').update(content).digest('hex');
 const edited=await connection.client.callTool({name:'workspace_edit',arguments:{path:'plan.md',expectedSha256:null,content}});expect(edited.isError).not.toBe(true);if(failAfterPublication)expect(JSON.stringify(edited)).toContain('Mutation observer incomplete');else expect(JSON.stringify(edited)).not.toContain('Mutation observer incomplete');
 await new Promise(r=>setTimeout(r,0));if(failAfterPublication){expect(f.deps.ledger.planByPath(f.prepared.path,'plan.md')).toBeUndefined();expect(cards).toHaveLength(0);}
 const blocked=await connection.client.callTool({name:'workspace_edit',arguments:{path:'src.ts',expectedSha256:null,content:'export const x=1;\n'}});
 expect(blocked.isError).toBe(true);
 expect(JSON.stringify(blocked)).toContain('needs the operator');
 expect(existsSync(join(f.prepared.path,'src.ts'))).toBe(false);
 const plan=f.deps.ledger.planByPath(f.prepared.path,'plan.md');
 expect(plan).toMatchObject({gate:'approval',source:'neo',exactSha256:expectedSha256});
 const orderId=f.deps.ledger.todoById(f.todo.id)?.orderId;
 if(cardUnavailable){expect(cards).toHaveLength(0);expect(plan?.decisionId).toBeUndefined();}
 else {expect(cards).toHaveLength(1);expect(cards[0].project).toBe('project');expect(f.deps.ledger.decisionById(plan!.decisionId!)).toMatchObject({status:'open',orderId});}
 expect(f.deps.registry.list().find(s=>s.id===orderId)?.blockedOn).toMatchObject({kind:'decision',label:'plan approval: Plan'});
 const planFiles=f.deps.registry.getControl(orderId!)?.heldPlanFiles;
 expect(planFiles).toBeDefined();
 await planFiles!.refresh();
 expect(planFiles!.read(f.prepared.path,'plan.md',f.deps.plans!.maxBytes)).toBe(content);
 expect(()=>planFiles!.read(f.canonical,'plan.md',f.deps.plans!.maxBytes)).toThrow('Unconfined private plan read');
 const read=await connection.client.callTool({name:'workspace_read',arguments:{path:'plan.md'}});
 expect(read.isError).not.toBe(true);
 expect(JSON.stringify(read)).toContain('Do work');
 const revisedContent=content.replace('Do work','Do revised work');
 const revised=await connection.client.callTool({name:'workspace_edit',arguments:{path:'plan.md',expectedSha256,content:revisedContent}});
 expect(revised.isError).not.toBe(true);
 expect(JSON.stringify(revised)).not.toContain('Mutation observer incomplete');
 expect(f.deps.ledger.planByPath(f.prepared.path,'plan.md')).toMatchObject({
  source:'neo',gate:'approval',exactSha256:createHash('sha256').update(revisedContent).digest('hex'),
 });
 const blockedAgain=await connection.client.callTool({name:'workspace_edit',arguments:{path:'src.ts',expectedSha256:null,content:'export const x=2;\n'}});
 expect(blockedAgain.isError).toBe(true);
 expect(existsSync(join(f.prepared.path,'src.ts'))).toBe(false);
 writeFileSync(join(f.prepared.path,'plan.md'),Buffer.from([0xff]));
 await planFiles!.refresh();
 expect(()=>planFiles!.read(f.prepared.path,'plan.md',f.deps.plans!.maxBytes)).toThrow();
 writeFileSync(join(f.prepared.path,'plan.md'),revisedContent+'\nExternally changed\n');
 const discovery=await connection.client.callTool({name:'plan',arguments:{path:'plan.md'}});
 expect(discovery.isError).toBe(true);
 expect(f.deps.ledger.planByPath(f.prepared.path,'plan.md')?.source).toBe('neo');
 writeFileSync(join(f.prepared.path,'plan.md'),revisedContent);
 cardUnavailable=false;
 done.resolve({ok:true,summary:'plan awaits approval',sessionId:'private-plan',costUsd:0});await final.promise;
 const finalPlan=f.deps.ledger.planByPath(f.prepared.path,'plan.md');
 expect(f.deps.ledger.decisionById(finalPlan!.decisionId!)).toMatchObject({status:'open',orderId});
 }finally{await connection?.close();f.cleanup();}
});
test('two real runtimes for sibling roots keep distinct sessions and only finalize their own attempt',async()=>{
 const f=fixture();try{
 const todo=f.deps.ledger.addTodo({project:'project',folder:f.canonical,brief:'sibling',workClass:'background',createdBy:'company'},1);
 const reserved=f.deps.ledger.reserveMainWorkspace({rootTodoId:todo.id,currentTodoId:todo.id,projectFolder:f.canonical,path:join(f.root,'private-sibling'),branch:`neo/todo-${todo.id}`,baseBranch:'dev',baseSha:SHA,ports:[40001],namespace:`neo-todo-${todo.id}`,at:1,projectCapacity:3,hostCapacity:4,activeProjectRuns:0,activeHostRuns:0});if('refused'in reserved)throw Error(reserved.refused);
 const sibling={...f,todo,prepared:{...reserved,sdkCwd:join(f.root,'sdk-sibling'),scratch:join(f.root,'scratch-sibling')},deps:{...f.deps}};
 const p1=runtimeProducer(f),p2=runtimeProducer(sibling),done1=deferred<RunResult>(),done2=deferred<RunResult>(),start1=deferred<void>(),start2=deferred<void>(),end1=deferred<void>(),end2=deferred<void>();
 const launch=async(r:typeof f,p:ReturnType<typeof runtimeProducer>,done:ReturnType<typeof deferred<RunResult>>,started:ReturnType<typeof deferred<void>>,ended:ReturnType<typeof deferred<void>>)=>dispatchToProject('project','work',r.deps,1,{root:r.root,todoId:r.todo.id,mainWorkspace:r.prepared,
 start:((order:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,`sibling-${r.todo.id}`);expect(deps).toBe(p.runtime()!.runDeps);expect(order.folder).toBe(r.prepared.path);started.resolve();return {followUp(){},queued:()=>0,interrupt:async()=>{},close(){},done:done.promise};}) as never,hooks:{onLaunched:id=>r.deps.ledger.updateTodo(r.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{ended.resolve();}}});
 await launch(f,p1,done1,start1,end1);await launch(sibling,p2,done2,start2,end2);await Promise.all([start1.promise,start2.promise]);
 const sessions=f.deps.registry.list().filter(s=>s.mainWorkspace);expect(sessions).toHaveLength(2);expect(new Set(sessions.map(s=>s.name)).size).toBe(2);expect(f.deps.registry.findByFolder(f.canonical)).toBeUndefined();expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(2);
 done1.resolve({ok:true,summary:'first',sessionId:'first',costUsd:0});await end1.promise;expect(f.deps.ledger.mainWorkspaceForTodo(todo.id)?.state).toBe('running');expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);expect(p2.runtime()!.commitFinishGit.head(sibling.prepared.path)).toBe(SHA);
 done2.resolve({ok:true,summary:'second',sessionId:'second',costUsd:0});await end2.promise;expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{f.cleanup();}
});
test('stale SDK completion cannot send onEnd or onFinalized for a replacement generation',async()=>{
 const f=fixture();try{
 const p=runtimeProducer(f),started=deferred<void>(),done=deferred<RunResult>();let ends=0,finals=0;
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_o:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,'old');started.resolve();return {followUp(){},queued:()=>0,interrupt:async()=>{},close(){},done:done.promise};}) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{ends++;},onFinalized:()=>{finals++;}}});
 await started.promise;const attempt=f.deps.ledger.listPendingTodoFinalizations(10)[0]!;if(!attempt.workspace)throw Error('missing workspace');
 expect(f.deps.ledger.finalizeTodoAttempt(attempt,'complete',2)).toBe(true);expect(f.deps.ledger.setMainWorkspace(attempt as any,'running',{state:'finalizing',updatedAt:3})).toBe(true);expect(f.deps.ledger.settleWorkspaceAttempt(attempt as any,'retained',4)).toBe(true);
 f.deps.ledger.updateTodo(f.todo.id,{status:'queued'});
 const replacement=f.deps.ledger.reserveMainWorkspace({...f.prepared,at:5,projectCapacity:3,hostCapacity:4,activeProjectRuns:0,activeHostRuns:0});if('refused'in replacement)throw Error(replacement.refused);
 expect(replacement.generation).toBe(f.prepared.generation+1);done.resolve({ok:true,summary:'old done',sessionId:'old',costUsd:0});await new Promise(r=>setTimeout(r,30));expect(ends).toBe(0);expect(finals).toBe(0);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.generation).toBe(replacement.generation);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('reserved');await p.runtime()!.dispose();
 }finally{f.cleanup();}
});
import {HANDOFF_SECTIONS} from '../src/engine/context-policy';
test('private warm handoff stays in the same open SDK run and persists scoped continuity before close',async()=>{
 const f=fixture();try{const notes=new Map<string,string>(),events:string[]=[],final=deferred<void>();let starts=0,followups=0;let endSummary='';
 f.deps.contextPolicy={windowTokensByModel:{},sweetSpotPct:.4,checkpointPct:.8,emergencyPct:.9,maxTurns:200,maxAgeMs:7*86400000,handoffTimeoutMs:1000,handoffNoteMaxChars:20000,handoffOrientationMaxSteps:70,staleResumePct:.35,cacheTtlFallbackMs:3600000,cacheTtlMinObservations:5};
 const p=runtimeProducer(f,undefined,deps=>{deps.handoff={store:{read:async scope=>notes.get(scope),persistDurable:async(scope,note)=>{events.push('persist');notes.set(scope,note);}},clearContinuity:()=>{events.push('clear');}};});
 const note=HANDOFF_SECTIONS.map(h=>`## ${h}\nKnown facts`).join('\n');
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,handoff:(async()=>{throw Error('ordinary handoff forbidden');}) as never,start:((_o:Order,handlers:any,deps:any)=>{
  starts++;let closed=false;const done=deferred<RunResult>(),result={ok:true,summary:'actual task result',sessionId:'warm-private',costUsd:0};
  setTimeout(()=>{handlers.onEvent('worker_context_launch',{sdkSessionId:result.sessionId,provider:deps.provider??'subscription',model:deps.model,effort:deps.effort,orderSize:'ordinary',contextTokens:200000});handlers.onUsage(undefined,{input_tokens:100000},true);handlers.onTurnComplete(result);handlers.onSettled();},0);
  return {followUp(text:string){followups++;expect(text).toContain('workspace_handoff');setTimeout(()=>{handlers.onTurnComplete({...result,summary:note});handlers.onSettled();},0);},queued:()=>0,active:()=>false,closed:()=>closed,close(){events.push('close');closed=true;done.resolve({...result,summary:note});},interrupt:async()=>{closed=true;done.resolve({...result,ok:false});},done:done.promise};
 }) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:e=>{endSummary=e.summary;events.push('end');},onFinalized:()=>{events.push('final');final.resolve();}}});
 await final.promise;expect(starts).toBe(1);expect(followups).toBe(1);expect(notes.size).toBe(1);expect([...notes.keys()][0]).toContain('main-workspace:');expect(events).toEqual(['persist','clear','close','end','final']);expect(endSummary).toBe('actual task result');expect(p.calls()).toBe(1);
 }finally{f.cleanup();}
});
test('end boundary flushes a published plan observation before a prior ready claim can settle',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connectRuntime>>|undefined;try{const done=deferred<RunResult>(),started=deferred<void>(),final=deferred<void>();let end:any;let failed=false;
 f.deps.postPlan=async()=>({chatId:1,messageId:1});f.deps.plans={...DEFAULT_PLANS_CFG,paths:['plan.md']};f.deps.sizes=DEFAULT_SIZES_CFG;
 const p=runtimeProducer(f,undefined,deps=>{const lifetime=deps.executorDeps.lifetime!;deps.executorDeps.lifetime=async(op,lease)=>{
  if(!failed&&op.kind==='git'&&op.request.kind==='facts'&&existsSync(join(f.prepared.path,'plan.md'))){failed=true;return {ok:true,value:{containerId:'owned',image:'image',exit:1,stdout:'',stderr:'facts unavailable',timedOut:false,truncated:false,durationMs:0}};}return lifetime(op,lease);};
  deps.security.policy={policyHash:'policy',files:[{path:'.security/config.json',content:'{}',sha256:createHash('sha256').update('{}').digest('hex')}]};deps.security.run=async(argv,opts)=>{if(argv.includes('/trusted/scan.sh'))writeFileSync(join(opts.cwd,'.security/reports/write-fresh.json'),JSON.stringify({reportProtocol:'neo-security-report-v1',incomplete:[],findings:[]}));return {exit:0,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};};});
 const resolver=async():Promise<WorkspaceVerificationBundle>=>{const runtime=p.runtime()!;return {canonicalProjectFolder:f.canonical,folder:f.prepared.path,repoFolder:f.prepared.path,run:runtime.run,git:runtime.git,files:runtime.files,policyAtHead:runtime.policyAtHead,heldOut:()=>undefined,securityScan:async()=>{throw Error('scanner unavailable');},review:async()=>{throw Error('review unavailable');},contractContext:async()=>{throw Error('contract unavailable');}};};
 f.deps.verify=createVerifyHub({ledger:f.deps.ledger,cfg:()=>({verify:{...DEFAULT_VERIFY_CFG,mode:'enforce'}} as NeoConfig),neoFolder:f.root,now:()=>1,resolveWorkspaceSource:resolver,run:async()=>{throw Error('HOST command');},review:async()=>{throw Error('HOST reviewer');},runOrder:async()=>{throw Error('HOST SDK');}});
 f.deps.mainWorkspaceRuntime!.assertVerificationSource=async({runtime,ref})=>{const bundle=await resolver();expect(bundle.git).toBe(runtime.git);expect(bundle.folder).toBe(runtime.owner.path);expect(ref.kind).toBe('running');};
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,size:'standard',start:((order:Order,handlers:any,deps:any)=>{handlers.onEvent('worker_context_launch',{sdkSessionId:'end-plan',provider:deps.provider??'subscription',model:deps.model,effort:deps.effort,orderSize:'ordinary',contextTokens:200000});f.deps.verify!.recordClaim(order.id,f.canonical,{status:'ready',summary:'earlier ready',ran:[],changed:[],ref:null,risks:[],assumptions:[]},1);started.resolve();return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{},done:done.promise};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:e=>{end=e;},onFinalized:()=>{final.resolve();}}});
 await started.promise;connection=await connectRuntime(p.runtime()!);const edited=await connection.client.callTool({name:'workspace_edit',arguments:{path:'plan.md',expectedSha256:null,content:'---\napproval: required\n---\n# Plan\n- [ ] Do work\n'}});expect(JSON.stringify(edited)).toContain('Mutation observer incomplete');expect(f.deps.ledger.planByPath(f.prepared.path,'plan.md')).toBeUndefined();
 done.resolve({ok:true,summary:'worker claims ready',sessionId:'end-plan',costUsd:0});await final.promise;
 const plan=f.deps.ledger.planByPath(f.prepared.path,'plan.md');
 expect(plan).toMatchObject({gate:'approval',source:'neo',status:'sent'});
 expect(plan?.exactSha256).toBe(createHash('sha256').update('---\napproval: required\n---\n# Plan\n- [ ] Do work\n').digest('hex'));
 expect(f.deps.ledger.decisionById(plan!.decisionId!)).toMatchObject({status:'open',orderId:f.deps.ledger.todoById(f.todo.id)?.orderId});
 expect(end.size?.planWaits).toBe(true);expect(end.verdict?.verdict).not.toBe('ready');
 }finally{await connection?.close();f.cleanup();}
});
test('interrupt aborts and drains admitted facade calls before the SDK final instruction boundary',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connectRuntime>>|undefined;let release:(()=>void)|undefined;try{
 const ready=deferred<void>(),started=deferred<void>(),final=deferred<void>(),done=deferred<RunResult>();let cancelled=false;
 const p=runtimeProducer(f,undefined,deps=>{deps.fetchPolicy.authorize=async(_binding,_request,signal)=>new Promise<void>((_resolve,reject)=>{release=()=>reject(Error('released'));signal.addEventListener('abort',()=>{cancelled=true;reject(Error('cancelled'));},{once:true});ready.resolve();});deps.fetchPolicy.lookup=async()=>{throw Error('network forbidden');};});
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_o:Order,handlers:any,deps:any)=>{emitLaunch(handlers,deps,'private-abort');started.resolve();return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{await p.runtime()!.runDeps.beforeInstructionEnd!();done.resolve({ok:false,summary:'aborted',sessionId:'private-abort',costUsd:0});},done:done.promise};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{final.resolve();}}});
 await started.promise;connection=await connectRuntime(p.runtime()!);const fetch=connection.client.callTool({name:'workspace_fetch',arguments:{url:'https://example.com/'}});await ready.promise;
 const session=f.deps.registry.list().find(s=>s.mainWorkspace)!;const interrupted=f.deps.registry.getControl(session.id)!.interrupt();const outcome=await Promise.race([interrupted.then(()=> 'done'),new Promise<string>(r=>setTimeout(()=>r('timeout'),100))]);
 if(outcome!=='done')release?.();expect(outcome).toBe('done');expect(cancelled).toBe(true);expect((await fetch).isError).toBe(true);await final.promise;
 }finally{release?.();await connection?.close();f.cleanup();}
});
test('private start notification failure still reaches exact failed or successful finalization',async()=>{
 const f=fixture();try{runtimeProducer(f);const final=deferred<void>();let starts=0;
 f.deps.reply=async()=>{throw Error('notification unavailable');};
 const out=await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_order:Order,handlers:any,deps:any)=>{starts++;emitLaunch(handlers,deps,'notification-failure');return {followUp(){},queued:()=>0,close(){},interrupt:async()=>{},done:Promise.resolve({ok:true,summary:'done',sessionId:'notification-failure',costUsd:0})};}) as never,
 hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{final.resolve();}}});
 expect(out).toContain('dispatched');await final.promise;expect(starts).toBe(1);expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{f.cleanup();}
});

for(const thrown of [Error('callback failed before association'),undefined])test(`regression: onLaunched callback ${thrown===undefined?'throws undefined':'throws Error'} before association still finalizes accepted ownership`, async()=>{
 const f=fixture();try{runtimeProducer(f);let finals=0,ends=0,starts=0;
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:(()=>{starts++;throw Error('should not start');}) as never,hooks:{onLaunched:()=>{throw thrown;},onEnd:()=>{ends++;},onFinalized:()=>{finals++;}}});
 await new Promise(r=>setTimeout(r,100));

 expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);expect(finals).toBe(1);expect(ends).toBe(1);expect(starts).toBe(0);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('finalizing');
 }finally{f.cleanup();}
 });

test('regression: canonical start notification failure finalizes accepted consumer',async()=>{
 const f=fixture();try{
 const todo=f.deps.ledger.addTodo({project:'project',folder:f.canonical,brief:'canonical',workClass:'background',createdBy:'company'},1);let finals=0;
 f.deps.reply=()=>{throw Error('notification unavailable');};
 let rejected=false;
 try {await dispatchToProject('project','canonical',f.deps,1,{root:f.root,todoId:todo.id,start:(()=>{throw Error('SDK should not start');}) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{finals++;}}});}catch{rejected=true;}
 await new Promise(r=>setTimeout(r,50));
 expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(0);
 }finally{f.cleanup();}
});
test('regression: enforce resolver outage records unavailable finalization',async()=>{
 const f=fixture();try{const p=runtimeProducer(f),final=deferred<void>();let result:string|undefined,admitting=false;
 const resolver=async():Promise<WorkspaceVerificationBundle>=>{
  const runtime=p.runtime()!;
  if(admitting)return {canonicalProjectFolder:f.canonical,folder:f.prepared.path,repoFolder:f.prepared.path,run:runtime.run,git:runtime.git,files:runtime.files,policyAtHead:runtime.policyAtHead,
   heldOut:()=>undefined,securityScan:async()=>{throw Error('scanner unavailable');},review:async()=>{throw Error('reviewer unavailable');},contractContext:async()=>{throw Error('contract unavailable');}};
  throw Error('resolver failed after admission');
 };
 const cfg={...DEFAULT_VERIFY_CFG,mode:'enforce' as const,evidenceDir:join(f.root,'evidence')};
 f.deps.verify=createVerifyHub({ledger:f.deps.ledger,cfg:()=>({verify:cfg} as NeoConfig),neoFolder:f.root,now:()=>100,resolveWorkspaceSource:resolver,run:async()=>{throw Error('host forbidden');},review:async()=>{throw Error('host forbidden');},runOrder:async()=>{throw Error('host forbidden');}});
 f.deps.mainWorkspaceRuntime!.assertVerificationSource=async()=>{admitting=true;try{await resolver();}finally{admitting=false;}};
 let ended:any;
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((order:Order,handlers:any,deps:any)=>{
 const done=deferred<RunResult>(),r={ok:true,summary:'done',sessionId:'enforce-unavailable',costUsd:0};
 emitLaunch(handlers,deps,r.sessionId);f.deps.verify!.recordClaim(order.id,f.canonical,{status:'ready',summary:'done',ran:[],changed:[],ref:null,risks:[],assumptions:[]},1);
 setTimeout(()=>{handlers.onTurnComplete(r);handlers.onSettled();},0);
 return {followUp(){throw Error('unexpected followup');},queued:()=>0,active:()=>false,close(){done.resolve(r);},interrupt:async()=>{done.resolve({...r,ok:false});},done:done.promise};
 }) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:e=>{ended=e;},onFinalized:(_a,r)=>{result=r;final.resolve();}}});
 await final.promise;expect(result).toBe('unavailable');
 }finally{f.cleanup();}
});

test('regression: progress facts failure must settle main SDK before finalization',async()=>{
 const f=fixture();const done=deferred<RunResult>();try{
 let failNext=false,interrupts=0,sdkSettled=false;const final=deferred<boolean>();
 f.deps.dispatchProgressMs=8;f.deps.dispatchStallMs=0;
 runtimeProducer(f,undefined,deps=>{const lifetime=deps.executorDeps.lifetime!;deps.executorDeps.lifetime=async(op,lease)=>{
 if(failNext&&op.kind==='git'&&op.request.kind==='facts'){failNext=false;return {ok:true,value:{containerId:'owned',image:'image',exit:1,stdout:'',stderr:'temporary facts outage',timedOut:false,truncated:false,durationMs:0}};}
 return lifetime(op,lease);
 };});
 done.promise.then(()=>{sdkSettled=true;});
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_o:Order,handlers:any,deps:any)=>{
 emitLaunch(handlers,deps,'active-private');setTimeout(()=>{failNext=true;handlers.onActivity('still working');},2);
 return {followUp(){},queued:()=>0,active:()=>true,close(){},interrupt:async()=>{interrupts++;done.resolve({ok:false,summary:'interrupted',sessionId:'active-private',costUsd:0});},done:done.promise};
 }) as never,hooks:{onLaunched:id=>f.deps.ledger.updateTodo(f.todo.id,{status:'running',orderId:id}),onEnd:()=>{},onFinalized:()=>{final.resolve(sdkSettled);}}});
 expect(await final.promise).toBe(true);expect(interrupts).toBe(1);
 }finally{done.resolve({ok:false,summary:'fixture cleanup',sessionId:'active-private',costUsd:0});f.cleanup();}
});
test('monitor observation failure cancels facade calls and waits for delayed SDK settlement before transfer',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connectRuntime>>|undefined;const done=deferred<RunResult>();let releaseApproval:(()=>void)|undefined;try{
 const ready=deferred<void>(),started=deferred<void>(),interrupted=deferred<void>(),final=deferred<void>();const events:string[]=[];let failNext=false,sdkSettled=false,finalized=false,interrupts=0;let handlers:any,finalResult:string|undefined;
 f.deps.dispatchProgressMs=8;f.deps.dispatchStallMs=0;
 const p=runtimeProducer(f,undefined,deps=>{const lifetime=deps.executorDeps.lifetime!;deps.executorDeps.lifetime=async(op,lease)=>{
  if(failNext&&op.kind==='git'&&op.request.kind==='facts'){failNext=false;return {ok:true,value:{containerId:'owned',image:'image',exit:1,stdout:'',stderr:'facts unavailable',timedOut:false,truncated:false,durationMs:0}};}return lifetime(op,lease);};
  deps.fetchPolicy.authorize=async(_b,_r,signal)=>new Promise<void>((_resolve,reject)=>{releaseApproval=()=>reject(Error('released'));signal.addEventListener('abort',()=>{events.push('facade-abort');reject(Error('cancelled'));},{once:true});ready.resolve();});deps.fetchPolicy.lookup=async()=>{throw Error('network forbidden');};});
 void done.promise.then(()=>{sdkSettled=true;events.push('sdk-done');});
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,start:((_order:Order,h:any,deps:any)=>{handlers=h;emitLaunch(h,deps,'delayed-monitor');started.resolve();return {followUp(){},queued:()=>0,active:()=>true,close(){},interrupt:async()=>{interrupts++;events.push('sdk-interrupt');interrupted.resolve();},done:done.promise};}) as never,
 hooks:{onLaunched:()=>{},onEnd:end=>{expect(end.failure).toBe('observation');expect(sdkSettled).toBe(true);events.push('end');},onFinalized:(_a,result)=>{finalized=true;finalResult=result;events.push('final');final.resolve();}}});
 await started.promise;connection=await connectRuntime(p.runtime()!);const fetch=connection.client.callTool({name:'workspace_fetch',arguments:{url:'https://example.com/'}}).catch(()=>({isError:true}));await ready.promise;failNext=true;handlers.onActivity('still working');
 const first=await Promise.race([interrupted.promise.then(()=> 'interrupt'),final.promise.then(()=> 'final')]);expect(first).toBe('interrupt');expect(interrupts).toBe(1);expect(sdkSettled).toBe(false);expect(finalized).toBe(false);expect(f.deps.ledger.listPendingTodoFinalizations(10)).toHaveLength(1);expect(f.deps.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('running');expect(events).toEqual(['facade-abort','sdk-interrupt']);
 done.resolve({ok:false,summary:'interrupted after delay',sessionId:'delayed-monitor',costUsd:0});await final.promise;expect((await fetch).isError).toBe(true);expect(finalResult).toBe('unavailable');expect(events).toEqual(['facade-abort','sdk-interrupt','sdk-done','end','final']);
 }finally{releaseApproval?.();done.resolve({ok:false,summary:'fixture cleanup',sessionId:'delayed-monitor',costUsd:0});await connection?.close();f.cleanup();}
});
import {resolvePolicy} from '../src/engine/verify-policy';
for(const scenario of ['failing-check','pass-before-observation-failure','observe-before-observation-failure'] as const)test(`verification availability: ${scenario}`,async()=>{
 const f=fixture();try{const final=deferred<void>();let finalResult:string|undefined,end:any,checks=0,failNext=false;let runHandlers:any;
 if(scenario!=='failing-check')f.deps.dispatchProgressMs=8;
 const content=JSON.stringify({version:1,checks:[{name:'unit',run:['bun','test']}]});
 const policy=resolvePolicy(f.prepared.path,SHA,{show:(_f,_r,p)=>p==='.neo/checks.json'?content:undefined,ls:()=>[]},DEFAULT_VERIFY_CFG);if(policy.kind!=='ok')throw Error('invalid fixture policy');
 f.deps.ledger.savePolicy(f.canonical,policy.hash,policy.policy,1);f.deps.ledger.acceptPolicy(f.canonical,policy.hash,'operator',1);
 const p=runtimeProducer(f,undefined,deps=>{const lifetime=deps.executorDeps.lifetime!;deps.executorDeps.lifetime=async(op,lease)=>{
  const result=await lifetime(op,lease);if(!result.ok)return result;
  if(failNext&&op.kind==='git'&&op.request.kind==='facts'){failNext=false;return {ok:true,value:{...result.value,exit:1,stdout:'',stderr:'facts unavailable'}};}
  if(op.kind==='check'){checks++;return {ok:true,value:{...result.value,exit:scenario==='failing-check'?1:0,stdout:scenario==='failing-check'?'unit assertion failed':'unit passed'}};}
  if(op.kind==='git'){
   if(op.request.kind==='treeEntries')return {ok:true,value:{...result.value,stdout:`100644 blob ${SHA}\t.neo/checks.json\0`}};
   if(op.request.kind==='blob')return {ok:true,value:{...result.value,stdout:op.request.path==='.neo/checks.json'?'present\0'+content:'absent\0'}};
   if(op.request.kind==='prepareTree')mkdirSync(join(f.prepared.scratch,'trees',op.request.key),{recursive:true,mode:0o700});
   if(op.request.kind==='removeTree')rmSync(join(f.prepared.scratch,'trees',op.request.key),{recursive:true,force:true});
  }
  return result;
 };},input=>{input.frozen={kind:'frozen',hash:policy.hash,policy:policy.policy};input.evidenceInboxes=[join(input.workspace.path,'.neo/evidence',input.leadOrder.id.slice(0,8))];mkdirSync(input.evidenceInboxes[0]!,{recursive:true,mode:0o700});});
 const resolver=async():Promise<WorkspaceVerificationBundle>=>{const runtime=p.runtime()!;return {canonicalProjectFolder:f.canonical,folder:f.prepared.path,repoFolder:f.prepared.path,run:runtime.run,git:runtime.git,files:runtime.files,policyAtHead:runtime.policyAtHead,heldOut:()=>undefined,securityScan:async()=>{throw Error('scanner not requested');},review:async()=>{throw Error('review not requested');},contractContext:async()=>{throw Error('contract not requested');}};};
 f.deps.verify=createVerifyHub({ledger:f.deps.ledger,cfg:()=>({verify:{...DEFAULT_VERIFY_CFG,mode:scenario==='observe-before-observation-failure'?'observe':'enforce',checkRetries:0,evidenceDir:join(f.root,'evidence')}} as NeoConfig),neoFolder:f.root,now:()=>100,resolveWorkspaceSource:resolver,run:async()=>{throw Error('HOST command');},review:async()=>{throw Error('HOST reviewer');},runOrder:async()=>{throw Error('HOST SDK');}});
 if(scenario==='pass-before-observation-failure'){const verify=f.deps.verify.verify;f.deps.verify.verify=async input=>{const outcome=await verify(input);if(outcome.result==='pass'){failNext=true;runHandlers.onActivity('still working');}return outcome;};}
 f.deps.mainWorkspaceRuntime!.assertVerificationSource=async({runtime})=>{const bundle=await resolver();expect(bundle.git).toBe(runtime.git);expect(bundle.files).toBe(runtime.files);};
 await dispatchToProject('project','work',f.deps,1,{root:f.root,todoId:f.todo.id,mainWorkspace:f.prepared,size:'quick',workKind:scenario==='observe-before-observation-failure'?'investigate':'chore',start:((order:Order,handlers:any,deps:any)=>{
  runHandlers=handlers;const done=deferred<RunResult>(),result={ok:true,summary:'done',sessionId:'available-fail',costUsd:0};emitLaunch(handlers,deps,result.sessionId);f.deps.verify!.recordClaim(order.id,f.canonical,{status:'ready',summary:'done',ran:[],changed:[],ref:null,risks:[],assumptions:[]},1);
  setTimeout(()=>{if(scenario==='observe-before-observation-failure'){failNext=true;handlers.onActivity('still working');}else{handlers.onTurnComplete(result);handlers.onSettled();}},2);return {followUp(){throw Error('unexpected followup');},queued:()=>0,active:()=>scenario!=='failing-check',close(){done.resolve(result);},interrupt:async()=>{done.resolve({...result,ok:false});},done:done.promise};
 }) as never,hooks:{onLaunched:()=>{},onEnd:e=>{end=e;},onFinalized:(_a,result)=>{finalResult=result;final.resolve();}}});
 await final.promise;expect(checks).toBe(scenario==='observe-before-observation-failure'?0:1);if(scenario==='failing-check'){expect(end.verdict?.verdict).toBe('failed');expect(end.verdict?.unavailable).toBeUndefined();expect(finalResult).toBe('complete');}else{expect(end.failure).toBe('observation');if(scenario==='observe-before-observation-failure')expect(f.deps.ledger.orderFacts(end.orderId).verdict).toBe('blocked');else{expect(end.verdict?.verdict).toBe('blocked');expect(end.verdict?.unavailable).toBe(true);}expect(finalResult).toBe('unavailable');}
 }finally{f.cleanup();}
});

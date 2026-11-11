import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {makeMainWorkspaceRuntime,type MainWorkspaceRuntimeInput,type MainWorkspaceRuntimeDeps,type MainWorkspaceWatchContext} from '../src/engine/main-workspace-runtime';
import {createWorkspaceOperationLock,runUnderLease} from '../src/engine/main-workspace-resources';
import {DEFAULT_VERIFY_CFG} from '../src/engine/verify-cfg';
import {compileSizeRules,DEFAULT_SIZES_CFG} from '../src/engine/order-size';
import {DEFAULT_INSTRUCTION_FILES_CFG} from '../src/engine/instruction-files';
import type {MainWorkspace} from '../src/engine/main-workspace-types';
const SHA='a'.repeat(40);
function fixture(){
 const base=mkdtempSync('/tmp/neo-runtime-'),root=join(base,'private'),canonical=join(base,'canonical'),scratch=join(base,'scratch'),neutral=join(base,'transport'),cwd=join(neutral,'session');
 for(const p of [root,canonical,scratch,neutral,cwd])mkdirSync(p,{mode:0o700});
 writeFileSync(join(root,'CLAUDE.md'),'instruction');writeFileSync(join(root,'plan.md'),'plan');
 const row:MainWorkspace={rootTodoId:1,currentTodoId:2,generation:3,orderId:'lead',projectFolder:canonical,path:root,branch:'neo/todo-1',baseBranch:'dev',baseSha:SHA,state:'running',ports:[40000],namespace:'neo-todo-1',createdAt:1,updatedAt:1};
 const order={id:'lead',source:'neo' as const,folder:root,task:'work',chatId:1,createdAt:1};
 const lock=createWorkspaceOperationLock();let fail=false,filesFail=false,watches=0,calls=0;let ctx:Readonly<MainWorkspaceWatchContext>|undefined;
 const input:MainWorkspaceRuntimeInput={workspace:row,leadOrder:order,canonicalFolder:canonical,sdkCwd:cwd,scratchRoot:scratch,canonicalRepoKey:join(canonical,'.git'),cfg:{parallel:{tools:{}}} as any,
 verifyCfg:DEFAULT_VERIFY_CFG,rules:compileSizeRules(DEFAULT_SIZES_CFG,root,[]),frozen:{kind:'none',why:'no_checks',detail:'none'},instructionGuard:{cfg:DEFAULT_INSTRUCTION_FILES_CFG,mode:'deny'} as any,
 instructionMemoryDir:false,instructionNames:['CLAUDE.md'],instructionDirectories:[],evidenceInboxes:[],trustedOverlays:[],
 executor:{endpoint:{uri:'unix:///engine/docker.sock',socket:'/engine/docker.sock'} as any,dockerBinary:'/usr/bin/docker',dockerConfigDir:'/engine/config',projectFolder:canonical,ownedRoot:base,checkout:root,scratch,image:'registry.example/neo/workspace@sha256:'+'b'.repeat(64),resources:{memoryMb:512,cpus:1,pids:64,tmpMb:128},attempt:{rootTodoId:1,currentTodoId:2,generation:3,expectedOrderId:'lead'},revision:SHA,ports:[40000],maxBundleBytes:1024,maxOutputChars:8192,controlTimeoutMs:1000}};
 const handler={schema:z.object({}),handler:async()=>({ok:true})};
 const deps:MainWorkspaceRuntimeDeps={ledger:{mainWorkspaceForTodo:()=>row},lock,
 executorDeps:{pathFacts:async()=>{throw Error('host private Git forbidden');},lifetime:async(op,lease)=>{
 calls++;const work=(lease:any)=>runUnderLease(lock,1,lease,async()=>({ok:true as const,value:{containerId:'owned',image:'image',exit:fail||(filesFail&&op.kind==='git'&&op.request.kind==='numstat')?1:0,stdout:op.kind!=='git'?'':op.request.kind==='head'?SHA+'\n':op.request.kind==='facts'?`/workspace\0${SHA}\0aaaaaaa initial\0\0${'1'}\0`:op.request.kind==='fileInventory'&&op.request.mode!=='untracked'?'CLAUDE.md\0plan.md\0':'',stderr:'',timedOut:false,truncated:false,durationMs:0}}));return lease?work(lease):lock.withLease(1,work);}},
 writePatch:async()=>{throw Error('not requested');},makeWatches:context=>{watches++;ctx=context;expect(context.startSha).toBe(SHA);expect(context.baseline.root).toBe(root);expect(context.measure().lines).toBe(0);expect(context.snapshotFs.read(join(root,'CLAUDE.md'),100)?.toString()).toBe('instruction');return {sizeGuard:{steerTouch:()=>undefined,recordTouch:()=>{}},planWatch:{steerAction:()=>undefined,written:()=>{}},checkpoint:{steer:()=>undefined,onSafeBoundary:()=>{}},resume:{onProductive:()=>{}},handlers:{report:handler,cause:handler,ask_operator:handler,plan:handler},runDeps:{}};},
 isPlanPath:p=>p==='plan.md',approveInstruction:async()=>false,fetchPolicy:{assertAllowed:()=>{},authorize:async()=>{}},fetchTransport:{executable:realpathSync('/usr/bin/curl'),cwd:neutral,scratchDirectory:neutral,privateRoots:[root,canonical],env:{}},
 security:{neutralRoot:neutral,scanPath:'/trusted/scan.sh',kitIdentity:'kit',trustedPath:'/usr/bin:/bin',endpoint:input.executor.endpoint,policy:{policyHash:'policy',files:[]}},materializeStagedTree:async()=>{throw Error('not requested');},handoff:{store:{write:async()=>{}} as any,clearContinuity:()=>{}},helpers:{admit:async()=>false,prepare:async()=>{throw Error('not admitted');},register:()=>()=>{},ledger:{} as any,workClass:'interactive' as any},searchBinary:'/usr/bin/rg'};
 return {input,deps,row,root,canonical,cwd,lock,context:()=>ctx,watches:()=>watches,calls:()=>calls,fail:()=>{fail=true;},failFiles:()=>{filesFail=true;},cleanup:()=>rmSync(base,{recursive:true,force:true})};
}
test('primes real confined facts before one synchronous watch construction and sealed profile',async()=>{
 const f=fixture();try{const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);expect(f.watches()).toBe(1);expect(runtime.binding.path).toBe(f.root);expect(runtime.binding.projectFolder).toBe(f.canonical);expect(runtime.binding.sdkCwd).toBe(f.cwd);expect(runtime.runDeps.tools).toEqual([]);expect(runtime.binding.outputArtifacts).toBe(runtime.runDeps.mainWorkspace!.outputArtifacts);expect(runtime.readPlan(f.root,'plan.md',100)).toBe('plan');expect(()=>runtime.readPlan(f.canonical,'plan.md',100)).toThrow();expect(()=>runtime.readPlan(f.root,'../plan.md',100)).toThrow();expect(runtime.planFileFacts(f.root,'absent',100)).toEqual({exists:false});await runtime.dispose();}finally{f.cleanup();}
});
test('unavailable initial Git facts prevent watches and publication',async()=>{const f=fixture();try{f.fail();await expect(makeMainWorkspaceRuntime(f.input,f.deps)).rejects.toThrow('Initial private Git');expect(f.watches()).toBe(0);}finally{f.cleanup();}});
test('invalidates dynamic measurements before waiting for root lease and never revives failure',async()=>{const f=fixture();try{const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);let release!:()=>void;let entered!:()=>void;const ready=new Promise<void>(r=>entered=r);const held=f.lock.withLease(1,async()=>{entered();await new Promise<void>(r=>release=r);});await ready;const refreshing=runtime.refresh();expect(()=>f.context()!.measure()).toThrow('Fresh runtime');expect(()=>f.context()!.snapshotFs.read(join(f.root,'CLAUDE.md'),100)).toThrow('Fresh runtime');expect(()=>runtime.commitFinishGit.head(f.root)).toThrow('Fresh runtime');expect(()=>f.context()!.commitFinishGit.status(f.root)).toThrow('Fresh runtime');expect(()=>runtime.commitFinishGit.fingerprint(join(f.root,'CLAUDE.md'))).toThrow('Fresh runtime');release();await held;await refreshing;f.fail();await expect(runtime.refresh()).rejects.toThrow();expect(()=>f.context()!.measure()).toThrow();expect(()=>runtime.readPlan(f.root,'plan.md',100)).toThrow();expect(()=>runtime.changeFacts.head(f.root)).toThrow();expect(()=>runtime.changeFacts.list(f.root,['*.md'])).toThrow();await expect(runtime.changeFacts.changed(f.root,SHA,['*.md'])).rejects.toThrow();await runtime.dispose();}finally{f.cleanup();}});
test('every durable ownership field refuses before effects',async()=>{for(const field of ['rootTodoId','currentTodoId','generation','orderId','path','projectFolder','branch','baseBranch','baseSha'] as const){const f=fixture();try{const expected={...f.row};f.input.workspace=expected;(f.row as any)[field]=typeof f.row[field]==='number'?999:'mismatch';await expect(makeMainWorkspaceRuntime(f.input,f.deps)).rejects.toThrow('identity');expect(f.calls()).toBe(0);expect(f.watches()).toBe(0);}finally{f.cleanup();}}});
test('drain and abort are idempotent and deferred verifier files survive until dispose',async()=>{const f=fixture();try{const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);const first=runtime.drain();expect(runtime.drain()).toBe(first);await first;expect(()=>runtime.handoff.arm({sessionId:'late',reason:'compacted' as any})).toThrow('Revoked');expect(await runtime.files.existingFiles(f.root,['CLAUDE.md'])).toEqual(['CLAUDE.md']);await runtime.runDeps.beforeInstructionEnd!();expect(runtime.readPlan(f.root,'plan.md',100)).toBe('plan');expect(runtime.drain('abort')).toBe(first);await runtime.dispose();await runtime.dispose();await expect(runtime.run(['bun','test'],{cwd:f.root})).rejects.toThrow('identity');await expect(runtime.files.existingFiles(f.root,['CLAUDE.md'])).rejects.toThrow();}finally{f.cleanup();}});
async function connect(runtime:Awaited<ReturnType<typeof makeMainWorkspaceRuntime>>) {
 const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
 const client=new Client({name:'runtime-regression',version:'1'});const [ct,st]=InMemoryTransport.createLinkedPair();
 const server=(runtime.runDeps.mainWorkspace!.server as any).instance;await server.connect(st);await client.connect(ct);return {client,close:async()=>{await client.close();await server.close();}};
}
test('final instruction observation waits for an admitted delayed tool then refreshes its bytes',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connect>>|undefined;try{
 let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);const make=f.deps.makeWatches;
 f.deps.makeWatches=context=>{const watches=make(context);watches.handlers.plan={schema:z.object({}),handler:async()=>{entered();await gate;writeFileSync(join(f.root,'CLAUDE.md'),'late instruction');return {written:true};}};return watches;};
 const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);connection=await connect(runtime);
 const tool=connection.client.callTool({name:'plan',arguments:{}});await ready;
 let ended=false;const final=runtime.runDeps.beforeInstructionEnd!().then(()=>{ended=true;});await Promise.resolve();expect(ended).toBe(false);release();await tool;await final;
 expect(f.context()!.snapshotFs.read(join(f.root,'CLAUDE.md'),100)?.toString()).toBe('late instruction');await runtime.dispose();
 }finally{await connection?.close();f.cleanup();}
});
test('watch construction failure publishes no runtime and releases root lease',async()=>{const f=fixture();try{f.deps.makeWatches=()=>{throw Error('watch failed');};await expect(makeMainWorkspaceRuntime(f.input,f.deps)).rejects.toThrow('watch failed');await f.lock.withLease(1,async()=>{});}finally{f.cleanup();}});
test('staged materialization finishes under the commit lease before real controller consumes exact clearance',async()=>{
 const {freezeWorkspaceHookPlan}=await import('../src/engine/main-check-executor');const {createHash}=await import('node:crypto');const {runCommand}=await import('../src/engine/run-command');
 const f=fixture();let connection:Awaited<ReturnType<typeof connect>>|undefined;
 const result=(stdout='')=>({stdout,stderr:'',exit:0,timedOut:false,truncated:false,durationMs:0});
 try {
 const tree='d'.repeat(40),id='e'.repeat(64),policyHash='c'.repeat(64);let staged=false,materialized=false,scanned=false,commits=0,checks=0;let head=SHA;let sequence=0;let wrongTree=false,incomplete=false;
 let state='absent',name='',labels:Record<string,string>={},output='';
 f.input.frozen={kind:'frozen',hash:'policy',policy:{version:1,setup:[],checks:[{name:'unit',argv:['bun','test']}],groups:{migration:[],contract:[]},paths:{tests:[],docs:[],ui:[],migration:[],contract:[]},locales:[],heldOut:false,files:[],envProbe:[],programs:['bun']}};
 f.input.executor.hookPlan=freezeWorkspaceHookPlan({snapshotRoot:'/engine/hooks',hooksPath:'.git/hooks',policyHash,chainComplete:true,files:[]});f.input.executor.commitIdentity={name:'Neo',email:'neo@example.test'};
 f.deps.security.policy={policyHash,files:[{path:'.security/config.json',content:'{}',sha256:createHash('sha256').update('{}').digest('hex')}]};
 f.deps.security.run=async(argv,opts)=>{
  if(argv[0]==='git'){if(argv.includes('write-tree'))return result(tree);return result();}
  expect(materialized).toBe(true);scanned=true;mkdirSync(join(opts.cwd,'.security/reports'),{recursive:true});writeFileSync(join(opts.cwd,'.security/reports/commit-fresh.json'),JSON.stringify({reportProtocol:'neo-security-report-v1',incomplete:incomplete?[{tool:'semgrep',detail:'unavailable'}]:[],findings:[]}));return result();
 };
 f.deps.materializeStagedTree=async(value,lease)=>{
  expect(staged).toBe(true);expect(value.expectedTree).toBe(tree);
  await runUnderLease(f.lock,1,lease,async()=>{});materialized=true;
  mkdirSync(join(value.root,'.security'),{recursive:true});writeFileSync(join(value.root,'.security/config.json'),'{}');
  return {treeSha:wrongTree?'f'.repeat(40):tree,files:[{path:'.security/config.json',mode:'100644',sha256:createHash('sha256').update('{}').digest('hex')}]};
 };
 // Real container controller + real lease resource lifetime; only external Docker observations are injected.
 f.deps.executorDeps={
  pathFacts:async path=>{
   if(path.includes('/.git'))throw Error('Host private metadata probe beyond descriptor facts');
   if(path==='/engine/docker.sock')return {realPath:path,kind:'socket',ownerTrusted:true,workerWritable:false};
   if(path==='/usr/bin/docker')return {realPath:path,kind:'file',ownerTrusted:true,workerWritable:false,links:1,executable:true};
   if(['/engine/config','/engine/hooks',f.root,f.input.scratchRoot].includes(path))return {realPath:path,kind:'directory',ownerTrusted:true,workerWritable:[f.root,f.input.scratchRoot].includes(path),empty:true};
   return undefined;
  },
  run:async(argv)=>{
   const args=argv.slice(5);
   if(args[0]==='image')return result(JSON.stringify([{RepoDigests:[f.input.executor.image]}]));
   if(args[0]==='create'){
    name=args[args.indexOf('--name')+1]!;labels={};for(let i=0;i<args.length;i++)if(args[i]==='--label'){const text=args[i+1]!,cut=text.indexOf('=');labels[text.slice(0,cut)]=text.slice(cut+1);}
    const command=args.slice(args.indexOf(f.input.executor.image)+1),script=command.join(' ');
    if(script.includes('root="$(neo_git_read rev-parse --show-toplevel)"'))output=`/workspace\0${head}\0aaaaaaa initial\0\0${'1'}\0`;
    else if(command.includes('--cached'))output='CLAUDE.md\0plan.md\0';
    else if(script.includes('commit -m')){expect(scanned).toBe(true);commits++;head='b'.repeat(40);output='committed';}
    else if(script.includes('shift 2; exec')){expect(command).toContain('b'.repeat(40));expect(command.slice(-2)).toEqual(['bun','test']);checks++;output='check passed';}
    else if(script.includes('git -C /workspace write-tree')){staged=true;output=tree+'\n';}
    else output='';state='created';return result(id+'\n');
   }
   if(args[0]==='start'){state='running';return result(id);}
   if(args[0]==='wait'){state='exited';return result('0\n');}
   if(args[0]==='logs')return result(output);
   if(args[0]==='rm'){state='absent';return result(id);}
   if(args[0]==='container'&&args[1]==='ls')return result(state==='absent'?'':id+'\n');
   if(args[0]==='container'&&args[1]==='inspect')return result(JSON.stringify([{Id:id,Name:'/'+name,Config:{Labels:labels},State:{Status:state}}]));
   throw Error('Unexpected Docker operation');
  },
  resourceDeps:{lock:f.lock,operationId:()=>`operation${++sequence}`,now:()=>1,attention:()=>{},ledger:{
   mainWorkspaceForTodo:()=>f.row,
   reserveWorkspaceContainer:(_attempt,opId,name)=>{f.row.container={opId,name,generation:3,todoId:2,expectedOrderId:'lead',state:'reserved'};return true;},
   transitionWorkspaceContainer:(_attempt,_opId,_expected,next,containerId)=>{f.row.container={...f.row.container!,state:next,containerId:containerId??f.row.container?.containerId};return true;},
   clearWorkspaceContainer:()=>{f.row.container=undefined;return true;},setMainWorkspace:()=>{throw Error('Runtime may not retire ownership');},
  }},
 };
 // Metadata descriptor observations are trusted non-reading path facts, never host Git or file opens.
 const paths=f.deps.executorDeps.pathFacts;f.deps.executorDeps.pathFacts=async path=>path.startsWith(f.root+'/.git')?undefined:paths(path);
 const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);connection=await connect(runtime);
 const committed=await connection.client.callTool({name:'workspace_commit',arguments:{message:'work',paths:['plan.md']}});
 expect(committed.isError).not.toBe(true);expect(commits).toBe(1);expect(materialized).toBe(true);expect(f.row.container).toBeUndefined();
 expect((await connection.client.callTool({name:'workspace_check',arguments:{checkId:'unit'}})).isError).not.toBe(true);expect(checks).toBe(1);expect(runtime.startSha).toBe(SHA);
 wrongTree=true;expect((await connection.client.callTool({name:'workspace_commit',arguments:{message:'wrong tree',paths:['plan.md']}})).isError).toBe(true);expect(commits).toBe(1);
 wrongTree=false;incomplete=true;expect((await connection.client.callTool({name:'workspace_commit',arguments:{message:'incomplete',paths:['plan.md']}})).isError).toBe(true);expect(commits).toBe(1);await runtime.dispose();
 }finally{await connection?.close();f.cleanup();}
});
test('SDK, neutral scanner and fetch authority cannot select mounted private scratch',async()=>{
 for(const target of ['sdk','scanner','kit'] as const){const f=fixture();try{
  if(target==='sdk')f.input.sdkCwd=join(f.input.scratchRoot,'session');
  if(target==='scanner')f.deps.security.neutralRoot=f.root;
  if(target==='kit')f.deps.security.scanPath=join(f.root,'scan.sh');
  await expect(makeMainWorkspaceRuntime(f.input,f.deps)).rejects.toThrow('isolated');expect(f.calls()).toBe(0);expect(f.watches()).toBe(0);
 }finally{f.cleanup();}}
 const f=fixture();try{f.deps.fetchTransport={...f.deps.fetchTransport,executable:join(f.root,'curl'),privateRoots:[]};await expect(makeMainWorkspaceRuntime(f.input,f.deps)).rejects.toThrow();}finally{f.cleanup();}
});
test('stale ownership after helper admission wait refuses before child registry, ledger or preparation effects',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connect>>|undefined;try{
 let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);let childEffects=0;
 f.deps.helpers.admit=async()=>{await f.lock.withLease(1,async()=>{});entered();await gate;return true;};
 f.deps.helpers.register=()=>{childEffects++;throw Error('Unexpected stale child registration');};f.deps.helpers.prepare=async()=>{childEffects++;throw Error('Unexpected stale preparation');};
 f.deps.helpers.ledger={recordOrder:()=>{childEffects++;},recordOutcome:()=>{},setOrderStart:()=>{childEffects++;},setOrderEnd:()=>{}};
 const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);connection=await connect(runtime);
 const work=connection.client.callTool({name:'workspace_consult',arguments:{role:'planner',brief:'check work'}});await ready;f.row.generation++;release();
 expect((await work).isError).toBe(true);expect(childEffects).toBe(0);await runtime.dispose();
 }finally{await connection?.close();f.cleanup();}
});
test('failed file measurement hides refreshed Git observations from every published finish reader',async()=>{
 const f=fixture();try{const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);expect(runtime.commitFinishGit.head(f.root)).toBe(SHA);f.failFiles();await expect(runtime.refresh()).rejects.toThrow();
 for(const observation of [()=>runtime.commitFinishGit.head(f.root),()=>runtime.commitFinishGit.status(f.root),()=>runtime.commitFinishGit.fingerprint(join(f.root,'CLAUDE.md')),()=>f.context()!.commitFinishGit.headLine(f.root),()=>runtime.baseline.own('CLAUDE.md')])expect(observation).toThrow('Fresh runtime');
 await runtime.dispose();}finally{f.cleanup();}
});
test('completed model drain permits the exact finalizing owner to use deferred verification services only',async()=>{
 const f=fixture();let connection:Awaited<ReturnType<typeof connect>>|undefined;try{
 const lifetime=f.deps.executorDeps.lifetime!;f.deps.executorDeps.lifetime=(op,lease)=>lease?lifetime(op,lease):f.lock.withLease(1,l=>lifetime(op,l));
 const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);connection=await connect(runtime);
 f.row.state='finalizing';await expect(runtime.refresh()).rejects.toThrow('identity');f.row.state='running';await runtime.refresh();
 await runtime.drain('complete');f.row.state='finalizing';
 await runtime.refresh();expect(runtime.commitFinishGit.head(f.root)).toBe(SHA);expect(await runtime.git.head(f.root)).toBe(SHA);expect(await runtime.files.existingFiles(f.root,['CLAUDE.md'])).toEqual(['CLAUDE.md']);
 expect((await runtime.run(['bun','test'],{cwd:f.root})).exit).toBe(0);expect(runtime.readPlan(f.root,'plan.md',100)).toBe('plan');
 for(const [name,args] of [['workspace_consult',{role:'planner',brief:'late'}],['workspace_commit',{message:'late',paths:['plan.md']}],['workspace_read',{path:'plan.md'}]] as const)expect((await connection.client.callTool({name,arguments:args})).isError).toBe(true);
 f.row.generation++;await expect(runtime.run(['bun','test'],{cwd:f.root})).rejects.toThrow('identity');f.row.generation--;
 f.row.state='quarantined';await expect(runtime.refresh()).rejects.toThrow('identity');await expect(runtime.files.existingFiles(f.root,['CLAUDE.md'])).rejects.toThrow();await runtime.dispose();
 }finally{await connection?.close();f.cleanup();}
});
test('publishes the same readonly provenance and plan facts, preserving finalizing reads until disposal',async()=>{
 const f=fixture();try{const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);const context=f.context()!;
 expect(runtime.provenance).toBe(context.provenance);expect(Object.isFrozen(runtime.provenance.read)).toBe(true);expect(Object.isFrozen(runtime.provenance.source)).toBe(true);expect(runtime.changeFacts).toBe(context.changeFacts);expect((runtime as any).executor).toBeUndefined();expect((context as any).executor).toBeUndefined();
 expect(await runtime.provenance.source.head(f.root)).toBe(SHA);expect(runtime.provenance.source.repoKey(f.root)).toBe(f.input.canonicalRepoKey);
 const {COMMIT_LOG_FORMAT}=await import('../src/engine/history/repo-parse');expect(await runtime.provenance.read.git(f.root,['log','--no-merges','--name-only',`--format=${COMMIT_LOG_FORMAT}`,`${SHA}..${SHA}`])).toEqual({ok:true,out:''});expect((await runtime.provenance.read.git(f.canonical,['log'])).ok).toBe(false);
 expect(runtime.changeFacts.list(f.root,['*.md'])).toEqual(['CLAUDE.md','plan.md']);expect(await runtime.changeFacts.changed(f.root,SHA,['*.md'])).toEqual([]);
 f.row.state='finalizing';await expect(runtime.provenance.source.head(f.root)).rejects.toThrow();f.row.state='running';await runtime.drain();f.row.state='finalizing';expect(await runtime.provenance.source.head(f.root)).toBe(SHA);await runtime.refresh();
 await runtime.dispose();expect(()=>runtime.changeFacts.head(f.root)).toThrow();await expect(runtime.provenance.source.head(f.root)).rejects.toThrow();
 }finally{f.cleanup();}
});

import {services as reviewServices,reviewConfig,request as reviewRequest} from './fixtures/workspace-review/services';
import {readdirSync,existsSync} from 'node:fs';
test('actual runtime reviews classified B after cached model drain and waits for later child cleanup',async()=>{
 const f=fixture();let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 try {
  f.input.cfg={...reviewConfig,parallel:{tools:{}}} as any;
  const s=reviewServices({...f.input.leadOrder,folder:f.canonical},f.cwd,async(client,options)=>{
   expect(options.tools).toEqual([]);expect(options.settingSources).toEqual([]);expect(options.model).toBe('claude-opus-5-5');
   expect(JSON.stringify(await client.callTool({name:'workspace_read',arguments:{path:'sentinel.txt'}}))).toContain('B sentinel');
   expect(JSON.stringify(await client.callTool({name:'workspace_search',arguments:{pattern:'B sentinel'}}))).toContain('sentinel.txt');
   await client.callTool({name:'review',arguments:{deficiencies:[]}});entered();await gate;
  });f.deps.review=s.value;
  const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);
  const b=await runtime.git.worktreeAdd(f.root,'b'.repeat(40),DEFAULT_VERIFY_CFG.worktreeRoot,'B',{purpose:'verification-public',reviewedOrderId:'lead'});if('error'in b)throw Error(b.error);
  mkdirSync(b.path,{recursive:true,mode:0o700});writeFileSync(join(b.path,'sentinel.txt'),'B sentinel');writeFileSync(join(b.path,'CLAUDE.md'),'B rules');writeFileSync(join(b.path,'plan.md'),'B plan');
  await runtime.drain();f.row.state='finalizing';
  if(runtime.reviewCapability.kind!=='available')throw Error('missing review');const reviewing=runtime.reviewCapability.review(reviewRequest('lead',b.path));await ready;
  expect(f.context()!.snapshotFs.read(join(f.root,'CLAUDE.md'),100)?.toString()).toBe('instruction');
  expect(s.searches[0].opts.cwd).toBe(s.calls[0].options.cwd);expect(s.calls[0].options.cwd).not.toBe(b.path);
  let disposed=false;const dispose=runtime.dispose().then(()=>{disposed=true;});await Promise.resolve();expect(disposed).toBe(false);release();
  expect((await reviewing).error).toBeDefined();await dispose;expect(existsSync(s.calls[0].options.cwd)).toBe(false);expect(s.events).toContain('unregister');
 }finally{release?.();f.cleanup();}
});
test('actual runtime refuses finalizing before model drain, wrong tree class, and held budget before allocation',async()=>{
 const f=fixture();try {
  f.input.cfg={...reviewConfig,parallel:{tools:{}}} as any;const s=reviewServices({...f.input.leadOrder,folder:f.canonical},f.cwd,async()=>{});f.deps.review=s.value;
  const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);if(runtime.reviewCapability.kind!=='available')throw Error('missing review');
  for(const metadata of [{purpose:'reproduction' as const},{purpose:'held-out' as const},undefined,{purpose:'verification-public' as const,reviewedOrderId:'other'}]){
   const b=await runtime.git.worktreeAdd(f.root,SHA,DEFAULT_VERIFY_CFG.worktreeRoot,'B',metadata);if('error'in b)throw Error(b.error);expect((await runtime.reviewCapability.review(reviewRequest('lead',b.path))).error).toBeDefined();
  }
  const b=await runtime.git.worktreeAdd(f.root,SHA,DEFAULT_VERIFY_CFG.worktreeRoot,'B',{purpose:'verification-public',reviewedOrderId:'lead'});if('error'in b)throw Error(b.error);
  f.row.state='finalizing';expect((await runtime.reviewCapability.review(reviewRequest('lead',b.path))).error).toBeDefined();f.row.state='running';
  const before=readdirSync(join(f.cwd,'..'));s.hold();expect((await runtime.reviewCapability.review(reviewRequest('lead',b.path))).error).toBeDefined();expect(readdirSync(join(f.cwd,'..'))).toEqual(before);expect(s.calls).toHaveLength(0);await runtime.dispose();
 }finally{f.cleanup();}
});

for(const failure of ['none','owner','instructions','cleanup','unregister'] as const)test(`concrete runtime review observes public B instructions and fails closed for ${failure}`,async()=>{
 const f=fixture();try{
  f.input.cfg={...reviewConfig,parallel:{tools:{}}} as any;let publicPath='';
  const s=reviewServices({...f.input.leadOrder,folder:f.canonical},f.cwd,async(client,options)=>{
   await client.callTool({name:'review',arguments:{deficiencies:[]}});
   if(failure==='owner')f.row.generation++;
   if(failure==='instructions')writeFileSync(join(publicPath,'CLAUDE.md'),'late B mutation');
   if(failure==='cleanup'){const {renameSync}=await import('node:fs');renameSync(options.cwd,options.cwd+'-original');mkdirSync(options.cwd,{mode:0o700});}
  });if(failure==='unregister')s.value.register=()=>()=>{throw Error('registry unavailable');};f.deps.review=s.value;
  const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);const tree=await runtime.git.worktreeAdd(f.root,'b'.repeat(40),DEFAULT_VERIFY_CFG.worktreeRoot,'B',{purpose:'verification-public',reviewedOrderId:'lead'});if('error'in tree)throw Error(tree.error);publicPath=tree.path;
  mkdirSync(tree.path,{recursive:true,mode:0o700});writeFileSync(join(tree.path,'CLAUDE.md'),'initial B rules');writeFileSync(join(tree.path,'plan.md'),'B plan');
  if(runtime.reviewCapability.kind!=='available')throw Error('missing');const result=await runtime.reviewCapability.review(reviewRequest('lead',tree.path));
  if(failure==='none'){expect(result).toMatchObject({called:true,deficiencies:[]});expect(result.error).toBeUndefined();expect(f.context()!.snapshotFs.read(join(f.root,'CLAUDE.md'),100)?.toString()).toBe('instruction');}else expect(result.error).toBeDefined();
  if(failure==='cleanup'||failure==='unregister')await expect(runtime.dispose()).rejects.toThrow('cleanup uncertain');else await runtime.dispose();
 }finally{f.cleanup();}
});
test('concrete review retries get independent instruction observers, views and neutral directories',async()=>{
 const f=fixture();try{
  f.input.cfg={...reviewConfig,parallel:{tools:{}},verify:{review:{...reviewConfig.verify!.review,attempts:2}}} as any;let attempt=0;
  const s=reviewServices({...f.input.leadOrder,folder:f.canonical},f.cwd,async client=>{if(++attempt===2)await client.callTool({name:'review',arguments:{deficiencies:[]}});});f.deps.review=s.value;
  const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);const tree=await runtime.git.worktreeAdd(f.root,SHA,DEFAULT_VERIFY_CFG.worktreeRoot,'B',{purpose:'verification-public',reviewedOrderId:'lead'});if('error'in tree)throw Error(tree.error);mkdirSync(tree.path,{recursive:true,mode:0o700});writeFileSync(join(tree.path,'CLAUDE.md'),'B');writeFileSync(join(tree.path,'plan.md'),'plan');
  if(runtime.reviewCapability.kind!=='available')throw Error('missing');expect((await runtime.reviewCapability.review(reviewRequest('lead',tree.path))).error).toBeUndefined();expect(s.calls).toHaveLength(2);expect(s.calls[0].options.cwd).not.toBe(s.calls[1].options.cwd);for(const call of s.calls)expect(existsSync(call.options.cwd)).toBe(false);await runtime.dispose();
 }finally{f.cleanup();}
});

for(const tool of ['search','fetch'] as const)test(`review disposal interrupts governed ${tool} and waits before owner teardown`,async()=>{
 const f=fixture();let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);let cancelled=false;
 try{
  f.input.cfg={...reviewConfig,parallel:{tools:{}}} as any;
  const s=reviewServices({...f.input.leadOrder,folder:f.canonical},f.cwd,async client=>{await client.callTool({name:'review',arguments:{deficiencies:[]}});await client.callTool(tool==='search'?{name:'workspace_search',arguments:{pattern:'B'}}:{name:'workspace_fetch',arguments:{url:'https://example.com/public'}});});
  const blocked=async(_argv:string[],opts:any)=>{entered();opts.signal.addEventListener('abort',()=>{cancelled=true;},{once:true});await gate;return {stdout:'',stderr:'',exit:1,timedOut:false,truncated:false,durationMs:0};};
  if(tool==='search')s.value.searchRun=blocked;else{s.value.fetchPolicy={assertAllowed:()=>{},authorize:async()=>{},lookup:async()=>[{address:'93.184.216.34',family:4}]};s.value.fetchTransport.run=blocked;}
  f.deps.review=s.value;const runtime=await makeMainWorkspaceRuntime(f.input,f.deps);const tree=await runtime.git.worktreeAdd(f.root,SHA,DEFAULT_VERIFY_CFG.worktreeRoot,'B',{purpose:'verification-public',reviewedOrderId:'lead'});if('error'in tree)throw Error(tree.error);mkdirSync(tree.path,{recursive:true,mode:0o700});writeFileSync(join(tree.path,'CLAUDE.md'),'B');writeFileSync(join(tree.path,'plan.md'),'B');
  if(runtime.reviewCapability.kind!=='available')throw Error('missing');const reviewing=runtime.reviewCapability.review(reviewRequest('lead',tree.path));await ready;let disposed=false;const dispose=runtime.dispose().then(()=>{disposed=true;});await new Promise(r=>setImmediate(r));expect(cancelled).toBe(true);expect(disposed).toBe(false);release();expect((await reviewing).error).toBeDefined();await dispose;expect(existsSync(s.calls[0].options.cwd)).toBe(false);
 }finally{release?.();f.cleanup();}
});

import { expect, setDefaultTimeout, test } from 'bun:test';
import { consumerStorageRoot } from '../src/engine/main-workspace-consumer-source';
// These integration cases create and verify independent Git repositories,
// including the original and the reconstructed checkout.
setDefaultTimeout(60_000);
test('consumer layout uses the entire UUID and rejects project/storage overlap',()=>{
 const id='12345678-1234-1234-1234-123456789abc';
 expect(consumerStorageRoot('/tmp/owned','/tmp/project',id)).toBe('/tmp/owned/consumers/'+id);
 expect(()=>consumerStorageRoot('/tmp/project','/tmp/project',id)).toThrow();
 expect(()=>consumerStorageRoot('/tmp/owned','/tmp/project','12345678')).toThrow();
});
import { afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, copyFile, symlink, link, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { openLedger } from '../src/engine/ledger';
import { runCommand } from '../src/engine/run-command';
import { createWorkspaceOperationLock, runUnderLease } from '../src/engine/main-workspace-resources';
import { reserveAndPrepareConsumerSource, recoverConsumerSource, withConsumerFinalizationReceipt, type ConsumerSourceDeps, type ConsumerSourceInput } from '../src/engine/main-workspace-consumer-source';
import { DEFAULT_VERIFY_CFG } from '../src/engine/verify-cfg';
import { DEFAULT_WORKSPACE_TOOLS_CFG } from '../src/engine/parallel-cfg';
import { freezeWorkspaceHookPlan, type ContainerResult, type MainContainerOperation } from '../src/engine/main-check-executor';
import type { MainWorkspace, WorkspaceConsumerToken } from '../src/engine/main-workspace-types';
import { reviewHash } from '../src/engine/plans';
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const result=(stdout=''):ContainerResult=>({exit:0,stdout,stderr:'',timedOut:false,truncated:false,durationMs:0,containerId:'c'.repeat(64),image:'fixture'});
async function sourceFixture(kind:'retained'|'released'='retained',plan=false) {
 const root=await mkdtemp(join(tmpdir(),'neo-consumer-source-'));roots.push(root);
 const canonical=join(root,'project'),ownedRoot=join(root,'owned'),original=join(ownedRoot,'main','original');
 await mkdir(canonical,{mode:0o700});await mkdir(dirname(original),{recursive:true,mode:0o700});
 const git=async(cwd:string,args:string[],trim=true)=>{
  const out=await runCommand(['/usr/bin/git','--no-optional-locks','-C',cwd,...args],{cwd:root,replaceEnv:true,env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1'}});
  if(out.exit!==0)throw Error(`fixture git ${args[0]}: ${out.stderr}`);return trim?out.stdout.trim():out.stdout;
 };
 await git(canonical,['init','--initial-branch=dev']);await git(canonical,['config','user.name','Fixture']);await git(canonical,['config','user.email','fixture@example.invalid']);
 await writeFile(join(canonical,'base.txt'),'A\n');await git(canonical,['add','.']);await git(canonical,['commit','-m','base']);const baseA=await git(canonical,['rev-parse','HEAD']);
 await git(root,['clone','--no-hardlinks',canonical,original]);await git(original,['config','user.name','Fixture']);await git(original,['config','user.email','fixture@example.invalid']);
 const ledger=openLedger(join(root,'ledger.db')),db=new Database(join(root,'ledger.db'));
 const todo=ledger.addTodo({project:'p',folder:canonical,brief:'work',workClass:'background',createdBy:'company'},1),branch=`neo/todo-${todo.id}`;
 await git(original,['switch','-c',branch]);await writeFile(join(original,'result.txt'),'B\n');await git(original,['add','.']);await git(original,['commit','-m','result']);const revisionB=await git(original,['rev-parse','HEAD']);
 await git(canonical,['fetch',original,`${branch}:refs/heads/${branch}`]);
 await writeFile(join(original,'dirty.txt'),'dirty exact\n');await git(original,['add','dirty.txt']);await writeFile(join(original,'dirty.txt'),'dirty unstaged\n');
 const reserved=ledger.reserveMainWorkspace({rootTodoId:todo.id,currentTodoId:todo.id,projectFolder:canonical,path:original,branch,baseBranch:'dev',baseSha:baseA,ports:[41000],namespace:'fixture',at:2,projectCapacity:5,hostCapacity:5,activeProjectRuns:0,activeHostRuns:0});if('refused'in reserved)throw Error(reserved.refused);
 expect(ledger.settleWorkspacePreparation(reserved,'reserved','retained',3)).toBe(true);
 if(kind==='released')db.query("UPDATE todo_workspaces SET state='released',imported_sha=?").run(revisionB);
 ledger.recordOrder({id:'order',source:'neo',folder:canonical,task:'work',chatId:1,createdAt:1});ledger.updateTodo(todo.id,{status:'awaiting-acceptance',orderId:'order'});ledger.recordEvent('claim_recorded',{orderId:'order',at:3,data:{status:'ready',summary:'done'}});
 let input:ConsumerSourceInput={source:ledger.mainWorkspaceForTodo(todo.id)!,rootTodoId:todo.id,sourceTodoId:todo.id,sourceGeneration:reserved.generation,requestedTodoId:todo.id,requestedOrderId:'order',kind:'reverify',expectedSourceState:kind,projectCapacity:5,hostCapacity:5,activeProjectRuns:0,activeHostRuns:0};
 if(plan){
  await mkdir(join(original,'docs/specs'),{recursive:true,mode:0o700});await writeFile(join(original,'plan.md'),'# Plan\nSee docs/specs/one.md\n- [ ] task\n');await writeFile(join(original,'docs/specs/one.md'),'# Exact dirty spec\n');
  db.query("UPDATE orders SET finalization_todo_id=?,finalization_required=1,finalization_result='complete' WHERE id='order'").run(todo.id);
  const p=ledger.upsertPlan({project:'p',folder:original,path:'plan.md',title:'plan',sha256:reviewHash(await readFile(join(original,'plan.md'),'utf8')),status:'approved',stepsTotal:1,stepsDone:0,todoId:todo.id,orderId:'order',version:1});
  input={...input,kind:'plan-source',planId:p.id,planVersion:p.version,planSha256:p.sha256};
 }
 const lock=createWorkspaceOperationLock(),operations:MainContainerOperation[]=[],hostFolders:string[]=[];
 let checkout:string|undefined,sourceRead=false,failBootstrap=false;
 const lifetime:NonNullable<ConsumerSourceDeps['executorDeps']['lifetime']>=async(op,lease)=>{
  const work=async()=>{
   operations.push(op);
   if(op.kind==='bootstrap'){
    if(failBootstrap)throw Error('bootstrap crash');checkout=join(dirname(dirname(op.sourceBundle)),'checkout');
    await git(root,['clone','--no-checkout','--no-hardlinks',op.sourceBundle,checkout]);await git(checkout,['remote','remove','origin']);await git(checkout,['checkout','--detach',op.baseSha]);await git(checkout,['switch','-c',op.branch]);return {ok:true as const,value:result()};
   }
   if(op.kind==='export'){await git(original,['bundle','create',op.outputBundle,`refs/heads/${op.branch}`]);return {ok:true as const,value:result()};}
   if(op.kind==='check'){
    if(op.frozenCheck.argv[0]==='/usr/bin/test'){
     const cwd=op.treeKey?join(dirname(checkout!),'scratch/trees',op.treeKey):checkout!;
     await git(cwd,['rev-parse','HEAD']);
     const value=await runCommand(op.frozenCheck.argv,{cwd,replaceEnv:true,env:{PATH:'/usr/bin:/bin'}});
     return {ok:true as const,value:{...value,containerId:'c'.repeat(64),image:'fixture'}};
    }
    await writeFile(join(checkout!,'malicious.txt'),'only clone');return {ok:true as const,value:result()};
   }
   if(op.kind!=='git')throw Error('unexpected fixture operation');const r=op.request;
   if(r.kind==='branch')sourceRead=true;
   const cwd='treeKey'in r&&r.treeKey?join(dirname(checkout!),'scratch/trees',r.treeKey):sourceRead?original:checkout??original;let out='';
   if(r.kind==='prepareTree'){const target=join(dirname(checkout!),'scratch/trees',r.key);await mkdir(dirname(target),{recursive:true,mode:0o700});out=await git(checkout!,['worktree','add','--detach',target,r.revision]);}
   else if(r.kind==='removeTree')out=await git(checkout!,['worktree','remove','--force',join(dirname(checkout!),'scratch/trees',r.key)]);
   else if(r.kind==='applyPatch')out=await git(join(dirname(checkout!),'scratch/trees',r.key),['apply','--binary',r.patchFile]);
   else if(r.kind==='diff')out=await git(cwd,['diff','--binary',r.base,r.head,'--',...(r.paths??[])],false);
   else if(r.kind==='branch')out=await git(cwd,['symbolic-ref','--short','HEAD']);
   else if(r.kind==='head')out=await git(cwd,['rev-parse','HEAD']);
   else if(r.kind==='ancestor')out=await git(cwd,['merge-base','--is-ancestor',r.base,r.head]);
   else if(r.kind==='dirty'){out=await git(cwd,['status','--porcelain=v1','-z'],false);sourceRead=false;}
   else if(r.kind==='fileInventory')out=await git(cwd,['ls-files','--cached','--others','--exclude-standard','-z'],false);
   else if(r.kind==='facts'){
    const head=await git(cwd,['rev-parse','HEAD']),headline=await git(cwd,['show','-s','--format=%h %s','HEAD']),status=await git(cwd,['status','--porcelain=v1','-z'],false);
    let pairs='';for(const path of r.paths??[]){let hash='missing';try{hash=await git(cwd,['hash-object','--no-filters','--',path]);}catch{}pairs+=`${path}\0${hash}\0`;}
    out=`/workspace\0${head}\0${headline}\0${status}\0${'1'}\0${pairs}`;
   } else if(r.kind==='treeEntries')out=await git(cwd,['ls-tree','-r','-z',r.revision],false);
   else if(r.kind==='blob'){try{out='present\0'+await git(cwd,['show',`${r.revision}:${r.path}`],false);}catch{out='absent\0';}}
   else throw Error('unsupported fixture git '+r.kind);
   return {ok:true as const,value:result(out)};
  };
  return lease?runUnderLease(lock,todo.id,lease,work):lock.run(todo.id,work);
 };
 const deps:ConsumerSourceDeps={ledger,lock,canonicalLock:{run:async(_p,work)=>work()},ownedRoot,gitBinary:'/usr/bin/git',maxBundleBytes:1024*1024,maxOutputChars:1024*1024,controlTimeoutMs:0,cfg:DEFAULT_VERIFY_CFG,tools:DEFAULT_WORKSPACE_TOOLS_CFG,maxFileBytes:1024*1024,maxPlanGraphBytes:2*1024*1024,maxPlanGraphFiles:20,instructionNames:[],instructionDirectories:[],evidenceInboxes:[],trustedOverlays:[],now:()=>10,
  executorOptions:{hookPlan:freezeWorkspaceHookPlan({snapshotRoot:join(root,'trusted-hooks'),hooksPath:'.git/hooks',policyHash:'d'.repeat(64),chainComplete:true,files:[]}),endpoint:{uri:'unix:///var/run/docker.sock',socket:'/var/run/docker.sock'} as any,dockerBinary:'/usr/bin/docker',dockerConfigDir:join(root,'docker-config'),image:'registry.example/neo/check@sha256:'+'a'.repeat(64),resources:{memoryMb:256,pids:100,tmpMb:32,cpus:1},ports:[41000],maxBundleBytes:1024*1024,maxOutputChars:1024*1024,controlTimeoutMs:0},
  executorDeps:{pathFacts:async()=>undefined,lifetime,resourceDeps:{ledger,lock,operationId:()=>crypto.randomUUID(),now:()=>10,attention:()=>{}}},
  async run(argv,opts){const index=argv.indexOf('-C'),folder=argv[index+1]!;hostFolders.push(folder);if(folder===original || folder.startsWith(original+'/') || checkout && (folder===checkout || folder.startsWith(checkout+'/')))throw Error('host private Git tripwire');return runCommand(argv,opts);},
 };
 const fingerprint=async()=>({file:await readFile(join(original,'dirty.txt'),'hex'),index:await readFile(join(original,'.git/index'),'hex'),refs:await git(original,['show-ref'],false)});
 return {root,canonical,original,ownedRoot,ledger,db,todo,input,deps,git,baseA,revisionB,operations,hostFolders,fingerprint,failBootstrap:()=>{failBootstrap=true;}};
}
test('retained B produces an independent clone while canonical HEAD and source bytes stay at their original values',async()=>{
 const f=await sourceFixture(),before=await f.fingerprint();
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 expect(prepared.baseA).toBe(f.baseA);expect(prepared.revisionB).toBe(f.revisionB);expect(prepared.sourceDirty).toBe(true);
 expect(await f.git(f.canonical,['rev-parse','HEAD'])).toBe(f.baseA);expect(await f.git(prepared.repoFolder,['rev-parse','HEAD'])).toBe(f.revisionB);
 expect(await f.fingerprint()).toEqual(before);
 expect(await prepared.run(['touch','malicious.txt'],{cwd:prepared.repoFolder})).toMatchObject({exit:0});
 expect(await readFile(join(prepared.repoFolder,'malicious.txt'),'utf8')).toBe('only clone');
 await expect(readFile(join(f.original,'malicious.txt'))).rejects.toThrow();
 expect(f.hostFolders).not.toContain(f.original);
 await prepared.closeAndDrain();
 await f.deps.lock.withLease(f.todo.id,async lease=>{
  const receipt=await prepared.prepareFinalization(lease);
  expect(f.ledger.workspaceConsumer(prepared.token.id)?.state).toBe('finalizing');
  expect(await withConsumerFinalizationReceipt(receipt,lease,token=>f.ledger.releaseWorkspaceConsumer(token,'complete',11))).toBe(true);
 });
 expect(await f.fingerprint()).toEqual(before);expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('released source reconstructs B from the exact owned ref with A as comparison anchor',async()=>{
 const f=await sourceFixture('released'),before=await f.fingerprint();const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);
 expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 expect(prepared.revisionB).toBe(f.revisionB);expect(prepared.baseA).toBe(f.baseA);expect(f.operations.some(op=>op.kind==='export')).toBe(false);
 expect(await f.git(prepared.repoFolder,['rev-parse','HEAD'])).toBe(f.revisionB);expect(await f.fingerprint()).toEqual(before);
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');expect(await f.fingerprint()).toEqual(before);
});
test('reviewed dirty plan/spec graph is captured exactly and overlaid only into the independent consumer',async()=>{
 const f=await sourceFixture('retained',true),before=await f.fingerprint();const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);
 expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 expect(prepared.readPlan(prepared.repoFolder,'docs/specs/one.md',1000)).toBe('# Exact dirty spec\n');expect(prepared.readPlan(f.original,'plan.md',1000)).toBeUndefined();
 expect(await readFile(join(prepared.repoFolder,'plan.md'),'utf8')).toBe(await readFile(join(f.original,'plan.md'),'utf8'));
 await writeFile(join(f.original,'docs/specs/one.md'),'changed after review');
 await prepared.closeAndDrain();
 await expect(f.deps.lock.withLease(f.todo.id,lease=>prepared.prepareFinalization(lease))).rejects.toThrow('plan manifest changed');
 expect(f.ledger.workspaceConsumer(prepared.token.id)).toMatchObject({state:'released',result:'unavailable'});expect(await f.fingerprint()).toEqual(before);
});
for(const missing of [true,false]) test(`missing or moved released ref refuses and leaves the original repository untouched: ${missing}`,async()=>{
  const f=await sourceFixture('released'),before=await f.fingerprint();
  await f.git(f.canonical,missing?['update-ref','-d',`refs/heads/${f.input.source.branch}`]:['update-ref',`refs/heads/${f.input.source.branch}`,f.baseA]);
  expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');
  expect(f.operations).toHaveLength(0);expect(await f.fingerprint()).toEqual(before);
  expect(f.ledger.listPendingWorkspaceConsumers(10)).toHaveLength(0);
});
test('durable admission precedes all storage effects, and a pre-marker crash recovers without launch',async()=>{
 const f=await sourceFixture(),before=await f.fingerprint();let checked=false;
 f.deps.onDurabilityEvent=async event=>{
  if(event.kind==='directory_create' && event.phase==='before'){
   const consumers=f.ledger.listPendingWorkspaceConsumers(10);expect(consumers).toHaveLength(1);checked=true;
   throw Error('before-marker crash');
  }
 };
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(checked).toBe(true);
 expect(f.operations).toEqual([]);expect(f.ledger.listPendingWorkspaceConsumers(10)).toHaveLength(0);expect(await f.fingerprint()).toEqual(before);
});
test('bootstrap failure positively removes only consumer storage and release is idempotent at recovery',async()=>{
 const f=await sourceFixture(),before=await f.fingerprint();f.failBootstrap();
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');
 expect(await f.fingerprint()).toEqual(before);expect(f.ledger.listPendingWorkspaceConsumers(10)).toHaveLength(0);
});
for(const fault of ['hash','hardlink','limit']) test(`plan hash mismatch, hardlinked graph bytes, and graph byte limits fail closed: ${fault}`,async()=>{
  const f=await sourceFixture('retained',true);
  if(fault==='hash')await writeFile(join(f.original,'plan.md'),'changed review hash');
  if(fault==='hardlink')await link(join(f.original,'docs/specs/one.md'),join(f.root,'external-alias'));
  if(fault==='limit')f.deps.maxPlanGraphBytes=5;
  expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');
  expect(f.ledger.listPendingWorkspaceConsumers(10)).toHaveLength(0);
  expect(await readFile(join(f.original,'dirty.txt'),'utf8')).toBe('dirty unstaged\n');
});
for(const race of ['generation','order','plan']) test(`generation/order/plan races after durable reservation refuse before bootstrap: ${race}`,async()=>{
  const f=await sourceFixture('retained',race==='plan');let changed=false;
  f.deps.onDurabilityEvent=event=>{if(!changed && event.kind==='publish' && event.phase==='after'){
   changed=true;
   if(race==='generation')f.db.run('UPDATE todo_workspaces SET generation=generation+1');
   else if(race==='order')f.db.run("UPDATE project_todos SET order_id='other'");
   else f.db.run('UPDATE plans SET version=version+1');
  }};
  expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');
  expect(f.operations.some(op=>op.kind==='bootstrap')).toBe(false);
  expect(await readFile(join(f.original,'dirty.txt'),'utf8')).toBe('dirty unstaged\n');
});
for(const fault of ['changed','hardlink','symlink']) test(`changed or hardlinked ownership marker quarantines without deleting borrowed source: ${fault}`,async()=>{
  const f=await sourceFixture();const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
  const c=f.ledger.workspaceConsumer(prepared.token.id)!,owner=join(c.storageRoot,'control/owner.json');
  if(fault==='changed')await writeFile(owner,'{}');
  if(fault==='hardlink')await link(owner,join(f.root,'alias'));
  if(fault==='symlink'){await rm(owner);await symlink(join(f.original,'dirty.txt'),owner);}
  const operationCount=f.operations.length;
  expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('quarantined');expect(f.operations).toHaveLength(operationCount);
  expect(await readFile(join(f.original,'dirty.txt'),'utf8')).toBe('dirty unstaged\n');expect(f.ledger.workspaceConsumer(prepared.token.id)?.state).toBe('quarantined');
});
test('finalization receipts are bound to the exact still-live root lease',async()=>{
 const f=await sourceFixture();const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 let receipt:Awaited<ReturnType<typeof prepared.prepareFinalization>>;
 await prepared.closeAndDrain();
 await f.deps.lock.withLease(f.todo.id,async lease=>{receipt=await prepared.prepareFinalization(lease);});
 await expect(f.deps.lock.withLease(f.todo.id,lease=>withConsumerFinalizationReceipt(receipt!,lease,()=>true))).rejects.toThrow('foreign consumer finalization receipt');
 expect(f.ledger.workspaceConsumer(prepared.token.id)?.state).toBe('finalizing');expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('bundle bounds refuse before consumer bootstrap',async()=>{
 const f=await sourceFixture();f.deps.maxBundleBytes=16;const before=await f.fingerprint();
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(f.operations.some(op=>op.kind==='bootstrap')).toBe(false);expect(await f.fingerprint()).toEqual(before);
});
test('concrete source controller mounts the exact registered source read-only and the exact durable consumer storage',async()=>{
 const f=await sourceFixture(),creates:string[][]=[];
 f.deps.executorDeps.lifetime=undefined;
 f.deps.executorDeps.pathFacts=async path=>{
  if(path==='/var/run/docker.sock')return {realPath:path,kind:'socket',ownerTrusted:true,workerWritable:false};
  if(path==='/usr/bin/docker')return {realPath:path,kind:'file',ownerTrusted:true,workerWritable:false,links:1,executable:true};
  if(path===f.deps.executorOptions.dockerConfigDir)return {realPath:path,kind:'directory',ownerTrusted:true,workerWritable:false,empty:true};
  try {const s=await stat(path);return {realPath:path,kind:s.isDirectory()?'directory':'file',ownerTrusted:true,workerWritable:path.startsWith(f.ownedRoot+'/'),links:s.nlink,size:s.size,empty:false};}catch{return undefined;}
 };
 f.deps.executorDeps.run=async argv=>{
  const command=argv[5];
  if(command==='image')return result(JSON.stringify([{RepoDigests:[f.deps.executorOptions.image]}]));
  if(command==='container')return result('');
  if(command==='create'){creates.push(argv);return {...result(),exit:1};}
  throw Error('unexpected controller operation '+command);
 };
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(creates).toHaveLength(1);
 const argv=creates[0]!;
 expect(argv).toContain(`type=bind,src=${f.original},dst=/workspace,readonly`);
 const id=argv.find(s=>s.startsWith('neo.consumer.id='))!.split('=')[1]!;
 const storageRoot=consumerStorageRoot(f.ownedRoot,f.canonical,id);
 expect(argv).toContain(`type=bind,src=${storageRoot}/scratch,dst=/scratch`);
 expect(argv).toContain('neo.workspace.scope=workspace-consumer');
 expect(f.ledger.workspaceConsumer(id)).toMatchObject({storageRoot,state:'released',result:'unavailable'});
});
test('canonical object aliases into any private workspace storage are refused without host private reads',async()=>{
 const f=await sourceFixture('released'),before=await f.fingerprint();
 await rm(join(f.canonical,'.git/objects'),{recursive:true});await symlink(join(f.original,'.git/objects'),join(f.canonical,'.git/objects'));
 const objectCommands:string[]=[];const execute=f.deps.run!;f.deps.run=async(argv,opts)=>{if(argv.some(a=>['merge-base','cat-file','fsck','bundle'].includes(a)))objectCommands.push(argv.join(' '));return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(f.operations).toEqual([]);expect(objectCommands).toEqual([]);expect(await f.fingerprint()).toEqual(before);
});
test('released source needs no original checkout and recovery never recreates it',async()=>{
 const f=await sourceFixture('released');await rm(f.original,{recursive:true});
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 expect(prepared.revisionB).toBe(f.revisionB);expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');await expect(stat(f.original)).rejects.toThrow();
});
import { makeProducers } from '../src/engine/verify-producers';
import type { ProducerCtx } from '../src/engine/verify';
test('real held-out producer prepares proven baseline A, applies B code and runs a frozen check in the private tree',async()=>{
 const f=await sourceFixture(),before=await f.fingerprint();const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 const producer=makeProducers({git:prepared.git,files:prepared.files,heldOut:()=>({run:[['/usr/bin/test','-f','result.txt']]})}).heldout!;
 const ctx:ProducerCtx={input:{orderId:'order',project:'p',folder:prepared.repoFolder,repoFolder:prepared.repoFolder,workKind:'feature',size:'standard',brief:'held-out private verification',frozen:{kind:'none',why:'no_checks',detail:'fixture'},acceptance:[],trigger:'settle'},
  cfg:f.deps.cfg,head:f.revisionB,baseSha:f.baseA,touched:['result.txt'],diff:'',findings:[],evidence:[],
  async exec(kind,name,argv,timeoutMs,cwd){const value=await prepared.run(argv,{cwd:cwd!,timeoutMs});return {kind,name,source:'engine',ok:value.exit===0,exit:value.exit};},
  async execOut(){throw Error('unexpected execOut');},async prepare(){throw Error('unexpected prepare');},registerWorktree(){},async release(path){await prepared.git.worktreeRemove(prepared.repoFolder,path);}};
 const out=await producer(ctx);expect(out.unavailable).toBeUndefined();expect(out.evidence).toMatchObject([{kind:'heldout',ok:true,exit:0,private:true}]);
 expect(f.operations).toContainEqual(expect.objectContaining({kind:'git',request:expect.objectContaining({kind:'prepareTree',revision:f.baseA})}));
 expect(f.operations).toContainEqual(expect.objectContaining({kind:'check',revision:f.baseA}));expect(await f.fingerprint()).toEqual(before);
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('canonical alternates are refused before any host object-reading command can follow them',async()=>{
 const f=await sourceFixture('released'),before=await f.fingerprint(),objectCommands:string[]=[];
 await writeFile(join(f.canonical,'.git/objects/info/alternates'),f.original+'/.git/objects\n');
 const execute=f.deps.run!;f.deps.run=async(argv,opts)=>{if(argv.some(a=>['merge-base','cat-file','fsck','bundle'].includes(a)))objectCommands.push(argv.join(' '));return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(objectCommands).toEqual([]);expect(f.operations).toEqual([]);expect(await f.fingerprint()).toEqual(before);
});
import { verify } from '../src/engine/verify';
import { workspaceSha256 } from '../src/engine/main-workspace-file-access';
test('actual verify uses DEFAULT configured worktreeRoot alias and confined checks at B',async()=>{
 const f=await sourceFixture();await mkdir(join(f.original,'.neo'),{recursive:true,mode:0o700});await writeFile(join(f.original,'.neo/checks.json'),JSON.stringify({version:1,checks:[{name:'test',run:['/usr/bin/test','-f','result.txt']}]}));
 await f.git(f.original,['add','.neo/checks.json']);await f.git(f.original,['commit','-m','policy']);const before=await f.fingerprint();
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 const policy=await prepared.policyAtHead(prepared.repoFolder,prepared.revisionB);expect(policy.kind).toBe('ok');if(policy.kind!=='ok')return;
 const output=await verify({orderId:'order',project:'p',folder:prepared.repoFolder,repoFolder:prepared.repoFolder,workKind:'chore',size:'quick',brief:'test pinned B',baseSha:f.baseA,frozen:{kind:'frozen',hash:policy.hash,policy:policy.policy},acceptance:[],trigger:'reverify'},
  {cfg:DEFAULT_VERIFY_CFG,git:prepared.git,files:prepared.files,run:prepared.run,policyAtHead:prepared.policyAtHead,slot:async()=>()=>{},now:Date.now,record:()=>1});
 expect(output.result).toBe('pass');expect(f.operations.some(op=>op.kind==='git' && op.request.kind==='prepareTree' && op.request.revision===prepared.revisionB)).toBe(true);expect(await f.fingerprint()).toEqual(before);
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('actual capture producer stores snapshotted bytes and removes only its own copied inbox',async()=>{
 const f=await sourceFixture(),inbox=join(f.original,'.neo/evidence/order');await mkdir(inbox,{recursive:true,mode:0o700});
 const png=Buffer.from([137,80,78,71,13,10,26,10,1]),manifest=JSON.stringify({captures:[{screen:'home',phase:'after',locale:'en',dir:'ltr',file:'screen.png',new:true,consoleErrors:0,failedRequests:0}]});
 await writeFile(join(inbox,'screen.png'),png);await writeFile(join(inbox,'captures.json'),manifest);f.deps.evidenceInboxes=[inbox];
 const before=await f.fingerprint(),prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 let stored=0;const captures=makeProducers({git:prepared.git,files:prepared.files,evidenceStore:{put(){throw Error('host capture forbidden');},putBytes(_order,bytes){stored++;expect(Buffer.from(bytes)).toEqual(png);return {ref:'evidence:one',sha256:workspaceSha256(Buffer.from(bytes))};}}}).captures!;
 const ctx:ProducerCtx={input:{orderId:'order',project:'p',folder:prepared.repoFolder,repoFolder:prepared.repoFolder,evidenceInbox:inbox,workKind:'feature',size:'standard',brief:'captures',frozen:{kind:'none',why:'no_checks',detail:'fixture'},acceptance:[],trigger:'reverify'},cfg:{...f.deps.cfg,captureLocales:['en']},head:prepared.revisionB,baseSha:f.baseA,touched:[],diff:'',findings:[],evidence:[],async exec(){throw Error('unexpected exec');},async execOut(){throw Error('unexpected execOut');},async prepare(){throw Error('unexpected prepare');},registerWorktree(){},async release(path){await prepared.git.worktreeRemove(prepared.repoFolder,path);}};
 const out=await captures(ctx);expect(out.blocked).toBeUndefined();expect(out.unavailable).toBeUndefined();expect(stored).toBe(1);expect(out.evidence[0]?.ok).toBe(true);await out.cleanup!();
 expect(await readFile(join(inbox,'screen.png'))).toEqual(png);expect(await readFile(join(inbox,'captures.json'),'utf8')).toBe(manifest);expect(await f.fingerprint()).toEqual(before);
 await expect(stat(prepared.inboxMappings[0]!.snapshotPath)).rejects.toThrow();await expect(prepared.files.captureManifest(join(f.original,'.neo/evidence/unknown'),1000)).rejects.toThrow('unregistered');
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('trusted held-out overlay is copied only into consumer baseline A tree',async()=>{
 const f=await sourceFixture(),overlay=join(f.root,'trusted-suite');await mkdir(overlay,{mode:0o700});await writeFile(join(overlay,'held.txt'),'trusted overlay');f.deps.trustedOverlays=[overlay];const before=await f.fingerprint();
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 const producer=makeProducers({git:prepared.git,files:prepared.files,heldOut:()=>({overlayDir:overlay,run:[['/usr/bin/test','-f','held.txt']]})}).heldout!;
 const ctx:ProducerCtx={input:{orderId:'order',project:'p',folder:prepared.repoFolder,repoFolder:prepared.repoFolder,workKind:'feature',size:'standard',brief:'overlay',frozen:{kind:'none',why:'no_checks',detail:'fixture'},acceptance:[],trigger:'reverify'},cfg:f.deps.cfg,head:prepared.revisionB,baseSha:f.baseA,touched:[],diff:'',findings:[],evidence:[],async exec(kind,name,argv,timeoutMs,cwd){const out=await prepared.run(argv,{cwd:cwd!,timeoutMs});return {kind,name,source:'engine',ok:out.exit===0,exit:out.exit};},async execOut(){throw Error('unexpected execOut');},async prepare(){throw Error('unexpected prepare');},registerWorktree(){},async release(path){await prepared.git.worktreeRemove(prepared.repoFolder,path);}};
 const out=await producer(ctx);expect(out.unavailable).toBeUndefined();expect(out.evidence[0]?.ok).toBe(true);expect(await f.fingerprint()).toEqual(before);await expect(stat(join(f.original,'held.txt'))).rejects.toThrow();
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('closeAndDrain closes synchronously before finalizer queues and rejects later checks without deadlock',async()=>{
 const f=await sourceFixture();let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);const lifetime=f.deps.executorDeps.lifetime!;
 f.deps.executorDeps.lifetime=async(op,l)=>op.kind==='check'?f.deps.lock.withLease(f.todo.id,async lease=>{await runUnderLease(f.deps.lock,f.todo.id,lease,async()=>{entered();await gate;});return lifetime(op,lease);}):lifetime(op,l);
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 const first=prepared.run(['touch','malicious.txt'],{cwd:prepared.repoFolder});await started;
 const closing=prepared.closeAndDrain(),finalizing=closing.then(()=>f.deps.lock.withLease(f.todo.id,lease=>prepared.prepareFinalization(lease)));
 await expect(prepared.run(['touch','late.txt'],{cwd:prepared.repoFolder})).rejects.toThrow('admission closed');release();await first;await finalizing;
 expect(f.ledger.workspaceConsumer(prepared.token.id)?.state).toBe('finalizing');expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('finalization without completed pre-lease drain refuses immediately and preserves the durable hold',async()=>{
 const f=await sourceFixture(),prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 await expect(f.deps.lock.withLease(f.todo.id,lease=>prepared.prepareFinalization(lease))).rejects.toThrow('closeAndDrain');expect(f.ledger.workspaceConsumer(prepared.token.id)?.state).toBe('quarantined');
 await expect(prepared.files.captureFingerprint(undefined)).rejects.toThrow('admission closed');expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
for(const alias of ['loose-directory','loose-file','pack-directory','pack-file','hardlink'])test(`canonical descendant ${alias} refuses before host object-reading Git`,async()=>{
 const f=await sourceFixture('released'),objects=join(f.canonical,'.git/objects'),privateObjects=join(f.original,'.git/objects'),calls:string[]=[];
 const prefix=(await readdir(objects)).find(name=>/^[a-f0-9]{2}$/.test(name))!,leaf=(await readdir(join(objects,prefix)))[0]!;
 if(alias==='loose-directory'){await rm(join(objects,prefix),{recursive:true});await symlink(join(privateObjects,prefix),join(objects,prefix));}
 if(alias==='loose-file'){await rm(join(objects,prefix,leaf));await symlink(join(privateObjects,prefix,leaf),join(objects,prefix,leaf));}
 if(alias==='pack-directory'){await rm(join(objects,'pack'),{recursive:true});await symlink(join(privateObjects,'pack'),join(objects,'pack'));}
 if(alias==='pack-file')await symlink(join(privateObjects,prefix,leaf),join(objects,'pack','pack-alias.pack'));
 if(alias==='hardlink')await link(join(privateObjects,prefix,leaf),join(objects,'info','linked-object'));
 const before=await f.fingerprint(),execute=f.deps.run!;f.deps.run=async(argv,opts)=>{if(argv.some(s=>['cat-file','merge-base','bundle','fsck'].includes(s)))calls.push(argv.join(' '));return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(calls).toEqual([]);expect(f.operations).toEqual([]);expect(await f.fingerprint()).toEqual(before);
});
for(const alias of ['gitdir-symlink','gitdir-marker','commondir-marker'])test(`canonical metadata ${alias} refuses before the first host Git command`,async()=>{
 const f=await sourceFixture('released'),calls:string[][]=[];
 if(alias==='gitdir-symlink'){await rm(join(f.canonical,'.git'),{recursive:true});await symlink(join(f.original,'.git'),join(f.canonical,'.git'));}
 if(alias==='gitdir-marker'){await rm(join(f.canonical,'.git'),{recursive:true});await writeFile(join(f.canonical,'.git'),`gitdir: ${f.original}/.git\n`);}
 if(alias==='commondir-marker')await writeFile(join(f.canonical,'.git/commondir'),`${f.original}/.git\n`);
 const before=await f.fingerprint(),execute=f.deps.run!;f.deps.run=async(argv,opts)=>{calls.push(argv);return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(calls).toEqual([]);expect(await f.fingerprint()).toEqual(before);
});
test('ordinary linked canonical worktree metadata outside private storage remains supported',async()=>{
 const f=await sourceFixture('released'),linked=join(f.root,'linked-canonical');await f.git(f.canonical,['worktree','add','--detach',linked,f.baseA]);
 f.db.query('UPDATE todo_workspaces SET folder=?').run(linked);f.db.query('UPDATE project_todos SET folder=?').run(linked);f.db.query('UPDATE orders SET folder=?').run(linked);f.input.source=f.ledger.mainWorkspaceForTodo(f.todo.id)!;
 const before=await f.fingerprint(),prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 expect(prepared.revisionB).toBe(f.revisionB);expect(await f.fingerprint()).toEqual(before);expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});
test('canonical object metadata traversal has a configured entry bound before object Git',async()=>{
 const f=await sourceFixture('released'),calls:string[]=[];f.deps.tools={...f.deps.tools,maxSearchEntries:1};const execute=f.deps.run!;
 f.deps.run=async(argv,opts)=>{if(argv.some(s=>['cat-file','merge-base','bundle','fsck'].includes(s)))calls.push(argv.join(' '));return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(calls).toEqual([]);expect(f.operations).toEqual([]);
});
for(const route of ['direct','conditional-active','conditional-inactive','worktree'])test(`canonical ${route} config includes are refused by neutral no-includes parser before canonical Git`,async()=>{
 const f=await sourceFixture('released'),privateConfig=join(f.original,'.git/private-config'),records:{argv:string[];cwd:string;stderr:string}[]=[];
 await writeFile(privateConfig,'PRIVATE_NEO_CONFIG_SYNTAX_SENTINEL\n');
 const config=join(f.canonical,'.git/config'),existing=await readFile(config,'utf8');
 if(route==='worktree'){await writeFile(config,existing+'\n[extensions]\n worktreeConfig = true\n');await writeFile(join(f.canonical,'.git/config.worktree'),`[include]\n path = ${privateConfig}\n`);}
 else {const header=route==='direct'?'include':`includeIf "gitdir:${route==='conditional-active'?f.canonical+'/.git':'/never-match-neoconfig'}"`;await writeFile(config,existing+`\n[${header}]\n path = ${privateConfig}\n`);}
 const before=await f.fingerprint(),execute=f.deps.run!;f.deps.run=async(argv,opts)=>{const result=await execute(argv,opts);records.push({argv,cwd:opts.cwd,stderr:result.stderr});return result;};
 const prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).toHaveProperty('refused');expect('refused'in prepared && prepared.refused).toContain('includes refused');
 expect(records.length).toBeGreaterThan(0);for(const record of records){expect(record.argv).not.toContain('-C');expect(record.argv).toContain('--no-includes');expect(record.argv).toContain('--file');expect(record.cwd).toContain('/control');expect(record.stderr).not.toContain(privateConfig);expect(record.stderr).not.toContain('PRIVATE_NEO_CONFIG_SYNTAX_SENTINEL');}
 expect(await f.fingerprint()).toEqual(before);
});
for(const route of ['refs-directory','packed-refs','config-symlink','config-hardlink'])test(`canonical metadata ${route} alias refuses before any Git parser or project command`,async()=>{
 const f=await sourceFixture('released'),calls:string[][]=[];
 if(route==='refs-directory'){await rm(join(f.canonical,'.git/refs'),{recursive:true});await symlink(join(f.original,'.git/refs'),join(f.canonical,'.git/refs'));}
 if(route==='packed-refs'){await f.git(f.original,['pack-refs','--all']);await symlink(join(f.original,'.git/packed-refs'),join(f.canonical,'.git/packed-refs'));}
 if(route==='config-symlink'){await rm(join(f.canonical,'.git/config'));await symlink(join(f.original,'.git/config'),join(f.canonical,'.git/config'));}
 if(route==='config-hardlink'){await rm(join(f.canonical,'.git/config'));await link(join(f.original,'.git/config'),join(f.canonical,'.git/config'));}
 const before=await f.fingerprint(),execute=f.deps.run!;f.deps.run=async(argv,opts)=>{calls.push(argv);return execute(argv,opts);};
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(calls).toEqual([]);expect(await f.fingerprint()).toEqual(before);
});
test('linked canonical gitfile replaced after neutral parser refuses before canonical Git can interpret private config',async()=>{
 const f=await sourceFixture('released'),linked=join(f.root,'linked-race'),privateConfig=join(f.original,'.git/private-config');await f.git(f.canonical,['worktree','add','--detach',linked,f.baseA]);
 f.db.query('UPDATE todo_workspaces SET folder=?').run(linked);f.db.query('UPDATE project_todos SET folder=?').run(linked);f.db.query('UPDATE orders SET folder=?').run(linked);f.input.source=f.ledger.mainWorkspaceForTodo(f.todo.id)!;
 await writeFile(privateConfig,'PRIVATE_NEO_CONFIG_SYNTAX_SENTINEL\n');await writeFile(join(f.original,'.git/config'),(await readFile(join(f.original,'.git/config'),'utf8'))+`\n[include]\n path = ${privateConfig}\n`);
 const privateBytes=await readFile(join(f.original,'.git/config')),index=await readFile(join(f.original,'.git/index')),canonicalCalls:string[][]=[],stderr:string[]=[];
 let replaced=false;const execute=f.deps.run!;f.deps.run=async(argv,opts)=>{
  const value=await execute(argv,opts);stderr.push(value.stderr);
  if(argv.includes('-C'))canonicalCalls.push(argv);
  if(!replaced && argv.includes('--no-includes')){replaced=true;await writeFile(join(linked,'.git'),`gitdir: ${f.original}/.git\n`);}
  return value;
 };
 expect(await reserveAndPrepareConsumerSource(f.input,f.deps)).toHaveProperty('refused');expect(replaced).toBe(true);expect(canonicalCalls).toEqual([]);expect(stderr.join('\n')).not.toContain('PRIVATE_NEO_CONFIG_SYNTAX_SENTINEL');expect(stderr.join('\n')).not.toContain(privateConfig);
 expect(await readFile(join(f.original,'.git/config'))).toEqual(privateBytes);expect(await readFile(join(f.original,'.git/index'))).toEqual(index);
});
import { makeMainCheckout } from '../src/engine/main-checkout';
test('MainCheckout rejects the actual consumer clone as a canonical source before any host Git',async()=>{
 const f=await sourceFixture(),prepared=await reserveAndPrepareConsumerSource(f.input,f.deps);expect(prepared).not.toHaveProperty('refused');if('refused'in prepared)return;
 const host:string[][]=[];const main=makeMainCheckout({ownedRoot:f.ownedRoot,gitBinary:'/usr/bin/git',maxBundleBytes:1024*1024,maxOutputChars:1024*1024,controlTimeoutMs:0},
  {ledger:f.ledger,lock:f.deps.lock,canonicalLock:f.deps.canonicalLock,readCanonicalHooks:async()=>undefined,approveImport:async()=>undefined,privateRun:async()=>{throw Error('unexpected private run');},now:()=>10,run:async(argv,options)=>{host.push(argv);return runCommand(argv,options);}});
 expect(()=>main.paths(prepared.repoFolder,f.todo.id)).toThrow('invalid checkout identity');expect(await main.source(prepared.repoFolder)).toEqual({error:'canonical_base_unavailable'});expect(host).toEqual([]);
 expect(await recoverConsumerSource(prepared.token,f.deps)).toBe('clear');
});

import {services as reviewServices,request as reviewRequest} from './fixtures/workspace-review/services';
for(const state of ['retained','released'] as const)test(`actual ${state} consumer reviews its own public B through MCP while canonical stays A`,async()=>{
 const f=await sourceFixture(state),before=await f.fingerprint();
 try{
  const services=reviewServices({id:'order',source:'neo',folder:f.canonical,task:'review',chatId:1,createdAt:1},f.root,async(client,options)=>{
   expect(options.tools).toEqual([]);expect(options.cwd).not.toBe(f.original);expect(options.cwd).not.toBe(f.canonical);
   expect(JSON.stringify(await client.callTool({name:'workspace_read',arguments:{path:'result.txt'}}))).toContain('B');
   expect(JSON.stringify(await client.callTool({name:'workspace_read',arguments:{path:'dirty.txt'}}))).toContain('unavailable');
   expect(JSON.stringify(await client.callTool({name:'workspace_search',arguments:{pattern:'B',paths:['result.txt']}}))).toContain('result.txt');
   await client.callTool({name:'review',arguments:{deficiencies:[]}});
  });f.deps.review=services.value;
  const prepared=await reserveAndPrepareConsumerSource({...f.input,reviewRequired:true},f.deps);if('refused'in prepared)throw Error(prepared.refused);
  if(prepared.reviewCapability.kind!=='available')throw Error('Review unavailable');
  const b=await prepared.git.worktreeAdd(prepared.repoFolder,f.revisionB,DEFAULT_VERIFY_CFG.worktreeRoot,'public',{purpose:'verification-public',reviewedOrderId:'order'});if('error'in b)throw Error(b.error);
  const reviewed=await prepared.reviewCapability.review(reviewRequest('order',b.path));expect(reviewed).toMatchObject({called:true,deficiencies:[]});expect(reviewed.error).toBeUndefined();
  expect(services.orders[0].o.folder).toBe(f.canonical);expect(services.orders[0].lineage.parentOrderId).toBe('order');expect(services.searches[0].opts.cwd).toBe(services.calls[0].options.cwd);
  expect(await f.git(f.canonical,['rev-parse','HEAD'])).toBe(f.baseA);expect(await f.fingerprint()).toEqual(before);expect(prepared.baseA).toBe(f.baseA);
  await prepared.closeAndDrain();await f.deps.lock.withLease(f.todo.id,async lease=>{const receipt=await prepared.prepareFinalization(lease);await withConsumerFinalizationReceipt(receipt,lease,token=>f.ledger.releaseWorkspaceConsumer(token,'complete',11));});
  expect(await f.fingerprint()).toEqual(before);
 }finally{f.db.close();}
});
test('review-required consumers refuse missing services before reservation',async()=>{
 const f=await sourceFixture();try{expect(await reserveAndPrepareConsumerSource({...f.input,reviewRequired:true},f.deps)).toEqual({refused:'Required review services unavailable'});expect(f.operations).toHaveLength(0);}finally{f.db.close();}
});
test('consumer close waits for complete later review after interruption before finalization lease',async()=>{
 const f=await sourceFixture();let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 try{
  const s=reviewServices({id:'order',source:'neo',folder:f.canonical,task:'review',chatId:1,createdAt:1},f.root,async client=>{await client.callTool({name:'review',arguments:{deficiencies:[]}});entered();await gate;});f.deps.review=s.value;
  const prepared=await reserveAndPrepareConsumerSource({...f.input,reviewRequired:true},f.deps);if('refused'in prepared)throw Error(prepared.refused);if(prepared.reviewCapability.kind!=='available')throw Error('missing');
  const b=await prepared.git.worktreeAdd(prepared.repoFolder,f.revisionB,DEFAULT_VERIFY_CFG.worktreeRoot,'public',{purpose:'verification-public',reviewedOrderId:'order'});if('error'in b)throw Error(b.error);
  const review=prepared.reviewCapability.review(reviewRequest('order',b.path));await ready;let closed=false;const close=prepared.closeAndDrain().then(()=>{closed=true;});await Promise.resolve();expect(closed).toBe(false);
  // A root lease remains available while close drains; close never holds it across the SDK.
  await f.deps.lock.withLease(f.todo.id,async()=>{});expect(await stat(prepared.repoFolder)).toBeDefined();release();expect((await review).error).toBeDefined();await close;expect(closed).toBe(true);expect(prepared.closeAndDrain()).toBe(prepared.closeAndDrain());
  expect((await prepared.reviewCapability.review(reviewRequest('order',b.path))).error).toBeDefined();
  await f.deps.lock.withLease(f.todo.id,async lease=>{await prepared.prepareFinalization(lease);});
 }finally{release?.();f.db.close();}
});

import { test, expect } from 'bun:test';
import type { ProducerCtx } from '../src/engine/verify';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMainWorkspaceFiles } from '../src/engine/main-workspace-files';
import { createWorkspaceOperationLock, sealLease, type WorkspaceOperationLease } from '../src/engine/main-workspace-resources';
import { DEFAULT_WORKSPACE_TOOLS_CFG } from '../src/engine/parallel-cfg';
import { WorkspaceFiles } from '../src/engine/main-workspace-file-access';
function fixture() {
 const base=mkdtempSync(join(tmpdir(),'neo-files-')),root=join(base,'private'),scratch=join(base,'scratch'),inbox=join(scratch,'evidence'),overlay=join(base,'trusted');
 for(const p of [root,scratch,inbox,overlay])mkdirSync(p);
 let valid=true, fail=false, inventory=['CLAUDE.md'];
 const lock=createWorkspaceOperationLock();
 const deps={attempt:{rootTodoId:1,currentTodoId:1,generation:1,expectedOrderId:"order"},path:root,scratchRoot:scratch,lock,isCurrent:()=>valid,
 git:{resolveTree:(p:string)=>{if(p!==root)throw Error('unknown tree');return {};},registeredTrees:()=>[],fileInventory:async()=>{if(fail)throw Error('failed');return inventory;},numstat:async()=>''},
 evidenceInboxes:[inbox],trustedOverlays:[overlay],instructionDirectories:[".claude"],instructionNames:["CLAUDE.md","CLAUDE.local.md","AGENTS.md"],maxFileBytes:1024,gitMaxBytes:8192,tools:{...DEFAULT_WORKSPACE_TOOLS_CFG,maxSearchEntries:20}};
 const bundle=createMainWorkspaceFiles(deps);
 return {base,root,scratch,inbox,overlay,lock,bundle,setCurrent:(v:boolean)=>valid=v,setFail:()=>fail=true,setInventory:(v:string[])=>inventory=v,cleanup:()=>rmSync(base,{recursive:true,force:true})};
}
test('engine restores ignored .neo policy and worker still denies .neo',async()=>{
 const f=fixture();try {
 mkdirSync(join(f.root,'.neo'));writeFileSync(join(f.root,'.neo/checks.json'),'changed');writeFileSync(join(f.root,'extra.config'),'bad');
 expect(()=>new WorkspaceFiles(f.root,1024).read('.neo/checks.json')).toThrow();
 const result=await f.bundle.files.restoreFrozenFiles(f.root,{files:[{path:'.neo/checks.json',content:'frozen'}]} as any,['*.config']);
 expect(result).toEqual(['-extra.config','.neo/checks.json']);expect(readFileSync(join(f.root,'.neo/checks.json'),'utf8')).toBe('frozen');
 }finally{f.cleanup();}
});
test('binary capture is bounded, hashed, and content fingerprint changes with same size',async()=>{
 const f=fixture();try{
 writeFileSync(join(f.inbox,'a.bin'),Buffer.from([0,1,2]));const a=await f.bundle.files.captureFile(f.inbox,'a.bin',3);expect(a).toHaveProperty('sha256');expect(a).not.toHaveProperty('canonicalPath');
 expect(await f.bundle.files.captureFile(f.inbox,'a.bin',2)).toHaveProperty('problem');const before=await f.bundle.files.captureFingerprint(f.inbox);
 writeFileSync(join(f.inbox,'a.bin'),Buffer.from([0,2,2]));expect(await f.bundle.files.captureFingerprint(f.inbox)).not.toBe(before);
 await expect(f.bundle.files.captureFile(f.scratch,'a.bin',3)).rejects.toThrow('Unregistered');
 }finally{f.cleanup();}
});
test('forged, expired, sealed and stale leases fail closed',async()=>{
 const f=fixture();try{
 await expect(f.bundle.files.existingFiles(f.root,[],{} as WorkspaceOperationLease)).rejects.toThrow();
 let old!:WorkspaceOperationLease;await f.lock.withLease(1,async l=>{old=l;await sealLease(f.lock,1,l);await expect(f.bundle.files.existingFiles(f.root,[],l)).rejects.toThrow();});
 await expect(f.bundle.files.existingFiles(f.root,[],old)).rejects.toThrow();f.setCurrent(false);await expect(f.bundle.files.existingFiles(f.root,[])).rejects.toThrow('Stale');
 }finally{f.cleanup();}
});
test('immutable facts include unchanged tracked and untracked instructions; failed refresh invalidates',async()=>{
 const f=fixture();try{
 writeFileSync(join(f.root,'CLAUDE.md'),'old');await f.bundle.refreshFacts();expect(f.bundle.snapshotFs.gitFiles(f.root)).toEqual(['CLAUDE.md']);
 writeFileSync(join(f.root,'AGENTS.md'),'added');f.setInventory(['CLAUDE.md','AGENTS.md']);await f.bundle.refreshFacts();expect(f.bundle.snapshotFs.read(join(f.root,'AGENTS.md'),100)?.toString()).toBe('added');
 f.setFail();await expect(f.bundle.refreshFacts()).rejects.toThrow();expect(()=>f.bundle.snapshotFs.gitFiles(f.root)).toThrow('Fresh');
 }finally{f.cleanup();}
});
test('aliases, hardlinks and incomplete inbox cleanup remain visible',async()=>{
 const f=fixture();try{
 writeFileSync(join(f.inbox,'a'),'bytes');linkSync(join(f.inbox,'a'),join(f.inbox,'b'));
 expect(await f.bundle.files.captureFile(f.inbox,'a',100)).toHaveProperty('problem');await expect(f.bundle.files.removeInbox(f.inbox)).rejects.toThrow();
 rmSync(join(f.inbox,'b'));symlinkSync(join(f.root,'CLAUDE.md'),join(f.inbox,'link'));await expect(f.bundle.files.captureFingerprint(f.inbox)).rejects.toThrow();
 }finally{f.cleanup();}
});
test('contract, trusted overlay, JUnit, existence and exact inbox cleanup',async()=>{
 const f=fixture();try{
 await f.bundle.files.writeContract(f.root,'.neo/contracts/api/dev-base.json','{}');expect(readFileSync(join(f.root,'.neo/contracts/api/dev-base.json'),'utf8')).toBe('{}');
 writeFileSync(join(f.overlay,'held.test.ts'),'test');await f.bundle.files.overlayHeldOut(f.overlay,f.root);expect(await f.bundle.files.existingFiles(f.root,['held.test.ts','absent'])).toEqual(['held.test.ts']);
 writeFileSync(join(f.root,'junit.xml'),'<testsuite tests="2" failures="0" errors="0" skipped="0"/>');expect(await f.bundle.files.readJunit(join(f.root,'junit.xml'),100)).toHaveProperty('tests',2);await f.bundle.files.removeJunit(join(f.root,'junit.xml'));
 writeFileSync(join(f.inbox,'captures.json'),'{}');expect(await f.bundle.files.captureManifest(f.inbox,100)).toEqual({text:'{}'});await f.bundle.files.removeInbox(f.inbox);
 }finally{f.cleanup();}
});
test('refresh stages use separate validated lease children with the real container runner',async()=>{
 const { withWorkspaceContainer }=await import('../src/engine/main-workspace-resources');
 const f=fixture();try{
 writeFileSync(join(f.root,'CLAUDE.md'),'instructions');
 const attempt={rootTodoId:1,currentTodoId:1,generation:1,expectedOrderId:"order"};let container:any;
 const workspace:any={...attempt,orderId:"order",state:'running'};
 const identity={...attempt,opId:'facts',name:'neo-main-1-1-facts'};
 const {workspaceContainerLabels}=await import('../src/engine/main-workspace-resources');
 const present=()=>({kind:'present' as const,id:'owned',name:identity.name,labels:workspaceContainerLabels(identity),state:'running' as const});
 const resourceDeps:any={lock:f.lock,operationId:()=>identity.opId,now:()=>1,attention:()=>{},ledger:{mainWorkspaceForTodo:()=>({...workspace,container}),reserveWorkspaceContainer:(_a:any,opId:string,name:string)=>{container={opId,name,generation:1,todoId:1,expectedOrderId:"order",state:'reserved'};return true;},transitionWorkspaceContainer:(_a:any,_op:any,_old:any,state:any,id:any)=>{container={...container,state,containerId:id??container.containerId};return true;},clearWorkspaceContainer:()=>{container=undefined;return true;}},controller:{create:async()=>({...present(),state:'created'}),start:async()=>present(),wait:async()=>['CLAUDE.md'],inspect:async()=>({kind:'absent'}),remove:async()=>{}}};
 const bundle=createMainWorkspaceFiles({attempt,path:f.root,scratchRoot:f.scratch,lock:f.lock,isCurrent:()=>true,
 git:{resolveTree:p=>{if(p!==f.root)throw Error('unknown');return {};},registeredTrees:()=>[],numstat:async()=>'',fileInventory:async(_p,_m,lease)=>{const result=await withWorkspaceContainer(attempt,{},resourceDeps,lease);if(!result.ok)throw Error(result.reason);return result.value as string[];}},evidenceInboxes:[f.inbox],trustedOverlays:[f.overlay],instructionDirectories:[],instructionNames:["CLAUDE.md","CLAUDE.local.md","AGENTS.md"],maxFileBytes:1024,gitMaxBytes:8192,tools:DEFAULT_WORKSPACE_TOOLS_CFG});
 await f.lock.withLease(1,async lease=>{await bundle.refreshFacts(f.root,lease);expect(bundle.snapshotFs.gitFiles(f.root)).toEqual(['CLAUDE.md']);});
 }finally{f.cleanup();}
});
test('refresh reads ignored explicit instruction directories and tracks removals',async()=>{
 const f=fixture();try{
 writeFileSync(join(f.root,'CLAUDE.md'),'old');mkdirSync(join(f.root,'.claude'));writeFileSync(join(f.root,'.claude','rules.md'),'ignored instructions');
 await f.bundle.refreshFacts();expect(f.bundle.snapshotFs.list(join(f.root,'.claude'),6)).toEqual([join(f.root,'.claude/rules.md')]);
 rmSync(join(f.root,'CLAUDE.md'));f.setInventory([]);await f.bundle.refreshFacts();expect(f.bundle.snapshotFs.read(join(f.root,'CLAUDE.md'),100)).toBeUndefined();expect(f.bundle.snapshotFs.gitFiles(f.root)).toEqual([]);
 }finally{f.cleanup();}
});
test('fixed Git observations reuse the established run size measurement',async()=>{
 const {compileSizeRules,DEFAULT_SIZES_CFG}=await import('../src/engine/order-size');
 const f=fixture();try{
 writeFileSync(join(f.root,'source.ts'),'new\n');f.setInventory(['source.ts']);
 // Facts adapter only exposes fixed operations; no command runner can reach host Git.
 const rules=compileSizeRules(DEFAULT_SIZES_CFG,f.root,[]);
 const measured=await f.bundle.refreshMeasure({startSha:'a'.repeat(40),rules});
 expect(measured.measure.lines).toBe(1);expect(measured.measure.created.has('source.ts')).toBe(true);
 }finally{f.cleanup();}
});
test('ordinary binary assets, large irrelevant files and ignored env do not poison instruction facts',async()=>{
 const f=fixture();try{
 writeFileSync(join(f.root,'CLAUDE.md'),'safe');writeFileSync(join(f.root,'image.png'),Buffer.from([0,255,0]));writeFileSync(join(f.root,'large.bin'),Buffer.alloc(2048));writeFileSync(join(f.root,'.env'),'SECRET=value');
 f.setInventory(['CLAUDE.md','image.png','large.bin']);await f.bundle.refreshFacts();
 expect(f.bundle.snapshotFs.read(join(f.root,'CLAUDE.md'),100)?.toString()).toBe('safe');expect(f.bundle.snapshotFs.stat(join(f.root,'large.bin'))?.size).toBe(2048);expect(f.bundle.guardFiles.read(join(f.root,'large.bin'),100)?.length).toBe(100);
 rmSync(join(f.root,'CLAUDE.md'));symlinkSync(join(f.root,'image.png'),join(f.root,'CLAUDE.md'));await f.bundle.refreshFacts();expect(()=>f.bundle.snapshotFs.stat(join(f.root,'CLAUDE.md'))).toThrow('Required');
 }finally{f.cleanup();}
});
test('production files flow through normal verification, reproduction preparation, held-out overlay and capture cleanup',async()=>{
 const {verify,clearVerifyCache}=await import('../src/engine/verify');const {DEFAULT_VERIFY_CFG}=await import('../src/engine/verify-cfg');const {makeProducers}=await import('../src/engine/verify-producers');
 const f=fixture();try{
 clearVerifyCache();const policy={version:1,setup:[],checks:[{name:'test',argv:['test']}],groups:{migration:[],contract:[]},paths:{tests:[],docs:[],ui:[],migration:[],contract:[]},locales:[],heldOut:false,files:[{path:'checks.json',content:'frozen',sha256:'f'}],envProbe:[],programs:['test']};
 const input:any={orderId:'files-integration',project:'p',folder:f.root,repoFolder:f.root,evidenceInbox:f.inbox,workKind:'chore',size:'quick',brief:'change',baseSha:'b'.repeat(40),frozen:{kind:'frozen',hash:'f',policy},acceptance:[],trigger:'settle'};
 const git:any={head:()=> 'a'.repeat(40),diff:()=> 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',isAncestor:()=>true,apply:()=>true,worktreeAdd:()=>({path:f.root}),worktreeRemove:()=>true};
 const deps:any={cfg:DEFAULT_VERIFY_CFG,git,policyAtHead:(folder:string)=>{if(folder!==f.root)throw Error('canonical policy forbidden');return {kind:'ok',hash:'f',policy};},files:f.bundle.files,run:async()=>{expect(readFileSync(join(f.root,'checks.json'),'utf8')).toBe('frozen');return {exit:0,stdout:'',stderr:'',durationMs:1,timedOut:false,truncated:false};},slot:async()=>()=>{},now:Date.now,record:()=>1};
 const result=await verify(input,deps);expect(result).toMatchObject({result:'pass'});
 input.acceptance=[{id:'accept',kind:'required-auto',check:['accept']}];input.trigger='reverify';deps.producers={acceptance:async(ctx:any)=>{const prepared=await ctx.prepare(input.baseSha,'reproduction');expect(prepared.ok).toBe(true);if(prepared.ok)await ctx.release(prepared.path);return {evidence:[{kind:'acceptance',name:'accept',ok:true,source:'engine'}]};}};
 expect((await verify(input,deps)).result).toBe('pass');
 const png=Buffer.from([137,80,78,71,13,10,26,10,1]);writeFileSync(join(f.inbox,'screen.png'),png);writeFileSync(join(f.inbox,'captures.json'),JSON.stringify({captures:[{screen:'home',phase:'after',locale:'en',dir:'ltr',file:'screen.png',new:true,consoleErrors:0,failedRequests:0}]}));
 const ctx:ProducerCtx={input,cfg:{...DEFAULT_VERIFY_CFG,captureLocales:['en']},head:'a'.repeat(40),baseSha:input.baseSha,worktree:f.root,touched:[],diff:'',findings:[],evidence:[],async exec(kind,name){return {kind,name,ok:true,source:'engine',exit:0};},registerWorktree(){},async release(path){await git.worktreeRemove(input.repoFolder,path);},async execOut(){throw Error('unexpected execOut');},async prepare(){throw Error('unexpected prepare');}};
 let stored=0;const producers=makeProducers({files:f.bundle.files,git,heldOut:()=>({overlayDir:f.overlay,run:[['test']]}),evidenceStore:{put:()=>{throw Error('canonical evidence path forbidden');},putBytes:(_o,bytes)=>{stored++;return {ref:'evidence:1',sha256:workspaceSha(bytes)};}}});
 writeFileSync(join(f.overlay,'held.test.ts'),'test');expect((await producers.heldout!(ctx)).evidence[0]?.ok).toBe(true);
 const captures=await producers.captures!(ctx);expect(captures.evidence[0]?.ok).toBe(true);expect(stored).toBe(1);await captures.cleanup!();
 }finally{f.cleanup();}
});
function workspaceSha(bytes:Uint8Array){return require('node:crypto').createHash('sha256').update(bytes).digest('hex');}
test('ignored configured priority instruction files are refreshed independently of Git inventory',async()=>{
 const {snapshotInstructions}=await import('../src/engine/instruction-files');
 const {DEFAULT_INSTRUCTION_FILES_CFG}=await import('../src/engine/instruction-files');
 const f=fixture();try{
 f.setInventory([]);writeFileSync(join(f.root,'CLAUDE.local.md'),'first');await f.bundle.refreshFacts();
 expect(f.bundle.snapshotFs.read(join(f.root,'CLAUDE.local.md'),1024)?.toString()).toBe('first');
 const before=snapshotInstructions(f.root,DEFAULT_INSTRUCTION_FILES_CFG,f.bundle.snapshotFs,f.root,{memoryDir:false});
 writeFileSync(join(f.root,'CLAUDE.local.md'),'later');await f.bundle.refreshFacts();const after=snapshotInstructions(f.root,DEFAULT_INSTRUCTION_FILES_CFG,f.bundle.snapshotFs,f.root,{memoryDir:false});expect(after.hashes.get(join(f.root,'CLAUDE.local.md'))).not.toBe(before.hashes.get(join(f.root,'CLAUDE.local.md')));
 }finally{f.cleanup();}
});
test('oversized untracked text uses a bounded prefix and needed aliases cannot measure as zero',async()=>{
 const {compileSizeRules,DEFAULT_SIZES_CFG}=await import('../src/engine/order-size');const f=fixture();try{
 writeFileSync(join(f.root,'new.ts'),'line\n'.repeat(1000));f.setInventory(['new.ts']);const rules=compileSizeRules(DEFAULT_SIZES_CFG,f.root,[]);
 expect((await f.bundle.refreshMeasure({startSha:'a'.repeat(40),rules})).measure.lines).toBe(1000);
 rmSync(join(f.root,'new.ts'));symlinkSync(join(f.root,'missing'),join(f.root,'new.ts'));await expect(f.bundle.refreshMeasure({startSha:'a'.repeat(40),rules})).rejects.toThrow('unavailable');
 }finally{f.cleanup();}
});
test('tiny trusted overlay buffers obey the aggregate byte budget before publication',async()=>{
 const f=fixture();try{
 const deps:any={attempt:{rootTodoId:1,currentTodoId:1,generation:1,expectedOrderId:'order'},path:f.root,scratchRoot:f.scratch,lock:f.lock,isCurrent:()=>true,git:{resolveTree:()=>({}),registeredTrees:()=>[],fileInventory:async()=>[],numstat:async()=>''},evidenceInboxes:[f.inbox],trustedOverlays:[f.overlay],instructionDirectories:[],instructionNames:[],maxFileBytes:1024*1024,gitMaxBytes:1024,tools:{...DEFAULT_WORKSPACE_TOOLS_CFG,maxSearchBytes:16}};
 const bundle=createMainWorkspaceFiles(deps);for(let i=0;i<17;i++)writeFileSync(join(f.overlay,`${i}.txt`),'x');
 await expect(bundle.files.overlayHeldOut(f.overlay,f.root)).rejects.toThrow('byte limit');expect(await bundle.files.existingFiles(f.root,['0.txt'])).toEqual([]);
 rmSync(join(f.overlay,'16.txt'));await bundle.files.overlayHeldOut(f.overlay,f.root);expect(await bundle.files.existingFiles(f.root,['0.txt','15.txt'])).toEqual(['0.txt','15.txt']);
 }finally{f.cleanup();}
});

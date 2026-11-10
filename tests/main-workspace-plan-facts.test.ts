import {test,expect} from 'bun:test';
import {createMainWorkspacePlanFacts} from '../src/engine/main-workspace-plan-facts';
import {createWorkspaceOperationLock,runUnderLease} from '../src/engine/main-workspace-resources';
const SHA='a'.repeat(40), path='/private';
function fixture(){
 const lock=createWorkspaceOperationLock();let valid=true,output='plans/committed.md\0plans/戻る.md\0',partial=false,failed=false;const calls:unknown[]=[];
 const deps={path,rootTodoId:1,lock,maxOutputBytes:1024,assertCurrent:()=>{if(!valid)throw Error('stale');},refresh:async()=>{if(failed)throw Error('refresh failed');},
 head:()=>SHA,inventory:()=>Object.assign(['plans/a.md','specs/a.md'],{partial}),dirtyPaths:()=>['plans/dirty.md','plans/deleted.md','plans/old.md','plans/new.md','plans/committed.md'],
 existingFiles:async(paths:readonly string[],lease:any)=>{const r=await runUnderLease(lock,1,lease,async()=>paths.filter(p=>!['plans/deleted.md','plans/old.md'].includes(p)));return r;},
 runOperation:async(op:any,lease:any)=>{calls.push(op);const r=await runUnderLease(lock,1,lease,async()=>({containerId:'test',image:'test',stdout:output,stderr:'',exit:0,truncated:false,timedOut:false,durationMs:0}));return r;}};
 return {facts:()=>createMainWorkspacePlanFacts(deps),calls,output:(s:string)=>output=s,partial:()=>{partial=true;},stale:()=>{valid=false;},failed:()=>{failed=true;}};
}
test('semantic discovery unions committed and parsed dirty names then filters vanished paths and Unicode globs',async()=>{
 const f=fixture(),facts=f.facts();expect(facts.head(path)).toBe(SHA);expect(facts.list(path,['plans/**'])).toEqual(['plans/a.md']);
 expect(await facts.changed(path,SHA,['plans/**'])).toEqual(['plans/committed.md','plans/dirty.md','plans/new.md','plans/戻る.md']);
 expect(f.calls).toEqual([{kind:'git',request:{kind:'changedPaths',base:SHA}}]);
 expect(await facts.changed(path,undefined,['plans/**'])).toEqual(['plans/committed.md','plans/dirty.md','plans/new.md']);
});
test('empty committed list is valid; malformed, truncated or unsafe NUL names refuse',async()=>{
 for(const output of ['plans/a.md','plans/a.md\0\0','../plans/a.md\0','/plans/a.md\0','plans/./a.md\0']){const f=fixture();f.output(output);await expect(f.facts().changed(path,SHA,['**'])).rejects.toThrow();}
 const f=fixture();f.output('');expect(await f.facts().changed(path,SHA,['plans/**'])).toContain('plans/dirty.md');
});
test('missing complete inventory, wrong folder, stale owner and refresh failure fail closed',async()=>{
 const f=fixture(),facts=f.facts();expect(()=>facts.head('/canonical')).toThrow();await expect(facts.changed('/canonical',SHA,['**'])).rejects.toThrow();
 f.partial();expect(()=>facts.list(path,['**'])).toThrow();
 const g=fixture();g.failed();await expect(g.facts().changed(path,SHA,['**'])).rejects.toThrow('refresh failed');
 const h=fixture();h.stale();expect(()=>h.facts().head(path)).toThrow();await expect(h.facts().changed(path,SHA,['**'])).rejects.toThrow();
});
test('actual parsed private status matches canonical discovery for commits, reversions, renames, untracked files and deletion',async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync}=await import('node:fs');const {join}=await import('node:path');const {spawnSync}=await import('node:child_process');
 const {createMainWorkspaceGit}=await import('../src/engine/main-workspace-git');const {DEFAULT_VERIFY_CFG}=await import('../src/engine/verify-cfg');const {changedPlanFiles}=await import('../src/engine/plans');
 const root=mkdtempSync('/tmp/neo-plan-facts-');const git=(...args:string[])=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);return r.stdout;};
 const put=(p:string,text:string)=>{mkdirSync(join(root,p,'..'),{recursive:true});writeFileSync(join(root,p),text);};
 try{
 git('init','-q');git('config','user.name','Neo');git('config','user.email','neo@example.test');
 for(const p of ['plans/reverted.md','plans/old.md','plans/deleted.md'])put(p,'original');git('add','.');git('commit','-qm','initial');const base=git('rev-parse','HEAD').trim();
 put('plans/reverted.md','committed');put('plans/committed.md','committed');git('add','.');git('commit','-qm','changed');
 put('plans/reverted.md','original');git('mv','plans/old.md','plans/renamed.md');rmSync(join(root,'plans/deleted.md'));put('plans/ユニコード.md','untracked');put('outside.txt','outside');
 const lock=createWorkspaceOperationLock();let inventory:readonly string[]=[];
 const execute=async(operation:any,lease:any)=>runUnderLease(lock,1,lease,async()=>{
  const request=operation.request;let stdout='';
  if(request.kind==='dirty')stdout=git('status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none');
  else if(request.kind==='facts'){
   stdout=`/workspace\0${git('rev-parse','HEAD').trim()}\0${git('log','-1','--format=%h %s').trim()}\0${git('status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none')}\0`+'1\0';
   for(const p of request.paths)stdout+=`${p}\0${existsSync(join(root,p))?git('hash-object','--no-filters','--',p).trim():'missing'}\0`;
  }else if(request.kind==='changedPaths')stdout=git('diff','--name-only','-z','--relative','--diff-filter=d',`${request.base}..HEAD`);
  else throw Error('unexpected request');
  return {containerId:'test',image:'test',stdout,stderr:'',exit:0,truncated:false,timedOut:false,durationMs:0};
 });
 const privateGit=createMainWorkspaceGit({attempt:{rootTodoId:1,currentTodoId:2,generation:1,expectedOrderId:'lead'},path:root,scratchRoot:'/tmp/no-use',canonicalRepoKey:join(root,'.git'),cfg:DEFAULT_VERIFY_CFG,lock,isCurrent:()=>true,runOperation:execute,writePatch:async()=>{throw Error('unused');}});
 const facts=createMainWorkspacePlanFacts({path:root,rootTodoId:1,lock,maxOutputBytes:DEFAULT_VERIFY_CFG.gitMaxBytes,assertCurrent:()=>{},refresh:async lease=>{await privateGit.refreshFacts(lease);inventory=git('ls-files','--cached','--others','--exclude-standard','-z').split('\0').filter(Boolean);},head:()=>privateGit.commitFinishGit.head(root),inventory:()=>inventory,dirtyPaths:()=>privateGit.commitFinishGit.status(root),existingFiles:async paths=>paths.filter(p=>existsSync(join(root,p))),runOperation:execute});
 const found=await facts.changed(root,base,['plans/**']);expect(found).toEqual(changedPlanFiles(root,base,['plans/**']));expect(found).toEqual(['plans/committed.md','plans/renamed.md','plans/reverted.md','plans/ユニコード.md']);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('bounded failures and owner revocation refuse committed discovery',async()=>{
 for(const patch of [{truncated:true},{timedOut:true},{exit:1},{spawnError:'unavailable'},{containerId:'test',image:'test',stdout:'a'.repeat(1025)+'\0'}]){
  const lock=createWorkspaceOperationLock();const facts=createMainWorkspacePlanFacts({path,rootTodoId:1,lock,maxOutputBytes:1024,assertCurrent:()=>{},refresh:async()=>{},head:()=>SHA,inventory:()=>[],dirtyPaths:()=>[],existingFiles:async p=>p,runOperation:async()=>({containerId:'test',image:'test',stdout:'plans/a.md\0',stderr:'',exit:0,truncated:false,timedOut:false,durationMs:0,...patch})});
  await expect(facts.changed(path,SHA,['**'])).rejects.toThrow();
 }
 let current=true;const lock=createWorkspaceOperationLock();const facts=createMainWorkspacePlanFacts({path,rootTodoId:1,lock,maxOutputBytes:1024,assertCurrent:()=>{if(!current)throw Error('stale');},refresh:async()=>{},head:()=>SHA,inventory:()=>[],dirtyPaths:()=>[],existingFiles:async p=>{current=false;return p;},runOperation:async()=>({containerId:'test',image:'test',stdout:'',stderr:'',exit:0,truncated:false,timedOut:false,durationMs:0})});await expect(facts.changed(path,SHA,['**'])).rejects.toThrow('stale');
});

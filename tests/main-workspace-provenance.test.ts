import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createMainWorkspaceProvenance } from "../src/engine/main-workspace-provenance";
import { createRunCommitsRecorder, ownCommits } from "../src/engine/run-commits";
import { COMMIT_LOG_FORMAT } from "../src/engine/history/repo-parse";
import { RUN_COMMITS_DEFAULTS } from "../src/engine/history/defaults";
import { openLedger } from "../src/engine/ledger";
import type { ContainerResult, MainContainerOperation } from "../src/engine/main-check-executor";
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const result = (stdout = ''): ContainerResult => ({stdout,stderr:'',exit:0,timedOut:false,truncated:false,durationMs:0,containerId:'c'.repeat(64),image:'fixture'});
function fixture(runOperation: (op: MainContainerOperation)=>Promise<ContainerResult>, isCurrent=()=>true){
 return createMainWorkspaceProvenance({owner:{id:'exact',generation:4},path:'/private/no-host-path',canonicalRepoKey:'/canonical/project',maxOutputBytes:100000,isCurrent:owner=>owner.id==='exact'&&owner.generation===4&&isCurrent(),runOperation});
}
const args=(start=A,end=B)=>['log','--no-merges','--name-only',`--format=${COMMIT_LOG_FORMAT}`,`${start}..${end}`];
test('private provenance uses only confined source for heads/logs and canonical identity for existing attribution',async()=>{
 const root=mkdtempSync(join(tmpdir(),'neo-prov-'));
 const git=(...args:string[])=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);return r.stdout;};
 try{
  git('init','-q');git('config','user.email','test@test');git('config','user.name','test');
  writeFileSync(join(root,'f'),'start');git('add','.');git('commit','-qm','start');
  const first=git('rev-parse','HEAD').trim();let head=first;
  const operations:MainContainerOperation[]=[];
  const p=fixture(async op=>{operations.push(op);if(op.kind!=='git')throw Error('non Git');if(op.request.kind==='head')return result(head+'\n');if(op.request.kind==='commitLog')return result(git('log','--no-merges','--name-only',`--format=${COMMIT_LOG_FORMAT}`,`${op.request.start}..${op.request.end}`));throw Error('unexpected request');});
  const ledger=openLedger(':memory:');
  const recorder=createRunCommitsRecorder(ledger,{...p,cfg:RUN_COMMITS_DEFAULTS,trailerMode:'ask',now:Date.now},{orderId:'order',todoId:9,folder:'/private/no-host-path'});
  await recorder.drain();
  writeFileSync(join(root,'f'),'end');git('add','.');git('commit','-qm','done\n\nNeo-Trace: m1\nNeo-Todo: 9\nNeo-Plan: none');head=git('rev-parse','HEAD').trim();
  await recorder.mark({threadId:1,msgId:2});await recorder.drain();
  expect(ledger.runCommitsForOrder('order')).toMatchObject([{folder:'/canonical/project',sha:head,trailersOk:true,threadId:1,msgId:2,todoId:9}]);
  expect(operations).toEqual([{kind:'git',request:{kind:'head'}},{kind:'git',request:{kind:'head'}},{kind:'git',request:{kind:'commitLog',start:first,end:head}}]);
  await recorder.dispose();await recorder.mark();expect(operations).toHaveLength(3);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('closed engine GitRead rejects raw commands, wrong folders, malformed ranges and gh',async()=>{
 let calls=0;const p=fixture(async()=>{calls++;return result();});
 for(const argv of [['status'],[...args(),'--all'],args('--all'),['log','--format=%H',`${A}..${B}`]])expect((await p.read.git('/private/no-host-path',argv)).ok).toBe(false);
 expect((await p.read.git('/canonical/project',args())).ok).toBe(false);expect((await p.read.gh('/private/no-host-path',[])).ok).toBe(false);expect(calls).toBe(0);
 await p.read.git('/private/no-host-path',[...args(),'--not','--remotes']);expect(calls).toBe(1);
});
test('malformed, truncated, oversized and stale source reads never become commit proof',async()=>{
 for(const response of [{...result(),truncated:true},{...result(),timedOut:true},result('x'.repeat(100001)),result('malformed')]){
  const p=fixture(async()=>response);expect(await ownCommits(p.read,'/private/no-host-path',{start:A,end:B,since:0})).toBeUndefined();
 }
 let current=true,release!:(r:ContainerResult)=>void;
 const p=fixture(()=>new Promise(r=>{release=r;}),()=>current);
 const pending=p.source.head('/private/no-host-path');current=false;release(result(A));await expect(pending).rejects.toThrow();
});
test('disposal waits pending source reads and prevents a stale ledger append',async()=>{
 let current=true,tip=A,release!:(r:ContainerResult)=>void;
 const p=fixture(async op=>op.kind==='git'&&op.request.kind==='head'?result(tip):await new Promise<ContainerResult>(r=>{release=r;}),()=>current);
 const ledger=openLedger(':memory:');const recorder=createRunCommitsRecorder(ledger,{...p,cfg:RUN_COMMITS_DEFAULTS,trailerMode:'off',now:Date.now},{orderId:'stale',folder:'/private/no-host-path'});
 await recorder.drain();tip=B;const mark=recorder.mark();
 while(!release)await new Promise(r=>setTimeout(r,1));
 const disposed=recorder.dispose();current=false;release(result('invalid'));await mark;await disposed;await recorder.drain();expect(ledger.runCommitsForOrder('stale')).toEqual([]);expect(ledger.listEvents({kind:'run_commits_unreadable'})).toEqual([]);
});

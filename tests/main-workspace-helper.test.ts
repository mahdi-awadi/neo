import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { NeoConfig } from '../src/config';
import type { Order } from '../src/types';
import { runWorkspaceHelper, type WorkspaceHelperDeps } from '../src/engine/main-workspace-helper';
import type { RunDeps, RunHandlers, RunResult, SessionRun } from '../src/engine/session-runner';
import { createWorkspaceOperationLock } from '../src/engine/main-workspace-resources';
import { createWorkspaceOutputArtifacts } from '../src/engine/worker-tool-output';
import { workspaceToolNames } from '../src/engine/main-workspace-profile';

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function deferred<T>() { let resolve!:(value:T)=>void; const promise=new Promise<T>(r=>{resolve=r;}); return {promise,resolve}; }
function fixture() {
  const root=mkdtempSync('/tmp/neo-helper-test-');roots.push(root);
  const path=join(root,'private'), sdkCwd=join(root,'parent'), childCwd=join(root,'child');
  for(const folder of [path,sdkCwd,childCwd])mkdirSync(folder,{mode:0o700});
  writeFileSync(join(path,'owned.ts'),'original');
  const binding={rootTodoId:1,currentTodoId:2,generation:3,projectFolder:'/canonical',path,branch:'neo/todo-1',baseSha:'a'.repeat(40),env:{},sdkCwd,role:'lead' as const,source:'neo' as const,orderId:'lead',outputArtifacts:createWorkspaceOutputArtifacts(sdkCwd)};
  const log:string[]=[]; const orders:Order[]=[];
  let captured!:RunDeps, handlers!:RunHandlers, sdkOrder!:Order, leadReports=0;
  let body=async(_d:RunDeps):Promise<RunResult>=>({ok:true,summary:'answer',sessionId:'child',costUsd:0});
  const toolHandlers={report:{schema:z.object({}),handler:async()=>{leadReports++;}},cause:{schema:z.object({}),handler:async()=>{}},plan:{schema:z.object({}),handler:async()=>{}},ask_operator:{schema:z.object({}),handler:async()=>{}}};
  const lock=createWorkspaceOperationLock();
  const row={...binding,state:'running' as const,baseBranch:'main',createdAt:0,updatedAt:0,ports:[],namespace:'x'};
  const cfg={workers:{consult:{}},workerEnv:{},models:{default:'claude-opus-5-5',aliases:{planning:'claude-opus-5-5',building:'claude-sonnet-5-5'}},planner:{model:'planning',effort:'max'},implementer:{model:'building',effort:'medium'}} as unknown as NeoConfig;
  const deps:WorkspaceHelperDeps={cfg,parentOrder:{id:'lead',source:'neo',folder:path,task:'parent secret transcript',chatId:1,createdAt:0},workClass:'background',sharedBlockedEdits:new Set(),approvedInstructions:new Set(),
    ledger:{recordOrder:o=>{orders.push(o);log.push('record');},recordOutcome:()=>{log.push('outcome');},setOrderStart:()=>{},setOrderEnd:()=>{}},
    admit:async()=>true,register:()=>{log.push('register');return ()=>{log.push('unregister');};},
    prepare:async()=>{log.push('prepare');return {sdkCwd:childCwd,runDeps:{resume:'ambient',forkSession:true,tools:['Bash'],agents:{bad:{description:'bad',prompt:'bad'}},mcpServers:{bad:{}},settingSources:['user'],skills:'all'},refreshInstructions:async()=>{log.push('refresh');},dispose:async()=>{log.push('dispose');},
      toolsDeps:{ledger:{mainWorkspaceForTodo:()=>row},lock,limits:{maxFileBytes:1024,maxSearchHits:2},searchBinary:Bun.which('rg')!,checkIds:['unit'],authorizeEdit:async()=>{},scanEdit:async(_b,i)=>({...i,status:'complete',blocking:false,findings:[],missingParts:[]}),runCheck:async()=>({ok:true}),commit:async()=>{throw Error('must not commit');},fetch:async()=>({public:true}),runHelper:async()=>{throw Error('nested');},handlers:toolHandlers}};},
    start:(o,h,d)=>{sdkOrder=o;handlers=h;captured=d!;log.push('start'); const done=Promise.resolve().then(()=>body(d!)).then(async result=>{h.onTurnComplete?.(result);await d!.beforeInstructionEnd?.();log.push('observed');return result;});return {done,close:()=>{log.push('close');},interrupt:async()=>{log.push('interrupt');},followUp:()=>{},queued:()=>0,active:()=>true,closed:()=>false};},
  };
  return {root,binding,deps,log,orders,lock,get captured(){return captured;},get sdkOrder(){return sdkOrder;},get handlers(){return handlers;},get leadReports(){return leadReports;},body:(fn:typeof body)=>{body=fn;}};
}
function tools(d:RunDeps):Record<string,{handler:(input:unknown)=>Promise<any>}> {return (d.mainWorkspace!.server as any).instance._registeredTools;}

test('configured planner/reviewer and implementer models, fresh identities, sealed role surfaces and canonical accounting',async()=>{
  for(const role of ['planner','reviewer','implementer'] as const){
    const f=fixture();const result=await runWorkspaceHelper(f.binding,{role,brief:'do one thing',...(role==='implementer'?{paths:['owned.ts']}: {})},new AbortController().signal,f.deps);
    expect(result.ok).toBe(true);expect(f.sdkOrder.id).not.toBe('lead');expect(f.sdkOrder.folder).toBe(f.binding.path);expect(f.orders[0]!.folder).toBe('/canonical');
    const d=f.captured;expect(d.mainWorkspace!.sdkCwd).not.toBe(f.binding.sdkCwd);expect(d.mainWorkspace!.outputArtifacts).not.toBe(f.binding.outputArtifacts);
    expect(d.model).toBe(role==='implementer'?'claude-sonnet-5-5':'claude-opus-5-5');expect(d.effort).toBe(role==='implementer'?'medium':'max');
    expect(d.approvedInstructions).toBe(f.deps.approvedInstructions);expect(d.spend!.labels).toMatchObject({orderId:f.sdkOrder.id,todoId:2,folder:'/canonical',workClass:'background',source:'consult'});
    expect(d.tools).toEqual([]);expect(d.settingSources).toEqual([]);expect(d.skills).toEqual([]);expect(d.plugins).toEqual([]);expect(d.agents).toBeUndefined();expect(d.resume).toBeUndefined();expect(d.forkSession).toBeUndefined();
    expect(Object.keys(tools(d)).sort()).toEqual(workspaceToolNames({role}).map(x=>x.replace('mcp__neo_workspace__','')).sort());
    expect(f.sdkOrder.task).not.toContain('parent secret transcript');expect(f.log.indexOf('register')).toBeLessThan(f.log.indexOf('prepare'));expect(f.log.indexOf('observed')).toBeLessThan(f.log.indexOf('dispose'));expect(f.log.at(-1)).toBe('unregister');
  }
});

test('producer refuses nested roles, authority fields, invalid ownership and budget holds before prepare',async()=>{
  const f=fixture();for(const input of [{role:'planner',brief:'a',model:'fake'},{role:'implementer',brief:'a',paths:['../escape']},{role:'implementer',brief:'a'},{role:'reviewer',brief:'a',paths:['owned.ts']}]){
    expect((await runWorkspaceHelper(f.binding,input as any,new AbortController().signal,f.deps)).reason).toBe('refused');
  }
  expect((await runWorkspaceHelper({...f.binding,role:'planner'},{role:'planner',brief:'a'},new AbortController().signal,f.deps)).reason).toBe('refused');
  f.deps.admit=async()=>false;expect((await runWorkspaceHelper(f.binding,{role:'planner',brief:'a'},new AbortController().signal,f.deps)).reason).toBe('budget_hold');expect(f.log).toEqual([]);
});

test('helper report is informational, shares security repair state, denies commits/nesting/outside ownership',async()=>{
  const f=fixture();f.body(async d=>{
    const t=tools(d);
    expect(t.workspace_commit).toBeUndefined();expect(t.workspace_consult).toBeUndefined();
    expect((await t.workspace_edit!.handler({path:'foreign.ts',expectedSha256:null,content:'bad'})).isError).toBe(true);
    expect((await t.workspace_edit!.handler({path:'owned.ts',expectedSha256:null,content:'bad'})).isError).toBe(true);
    f.deps.sharedBlockedEdits.add('security.ts');
    expect((await t.report!.handler({status:'ready',summary:'not authoritative'})).isError).toBe(true);
    expect((await t.report!.handler({status:'blocked',summary:'helper evidence'})).isError).toBeUndefined();
    return {ok:true,summary:'checked',sessionId:'child',costUsd:0};
  });
  const out=await runWorkspaceHelper(f.binding,{role:'implementer',brief:'change one',paths:['owned.ts']},new AbortController().signal,f.deps);
  expect(out.helperClaim?.status).toBe('blocked');expect(f.leadReports).toBe(0);
});

test('cancel during preparation disposes late prepared resources without SDK launch',async()=>{
  const f=fixture(),gate=deferred<void>(),entered=deferred<void>(),controller=new AbortController();const prepare=f.deps.prepare;
  f.deps.prepare=async(...args)=>{entered.resolve();await gate.promise;expect(args[2].aborted).toBe(true);return prepare(...args);};
  const result=runWorkspaceHelper(f.binding,{role:'planner',brief:'question'},controller.signal,f.deps);await entered.promise;controller.abort();gate.resolve();
  expect((await result).reason).toBe('cancelled');expect(f.log).not.toContain('start');expect(f.log).toContain('dispose');expect(f.log.at(-1)).toBe('unregister');
});

test('inflight cancel interrupts same run and waits for runner/observer before disposal',async()=>{
  const f=fixture(),gate=deferred<void>(),entered=deferred<void>(),controller=new AbortController();f.body(async()=>{entered.resolve();await gate.promise;return {ok:true,summary:'late',sessionId:'child',costUsd:0};});
  let finished=false;const result=runWorkspaceHelper(f.binding,{role:'planner',brief:'question'},controller.signal,f.deps).then(x=>{finished=true;return x;});await entered.promise;controller.abort();await Promise.resolve();expect(f.log).toContain('interrupt');expect(finished).toBe(false);expect(f.log).not.toContain('dispose');gate.resolve();
  expect((await result).reason).toBe('cancelled');expect(f.log.indexOf('observed')).toBeLessThan(f.log.indexOf('dispose'));
});

test('startup throw and helper failure return bounded fixed metadata and dispose',async()=>{
  for(const synchronous of [true,false]){const f=fixture();if(synchronous)f.deps.start=()=>{throw Error('private secret path');};else f.body(async()=>{throw Error('private secret path');});
    const out=await runWorkspaceHelper(f.binding,{role:'planner',brief:'question'},new AbortController().signal,f.deps);expect(out.reason).toBe('unavailable');expect(JSON.stringify(out)).not.toContain('private');expect(f.log).toContain('dispose');expect(f.log.at(-1)).toBe('unregister');}
});

test('child output references are copied into parent registry before disposal and unknown handles omitted',async()=>{
  const f=fixture();let childRef='';f.body(async d=>{childRef=(await d.mainWorkspace!.outputArtifacts.write('durable evidence')).reference!;return {ok:true,summary:`${childRef} neo-output:00000000-0000-0000-0000-000000000000`,sessionId:'child',costUsd:0};});
  const out=await runWorkspaceHelper(f.binding,{role:'reviewer',brief:'question'},new AbortController().signal,f.deps);expect(out.ok).toBe(true);expect(out.answer).not.toContain(childRef);expect(out.answer).toContain('[helper output unavailable]');
  const parentRef=out.answer.match(/neo-output:[0-9a-f-]{36}/)![0];expect(await f.binding.outputArtifacts.read(parentRef)).toMatchObject({ok:true,text:'durable evidence'});
});

test('oversized artifacts cannot become usable handles and summaries are bounded',async()=>{
  const f=fixture();f.body(async d=>{const ref=(await d.mainWorkspace!.outputArtifacts.write('x'.repeat(9000))).reference!;return {ok:true,summary:ref+'x'.repeat(9000),sessionId:'child',costUsd:0};});
  const out=await runWorkspaceHelper(f.binding,{role:'reviewer',brief:'question'},new AbortController().signal,f.deps);expect(out.answer.length).toBeLessThanOrEqual(8000);expect(out.truncated).toBe(true);expect(out.answer).not.toMatch(/neo-output:/);
});

test('no workspace lease spans the model wait and late child calls drain before disposal',async()=>{
  const f=fixture(),entered=deferred<void>(),gate=deferred<void>(),callStarted=deferred<void>(),callEnd=deferred<void>();
  const prepare=f.deps.prepare;f.deps.prepare=async(...args)=>{const p=await prepare(...args);p.toolsDeps.fetch=async()=>{callStarted.resolve();await callEnd.promise;return {ok:true};};return p;};
  let lateCall:Promise<unknown>|undefined;
  f.body(async d=>{entered.resolve();await gate.promise;lateCall=tools(d).workspace_fetch!.handler({url:'https://example.com'});await callStarted.promise;return {ok:true,summary:'child done',sessionId:'child',costUsd:0};});
  let ended=false;const result=runWorkspaceHelper(f.binding,{role:'planner',brief:'question'},new AbortController().signal,f.deps).then(r=>{ended=true;return r;});
  await entered.promise;let leased=false;await f.lock.withLease(1,async()=>{leased=true;});expect(leased).toBe(true);
  gate.resolve();await callStarted.promise;await Promise.resolve();expect(ended).toBe(false);expect(f.log).not.toContain('dispose');callEnd.resolve();expect((await result).ok).toBe(true);await lateCall;expect(f.log.indexOf('refresh')).toBeLessThan(f.log.indexOf('dispose'));
});

test('abort inside synchronous startup interrupts the returned handle and drains child fetch cancellation',async()=>{
  const f=fixture(),controller=new AbortController();const start=f.deps.start!;
  f.deps.start=(...args)=>{controller.abort();return start(...args);};
  expect((await runWorkspaceHelper(f.binding,{role:'planner',brief:'question'},controller.signal,f.deps)).reason).toBe('cancelled');expect(f.log).toContain('interrupt');expect(f.log).toContain('dispose');
});

test('secret answers and referenced artifacts are withheld; cleanup failure cannot claim success',async()=>{
  const secret=['sk','proj','Ab1'.repeat(10)].join('-');
  const f=fixture();f.body(async d=>{const ref=(await d.mainWorkspace!.outputArtifacts.write(secret)).reference!;return {ok:true,summary:ref,sessionId:'child',costUsd:0};});
  expect((await runWorkspaceHelper(f.binding,{role:'reviewer',brief:'question'},new AbortController().signal,f.deps)).answer).toBe('[helper output unavailable]');
  const g=fixture();g.body(async()=>({ok:true,summary:secret,sessionId:'child',costUsd:0}));expect((await runWorkspaceHelper(g.binding,{role:'planner',brief:'question'},new AbortController().signal,g.deps)).answer).toBe('[withheld secret]');
  const h=fixture(),prepare=h.deps.prepare;h.deps.prepare=async(...args)=>{const p=await prepare(...args);p.dispose=async()=>{throw Error('private cleanup detail');};return p;};
  const out=await runWorkspaceHelper(h.binding,{role:'planner',brief:'question'},new AbortController().signal,h.deps);expect(out).toMatchObject({ok:false,reason:'unavailable'});expect(JSON.stringify(out)).not.toContain('private');expect(h.log.at(-1)).toBe('unregister');
});

test('multibyte artifacts exceeding maxFileBytes are explicitly omitted instead of transferred',async()=>{
  const f=fixture();
  f.deps.cfg={...f.deps.cfg,parallel:{tools:{maxFileBytes:1024}}} as unknown as NeoConfig;
  let childRef='';
  f.body(async d=>{childRef=(await d.mainWorkspace!.outputArtifacts.write('é'.repeat(800))).reference!;return {ok:true,summary:childRef,sessionId:'child',costUsd:0};});
  const out=await runWorkspaceHelper(f.binding,{role:'reviewer',brief:'question'},new AbortController().signal,f.deps);
  expect(out.ok).toBe(true);
  expect(out.answer).toBe('[helper output omitted: artifact byte limit]');
  expect(out.answer).not.toContain('neo-output:');
  expect(f.binding.outputArtifacts.has(childRef)).toBe(false);
});

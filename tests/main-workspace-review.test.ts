import {afterEach,test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,linkSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {runWorkspaceReview,type WorkspaceReviewDeps} from '../src/engine/main-workspace-review';
import {createWorkspaceReadViewIssuer} from '../src/engine/main-workspace-read-view';
import {DEFAULT_INSTRUCTION_FILES_CFG,type SnapshotFs} from '../src/engine/instruction-files';
import type {NeoConfig} from '../src/config';
import type {ReviewInput} from '../src/engine/review';
import type {RunDeps} from '../src/engine/session-runner';
const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
function fixture(attempts=1){
 const root=mkdtempSync('/tmp/neo-review-test-');roots.push(root);
 const canonical=join(root,'A'),path=join(root,'B');for(const p of [canonical,path])mkdirSync(p,{mode:0o700});
 writeFileSync(join(canonical,'code.ts'),'canonical A');writeFileSync(join(path,'code.ts'),'owned B needle');
 const tree=Object.freeze({path,key:'b-tree',revision:'b'.repeat(40),state:'ready' as const});let trees=[tree],live=true;
 const log:string[]=[],orders:any[]=[],calls:any[]=[],cwds:string[]=[];
 let body=async(client:Client,_options:any)=>{await client.callTool({name:'review',arguments:{deficiencies:[]}});};
 const issuer=createWorkspaceReadViewIssuer({owner:{rootTodoId:1},assertOwner:()=>{if(!live)throw Error('Owner ended');},registeredTrees:()=>trees,
  projectFolder:canonical,reviewedOrderId:'reviewed',publicRevision:tree.revision,publicTree:tree});
 const fs:SnapshotFs={list:()=>[],read:()=>undefined,stat:()=>undefined,gitFiles:()=>[]};
 const cfg={workers:{review:{model:'review-model',effort:'max'}},planner:{model:'planner-model',effort:'low'},models:{default:'claude-opus-5-5',aliases:{'review-model':'claude-opus-5-5','planner-model':'claude-sonnet-5-5'}},workerEnv:{},verify:{review:{attempts,timeoutMs:0,maxTurns:7,maxDeficiencies:10,loadProjectRules:true}}} as unknown as NeoConfig;
 const input:ReviewInput={orderId:'reviewed',worktree:path,project:'p',brief:'check B',workKind:'feature',noChangeClaim:false,diff:'A to B',evidence:[],findings:[],acceptance:[]};
 const query=((args:any)=>{calls.push(args);return(async function*(){
  const client=new Client({name:'review-sdk-fake',version:'1'}),[ct,st]=InMemoryTransport.createLinkedPair();
  await args.options.mcpServers.neo_workspace.instance.connect(st);await client.connect(ct);
  try{await body(client,args.options);}finally{await client.close();}
  yield {type:'result',subtype:'success',result:'prose is ignored',total_cost_usd:0.25,modelUsage:{'claude-opus-5-5':{inputTokens:10,outputTokens:2,cacheReadInputTokens:0,cacheCreationInputTokens:0,costUSD:0.25}},session_id:'fake-review'};
 })();}) as NonNullable<RunDeps['query']>;
 const deps:WorkspaceReviewDeps={cfg,parentOrder:{id:'reviewed',source:'neo',folder:canonical,task:'private original transcript',chatId:1,createdAt:0},workClass:'background',todoId:2,cause:{msgId:3,threadId:4},approvedInstructions:new Set(),
  ledger:{recordOrder:(o,lineage)=>{orders.push({o,lineage});log.push('record');},recordOutcome:(_id,out)=>log.push(out),setOrderStart:()=>log.push('start'),setOrderEnd:()=>log.push('end')},
  admit:async()=>true,issueView:()=>{const view=issuer.issue();return {view,revoke:()=>{log.push('revoke');issuer.revoke(view);}};},
  register:()=>{log.push('register');return ()=>log.push('unregister');},
  prepare:async()=>{const sdkCwd=mkdtempSync(join(root,'sdk-'));cwds.push(sdkCwd);log.push('prepare');return {sdkCwd,
   runDeps:{query,instructionFs:fs,instructionFiles:{cfg:DEFAULT_INSTRUCTION_FILES_CFG,mode:'deny',launch:'review'},instructionMemoryDir:false,
    resume:'ambient',forkSession:true,tools:['Bash'],skills:'all',settingSources:['user'],mcpServers:{foreign:{}}},
   readDeps:{searchBinary:Bun.which('rg')!,limits:{maxFileBytes:1024,maxSearchHits:2}},refreshInstructions:async()=>{log.push('refresh');},dispose:async()=>{log.push('dispose');rmSync(sdkCwd,{recursive:true,force:true});}};},
 };
 return {input,deps,root,path,canonical,tree,orders,log,calls,cwds,issuer,setLive:(v:boolean)=>{live=v;},replaceTree:()=>{trees=[{...tree}];},body:(fn:typeof body)=>{body=fn;}};
}

test('real review parser and fake SDK stream use strict MCP, B bytes, configured review profile and canonical child accounting',async()=>{
 const f=fixture();f.body(async(client,options)=>{
  expect(options.cwd).not.toBe(f.path);expect(options.cwd).not.toBe(f.canonical);
  expect(options.tools).toEqual([]);expect(options.settingSources).toEqual([]);expect(options.skills).toEqual([]);expect(options.plugins).toEqual([]);
  expect(options.resume).toBeUndefined();expect(options.forkSession).toBeUndefined();expect(options.agents).toBeUndefined();
  expect(options.model).toBe('claude-opus-5-5');expect(options.effort).toBe('max');expect(options.maxTurns).toBe(7);
  for(const tool of ['Read','Bash','Agent','mcp__neo_workspace__report','mcp__neo_workspace__workspace_edit','mcp__neo_workspace__workspace_consult'])expect((await options.canUseTool(tool,{})).behavior).toBe('deny');
  const listed=await client.listTools();expect(listed.tools.map(t=>t.name).sort()).toEqual(['review','workspace_read','workspace_search']);
  const read=await client.callTool({name:'workspace_read',arguments:{path:'code.ts'}});expect(JSON.stringify(read)).toContain('owned B needle');expect(JSON.stringify(read)).not.toContain('canonical A');
  expect((await client.callTool({name:'workspace_read',arguments:{path:'code.ts',root:f.canonical}})).isError).toBe(true);
  const search=await client.callTool({name:'workspace_search',arguments:{pattern:'needle'}});expect(JSON.stringify(search)).toContain('code.ts');
  expect((await client.callTool({name:'review',arguments:{deficiencies:[{severity:'minor',text:'bad'}]}})).isError).toBe(true);
  await client.callTool({name:'review',arguments:{deficiencies:[]}});
  await client.callTool({name:'review',arguments:{deficiencies:[{severity:'major',text:'second callback ignored'}]}});
 });
 const out=await runWorkspaceReview(f.input,f.deps);expect(out).toMatchObject({called:true,deficiencies:[]});
 expect(f.calls).toHaveLength(1);expect(f.orders[0].o.task).toContain('mcp__neo_workspace__review');expect(f.orders[0].o.task).not.toContain('mcp__neo__review');
 expect(f.orders[0].o.task).not.toContain('private original transcript');
 expect(f.orders[0].o.folder).toBe(f.canonical);expect(f.orders[0].o.id).not.toBe('reviewed');expect(f.orders[0].lineage).toEqual({cause:f.deps.cause,parentOrderId:'reviewed'});
 expect(f.log.indexOf('register')).toBeLessThan(f.log.indexOf('prepare'));expect(f.log.indexOf('refresh')).toBeLessThan(f.log.indexOf('dispose'));expect(f.log.indexOf('dispose')).toBeLessThan(f.log.indexOf('revoke'));
 expect(f.log).toContain('done');expect(f.log).toContain('end');
});

test('prose-only attempts retry with new child, cwd and view and never become a verdict',async()=>{
 const f=fixture(2);f.body(async()=>{});const out=await runWorkspaceReview(f.input,f.deps);
 expect(out.called).toBe(false);expect(f.calls).toHaveLength(2);expect(new Set(f.cwds).size).toBe(2);expect(new Set(f.orders.map(x=>x.o.id)).size).toBe(2);expect(f.log.filter(x=>x==='revoke')).toHaveLength(2);
});

test('stale owner or recreated registered tree refuses before SDK; forged view cannot launch',async()=>{
 for(const corrupt of ['owner','tree','forged'] as const){const f=fixture();if(corrupt==='owner')f.setLive(false);else if(corrupt==='tree')f.replaceTree();else f.deps.issueView=()=>({view:{kind:'verification-read-view'},revoke:()=>{}});
  expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(f.calls).toHaveLength(0);
 }
});

test('absolute traversal secret symlink hardlink and canonical A paths refuse through real MCP',async()=>{
 const f=fixture();writeFileSync(join(f.path,'.env'),'PRIVATE=secret');symlinkSync(join(f.canonical,'code.ts'),join(f.path,'symlink'));linkSync(join(f.canonical,'code.ts'),join(f.path,'hardlink'));
 f.body(async client=>{for(const path of [f.canonical,join(f.canonical,'code.ts'),'../A/code.ts','.env','symlink','hardlink'])expect((await client.callTool({name:'workspace_read',arguments:{path}})).isError).toBe(true);await client.callTool({name:'review',arguments:{deficiencies:[]}});});
 expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(true);
});

test('owner invalidation or final observer/cleanup failure invalidates an early passing callback',async()=>{
 for(const fail of ['owner','refresh','dispose'] as const){const f=fixture();
  if(fail==='owner')f.body(async client=>{await client.callTool({name:'review',arguments:{deficiencies:[]}});f.setLive(false);});
  else {const prepare=f.deps.prepare;f.deps.prepare=async(...args)=>{const p=await prepare(...args);p[fail==='refresh'?'refreshInstructions':'dispose']=async()=>{throw Error('private error');};return p;};}
  expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(f.log).toContain('failed');expect(f.log).toContain('end');
 }
});

test('budget hold, unsupported provider and required images construct no SDK',async()=>{
 for(const fail of ['budget','provider','images'] as const){const f=fixture();if(fail==='budget')f.deps.admit=async()=>false;else if(fail==='provider')f.deps.cfg.providers={ownWork:'codex'} as any;else f.input.captures=['/caller/image.png'];
  expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(f.calls).toHaveLength(0);expect(f.log).not.toContain('prepare');
 }
});

test('cancel during preparation waits for late resources then disposes, without an SDK',async()=>{
 const f=fixture(),entered=deferred(),gate=deferred(),abort=new AbortController();f.deps.signal=abort.signal;const prepare=f.deps.prepare;
 f.deps.prepare=async(...args)=>{entered.resolve();await gate.promise;return prepare(...args);};let settled=false;
 const out=runWorkspaceReview(f.input,f.deps).then(x=>{settled=true;return x;});await entered.promise;abort.abort();await Promise.resolve();expect(settled).toBe(false);gate.resolve();expect((await out).called).toBe(false);expect(f.calls).toHaveLength(0);expect(f.log).toContain('dispose');expect(f.log).toContain('end');
});

test('cancel in SDK stream drains stream before disposal and invalidates early callback',async()=>{
 const f=fixture(),entered=deferred(),gate=deferred(),abort=new AbortController();f.deps.signal=abort.signal;
 f.body(async client=>{await client.callTool({name:'review',arguments:{deficiencies:[]}});entered.resolve();await gate.promise;});let settled=false;
 const out=runWorkspaceReview(f.input,f.deps).then(x=>{settled=true;return x;});await entered.promise;abort.abort();await Promise.resolve();expect(settled).toBe(false);expect(f.log).not.toContain('dispose');gate.resolve();expect((await out).called).toBe(false);expect(f.log).toContain('dispose');
});

test('sealed governed fetch refuses policy denial and drains cancellation before storage cleanup',async()=>{
 const {createWorkspaceFetch}=await import('../src/engine/main-workspace-fetch');
 const {assertWorkspaceReadView}=await import('../src/engine/main-workspace-read-view');
 const f=fixture(),entered=deferred(),gate=deferred(),abort=new AbortController();f.deps.signal=abort.signal;
 let requests=0,authorizations=0;
 const prepare=f.deps.prepare;
 f.deps.prepare=async(...args)=>{const p=await prepare(...args);const fetcher=createWorkspaceFetch<import('../src/engine/main-workspace-profile').SealedReviewRunBinding>({limits:{},
  assertCurrent:b=>{assertWorkspaceReadView(b.view);},assertAllowed:(_b,url)=>{if(url.pathname==='/deny')throw Error('Policy denied');},
  authorize:async()=>{authorizations++;},lookup:async()=>[{address:'8.8.8.8',family:4}],
  request:async req=>{requests++;entered.resolve();await new Promise<void>(resolve=>req.signal.addEventListener('abort',()=>resolve(),{once:true}));await gate.promise;return {status:200,contentType:'text/plain',text:'public research'};},
 });p.fetch=fetcher.fetch;return p;};
 f.body(async client=>{
  expect((await client.callTool({name:'workspace_fetch',arguments:{url:'https://example.com/deny'}})).isError).toBe(true);
  expect(authorizations).toBe(0);expect(requests).toBe(0);
  const pending=client.callTool({name:'workspace_fetch',arguments:{url:'https://example.com/ok'}});
  await entered.promise;abort.abort();await Promise.resolve();expect(f.log).not.toContain('dispose');gate.resolve();expect((await pending).isError).toBe(true);
 });
 expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(requests).toBe(1);expect(f.log).toContain('dispose');expect(f.log.indexOf('dispose')).toBeLessThan(f.log.indexOf('revoke'));
});

test('stale view during asynchronous search is rejected and cannot submit a verdict',async()=>{
 const f=fixture();let called=0;const prepare=f.deps.prepare;
 f.deps.prepare=async(...args)=>{const p=await prepare(...args);p.readDeps.run=async()=>{called++;f.setLive(false);return {stdout:'',stderr:'',exit:1,timedOut:false,truncated:false,durationMs:0};};return p;};
 f.body(async client=>{expect((await client.callTool({name:'workspace_search',arguments:{pattern:'needle'}})).isError).toBe(true);expect((await client.callTool({name:'review',arguments:{deficiencies:[]}})).isError).toBe(true);});
 expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(called).toBe(1);
});

test('runner books canonical child review spend once; aggregated review result does not book again',async()=>{
 const {spendDelta}=await import('../src/engine/spend');const f=fixture(2),bookings:import('../src/engine/spend-sink').BookInput[]=[];
 let attempts=0;f.body(async client=>{if(++attempts===2)await client.callTool({name:'review',arguments:{deficiencies:[]}});});
 f.deps.spendSink={book:e=>{bookings.push(e);if(!e.reading)throw Error('Expected completed fake result');return spendDelta({provider:e.provider,reading:e.reading,streamed:e.reading,first:e.first,resumed:false});}};
 const out=await runWorkspaceReview(f.input,f.deps);expect(out.called).toBe(true);expect(bookings).toHaveLength(2);expect(out.costUsd).toBe(0.5);
 for(const [index,booking] of bookings.entries())expect(booking.labels).toEqual({source:'review',workClass:'background',folder:f.canonical,project:'p',orderId:f.orders[index].o.id,todoId:2});
});

test('retry refuses reused transport directories and search/output budgets remain bounded',async()=>{
 const f=fixture(2),prepare=f.deps.prepare;let firstCwd='';
 f.deps.prepare=async(...args)=>{const p=await prepare(...args);if(!firstCwd)firstCwd=p.sdkCwd;else p.sdkCwd=firstCwd;return p;};
 f.body(async(client)=>{const search=await client.callTool({name:'workspace_search',arguments:{pattern:'needle'}});expect(JSON.stringify(search)).toContain('outputChars');});
 expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(f.calls).toHaveLength(1);expect(f.log).toContain('failed');
});

test('actual final instruction snapshot exception after refresh invalidates the callback',async()=>{
 const f=fixture(),prepare=f.deps.prepare;
 f.deps.prepare=async(...args)=>{const p=await prepare(...args);let refreshed=false;
  p.runDeps.instructionFs={list:()=>[],read:()=>undefined,gitFiles:()=>[],stat:()=>{if(refreshed)throw Error('Final snapshot unavailable');return undefined;}};
  p.refreshInstructions=async()=>{refreshed=true;};return p;};
 const out=await runWorkspaceReview(f.input,f.deps);expect(out.called).toBe(false);expect(f.log).toContain('failed');
});

test('owner staleness or cancellation during async disposal invalidates the callback before revocation',async()=>{
 for(const failure of ['owner','cancel'] as const){
  const f=fixture(),prepare=f.deps.prepare,entered=deferred(),gate=deferred(),abort=new AbortController();f.deps.signal=abort.signal;
  f.deps.prepare=async(...args)=>{const p=await prepare(...args),dispose=p.dispose;p.dispose=async()=>{entered.resolve();await gate.promise;await dispose();};return p;};
  const out=runWorkspaceReview(f.input,f.deps);await entered.promise;if(failure==='owner')f.setLive(false);else abort.abort();gate.resolve();
  expect((await out).called).toBe(false);expect(f.log).toContain('failed');
 }
});

test('unavailable actual baseline snapshot cannot authorize a passing sealed callback',async()=>{
 const f=fixture(),prepare=f.deps.prepare;
 f.deps.prepare=async(...args)=>{const p=await prepare(...args);p.runDeps.instructionFs={list:()=>[],read:()=>undefined,gitFiles:()=>[],stat:()=>{throw Error('Baseline snapshot unavailable');}};return p;};
 expect((await runWorkspaceReview(f.input,f.deps)).called).toBe(false);expect(f.log).toContain('failed');
});

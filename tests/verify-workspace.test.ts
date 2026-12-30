import { expect, test } from 'bun:test';
import { openLedger } from '../src/engine/ledger';
import { createVerifyHub } from '../src/engine/verify-hub';
import { DEFAULT_VERIFY_CFG } from '../src/engine/verify-cfg';
import type { NeoConfig } from '../src/config';
import type { HubVerifyInput } from '../src/engine/verify-hub';

test('private reference without a resolver records unavailable before host context or source reads', async () => {
 const ledger=openLedger(':memory:');
 const hub=createVerifyHub({ledger,cfg:()=>({verify:DEFAULT_VERIFY_CFG} as NeoConfig),neoFolder:'/tmp',now:()=>1,
  run:async()=>{throw Error('host command');},review:async()=>{throw Error('host review');},runOrder:async()=>{throw Error('host SDK');}});
 const input={orderId:'private-order',todoId:1,project:'proj',folder:'/private',repoFolder:'/private',policyFolder:'/canonical',
  workKind:'chore',size:'quick',brief:'',frozen:{kind:'none',why:'no_checks',detail:''},acceptance:[],trigger:'settle',
  workspaceSource:{kind:'running',attempt:{todoId:1,orderId:'private-order',workspace:{rootTodoId:1,currentTodoId:1,generation:1}}}} as HubVerifyInput;
 const result=await hub.verify(input);
 expect(result.result).toBe('unavailable');
 expect(result.reason).toContain('workspace');
 expect(ledger.listEvents({kind:'verification_end',orderId:'private-order'})).toHaveLength(1);

});

import type { WorkspaceVerificationBundle } from '../src/engine/workspace-verification';
import type { VerifyFiles } from '../src/engine/verify-files';
import { resolvePolicy } from '../src/engine/verify-policy';
import { clearVerifyCache } from '../src/engine/verify';

function fixture(mode: 'enforce' | 'observe' = 'enforce') {
 clearVerifyCache();
 const ledger=openLedger(':memory:');
 const todo=ledger.addTodo({project:'proj',folder:'/canonical',brief:'work',workClass:'interactive',createdBy:'operator'},1);
 const reserved=ledger.reserveMainWorkspace({rootTodoId:todo.id,currentTodoId:todo.id,projectFolder:todo.folder,path:'/private',branch:`neo/todo-${todo.id}`,baseBranch:'dev',baseSha:'a'.repeat(40),ports:[],namespace:'private',at:1,projectCapacity:2,hostCapacity:2,activeProjectRuns:0,activeHostRuns:0});
 if ('refused' in reserved) throw Error(reserved.refused);
 const attempt={todoId:todo.id,orderId:'private-order',workspace:{rootTodoId:todo.id,currentTodoId:todo.id,generation:reserved.generation}};
 ledger.recordOrder({id:attempt.orderId,source:'neo',folder:todo.folder,task:'work',chatId:1,createdAt:1});
 ledger.updateTodo(todo.id,{status:'running',orderId:attempt.orderId});
 expect(ledger.setMainWorkspace(attempt.workspace,'reserved',{state:'running',orderId:attempt.orderId,updatedAt:2})).toBe(true);
 const calls:string[]=[];
 const policy=resolvePolicy('/private','b'.repeat(40),{show:(_f,_s,p)=>p==='.neo/checks.json'?JSON.stringify({version:1,setup:[{name:'install',run:['install']}],checks:[{name:'unit',run:['unit']}]}):undefined,ls:()=>[]},DEFAULT_VERIFY_CFG);
 if(policy.kind!=='ok')throw Error('policy fixture');
 ledger.savePolicy('/canonical',policy.hash,policy.policy,1);ledger.acceptPolicy('/canonical',policy.hash,'operator',1);
 const files:VerifyFiles={restoreFrozenFiles:async()=>{calls.push('restore');return [];},writeContract:async()=>{},overlayHeldOut:async()=>{},captureManifest:async()=>({problem:'missing'}),captureFile:async()=>({problem:'missing'}),removeJunit:async()=>{},readJunit:async()=> 'missing' as const,removeInbox:async()=>{},existingFiles:async(_t,p)=>[...p],captureFingerprint:async()=>{calls.push('fingerprint');return '';}};
 let cleanup=async()=>true;
 const bundle:WorkspaceVerificationBundle={canonicalProjectFolder:'/canonical',folder:'/private',repoFolder:'/private',files,
  run:async(argv,o)=>{expect(o.cwd).toBe('/scratch');calls.push(argv[0]!);return {exit:0,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:1};},
  git:{head:async f=>{expect(['/private','/consumer/checkout']).toContain(f);calls.push('head');return 'b'.repeat(40);},dirtyOwn:async()=>[],diff:async f=>{expect(['/private','/consumer/checkout']).toContain(f);calls.push('diff');return '';},isAncestor:async()=>true,show:async()=>undefined,worktreeAdd:async f=>{expect(['/private','/consumer/checkout']).toContain(f);calls.push('add');return {path:'/scratch'};},worktreeRemove:async f=>{expect(['/private','/consumer/checkout']).toContain(f);calls.push('remove');return cleanup();},apply:async()=>true},
  policyAtHead:async(f,s)=>{expect(['/private','/consumer/checkout']).toContain(f);expect(s).toBe('b'.repeat(40));calls.push('policy');return policy;},heldOut:()=>undefined,
  securityScan:async()=>{calls.push('scan');return {available:true,incomplete:false,findings:[]};},review:async()=>{calls.push('review');return {called:true,deficiencies:[],costUsd:0};},contractContext:async()=>{calls.push('context');return {mode:'order',envs:['dev'],provides:[],consumes:[]};}};
 const input:HubVerifyInput={workspaceSource:{kind:'running',attempt},orderId:attempt.orderId,todoId:todo.id,project:'proj',folder:'/private',repoFolder:'/private',policyFolder:'/canonical',workKind:'chore',size:'quick',brief:'',baseSha:'a'.repeat(40),endHead:'b'.repeat(40),endClean:true,frozen:{kind:'frozen',hash:policy.hash,policy:policy.policy},acceptance:[],trigger:'settle'};
 let resolve=async()=>bundle;
 const hub=createVerifyHub({ledger,cfg:()=>({verify:{...DEFAULT_VERIFY_CFG,mode}} as NeoConfig),neoFolder:'/tmp',now:()=>1,resolveWorkspaceSource:()=>resolve(),
  run:async()=>{throw Error('HOST COMMAND');},review:async()=>{throw Error('HOST REVIEW');},runOrder:async()=>{throw Error('HOST SDK');},contracts:{deps:()=>{throw Error('HOST CONTRACT');}}});
 return {ledger,todo,attempt,bundle,input,hub,calls,cleanup:(f:typeof cleanup)=>cleanup=f,resolver:(f:typeof resolve)=>resolve=f};
}

test('complete private bundle runs frozen setup/checks and awaits scratch cleanup, records canonical identity',async()=>{
 const f=fixture();const v=await f.hub.verify(f.input);expect(v.result).toBe('pass');
 expect(f.calls).toEqual(['policy','diff','policy','add','restore','install','unit','remove']);
 expect(f.ledger.listEvents({kind:'verification_end',orderId:f.input.orderId})[0]?.folder).toBe('/canonical');
 expect(f.ledger.mainWorkspaceForTodo(f.todo.id)?.state).toBe('running');
});
test('stale generation after awaited resolver refuses before producer/files reads',async()=>{
 const f=fixture();f.resolver(async()=>{f.ledger.setMainWorkspace(f.attempt,'running',{state:'quarantined',updatedAt:3});return f.bundle;});
 const v=await f.hub.verify(f.input);expect(v.result).toBe('unavailable');expect(f.calls).toEqual([]);
});
test('missing private callback and missing policy never fall back to host',async()=>{
 for(const kind of ['review','contractContext','policy'] as const){const f=fixture();if(kind==='policy')f.bundle.policyAtHead=async()=>({kind:'none'});else delete (f.bundle as unknown as Record<string,unknown>)[kind];
 const v=await f.hub.verify(f.input);expect(v.result).toBe('unavailable');expect(f.calls).toEqual([]);}
});
test('scratch cleanup failure is visible and the shared slot is released',async()=>{
 const f=fixture();f.cleanup(async()=>false);expect((await f.hub.verify(f.input)).result).toBe('unavailable');
 f.cleanup(async()=>true);expect((await f.hub.verify({...f.input,trigger:'reverify'})).result).toBe('pass');
});
test('omitted private marker refuses and legacy reverify refuses before host HEAD',async()=>{
 const f=fixture();const {workspaceSource,...omitted}=f.input;
 expect((await f.hub.verify(omitted)).result).toBe('unavailable');
 expect((await f.hub.reverify(f.input.orderId,'operator')).ok).toBe(false);expect(f.calls).toEqual([]);
});

test('private sealed reviewer and security scan are selected together',async()=>{
 const f=fixture();f.input.claim={status:'no_change_needed',summary:'done',ran:[],changed:[],ref:null,risks:[],assumptions:[]};
 const v=await f.hub.verify(f.input);expect(v.result).toBe('pass');expect(f.calls).toContain('scan');expect(f.calls).toContain('review');
});
for(const mode of ['enforce','observe'] as const) test(`private sided context avoids canonical builder in ${mode}`,async()=>{
 const f=fixture(mode);if(f.input.frozen.kind!=='frozen')throw Error();
 f.input.frozen.policy.groups.contract=[{name:'contract',argv:['contract'],side:'provider'}];
 const v=await f.hub.verify(f.input);expect(v.result).toBe('pass');expect(f.calls).toContain('context');
 f.bundle.contractContext=async()=>{throw Error('private context unavailable');};
 expect((await f.hub.verify(f.input)).result).toBe('unavailable');
});
test('abort and command exception await cleanup and release slot',async()=>{
 const f=fixture();f.bundle.run=async()=>{throw Error('private executor failed');};
 const first=await f.hub.verify(f.input);expect(first.result).toBe('unavailable');expect(f.calls.at(-1)).toBe('remove');
 const abort=new AbortController();abort.abort();
 const second=await f.hub.verify({...f.input,trigger:'reverify',signal:abort.signal});expect(second.result).toBe('unavailable');
});
test('consumer B policy resolves privately and records drift only under canonical A identity; hold remains active',async()=>{
 const f=fixture();
 expect(f.ledger.requireTodoFinalization(f.attempt,3)).toBe(true);
 expect(f.ledger.finalizeTodoAttempt(f.attempt,'complete',4)).toBe(true);
 expect(f.ledger.setMainWorkspace(f.attempt,'running',{state:'finalizing',updatedAt:4})).toBe(true);
 expect(f.ledger.settleWorkspaceAttempt(f.attempt,'retained',5)).toBe(true);
 f.ledger.updateTodo(f.todo.id,{status:'awaiting-acceptance'});
 f.ledger.recordEvent('claim_recorded',{orderId:f.input.orderId,at:5,data:{status:'ready',summary:'done'}});
 const token={id:'12345678-1234-4234-8234-123456789abc',rootTodoId:f.todo.id,sourceTodoId:f.todo.id,sourceGeneration:f.attempt.workspace.generation,requestedTodoId:f.todo.id,requestedOrderId:f.input.orderId};
 const c=f.ledger.reserveWorkspaceConsumer({...token,kind:'reverify',expectedSourceState:'retained',storageRoot:'/consumer',at:6,projectCapacity:2,hostCapacity:2,activeProjectRuns:0,activeHostRuns:0});
 if('refused' in c)throw Error(c.refused);
 expect(f.ledger.activateWorkspaceConsumer(token,'b'.repeat(40),7)).toBe(true);
 f.bundle.folder='/consumer/checkout';f.bundle.repoFolder='/consumer/checkout';
 const privateB=resolvePolicy('/private','b'.repeat(40),{show:(_f,_s,p)=>p==='.neo/checks.json'?JSON.stringify({version:1,checks:[{name:'different',run:['changed']}]}):undefined,ls:()=>[]},DEFAULT_VERIFY_CFG);
 f.bundle.policyAtHead=async(folder,sha)=>{expect(['/private','/consumer/checkout']).toContain(folder);expect(sha).toBe('b'.repeat(40));return privateB;};
 const v=await f.hub.verify({...f.input,folder:'/consumer/checkout',repoFolder:'/consumer/checkout',workspaceSource:{kind:'consumer',token},trigger:'reverify'});
 expect(v.result).toBe('pass');expect(f.calls).toContain('unit');expect(f.calls).not.toContain('changed');
 expect(f.ledger.attentionRows('proj','verify').find(x=>x.kind==='policy_changed')?.folder).toBe('/canonical');
 expect(f.ledger.workspaceConsumer(token.id)?.state).toBe('active');
});

test('verification waits for scratch removal before resolving or reusing its repository slot',async()=>{
 const f=fixture();let entered!:()=>void,finish!:()=>void;
 const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>finish=r);
 f.cleanup(async()=>{entered();await gate;return true;});
 let ended=false;const first=f.hub.verify(f.input).then(v=>{ended=true;return v;});await ready;
 const fingerprints=f.calls.filter(x=>x==='diff').length;
 const second=f.hub.verify({...f.input,trigger:'reverify'});
 await Promise.resolve();expect(ended).toBe(false);expect(f.calls.filter(x=>x==='diff')).toHaveLength(fingerprints);
 finish();expect((await first).result).toBe('pass');expect((await second).result).toBe('pass');
});

test('source identity changed while contract context awaits refuses before private producers',async()=>{
 const f=fixture();if(f.input.frozen.kind!=='frozen')throw Error();f.input.frozen.policy.groups.contract=[{name:'contract',argv:['contract'],side:'provider'}];
 f.bundle.contractContext=async()=>{f.ledger.setMainWorkspace(f.attempt,'running',{state:'quarantined',updatedAt:3});return {mode:'order',envs:['dev'],provides:[],consumes:[]};};
 expect((await f.hub.verify(f.input)).result).toBe('unavailable');expect(f.calls).toEqual(['policy']);
});

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

test('one selected bundle feeds acceptance, held-out, captures, sided contracts, migration and sealed review through real producers/store',async()=>{
 const f=fixture();if(f.input.frozen.kind!=='frozen')throw Error();const p=f.input.frozen.policy;
 p.paths={tests:['tests/**'],docs:[],ui:['src.ts'],migration:['src.ts'],contract:['src.ts']};p.heldOut=true;p.locales=['en'];
 p.groups.migration=[{name:'migrate',argv:['migration']}];p.groups.contract=[{name:'consumer',argv:['contract','{contract}'],side:'consumer'}];
 f.input.size='standard';f.input.evidenceInbox='/private/inbox';f.input.acceptance=[{id:'a1',text:'works',kind:'required-auto',check:['acceptance']}];
 f.input.claim={status:'ready',summary:'done',ran:[],changed:[],ref:null,risks:[],assumptions:[],migration:{compat:'backward',reason:'compatible migration'}};
 const diff='diff --git a/src.ts b/src.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src.ts\n@@ -0,0 +1 @@\n+export const x=1;\n';
 f.bundle.git.diff=async()=>{f.calls.push('diff');return diff;};f.bundle.git.apply=async()=>{f.calls.push('apply');return true;};
 f.bundle.heldOut=()=>({overlayDir:'/trusted/heldout',run:[['heldout']]});
 f.bundle.files.overlayHeldOut=async(o,t)=>{expect(o).toBe('/trusted/heldout');expect(t).toBe('/scratch');f.calls.push('overlay');};
 const bytes=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 f.bundle.files.captureManifest=async inbox=>{expect(inbox).toBe('/private/inbox');f.calls.push('manifest');return {text:JSON.stringify({captures:[{screen:'main',phase:'after',locale:'en',dir:'ltr',file:'screen.png',new:true,consoleErrors:0,failedRequests:0}]})};};
 f.bundle.files.captureFile=async()=>{f.calls.push('capture');return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};};
 f.bundle.files.removeInbox=async inbox=>{expect(inbox).toBe('/private/inbox');f.calls.push('inbox-cleanup');};
 f.bundle.files.writeContract=async(tree,_rel,text)=>{expect(tree).toBe('/scratch');expect(text).toBe('confined contract');f.calls.push('write-contract');};
 f.bundle.contractContext=async()=>({mode:'order',envs:['dev'],provides:[],consumes:[{api:'api',type:'openapi',contract:{dev:{api:'api',project:'provider',sha:'c'.repeat(40),path:'api.yaml',hash:'contract-hash',type:'openapi',text:'confined contract'}}}]});
 const v=await f.hub.verify(f.input);expect(v.result).toBe('pass');
 for(const call of ['install','unit','acceptance','overlay','apply','heldout','manifest','capture','migration','write-contract','contract','scan','review','remove','inbox-cleanup'])expect(f.calls).toContain(call);
 const capture=v.evidence.find(e=>e.kind==='capture');expect(capture?.ref).toBeDefined();expect(existsSync(capture!.ref!)).toBe(true);expect(readFileSync(capture!.ref!)).toEqual(Buffer.from(bytes));
});

test("private verification rereads capture bytes and rejects a crossed snapshot on the same head", async () => {
  const f = fixture();
  if (f.input.frozen.kind !== "frozen") throw Error("missing frozen fixture");
  f.input.workKind = "ui";
  f.input.evidenceInbox = "/private/inbox";
  f.input.frozen.policy.locales = ["en"];
  f.bundle.files.captureManifest = async () => ({ text: JSON.stringify({ captures: [
    { screen: "main", phase: "after", locale: "en", dir: "ltr", file: "screen.png", new: true, consoleErrors: 0, failedRequests: 0 },
  ] }) });
  const first = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const second = Uint8Array.from([...first.subarray(0, -1), 2]);
  let current = first;
  let digest = createHash("sha256").update(current).digest("hex");
  f.bundle.files.captureFile = async () => ({ bytes: current, sha256: digest });
  f.bundle.files.removeInbox = async () => {};
  const initial = await f.hub.verify(f.input);
  expect(initial.result).toBe("pass");
  current = second;
  const crossed = await f.hub.verify(f.input);
  expect(crossed.id).not.toBe(initial.id);
  expect(crossed).toMatchObject({ result: "unavailable", reason: expect.stringContaining("snapshot hash mismatch") });
  digest = createHash("sha256").update(second).digest("hex");
  const changed = await f.hub.verify(f.input);
  expect(changed.evidence).toContainEqual(expect.objectContaining({ kind: "capture", sha256: digest }));
});

test('reproduction prepares base through same bundle and confines every JUnit operation, then removes both trees',async()=>{
 const f=fixture();if(f.input.frozen.kind!=='frozen')throw Error();const p=f.input.frozen.policy;
 p.paths.tests=['tests/**'];p.reproduce={run:['reproduce','{files}'],junit:'junit.xml'};
 f.input.workKind='bug';f.input.bug=true;
 f.input.cause=f.ledger.recordCause({orderId:f.input.orderId,todoId:f.todo.id,project:'proj',folder:'/canonical',kind:'suspected',body:{status:'suspected',file:'src.ts',line:1,condition:'bad input',firstWrongState:'wrong output',whyUpstream:'input read',observations:[],distinguishingExperiment:'regression',rejected:[]}},1);
 const diff='diff --git a/tests/regression.test.ts b/tests/regression.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/tests/regression.test.ts\n@@ -0,0 +1 @@\n+test regression\n';
 f.bundle.git.diff=async()=>diff;
 f.bundle.git.worktreeAdd=async(_repo,sha)=>{f.calls.push(`add:${sha[0]}`);return {path:sha.startsWith('a')?'/scratch/base':'/scratch'};};
 f.bundle.git.worktreeRemove=async(_repo,path)=>{f.calls.push(`remove:${path}`);return true;};
 f.bundle.git.apply=async path=>{expect(path).toBe('/scratch/base');f.calls.push('apply');return true;};
 let lastCwd='';
 f.bundle.run=async(argv,o)=>{lastCwd=o.cwd;f.calls.push(`${argv[0]}:${o.cwd}`);return {exit:argv[0]==='reproduce'&&o.cwd==='/scratch/base'?1:0,stdout:'assertion',stderr:'',timedOut:false,truncated:false,durationMs:1};};
 f.bundle.files.removeJunit=async path=>{expect(['/scratch/base/junit.xml','/scratch/junit.xml']).toContain(path);f.calls.push('remove-junit');};
 f.bundle.files.readJunit=async path=>{expect(path).toBe(`${lastCwd}/junit.xml`);f.calls.push('read-junit');return {tests:1,failures:lastCwd==='/scratch/base'?1:0,errors:0,skipped:0};};
 const v=await f.hub.verify(f.input);expect(v.result).toBe('pass');expect(v.evidence.some(e=>e.name==='reproduced'&&e.ok)).toBe(true);
 for(const call of ['add:a','add:b','remove-junit','read-junit','apply','remove:/scratch/base','remove:/scratch'])expect(f.calls).toContain(call);
});

test('a supplied unrelated todo cannot conceal durable private order ownership when marker is omitted',async()=>{
 const f=fixture();const other=f.ledger.addTodo({project:'proj',folder:'/canonical',brief:'other',workClass:'interactive',createdBy:'operator'},1);
 const {workspaceSource,...input}=f.input;
 const v=await f.hub.verify({...input,todoId:other.id});expect(v.result).toBe('unavailable');expect(v.reason).toContain('workspace');expect(f.calls).toEqual([]);
});

test('held-out scratch removal failure cannot disappear behind an overall pass',async()=>{
 const f=fixture();if(f.input.frozen.kind!=='frozen')throw Error();f.input.frozen.policy.heldOut=true;
 f.bundle.heldOut=()=>({run:[['heldout']]});
 f.bundle.git.diff=async()=> 'diff --git a/src.ts b/src.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src.ts\n@@ -0,0 +1 @@\n+code\n';
 f.bundle.git.worktreeAdd=async(_repo,_sha,_root,key)=>({path:key.startsWith('ho-')?'/scratch/heldout':'/scratch'});
 f.bundle.git.worktreeRemove=async(_repo,path)=>path!=='/scratch/heldout';
 f.bundle.run=async()=>({exit:0,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:1});
 expect((await f.hub.verify(f.input)).result).toBe('unavailable');
});

test('legitimate confined resource lifetimes may advance timestamps without changing source identity',async()=>{
 const f=fixture();const original=f.bundle.policyAtHead;
 f.bundle.policyAtHead=async(folder,sha)=>{
  const a={...f.attempt.workspace,expectedOrderId:f.input.orderId};
  expect(f.ledger.reserveWorkspaceContainer(a,'read-op','read-container',50)).toBe(true);
  expect(f.ledger.transitionWorkspaceContainer(a,'read-op','reserved','created','container-id')).toBe(true);
  expect(f.ledger.transitionWorkspaceContainer(a,'read-op','created','removed')).toBe(true);
  expect(f.ledger.clearWorkspaceContainer(a,'read-op')).toBe(true);
  return original(folder,sha);
 };
 expect((await f.hub.verify(f.input)).result).toBe('pass');
});

function heldOutFixture() {
 const f=fixture();if(f.input.frozen.kind!=='frozen')throw Error();f.input.frozen.policy.heldOut=true;
 f.bundle.heldOut=()=>({overlayDir:'/trusted/suite',run:[['heldout']]});
 f.bundle.git.diff=async()=> 'diff --git a/src.ts b/src.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src.ts\n@@ -0,0 +1 @@\n+code\n';
 f.bundle.git.worktreeAdd=async(_repo,_sha,_root,key)=>{const path=key.startsWith('ho-')?'/scratch/heldout':'/scratch';f.calls.push(`add:${path}`);return {path};};
 f.bundle.git.worktreeRemove=async(_repo,path)=>{f.calls.push(`remove:${path}`);return true;};
 f.bundle.run=async(argv,o)=>{f.calls.push(`${argv[0]}:${o.cwd}`);return {exit:0,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:1};};
 f.bundle.files.overlayHeldOut=async()=>{f.calls.push('overlay');};
 return f;
}

test('persistent heldout cleanup throw is unavailable, never grants engine acceptance passes or replays a pass cache',async()=>{
 const f=heldOutFixture();f.input.acceptance=[{id:'a1',text:'works',kind:'required-auto',check:['acceptance']}];
 f.ledger.updateTodo(f.todo.id,{acceptance:f.input.acceptance});
 let attempts=0;
 f.bundle.git.worktreeRemove=async(_repo,path)=>{if(path==='/scratch/heldout'){attempts++;throw Error('heldout removal failed');}return true;};
 const first=await f.hub.verify(f.input);expect(first.result).toBe('unavailable');expect(first.reason).toContain('cleanup');expect(attempts).toBe(2);expect(f.ledger.todoById(f.todo.id)?.passes).toEqual({});
 f.bundle.git.worktreeRemove=async()=>true;
 expect((await f.hub.verify(f.input)).result).toBe('pass');expect(f.ledger.todoById(f.todo.id)?.passes.a1?.by).toBe('engine');
});

test('deferred false heldout release remains owned and is retried before canonical slot reuse',async()=>{
 const f=heldOutFixture();let entered!:()=>void,finish!:()=>void;
 const ready=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>finish=r);let heldoutAttempts=0;
 f.bundle.git.worktreeRemove=async(_repo,path)=>{f.calls.push(`remove:${path}`);if(path==='/scratch/heldout'&&++heldoutAttempts===1){entered();await gate;return false;}return true;};
 let ended=false;const first=f.hub.verify(f.input).then(v=>{ended=true;return v;});await ready;
 const adds=f.calls.filter(x=>x==='add:/scratch').length;const second=f.hub.verify({...f.input,trigger:'reverify'});await Promise.resolve();
 expect(ended).toBe(false);expect(f.calls.filter(x=>x==='add:/scratch')).toHaveLength(adds);
 finish();expect((await first).result).toBe('pass');expect(heldoutAttempts).toBeGreaterThanOrEqual(2);expect((await second).result).toBe('pass');
});

test('heldout early patch failure cleans both distinct trees and successful heldout adds no setup',async()=>{
 const f=heldOutFixture();const original=f.bundle.git.diff;
 f.bundle.git.diff=async(folder,base,head,pathspec,full)=>full?undefined:original(folder,base,head,pathspec,full);
 expect((await f.hub.verify(f.input)).result).toBe('unavailable');expect(f.calls).toContain('remove:/scratch/heldout');expect(f.calls).toContain('remove:/scratch');
 f.calls.length=0;f.bundle.git.diff=original;
 expect((await f.hub.verify({...f.input,trigger:'reverify'})).result).toBe('pass');
 expect(f.calls.filter(x=>x.startsWith('install:'))).toEqual(['install:/scratch']);expect(f.calls.filter(x=>x==='restore')).toHaveLength(1);expect(f.calls).toContain('overlay');expect(f.calls).toContain('heldout:/scratch/heldout');
});

test('unavailable private result survives ledger recording failure',async()=>{
 const f=fixture();f.ledger.recordVerification=()=>{throw Error('ledger unavailable');};const {workspaceSource,...input}=f.input;
 const v=await f.hub.verify(input);expect(v.result).toBe('unavailable');expect(v.id).toBeUndefined();expect(v.reason).toContain('workspace');
});

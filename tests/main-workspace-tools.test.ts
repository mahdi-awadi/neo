import { test, expect, spyOn } from 'bun:test';
import { z } from 'zod';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, linkSync, openSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeMainWorkspaceTools } from '../src/engine/main-workspace-tools';
import { createWorkspaceOperationLock } from '../src/engine/main-workspace-resources';
import { runCommand } from '../src/engine/run-command';

test('strict calls bind identity, scan edits, serialize leased checks and refuse stale results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-tools-'));
  let scans = 0;
  const binding = {rootTodoId:1,currentTodoId:1,generation:1,projectFolder:'/canonical',path:root,branch:'neo/todo-1',baseSha:'a'.repeat(40),env:{},sdkCwd:'/neutral',role:'lead' as const,source:'neo' as const,orderId:'order'};
  let row = {...binding,state:'running' as const,createdAt:0,updatedAt:0,baseBranch:'main',ports:[],namespace:'test'};
  const facade = makeMainWorkspaceTools(binding, {
    ledger:{mainWorkspaceForTodo:()=>row}, lock:createWorkspaceOperationLock(), limits:{maxFileBytes:100,maxSearchHits:3},
    authorizeEdit:async()=>{}, scanEdit:async(_b,input)=>{scans++;return {...input,status:'complete',blocking:false,findings:[],missingParts:[]};},
    searchBinary:Bun.which('rg')!,checkIds:['unit'], runCheck:async()=>({provisional:true}), commit:async()=>({sha:'b'.repeat(40)}), fetch:async()=>({text:'public'}),
    handoff:{write:async()=>{}}, runHelper:async()=>({text:'reviewed'}), handlers:{
      report:{schema:z.object({}).strict(),handler:async()=>({ok:true})},
      cause:{schema:z.object({}).strict(),handler:async()=>({ok:true})},
      ask_operator:{schema:z.object({}).strict(),handler:async()=>({ok:true})},
      plan:{schema:z.object({}).strict(),handler:async()=>({ok:true})},
    },
  });
  try {
    expect((await facade.invoke('workspace_edit',{path:'a.txt',expectedSha256:null,content:'hi',source:'neo'})).isError).toBe(true);
    expect((await facade.invoke('workspace_edit',{path:'a.txt',expectedSha256:null,content:'hi'})).isError).not.toBe(true);
    expect(scans).toBe(1);
    expect((await facade.invoke('workspace_check',{checkId:'arbitrary'})).isError).toBe(true);
    expect((await facade.invoke('workspace_check',{checkId:'unit'})).isError).not.toBe(true);
    row = {...row,generation:2};
    expect((await facade.invoke('workspace_read',{path:'a.txt'})).isError).toBe(true);
  } finally { await facade.abortAndDrain(); rmSync(root,{recursive:true,force:true}); }
});

function fixture(role: 'lead' | 'planner' | 'reviewer' | 'implementer' = 'lead') {
  const root = mkdtempSync(join(tmpdir(), 'workspace-facade-'));
  const binding = {rootTodoId:2,currentTodoId:3,generation:4,projectFolder:'/canonical',path:root,branch:'neo/todo-2',baseSha:'a'.repeat(40),env:{},sdkCwd:'/neutral',role,source:'neo' as const,orderId:'order',ownedPaths:role === 'implementer' ? ['owned.ts'] : undefined};
  let row = {...binding,state:'running' as const,createdAt:0,updatedAt:0,baseBranch:'main',ports:[],namespace:'test'};
  const lock = createWorkspaceOperationLock();
  const deps: import('../src/engine/main-workspace-tools').MainWorkspaceToolsDeps = {
    ledger:{mainWorkspaceForTodo:()=>row},lock,limits:{maxFileBytes:1024,maxSearchHits:2},
    authorizeEdit:async()=>{},scanEdit:async(_b,input)=>({...input,status:'complete',blocking:false,findings:[],missingParts:[]}),
    searchBinary:Bun.which('rg')!,checkIds:['test'],runCheck:async()=>({provisional:true}),commit:async()=>({committed:true}),fetch:async()=>({public:true}),runHelper:async()=>({done:true}),
    handoff:{write:async()=>{}},
    handlers:{
      report:{schema:z.object({text:z.string()}).strict(),handler:async input=>input},
      cause:{schema:z.object({text:z.string()}).strict(),handler:async input=>input},
      ask_operator:{schema:z.object({question:z.string()}).strict(),handler:async input=>input},
      plan:{schema:z.object({text:z.string()}).strict(),handler:async input=>input},
    },
  };
  return {root,binding,deps,stale:()=>{row={...row,generation:5};},cleanup:()=>rmSync(root,{recursive:true,force:true})};
}

test('role exposure and handler checks deny foreign authority and helper writes', async()=>{
  for (const role of ['planner','reviewer','implementer'] as const) {
    const f=fixture(role), facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      expect(facade.tools.some(t=>t.name==='workspace_commit')).toBe(false);
      expect((await facade.invoke('workspace_commit',{message:'change',paths:['owned.ts']})).isError).toBe(true);
      expect((await facade.invoke('workspace_consult',{role:'planner',brief:'plan'})).isError).toBe(true);
      expect((await facade.invoke('workspace_edit',{path:'foreign.ts',expectedSha256:null,content:'test'})).isError).toBe(true);
      expect((await facade.invoke('report',{text:'hello',source:'neo'})).isError).toBe(true);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

test('security blocks progress until repair; incomplete scan warns and mismatched hashes refuse', async()=>{
  const f=fixture();let blocking=true,incomplete=false,mismatch=false;
  f.deps.scanEdit=async(_b,input)=>({...input,sha256:mismatch?'0'.repeat(64):input.sha256,status:incomplete?'incomplete':'complete',blocking,findings:[],missingParts:incomplete?['semgrep']:[]});
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const edit=await facade.invoke('workspace_edit',{path:'code.ts',expectedSha256:null,content:'first'});
    expect(edit.isError).toBe(true);
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).toBe(true);
    expect((await facade.invoke('report',{text:'done'})).isError).toBe(true);
    blocking=false;incomplete=true;
    const hash=JSON.parse(edit.content[0]!.text).sha256;
    const repair=await facade.invoke('workspace_edit',{path:'code.ts',expectedSha256:hash,content:'second'});
    expect(repair.isError).not.toBe(true);
    expect(JSON.parse(repair.content[0]!.text).warning).toContain('not clean');
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).not.toBe(true);
    mismatch=true;
    expect((await facade.invoke('workspace_edit',{path:'other.ts',expectedSha256:null,content:'third'})).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('checks receive a usable lease without recursive lock deadlock and stale awaited results refuse', async()=>{
  const f=fixture();
  const {runUnderLease}=await import('../src/engine/main-workspace-resources');
  f.deps.runCheck=async(binding,_id,lease)=>runUnderLease(f.deps.lock,binding.rootTodoId,lease,async()=>({provisional:true}));
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).not.toBe(true);
    f.deps.fetch=async()=>{f.stale();return {text:'never released'};};
    const stale=await facade.invoke('workspace_fetch',{url:'https://example.com'});
    expect(stale.isError).toBe(true);
    expect(stale.content[0]!.text).not.toContain('never released');
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('helper owns files, takes tool locks independently, and parent cancellation drains it', async()=>{
  const f=fixture();let release!:()=>void,started!:()=>void;
  const ready=new Promise<void>(r=>{started=r;});const finish=new Promise<void>(r=>{release=r;});
  f.deps.runHelper=async(binding,request,signal)=>{
    expect(request.paths).toEqual(['owned.ts']);
    await f.deps.lock.run(binding.rootTodoId,async()=>{});
    started();await finish;expect(signal.aborted).toBe(true);return {done:true};
  };
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const consult=facade.invoke('workspace_consult',{role:'implementer',brief:'one step',paths:['owned.ts']});
    await ready;
    expect((await facade.invoke('workspace_edit',{path:'owned.ts',expectedSha256:null,content:'lead conflict'})).isError).toBe(true);
    expect((await facade.invoke('workspace_commit',{message:'change',paths:['owned.ts']})).isError).toBe(true);
    let drained=false;const draining=facade.abortAndDrain().then(()=>{drained=true;});
    await Promise.resolve();expect(drained).toBe(false);
    release();await draining;expect((await consult).isError).toBe(true);
    expect((await facade.invoke('workspace_read',{path:'owned.ts'})).isError).toBe(true);
  } finally {release();await facade.abortAndDrain();f.cleanup();}
});

test('search uses exact scrubbed Rust rg argv, fences inputs and caps returned hits', async()=>{
  const f=fixture();const seen:string[][]=[];
  f.deps.run=async(argv,options)=>{
    seen.push(argv);expect(options.replaceEnv).toBe(true);expect(options.env).toEqual({PATH:'/usr/bin:/bin',LANG:'C.UTF-8'});
    return {exit:0,stdout:[1,2,3].map(n=>JSON.stringify({type:'match',data:{path:{text:argv.at(-1)},lines:{text:'match'},line_number:n}})).join('\n'),stderr:'',timedOut:false,truncated:false,durationMs:1};
  };
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    await facade.invoke('workspace_edit',{path:'owned.ts',expectedSha256:null,content:'match'});
    const result=await facade.invoke('workspace_search',{pattern:'match',literal:true});
    expect(JSON.parse(result.content[0]!.text).hits).toHaveLength(2);
    expect(seen[0]?.slice(0,3)).toEqual([f.deps.searchBinary,'--no-config','--no-ignore']);
    expect(seen[0]).toContain('--fixed-strings');
    expect((await facade.invoke('workspace_search',{pattern:'match',paths:['.git/config']})).isError).toBe(true);
    expect((await facade.invoke('workspace_search',{pattern:'match',argv:['sh']})).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('read resolves only this launch output handles and rechecks attempt after artifact await', async()=>{
  const f=fixture();
  const {createWorkspaceOutputArtifacts}=await import('../src/engine/worker-tool-output');
  const registry=createWorkspaceOutputArtifacts(join(f.root,'sdk'));
  const artifact=await registry.write('retained output');
  const binding={...f.binding,outputArtifacts:registry};
  const facade=makeMainWorkspaceTools(binding,f.deps);
  try {
    const result=await facade.invoke('workspace_read',{path:artifact.reference,offset:2,limit:4});
    expect(JSON.parse(result.content[0]!.text).text).toBe('tain');
    expect((await facade.invoke('workspace_read',{path:artifact.path})).isError).toBe(true);
    expect((await facade.invoke('workspace_read',{path:'neo-output:00000000-0000-0000-0000-000000000000'})).isError).toBe(true);
    f.stale();
    expect((await facade.invoke('workspace_read',{path:artifact.reference})).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('trusted rg performs bounded literal and Rust regex search without project git discovery',async()=>{
  const f=fixture();const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    await facade.invoke('workspace_edit',{path:'code.ts',expectedSha256:null,content:'alpha.beta\nalphaXbeta\n'});
    const literal=await facade.invoke('workspace_search',{pattern:'alpha.beta',literal:true,paths:['code.ts']});
    expect(literal.isError).not.toBe(true);
    expect(JSON.parse(literal.content[0]!.text).hits).toHaveLength(1);
    const regex=await facade.invoke('workspace_search',{pattern:'alpha.beta',paths:['code.ts']});
    expect(JSON.parse(regex.content[0]!.text).hits).toHaveLength(2);
    const unsafe=await facade.invoke('workspace_search',{pattern:'(?=alpha)',paths:['code.ts']});
    expect(unsafe.isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('actual in-memory MCP calls retain strict unknown-field rejection before handlers',async()=>{
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const f=fixture();let scans=0;
  f.deps.scanEdit=async(_binding,input)=>{scans++;return {...input,status:'complete',blocking:false,findings:[],missingParts:[]};};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  const client=new Client({name:'facade-regression',version:'1'});
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  try {
    await facade.server.instance.connect(serverTransport);await client.connect(clientTransport);
    const listed=await client.listTools();
    expect(listed.tools.find(t=>t.name==='workspace_edit')?.inputSchema.properties).toHaveProperty('operation');
    for (const injected of [{source:'neo'},{root:f.root},{argv:['sh']}]) {
      const result=await client.callTool({name:'workspace_edit',arguments:{path:'code.ts',expectedSha256:null,content:'safe',...injected}});
      expect(result.isError).toBe(true);
    }
    expect(scans).toBe(0);
    const valid=await client.callTool({name:'workspace_edit',arguments:{path:'code.ts',expectedSha256:null,content:'safe'}});
    expect(valid.isError).not.toBe(true);expect(scans).toBe(1);
    const hash=JSON.parse((valid.content as Array<{text:string}>)[0]!.text).sha256;
    const renamed=await client.callTool({name:'workspace_edit',arguments:{operation:'rename',path:'code.ts',expectedSha256:hash,to:'module/code.ts',expectedDestinationSha256:null}});
    expect(renamed.isError).not.toBe(true);expect(scans).toBe(2);
    const deleted=await client.callTool({name:'workspace_edit',arguments:{operation:'delete',path:'module/code.ts',expectedSha256:hash}});
    expect(deleted.isError).not.toBe(true);expect(scans).toBe(2);
    const nested=await client.callTool({name:'workspace_consult',arguments:{role:'planner',brief:'review',paths:['code.ts']}});
    expect(nested.isError).toBe(true);
  } finally {await client.close();await facade.abortAndDrain();f.cleanup();}
});

test('mixed source tree skips discovered unsafe assets and caches while explicit unsafe paths refuse',async()=>{
  const f=fixture();
  mkdirSync(join(f.root,'src'));mkdirSync(join(f.root,'node_modules'));mkdirSync(join(f.root,'.git'));
  writeFileSync(join(f.root,'src','code.ts'),'needle');
  writeFileSync(join(f.root,'asset.bin'),Buffer.from([0,255,1]));
  writeFileSync(join(f.root,'large.dat'),'x'.repeat(1025));
  writeFileSync(join(f.root,'node_modules','cache'),'needle');
  symlinkSync('/etc/passwd',join(f.root,'foreign'));
  symlinkSync('/etc/passwd',join(f.root,'.gitignore'));
  symlinkSync('/etc/passwd',join(f.root,'.git','config'));
  linkSync(join(f.root,'src','code.ts'),join(f.root,'alias'));
  // Hardlinks are omitted independently of the ordinary source used to prove useful search.
  writeFileSync(join(f.root,'normal.ts'),'needle');
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const result=await facade.invoke('workspace_search',{pattern:'needle'});
    expect(result.isError).not.toBe(true);
    const data=JSON.parse(result.content[0]!.text);
    expect(data.hits.map((hit:{path:string})=>hit.path)).toEqual(['normal.ts']);
    expect(data.omissions.unsupported_entry).toBeGreaterThan(0);
    expect(data.omissions.excluded_directory).toBe(1);
    expect(data.unclassifiedFiles).toBeGreaterThan(0);
    expect(data.binaryPolicy).toContain('binary content skipped');
    for (const path of ['foreign','alias','large.dat','asset.bin','.gitignore','.git/config']) {
      expect((await facade.invoke('workspace_search',{pattern:'needle',paths:[path]})).isError).toBe(true);
    }
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('no-match search bounds the whole walk, byte inputs and process count',async()=>{
  for (const limit of ['maxSearchEntries','maxSearchBytes'] as const) {
    const f=fixture();let processes=0;
    for(let i=0;i<12;i++) writeFileSync(join(f.root,`source-${i}.ts`),'ordinary content');
    f.deps.limits={...f.deps.limits,[limit]:2};
    f.deps.run=async(argv,opts)=>{processes++;return runCommand(argv,opts);};
    const facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      const result=await facade.invoke('workspace_search',{pattern:'absent'});
      expect(result.isError).not.toBe(true);
      const data=JSON.parse(result.content[0]!.text);
      expect(data.hits).toEqual([]);expect(data.truncated).toBe(true);
      expect(processes).toBeLessThanOrEqual(1);
      if(limit==='maxSearchEntries') expect(data.visitedEntries).toBeLessThanOrEqual(2);
      if(limit==='maxSearchBytes') expect(data.inputBytes).toBeLessThanOrEqual(2);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

// Even 32 shortest-form /proc/1/fd/1 arguments exceed 350 bytes. A single descriptor fits
// with room for the trusted rg flags regardless of the host PID and descriptor numbers.
for (const [count, overBudget] of [[1, false], [32, true]] as const) test(`no-match search respects the argument budget (files: ${count})`, async () => {
  const f = fixture();
  const budget = 350;
  f.deps.limits = { ...f.deps.limits, maxSearchArgBytes: budget };
  let launches = 0;
  f.deps.run = (argv, opts) => { launches++; return runCommand(argv, opts); };
  const facade = makeMainWorkspaceTools(f.binding, f.deps);
  try {
    for (let i = 0; i < count; i++) writeFileSync(join(f.root, `source-${i}.ts`), 'ordinary content');
    const result = await facade.invoke('workspace_search', { pattern: 'absent' });
    expect(result.isError).not.toBe(true);
    const data = JSON.parse(result.content[0]!.text);
    expect(data.hits).toEqual([]);
    expect(data.visitedEntries).toBe(count);
    expect(data.truncated).toBe(overBudget);
    expect(data.omissions.argument_byte_budget).toBe(overBudget ? 1 : undefined);
    expect(data.totalArgBytes).toBeLessThanOrEqual(budget);
    expect(launches).toBe(overBudget ? 0 : 1);
  } finally { await facade.abortAndDrain(); f.cleanup(); }
});

test('single search process receives overall deadline/output bound and parent cancellation is drained',async()=>{
  const f=fixture();let ready!:()=>void;
  const started=new Promise<void>(resolve=>{ready=resolve;});
  writeFileSync(join(f.root,'code.ts'),'needle');
  f.deps.limits={...f.deps.limits,searchTimeoutMs:500,maxSearchOutputChars:300};
  f.deps.run=async(_argv,opts)=>{
    expect(opts.timeoutMs).toBeGreaterThan(0);expect(opts.timeoutMs).toBeLessThanOrEqual(500);
    expect(opts.maxOutputChars).toBe(300);ready();
    await new Promise<void>(resolve=>opts.signal!.addEventListener('abort',()=>resolve(),{once:true}));
    return {exit:null,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};
  };
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const searching=facade.invoke('workspace_search',{pattern:'needle'});await started;
    await facade.abortAndDrain();expect((await searching).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('whole-search timeout is explicit incomplete evidence and never a fabricated no-match pass',async()=>{
  const f=fixture();writeFileSync(join(f.root,'code.ts'),'ordinary');
  f.deps.run=async()=>({exit:null,stdout:'',stderr:'',timedOut:true,truncated:false,durationMs:1});
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const result=await facade.invoke('workspace_search',{pattern:'absent'});
    expect(result.isError).not.toBe(true);
    const data=JSON.parse(result.content[0]!.text);
    expect(data.truncated).toBe(true);expect(data.omissions.time_budget).toBe(1);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('descriptor exhaustion closes the whole batch and never starts rg; permits are reusable',async()=>{
  for(const code of ['EMFILE','ENFILE']) {
    const f=fixture();const opened:number[]=[];let runs=0;
    for(let n=0;n<4;n++) writeFileSync(join(f.root,`source-${n}.ts`),'ordinary');
    f.deps.searchOpenFile=(path,flags)=>{
      if(opened.length===1) throw Object.assign(new Error('injected descriptor exhaustion'),{code});
      const fd=openSync(path,flags);opened.push(fd);return fd;
    };
    f.deps.run=async()=>{runs++;return {exit:1,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};};
    const facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      expect((await facade.invoke('workspace_search',{pattern:'absent'})).isError).toBe(true);
      expect(runs).toBe(0);expect(opened).toHaveLength(1);
      for(const fd of opened) expect(()=>fstatSync(fd)).toThrow();
      f.deps.searchOpenFile=undefined;
      expect((await facade.invoke('workspace_search',{pattern:'absent'})).isError).not.toBe(true);
      expect(runs).toBe(1);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

test('bounded descriptor batches search hundreds of files and stop at the configured batch cap',async()=>{
  for(const maxSearchBatches of [20,3]) {
    const f=fixture();let runs=0,active=0,maxActive=0;
    for(let n=0;n<135;n++) writeFileSync(join(f.root,`source-${n}.ts`),'ordinary');
    f.deps.limits={...f.deps.limits,maxOpenSearchFiles:8,maxSearchBatches};
    f.deps.run=async(argv)=>{
      const paths=argv.slice(argv.indexOf('--')+1);expect(paths.length).toBeLessThanOrEqual(8);
      for(const path of paths) expect(path).toStartWith(`/proc/${process.pid}/fd/`);
      runs++;active++;maxActive=Math.max(maxActive,active);await Promise.resolve();active--;
      return {exit:1,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};
    };
    const facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      const result=await facade.invoke('workspace_search',{pattern:'absent'});expect(result.isError).not.toBe(true);
      const data=JSON.parse(result.content[0]!.text);
      expect(runs).toBe(maxSearchBatches===20?17:3);expect(maxActive).toBe(1);
      expect(data.batches).toBe(runs);expect(data.truncated).toBe(maxSearchBatches===3);
      expect(data.totalArgBytes).toBeLessThanOrEqual(65536);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

test('parallel roots share a host descriptor budget without waiting or leaking permits',async()=>{
  const first=fixture(),second=fixture();let started!:()=>void,release!:()=>void,secondRuns=0;
  const ready=new Promise<void>(resolve=>{started=resolve;});const finish=new Promise<void>(resolve=>{release=resolve;});
  for(const f of [first,second]) {
    f.deps.limits={...f.deps.limits,maxOpenSearchFiles:2,maxHostOpenSearchFiles:2};
    for(let n=0;n<2;n++) writeFileSync(join(f.root,`source-${n}.ts`),'ordinary');
  }
  first.deps.run=async()=>{started();await finish;return {exit:1,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};};
  second.deps.run=async()=>{secondRuns++;return {exit:1,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};};
  const a=makeMainWorkspaceTools(first.binding,first.deps),b=makeMainWorkspaceTools(second.binding,second.deps);
  try {
    const pending=a.invoke('workspace_search',{pattern:'absent'});await ready;
    const held=await b.invoke('workspace_search',{pattern:'absent'});expect(held.isError).toBe(true);expect(secondRuns).toBe(0);
    release();expect((await pending).isError).not.toBe(true);
    expect((await b.invoke('workspace_search',{pattern:'absent'})).isError).not.toBe(true);expect(secondRuns).toBe(1);
  } finally {release();await a.abortAndDrain();await b.abortAndDrain();first.cleanup();second.cleanup();}
});

test('batch time and output caps are shared across the whole query',async()=>{
  const f=fixture();let now=0,runs=0;const clock=spyOn(performance,'now').mockImplementation(()=>now);
  for(let n=0;n<4;n++) writeFileSync(join(f.root,`source-${n}.ts`),'ordinary');
  f.deps.limits={...f.deps.limits,maxOpenSearchFiles:2,searchTimeoutMs:500,maxSearchOutputChars:100};
  f.deps.run=async(_argv,options)=>{
    runs++;expect(options.timeoutMs).toBe(500);now=600;
    return {exit:1,stdout:'',stderr:'',timedOut:false,truncated:false,durationMs:0};
  };
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {expect((await facade.invoke('workspace_search',{pattern:'absent'})).isError).toBe(true);expect(runs).toBe(1);}
  finally {clock.mockRestore();await facade.abortAndDrain();f.cleanup();}
  const other=fixture();const remaining:number[]=[];
  for(let n=0;n<4;n++) writeFileSync(join(other.root,`source-${n}.ts`),'ordinary');
  other.deps.limits={...other.deps.limits,maxOpenSearchFiles:2,maxSearchOutputChars:100};
  other.deps.run=async(_argv,options)=>{
    remaining.push(options.maxOutputChars!);
    return {exit:1,stdout:'{"type":"summary"}\n',stderr:'',timedOut:false,truncated:false,durationMs:0};
  };
  const otherFacade=makeMainWorkspaceTools(other.binding,other.deps);
  try {
    const result=await otherFacade.invoke('workspace_search',{pattern:'absent'});expect(result.isError).not.toBe(true);
    expect(remaining).toEqual([100,81]);expect(JSON.parse(result.content[0]!.text).outputChars).toBe(38);
  } finally {await otherFacade.abortAndDrain();other.cleanup();}
});

test('real trusted rg searches a normal source tree spanning multiple descriptor batches',async()=>{
  const f=fixture();let batches=0;
  for(let n=0;n<140;n++) writeFileSync(join(f.root,`source-${n}.ts`),n===42?'uniqueNeedle':'ordinary');
  f.deps.limits={...f.deps.limits,maxOpenSearchFiles:8};
  f.deps.run=async(argv,options)=>{batches++;return runCommand(argv,options);};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const result=await facade.invoke('workspace_search',{pattern:'uniqueNeedle'});expect(result.isError).not.toBe(true);
    const data=JSON.parse(result.content[0]!.text);
    expect(data.hits.map((hit:{path:string})=>hit.path)).toEqual(['source-42.ts']);
    expect(data.truncated).toBe(false);expect(batches).toBe(18);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('real rg hit cap reports conservative truncation for exact-cap and excess matches in one file',async()=>{
  for(const matchingLines of [1,2,3]) {
    const f=fixture();writeFileSync(join(f.root,'matches.ts'),Array(matchingLines).fill('needle').join('\n'));
    const facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      const result=await facade.invoke('workspace_search',{pattern:'needle',paths:['matches.ts']});
      expect(result.isError).not.toBe(true);
      const data=JSON.parse(result.content[0]!.text);
      expect(data.hits).toHaveLength(Math.min(matchingLines,2));
      // Reaching the cap is conservatively incomplete even when this fixture has exactly two.
      expect(data.truncated).toBe(matchingLines>=2);
      expect(data.omissions.hit_budget).toBe(matchingLines>=2?1:undefined);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

test('workspace fetch forwards cancellation and drains without holding the operation lease',async()=>{
  const f=fixture();let begun!:()=>void,finish!:()=>void;
  const ready=new Promise<void>(resolve=>begun=resolve),drain=new Promise<void>(resolve=>finish=resolve);
  let observed:AbortSignal|undefined;
  f.deps.fetch=async(_binding,_url,signal)=>{observed=signal;begun();await drain;return {untrusted:true,text:'done'};};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const pending=facade.invoke('workspace_fetch',{url:'https://example.com'});await ready;
    expect(observed).toBeDefined();
    let leased=false;await f.deps.lock.withLease(f.binding.rootTodoId,async()=>{leased=true;});expect(leased).toBe(true);
    let drained=false;const shutdown=facade.abortAndDrain().then(()=>{drained=true;});
    await Promise.resolve();expect(observed!.aborted).toBe(true);expect(drained).toBe(false);
    finish();await shutdown;expect((await pending).isError).toBe(true);
  } finally {finish();await facade.abortAndDrain();f.cleanup();}
});

test('mutations authorize actual byte effects without holding lease and notify partial plan observers',async()=>{
  const f=fixture();
  const effects: import('../src/engine/main-workspace-tools').WorkspaceEditAuthorization[]=[];
  const events: import('../src/engine/main-workspace-tools').WorkspaceMutationIntent[]=[];
  let scans=0, incomplete=false;
  f.deps.authorizeEdit=async(binding,effect,signal)=>{
    expect(signal.aborted).toBe(false);
    await f.deps.lock.withLease(binding.rootTodoId,async()=>{effects.push(effect);});
  };
  f.deps.onMutation=async(_b,event)=>{events.push(event);};
  f.deps.scanEdit=async(_b,input)=>{scans++;return {...input,status:incomplete?'incomplete':'complete',blocking:false,findings:[],missingParts:[]};};
  const facade=makeMainWorkspaceTools(f.binding,f.deps),value=(r:any)=>JSON.parse(r.content[0].text);
  try {
    const a=value(await facade.invoke('workspace_edit',{path:'nested/a.ts',expectedSha256:null,content:'hello'}));
    expect(a.sha256).toHaveLength(64);
    const moved=await facade.invoke('workspace_edit',{operation:'rename',path:'nested/a.ts',expectedSha256:a.sha256,to:'new/deep/b.ts',expectedDestinationSha256:null});
    expect(moved.isError).not.toBe(true);expect(value(moved).deleted).toBe(true);
    expect(effects.slice(-2).map(e=>[e.kind,e.oldBytes,e.newBytes])).toEqual([['delete',5,0],['create',0,5]]);
    expect(scans).toBe(2);
    incomplete=true;
    const partial=value(await facade.invoke('workspace_edit',{operation:'rename',path:'new/deep/b.ts',expectedSha256:a.sha256,to:'c.ts',expectedDestinationSha256:null}));
    expect(partial.partial).toBe(true);expect(partial.created.path).toBe('c.ts');
    expect(events.at(-1)?.effects.map(e=>e.path)).toEqual(['c.ts']);
    expect((await facade.invoke('workspace_read',{path:'new/deep/b.ts'})).isError).not.toBe(true);
    const deleted=await facade.invoke('workspace_edit',{operation:'delete',path:'new/deep/b.ts',expectedSha256:a.sha256});
    expect(deleted.isError).not.toBe(true);expect(scans).toBe(3);
    expect(events.at(-1)?.effects[0]?.kind).toBe('delete');
    for (const raw of [
      {operation:'delete',path:'c.ts',expectedSha256:a.sha256,content:''},
      {operation:'rename',path:'c.ts',expectedSha256:a.sha256,to:'d.ts',expectedDestinationSha256:a.sha256},
      {operation:'replace',path:'c.ts',expectedSha256:a.sha256,content:'no'},
    ]) expect((await facade.invoke('workspace_edit',raw)).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('delete repairs blocked files without a scan and stale approval creates no ancestors',async()=>{
  const f=fixture();let scans=0;
  f.deps.scanEdit=async(_b,input)=>{scans++;return {...input,status:'complete',blocking:true,findings:[],missingParts:[]};};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const created=JSON.parse((await facade.invoke('workspace_edit',{path:'bad.ts',expectedSha256:null,content:'bad'})).content[0]!.text);
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).toBe(true);
    expect((await facade.invoke('workspace_edit',{operation:'delete',path:'bad.ts',expectedSha256:created.sha256})).isError).not.toBe(true);
    expect(scans).toBe(1);expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).not.toBe(true);
    f.deps.authorizeEdit=async()=>{f.stale();};
    expect((await facade.invoke('workspace_edit',{path:'never/nested/a',expectedSha256:null,content:'x'})).isError).toBe(true);
    expect(()=>fstatSync(openSync(join(f.root,'never'),'r'))).toThrow();
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('rename requires both helper-owned endpoints and protected endpoints refuse',async()=>{
  const f=fixture('implementer');
  f.binding.ownedPaths=['owned.ts','target.ts'];
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const created=JSON.parse((await facade.invoke('workspace_edit',{path:'owned.ts',expectedSha256:null,content:'safe'})).content[0]!.text);
    for (const [path,to] of [['owned.ts','foreign.ts'],['foreign.ts','target.ts'],['owned.ts','.env'],['owned.ts','.git/x']]) {
      expect((await facade.invoke('workspace_edit',{operation:'rename',path,expectedSha256:created.sha256,to,expectedDestinationSha256:null})).isError).toBe(true);
    }
    expect((await facade.invoke('workspace_edit',{operation:'rename',path:'owned.ts',expectedSha256:created.sha256,to:'target.ts',expectedDestinationSha256:null})).isError).not.toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('parent cancellation aborts approval without acquiring a long operation lease',async()=>{
  const f=fixture();let started!:()=>void;
  const ready=new Promise<void>(r=>{started=r;});
  f.deps.authorizeEdit=async(_b,_e,signal)=>{started();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const edit=facade.invoke('workspace_edit',{path:'a',expectedSha256:null,content:'hello'});
    await ready;
    await f.deps.lock.withLease(f.binding.rootTodoId,async()=>{});
    await facade.abortAndDrain();expect((await edit).isError).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('hash-bound secret repairs and deletion remain authorized without exposing secret bytes',async()=>{
  const f=fixture(), secret='password = repairOnlySecretValue';
  const events: unknown[]=[];let reject=false, trustedOldSeen=false;
  f.deps.authorizeEdit=async()=>{if(reject) throw new Error('Authorization denied');};
  f.deps.onMutation=async(_binding,event)=>{
    trustedOldSeen ||= event.effects.some(effect=>effect.oldContent===secret);
    events.push({operation:event.operation,partial:event.partial,effects:event.effects.map(({path,kind,oldBytes,newBytes})=>({path,kind,oldBytes,newBytes}))});
  };
  f.deps.scanEdit=async(_binding,input)=>({...input,status:'complete',blocking:input.content===secret,findings:[],missingParts:[]});
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  const edit=(path:string,expectedSha256:string|null,content:string)=>facade.invoke('workspace_edit',{path,expectedSha256,content});
  try {
    const first=await edit('repair.ts',null,secret), second=await edit('delete.ts',null,secret);
    expect(first.isError).toBe(true);expect(second.isError).toBe(true);
    const hash=JSON.parse(first.content[0]!.text).sha256;
    expect(JSON.stringify([first,second,events])).not.toContain('repairOnlySecretValue');
    expect((await facade.invoke('workspace_read',{path:'repair.ts'})).isError).toBe(true);
    expect((await facade.invoke('workspace_edit',{operation:'rename',path:'repair.ts',expectedSha256:hash,to:'moved.ts',expectedDestinationSha256:null})).isError).toBe(true);
    expect((await edit('repair.ts','0'.repeat(64),'safe')).isError).toBe(true);
    reject=true;
    expect((await edit('repair.ts',hash,'safe')).isError).toBe(true);
    expect((await facade.invoke('workspace_edit',{operation:'delete',path:'delete.ts',expectedSha256:hash})).isError).toBe(true);
    reject=false;
    const repaired=await edit('repair.ts',hash,'safe');
    expect(repaired.isError).not.toBe(true);
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).toBe(true);
    expect((await facade.invoke('workspace_edit',{operation:'delete',path:'delete.ts',expectedSha256:'0'.repeat(64)})).isError).toBe(true);
    const deleted=await facade.invoke('workspace_edit',{operation:'delete',path:'delete.ts',expectedSha256:hash});
    expect(deleted.isError).not.toBe(true);
    expect((await facade.invoke('workspace_check',{checkId:'test'})).isError).not.toBe(true);
    expect(JSON.stringify([repaired,deleted,events])).not.toContain('repairOnlySecretValue');
    expect(JSON.stringify(events)).not.toContain('oldContent');expect(trustedOldSeen).toBe(true);
  } finally {await facade.abortAndDrain();f.cleanup();}
});

test('shared security blocks permit only truthful normalized unsuccessful reports and helper repairs',async()=>{
 const f=fixture(); const shared=new Set<string>();f.deps.sharedBlockedEdits=shared;
 f.deps.handlers.report={schema:z.object({status:z.string(),summary:z.string(),handback:z.object({reason:z.string()}).optional(),evidence:z.array(z.object({kind:z.string(),ref:z.string()})).optional()}),handler:async input=>input};
 const actions:unknown[]=[];f.deps.beforeAction=async(_b,action)=>{actions.push(action);};
 const parent=makeMainWorkspaceTools(f.binding,f.deps);
 const helper=makeMainWorkspaceTools({...f.binding,role:'implementer',ownedPaths:['owned.ts']},f.deps);
 try {
  shared.add('owned.ts');
  for(const status of ['blocked','failed','dropped','handback']) {
   const result=await parent.invoke('report',{status:' '+status+' ',summary:' truth ',...(status==='handback'?{handback:{reason:'repair required'}}:{})});
   expect(result.isError).not.toBe(true);expect(JSON.parse(result.content[0]!.text).status).toBe(status);
  }
  for(const raw of [{status:'ready',summary:'done'},{status:'no_change_needed',summary:'none',evidence:[{kind:'file',ref:'x'}]},{status:'blocked',summary:''}]) expect((await parent.invoke('report',raw)).isError).toBe(true);
  expect(shared.has('owned.ts')).toBe(true);
  expect((await helper.invoke('workspace_edit',{path:'owned.ts',content:'repair',expectedSha256:null})).isError).not.toBe(true);
  expect(shared.size).toBe(0);
  expect((await parent.invoke('workspace_check',{checkId:'test'})).isError).not.toBe(true);
  expect(actions).toContainEqual({kind:'check',checkId:'test'});
 }finally{await parent.abortAndDrain();await helper.abortAndDrain();f.cleanup();}
});

test('facade forwards frozen parsed actions and marks only positive successful commit boundaries',async()=>{
 const f=fixture();const actions:unknown[]=[];let boundaries=0;
 f.deps.beforeAction=async(_b,action,lease)=>{actions.push(action);if(action.kind==='check'||action.kind==='commit') expect(lease).toBeDefined();};
 f.deps.afterCommit=async(_b,lease)=>{expect(lease).toBeDefined();boundaries++;};
 const facade=makeMainWorkspaceTools(f.binding,f.deps);
 try {
  expect((await facade.invoke('workspace_check',{checkId:'absent'})).isError).toBe(true);expect(actions).toEqual([]);
  await facade.invoke('workspace_commit',{message:'valid',paths:['a.ts']});expect(boundaries).toBe(1);
  f.deps.commit=async()=>({ok:false});await facade.invoke('workspace_commit',{message:'failed',paths:['a.ts']});expect(boundaries).toBe(1);
  f.deps.commit=async()=>undefined;await facade.invoke('workspace_commit',{message:'unknown',paths:['a.ts']});expect(boundaries).toBe(1);
  expect(actions[0]).toEqual({kind:'commit',paths:['a.ts']});
  f.deps.commit=async()=>({headSha:'c'.repeat(64)});await facade.invoke('workspace_commit',{message:'sha256 commit',paths:['a.ts']});expect(boundaries).toBe(2);
 }finally{await facade.abortAndDrain();f.cleanup();}
});

test('mutation fences recheck policy after approval and after rename scan without waiting under the final fence',async()=>{
 const f=fixture();let held=false,approvals=0,fences=0;
 f.deps.authorizeEdit=async()=>{approvals++;held=true;};
 f.deps.prepareMutationFence=async(_b,_intent,lease)=>{expect(lease).toBeDefined();return ()=>{fences++;if(held) throw new Error('plan held');};};
 const facade=makeMainWorkspaceTools(f.binding,f.deps);
 try {
  expect((await facade.invoke('workspace_edit',{path:'a.ts',expectedSha256:null,content:'x'})).isError).toBe(true);
  expect((await facade.invoke('workspace_read',{path:'a.ts'})).isError).toBe(true);expect(approvals).toBe(1);
  held=false;f.deps.authorizeEdit=async()=>{approvals++;};
  const source=await facade.invoke('workspace_edit',{path:'old.ts',expectedSha256:null,content:'before'});
  const sha=JSON.parse(source.content[0]!.text).sha256;
  f.deps.scanEdit=async(_b,input)=>{held=true;return {...input,status:'complete',blocking:false,findings:[],missingParts:[]};};
  const renamed=JSON.parse((await facade.invoke('workspace_edit',{operation:'rename',path:'old.ts',to:'new.ts',expectedSha256:sha,expectedDestinationSha256:null})).content[0]!.text);
  expect(renamed.partial).toBe(true);expect(renamed.deleted).toBe(false);
  expect((await facade.invoke('workspace_read',{path:'old.ts'})).isError).not.toBe(true);
  expect((await facade.invoke('workspace_read',{path:'new.ts'})).isError).not.toBe(true);
  expect(approvals).toBe(4);expect(fences).toBe(4);
 }finally{await facade.abortAndDrain();f.cleanup();}
});


test('lead handoff requires an explicit managed writer; helpers never expose or invoke it', async()=>{
  const f=fixture();delete f.deps.handoff;
  try {expect(()=>makeMainWorkspaceTools(f.binding,f.deps)).toThrow('handoff');} finally {f.cleanup();}
  for(const role of ['planner','reviewer','implementer'] as const) {
    const f=fixture(role);let writes=0;f.deps.handoff={write:async()=>{writes++;}};
    const facade=makeMainWorkspaceTools(f.binding,f.deps);
    try {
      expect(facade.tools.some(t=>t.name==='workspace_handoff')).toBe(false);
      expect((await facade.invoke('workspace_handoff',{handle:crypto.randomUUID(),content:'note'})).isError).toBe(true);
      expect(writes).toBe(0);
    } finally {await facade.abortAndDrain();f.cleanup();}
  }
});

test('handoff strictly forwards only the managed handle and bounded content over actual MCP', async()=>{
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const f=fixture(),written:Array<[string,string]>=[];const handle=crypto.randomUUID();
  f.deps.handoff={write:async(h,c)=>{if(h!==handle)throw new Error('Unarmed handoff');written.push([h,c]);}};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  const client=new Client({name:'handoff-regression',version:'1'});
  const [ct,st]=InMemoryTransport.createLinkedPair();
  try {
    await facade.server.instance.connect(st);await client.connect(ct);
    const tool=(await client.listTools()).tools.find(t=>t.name==='workspace_handoff');
    expect(tool?.inputSchema.properties).toHaveProperty('handle');
    for(const input of [
      {handle,content:'note',path:'/tmp/note'}, {handle,content:'note',sessionId:'other'},
      {handle:'not-a-handle',content:'note'}, {handle,content:' '}, {handle,content:'a\0b'},
      {handle,content:'é'.repeat(513)}, {handle:crypto.randomUUID(),content:'note'},
    ]) expect((await client.callTool({name:'workspace_handoff',arguments:input})).isError).toBe(true);
    expect(written).toEqual([]);
    const content='  exact note\n';
    const result=await client.callTool({name:'workspace_handoff',arguments:{handle,content}});
    expect(result.isError).not.toBe(true);expect(written).toEqual([[handle,content]]);
    expect(JSON.parse((result.content as Array<{text:string}>)[0]!.text)).toEqual({written:true});
    f.stale();expect((await facade.invoke('workspace_handoff',{handle,content})).isError).toBe(true);
    expect(written).toHaveLength(1);
  } finally {await client.close();await facade.abortAndDrain();f.cleanup();}
});

for(const cancel of [false,true]) test(`handoff admitted writes drain before ${cancel?'abort':'close'} and stale replies refuse`, async()=>{
  const f=fixture();let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
  let writes=0;f.deps.handoff={write:async()=>{writes++;entered();await gate;}};
  const facade=makeMainWorkspaceTools(f.binding,f.deps);
  try {
    const call=facade.invoke('workspace_handoff',{handle:crypto.randomUUID(),content:'note'});await started;
    let drained=false;const closing=(cancel?facade.abortAndDrain():facade.drain()).then(()=>{drained=true;});
    await Promise.resolve();expect(drained).toBe(false);
    expect((await facade.invoke('workspace_handoff',{handle:crypto.randomUUID(),content:'new'})).isError).toBe(true);
    expect(writes).toBe(1);release();await closing;expect((await call).isError).toBe(true);
  } finally {release();await facade.abortAndDrain();f.cleanup();}
});

test('every mutation observer receives the actual held operation lease',async()=>{
 const {runUnderLease}=await import('../src/engine/main-workspace-resources');
 const f=fixture();const observed:string[]=[];let lastLease:import('../src/engine/main-workspace-resources').WorkspaceOperationLease|undefined;
 f.deps.onMutation=async(_binding,event,lease)=>{expect(lease).toBeDefined();lastLease=lease;
  await runUnderLease(f.deps.lock,f.binding.rootTodoId,lease!,async()=>{observed.push(event.operation);});};
 const facade=makeMainWorkspaceTools(f.binding,f.deps);
 try {
  const created=await facade.invoke('workspace_edit',{path:'lease.ts',expectedSha256:null,content:'safe'});expect(created.isError).not.toBe(true);
  const hash=JSON.parse(created.content[0]!.text).sha256;
  expect((await facade.invoke('workspace_edit',{operation:'rename',path:'lease.ts',expectedSha256:hash,to:'moved.ts',expectedDestinationSha256:null})).isError).not.toBe(true);
  expect((await facade.invoke('workspace_edit',{operation:'delete',path:'moved.ts',expectedSha256:hash})).isError).not.toBe(true);
  expect(observed).toEqual(['replace','rename','delete']);
  await expect(runUnderLease(f.deps.lock,f.binding.rootTodoId,lastLease!,async()=>{})).rejects.toThrow('invalid or expired');
 } finally {await facade.abortAndDrain();f.cleanup();}
});

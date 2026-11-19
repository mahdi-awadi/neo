// ADR-0115 P1b T12: the `acceptance` tool on the private (main-workspace) path. Kept apart from
// main-workspace-tools.test.ts; the fixture below is a copy of its `fixture`.
import { test, expect } from 'bun:test';
import { z } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeMainWorkspaceTools } from '../src/engine/main-workspace-tools';
import { createWorkspaceOperationLock } from '../src/engine/main-workspace-resources';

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

test('ADR-0115 P1b T12: the lead gets `acceptance` only when the handler is given; it is a safe governed action', async()=>{
  const off=fixture(), a=makeMainWorkspaceTools(off.binding,off.deps);
  try {
    expect(a.tools.some(t=>t.name==='acceptance')).toBe(false);
    expect((await a.invoke('acceptance',{items:[]})).isError).toBe(true);
  } finally {await a.abortAndDrain();off.cleanup();}
  const on=fixture();const actions:unknown[]=[];on.deps.beforeAction=async(_b,action)=>{actions.push(action);};
  on.deps.handlers.acceptance={schema:z.object({items:z.array(z.object({text:z.string(),kind:z.string()}))}),handler:async input=>({got:input})};
  const b=makeMainWorkspaceTools(on.binding,on.deps);
  try {
    const t=b.tools.find(x=>x.name==='acceptance');
    expect(t?.description).toContain('before any code edit');
    const r=await b.invoke('acceptance',{items:[{text:'x',kind:'info'}]});
    expect(r.isError).not.toBe(true);
    expect(actions).toEqual([{kind:'acceptance'}]);
  } finally {await b.abortAndDrain();on.cleanup();}
  const impl=fixture('implementer');impl.deps.handlers.acceptance=on.deps.handlers.acceptance;
  const c=makeMainWorkspaceTools(impl.binding,impl.deps);
  try { expect(c.tools.some(x=>x.name==='acceptance')).toBe(false); } finally {await c.abortAndDrain();impl.cleanup();}
});

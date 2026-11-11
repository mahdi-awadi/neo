import {test,expect} from 'bun:test';
import {makeMainWorkspaceGovernance} from '../src/engine/main-workspace-governance';
import type {WorkspaceToolBinding,WorkspaceMutationIntent} from '../src/engine/main-workspace-tools';
const binding = {rootTodoId:1,generation:1,path:'/private'} as WorkspaceToolBinding;
function fixture() {
 const touches:any[]=[], recorded:any[]=[], plans:string[]=[]; let held=true,refreshes=0,boundaries=0,productive=0;
 const guard = makeMainWorkspaceGovernance({
  sizeGuard:{steerTouch:(t:any,a:string)=>{touches.push(t);return held&&a==='work'?'held':undefined;},recordTouch:(t:any)=>{recorded.push(t);}},
  planWatch:{steerAction:(a:string)=>held&&a==='work'?'plan held':undefined,written:(p:string)=>{plans.push(p);}},
  checkpoint:{steer:()=>undefined,onSafeBoundary:()=>{boundaries++;}},resume:{onProductive:()=>{productive++;}},
  refresh:async()=>{refreshes++;return {measure:{files:new Map<string,number>(),created:new Set<string>(),services:new Set<string>(),lines:0,ignored:new Set<string>()},snapshotGuardFiles:{exists:()=>false,read:()=>undefined}};},
  isPlanPath:(p:string)=>p.startsWith('plans/'),instructionGuard:null,approvedInstructions:new Set(),approveInstruction:async()=>true,
 });
 return {guard,touches,recorded,plans,release:()=>{held=false;},stats:()=>({refreshes,boundaries,productive})};
}
const effect=(path:string,oldContent:string|null,newContent:string|null)=>({path,oldContent,newContent,content:newContent??'',oldBytes:oldContent?.length??0,newBytes:newContent?.length??0,expectedSha256:null,kind:newContent===null?'delete' as const:'create' as const});
test('holds work, permits reads and plan changes; judges combined rename once and records actual effects',async()=>{
 const f=fixture();
 await expect(f.guard.beforeAction(binding,{kind:'check',checkId:'unit'})).rejects.toThrow('held');
 await f.guard.beforeAction(binding,{kind:'read'});
 const heldEdit:WorkspaceMutationIntent={operation:'replace',partial:false,effects:[effect('src/a.ts',null,'x')]};
 await expect(f.guard.authorizeEdit(binding,{...heldEdit.effects[0]!,mutation:heldEdit},new AbortController().signal)).rejects.toThrow('held');
 await f.guard.beforeAction(binding,{kind:'plan'});
 await f.guard.beforeAction(binding,{kind:'ask_operator'});
 await f.guard.beforeAction(binding,{kind:'consult',role:'planner'});
 expect(f.touches.at(-1).planner).toBe(true);
 await expect(f.guard.beforeAction(binding,{kind:'consult',role:'implementer'})).rejects.toThrow('held');
 const mutation:WorkspaceMutationIntent={operation:'rename',partial:false,effects:[effect('plans/old.md','x',null),effect('plans/new.md',null,'x')]};
 for(const e of mutation.effects) await f.guard.authorizeEdit(binding,{...e,mutation},new AbortController().signal);
 expect(f.touches.at(-1).paths).toHaveLength(2);
 expect(f.touches.filter(t=>t.paths.length===2)).toHaveLength(1);
 await f.guard.onMutation(binding,{...mutation,partial:true,effects:[mutation.effects[1]!]});
 expect(f.recorded[0].paths.map((p:any)=>p.path)).toEqual(['plans/new.md']);expect(f.plans).toEqual(['plans/new.md']);
 f.release();await f.guard.afterCommit(binding);expect(f.stats()).toMatchObject({boundaries:1,productive:2});
});

import {DEFAULT_INSTRUCTION_FILES_CFG,snapshotInstructions,instructionChanges,type SnapshotFs} from '../src/engine/instruction-files';
test('protected deletion uses existing approval and binds exact bytes; failed refresh closes checks',async()=>{
 const approved=new Set<string>();let fail=false,requests=0,boundaries=0,productive=0;let changed=false;
 const deps={sizeGuard:{steerTouch:()=>undefined,recordTouch:()=>{}},planWatch:{steerAction:()=>undefined,written:()=>{}},checkpoint:{steer:()=>undefined,onSafeBoundary:()=>{boundaries++;}},resume:{onProductive:()=>{productive++;}},refresh:async()=>fail?undefined:{measure:{files:new Map<string,number>(),created:new Set<string>(),services:new Set<string>(),lines:0,ignored:new Set<string>()},snapshotGuardFiles:{exists:()=>false,read:()=>undefined}},isPlanPath:()=>false,instructionGuard:{mode:'ask' as const,cfg:DEFAULT_INSTRUCTION_FILES_CFG},approvedInstructions:approved,approveInstruction:async(_b:any,r:any)=>{requests++;expect(r.path).toBe('/canonical/CLAUDE.md');expect(r.reason).toContain('- original');if(changed) mutation.effects[0]!.oldContent='different';return true;}};
 const g=makeMainWorkspaceGovernance(deps);
 const mutation:WorkspaceMutationIntent={operation:'delete',partial:false,effects:[effect('CLAUDE.md','original',null)]};
 await g.authorizeEdit({...binding,projectFolder:'/canonical'},{...mutation.effects[0]!,mutation},new AbortController().signal);
 expect(approved.has('/private/CLAUDE.md')).toBe(true);expect(approved.has('/canonical/CLAUDE.md')).toBe(false);expect(requests).toBe(1);
 let text:string|undefined='original';
 const fs:SnapshotFs={list:()=>[],gitFiles:()=>['CLAUDE.md'],stat:p=>p==='/private/CLAUDE.md'&&text!==undefined?{size:text.length,mtimeMs:1}:undefined,read:p=>p==='/private/CLAUDE.md'&&text!==undefined?Buffer.from(text):undefined};
 const before=snapshotInstructions('/private',DEFAULT_INSTRUCTION_FILES_CFG,fs,'/neutral-home');text=undefined;
 const changes=instructionChanges(before,snapshotInstructions('/private',DEFAULT_INSTRUCTION_FILES_CFG,fs,'/neutral-home'));
 expect(changes.removed).toEqual(['/private/CLAUDE.md']);
 expect([...changes.changed,...changes.added,...changes.removed].filter(p=>!approved.has(p))).toEqual([]);
 const escaped:WorkspaceMutationIntent={...mutation,effects:[effect('../CLAUDE.md','x',null)]};
 await expect(g.authorizeEdit({...binding,projectFolder:'/canonical'},{...escaped.effects[0]!,mutation:escaped},new AbortController().signal)).rejects.toThrow();
 // A fresh proposed effect must obtain its own approval even for an already-approved path.
 const second:WorkspaceMutationIntent={...mutation,effects:[effect('CLAUDE.md','original',null)]};
 changed=true;
 // Change during approval invalidates the whole intent's byte binding.
 deps.approveInstruction=async()=>{second.effects[0]!.oldContent='changed';return true;};
 await expect(g.authorizeEdit({...binding,projectFolder:'/canonical'},{...second.effects[0]!,mutation:second},new AbortController().signal)).rejects.toThrow('bytes changed');
 fail=true;await expect(g.beforeAction(binding,{kind:'check',checkId:'unit'})).rejects.toThrow('Fresh complete');
 await expect(g.afterCommit(binding)).rejects.toThrow('Fresh complete');expect(boundaries).toBe(0);expect(productive).toBe(0);
});

import {createSizeGuard} from '../src/engine/size-guard';
import {DEFAULT_SIZES_CFG} from '../src/engine/order-size';
test('existing size engine sees both rename effects in one judgement and qualifies planner role',async()=>{
 let ups=0;
 const sizeGuard=createSizeGuard({size:'standard',folder:'/private',project:'p',cfg:DEFAULT_SIZES_CFG,planPaths:['plans/'],planApproved:()=>false,onUp:()=>{ups++;},files:{exists:()=>false,read:()=>undefined},measure:()=>undefined});
 const g=makeMainWorkspaceGovernance({sizeGuard,planWatch:{steerAction:()=>undefined,written:()=>{}},checkpoint:{steer:()=>undefined,onSafeBoundary:()=>{}},resume:{onProductive:()=>{}},refresh:async()=>({measure:{files:new Map<string,number>(),created:new Set<string>(),services:new Set<string>(),lines:0,ignored:new Set<string>()},snapshotGuardFiles:{exists:()=>false,read:()=>undefined}}),isPlanPath:()=>false,instructionGuard:null,approvedInstructions:new Set(),approveInstruction:async()=>true});
 await expect(g.beforeAction(binding,{kind:'consult',role:'planner'})).rejects.toThrow('STANDARD');
 await g.beforeAction(binding,{kind:'consult',role:'reviewer'});
 const text='x\n'.repeat(600),mutation:WorkspaceMutationIntent={operation:'rename',partial:false,effects:[effect('src/a.ts',text,null),effect('src/b.ts',null,text)]};
 await expect(g.authorizeEdit(binding,{...mutation.effects[0]!,mutation},new AbortController().signal)).rejects.toThrow('BIG');
 expect(ups).toBe(1);expect(sizeGuard.size()).toBe('big');
 await expect(g.beforeAction(binding,{kind:'commit',paths:['src/b.ts']})).rejects.toThrow('plan');
});

test('final leased mutation fence refreshes and rechecks holds established during approval without asking again',async()=>{
 for(const policy of ['size','plan','context'] as const) {
  let held=false,approvals=0,refreshes=0;
  const g=makeMainWorkspaceGovernance({
   sizeGuard:{steerTouch:()=>policy==='size'&&held?'size hold':undefined,recordTouch:()=>{}},
   planWatch:{steerAction:()=>policy==='plan'&&held?'plan hold':undefined,written:()=>{}},
   checkpoint:{steer:()=>policy==='context'&&held?'context hold':undefined,onSafeBoundary:()=>{}},resume:{onProductive:()=>{}},
   refresh:async(_b,lease)=>{refreshes++;if(refreshes===2) expect(lease).toBeDefined();return {measure:{files:new Map<string,number>(),created:new Set<string>(),services:new Set<string>(),ignored:new Set<string>(),lines:0},snapshotGuardFiles:{exists:()=>false,read:()=>undefined}};},
   isPlanPath:()=>false,instructionGuard:{mode:'ask',cfg:DEFAULT_INSTRUCTION_FILES_CFG},approvedInstructions:new Set(),approveInstruction:async()=>{approvals++;held=true;return true;},
  });
  const mutation:WorkspaceMutationIntent={operation:'replace',partial:false,effects:[effect('CLAUDE.md','before','after')]};
  await g.authorizeEdit({...binding,projectFolder:'/canonical'},{...mutation.effects[0]!,mutation},new AbortController().signal);
  const fence=await g.prepareMutationFence({...binding,projectFolder:'/canonical'},mutation,{} as import('../src/engine/main-workspace-resources').WorkspaceOperationLease);
  expect(()=>fence()).toThrow(policy+' hold');expect(approvals).toBe(1);expect(refreshes).toBe(2);
 }
});
test('post-mutation refresh uses held lease and a failed observation is flushed before the next work authorization',async()=>{
 const touches:any[]=[],plans:string[]=[],leases:unknown[]=[];let unavailable=true,held=false,productive=0,reads=0;
 const lease={} as import('../src/engine/main-workspace-resources').WorkspaceOperationLease;
 const guard=makeMainWorkspaceGovernance({sizeGuard:{steerTouch:()=>undefined,recordTouch:t=>{touches.push(t);}},
  planWatch:{steerAction:access=>held&&access==='work'?'plan held':undefined,written:path=>{expect(reads).toBeGreaterThan(0);plans.push(path);held=true;}},
  checkpoint:{steer:()=>undefined,onSafeBoundary:()=>{}},resume:{onProductive:()=>{productive++;}},
  refresh:async(_b,l)=>{leases.push(l);if(unavailable)throw Error('post-publication facts unavailable');reads++;return {measure:{files:new Map(),created:new Set<string>(),services:new Set<string>(),lines:0,ignored:new Set<string>()},snapshotGuardFiles:{exists:()=>true,read:()=> 'fresh plan'}};},
  isPlanPath:p=>p==='plans/a.md',instructionGuard:null,approvedInstructions:new Set(),approveInstruction:async()=>false});
 const published:WorkspaceMutationIntent={operation:'replace',partial:false,effects:[effect('plans/a.md',null,'# approval plan')]};
 await expect(guard.onMutation(binding,published,lease)).rejects.toThrow('post-publication facts unavailable');expect(leases).toEqual([lease]);expect(touches).toHaveLength(0);expect(plans).toHaveLength(0);
 unavailable=false;const source:WorkspaceMutationIntent={operation:'replace',partial:false,effects:[effect('src.ts',null,'source')]};
 await expect(guard.authorizeEdit(binding,{...source.effects[0]!,mutation:source},new AbortController().signal)).rejects.toThrow('plan held');
 expect(touches).toHaveLength(1);expect(plans).toEqual(['plans/a.md']);expect(productive).toBe(1);
 await guard.beforeAction(binding,{kind:'read'});await guard.onMutation(binding,published,lease);expect(touches).toHaveLength(1);expect(plans).toHaveLength(1);expect(productive).toBe(1);
});

import {expect} from 'bun:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {startOrder,type RunDeps} from '../../../src/engine/session-runner';
import {DEFAULT_INSTRUCTION_FILES_CFG} from '../../../src/engine/instruction-files';
import type {WorkspaceReviewServices} from '../../../src/engine/main-workspace-review-source';
import type {NeoConfig} from '../../../src/config';
import type {Order} from '../../../src/types';
import {realpathSync} from 'node:fs';
import {runCommand} from '../../../src/engine/run-command';
export const reviewConfig={workers:{review:{model:'review-model',effort:'max'}},models:{default:'claude-opus-5-5',aliases:{'review-model':'claude-opus-5-5'}},workerEnv:{},verify:{review:{attempts:1,timeoutMs:0,maxTurns:7,maxDeficiencies:10,loadProjectRules:true}}} as unknown as NeoConfig;
export function services(parentOrder:Order,neutral:string,body:(client:Client,options:any)=>Promise<void>) {
 const calls:any[]=[],orders:any[]=[],searches:any[]=[],events:string[]=[];let admit=true;
 const query:NonNullable<RunDeps['query']>=(args:any)=>{calls.push(args);return(async function*(){
  const client=new Client({name:'source-fake-sdk',version:'1'}),[ct,st]=InMemoryTransport.createLinkedPair();
  await args.options.mcpServers.neo_workspace.instance.connect(st);await client.connect(ct);
  try{await body(client,args.options);}finally{await client.close();}
  yield {type:'result',subtype:'success',result:'ignored',total_cost_usd:0.25,modelUsage:{'claude-opus-5-5':{inputTokens:10,outputTokens:2,cacheReadInputTokens:0,cacheCreationInputTokens:0,costUSD:0.25}},session_id:'source-review'};
 })() as any;};
 const value:WorkspaceReviewServices={cfg:reviewConfig,parentOrder,workClass:'background',cause:{msgId:3,threadId:4},todoId:2,
  ledger:{recordOrder:(o,lineage)=>{orders.push({o,lineage});},recordOutcome:(_id,out)=>{events.push(out);},setOrderStart:()=>{},setOrderEnd:()=>{}},
  spendSink:{book:()=>({inputTokens:0,outputTokens:0,cacheReadInputTokens:0,cacheCreationInputTokens:0,costUsd:0}) as any},approvedInstructions:new Set(),admit:async()=>admit,register:()=>{events.push('register');return ()=>{events.push('unregister');};},
  start:(order,callbacks,deps)=>startOrder(order,callbacks,{...deps,query}),
  instructionGuard:{cfg:DEFAULT_INSTRUCTION_FILES_CFG,mode:'deny',launch:'review'},searchBinary:realpathSync(Bun.which('rg')!),searchRun:(argv,opts)=>{searches.push({argv,opts});return runCommand(argv,opts);},
  fetchPolicy:{assertAllowed:()=>{throw Error('test network disabled');},authorize:async()=>{throw Error('test network disabled');}},fetchTransport:{executable:realpathSync('/usr/bin/curl'),cwd:neutral,scratchDirectory:neutral,privateRoots:[],env:{}}};
 return {value,calls,orders,events,searches,hold:()=>{admit=false;}};
}
export const request=(orderId:string,worktree:string)=>({orderId,worktree,project:'p',brief:'check B',workKind:'feature' as const,noChangeClaim:false,diff:'A to B',evidence:[],findings:[],acceptance:[]});

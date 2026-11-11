// Real verification review protocol over an issued public B read view; never a consult answer.
import {assertApprovedCaptureBatch,openReviewCaptureSession,type ReviewCaptureSession} from './review-captures';
import {createSdkMcpServer} from '@anthropic-ai/claude-agent-sdk';
import {z} from 'zod';
import type {NeoConfig} from '../config';
import type {Order} from '../types';
import type {WorkClass} from './budget';
import type {Cause,Ledger} from './ledger';
import type {SpendSink} from './spend-sink';
import {reviewChange,reviewToolDef,type ReviewInput,type ReviewAttempt,type Deficiency} from './review';
import {runOrder,startOrder,type RunDeps,type SessionRun,type RunResult} from './session-runner';
import {assertWorkspaceReadView,type WorkspaceReadView} from './main-workspace-read-view';
import {MAIN_WORKSPACE_SERVER,mainWorkspaceRunProfile,type SealedReviewRunBinding} from './main-workspace-profile';
import {createWorkspaceReads,workspaceSchemas,type MainWorkspaceToolsDeps} from './main-workspace-tools';
import {readWorkspaceToolsCfg,type WorkspaceToolsCfg} from './parallel-cfg';
import {createWorkspaceOutputArtifacts,parseWorkerToolOutputCfg} from './worker-tool-output';
import {createWorkspaceChildControl} from './main-workspace-helper';
import {instructionEventSink} from './instruction-files';

export interface WorkspaceReviewPrepared {
 sdkCwd:string;runDeps:RunDeps;
 readDeps:Pick<MainWorkspaceToolsDeps,'searchBinary'|'run'|'searchOpenFile'> & {limits:Partial<WorkspaceToolsCfg>};
 /** Already composed with canonical governor, network policy, pinning and exact view freshness. */
 fetch?(binding:SealedReviewRunBinding,url:string,signal:AbortSignal):Promise<unknown>;
 refreshInstructions():Promise<void>;
 dispose():Promise<void>;
}
export interface WorkspaceReviewDeps {
 cfg:NeoConfig;parentOrder:Order;cause?:Cause;workClass:WorkClass;todoId?:number;
 ledger:Pick<Ledger,'recordOrder'|'recordOutcome'|'setOrderStart'|'setOrderEnd'> & Partial<Pick<Ledger,'recordEvent'>>;
 spendSink?:SpendSink;approvedInstructions:Set<string>;signal?:AbortSignal;
 /** Source/provider/budget meter/reserve admission, before any view, preparation or SDK construction. */
 admit(input:ReviewInput,signal:AbortSignal):Promise<boolean>;
 /** Actual owner producer selects its registered public B; never accepted from model JSON. */
 issueView(order:Order):{view:WorkspaceReadView;revoke():void};
 prepare(order:Order,view:WorkspaceReadView,signal:AbortSignal):Promise<WorkspaceReviewPrepared>;
 register(order:Order,lifecycle:{interrupt():Promise<void>;done:Promise<void>}):()=>void;
 start?:typeof startOrder;
}

export function makeWorkspaceReviewTools(binding:SealedReviewRunBinding,prepared:WorkspaceReviewPrepared,onReview:(d:Deficiency[])=>void,captures?:ReviewCaptureSession) {
 const limits=readWorkspaceToolsCfg(prepared.readDeps.limits,message=>{throw Error(message);});
 const cancellation=new AbortController(),calls=new Set<Promise<unknown>>();let closed=false;
 const current=()=>{const facts=assertWorkspaceReadView(binding.view);if(cancellation.signal.aborted||facts.path!==binding.path||facts.projectFolder!==binding.projectFolder)throw Error('Verification read view unavailable');};
 current();const reads=createWorkspaceReads(binding,prepared.readDeps,limits,current,cancellation);
 const shapes=workspaceSchemas(limits),review=reviewToolDef(onReview);
 const reviewSchema=z.object(review.inputSchema).strict();
 const definitions={workspace_read:{schema:shapes.workspace_read,run:(raw:unknown)=>reads.read(shapes.workspace_read.parse(raw))},
  workspace_search:{schema:shapes.workspace_search,run:(raw:unknown)=>reads.search(shapes.workspace_search.parse(raw))},
  ...(prepared.fetch?{workspace_fetch:{schema:shapes.workspace_fetch,run:(raw:unknown)=>prepared.fetch!(binding,shapes.workspace_fetch.parse(raw).url,cancellation.signal)}}:{}),
  ...(captures?{workspace_capture:{schema:z.object({handle:z.string().uuid()}).strict(),run:(raw:unknown)=>captures.capture((raw as {handle:string}).handle)}}:{}),
  review:{schema:reviewSchema,run:async(raw:unknown)=>{captures?.assertReady();current();return review.handler(reviewSchema.parse(raw),{});}}};
 const server=createSdkMcpServer({name:MAIN_WORKSPACE_SERVER,tools:[]});
 const invoke=async(name:string,raw:unknown)=>{
  const work=Promise.resolve().then(async()=>{
   if(closed)throw Error('Review tools closed');current();
   if(!Object.hasOwn(definitions,name))throw Error('Unknown review tool');
   const definition=definitions[name as keyof typeof definitions]!;
   const parsed=definition.schema.parse(raw);current();const value=await definition.run(parsed);current();
   if(name==='workspace_capture'){captures!.assertCurrent();return value as import('@modelcontextprotocol/sdk/types.js').CallToolResult;}
   return {content:[{type:'text' as const,text:JSON.stringify(value)}]};
  });calls.add(work);
  try{return await work;}catch{return {content:[{type:'text' as const,text:'Verification operation unavailable'}],isError:true};}finally{calls.delete(work);}
 };
 for(const [name,definition] of Object.entries(definitions))server.instance.registerTool(name,{description:`Governed verification ${name}; unknown fields refuse.`,inputSchema:definition.schema},async(raw:unknown)=>invoke(name,raw));
 return {server,invoke,async drain(){closed=true;await Promise.allSettled([...calls]);current();},
  async abortAndDrain(){closed=true;cancellation.abort();await Promise.allSettled([...calls]);}};
}

export async function runWorkspaceReview(input:ReviewInput,deps:WorkspaceReviewDeps) {
 const needsCaptures=!!input.approvedCaptures||!!input.captures?.length||input.workKind==='ui'||input.evidence.some(e=>e.kind==='capture'&&!e.private);
 if(needsCaptures){try{assertApprovedCaptureBatch(input);}catch{return {called:false,deficiencies:[],costUsd:0,error:'sealed review image evidence unavailable'};}}
 if(deps.parentOrder.source!=='neo'||input.orderId!==deps.parentOrder.id)return {called:false,deficiencies:[],costUsd:0,error:'sealed review owner unavailable'};
 const launches={cwds:new Set<string>(),views:new WeakSet<WorkspaceReadView>()};
 return reviewChange(input,{cfg:deps.cfg,run:runOrder,workClass:deps.workClass,signal:deps.signal,
  execution:{surface:'sealed-workspace',runAttempt:attempt=>runAttempt(input,attempt,deps,launches)}});
}

async function runAttempt(input:ReviewInput,attempt:ReviewAttempt,deps:WorkspaceReviewDeps,launches:{cwds:Set<string>;views:WeakSet<WorkspaceReadView>}):Promise<RunResult> {
 let run:SessionRun|undefined,prepared:WorkspaceReviewPrepared|undefined,facade:ReturnType<typeof makeWorkspaceReviewTools>|undefined;
 let captures:ReviewCaptureSession|undefined;
 let issued:ReturnType<WorkspaceReviewDeps['issueView']>|undefined,unregister:(()=>void)|undefined;
 let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});
 const control=createWorkspaceChildControl(attempt.signal,()=>run,()=>facade);
 const {abort,interrupt}=control;
 const unavailable=():RunResult=>({ok:false,sessionId:'',summary:'',costUsd:0,instructionObservation:'unavailable'});
 let result=unavailable(),recorded=false,healthy=false,cleanupFailed=false,finalRefreshed=false;
 const order={...attempt.order};
 try {
  if(abort.signal.aborted)throw Error('Review cancelled');
  if((attempt.runDeps.provider!==undefined&&attempt.runDeps.provider!=='subscription')
   ||(attempt.runDeps.requestedProvider!==undefined&&attempt.runDeps.requestedProvider!=='subscription'))throw Error('Sealed review provider unavailable');
  if(!await deps.admit(input,abort.signal))throw Error('Review budget held');
  if(abort.signal.aborted)throw Error('Review cancelled');
  unregister=deps.register(order,{interrupt,done});
  issued=deps.issueView(order);const facts=assertWorkspaceReadView(issued.view);
  if(launches.views.has(issued.view))throw Error('Fresh verification view required');launches.views.add(issued.view);
  if(facts.path!==input.worktree||facts.reviewedOrderId!==deps.parentOrder.id)throw Error('Mismatched review source');
  if(input.approvedCaptures){
   captures=openReviewCaptureSession(input,issued.view,order.id,()=>{if(abort.signal.aborted)throw Error('Review cancelled');assertWorkspaceReadView(issued!.view);});
   order.task=attempt.prompt+'\n\n## Approved captures (engine data)\nCall mcp__neo_workspace__workspace_capture for every distinct handle before mcp__neo_workspace__review. Check RTL layout and LTR numbers.\n'+captures.catalogue.join('\n');
  }
  deps.ledger.recordOrder({...order,folder:facts.projectFolder},{cause:deps.cause,parentOrderId:deps.parentOrder.id});recorded=true;
  deps.ledger.setOrderStart(order.id,{...(deps.todoId!==undefined?{todoId:deps.todoId}:{})});
  prepared=await deps.prepare(order,issued.view,abort.signal);
  if(abort.signal.aborted)throw Error('Review cancelled');assertWorkspaceReadView(issued.view);
  if(launches.cwds.has(prepared.sdkCwd))throw Error('Fresh review transport required');launches.cwds.add(prepared.sdkCwd);
  const outputCfg=parseWorkerToolOutputCfg(deps.cfg.workerToolOutput);
  const binding:SealedReviewRunBinding={kind:'sealed-review',role:'reviewer',source:'neo',orderId:order.id,
   path:facts.path,projectFolder:facts.projectFolder,view:issued.view,sdkCwd:prepared.sdkCwd,...(captures?{captureSession:captures}:{}),
   outputArtifacts:createWorkspaceOutputArtifacts(prepared.sdkCwd,outputCfg)};
  facade=makeWorkspaceReviewTools(binding,prepared,attempt.onReview,captures);
  // Confined preparation cannot overwrite configured review model/effort, lineage or sealed authority.
  const base:RunDeps={...prepared.runDeps,...attempt.runDeps,
   instructionFiles:prepared.runDeps.instructionFiles,instructionFs:prepared.runDeps.instructionFs,instructionMemoryDir:false,provider:'subscription',requestedProvider:'subscription',
   approvedInstructions:deps.approvedInstructions,abortController:abort,workerToolOutput:outputCfg,
   spend:{labels:{source:'review',workClass:deps.workClass,folder:facts.projectFolder,project:input.project,
    orderId:order.id,...(deps.todoId!==undefined?{todoId:deps.todoId}:{})},sink:deps.spendSink},
   beforeInstructionEnd:async()=>{await facade!.drain();captures?.assertCurrent();assertWorkspaceReadView(issued!.view);await prepared!.refreshInstructions();assertWorkspaceReadView(issued!.view);finalRefreshed=true;}};
  delete base.resume;delete base.forkSession;delete base.lane;delete base.restrictedWorkerNetwork;
  const sealed:RunDeps={...base,...mainWorkspaceRunProfile(binding,facade.server)};
  let closeRequested=false;const close=()=>{closeRequested=true;run?.close();};
  const onEvent=instructionEventSink(deps.ledger,{orderId:order.id,folder:facts.projectFolder});
  run=(deps.start??startOrder)(order,{onMessage:()=>{},onEscalation:async()=> 'deny',...(onEvent?{onEvent}:{}),onTurnComplete:close,onSettled:close},sealed);
  if(abort.signal.aborted)await interrupt();else if(closeRequested)run.close();
  result=await run.done;
  await facade.drain();captures?.assertCurrent();assertWorkspaceReadView(issued.view);
  if(!finalRefreshed)throw Error('Final instruction observation unavailable');
  healthy=result.ok&&!result.apiError&&result.instructionObservation!=='unavailable'&&!abort.signal.aborted;
 } catch {healthy=false;}
 finally {
  if(run){if(abort.signal.aborted)await interrupt().catch(()=>{});await run.done.catch(()=>{});}
  await control.settle();await facade?.abortAndDrain();
  try{await prepared?.dispose();}catch{cleanupFailed=true;}
  try{if(issued){assertWorkspaceReadView(issued.view);captures?.assertCurrent();}}catch{cleanupFailed=true;}
  try{await captures?.close();}catch{cleanupFailed=true;}
  try{issued?.revoke();}catch{cleanupFailed=true;}
  try{unregister?.();}catch{cleanupFailed=true;}
  if(abort.signal.aborted||attempt.signal.aborted)cleanupFailed=true;
  if(recorded){try{deps.ledger.recordOutcome(order.id,healthy&&!cleanupFailed?'done':'failed',healthy&&!cleanupFailed?'verification review completed':'verification review unavailable');deps.ledger.setOrderEnd(order.id,{tokens:result.tokens});}catch{cleanupFailed=true;}}
  finish();
 }
 return {...result,ok:healthy&&!cleanupFailed,...(!healthy||cleanupFailed?{instructionObservation:'unavailable' as const}:{})};
}

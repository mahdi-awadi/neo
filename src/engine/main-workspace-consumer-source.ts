import {createMainWorkspaceReviewSource,type WorkspaceReviewServices,type WorkspaceReviewCapability} from './main-workspace-review-source';
// Durable readers own an independent pinned checkout. The borrowed source is always read-only.
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import type { Ledger } from './ledger';
import type { MainWorkspace, WorkspaceConsumer, WorkspaceConsumerReservation, WorkspaceConsumerToken } from './main-workspace-types';
import { makeConsumerCheckExecutor, makeConsumerContainerController, type ConsumerCheckExecutorOptions, type ConsumerExecutorDeps, type MainContainerOperation, type ContainerResult } from './main-check-executor';
import { sameConsumerToken, reconcileConsumerContainer } from './main-workspace-consumer-resources';
import { runUnderLease, type WorkspaceOperationLease, type WorkspaceOperationLock } from './main-workspace-resources';
import { makeMainCheckoutStorage, exportPinnedCanonicalSource, preflightCanonicalRepository, absolute, within, exists, directory, ordinaryFile, isSha } from './main-checkout-storage';
import type { CanonicalProjectLock, MainCheckoutDurabilityEvent } from './main-checkout';
import { createMainWorkspaceGit } from './main-workspace-git';
import { createMainWorkspaceFiles } from './main-workspace-files';
import { createEngineWorkspaceFiles, workspaceSha256, workspaceRelativePath } from './main-workspace-file-access';
import { runCommand } from './run-command';
import { reviewHash } from './plans';
import { specRefs, type PlanReader, type PlanFileFacts } from './plan-execute';
import type { VerifyCfg } from './verify-cfg';
import type { WorkspaceToolsCfg } from './parallel-cfg';

type SourceLedger = Pick<Ledger,'reserveWorkspaceConsumer'|'workspaceConsumer'|'mainWorkspaceForTodo'|'activateWorkspaceConsumer'|'beginWorkspaceConsumerFinalization'|'releaseWorkspaceConsumer'|'quarantineWorkspaceConsumer'|'planById'|'todoById'>;
export interface ConsumerSourceDeps {
 review?: WorkspaceReviewServices;
 ledger: SourceLedger; lock: WorkspaceOperationLock; canonicalLock: CanonicalProjectLock;
 ownedRoot:string; gitBinary:string; maxBundleBytes:number; maxOutputChars:number; controlTimeoutMs:number;
 cfg:VerifyCfg; tools:WorkspaceToolsCfg; maxFileBytes:number; maxPlanGraphBytes:number; maxPlanGraphFiles:number;
 executorOptions: Omit<ConsumerCheckExecutorOptions,'consumer'|'purpose'|'revision'|'scratch'|'projectFolder'|'ownedRoot'|'baselineRevision'>;
 executorDeps: ConsumerExecutorDeps & {resourceDeps:NonNullable<ConsumerExecutorDeps['resourceDeps']>};
 instructionNames:readonly string[]; instructionDirectories:readonly string[];
 /** Exact engine registrations; original capture inboxes are read only and snapshotted. */
 evidenceInboxes:readonly string[]; trustedOverlays:readonly string[];
 now():number; run?:typeof runCommand; onDurabilityEvent?(event:MainCheckoutDurabilityEvent):void|Promise<void>;
}
export interface ConsumerSourceInput extends Omit<WorkspaceConsumerReservation,'id'|'storageRoot'|'at'> { source:MainWorkspace; reviewRequired?:boolean }
const receipts = new WeakMap<object,{token:WorkspaceConsumerToken;revision:string;lease:WorkspaceOperationLease;deps:ConsumerSourceDeps}>();
declare const receiptBrand: unique symbol;
export interface ConsumerFinalizationReceipt { readonly [receiptBrand]:true }
/** Effects execute under the same still-live root lease that proved cleanup. */
export async function withConsumerFinalizationReceipt<T>(receipt:ConsumerFinalizationReceipt,lease:WorkspaceOperationLease,work:(token:WorkspaceConsumerToken,revision:string)=>T):Promise<T> {
 const proof=receipts.get(receipt);if(!proof || proof.lease!==lease)throw Error('foreign consumer finalization receipt');
 return runUnderLease(proof.deps.lock,proof.token.rootTodoId,lease,async()=>{
  const row=proof.deps.ledger.workspaceConsumer(proof.token.id);
  if(!row || !sameConsumerToken(row,proof.token) || row.state!=='finalizing' || row.container || row.revision!==proof.revision)throw Error('stale consumer finalization receipt');
  const value=work(proof.token,proof.revision);receipts.delete(receipt);return value;
 });
}
export interface PreparedConsumerSource {
 token:Readonly<WorkspaceConsumerToken>;kind:WorkspaceConsumer['kind'];canonicalProjectFolder:string;sourceFolder:string;repoFolder:string;baseA:string;revisionB:string;sourceDirty:boolean;
 run:typeof runCommand;git:ReturnType<typeof createMainWorkspaceGit>['git'];files:ReturnType<typeof createMainWorkspaceFiles>['files'];policyAtHead:ReturnType<typeof createMainWorkspaceGit>['policyAtHead'];readPlan:PlanReader;planFileFacts:PlanFileFacts;
 reviewCapability:WorkspaceReviewCapability;
 closeAndDrain():Promise<void>;
 inboxMappings:readonly Readonly<{sourcePath:string;snapshotPath:string}>[];
 prepareFinalization(lease:WorkspaceOperationLease):Promise<ConsumerFinalizationReceipt>;
}
export function consumerStorageRoot(ownedRoot:string,projectFolder:string,id:string):string {
 if(!absolute(ownedRoot) || ownedRoot==='/' || !absolute(projectFolder) || within(ownedRoot,projectFolder) || within(projectFolder,ownedRoot)
 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))throw Error('invalid consumer layout');
 return join(ownedRoot,'consumers',id);
}
function tokenOf(c:WorkspaceConsumer):WorkspaceConsumerToken {return {id:c.id,rootTodoId:c.rootTodoId,sourceTodoId:c.sourceTodoId,sourceGeneration:c.sourceGeneration,requestedTodoId:c.requestedTodoId,requestedOrderId:c.requestedOrderId};}
function paths(c:WorkspaceConsumer,deps:ConsumerSourceDeps,source:MainWorkspace) {
 if(c.storageRoot!==consumerStorageRoot(deps.ownedRoot,source.projectFolder,c.id) || within(c.storageRoot,source.path) || within(source.path,c.storageRoot))throw Error('consumer storage mismatch');
 return {root:c.storageRoot,checkout:join(c.storageRoot,'checkout'),scratch:join(c.storageRoot,'scratch'),control:join(c.storageRoot,'control'),home:join(c.storageRoot,'git-home'),template:join(c.storageRoot,'empty-template')};
}
function sourceSame(a:MainWorkspace|undefined,b:MainWorkspace,c:Pick<WorkspaceConsumer,'rootTodoId'|'sourceTodoId'|'sourceGeneration'|'expectedSourceState'>):a is MainWorkspace {
 return !!a && a.rootTodoId===c.rootTodoId && a.currentTodoId===c.sourceTodoId && a.generation===c.sourceGeneration && a.state===c.expectedSourceState
 && a.projectFolder===b.projectFolder && a.path===b.path && a.baseSha===b.baseSha && a.branch===b.branch && a.importedSha===b.importedSha
 && !a.container && !a.orderId && !a.pendingImportSha && !a.nextTodoId;
}
function marker(c:WorkspaceConsumer,source:MainWorkspace):string {
 return JSON.stringify({version:1,token:tokenOf(c),kind:c.kind,expectedSourceState:c.expectedSourceState,storageRoot:c.storageRoot,projectFolder:source.projectFolder,sourcePath:source.path,branch:source.branch,baseSha:source.baseSha,importedSha:source.importedSha,planId:c.planId,planVersion:c.planVersion,planSha256:c.planSha256});
}
function options(c:WorkspaceConsumer,source:MainWorkspace,deps:ConsumerSourceDeps,revision:string,purpose:ConsumerCheckExecutorOptions['purpose'],baselineRevision?:string):ConsumerCheckExecutorOptions {
 const p=paths(c,deps,source);
 const result:ConsumerCheckExecutorOptions={...deps.executorOptions,ownedRoot:c.storageRoot,projectFolder:source.projectFolder,scratch:p.scratch,consumer:tokenOf(c),revision,purpose};
 delete result.baselineRevision;
 if(purpose.kind==='checkout' && baselineRevision)result.baselineRevision=baselineRevision;
 return result;
}
async function cleanup(c:WorkspaceConsumer,source:MainWorkspace,deps:ConsumerSourceDeps,lease:WorkspaceOperationLease):Promise<boolean> {
 const token=tokenOf(c),p=paths(c,deps,source);
 const controller=makeConsumerContainerController(options(c,source,deps,c.revision??source.baseSha,{kind:'checkout',checkoutPath:p.checkout}),deps.executorDeps);
 if(await reconcileConsumerContainer(token,{...deps.executorDeps.resourceDeps,controller},lease)!=='clear')return false;
 return runUnderLease(deps.lock,c.rootTodoId,lease,async()=>{
  const row=deps.ledger.workspaceConsumer(c.id);if(!row || !sameConsumerToken(row,token) || row.storageRoot!==p.root || row.container)return false;
  if(!await exists(p.root))return true;
  await directory(p.root);
  const owner=join(p.control,'owner.json');
  // A crash before marker publication is safe only if no unproved content exists.
  if(!await exists(owner)) {
   const names=await readdir(p.root);if(names.some(name=>name!=='control'))return false;
   if(names.includes('control')){await directory(p.control);if((await readdir(p.control)).length!==0)return false;}
  } else {await ordinaryFile(owner,16384);if(await readFile(owner,'utf8')!==marker(c,source))return false;await directory(p.control);}
  await rm(p.root,{recursive:true});await makeMainCheckoutStorage({ownedRoot:deps.ownedRoot},deps).syncDirectory(dirname(p.root));return !await exists(p.root);
 });
}
export async function recoverConsumerSource(token:WorkspaceConsumerToken,deps:ConsumerSourceDeps):Promise<'clear'|'quarantined'> {
 try {return await deps.lock.withLease(token.rootTodoId,async lease=>{
  const c=deps.ledger.workspaceConsumer(token.id);if(!c || !sameConsumerToken(c,token))return 'quarantined';if(c.state==='released')return 'clear';
  const source=deps.ledger.mainWorkspaceForTodo(c.sourceTodoId);
  try {
   if(!source || !await cleanup(c,source,deps,lease) || !deps.ledger.beginWorkspaceConsumerFinalization(token,deps.now()) || !deps.ledger.releaseWorkspaceConsumer(token,'unavailable',deps.now()))throw Error('consumer recovery unavailable');
   return 'clear';
  } catch {deps.ledger.quarantineWorkspaceConsumer(token,deps.now());return 'quarantined';}
 });} catch {deps.ledger.quarantineWorkspaceConsumer(token,deps.now());return 'quarantined';}
}
export async function reserveAndPrepareConsumerSource(input:ConsumerSourceInput,deps:ConsumerSourceDeps):Promise<PreparedConsumerSource|{refused:string}> {
 const source=Object.freeze({...input.source}),id=randomUUID();
 let c:WorkspaceConsumer|undefined;
 try {
  if(input.reviewRequired&&!deps.review)return {refused:'Required review services unavailable'};
  if(deps.review&&(input.kind==='plan-source'||deps.review.parentOrder.id!==input.requestedOrderId||deps.review.parentOrder.folder!==source.projectFolder))return {refused:'Review parent order unavailable'};
  const storageRoot=consumerStorageRoot(deps.ownedRoot,source.projectFolder,id);
  if(!isSha(source.baseSha) || source.branch!==`neo/todo-${source.rootTodoId}` || !absolute(source.path)
   || !deps.executorOptions.hookPlan || ![deps.maxFileBytes,deps.maxPlanGraphBytes,deps.maxPlanGraphFiles,deps.maxBundleBytes].every(n=>Number.isSafeInteger(n)&&n>0))throw Error('invalid consumer source');
  return await deps.lock.withLease(input.rootTodoId,async lease=>{
   if(!sourceSame(deps.ledger.mainWorkspaceForTodo(input.sourceTodoId),source,input))return {refused:'stale consumer source'};
   const {source:_source,reviewRequired:_reviewRequired,...reservation}=input;
   const row=deps.ledger.reserveWorkspaceConsumer({...reservation,id,storageRoot,at:deps.now()});if('refused' in row)return row;c=row;
   const consumer=row,token=Object.freeze(tokenOf(row)),p=paths(row,deps,source),storage=makeMainCheckoutStorage({ownedRoot:deps.ownedRoot},deps);
   const current=()=>{
    const fresh=deps.ledger.workspaceConsumer(token.id);
    if(!fresh || !sameConsumerToken(fresh,token) || fresh.storageRoot!==p.root || !['reserved','active'].includes(fresh.state)
     || !sourceSame(deps.ledger.mainWorkspaceForTodo(token.sourceTodoId),source,consumer))throw Error('stale consumer source');
    const todo=deps.ledger.todoById(token.requestedTodoId);if(!todo || todo.folder!==source.projectFolder || (consumer.kind==='reverify' && todo.orderId!==token.requestedOrderId))throw Error('stale consumer order');
    if(consumer.kind==='plan-source'){const plan=deps.ledger.planById(consumer.planId!);if(!plan || plan.folder!==source.path || plan.todoId!==consumer.requestedTodoId || plan.orderId!==consumer.requestedOrderId || plan.version!==consumer.planVersion || plan.sha256!==consumer.planSha256)throw Error('stale consumer plan');}
    return fresh;
   };
   current();
   // Admission is durable before the first directory or container side effect.
   await storage.publishJson(join(p.control,'owner.json'),marker(consumer,source),true);current();
   for(const dir of [p.checkout,p.scratch,p.home,p.template]){await storage.ensureDirectory(dir);current();}
   const neutralDirectories=new Set<string>();
   const trusted=async(folder:string,args:string[])=>{
    if(folder!==source.projectFolder && !neutralDirectories.has(folder))throw Error("unregistered neutral Git directory");
    if(folder===source.projectFolder)await preflightCanonicalRepository(folder,deps.ownedRoot,{maxObjectEntries:deps.tools.maxSearchEntries,controlTimeoutMs:deps.controlTimeoutMs,maxMetadataBytes:deps.maxOutputChars,maxPathBytes:deps.maxBundleBytes},{gitBinary:deps.gitBinary,neutralCwd:p.control,gitHome:p.home,run:deps.run});
    if(!absolute(folder) || await realpath(folder)!==folder || within(source.path,folder) || within(p.checkout,folder) || within(p.scratch,folder))throw Error('host private Git refused');
    const out=await (deps.run??runCommand)([deps.gitBinary,'--no-optional-locks','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-C',folder,...args],{
     cwd:p.control,timeoutMs:deps.controlTimeoutMs,maxOutputChars:deps.maxOutputChars,replaceEnv:true,
     env:{PATH:dirname(deps.gitBinary),HOME:p.home,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'file'}});
    if(out.exit!==0 || out.spawnError || out.timedOut || out.truncated)throw Error('pinned source Git unavailable');return out.stdout.trim();
   };
   let provenBaseline:string|undefined;
   const execute=(revision:string,purpose:ConsumerCheckExecutorOptions['purpose'])=>makeConsumerCheckExecutor(options(consumer,source,deps,revision,purpose,provenBaseline),deps.executorDeps);
   const checked=async(executor:ReturnType<typeof execute>,op:MainContainerOperation,l:WorkspaceOperationLease)=>{current();const out=await executor.runOperation(op,l);current();if(out.exit!==0||out.spawnError||out.truncated||out.timedOut)throw Error('consumer source operation unavailable');return out.stdout.trim();};
   let revisionB:string,sourceDirty=false;
   const sourceFacts=async(revision:string,l:WorkspaceOperationLease)=>{
    const ro=execute(revision,{kind:'source-read',sourcePath:source.path});
    const branch=await checked(ro,{kind:'git',request:{kind:'branch'}},l),head=await checked(ro,{kind:'git',request:{kind:'head'}},l);
    if(branch!==source.branch || !isSha(head))throw Error('source branch changed');
    await checked(ro,{kind:'git',request:{kind:'ancestor',base:source.baseSha,head}},l);
    const dirty=await checked(ro,{kind:'git',request:{kind:'dirty'}},l);return {head,dirty:dirty.length>0};
   };
   const canonicalRevision=async()=>deps.canonicalLock.run(source.projectFolder,async()=>{
    current();if(!source.importedSha || await trusted(source.projectFolder,['rev-parse','--verify',`refs/heads/${source.branch}`])!==source.importedSha)throw Error('owned canonical ref changed');return source.importedSha;
   });
   if(consumer.expectedSourceState==='retained'){const facts=await sourceFacts(source.baseSha,lease);revisionB=facts.head;sourceDirty=facts.dirty;}
   else revisionB=await canonicalRevision();
   if(!deps.ledger.activateWorkspaceConsumer(token,revisionB,deps.now()))throw Error('consumer activation refused');
   const bundle=join(p.scratch,'source.bundle'), unpublished=join(p.scratch,'unpublished.bundle');
   if(consumer.expectedSourceState==='released')await deps.canonicalLock.run(source.projectFolder,async()=>{
    current();if(await trusted(source.projectFolder,['rev-parse','--verify',`refs/heads/${source.branch}`])!==revisionB)throw Error('owned canonical ref changed');
    await exportPinnedCanonicalSource({projectFolder:source.projectFolder,revision:revisionB,control:p.control,engineRoot:deps.ownedRoot,template:p.template,maxBundleBytes:deps.maxBundleBytes,baseRevision:source.baseSha,maxObjectEntries:deps.tools.maxSearchEntries,controlTimeoutMs:deps.controlTimeoutMs,maxMetadataBytes:deps.maxOutputChars,gitBinary:deps.gitBinary,neutralCwd:p.control,gitHome:p.home,run:deps.run,neutralDirectory:(path,active)=>{if(active)neutralDirectories.add(path);else neutralDirectories.delete(path);}},unpublished,trusted);
   });
   else {
    const exported=join(p.scratch,'retained.bundle');await checked(execute(revisionB,{kind:'source-read',sourcePath:source.path}),{kind:'export',branch:source.branch,expectedSha:revisionB,outputBundle:exported},lease);
    await ordinaryFile(exported,deps.maxBundleBytes);
    const neutral=await mkdtemp(join(p.control,'normalize-'));neutralDirectories.add(neutral);
    try {
     await trusted(neutral,['init','--bare',`--template=${p.template}`,...(revisionB.length===64?['--object-format=sha256']:[])]);
     if(await trusted(neutral,['bundle','list-heads',exported])!==`${revisionB} refs/heads/${source.branch}`)throw Error('unexpected retained bundle refs');
     await trusted(neutral,['bundle','verify',exported]);await trusted(neutral,['bundle','unbundle',exported]);
     await trusted(neutral,['merge-base','--is-ancestor',source.baseSha,revisionB]);await trusted(neutral,['update-ref','refs/heads/engine-source',revisionB]);await trusted(neutral,['symbolic-ref','HEAD','refs/heads/engine-source']);
     await trusted(neutral,['fsck','--strict','--no-reflogs']);await trusted(neutral,['bundle','create',unpublished,'HEAD']);await ordinaryFile(unpublished,deps.maxBundleBytes);
    } finally {try{await rm(neutral,{recursive:true,force:true});}finally{neutralDirectories.delete(neutral);}}
   }
   await storage.freezeBundle(unpublished,bundle,deps.maxBundleBytes);
   provenBaseline=source.baseSha;
   current();const executor=execute(revisionB,{kind:'checkout',checkoutPath:p.checkout});
   await checked(executor,{kind:'bootstrap',sourceBundle:bundle,baseSha:revisionB,branch:source.branch},lease);
   if(await checked(executor,{kind:'git',request:{kind:'head'}},lease)!==revisionB)throw Error('consumer checkout revision changed');
   const manifest=new Map<string,{bytes:Buffer;sha256:string;mtimeMs:number}>();
   let planPath:string|undefined;
   const capture=()=>{
    if(consumer.kind!=='plan-source')return;
    const plan=deps.ledger.planById(consumer.planId!)!;planPath=workspaceRelativePath(plan.path);
    const descriptors=createEngineWorkspaceFiles(consumer.expectedSourceState==='retained'?source.path:p.checkout,deps.maxFileBytes);
    let total=0;const queue=[planPath];
    while(queue.length){const path=workspaceRelativePath(queue.shift()!);if(manifest.has(path))continue;
     if(manifest.size>=deps.maxPlanGraphFiles)throw Error('plan graph entry limit');const bytes=descriptors.readBytes(path);total+=bytes.length;
     if(total>deps.maxPlanGraphBytes)throw Error('plan graph byte limit');const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
     manifest.set(path,{bytes:Buffer.from(bytes),sha256:workspaceSha256(bytes),mtimeMs:descriptors.fileMetadata(path).mtimeMs});
     for(const ref of specRefs(text)){
      const resolved=ref.startsWith('.')?resolve('/plan-root',dirname(path),ref):resolve('/plan-root',ref);
      if(!within('/plan-root',resolved))throw Error('plan graph escapes source');
      const next=workspaceRelativePath(relative('/plan-root',resolved));if(!manifest.has(next))queue.push(next);
     }
    }
    if(reviewHash(manifest.get(planPath)!.bytes.toString('utf8'))!==consumer.planSha256)throw Error('reviewed plan hash changed');
   };
   await runUnderLease(deps.lock,token.rootTodoId,lease,async()=>{current();capture();
    if(manifest.size){const fs=createEngineWorkspaceFiles(p.checkout,deps.maxFileBytes);for(const [path,file] of manifest)fs.writeBytes(path,file.bytes);}
   });
   const manifestText=JSON.stringify({token,revision:revisionB,files:[...manifest].map(([path,f])=>({path,sha256:f.sha256,mtimeMs:f.mtimeMs}))});
   await storage.publishJson(join(p.control,'plan-manifest.json'),manifestText,true);
   const inboxAliases=new Map<string,string>();
   for(const inbox of deps.evidenceInboxes){
    if(!absolute(inbox) || !within(join(source.path,'.neo','evidence'),inbox) || inbox===join(source.path,'.neo','evidence') || inboxAliases.has(inbox))throw Error('invalid evidence inbox registration');
    const descriptor=createEngineWorkspaceFiles(inbox,deps.maxFileBytes),entries=descriptor.walk(deps.tools.maxSearchEntries,deps.tools.maxPathChars,()=>current());
    let total=0;const snapshots=entries.filter(entry=>!entry.directory).map(entry=>{const bytes=descriptor.readBytes(entry.path);total+=bytes.length;if(total>deps.tools.maxSearchBytes)throw Error('capture snapshot byte limit');return {path:entry.path,bytes};});
    const snapshotPath=join(p.scratch,'inboxes',createHash('sha256').update(inbox).digest('hex'));await storage.ensureDirectory(snapshotPath);
    for(const file of snapshots)await storage.publishDurableExclusive(join(snapshotPath,file.path),{allowCreate:true,limit:deps.maxFileBytes,write:handle=>handle.writeFile(file.bytes),async validate(path){if(!(await readFile(path)).equals(file.bytes))throw Error('capture snapshot mismatch');}});
    inboxAliases.set(inbox,snapshotPath);
   }
   for(const overlay of deps.trustedOverlays)if(!absolute(overlay) || within(source.path,overlay) || within(p.root,overlay) || await realpath(overlay)!==overlay)throw Error('invalid trusted overlay registration');
   let closed=false,drained=false,draining:Promise<void>|undefined;const pending=new Set<Promise<unknown>>();
   const guard=()=>!closed && current().revision===revisionB;
   const admitted=<T>(work:()=>Promise<T>):Promise<T>=>{try{if(!guard())throw Error('consumer admission closed');}catch(e){return Promise.reject(e);}const promise=Promise.resolve().then(work);pending.add(promise);void promise.finally(()=>pending.delete(promise)).catch(()=>{});return promise;};
   const privateRun=(op:MainContainerOperation,l?:WorkspaceOperationLease)=>admitted(()=>executor.runOperation(op,l));
   const git=createMainWorkspaceGit({attempt:token,path:p.checkout,scratchRoot:p.scratch,canonicalRepoKey:source.projectFolder,cfg:deps.cfg,lock:deps.lock,isCurrent:()=>guard(),runOperation:privateRun,
    async writePatch(patch){const path=join(p.scratch,`patch-${randomUUID()}`);await writeFile(path,patch,{flag:'wx',mode:0o600});return {path,cleanup:()=>rm(path)};}});
   const files=createMainWorkspaceFiles({attempt:token,path:p.checkout,scratchRoot:p.scratch,lock:deps.lock,isCurrent:()=>guard(),git,evidenceInboxes:[...inboxAliases.values()],trustedOverlays:deps.trustedOverlays,instructionNames:deps.instructionNames,instructionDirectories:deps.instructionDirectories,maxFileBytes:deps.maxFileBytes,gitMaxBytes:deps.cfg.gitMaxBytes,tools:deps.tools});
   await git.refreshFacts(lease);await files.refreshFacts(p.checkout,lease);
   const inbox=(path:string)=>{const target=inboxAliases.get(path);if(!target)throw Error('unregistered consumer evidence inbox');return target;};
   const mappedFiles={...files.files,
    captureManifest:(path:string,max:number,l?:WorkspaceOperationLease)=>files.files.captureManifest(inbox(path),max,l),
    captureFile:(path:string,pathInInbox:string,max:number,l?:WorkspaceOperationLease)=>files.files.captureFile(inbox(path),pathInInbox,max,l),
    captureFingerprint:(path:string|undefined,l?:WorkspaceOperationLease)=>files.files.captureFingerprint(path===undefined?undefined:inbox(path),l),
    removeInbox:(path:string,l?:WorkspaceOperationLease)=>files.files.removeInbox(inbox(path),l)};
   const publicFiles=new Proxy(mappedFiles,{get(target,key,receiver){const method=Reflect.get(target,key,receiver);return typeof method==='function'?(...args:unknown[])=>admitted(()=>Promise.resolve(Reflect.apply(method,target,args))):method;}});
   const publicGit=new Proxy(git.git,{get(target,key,receiver){const method=Reflect.get(target,key,receiver);return typeof method==='function'?(...args:unknown[])=>admitted(()=>Promise.resolve(Reflect.apply(method,target,args))):method;}});
   let reviewer:ReturnType<typeof createMainWorkspaceReviewSource<WorkspaceConsumerToken>>|undefined;
   if(deps.review){const sdkParent=join(p.root,'sdk');await storage.ensureDirectory(sdkParent);reviewer=createMainWorkspaceReviewSource({owner:token,assertOwner:()=>{if(!guard())throw Error('Consumer closed');},git,path:p.checkout,scratchRoot:p.scratch,projectFolder:source.projectFolder,sdkParent,lock:deps.lock,revisionB,instructionNames:deps.instructionNames,instructionDirectories:deps.instructionDirectories,limits:deps.tools,gitMaxBytes:deps.cfg.gitMaxBytes,services:deps.review});}
   const reviewCapability:WorkspaceReviewCapability=reviewer?.capability??{kind:'unavailable',reason:'Review services unavailable'};
   const readPlan:PlanReader=(folder,path,max)=>{if(!guard() || folder!==p.checkout)return undefined;const file=manifest.get(path);return file && file.bytes.length<=max?file.bytes.toString('utf8'):undefined;};
   const planFileFacts:PlanFileFacts=(folder,path,max)=>{if(!guard() || folder!==p.checkout)return undefined;const file=manifest.get(path);return file && file.bytes.length<=max?{exists:true,mtimeMs:file.mtimeMs}:{exists:false};};
   return {token,kind:consumer.kind,canonicalProjectFolder:source.projectFolder,sourceFolder:source.path,repoFolder:p.checkout,baseA:source.baseSha,revisionB,sourceDirty,
    reviewCapability,run:(argv,opts)=>admitted(()=>executor.run(argv,opts)),git:publicGit,files:publicFiles,policyAtHead:(folder,revision)=>admitted(()=>git.policyAtHead(folder,revision)),readPlan,planFileFacts,
    inboxMappings:Object.freeze([...inboxAliases].map(([sourcePath,snapshotPath])=>Object.freeze({sourcePath,snapshotPath}))),
    closeAndDrain(){closed=true;return draining??=(async()=>{await reviewer?.closeAndDrain();await Promise.allSettled([...pending]);drained=true;})();},
    async prepareFinalization(l){
     if(!drained){closed=true;deps.ledger.quarantineWorkspaceConsumer(token,deps.now());throw Error('closeAndDrain must finish before acquiring finalization lease');}
     try {
     if(!await runUnderLease(deps.lock,token.rootTodoId,l,async()=>{try{current();return true;}catch{return false;}}))throw Error('stale consumer source');
     if(consumer.expectedSourceState==='retained'){const fresh=await sourceFacts(revisionB,l);if(fresh.head!==revisionB || fresh.dirty!==sourceDirty)throw Error('source facts changed');}
     else if(await canonicalRevision()!==revisionB)throw Error('source ref changed');
     if(!await runUnderLease(deps.lock,token.rootTodoId,l,async()=>{try{current();if(manifest.size){const fs=createEngineWorkspaceFiles(consumer.expectedSourceState==='retained'?source.path:p.checkout,deps.maxFileBytes);for(const [path,file] of manifest)if(workspaceSha256(fs.readBytes(path))!==file.sha256)return false;}return true;}catch{return false;}}))throw Error('plan manifest changed');
     await storage.publishJson(join(p.control,'plan-manifest.json'),manifestText,false);
     const fresh=deps.ledger.workspaceConsumer(token.id)!;
     const controller=makeConsumerContainerController(options(fresh,source,deps,revisionB,{kind:'checkout',checkoutPath:p.checkout}),deps.executorDeps);
     if(await reconcileConsumerContainer(token,{...deps.executorDeps.resourceDeps,controller},l)!=='clear' || !deps.ledger.beginWorkspaceConsumerFinalization(token,deps.now()))throw Error('consumer finalization refused');
     if(!await cleanup(fresh,source,deps,l)){deps.ledger.quarantineWorkspaceConsumer(token,deps.now());throw Error('consumer storage cleanup unknown');}
     const receipt={} as ConsumerFinalizationReceipt;receipts.set(receipt,{token,revision:revisionB,lease:l,deps});return receipt;
     } catch(error) {
      try {const fresh=deps.ledger.workspaceConsumer(token.id)!;if(!await cleanup(fresh,source,deps,l) || !deps.ledger.beginWorkspaceConsumerFinalization(token,deps.now()) || !deps.ledger.releaseWorkspaceConsumer(token,'unavailable',deps.now()))throw Error('cleanup unknown');}
      catch {deps.ledger.quarantineWorkspaceConsumer(token,deps.now());}
      throw error;
     }
    }};
  });
 } catch(e) {
  if(c){await recoverConsumerSource(tokenOf(c),deps);}
  return {refused:e instanceof Error?e.message:'consumer source unavailable'};
 }
}

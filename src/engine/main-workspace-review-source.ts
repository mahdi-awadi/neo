// Concrete owner attachment: callers provide engine services, never read issuers or preparation.
import {resolve,sep} from 'node:path';
import {snapshotInstructions,instructionChanges,type InstructionGuard} from './instruction-files';
import type {ReviewInput,ReviewResult} from './review';
import {runWorkspaceReview,type WorkspaceReviewDeps} from './main-workspace-review';
import {createWorkspaceReadViewIssuer,assertWorkspaceReadView} from './main-workspace-read-view';
import {createMainWorkspaceFiles} from './main-workspace-files';
import type {createMainWorkspaceGit} from './main-workspace-git';
import type {WorkspaceOperationLock} from './main-workspace-resources';
import {allocateNeutralSdkDirectory} from './main-checkout-storage';
import {createWorkspaceFetch,type WorkspaceFetchDeps} from './main-workspace-fetch';
import {createCurlWorkspaceTransport,type CurlWorkspaceTransportDeps} from './main-workspace-fetch-transport';
import type {SealedReviewRunBinding} from './main-workspace-profile';
import type {WorkspaceToolsCfg} from './parallel-cfg';
import type {runCommand} from './run-command';

export interface WorkspaceReviewServices extends Omit<WorkspaceReviewDeps,'issueView'|'prepare'|'signal'> {
 instructionGuard:InstructionGuard;
 searchBinary:string;searchRun:typeof runCommand;
 fetchPolicy:Pick<WorkspaceFetchDeps<SealedReviewRunBinding>,'assertAllowed'|'authorize'|'lookup'>;
 fetchTransport:CurlWorkspaceTransportDeps;
}
export type WorkspaceReviewCapability = {kind:'unavailable';reason:string}|{kind:'available';review(input:ReviewInput):Promise<ReviewResult>};
export function createMainWorkspaceReviewSource<Owner extends {rootTodoId:number}>(input:{
 owner:Owner;assertOwner():void;git:ReturnType<typeof createMainWorkspaceGit<Owner>>;
 path:string;scratchRoot:string;projectFolder:string;sdkParent:string;lock:WorkspaceOperationLock;
 revisionB?:string;instructionNames:readonly string[];instructionDirectories:readonly string[];
 limits:WorkspaceToolsCfg;gitMaxBytes:number;services:WorkspaceReviewServices;
}) {
 const s={...input.services,cfg:structuredClone(input.services.cfg),parentOrder:Object.freeze({...input.services.parentOrder}),instructionGuard:structuredClone(input.services.instructionGuard)};
 if(typeof s.searchRun!=='function'||typeof s.admit!=='function'||typeof s.register!=='function'||!s.ledger||!s.spendSink
 ||typeof s.fetchPolicy?.assertAllowed!=='function'||typeof s.fetchPolicy?.authorize!=='function'||!s.instructionGuard||!['interactive','background'].includes(s.workClass)||s.parentOrder.source!=='neo')throw Error('Required review services unavailable');
 for(const root of [input.path,input.scratchRoot,input.projectFolder])if(input.sdkParent===root||input.sdkParent.startsWith(root+sep))throw Error('Review SDK parent is not neutral');
 let cleanupFailure=false;
 let closed=false,draining:Promise<void>|undefined;
 const operations=new Set<Promise<ReviewResult>>(),children=new Set<{interrupt():Promise<void>;done:Promise<void>}>();
 const abort=new AbortController();
 const current=()=>{if(closed||abort.signal.aborted)throw Error('Review source closed');input.assertOwner();};
 const review=(request:ReviewInput):Promise<ReviewResult>=>{
  let issuer:ReturnType<typeof createWorkspaceReadViewIssuer<Owner>>|undefined;
  const work=Promise.resolve().then(async()=>{
   current();if(request.orderId!==s.parentOrder.id)throw Error('Foreign review order');
   const tree=input.git.registeredTrees().find(tree=>tree.path===resolve(request.worktree)&&tree.state==='ready'&&tree.metadata?.purpose==='verification-public'&&tree.metadata.reviewedOrderId===s.parentOrder.id&&(!input.revisionB||tree.revision===input.revisionB));
   if(!tree)throw Error('Public review tree unavailable');
   // Construction carries no view or directory side effect; actual issuance follows budget admission.
   issuer=createWorkspaceReadViewIssuer({owner:input.owner,assertOwner:current,registeredTrees:input.git.registeredTrees,projectFolder:input.projectFolder,reviewedOrderId:s.parentOrder.id,publicRevision:tree.revision,publicTree:tree});
   return runWorkspaceReview(request,{...s,signal:abort.signal,
    admit:async(request,signal)=>{current();const admitted=await s.admit(request,signal);current();return admitted;},
    issueView:()=>{current();const view=issuer!.issue();return {view,revoke:()=>issuer!.revoke(view)};},
    register:(order,child)=>{current();const unregister=s.register(order,child);children.add(child);let removed=false;return ()=>{if(removed)return;try{unregister();}catch(error){cleanupFailure=true;throw error;}finally{removed=true;children.delete(child);}};},
    prepare:async(_order,view,signal)=>{
     const check=()=>{current();if(signal.aborted)throw Error('Review cancelled');assertWorkspaceReadView(view);};check();
     const files=createMainWorkspaceFiles({attempt:input.owner,path:input.path,scratchRoot:input.scratchRoot,lock:input.lock,git:input.git,isCurrent:()=>{try{check();return true;}catch{return false;}},instructionNames:input.instructionNames,instructionDirectories:input.instructionDirectories,evidenceInboxes:[],trustedOverlays:[],maxFileBytes:input.limits.maxFileBytes,gitMaxBytes:input.gitMaxBytes,tools:input.limits});
     let neutral:Awaited<ReturnType<typeof allocateNeutralSdkDirectory>>;
     try{neutral=await allocateNeutralSdkDirectory(input.sdkParent,'review-');}catch(error){cleanupFailure=true;throw error;}
     try {
      await files.refreshFacts(assertWorkspaceReadView(view).path);check();await neutral.assertCurrent();
      const observationPath=assertWorkspaceReadView(view).path;
      const observe=()=>{const snapshot=snapshotInstructions(observationPath,s.instructionGuard.cfg,files.snapshotFs,undefined,{memoryDir:false});if(snapshot.truncated)throw Error('Incomplete review instruction snapshot');for(const path of snapshot.hashes.keys()){const stat=files.snapshotFs.stat(path);if(!stat||stat.size>s.instructionGuard.cfg.check.maxFileBytes||!files.snapshotFs.read(path,s.instructionGuard.cfg.check.maxFileBytes))throw Error('Review instruction byte limit');}return snapshot;};
      const before=observe();
      const transport=createCurlWorkspaceTransport({...s.fetchTransport,privateRoots:[input.path,input.projectFolder,input.scratchRoot,...s.fetchTransport.privateRoots]});
      const fetch=createWorkspaceFetch<SealedReviewRunBinding>({...s.fetchPolicy,limits:input.limits,assertCurrent:binding=>{check();if(binding.view!==view||binding.projectFolder!==input.projectFolder)throw Error('Foreign review fetch');},request:transport});
      return {sdkCwd:neutral.path,runDeps:{instructionFiles:s.instructionGuard,instructionFs:files.snapshotFs,instructionMemoryDir:false},
       readDeps:{limits:input.limits,searchBinary:s.searchBinary,run:(argv,options)=>{check();return s.searchRun(argv,{...options,cwd:neutral.path});}},fetch:fetch.fetch,
       refreshInstructions:async()=>{check();await files.refreshFacts(assertWorkspaceReadView(view).path);check();const after=observe();const changes=instructionChanges(before,after);if([...changes.changed,...changes.added,...changes.removed].some(path=>!s.approvedInstructions.has(path)))throw Error('Review instructions changed');},
       dispose:async()=>{files.invalidate();try{await neutral.cleanup();}catch(error){cleanupFailure=true;throw error;}}};
     }catch(error){files.invalidate();try{await neutral.cleanup();}catch(cleanupError){cleanupFailure=true;throw cleanupError;}throw error;}
    }});
  }).catch(()=>({called:false,deficiencies:[],costUsd:0,error:'workspace review source unavailable'})).finally(()=>{issuer?.dispose();operations.delete(work);});
  operations.add(work);return work;
 };
 return {capability:{kind:'available' as const,review},closeAndDrain(){closed=true;abort.abort();return draining??=(async()=>{await Promise.allSettled([...children].map(child=>child.interrupt()));await Promise.allSettled([...operations]);if(cleanupFailure)throw Error('Review cleanup uncertain');})();}};
}

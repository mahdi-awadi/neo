import {createMainWorkspaceReviewSource,type WorkspaceReviewServices,type WorkspaceReviewCapability} from './main-workspace-review-source';
// Atomic composition of the confined main-workspace services. No SDK is started here.
import { dirname, join, isAbsolute, resolve, sep } from 'node:path';
import type { NeoConfig } from '../config';
import type { Order } from '../types';
import type { MainWorkspace, WorkspaceResourceAttempt } from './main-workspace-types';
import { makeMainCheckExecutor, type MainCheckExecutorOptions, type MainExecutorDeps, type WorkspaceCommitClearance } from './main-check-executor';
import { createMainWorkspaceGit, type MainWorkspaceGitDeps } from './main-workspace-git';
import { createMainWorkspaceFiles } from './main-workspace-files';
import { makeMainWorkspaceTools, type MainWorkspaceToolsDeps, type WorkspaceToolBinding } from './main-workspace-tools';
import { makeMainWorkspaceGovernance, type MainWorkspaceGovernanceDeps, type WorkspaceGovernanceFacts } from './main-workspace-governance';
import { createMainWorkspaceSecurity, type WorkspaceSecurityDeps } from './main-workspace-security';
import { createWorkspaceFetch, type WorkspaceFetchDeps } from './main-workspace-fetch';
import { createCurlWorkspaceTransport, type CurlWorkspaceTransportDeps } from './main-workspace-fetch-transport';
import { makeManagedWorkspaceHandoff, type ManagedWorkspaceHandoffDeps } from './main-workspace-handoff';
import { runWorkspaceHelper, type WorkspaceHelperDeps } from './main-workspace-helper';
import { mainWorkspaceRunProfile, assertMainWorkspaceLaunch } from './main-workspace-profile';
import { createWorkspaceOutputArtifacts, parseWorkerToolOutputCfg } from './worker-tool-output';
import { readRunBaseline, type RunBaseline, type CommitFinishGit } from './commit-finish';
import { readWorkspaceToolsCfg } from './parallel-cfg';
import { workspaceRelativePath } from './main-workspace-file-access';
import { workspaceContainerEnv, type WorkspaceOperationLease, type WorkspaceOperationLock } from './main-workspace-resources';
import type { Frozen } from './verify-policy';
import type { VerifyCfg } from './verify-cfg';
import type { SizeRules } from './order-size';
import type { RunDeps } from './session-runner';
import type { InstructionGuard } from './instruction-files';
import type { PlanDeps, PlanChangeFacts } from './plans';
import { createMainWorkspaceProvenance } from './main-workspace-provenance';
import { createMainWorkspacePlanFacts } from './main-workspace-plan-facts';

type GitBundle = ReturnType<typeof createMainWorkspaceGit>;
type FilesBundle = ReturnType<typeof createMainWorkspaceFiles>;
export interface MainWorkspaceWatchContext {
  readonly binding: WorkspaceToolBinding;
  readonly canonicalFolder: string;
  readonly executionFolder: string;
  readonly startSha: string;
  readonly baseline: RunBaseline;
  readonly frozen: Frozen;
  readonly git: GitBundle['git'];
  readonly commitFinishGit: GitBundle['commitFinishGit'];
  readonly snapshotFs: FilesBundle['snapshotFs'];
  readonly guardFiles: FilesBundle['guardFiles'];
  readonly readPlan: NonNullable<PlanDeps['readPlan']>;
  readonly planFileFacts: NonNullable<PlanDeps['planFileFacts']>;
  readonly changeFacts: PlanChangeFacts;
  readonly provenance: ReturnType<typeof createMainWorkspaceProvenance>;
  measure(): WorkspaceGovernanceFacts['measure'];
}
export interface MainWorkspaceWatches extends Pick<MainWorkspaceGovernanceDeps,'sizeGuard'|'planWatch'|'checkpoint'|'resume'> {
  handlers: MainWorkspaceToolsDeps['handlers'];
  runDeps: RunDeps;
}
export interface MainWorkspaceRuntimeInput {
  workspace: MainWorkspace;
  leadOrder: Order;
  canonicalFolder: string;
  sdkCwd: string;
  scratchRoot: string;
  canonicalRepoKey: string;
  cfg: NeoConfig;
  verifyCfg: VerifyCfg;
  rules: SizeRules;
  frozen: Frozen;
  instructionGuard: InstructionGuard;
  instructionMemoryDir: string | false;
  instructionNames: readonly string[];
  instructionDirectories: readonly string[];
  evidenceInboxes: readonly string[];
  trustedOverlays: readonly string[];
  executor: MainCheckExecutorOptions;
}
export interface MainWorkspaceRuntimeDeps {
  ledger: MainWorkspaceToolsDeps['ledger'];
  lock: WorkspaceOperationLock;
  executorDeps: Omit<MainExecutorDeps,'authorizeCommit'>;
  writePatch: MainWorkspaceGitDeps['writePatch'];
  makeWatches(context: Readonly<MainWorkspaceWatchContext>): MainWorkspaceWatches;
  isPlanPath: MainWorkspaceGovernanceDeps['isPlanPath'];
  approveInstruction: MainWorkspaceGovernanceDeps['approveInstruction'];
  fetchPolicy: Pick<WorkspaceFetchDeps,'assertAllowed'|'authorize'|'lookup'>;
  fetchTransport: CurlWorkspaceTransportDeps;
  security: Omit<WorkspaceSecurityDeps,'materializeStagedTree'>;
  materializeStagedTree(input: Parameters<WorkspaceSecurityDeps['materializeStagedTree']>[0], lease: WorkspaceOperationLease): ReturnType<WorkspaceSecurityDeps['materializeStagedTree']>;
  handoff: Pick<ManagedWorkspaceHandoffDeps,'store'|'clearContinuity'>;
  helpers: Omit<WorkspaceHelperDeps,'cfg'|'parentOrder'|'sharedBlockedEdits'|'approvedInstructions'>;
  review?: Omit<WorkspaceReviewServices,'cfg'|'parentOrder'>;
  searchBinary: string;
}
const isSha = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const identityKeys = ['rootTodoId','currentTodoId','generation','orderId','path','projectFolder','branch','baseBranch','baseSha'] as const;
function clone<T>(value:T):T { return structuredClone(value); }
function freeze<T>(value:T):T {
  if (value && typeof value==='object') {Object.freeze(value);for(const child of Object.values(value))if(child && typeof child==='object' && !Object.isFrozen(child))freeze(child);}
  return value;
}
export async function makeMainWorkspaceRuntime(input: MainWorkspaceRuntimeInput, deps: MainWorkspaceRuntimeDeps) {
  const owner=freeze(clone(input.workspace)), order=freeze(clone(input.leadOrder));
  const cfg=freeze(clone(input.cfg)), verifyCfg=freeze(clone(input.verifyCfg)), frozen=freeze(clone(input.frozen));
  const instructionGuard=freeze(clone(input.instructionGuard));
  const rules:SizeRules={...input.rules,rules:input.rules.rules.map(rule=>({...rule,paths:[...rule.paths],except:[...rule.except]})),ignore:[...input.rules.ignore],noNewFiles:[...input.rules.noNewFiles],limits:clone(input.rules.limits),serviceMarkers:[...input.rules.serviceMarkers],noWords:[...input.rules.noWords],serviceCache:new Map()};
  const security={...deps.security,policy:clone(deps.security.policy)};
  const attempt:WorkspaceResourceAttempt=Object.freeze({rootTodoId:owner.rootTodoId,currentTodoId:owner.currentTodoId,generation:owner.generation,expectedOrderId:owner.orderId??null});
  let disposed=false, closing=false, fullyDrained=false;
  function assertOwner() {
    const row=deps.ledger.mainWorkspaceForTodo(owner.currentTodoId);
    if(disposed || !row || !(row.state==='running'||fullyDrained&&row.state==='finalizing') || identityKeys.some(key=>row[key]!==owner[key]) || row.namespace!==owner.namespace || JSON.stringify(row.ports)!==JSON.stringify(owner.ports)
      || owner.state!=='running' || order.source!=='neo' || order.id!==owner.orderId || order.folder!==owner.path
      || input.canonicalFolder!==owner.projectFolder || owner.path===owner.projectFolder
      || owner.branch!==`neo/todo-${owner.rootTodoId}` || !isSha(owner.baseSha))throw Error('Stale or mismatched main workspace runtime identity');
  }
  function assertModelCurrent() {
    assertOwner();if(deps.ledger.mainWorkspaceForTodo(owner.currentTodoId)?.state!=='running')throw Error('Stale or mismatched model workspace identity');
  }
  assertOwner();
  const under=(path:string,root:string)=>path===root||path.startsWith(root+sep);
  const isolated=(path:string)=>isAbsolute(path)&&resolve(path)===path&&![owner.path,owner.projectFolder,input.scratchRoot].some(root=>under(path,root));
  if(!isolated(input.sdkCwd)||!isolated(security.neutralRoot)||!isolated(security.scanPath))throw Error('Runtime requires isolated engine neutral paths');
  const limits=readWorkspaceToolsCfg(cfg.parallel?.tools, message=>{throw Error(message);});
  const outputs=createWorkspaceOutputArtifacts(input.sdkCwd,parseWorkerToolOutputCfg(cfg.workerToolOutput));
  const binding:WorkspaceToolBinding=Object.freeze({rootTodoId:owner.rootTodoId,currentTodoId:owner.currentTodoId,generation:owner.generation,
    projectFolder:owner.projectFolder,path:owner.path,branch:owner.branch,baseSha:owner.baseSha,env:Object.freeze(workspaceContainerEnv(owner,attempt)),sdkCwd:input.sdkCwd,
    role:'lead',source:'neo',orderId:order.id,outputArtifacts:outputs});
  const executorOptions=clone(input.executor);
  if(executorOptions.checkout!==owner.path || executorOptions.projectFolder!==owner.projectFolder || executorOptions.scratch!==input.scratchRoot
    || executorOptions.revision!==owner.baseSha || JSON.stringify(executorOptions.ports)!==JSON.stringify(owner.ports) || (['rootTodoId','currentTodoId','generation','expectedOrderId'] as const).some(key=>executorOptions.attempt[key]!==attempt[key]))throw Error('Mismatched executor identity');
  let clearance: {key:string;proof:WorkspaceCommitClearance}|undefined;
  const clearanceKey=(v:{attempt:WorkspaceResourceAttempt;expectedTree:string;paths:readonly string[];hookPlanDigest:string;policyHash:string})=>JSON.stringify([v.attempt.rootTodoId,v.attempt.currentTodoId,v.attempt.generation,v.attempt.expectedOrderId,v.expectedTree,v.paths,v.hookPlanDigest,v.policyHash]);
  const executor=makeMainCheckExecutor(executorOptions,{...deps.executorDeps,authorizeCommit:async request=>{
    assertOwner();const accepted=clearance;clearance=undefined;
    return accepted?.key===clearanceKey(request)?{ok:true,clearance:accepted.proof}:{ok:false,reason:'Missing exact staged clearance'};
  }});
  const provenance=freeze(createMainWorkspaceProvenance({owner:attempt,path:owner.path,canonicalRepoKey:input.canonicalRepoKey,maxOutputBytes:verifyCfg.gitMaxBytes,isCurrent:()=>{try{assertOwner();return true;}catch{return false;}},runOperation:executor.runOperation}));
  const git=createMainWorkspaceGit({attempt,path:owner.path,scratchRoot:input.scratchRoot,canonicalRepoKey:input.canonicalRepoKey,cfg:verifyCfg,
    lock:deps.lock,isCurrent:()=>{try{assertOwner();return true;}catch{return false;}},runOperation:executor.runOperation,writePatch:deps.writePatch});
  const files=createMainWorkspaceFiles({attempt,path:owner.path,scratchRoot:input.scratchRoot,lock:deps.lock,isCurrent:()=>{try{assertOwner();return true;}catch{return false;}},git,
    evidenceInboxes:[...input.evidenceInboxes],trustedOverlays:[...input.trustedOverlays],instructionNames:[...input.instructionNames],instructionDirectories:[...input.instructionDirectories],
    maxFileBytes:limits.maxFileBytes,gitMaxBytes:verifyCfg.gitMaxBytes,tools:limits});
  let facts:WorkspaceGovernanceFacts|undefined, startSha!:string, baseline!:RunBaseline;
  let refreshEpoch=0;
  const requireFacts=()=>{assertOwner();if(!facts)throw Error('Fresh runtime facts unavailable');return facts;};
  async function refresh(lease?:WorkspaceOperationLease) {
    const epoch=++refreshEpoch;facts=undefined;files.invalidate();
    const work=async(l:WorkspaceOperationLease)=>{
      assertOwner();await git.refreshFacts(l);
      if(!git.commitFinishGit.head(owner.path) || !git.commitFinishGit.status(owner.path) || git.commitFinishGit.root(owner.path)!==owner.path)throw Error('Private Git facts unavailable');
      const next=await files.refreshMeasure({startSha,baseline,rules},l);assertOwner();if(epoch!==refreshEpoch)throw Error('Runtime refresh superseded');facts=next;return next;
    };
    try{return lease?await work(lease):await deps.lock.withLease(owner.rootTodoId,work);}
    catch(error){facts=undefined;files.invalidate();throw error;}
  }
  let facade:ReturnType<typeof makeMainWorkspaceTools>|undefined;
  let handoff:ReturnType<typeof makeManagedWorkspaceHandoff>|undefined;
  try {
    await deps.lock.withLease(owner.rootTodoId,async lease=>{
      await git.refreshFacts(lease);assertOwner();
      const head=git.commitFinishGit.head(owner.path);
      if(!head || !isSha(head) || git.commitFinishGit.status(owner.path)===undefined || git.commitFinishGit.root(owner.path)!==owner.path)throw Error('Initial private Git facts unavailable');
      startSha=head;const initial=readRunBaseline(owner.path,git.commitFinishGit);
      if(initial.kind!=='ok')throw Error('Private baseline unavailable');baseline=Object.freeze(initial.baseline);
      facts=await files.refreshMeasure({startSha,baseline,rules},lease);
    });
    function planPath(folder:string,path:string,maxBytes:number) {
      requireFacts();if(folder!==owner.path || !Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>limits.maxFileBytes)throw Error('Unconfined private plan read');
      workspaceRelativePath(path,limits.maxPathChars);return join(owner.path,path);
    }
    const planDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const readPlan: NonNullable<PlanDeps['readPlan']> = (folder, path, maxBytes) => {
      const bytes = files.snapshotFs.read(planPath(folder, path, maxBytes), maxBytes);
      return bytes === undefined ? undefined : planDecoder.decode(bytes);
    };
    const readLaunchPlan: NonNullable<PlanDeps['readPlan']> = (folder, path, maxBytes) => {
      planPath(folder, path, maxBytes);
      if (!deps.isPlanPath(path)) throw Error('Unconfined private plan read');
      const bytes = files.readCurrentPlan(path, maxBytes);
      return bytes === undefined ? undefined : planDecoder.decode(bytes);
    };
    const planFileFacts:NonNullable<PlanDeps['planFileFacts']>=(folder,path,maxBytes)=>{const stat=files.snapshotFs.stat(planPath(folder,path,maxBytes));return stat?{exists:true,mtimeMs:stat.mtimeMs}:{exists:false};};
    const commitFinishGit:CommitFinishGit=Object.freeze({
      status:(folder:string)=>{requireFacts();return git.commitFinishGit.status(folder);},
      root:(folder:string)=>{requireFacts();return git.commitFinishGit.root(folder);},
      head:(folder:string)=>{requireFacts();return git.commitFinishGit.head(folder);},
      headLine:(folder:string)=>{requireFacts();return git.commitFinishGit.headLine(folder);},
      repoKey:(folder:string)=>{requireFacts();return git.commitFinishGit.repoKey(folder);},
      fingerprint:(path:string)=>{requireFacts();return git.commitFinishGit.fingerprint(path);},
      ignored:(folder:string)=>{requireFacts();return git.commitFinishGit.ignored?.(folder)??false;},
      inRepo:(folder:string)=>{requireFacts();return git.commitFinishGit.inRepo?.(folder)??false;},
    });
    const publishedBaseline=Object.freeze({root:baseline.root,own:(path:string)=>{requireFacts();return baseline.own(path);}});
    const snapshotFs:typeof files.snapshotFs={gitFiles:folder=>{requireFacts();return files.snapshotFs.gitFiles(folder);},
      read:(path,max)=>{requireFacts();return files.snapshotFs.read(path,max);},stat:path=>{requireFacts();return files.snapshotFs.stat(path);},
      list:(path,depth,max)=>{requireFacts();return files.snapshotFs.list(path,depth,max);}};
    const guardFiles:typeof files.guardFiles={exists:path=>{requireFacts();return files.guardFiles.exists(path);},read:(path,max)=>{requireFacts();return files.guardFiles.read(path,max);}};
    const changeFacts=createMainWorkspacePlanFacts({path:owner.path,rootTodoId:owner.rootTodoId,lock:deps.lock,maxOutputBytes:verifyCfg.gitMaxBytes,assertCurrent:()=>{requireFacts();},refresh,head:()=>git.commitFinishGit.head(owner.path),inventory:()=>files.snapshotFs.gitFiles(owner.path),dirtyPaths:()=>git.commitFinishGit.status(owner.path),existingFiles:(paths,lease)=>files.files.existingFiles(owner.path,[...paths],lease),runOperation:executor.runOperation});
    const context=Object.freeze({binding,canonicalFolder:owner.projectFolder,executionFolder:owner.path,startSha,baseline:publishedBaseline,frozen,git:git.git,
      commitFinishGit,snapshotFs,guardFiles,readPlan,planFileFacts,changeFacts,provenance,measure:()=>requireFacts().measure});
    const watches=deps.makeWatches(context);
    if(!watches || typeof (watches as {then?:unknown}).then==='function')throw Error('makeWatches must synchronously construct watches');
    const approvedInstructions=new Set<string>(), sharedBlockedEdits=new Set<string>();
    const governance=makeMainWorkspaceGovernance({...watches,isPlanPath:deps.isPlanPath,instructionGuard,approvedInstructions,
      approveInstruction:deps.approveInstruction,refresh:async(_binding:WorkspaceToolBinding,lease?:WorkspaceOperationLease)=>refresh(lease)});
    handoff=makeManagedWorkspaceHandoff(binding,{...deps.handoff,lock:deps.lock,assertCurrent:()=>assertModelCurrent()});
    const transport=createCurlWorkspaceTransport({...deps.fetchTransport,privateRoots:[owner.path,owner.projectFolder,input.scratchRoot,...deps.fetchTransport.privateRoots]});
    const fetch=createWorkspaceFetch({...deps.fetchPolicy,limits,assertCurrent:()=>assertModelCurrent(),request:transport});
    const editSecurity=createMainWorkspaceSecurity({...security,materializeStagedTree:async()=>{throw Error('Staged materialization requires a commit lease');}});
    const abort=new AbortController();
    const helpers=new Set<Promise<unknown>>();
    const toolsDeps:MainWorkspaceToolsDeps={ledger:deps.ledger,lock:deps.lock,limits,...governance,sharedBlockedEdits,handlers:watches.handlers,searchBinary:deps.searchBinary,handoff,
      checkIds:frozen.kind==='frozen'?frozen.policy.checks.map(c=>c.name):[],
      scanEdit:async(_binding,edit)=>{assertModelCurrent();const scan=await editSecurity.scanEdit({path:edit.path,content:edit.content,contentHash:edit.sha256,policyHash:security.policy.policyHash});assertModelCurrent();return {path:edit.path,sha256:edit.sha256,status:scan.signals.available&&!scan.signals.incomplete?'complete':'incomplete',blocking:!scan.ok,findings:scan.signals.findings,missingParts:scan.signals.available&&!scan.signals.incomplete?[]:['security_signals']};},
      fetch:fetch.fetch,
      runHelper:async(parent,request,signal)=>{
        assertModelCurrent();if(closing)throw Error('Helper admission closed');
        const childAbort=new AbortController();const cancel=()=>childAbort.abort();signal.addEventListener('abort',cancel,{once:true});abort.signal.addEventListener('abort',cancel,{once:true});if(signal.aborted||abort.signal.aborted)cancel();
        const work=runWorkspaceHelper(parent,request,childAbort.signal,{...deps.helpers,cfg,parentOrder:order,sharedBlockedEdits,approvedInstructions,
          admit:async(parent,request)=>{assertModelCurrent();if(closing)return false;const admitted=await deps.helpers.admit(parent,request);assertModelCurrent();return admitted&&!closing;}});helpers.add(work);
        try{return await work;}finally{helpers.delete(work);signal.removeEventListener('abort',cancel);abort.signal.removeEventListener('abort',cancel);}
      },
      runCheck:async(_binding,checkId,lease)=>{
        assertModelCurrent();const check=frozen.kind==='frozen'?frozen.policy.checks.find(c=>c.name===checkId):undefined;if(!check)throw Error('Check absent from frozen policy');
        const revision=git.commitFinishGit.head(owner.path);if(!revision||!isSha(revision))throw Error('Current check revision unavailable');
        const result=await executor.runOperation({kind:'check',frozenCheck:{name:check.name,argv:[...check.argv],timeoutMs:check.timeoutMs},revision},lease);await refresh(lease);return result;
      },
      commit:async(_binding,request,lease)=>{
        assertModelCurrent();const hooks=executorOptions.hookPlan;if(!hooks)throw Error('Missing frozen hook plan');
        const staged=await executor.runOperation({kind:'git',request:{kind:'stageIntent',paths:[...request.paths]}},lease);
        const tree=staged.stdout.trim();if(staged.exit!==0||staged.spawnError||staged.truncated||staged.timedOut||!isSha(tree))throw Error('Staged intent unavailable');
        const gate=createMainWorkspaceSecurity({...security,materializeStagedTree:value=>deps.materializeStagedTree(value,lease)});
        const scan=await gate.authorizeStagedTree({expectedTree:tree,paths:request.paths,hookPlanDigest:hooks.digest,policyHash:hooks.policyHash});
        if(!scan.ok)throw Error(scan.reason);assertModelCurrent();
        clearance={key:clearanceKey({attempt,expectedTree:tree,paths:request.paths,hookPlanDigest:hooks.digest,policyHash:hooks.policyHash}),proof:scan.clearance};
        try {const result=await executor.runOperation({kind:'commit',...request,expectedTree:tree},lease);await refresh(lease);return {committed:result.exit===0&&!result.spawnError&&!result.timedOut&&!result.truncated,result};}
        finally{clearance=undefined;}
      }};
    facade=makeMainWorkspaceTools(binding,toolsDeps);
    const reviewer=deps.review?createMainWorkspaceReviewSource({owner:attempt,assertOwner,git,path:owner.path,scratchRoot:input.scratchRoot,projectFolder:owner.projectFolder,sdkParent:dirname(input.sdkCwd),lock:deps.lock,instructionNames:input.instructionNames,instructionDirectories:input.instructionDirectories,limits,gitMaxBytes:verifyCfg.gitMaxBytes,services:{...deps.review,cfg,parentOrder:order}}):undefined;
    const reviewCapability:WorkspaceReviewCapability=reviewer?.capability??{kind:'unavailable',reason:'Review services unavailable'};
    let draining:Promise<void>|undefined, disposing:Promise<void>|undefined;
    function drain(mode:'complete'|'abort'='complete') {
      closing=true;if(mode==='abort'){abort.abort();handoff!.revoke();void facade!.abortAndDrain();}
      return draining??= (async()=>{await facade!.drain();await Promise.allSettled([...helpers]);await handoff!.drain();handoff!.revoke();fullyDrained=true;})();
    }
    const runDeps:RunDeps=Object.freeze({...watches.runDeps,instructionFiles:instructionGuard,instructionFs:snapshotFs,instructionMemoryDir:input.instructionMemoryDir,
      approvedInstructions,beforeInstructionEnd:async()=>{await drain();await deps.lock.withLease(owner.rootTodoId,lease=>governance.observePendingMutations(binding,lease));},...mainWorkspaceRunProfile(binding,facade.server)});
    assertMainWorkspaceLaunch(order,runDeps);assertOwner();
    const run:typeof executor.run=async(argv,options)=>{
      assertOwner();facts=undefined;files.invalidate();
      try{return await executor.run(argv,options);}finally{await refresh();}
    };
    return Object.freeze({binding,owner,startSha,baseline:publishedBaseline,frozen,runDeps,git:git.git,commitFinishGit,files:files.files,
      reviewCapability,policyAtHead:git.policyAtHead,run,readPlan,readLaunchPlan,planFileFacts,changeFacts,provenance,handoff,refresh,drain,
      dispose:()=>disposing??=(async()=>{await reviewer?.closeAndDrain();await drain('abort');disposed=true;facts=undefined;files.invalidate();})()});
  }catch(error){await facade?.abortAndDrain();handoff?.revoke();await handoff?.drain();files.invalidate();disposed=true;throw error;}
}

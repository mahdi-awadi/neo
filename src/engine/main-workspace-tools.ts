// Engine-owned W8 facade. All execution/governance producers are required injected services;
// none of the worker's JSON can select lineage, a command, a model or a filesystem root.
import { ACCEPTANCE_DESCRIPTION, ACCEPTANCE_TOOL } from "./acceptance-tool";
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type {WorkspaceOutputArtifacts} from './worker-tool-output';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { MAIN_WORKSPACE_SERVER, workspaceToolNames, type MainWorkspaceRunBinding } from './main-workspace-profile';
import type { MainWorkspace } from './main-workspace-types';
import type { WorkspaceOperationLease, WorkspaceOperationLock } from './main-workspace-resources';
import { WorkspaceFiles, workspaceRelativePath, descriptorExhaustion } from './main-workspace-file-access';
import type { WorkspaceGovernanceAction } from './main-workspace-governance';
import type { ManagedWorkspaceHandoff } from './main-workspace-handoff';
import { normalizeClaim } from './report-tool';
import { runCommand } from './run-command';
import { findSecret } from './secret-patterns';
import { readWorkspaceToolsCfg, type WorkspaceToolsCfg } from './parallel-cfg';

export interface WorkspaceToolBinding extends MainWorkspaceRunBinding {
  orderId: string;
  source: 'neo';
  /** Engine assigns implementer ownership; unavailable for caller JSON. Exact files only. */
  ownedPaths?: readonly string[];
}
export interface WorkspaceEditScan {
  path: string; sha256: string; status: 'complete' | 'incomplete'; blocking: boolean;
  findings: readonly unknown[]; missingParts: readonly string[];
}
export interface WorkspaceConsultInput { role: 'planner' | 'reviewer' | 'implementer'; brief: string; paths?: string[] }
export interface ExistingWorkspaceHandler {
  schema: z.ZodObject<z.ZodRawShape>;
  handler(input: unknown): Promise<unknown>;
}
export interface WorkspaceMutationEffect {
  path: string; expectedSha256: string | null; content: string;
  oldContent: string | null; newContent: string | null; oldBytes: number; newBytes: number;
  kind: 'create' | 'replace' | 'delete';
}
export interface WorkspaceMutationIntent {
  operation: 'replace' | 'delete' | 'rename'; effects: readonly WorkspaceMutationEffect[];
  partial: boolean;
}
/** Observer/audit metadata never carries source or destination contents. */
export interface WorkspaceMutationEvent {
  operation: WorkspaceMutationIntent['operation']; partial: boolean;
  effects: readonly Omit<WorkspaceMutationEffect,'content'|'oldContent'|'newContent'>[];
}
export type WorkspaceEditAuthorization = WorkspaceMutationEffect & {mutation: WorkspaceMutationIntent};
function mutationMetadata(intent: WorkspaceMutationIntent): WorkspaceMutationEvent {
  return {...intent,effects:intent.effects.map(({content: _content,oldContent: _oldContent,newContent: _newContent,...metadata})=>metadata)};
}
function scanMetadata(scan: WorkspaceEditScan): WorkspaceEditScan {
  return {path:scan.path,sha256:scan.sha256,status:scan.status,blocking:scan.blocking,findings:scan.findings,missingParts:scan.missingParts};
}
export interface MainWorkspaceToolsDeps {
  ledger: { mainWorkspaceForTodo(todoId: number): MainWorkspace | undefined };
  lock: WorkspaceOperationLock;
  limits: Pick<WorkspaceToolsCfg, 'maxFileBytes' | 'maxSearchHits'> & Partial<WorkspaceToolsCfg>;
  /** Uses existing instruction/protected-file/plan/size authorization and approval tracking.
   * Called with canonical policy identity and the private relative path, before every write. */
  authorizeEdit(binding: WorkspaceToolBinding, input: WorkspaceEditAuthorization, signal: AbortSignal): Promise<void>;
  /** Required at the composition root; optional for legacy facade tests/callers. */
  beforeAction?(binding: WorkspaceToolBinding, action: WorkspaceGovernanceAction, lease?: WorkspaceOperationLease): Promise<void>;
  /** Refresh under the supplied lease, returning a synchronous final policy fence. Never asks approval. */
  prepareMutationFence?(binding: WorkspaceToolBinding, intent: WorkspaceMutationIntent, lease: WorkspaceOperationLease): Promise<() => void>;
  afterCommit?(binding: WorkspaceToolBinding, lease?: WorkspaceOperationLease): Promise<void>;
  /** Same attempt shares security repair state with sealed helpers. */
  sharedBlockedEdits?: Set<string>;
  /** Successful byte effects only, including published destinations of partial renames.
   * Delete effects invalidate prior scan evidence; they never constitute a clean scan.
   * Trusted ephemeral governance input: never persist/log content or include it in tool replies. */
  onMutation?(binding: WorkspaceToolBinding, event: WorkspaceMutationIntent, lease?: WorkspaceOperationLease): Promise<void>;
  /** Reuses the trusted neutral snapshot scanner; callback must not acquire the workspace lock. */
  scanEdit(binding: WorkspaceToolBinding, input: {path: string; sha256: string; content: string}): Promise<WorkspaceEditScan>;
  /** Frozen engine policy IDs, never model-provided executable/argv/image/env. */
  checkIds: readonly string[];
  /** Composition root resolves the trusted rg CLI from its engine-controlled PATH. */
  searchBinary: string;
  runCheck(binding: WorkspaceToolBinding, checkId: string, lease: WorkspaceOperationLease): Promise<unknown>;
  /** Must verify the ENTIRE staged delta is a subset of requested paths (checks may pre-stage
   * files), enforce accepted protected-file/policy baselines, then run staged-tree security and
   * required hooks through the isolated executor using this lease. Missing gates refuse. */
  commit(binding: WorkspaceToolBinding, input: {message: string; paths: string[]}, lease: WorkspaceOperationLease): Promise<unknown>;
  /** Existing governed public fetch (approval, private/admin destinations and credential refusal). */
  fetch(binding: WorkspaceToolBinding, url: string, signal: AbortSignal): Promise<unknown>;
  /** Existing governed run seam: configured role model/effort, source/cause/budget lineage,
   * fresh sealed helper server and ownedPaths. Settle only after runner and tool calls drain. */
  runHelper(binding: WorkspaceToolBinding, input: WorkspaceConsultInput, signal: AbortSignal): Promise<unknown>;
  /** Required for lead construction. Reuses the attempt/session-bound managed writer;
   * accepting content never publishes a note or clears continuity. Helpers need no writer. */
  handoff?: Pick<ManagedWorkspaceHandoff, 'write'>;
  handlers: Record<'report' | 'cause' | 'ask_operator' | 'plan', ExistingWorkspaceHandler> & {
    /** ADR-0115 1.7: the done contract; registered only when given. */
    acceptance?: ExistingWorkspaceHandler;
  };
  /** Test seam for the existing bounded command runner. Production default is runCommand. */
  run?: typeof runCommand;
  /** Fault-injection seam for file-open exhaustion; never worker-controlled. */
  searchOpenFile?: (path: string, flags: number) => number;
}
const range = z.number().int().nonnegative();
/** Keep the advertised MCP schema an object: the SDK lists a top-level union as {}. */
function mutationSchema(relative: z.ZodString) {
return z.union([
    z.object({path:relative, expectedSha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),content:z.string()}).strict(),
    z.object({operation:z.literal('delete'),path:relative,expectedSha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
    z.object({operation:z.literal('rename'),path:relative,expectedSha256:z.string().regex(/^[a-f0-9]{64}$/),to:relative,expectedDestinationSha256:z.null()}).strict(),
  ]);
}
export function workspaceSchemas(limits: WorkspaceToolsCfg) {
const relative = z.string().min(1).max(limits.maxPathChars);
return {
  workspace_read: z.object({path: relative, offset: range.optional(), limit: range.positive().optional()}).strict(),
  workspace_search: z.object({pattern:z.string().min(1).max(limits.maxSearchPatternChars),paths:z.array(relative).min(1).max(limits.maxPaths).optional(),literal:z.boolean().optional()}).strict(),
  workspace_edit: z.object({path:relative,expectedSha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    content:z.string().optional(),operation:z.enum(['delete','rename']).optional(),to:relative.optional(),expectedDestinationSha256:z.null().optional(),
  }).strict().superRefine((input,ctx)=>{
    const result = mutationSchema(relative).safeParse(input);
    if (!result.success) ctx.addIssue({code:'custom',message:'Invalid replacement, delete or rename shape'});
  }),
  workspace_check: z.object({checkId:z.string().min(1).max(limits.maxCheckIdChars)}).strict(),
  workspace_commit: z.object({message:z.string().trim().min(1).max(limits.maxCommitMessageChars).refine(s=>!/[\x00-\x08\x0b-\x1f\x7f]/.test(s) && !s.startsWith('-')),paths:z.array(relative).min(1).max(limits.maxPaths)}).strict(),
  // Share the configured UTF-8 text resource ceiling without granting any project path authority.
  workspace_handoff: z.object({handle:z.string().uuid(),content:z.string().max(limits.maxFileBytes)
    .refine(content=>content.trim().length>0 && !content.includes('\0') && Buffer.byteLength(content,'utf8')<=limits.maxFileBytes,
      'Handoff content must be nonblank UTF-8 text within maxFileBytes')}).strict(),
  workspace_fetch: z.object({url:z.string().url().max(limits.maxUrlChars)}).strict(),
  workspace_consult: z.object({role:z.enum(['planner','reviewer','implementer']),
    brief:z.string().trim().min(1).max(limits.maxHelperBriefChars),
    paths:z.array(relative).min(1).max(limits.maxHelperPaths).optional()}).strict()
    .refine(input => input.role === 'implementer' ? input.paths !== undefined : input.paths === undefined,
      'Only implementers require owned paths'),
};
}
export type WorkspaceToolResult = {content: Array<{type:'text';text:string}>;isError?:boolean};
const reply = (value: unknown, isError = false): WorkspaceToolResult => ({ content:[{type:'text',text:JSON.stringify(value)}], ...(isError ? {isError:true} : {}) });

/** The writable facade and sealed verification facade share exactly these bounded descriptors/searches. */
export function createWorkspaceReads(binding: {path:string;projectFolder:string;ownedPaths?:readonly string[];outputArtifacts?:WorkspaceOutputArtifacts},
 deps: Pick<MainWorkspaceToolsDeps,'searchBinary'|'run'|'searchOpenFile'>, limits:WorkspaceToolsCfg,
 assertCurrent:()=>void, cancellation:AbortController) {
 const {maxFileBytes,maxSearchHits}=limits;
 if (!isAbsolute(deps.searchBinary) || resolve(deps.searchBinary) !== deps.searchBinary
   || [binding.path,binding.projectFolder].some(root=>deps.searchBinary===root||deps.searchBinary.startsWith(root+sep))) throw Error('Search requires an engine-owned binary');
 const files=new WorkspaceFiles(binding.path,maxFileBytes);
 const guardPath=(path:string)=>{workspaceRelativePath(path,limits.maxPathChars);if(binding.ownedPaths&&!binding.ownedPaths.includes(path))throw Error('Path outside helper ownership');};
 const currentAfter=async<T>(work:Promise<T>)=>{const value=await work;assertCurrent();return value;};
  async function search(raw: z.infer<ReturnType<typeof workspaceSchemas>['workspace_search']>) {
    const started = performance.now();
    const deadline = limits.searchTimeoutMs === 0 ? Infinity : started + limits.searchTimeoutMs;
    const checkpoint = () => {
      assertCurrent();
      if (cancellation.signal.aborted) throw new Error('Search cancelled');
      if (performance.now() >= deadline) throw new Error('Search time budget exhausted; narrow paths');
    };
    const fixed = [deps.searchBinary, '--no-config', '--no-ignore', '--json', '--color', 'never',
      '--hidden', '-I', '--max-count', String(maxSearchHits), '--max-filesize', String(maxFileBytes),
      ...(raw.literal ? ['--fixed-strings'] : []), '-e', raw.pattern, '--'];
    const argBytes = fixed.reduce((total, argument) => total + Buffer.byteLength(argument) + 1, 0);
    if (argBytes > limits.maxSearchArgBytes) throw new Error('Search argument budget exceeded');
    const selected = files.prepareSearch(raw.paths ?? (binding.ownedPaths ? [...binding.ownedPaths] : undefined), limits, checkpoint, argBytes);
    const hits: Array<{path:string;line:number;text:string}> = [];
    const omissions = {...selected.omissions};
    const omit = (reason: string) => { omissions[reason] = (omissions[reason] ?? 0) + 1; };
    let truncated = selected.truncated;
    selected.candidates.forEach(candidate => guardPath(candidate.path));
    const batchSize = Math.min(limits.maxOpenSearchFiles,limits.maxHostOpenSearchFiles);
    let batches = 0, totalArgBytes = 0, outputRemaining = limits.maxSearchOutputChars, unclassifiedFiles = 0;
    for (let index = 0; index < selected.candidates.length; index += batchSize) {
      checkpoint();
      if (batches === limits.maxSearchBatches) {truncated = true;omit('batch_budget');break;}
      if (outputRemaining === 0) {truncated = true;omit('output_budget');break;}
      const batch = files.openSearchBatch(selected.candidates.slice(index,index+batchSize),limits,deps.searchOpenFile);
      try {
        const batchArgBytes = argBytes + batch.candidates.reduce((total,candidate) => total + Buffer.byteLength(candidate.argument) + 1,0);
        if (totalArgBytes + batchArgBytes > limits.maxSearchArgBytes) {truncated = true;omit('argument_byte_budget');break;}
        totalArgBytes += batchArgBytes; batches++;
        const result = await currentAfter((deps.run ?? runCommand)([...fixed,...batch.candidates.map(candidate => candidate.argument)], {
          cwd:binding.path, replaceEnv:true, env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'},
          maxOutputChars:outputRemaining,
          timeoutMs:deadline === Infinity ? 0 : Math.max(1,Math.ceil(deadline-performance.now())),
          signal:cancellation.signal,
        }));
        if (cancellation.signal.aborted) throw new Error('Search cancelled');
        if (result.spawnError || (!result.timedOut && result.exit !== 0 && result.exit !== 1)) throw new Error('Trusted search unavailable or invalid Rust regex');
        if (result.timedOut) { truncated = true; omit('time_budget'); }
        const output = result.stdout.slice(0,outputRemaining);
        const capturedChars = result.stdout.length + result.stderr.length;
        if (result.truncated || capturedChars > outputRemaining) {truncated = true;omit('output_budget');}
        outputRemaining -= Math.min(outputRemaining,capturedChars);
        if (result.timedOut) break;
        checkpoint();
        const byArgument = new Map(batch.candidates.map(candidate => [candidate.argument,candidate]));
        const validated = new Map<string, boolean>();
        for (const candidate of batch.candidates) {
          checkpoint();
          if (candidate.explicit) {files.readSearchCandidate(candidate);validated.set(candidate.argument,true);}
        }
        for (const line of output.split('\n').filter(Boolean)) {
          checkpoint();
          let event;
          try {event = JSON.parse(line);}
          catch {if (result.truncated || result.timedOut || outputRemaining === 0) {truncated = true;break;} throw new Error('Invalid search output');}
          if (event.type !== 'match' && event.type !== 'end') continue;
          const candidate = byArgument.get(event.data?.path?.text);
          if (!candidate) throw new Error('Search output named an unvalidated file');
          if (event.type === 'end') {
            if (event.data?.binary_offset !== null && event.data?.binary_offset !== undefined) omit('binary_file');
            continue;
          }
          if (!validated.has(candidate.argument)) {
            try {files.readSearchCandidate(candidate);validated.set(candidate.argument,true);}
            catch (error) {if (descriptorExhaustion(error)) throw error;validated.set(candidate.argument,false);omit('unsupported_or_secret_content');}
          }
          if (!validated.get(candidate.argument)) continue;
          const text = event.data?.lines?.text, lineNumber = event.data?.line_number;
          if (typeof text !== 'string' || !Number.isSafeInteger(lineNumber) || findSecret(text)) {omit('unsupported_or_secret_match');continue;}
          if (hits.length === maxSearchHits) {truncated = true;omit('hit_budget');break;}
          hits.push({path:candidate.path,line:lineNumber,text});
          // rg's per-file max-count may hide subsequent matches, including in the final file.
          // Reaching the public cap is therefore conservatively incomplete, even at exact cap.
          if (hits.length === maxSearchHits) {truncated = true;omit('hit_budget');break;}
        }
        unclassifiedFiles += batch.candidates.length-validated.size;
        if (result.timedOut || result.truncated || hits.length === maxSearchHits) {
          if (index+batch.candidates.length < selected.candidates.length) {truncated = true;omit('remaining_batches');}
          break;
        }
      } finally {batch.close();}
    }
    assertCurrent();
    return {hits,truncated,omissions,visitedEntries:selected.visited,inputBytes:selected.inputBytes,
      batches,totalArgBytes,outputChars:limits.maxSearchOutputChars-outputRemaining,unclassifiedFiles,
      binaryPolicy:'Unclassified files include no-match text and binary content skipped by rg; omissions and truncation do not prove no matches.'};
  }

 return {search, async read(raw:{path:string;offset?:number;limit?:number}) {
  assertCurrent();const {path,offset,limit}=raw;
  if(path.startsWith('neo-output:')) {
   if(!/^neo-output:[0-9a-f-]{36}$/.test(path)||!binding.outputArtifacts?.has(path))throw Error('Unknown output reference');
   if(limit!==undefined&&limit>maxFileBytes)throw Error('Read limit exceeds maxFileBytes');
   return currentAfter(binding.outputArtifacts.read(path,{offset,limit:limit??maxFileBytes}));
  }
  guardPath(path);const value=files.read(path,offset,limit);assertCurrent();return value;
 }};
}

export function makeMainWorkspaceTools(inputBinding: WorkspaceToolBinding, deps: MainWorkspaceToolsDeps) {
  if (inputBinding.role === 'lead' && typeof deps.handoff?.write !== 'function') throw new Error('Lead workspace requires a managed handoff writer');
  const binding: WorkspaceToolBinding = Object.freeze({...inputBinding, env:Object.freeze({...inputBinding.env}),ownedPaths:inputBinding.ownedPaths ? Object.freeze([...inputBinding.ownedPaths]) : undefined});
  const allowed = new Set(workspaceToolNames(binding).map(s=>s.slice(`mcp__${MAIN_WORKSPACE_SERVER}__`.length)));
  const checkIds = new Set(deps.checkIds);
  const limits = readWorkspaceToolsCfg(deps.limits, message => { throw new Error(message); });
  const shapes = workspaceSchemas(limits);
  const {maxFileBytes,maxSearchHits} = limits;
  if (![maxFileBytes,maxSearchHits].every(n=>Number.isSafeInteger(n)&&n>0)) throw new Error('Invalid workspace tool limits');
  if (!isAbsolute(deps.searchBinary) || resolve(deps.searchBinary) !== deps.searchBinary
    || [binding.path,binding.projectFolder].some(root => deps.searchBinary === root || deps.searchBinary.startsWith(root + sep))) throw new Error('Search requires an engine-owned binary');
  const files = new WorkspaceFiles(binding.path,maxFileBytes);
  binding.ownedPaths?.forEach(path => workspaceRelativePath(path,limits.maxPathChars));
  if (binding.role === 'implementer' && !binding.ownedPaths?.length) throw new Error('Implementer requires explicit owned files');
  const pending = new Set<Promise<unknown>>();
  const calls = new Set<Promise<unknown>>();
  const blockedEdits = deps.sharedBlockedEdits ?? new Set<string>();
  const ownership = new Set<string>();
  const cancellation = new AbortController();
  let closed = false;
  function assertCurrent(): void {
    const row = deps.ledger.mainWorkspaceForTodo(binding.currentTodoId);
    if (closed || binding.source !== 'neo' || !binding.orderId || !row || row.rootTodoId !== binding.rootTodoId
      || row.currentTodoId !== binding.currentTodoId || row.generation !== binding.generation || row.orderId !== binding.orderId
      || row.path !== binding.path || row.projectFolder !== binding.projectFolder || row.branch !== binding.branch
      || row.baseSha !== binding.baseSha || row.state !== 'running') throw new Error('Stale or unauthorized workspace attempt');
  }
  const guardPath = (path: string, write = false) => {
    workspaceRelativePath(path,limits.maxPathChars);
    if (binding.role === 'implementer' && !binding.ownedPaths?.includes(path)) throw new Error('Path outside helper ownership');
    if (write && ownership.has(path)) throw new Error('Path belongs to an active helper');
  };
  const currentAfter = async <T>(work: Promise<T>): Promise<T> => {const result = await work; assertCurrent(); return result;};
  const reads=createWorkspaceReads(binding,deps,limits,assertCurrent,cancellation);

  type Edit = z.infer<ReturnType<typeof mutationSchema>>;
  const mutationPaths = (edit: Edit) => 'to' in edit ? [edit.path,edit.to] : [edit.path];
  function prepareMutation(edit: Edit): WorkspaceMutationIntent {
    mutationPaths(edit).forEach(path=>guardPath(path,true));
    const before = files.mutationSnapshot(edit.path);
    if ((before?.sha256 ?? null) !== edit.expectedSha256) throw new Error('File hash mismatch');
    const effect = (path:string, oldContent:string|null, newContent:string|null, expectedSha256:string|null): WorkspaceMutationEffect => ({
      path,oldContent,newContent,expectedSha256,content:newContent ?? '',
      oldBytes:oldContent === null ? 0 : Buffer.byteLength(oldContent),newBytes:newContent === null ? 0 : Buffer.byteLength(newContent),
      kind:newContent === null ? 'delete' : oldContent === null ? 'create' : 'replace',
    });
    if ('operation' in edit) {
      if (!before) throw new Error('Source file missing');
      if (edit.operation === 'delete') return {operation:'delete',partial:false,effects:[effect(edit.path,before.text,null,edit.expectedSha256)]};
      if (findSecret(before.text)) throw new Error('Secret content cannot be renamed');
      if (edit.path === edit.to || files.mutationSnapshot(edit.to)) throw new Error('Rename destination must be absent');
      return {operation:'rename',partial:false,effects:[effect(edit.path,before.text,null,edit.expectedSha256),effect(edit.to,null,before.text,null)]};
    }
    const bytes = Buffer.from(edit.content,'utf8');
    if (bytes.length > maxFileBytes || bytes.toString('utf8') !== edit.content || edit.content.includes('\0')) throw new Error('Unsupported content or maxFileBytes exceeded');
    return {operation:'replace',partial:false,effects:[effect(edit.path,before?.text ?? null,edit.content,edit.expectedSha256)]};
  }
  async function mutate(edit: Edit, authorized: WorkspaceMutationIntent, lease: WorkspaceOperationLease) {
    const prepareFence = async () => currentAfter(deps.prepareMutationFence?.(binding,authorized,lease) ?? Promise.resolve(()=>{}));
    const initialFence = await prepareFence();
    const fence = () => {assertCurrent();mutationPaths(edit).forEach(path=>guardPath(path,true));initialFence();};
    const actual = prepareMutation(edit);
    if (JSON.stringify(actual) !== JSON.stringify(authorized)) throw new Error('Mutation changed during approval');
    const notify = async (intent:WorkspaceMutationIntent) => {
      try {await currentAfter(deps.onMutation?.(binding,intent,lease) ?? Promise.resolve());return undefined;}
      catch (error) {return `Mutation observer incomplete: ${error instanceof Error ? error.message : 'unavailable'}`;}
    };
    if ('operation' in edit && edit.operation === 'delete') {
      fence();
      const changed = files.delete(edit.path,edit.expectedSha256);
      blockedEdits.delete(edit.path);
      return {...changed,mutation:mutationMetadata(actual),warning:[changed.warning,await notify(actual)].filter(Boolean).join('; ') || undefined};
    }
    if ('operation' in edit) {
      let security: WorkspaceEditScan | undefined;
      let sourceFence = initialFence;
      fence();
      const changed = await files.rename(edit.path,edit.expectedSha256,edit.to,async created=>{
        blockedEdits.add(edit.to);
        security = scanMetadata(await currentAfter(deps.scanEdit(binding,created)));
        mutationPaths(edit).forEach(path=>guardPath(path,true));
        if (security.path !== created.path || security.sha256 !== created.sha256 || files.fingerprint(edit.to) !== created.sha256) throw new Error('Edit security result does not match current bytes');
        if (!security.blocking) blockedEdits.delete(edit.to);
        if (security.status === 'complete' && !security.blocking) {
          sourceFence = await prepareFence();
          return true;
        }
        return false;
      },()=>{assertCurrent();mutationPaths(edit).forEach(path=>guardPath(path,true));sourceFence();});
      if (changed.deleted) blockedEdits.delete(edit.path);
      const mutation = {...actual,partial:changed.partial,effects:changed.deleted ? actual.effects : actual.effects.filter(effect=>effect.path === edit.to)};
      const observerWarning = await notify(mutation);
      return {...changed,mutation:mutationMetadata(mutation),security,blocked:security?.blocking ?? false,ok:!changed.partial,
        warning:[changed.warning,observerWarning].filter(Boolean).join('; ') || undefined};
    }
    fence();
    const changed = files.edit(edit.path,edit.expectedSha256,edit.content);
    blockedEdits.add(edit.path);
    const observerWarning = await notify(actual);
    const scanned = scanMetadata(await currentAfter(deps.scanEdit(binding,{...changed,content:edit.content})));
    guardPath(edit.path,true);
    if (scanned.path !== changed.path || scanned.sha256 !== changed.sha256 || files.fingerprint(edit.path) !== changed.sha256) throw new Error('Edit security result does not match current bytes');
    if (!scanned.blocking) blockedEdits.delete(edit.path);
    return {...changed,mutation:mutationMetadata(actual),blocked:scanned.blocking,security:scanned,
      warning:[changed.warning,scanned.status === 'incomplete' ? 'Security scan incomplete; this is not clean evidence' : undefined,observerWarning].filter(Boolean).join('; ') || undefined};
  }
  async function operation(name: string, raw: unknown): Promise<unknown> {
    assertCurrent();
    if (!allowed.has(name)) throw new Error('Tool not permitted for this workspace role');
    const schema = name in shapes ? shapes[name as keyof typeof shapes] : deps.handlers[name as keyof typeof deps.handlers]?.schema.strict();
    if (!schema) throw new Error('Unknown workspace tool');
    let parsed: unknown = schema.parse(raw);
    let reportAction: WorkspaceGovernanceAction | undefined;
    if (name === 'report' && (blockedEdits.size || deps.beforeAction)) {
      const normalized = normalizeClaim(parsed);
      if (!normalized.ok) throw new Error('Malformed report: ' + normalized.problems.join('; '));
      if (blockedEdits.size && !['blocked','failed','dropped','handback'].includes(normalized.claim.status)) throw new Error('Repair blocked security findings before reporting progress');
      parsed = normalized.claim;
      reportAction = {kind:'report',claim:normalized.claim};
    }
    const before = async(action:WorkspaceGovernanceAction,lease?:WorkspaceOperationLease) => {
      await currentAfter(deps.beforeAction?.(binding,action,lease) ?? Promise.resolve());
    };
    if (name === 'workspace_consult') {
      const request = parsed as WorkspaceConsultInput;
      await before({kind:'consult',role:request.role});
      request.paths?.forEach(p=>guardPath(p,true));
      if (request.paths && new Set(request.paths).size !== request.paths.length) throw new Error('Duplicate helper ownership');
      request.paths?.forEach(p=>ownership.add(p));
      // Register before invoking a runner, and hold no workspace mutex while awaiting a model.
      const helper = Promise.resolve().then(()=> {assertCurrent();return deps.runHelper(binding,request,cancellation.signal);});
      pending.add(helper);
      try { return await currentAfter(helper); }
      finally {pending.delete(helper);request.paths?.forEach(p=>ownership.delete(p));}
    }
    if (name === 'workspace_handoff') {
      const {handle,content} = parsed as z.infer<typeof shapes.workspace_handoff>;
      await currentAfter(deps.handoff!.write(handle,content));
      return {written:true};
    }
    if (name === 'workspace_fetch') {await before({kind:'fetch'});return currentAfter(deps.fetch(binding,(parsed as {url:string}).url,cancellation.signal));}
    const handler = name in deps.handlers ? deps.handlers[name as keyof typeof deps.handlers] : undefined;
    if (handler) {
      if (reportAction) await before(reportAction);
      else if (name !== 'report') await before({kind:name as 'cause'|'ask_operator'|'plan'|'acceptance'});
      return currentAfter(handler.handler(parsed));
    }
    let authorized: WorkspaceMutationIntent | undefined;
    if (name === 'workspace_edit') {
      authorized = await deps.lock.withLease(binding.rootTodoId,async()=>{assertCurrent();return prepareMutation(parsed as Edit);});
      for (const effect of authorized.effects) {
        await currentAfter(deps.authorizeEdit(binding,{...effect,mutation:authorized},cancellation.signal));
        if (cancellation.signal.aborted) throw new Error('Edit cancelled');
      }
    }
    return deps.lock.withLease(binding.rootTodoId,async lease=> {
      assertCurrent();
      switch(name) {
        case 'workspace_read': {
          await before({kind:'read'},lease);
          return reads.read(parsed as z.infer<typeof shapes.workspace_read>);
        }
        case 'workspace_search': await before({kind:'search'},lease);return reads.search(parsed as z.infer<typeof shapes.workspace_search>);
        case 'workspace_edit': {
          return mutate(parsed as Edit,authorized!,lease);
        }
        case 'workspace_check': {
          if (blockedEdits.size) throw new Error('Repair blocked security findings before checks or progress');
          const {checkId} = parsed as z.infer<typeof shapes.workspace_check>;
          if (!checkIds.has(checkId)) throw new Error('Check is absent from frozen policy');
          await before({kind:'check',checkId},lease);
          return {provisional:true,result:await currentAfter(deps.runCheck(binding,checkId,lease))};
        }
        case 'workspace_commit': {
          if (pending.size || blockedEdits.size) throw new Error('Commit waits for helpers and blocking security repairs');
          const commit = parsed as z.infer<typeof shapes.workspace_commit>;
          commit.paths.forEach(p=>{if (p.startsWith('-')) throw new Error('Commit paths cannot be flags');guardPath(p,true);files.validateCommitPath(p);});
          if (new Set(commit.paths).size !== commit.paths.length || findSecret(commit.message)) throw new Error('Invalid commit input');
          await before({kind:'commit',paths:commit.paths},lease);
          const result = await currentAfter(deps.commit(binding,commit,lease));
          // Only positive engine commit evidence establishes a boundary. An unavailable or
          // unsuccessful result must not mark a context checkpoint or resumed work productive.
          if (result && typeof result === 'object' && !('refused' in result)
            && !('ok' in result && result.ok === false) && !('committed' in result && result.committed === false)
            && (('committed' in result && result.committed === true)
              || ['sha','headSha','commitSha'].some(key => key in result && typeof (result as Record<string,unknown>)[key] === 'string'
                && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test((result as Record<string,string>)[key]!)))) {
            await currentAfter(deps.afterCommit?.(binding,lease) ?? Promise.resolve());
          }
          return result;
        }
        default: throw new Error('Unknown workspace operation');
      }
    });
  }
  async function invoke(name: string, raw: unknown): Promise<WorkspaceToolResult> {
    const call = operation(name,raw);
    calls.add(call);
    try { const value = await call;assertCurrent();return reply(value,!!value && typeof value === 'object' && (('blocked' in value && value.blocked === true) || ('ok' in value && value.ok === false))); }
    catch (error) { return reply({refused:error instanceof Error ? error.message : 'Workspace operation unavailable'},true); }
    finally {calls.delete(call);}
  }
  // Pass full strict Zod objects to the public MCP registration API. SDK tool(shape) would
  // reconstruct a stripping object and erase unknown authority fields before our handler saw them.
  const server = createSdkMcpServer({name:MAIN_WORKSPACE_SERVER,tools:[]});
  // An optional handler (acceptance) is registered only when the caller gave it.
  const tools = [...allowed].filter(name => name in shapes || deps.handlers[name as keyof typeof deps.handlers] !== undefined).map(name => {
    const schema = name in shapes ? shapes[name as keyof typeof shapes] : deps.handlers[name as keyof typeof deps.handlers]!.schema.strict();
    const description = name === 'workspace_read'
      ? 'Read owned UTF-8 text or a bound neo-output handle. offset and limit count UTF-16 characters, zero based; files must fit maxFileBytes.'
      : name === ACCEPTANCE_TOOL ? ACCEPTANCE_DESCRIPTION
      : `Governed ${name} for the bound private workspace. Unknown fields refuse.`;
    server.instance.registerTool(name,{description,inputSchema:schema},async(raw:unknown)=>invoke(name,raw));
    return {name,description,inputSchema:schema};
  });
  return {tools,server,invoke,
    async drain(){closed = true;await Promise.allSettled([...calls,...pending]);},
    async abortAndDrain(){closed = true;cancellation.abort();await Promise.allSettled([...calls,...pending]);},
  };
}

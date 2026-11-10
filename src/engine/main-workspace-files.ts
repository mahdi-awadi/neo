// Attempt-bound descriptor files and atomically published synchronous policy observations.
import { basename, join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { createEngineWorkspaceFiles, workspaceSha256, type WorkspaceFiles } from './main-workspace-file-access';
import { runUnderLease, type WorkspaceOperationLease, type WorkspaceOperationLock } from './main-workspace-resources';
import type { WorkspaceResourceAttempt } from './main-workspace-types';
import type { createMainWorkspaceGit } from './main-workspace-git';
import type { VerifyFiles } from './verify-files';
import { parseJunitCounts } from './reproduce';
import type { SnapshotFs, Listing } from './instruction-files';
import { measureRunChange, READ_MAX_BYTES, type GuardFiles } from './size-guard';
import type { RunBaseline } from './commit-finish';
import type { SizeRules } from './order-size';
import type { WorkspaceToolsCfg } from './parallel-cfg';

type GitFacts = Pick<ReturnType<typeof createMainWorkspaceGit>, 'resolveTree'|'registeredTrees'|'fileInventory'|'numstat'>;
export interface MainWorkspaceFilesDeps<Owner extends { rootTodoId: number } = WorkspaceResourceAttempt> {
  attempt: Owner; path: string; scratchRoot: string;
  lock: WorkspaceOperationLock; isCurrent(attempt: Owner): boolean; git: GitFacts;
  /** Exact engine-owned registrations, never tool input. */
  evidenceInboxes: readonly string[]; trustedOverlays: readonly string[];
  /** Explicit project-relative instruction folders from the engine instruction configuration. */
  instructionDirectories: readonly string[];
  /** Same configured cfg.names used by the instruction observer, including ignored root priorities. */
  instructionNames: readonly string[];
  maxFileBytes: number; gitMaxBytes: number; tools: WorkspaceToolsCfg;
}
export type LeasedVerifyFiles = { [K in keyof VerifyFiles]: (...args: [...Parameters<VerifyFiles[K]>, lease?: WorkspaceOperationLease]) => Promise<Awaited<ReturnType<VerifyFiles[K]>>> };
interface FileFact { readonly bytes?: Buffer; readonly size: number; readonly mtimeMs: number; readonly problem?: boolean; readonly complete?: boolean }
interface Facts { readonly files: ReadonlyMap<string, FileFact>; readonly inventory: readonly string[]; readonly tree: string }
const missing = (e:unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
export function createMainWorkspaceFiles<Owner extends { rootTodoId: number } = WorkspaceResourceAttempt>(deps: MainWorkspaceFilesDeps<Owner>) {
  const attempt = Object.freeze({...deps.attempt}), root = resolve(deps.path), scratch = resolve(deps.scratchRoot);
  const inboxes = new Set(deps.evidenceInboxes.map(exact)), overlays = new Set(deps.trustedOverlays.map(exact));
  const instructionNames=Object.freeze([...deps.instructionNames]), instructionDirectories=Object.freeze([...deps.instructionDirectories]);
  const descriptors = new Map<string,WorkspaceFiles>(); let facts: Facts | undefined;
  if (!Number.isSafeInteger(deps.gitMaxBytes) || deps.gitMaxBytes < 1) throw Error('Invalid fact byte limit');
  function exact(p:string) { if (!isAbsolute(p) || resolve(p)!==p) throw Error('Noncanonical registered file root'); return p; }
  function guard() { if (!deps.isCurrent(attempt)) { facts=undefined; throw Error('Stale private file attempt'); } }
  function confined(p:string) { if (p!==root && p!==scratch && !p.startsWith(scratch+'/') && !overlays.has(p) && !inboxes.has(p)) throw Error('Unregistered private file root'); }
  function descriptor(p:string) { confined(p); let fs=descriptors.get(p); if (!fs) {fs=createEngineWorkspaceFiles(p,deps.maxFileBytes);descriptors.set(p,fs);} return fs; }
  function tree(p:string) { guard(); exact(p); deps.git.resolveTree(p); return descriptor(p); }
  function inbox(p:string) { guard(); if (!inboxes.has(p)) throw Error('Unregistered evidence inbox'); return descriptor(p); }
  function overlay(p:string) { guard(); if (!overlays.has(p)) throw Error('Unregistered trusted overlay'); return descriptor(p); }
  function run<T>(lease:WorkspaceOperationLease|undefined, work:(lease:WorkspaceOperationLease)=>Promise<T>):Promise<T> {
    const body=async (l:WorkspaceOperationLease) => {guard();const value=await work(l);guard();return value;};
    return lease ? runUnderLease(deps.lock,attempt.rootTodoId,lease,()=>body(lease)) : deps.lock.withLease(attempt.rootTodoId,l=>runUnderLease(deps.lock,attempt.rootTodoId,l,()=>body(l)));
  }
  function walk(fs:WorkspaceFiles,policy=false) { return fs.walk(deps.tools.maxSearchEntries,deps.tools.maxPathChars,guard,'',policy?['.git','node_modules']:[]); }
  function remove(fs:WorkspaceFiles,p:string) { try { fs.removeEntry(p); } catch(e) {if (!missing(e)) throw e;} }
  function binary(fs:WorkspaceFiles,p:string,max:number) {return fs.readBytes(p,Math.min(max,deps.maxFileBytes));}
  const files:LeasedVerifyFiles = {
    restoreFrozenFiles: (p,policy,globs,lease) => run(lease,async()=>{
      facts=undefined; const fs=tree(p), changed:string[]=[], frozen=new Set(policy.files.map(f=>f.path));
      const patterns=globs.map(g=>new Bun.Glob(`**/${g}`));
      for (const item of walk(fs,true)) if (!item.directory && !frozen.has(item.path) && patterns.some(g=>g.match(item.path))) {fs.removeEntry(item.path);changed.push('-'+item.path);}
      for (const file of policy.files) { let previous:Buffer|undefined;try {previous=fs.readBytes(file.path);}catch(e){if(!missing(e))throw e;}
        if (!previous?.equals(Buffer.from(file.content))) {fs.writeBytes(file.path,Buffer.from(file.content));changed.push(file.path);} }
      return changed;
    }),
    writeContract: (p,path,text,lease)=>run(lease,async()=>{
      facts=undefined;
      if (!/^\.neo\/contracts\/[a-z0-9][a-z0-9._-]{0,61}\/(?:dev|staging|prod)-(?:base|contract)\.[a-z0-9]{1,10}$/.test(path)) throw Error('Invalid contract path');
      tree(p).writeBytes(path,Buffer.from(text));
    }),
    overlayHeldOut: (source,p,lease)=>run(lease,async()=>{
      facts=undefined; const from=overlay(source),to=tree(p); let total=0;
      const copies=walk(from).filter(f=>!f.directory).map(f=>{const bytes=from.readBytes(f.path);total+=bytes.length;if(total>deps.tools.maxSearchBytes) throw Error('Overlay byte limit exceeded');return {path:f.path,bytes};});
      for(const file of copies) {guard();to.writeBytes(file.path,file.bytes);}
    }),
    captureManifest: (p,max,lease)=>run(lease,async()=>{
      const fs=inbox(p);try{return {text:binary(fs,'captures.json',max).toString('utf8')};}catch(e){return {problem:`captures.json unavailable: ${e instanceof Error?e.message:'unavailable'}`};}
    }),
    captureFile: (p,path,max,lease)=>run(lease,async()=>{
      const fs=inbox(p);try {const bytes=binary(fs,path,max);return {bytes,sha256:workspaceSha256(bytes)};}catch(e){return {problem:`Capture unavailable: ${e instanceof Error?e.message:'unavailable'}`};}
    }),
    removeJunit: (file,lease)=>run(lease,async()=>{facts=undefined;const {fs,path}=junit(file);remove(fs,path);}),
    readJunit: (file,max,lease)=>run(lease,async()=>{const {fs,path}=junit(file);try{return parseJunitCounts(binary(fs,path,max).toString('utf8'))??'missing';}catch(e){if(missing(e))return 'missing';throw e;}}),
    removeInbox: (p,lease)=>run(lease,async()=>{
      facts=undefined;const fs=inbox(p),entries=walk(fs);
      for(const entry of entries.reverse()) {guard();fs.removeEntry(entry.path,entry.directory);}
      // Remove only the registered directory through its pinned parent. A raced insertion leaves ENOTEMPTY visible.
      const parent=descriptor(resolve(p,'..')); parent.removeEntry(relative(resolve(p,'..'),p),true); descriptors.delete(p);
    }),
    existingFiles: (p,paths,lease)=>run(lease,async()=>{const fs=tree(p),out:string[]=[];for(const path of paths){try{fs.fileMetadata(path);out.push(path);}catch(e){if(!missing(e))throw e;}}return out;}),
    captureFingerprint: (p,lease)=>run(lease,async()=>{
      if(p===undefined)return '';const fs=inbox(p),hash=createHash('sha256');let total=0;
      for(const file of walk(fs).filter(f=>!f.directory).sort((a,b)=>a.path.localeCompare(b.path))){const bytes=fs.readBytes(file.path);total+=bytes.length;if(total>deps.tools.maxSearchBytes)throw Error('Capture fingerprint incomplete');hash.update(JSON.stringify([file.path,workspaceSha256(bytes)]));}
      return hash.digest('hex');
    }),
  };
  function junit(file:string) {
    exact(file);const roots=[root,...deps.git.registeredTrees().filter(t=>t.state==='ready').map(t=>t.path)].sort((a,b)=>b.length-a.length);
    const p=roots.find(p=>file.startsWith(p+'/'));if(!p)throw Error('Unregistered JUnit tree');return {fs:tree(p),path:relative(p,file)};
  }
  function current():Facts {guard();if(!facts)throw Error('Fresh private file facts unavailable');tree(facts.tree);return facts;}
  const snapshotFs:SnapshotFs = {
    gitFiles(p) { const f=current();return p===f.tree ? [...f.inventory] as Listing : Object.assign([],{partial:true}); },
    read(p,max) { const f=current().files.get(p);if(f && (!f.bytes || f.problem || !f.complete))throw Error('Required private text unavailable');return f?.bytes && f.size<=max ? Buffer.from(f.bytes) : undefined; },
    stat(p) { const f=current().files.get(p);if(f?.problem)throw Error('Required private metadata unavailable');return f?{size:f.size,mtimeMs:f.mtimeMs}:undefined; },
    list(p,maxDepth,maxEntries=deps.tools.maxSearchEntries) { const f=current(),out:Listing=[];for(const path of f.files.keys())if(path.startsWith(p+'/') && relative(p,path).split('/').length<=maxDepth+1){if(out.length>=maxEntries){out.partial=true;break;}out.push(path);}return out; },
  };
  const guardFiles:GuardFiles = {exists:p=>current().files.has(p),read:(p,max)=>guardText(current().files.get(p),max)};
  function guardText(file:FileFact|undefined,max:number):string|undefined {
    if(!file)return undefined;
    if(file.problem || !file.bytes || (!file.complete && file.bytes.length<max))throw Error('Required private guard text unavailable');
    return file.bytes.subarray(0,max).toString('utf8');
  }
  async function refreshFacts(p=root,lease?:WorkspaceOperationLease):Promise<void> {
    // Invalidate before acquiring/waiting for a lease; no consumer can observe stale facts during refresh.
    facts=undefined;
    const refresh = async (l:WorkspaceOperationLease) => {
      await runUnderLease(deps.lock,attempt.rootTodoId,l,async()=>{guard();tree(p);});
      const inventory=await deps.git.fileInventory(p,'all',l);guard();
      await run(l,async()=>{
      const fs=tree(p);
      let bytes=0;const entries=new Map<string,FileFact>();
      // Ignored instruction directories are explicit; inventory alone omits them. Never scan ambient home/memory.
      const explicit:string[]=[];
      for(const dir of instructionDirectories) {
        try {explicit.push(...fs.walk(deps.tools.maxSearchEntries,deps.tools.maxPathChars,guard,dir).filter(f=>!f.directory).map(f=>f.path));}
        catch(e) {if(!missing(e))throw e;}
      }
      const paths=new Set([...instructionNames,...explicit,...inventory.filter(path=>instructionNames.includes(basename(path))),...inventory]);
      if(paths.size>deps.tools.maxSearchEntries)throw Error('Fact entry limit exceeded');
      for(const path of paths){
        guard();let metadata:{size:number;mtimeMs:number};
        try {metadata=fs.fileMetadata(path);} catch(e) {if(missing(e) && !inventory.includes(path) && !explicit.includes(path))continue;entries.set(join(p,path),Object.freeze({size:0,mtimeMs:0,problem:true}));continue;}
        let data:Buffer|undefined;
        const needed=Math.min(metadata.size,Math.max(deps.maxFileBytes,READ_MAX_BYTES));
        if(bytes+needed<=deps.tools.maxSearchBytes) {
          try {data=fs.readPrefix(path,Math.max(deps.maxFileBytes,READ_MAX_BYTES));bytes+=data.length;if(bytes>deps.tools.maxSearchBytes)throw Error('Fact byte cap');}
          catch {entries.set(join(p,path),Object.freeze({...metadata,problem:true}));continue;}
        }
        entries.set(join(p,path),Object.freeze({...metadata,complete:data?.length===metadata.size,...(data?{bytes:data}:{})}));
      }
      tree(p);guard();facts=Object.freeze({tree:p,files:entries,inventory:Object.freeze([...inventory])});
      });
    };
    if (lease) await refresh(lease); else await deps.lock.withLease(attempt.rootTodoId,refresh);
  }
  async function refreshMeasure(options:{startSha:string;baseline?:RunBaseline;rules:SizeRules},lease?:WorkspaceOperationLease) {
    facts=undefined;
    const refresh=async(l:WorkspaceOperationLease)=>{
      await refreshFacts(root,l);
      const diff=await deps.git.numstat(root,options.startSha,l);guard();
      const untracked=await deps.git.fileInventory(root,'untracked',l);guard();
      return run(l,async()=>{
        const snapshot=current();
        const snapshotGuardFiles:GuardFiles={exists:p=>{guard();return snapshot.files.has(p);},read:(p,max)=>{guard();const file=snapshot.files.get(p);return guardText(file,max);}};
        const measure=measureRunChange({folder:root,startSha:options.startSha,baseline:options.baseline,rules:options.rules,files:snapshotGuardFiles,
          git:(folder,args)=>{
            if(folder!==root)return undefined;
            if(JSON.stringify(args)===JSON.stringify(['rev-parse','--show-prefix']))return '';
            if(JSON.stringify(args)===JSON.stringify(['check-ignore','-q','.']))return undefined;
            if(JSON.stringify(args)===JSON.stringify(['diff','--numstat','--summary','-z','--relative',options.startSha]))return diff;
            if(JSON.stringify(args)===JSON.stringify(['ls-files','--others','--exclude-standard','-z']))return untracked.length?untracked.join('\0')+'\0':'';
            return undefined;
          }});
        if(!measure)throw Error('Complete private measure unavailable');
        return {measure,snapshotGuardFiles};
      });
    };
    try {return lease?await refresh(lease):await deps.lock.withLease(attempt.rootTodoId,refresh);} catch(e){facts=undefined;throw e;}
  }
  // Pin the existing private root immediately, before any project operation can replace it.
  descriptor(root); descriptor(scratch);
  return {files,refreshFacts,refreshMeasure,snapshotFs,guardFiles,planReader:{exists:guardFiles.exists,read:(p:string)=>snapshotFs.read(p,deps.maxFileBytes)?.toString('utf8')},planFileFacts:guardFiles,
    invalidate:()=>{facts=undefined;}};
}

// Shared durable owned-storage primitives. Never opens a private Git repository on the host.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, opendir, link, unlink, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommand, type RunCommandResult } from "./run-command";
import { DEFAULT_WORKSPACE_TOOLS_CFG } from "./parallel-cfg";
import type { MainCheckoutDurabilityEvent } from "./main-checkout";
export const isSha = (value: string): boolean => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export function within(root: string, path: string): boolean { const part=relative(root,path); return part==="" || (!isAbsolute(part) && part!==".." && !part.startsWith(`..${sep}`)); }
export function absolute(path: string): boolean { return isAbsolute(path) && resolve(path)===path && !/[\0\r\n,]/.test(path); }
export async function exists(path:string):Promise<boolean> {try {await lstat(path);return true;}catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return false;throw e;}}
export async function directory(path:string):Promise<void> {const info=await lstat(path);if(!info.isDirectory() || info.isSymbolicLink() || await realpath(path)!==path || info.uid!==process.getuid?.() || (info.mode&0o022)!==0)throw Error("unowned workspace directory");}
export async function empty(path:string):Promise<boolean> {const handle=await opendir(path);try{return await handle.read()===null;}finally{await handle.close();}}
export async function ordinaryFile(path:string,limit:number):Promise<void> {const info=await lstat(path);if(!info.isFile() || info.isSymbolicLink() || info.nlink!==1 || info.uid!==process.getuid?.() || info.size>limit || (info.mode&0o022)!==0 || await realpath(path)!==path)throw Error("unowned workspace file");}
export function makeMainCheckoutStorage(options: {ownedRoot:string}, deps: {onDurabilityEvent?(event:MainCheckoutDurabilityEvent):void|Promise<void>}={}) {
  const durableDirectories = new Set<string>();
  const event = async (kind: MainCheckoutDurabilityEvent["kind"], phase: "before" | "after", path: string, target?: string): Promise<void> => {
    await deps.onDurabilityEvent?.({ kind, phase, path, ...(target === undefined ? {} : { target }) });
  };
  async function syncDirectory(path: string, target?: string): Promise<void> {
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isDirectory()) throw new Error("durability parent is not a directory");
      await event("directory_sync", "before", path, target);
      await handle.sync();
      await event("directory_sync", "after", path, target);
    } finally { await handle.close(); }
  }
  async function syncFile(handle: FileHandle, path: string, target: string): Promise<void> {
    await event("file_sync", "before", path, target);
    await handle.sync();
    await event("file_sync", "after", path, target);
  }
  async function existingAncestor(path: string): Promise<void> {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path
      || (info.uid !== 0 && info.uid !== process.getuid?.())
      || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) throw new Error("untrusted workspace ancestor");
  }
  async function ensureDirectory(path: string): Promise<void> {
    if (!within(options.ownedRoot, path)) { await existingAncestor(path); return; }
    if (durableDirectories.has(path)) { await directory(path); return; }
    const parent = dirname(path);
    await ensureDirectory(parent);
    if (!await exists(path)) {
      await event("directory_create", "before", path);
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      await event("directory_create", "after", path);
    }
    await directory(path);
    // Existing directories may be from an interrupted creation; sync both the directory and
    // the parent entry before a persisted control file can depend on this ancestry.
    await syncDirectory(path); await syncDirectory(parent);
    durableDirectories.add(path);
  }
  async function unlinkTemporary(path: string): Promise<void> {
    try { await unlink(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  async function recoverPublicationAliases(target: string): Promise<void> {
    const info = await lstat(target);
    if (info.nlink === 1) return;
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.nlink < 1) throw new Error("unowned publication alias");
    const parent = dirname(target), prefix = `${basename(target)}.publish-`, aliases: string[] = [];
    const entries = await opendir(parent);
    try {
      for await (const entry of entries) {
        if (!entry.name.startsWith(prefix) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(entry.name.slice(prefix.length))) continue;
        const path = join(parent, entry.name);
        let alias;
        try { alias = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        if (alias.dev === info.dev && alias.ino === info.ino && alias.isFile() && !alias.isSymbolicLink() && alias.uid === info.uid) aliases.push(path);
      }
    } finally { try { await entries.close(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ERR_DIR_CLOSED") throw error; } }
    if (aliases.length !== info.nlink - 1) throw new Error("unknown publication hardlink");
    for (const path of aliases) await unlinkTemporary(path);
  }
  /** One publication protocol for ownership, frozen bundles and retirement intent. No overwrite,
   * no best-effort sync: callers cannot journal/import/delete until this promise succeeds. */
  async function publishDurableExclusive(target: string, input: {
    allowCreate: boolean; limit: number; write(handle: FileHandle): Promise<void>; validate(path: string): Promise<void>;
  }): Promise<void> {
    const parent = dirname(target);
    await ensureDirectory(parent);
    async function syncExisting(): Promise<void> {
      await recoverPublicationAliases(target);
      await ordinaryFile(target, input.limit); await input.validate(target);
      const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await syncFile(handle, target, target); } finally { await handle.close(); }
      await syncDirectory(parent, target);
    }
    if (await exists(target)) { await syncExisting(); return; }
    if (!input.allowCreate) throw new Error("durable publication missing");
    const temporary = `${target}.publish-${randomUUID()}.tmp`;
    let handle: FileHandle | undefined;
    try {
      handle = await open(temporary, "wx", 0o600);
      await input.write(handle); await ordinaryFile(temporary, input.limit); await input.validate(temporary);
      await syncFile(handle, temporary, target); await handle.close(); handle = undefined;
      await event("publish", "before", temporary, target);
      try { await link(temporary, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await unlinkTemporary(temporary); await syncExisting(); return;
      }
      await event("publish", "after", target, target);
      await unlinkTemporary(temporary);
      await syncDirectory(parent, target);
    } finally { await handle?.close(); await unlinkTemporary(temporary); }
  }
  async function publishJson(target: string, contents: string, allowCreate: boolean): Promise<void> {
    const expected = Buffer.from(contents);
    await publishDurableExclusive(target, { allowCreate, limit: expected.length,
      write: handle => handle.writeFile(expected),
      async validate(path) { if (!(await readFile(path)).equals(expected)) throw new Error("durable record content mismatch"); } });
  }
  async function freezeBundle(source: string, target: string, limit:number): Promise<void> {
    await ordinaryFile(source, limit);
    const from = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await from.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("invalid exported bundle");
      await publishDurableExclusive(target, { allowCreate: true, limit: limit,
        validate: async () => {},
        async write(handle) {
          const buffer = Buffer.alloc(Math.min(65536, limit));
          let copied = 0;
          for (;;) {
            const read = await from.read(buffer, 0, buffer.length, null); if (!read.bytesRead) break;
            copied += read.bytesRead; if (copied > limit) throw new Error("exported bundle too large");
            await handle.writeFile(buffer.subarray(0, read.bytesRead));
          }
          if (copied !== info.size) throw new Error("exported bundle changed");
        },
      });
    } finally { await from.close(); }
  }
  // Only trusted positive removal calls this. A later owned generation must recreate and sync
  // its path, rather than trusting a cached durability fact for an inode that was deleted.
  function forgetDirectory(path:string):void {
    for(const saved of durableDirectories) if(within(path,saved))durableDirectories.delete(saved);
  }
  return {ensureDirectory,publishDurableExclusive,publishJson,syncDirectory,freezeBundle,forgetDirectory};
}
export interface CanonicalStorageScanLimits { maxObjectEntries?:number; controlTimeoutMs:number; maxMetadataBytes:number; maxPathBytes:number }
export interface CanonicalConfigParser { gitBinary:string; neutralCwd:string; gitHome:string; run?:typeof runCommand }
function scanBudget(limits:CanonicalStorageScanLimits) {
  const count=limits.maxObjectEntries??DEFAULT_WORKSPACE_TOOLS_CFG.maxSearchEntries;
  if(!Number.isSafeInteger(count)||count<1 || !Number.isSafeInteger(limits.maxMetadataBytes)||limits.maxMetadataBytes<1 || !Number.isSafeInteger(limits.maxPathBytes)||limits.maxPathBytes<1 || !Number.isSafeInteger(limits.controlTimeoutMs)||limits.controlTimeoutMs<0)throw Error("invalid canonical storage scan limits");
  const started=performance.now();let entries=0,pathBytes=0;
  return (entry=false,bytes=0)=>{if(entry && ++entries>count)throw Error("canonical metadata entry limit");pathBytes+=bytes;if(pathBytes>limits.maxPathBytes)throw Error("canonical metadata path byte limit");if(limits.controlTimeoutMs>0 && performance.now()-started>=limits.controlTimeoutMs)throw Error("canonical storage scan deadline");};
}
/** Resolve ordinary and linked canonical repositories without invoking Git on an unproved gitdir. */
export async function preflightCanonicalRepository(projectFolder:string,ownedRoot:string,limits:CanonicalStorageScanLimits,parser:CanonicalConfigParser):Promise<{gitDir:string;commonDir:string;objects:string;revalidate():Promise<void>}> {
  const check=scanBudget(limits),markers=new Map<string,{text:string;info:Awaited<ReturnType<typeof lstat>>}>();
  const outside=async(path:string)=>{check();if(!absolute(path)||within(ownedRoot,path))throw Error("private canonical metadata refused");const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink()||await realpath(path)!==path)throw Error("canonical metadata directory alias");check();};
  const pointer=async(path:string)=>{
    check();await ordinaryFile(path,limits.maxMetadataBytes);
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before=await handle.stat();if(!before.isFile()||before.nlink!==1||before.size>limits.maxMetadataBytes)throw Error("canonical metadata marker alias");
      const bytes=Buffer.alloc(limits.maxMetadataBytes+1);let length=0;
      while(length<bytes.length){check();const read=await handle.read(bytes,length,bytes.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
      const after=await handle.stat(),current=await lstat(path);
      if(length>limits.maxMetadataBytes||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||length!==before.size||after.nlink!==1||current.nlink!==1||current.dev!==before.dev||current.ino!==before.ino||current.isSymbolicLink())throw Error("canonical metadata marker changed");
      const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,length)),proved=markers.get(path);
      if(proved && (text!==proved.text||before.dev!==proved.info.dev||before.ino!==proved.info.ino||before.size!==proved.info.size||before.mtimeMs!==proved.info.mtimeMs||before.ctimeMs!==proved.info.ctimeMs))throw Error("canonical metadata marker changed during proof");
      markers.set(path,{text,info:before});return text;
    } finally {await handle.close();}
  };
  await outside(projectFolder);
  const marker=join(projectFolder,".git"),info=await lstat(marker);let gitDir=marker;
  if(info.isSymbolicLink())throw Error("canonical gitdir alias");
  if(info.isFile()) {
    const text=await pointer(marker),match=/^gitdir: ([^\0\r\n]+)\n?$/.exec(text);if(!match)throw Error("invalid canonical gitdir marker");
    gitDir=resolve(projectFolder,match[1]!);
  } else if(!info.isDirectory())throw Error("invalid canonical Git metadata");
  await outside(gitDir);let commonDir=gitDir;
  const common=join(gitDir,"commondir");if(await exists(common)){
    const text=await pointer(common),match=/^([^\0\r\n]+)\n?$/.exec(text);if(!match)throw Error("invalid canonical common-dir marker");commonDir=resolve(gitDir,match[1]!);await outside(commonDir);
  }
  // Git can read refs, packed-refs, config and worktree metadata during repository setup.
  // Prove the whole metadata tree before invoking even a ref-only canonical command.
  const roots=within(commonDir,gitDir)?[commonDir]:[commonDir,gitDir];
  const revalidations: (()=>Promise<void>)[]=[];
  for(const root of roots)revalidations.push(await preflightCanonicalMetadata(root,ownedRoot,check));
  for(const path of new Set([join(commonDir,"config"),join(gitDir,"config"),join(gitDir,"config.worktree"),join(commonDir,"config.worktree")])){
    if(!await exists(path))continue;
    await ordinaryFile(path,limits.maxMetadataBytes);
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before=await handle.stat();if(!before.isFile()||before.nlink!==1||before.size>limits.maxMetadataBytes)throw Error("canonical config alias or byte limit");
      if(!absolute(parser.gitBinary)||!absolute(parser.neutralCwd)||!absolute(parser.gitHome)||within(projectFolder,parser.neutralCwd)||await realpath(parser.neutralCwd)!==parser.neutralCwd||await exists(join(parser.neutralCwd,".git")))throw Error("unproved neutral config parser");
      // The existing descriptor foundation uses /proc: this child reads the proved inode,
      // never a raced path. --no-includes makes Git a data-only syntax/key parser here.
      const parsed=await (parser.run??runCommand)([parser.gitBinary,"--no-optional-locks","config","--file",`/proc/${process.pid}/fd/${handle.fd}`,"--no-includes","--null","--name-only","--get-regexp","^(include|includeif)\\..*path$"],{
        cwd:parser.neutralCwd,replaceEnv:true,timeoutMs:limits.controlTimeoutMs,maxOutputChars:limits.maxMetadataBytes,
        env:{PATH:dirname(parser.gitBinary),HOME:parser.gitHome,LANG:"C",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",GIT_CONFIG_COUNT:"0",GIT_CEILING_DIRECTORIES:parser.neutralCwd,GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1"}});
      const after=await handle.stat(),current=await lstat(path);
      if(after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||after.nlink!==1||current.dev!==before.dev||current.ino!==before.ino||current.isSymbolicLink())throw Error("canonical config changed during proof");
      if(parsed.spawnError||parsed.truncated||parsed.timedOut||parsed.exit!==1)throw Error(parsed.exit===0?"canonical repository config includes refused":"canonical repository config proof unavailable");
    } finally {await handle.close();}
  }
  const revalidate=async()=>{for(const path of markers.keys())await pointer(path);await outside(gitDir);await outside(commonDir);for(const proof of revalidations)await proof();};
  await revalidate();
  return {gitDir,commonDir,objects:join(commonDir,"objects"),revalidate};
}
async function preflightCanonicalMetadata(objects:string,ownedRoot:string,check:ReturnType<typeof scanBudget>):Promise<()=>Promise<void>> {
  const proved=new Map<string,Awaited<ReturnType<typeof lstat>>>();
  const validate=async(path:string)=>{
    check();if(!absolute(path)||within(ownedRoot,path))throw Error("private canonical object source refused");
    const info=await lstat(path);if(info.isSymbolicLink()||(!info.isDirectory()&&(!info.isFile()||info.nlink!==1)))throw Error("canonical object storage alias");
    if(await realpath(path)!==path)throw Error("canonical object storage alias");
    const before=proved.get(path);if(before && (before.dev!==info.dev||before.ino!==info.ino||before.size!==info.size||before.mtimeMs!==info.mtimeMs||before.ctimeMs!==info.ctimeMs))throw Error("canonical metadata changed during proof");
    proved.set(path,info);check();return info;
  };
  const root=await validate(objects);if(!root.isDirectory())throw Error("invalid canonical object source");
  const queue=[objects];
  for(let cursor=0;cursor<queue.length;cursor++){
    const path=queue[cursor]!;await validate(path);const entries=await opendir(path);
    try {for await(const entry of entries){
      const child=join(path,entry.name),part=relative(objects,child);check(true,Buffer.byteLength(part)+1);
      if(part==="objects/info/alternates"||part==="objects/info/http-alternates"||part.endsWith("/objects/info/alternates")||part.endsWith("/objects/info/http-alternates"))throw Error("canonical object alternates refused");
      if((await validate(child)).isDirectory())queue.push(child);
    }} finally {try{await entries.close();}catch(error){if((error as NodeJS.ErrnoException).code!=="ERR_DIR_CLOSED")throw error;}}
  }
  return async()=>{for(const path of proved.keys())await validate(path);const current=await validate(objects);if(current.dev!==root.dev||current.ino!==root.ino)throw Error("canonical object root changed");};
}
export async function exportPinnedCanonicalSource(input: { projectFolder:string; revision:string; control:string; engineRoot:string; template:string; maxBundleBytes:number; baseRevision?:string; maxObjectEntries?:number; controlTimeoutMs:number; maxMetadataBytes:number; gitBinary:string; neutralCwd:string; gitHome:string; run?:typeof runCommand; neutralDirectory?(path:string,active:boolean):void }, target:string, checkedGit:(folder:string,args:string[])=>Promise<string>):Promise<void> {
  const {projectFolder,revision,control,engineRoot,template,maxBundleBytes}=input;
  if(!absolute(projectFolder) || !isSha(revision))throw Error("invalid pinned source");
    const {objects,revalidate}=await preflightCanonicalRepository(projectFolder,engineRoot,{...input,maxPathBytes:maxBundleBytes},input);
    if(input.baseRevision && !isSha(input.baseRevision))throw Error("invalid pinned baseline");
    const exporter = await mkdtemp(join(control, "source-export-"));
    try {
      input.neutralDirectory?.(exporter,true);
      await checkedGit(exporter, ["init", "--bare", `--template=${template}`, ...(revision.length === 64 ? ["--object-format=sha256"] : [])]);
      // The sole alternate is engine-authored after the canonical store was proved alias-free.
      await writeFile(join(exporter, "objects", "info", "alternates"), `${objects}\n`, { flag: "wx", mode: 0o600 });
      await revalidate();
      await checkedGit(exporter, ["cat-file", "-e", `${revision}^{commit}`]);
      if(input.baseRevision)await checkedGit(exporter,["merge-base","--is-ancestor",input.baseRevision,revision]);
      await checkedGit(exporter, ["update-ref", "refs/heads/engine-source", revision]);
      await checkedGit(exporter, ["symbolic-ref", "HEAD", "refs/heads/engine-source"]);
      await checkedGit(exporter, ["bundle", "create", target, "HEAD"]);
      await ordinaryFile(target, maxBundleBytes);
      if (await checkedGit(exporter, ["bundle", "list-heads", target]) !== `${revision} HEAD`) throw new Error("source bundle identity changed");
    } finally {try{await rm(exporter, { recursive: true });}finally{input.neutralDirectory?.(exporter,false);}}
}

/** Allocate within a proven engine storage parent and retain exact cleanup authority. */
export async function allocateNeutralSdkDirectory(parent:string,prefix:string) {
 if(!absolute(parent)||!/^[-a-zA-Z0-9_]+$/.test(prefix))throw Error('invalid neutral SDK allocation');
 await directory(parent);const parentIdentity=await lstat(parent);
 const assertParent=async()=>{await directory(parent);const now=await lstat(parent);if(now.dev!==parentIdentity.dev||now.ino!==parentIdentity.ino)throw Error('neutral SDK parent replaced');};
 const path=await mkdtemp(join(parent,prefix));const identity=await lstat(path);let removed=false;
 const assertCurrent=async()=>{await assertParent();await directory(path);const now=await lstat(path);if(now.dev!==identity.dev||now.ino!==identity.ino)throw Error('neutral SDK directory replaced');};
 try{await assertCurrent();if(!await empty(path))throw Error('neutral SDK directory not empty');}catch(error){throw error;}
 return {path,assertCurrent,async cleanup(){if(removed)return;await assertCurrent();await rm(path,{recursive:true});await assertParent();removed=true;}};
}

// Descriptor-anchored private checkout files. Callers hold the shared workspace operation lock.
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync, realpathSync, renameSync, unlinkSync, writeFileSync, fchmodSync, mkdirSync, statSync, readSync, rmdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { isSecretName } from '../../tools/security/guard';
import { findSecret } from './secret-patterns';
import { DEFAULT_WORKSPACE_TOOLS_CFG, type WorkspaceToolsCfg } from './parallel-cfg';

export const workspaceSha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
export function workspaceRelativePath(path: string, maxChars = DEFAULT_WORKSPACE_TOOLS_CFG.maxPathChars): string {
  const parts = path.split('/');
  if (!path || path.length > maxChars || isAbsolute(path) || path.includes('\\') || /[\x00-\x1f\x7f]/.test(path)
    || parts.some(p => !p || p === '.' || p === '..' || /^\.git(?:$|[^a-z])/i.test(p) || p === '.neo' || p.startsWith('.neo-edit-') || p === '.ssh' || isSecretName(p))) throw new Error('Unsupported or protected workspace path');
  return path;
}
function owned(stat: ReturnType<typeof fstatSync>, directory: boolean): void {
  if (stat.uid !== process.getuid?.() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe workspace file ownership or alias');
}
const engineAccess = Symbol("engine descriptor access");
export class WorkspaceFiles {
  private readonly identity: ReturnType<typeof fstatSync>;
  constructor(readonly root: string, readonly maxFileBytes: number, private readonly capability?: symbol) {
    if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new Error('Invalid workspace file binding');
    owned(lstatSync(root), true);
    this.identity = lstatSync(root);
  }
  /** The explicit lifetime also works across awaited scanners; a sync callback finally cannot. */
  private anchor(path: string, create = false) {
    const validated = this.capability === engineAccess ? engineRelativePath(path) : workspaceRelativePath(path);
    const parts = validated.split('/');
    if (realpathSync(this.root) !== this.root) throw new Error("Workspace ancestor changed");
    let fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      owned(fstatSync(fd), true);
      const rootStat = fstatSync(fd);
      if (rootStat.dev !== this.identity.dev || rootStat.ino !== this.identity.ino) throw new Error("Workspace root changed");
      for (const part of parts.slice(0, -1)) {
        const child = `/proc/self/fd/${fd}/${part}`;
        let next: number;
        try { next = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
        catch (error) {
          if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          try { mkdirSync(child, 0o700); fsyncSync(fd); }
          catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; }
          next = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        }
        closeSync(fd); fd = next; owned(fstatSync(fd), true);
      }
      const stat = fstatSync(fd), base = `/proc/self/fd/${fd}`, name = parts.at(-1)!;
      return {base, name, sync:()=>fsyncSync(fd), close:()=>closeSync(fd), verify:()=>{
        this.parent(path, other => {
          const current = statSync(other);
          if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Workspace ancestor changed');
        });
      }};
    } catch (error) {closeSync(fd);throw error;}
  }
  private parent<T>(path: string, work: (base: string, name: string) => T): T {
    const anchor = this.anchor(path);
    try {return work(anchor.base, anchor.name);} finally {anchor.close();}
  }
  private bytes(path: string): { text: string; sha256: string; mode: number } {
    return this.parent(path, (base, name) => {
      const fd = openSync(join(base, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd); owned(stat, false);
        if (stat.size > this.maxFileBytes) throw new Error('File exceeds maxFileBytes');
        const bytes = readBoundedDescriptor(fd, this.maxFileBytes);
        if (bytes.length > this.maxFileBytes) throw new Error('File exceeds maxFileBytes');
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (text.includes('\0')) throw new Error('Binary content unsupported');
        return { text, sha256: workspaceSha256(bytes), mode: stat.mode & 0o777 };
      } finally { closeSync(fd); }
    });
  }
  /** Engine-only binary access shares the same descriptor and identity fence. */
  fileMetadata(path:string): {size:number;mtimeMs:number} {
    if (this.capability !== engineAccess) throw new Error('Engine file capability required');
    const anchor=this.anchor(path);
    try {anchor.verify();const fd=openSync(join(anchor.base,anchor.name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {const stat=fstatSync(fd);owned(stat,false);anchor.verify();const current=lstatSync(join(anchor.base,anchor.name));owned(current,false);if(!sameSearchFile(stat,current))throw new Error('File changed during inspection');return {size:stat.size,mtimeMs:stat.mtimeMs};}finally{closeSync(fd);}
    }finally{anchor.close();}
  }
  readBytes(path: string, maxBytes = this.maxFileBytes): Buffer {
    if (maxBytes > this.maxFileBytes) throw new Error('Invalid byte limit');
    return this.readEngineBytes(path,maxBytes,false);
  }
  /** Inspect one allowlisted directory without traversing its contents. */
  hasDirectory(path: string): boolean {
    if (this.capability !== engineAccess) throw new Error('Engine file capability required');
    try { return this.parent(path + '/placeholder', () => true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  /** Wizard revision detection reads only HEAD, a validated local ref, and packed refs. */
  gitMetadata(path: string, maxBytes: number): Buffer {
    const localRef = path.startsWith('refs/heads/') && path.length <= 250 &&
      path.split('/').every(part => /^[A-Za-z0-9._-]{1,250}$/.test(part) && !part.startsWith('.') && !part.endsWith('.lock'));
    if (this.capability !== engineAccess || (path !== 'HEAD' && path !== 'packed-refs' && !localRef))
      throw new Error('Invalid git metadata path');
    const git = new WorkspaceFiles(join(this.root, ".git"), this.maxFileBytes, engineAccess);
    return git.readEngineBytes(path, maxBytes, false);
  }
  /** Immutable guard observations preserve the established bounded-prefix semantics. */
  readPrefix(path:string,maxBytes:number):Buffer { return this.readEngineBytes(path,maxBytes,true); }
  private readEngineBytes(path: string, maxBytes:number, prefix:boolean): Buffer {
    if (this.capability !== engineAccess) throw new Error('Engine file capability required');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid byte limit');
    const anchor = this.anchor(path);
    try {
      anchor.verify();
      const fd = openSync(join(anchor.base, anchor.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = fstatSync(fd); owned(before, false);
        const bytes = prefix ? readPrefixDescriptor(fd,maxBytes) : readBoundedDescriptor(fd, maxBytes);
        const after = fstatSync(fd); owned(after, false);
        if (!sameSearchFile(before, after)) throw new Error('File changed during read');
        anchor.verify();
        const current = lstatSync(join(anchor.base, anchor.name));
        if (!sameSearchFile(after, current)) throw new Error('File changed during read');
        return bytes;
      } finally { closeSync(fd); }
    } finally { anchor.close(); }
  }
  writeBytes(path: string, bytes: Buffer): void {
    if (this.capability !== engineAccess || bytes.length > this.maxFileBytes) throw new Error('Invalid engine write');
    const anchor = this.anchor(path, true);
    try {
      anchor.verify();
      try { const st = lstatSync(join(anchor.base, anchor.name)); owned(st, false); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      const temp = join(anchor.base, `.neo-edit-${randomUUID()}`);
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      try { anchor.verify(); renameSync(temp, join(anchor.base, anchor.name)); anchor.sync(); }
      finally { try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
    } finally { anchor.close(); }
  }
  removeEntry(path: string, directory = false): void {
    if (this.capability !== engineAccess) throw new Error('Engine file capability required');
    const anchor = this.anchor(path);
    try { anchor.verify(); owned(lstatSync(join(anchor.base, anchor.name)), directory);
      if (directory) rmdirSync(join(anchor.base, anchor.name)); else unlinkSync(join(anchor.base, anchor.name));
      anchor.sync();
    } finally { anchor.close(); }
  }
  /** Complete bounded walk, including ignored policy files; unsupported entries fail closed. */
  walk(maxEntries: number, maxDepth: number, checkpoint: () => void, prefix = '', excludedDirectories: readonly string[] = []): {path:string; directory:boolean}[] {
    if (this.capability !== engineAccess || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new Error('Invalid walk limits');
    const out: {path:string;directory:boolean}[] = [];
    const visit = (path:string, depth:number) => {
      checkpoint();
      const anchor = this.anchor(path ? `${path}/placeholder` : 'placeholder');
      try {
        anchor.verify();
        const reader = opendirSync(anchor.base);
        try { for (;;) {
          checkpoint(); const entry = reader.readSync(); if (!entry) break;
          if (excludedDirectories.includes(entry.name)) continue;
          if (out.length >= maxEntries) throw new Error('File walk entry limit exceeded');
          const rel = path ? `${path}/${entry.name}` : entry.name;
          const st = lstatSync(join(anchor.base, entry.name)); owned(st, st.isDirectory());
          out.push({path:rel,directory:st.isDirectory()});
          if (st.isDirectory()) { if (depth >= maxDepth) throw new Error('File walk depth limit exceeded'); visit(rel, depth+1); }
        } } finally { reader.closeSync(); }
        anchor.verify();
      } finally { anchor.close(); }
    };
    visit(prefix,0); return out;
  }
  read(path: string, offset = 0, limit = this.maxFileBytes) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0 || limit > this.maxFileBytes) throw new Error('Invalid read range');
    const file = this.bytes(path);
    if (findSecret(file.text)) throw new Error('Secret content withheld');
    if (offset > file.text.length || /[\uDC00-\uDFFF]/.test(file.text[offset] ?? '') && /[\uD800-\uDBFF]/.test(file.text[offset - 1] ?? '')) throw new Error('Invalid read range');
    let end = Math.min(file.text.length, offset + limit);
    if (end < file.text.length && /[\uD800-\uDBFF]/.test(file.text[end - 1] ?? '') && /[\uDC00-\uDFFF]/.test(file.text[end] ?? '')) end--;
    if (end === offset && offset < file.text.length) throw new Error('Invalid read range');
    return { path, sha256: file.sha256, text: file.text.slice(offset, end), offset, totalChars: file.text.length,
      nextOffset: end < file.text.length ? end : undefined };
  }
  fingerprint(path: string): string { return this.bytes(path).sha256; }
  validateCommitPath(path: string): void {
    try { this.bytes(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  edit(path: string, expectedSha256: string | null, content: string, createMode = 0o600) {
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > this.maxFileBytes || bytes.toString('utf8') !== content || content.includes('\0')) throw new Error('Unsupported content or maxFileBytes exceeded');
    const current = () => { try { return this.bytes(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } };
    const before = current();
    if ((before?.sha256 ?? null) !== expectedSha256) throw new Error('File hash mismatch');
    const anchor = this.anchor(path, expectedSha256 === null);
    try { const {base, name} = anchor;
      anchor.verify();
      const temp = join(base, `.neo-edit-${randomUUID()}`), target = join(base, name);
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, bytes); fchmodSync(fd, before?.mode ?? createMode); fsyncSync(fd); } finally { closeSync(fd); }
      let published = false, warning: string | undefined;
      try {
        anchor.verify();
        if ((current()?.sha256 ?? null) !== expectedSha256) throw new Error('File hash changed');
        if (expectedSha256 === null) { linkSync(temp, target); published = true; unlinkSync(temp); } else {renameSync(temp, target); published = true;}
        const directory = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(directory); } finally { closeSync(directory); }
      } catch (error) {
        if (!published) throw error;
        warning = `File published but durability incomplete: ${error instanceof Error ? error.message : 'unavailable'}`;
      } finally { try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
      return { path, sha256: workspaceSha256(bytes), ...(warning ? {warning} : {}) };
    } finally {anchor.close();}
  }
  /** Internal unredacted policy snapshot; never return/log its text. No ancestor creation.
   * Authorized hash-bound replacement/deletion must remain possible for secret repairs. */
  mutationSnapshot(path: string) {
    try { return this.bytes(path); }
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error;}
  }
  delete(path: string, expectedSha256: string) {
    const anchor = this.anchor(path);
    try {
      anchor.verify();
      const file = this.mutationSnapshot(path);
      if (!file || file.sha256 !== expectedSha256) throw new Error('File hash mismatch');
      unlinkSync(join(anchor.base,anchor.name));
      let warning: string | undefined;
      try {anchor.sync();} catch {warning = 'File deleted but directory sync incomplete';}
      return {path, deleted:true as const, sha256:expectedSha256,warning};
    } finally {anchor.close();}
  }
  async rename(path: string, expectedSha256: string, to: string,
    scan: (created: {path:string;sha256:string;content:string})=>Promise<boolean>,
    beforeSourceDelete?: () => void) {
    if (path === to) throw new Error('Rename endpoints must differ');
    const source = this.anchor(path);
    let destination: ReturnType<WorkspaceFiles['anchor']> | undefined;
    try {
      const before = this.mutationSnapshot(path);
      if (!before || before.sha256 !== expectedSha256) throw new Error('File hash mismatch');
      if (findSecret(before.text)) throw new Error('Secret content cannot be renamed');
      if (this.mutationSnapshot(to)) throw new Error('Rename destination exists');
      destination = this.anchor(to,true); source.verify(); destination.verify();
      const created = this.edit(to,null,before.text,before.mode);
      const partial = (warning:string) => ({path,to,sha256:expectedSha256,created,deleted:false,partial:true,warning});
      if (created.warning) return partial(created.warning);
      try {
        if (!await scan({...created,content:before.text})) return partial('Destination security scan did not complete cleanly; source preserved');
        source.verify(); destination.verify();
        if (this.fingerprint(to) !== created.sha256) throw new Error('Destination changed');
        beforeSourceDelete?.();
        const removed = this.delete(path,expectedSha256);
        return {path,to,sha256:expectedSha256,created,deleted:true,partial:false,warning:removed.warning};
      } catch (error) {return partial(error instanceof Error ? error.message : 'Rename incomplete; source preserved');}
    } finally {destination?.close();source.close();}
  }
  /** Metadata-only bounded discovery. Batches later anchor rg to these validated file identities.
   * A discovered unsupported entry is an omission; a caller naming it directly gets a refusal. */
  prepareSearch(paths: string[] | undefined, limits: WorkspaceToolsCfg, checkpoint: () => void, argBytes: number) {
    const candidates: WorkspaceSearchEntry[] = [];
    const omissions: Record<string, number> = {};
    const omit = (reason: string) => { omissions[reason] = (omissions[reason] ?? 0) + 1; };
    const stack: Array<{path: string; explicit: boolean}> = [];
    const seen = new Set<string>();
    let visited = 0, inputBytes = 0, truncated = false;
    const budget = (reason: string) => { omit(reason); truncated = true; };
    const enqueueDirectory = (directory: string, prefix: string) => {
      const reader = opendirSync(directory);
      try {
        for (;;) {
          checkpoint();
          if (visited === limits.maxSearchEntries) { budget('entry_budget'); break; }
          const entry = reader.readSync();
          if (!entry) break;
          visited++;
          stack.push({path: prefix ? `${prefix}/${entry.name}` : entry.name, explicit: false});
        }
      } finally { reader.closeSync(); }
    };
    try {
      if (paths) {
        for (const path of paths) {
          checkpoint();
          if (visited === limits.maxSearchEntries) { budget('entry_budget'); break; }
          workspaceRelativePath(path, limits.maxPathChars); visited++; stack.push({path, explicit:true});
        }
      } else {
        const fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { owned(fstatSync(fd), true); enqueueDirectory(`/proc/self/fd/${fd}`, ''); }
        finally { closeSync(fd); }
      }
      while (stack.length) {
        checkpoint();
        const item = stack.pop()!;
        if (seen.has(item.path)) continue;
        seen.add(item.path);
        try {
          workspaceRelativePath(item.path, limits.maxPathChars);
          this.parent(item.path, (base, name) => {
            const stat = lstatSync(join(base, name));
            if (stat.isDirectory()) {
              owned(stat, true);
              if (limits.searchExcludeDirs.includes(name)) { omit('excluded_directory'); return; }
              const fd = openSync(join(base, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
              try { owned(fstatSync(fd), true); enqueueDirectory(`/proc/self/fd/${fd}`, item.path); }
              finally { closeSync(fd); }
              return;
            }
            owned(stat, false);
            if (stat.size > this.maxFileBytes) throw new Error('oversize_file');
            if (inputBytes + stat.size > limits.maxSearchBytes) { budget('input_byte_budget'); return; }
            inputBytes += stat.size;
            candidates.push({path:item.path, stat, explicit:item.explicit});
          });
        } catch (error) {
          checkpoint();
          if (item.explicit || descriptorExhaustion(error)) throw error;
          omit('unsupported_entry');
        }
      }
      return {candidates, omissions, truncated, visited, inputBytes};
    } catch (error) { throw error; }
  }
  /** No queue: fail closed when the process-wide descriptor permits are unavailable. All
   * permits and opened descriptors are released before another bounded batch is attempted. */
  openSearchBatch(entries: WorkspaceSearchEntry[], limits: WorkspaceToolsCfg,
    openFile: (path: string, flags: number) => number = openSync) {
    if (entries.length > limits.maxOpenSearchFiles) throw new Error('Search batch descriptor budget exceeded');
    const candidates: WorkspaceSearchCandidate[] = [];
    const close = () => {
      let failure: unknown;
      for (const candidate of candidates.splice(0)) {
        try { closeSync(candidate.fd); } catch (error) {failure ??= error;} finally {retainedSearchFiles--;}
      }
      if (failure) throw failure;
    };
    try {
      for (const entry of entries) {
        if (retainedSearchFiles >= limits.maxHostOpenSearchFiles) throw new Error('Host search descriptor budget unavailable');
        retainedSearchFiles++;
        let fd: number;
        try {
          fd = this.parent(entry.path, (base, name) => openFile(join(base, name),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
        } catch (error) { retainedSearchFiles--; throw error; }
        const candidate = {...entry,fd,argument:`/proc/${process.pid}/fd/${fd}`};
        candidates.push(candidate);
        const opened = fstatSync(fd); owned(opened,false);
        if (!sameSearchFile(opened,entry.stat)) throw new Error('Search file changed before batch');
      }
      return {candidates,close};
    } catch (error) { close();throw error; }
  }
  readSearchCandidate(candidate: WorkspaceSearchCandidate): string {
    const current = this.parent(candidate.path, (base, name) => lstatSync(join(base, name)));
    const opened = fstatSync(candidate.fd);
    owned(current, false); owned(opened, false);
    if (!sameSearchFile(current, candidate.stat) || !sameSearchFile(opened, candidate.stat)) throw new Error('Search file changed');
    const bytes = readBoundedDescriptor(candidate.fd, this.maxFileBytes);
    if (bytes.length > this.maxFileBytes || !sameSearchFile(fstatSync(candidate.fd), candidate.stat)) throw new Error('Search file changed');
    const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes);
    if (text.includes('\0') || findSecret(text)) throw new Error('Unsupported or secret search content');
    return text;
  }
}
let retainedSearchFiles = 0;
export interface WorkspaceSearchEntry { path: string; explicit: boolean; stat: ReturnType<typeof fstatSync> }
export interface WorkspaceSearchCandidate extends WorkspaceSearchEntry { argument: string; fd: number }
export function descriptorExhaustion(error: unknown): boolean {
  return ['EMFILE','ENFILE'].includes((error as NodeJS.ErrnoException).code ?? '');
}
function sameSearchFile(a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
    && a.ctimeMs === b.ctimeMs && a.uid === b.uid && a.nlink === b.nlink && a.mode === b.mode;
}

function engineRelativePath(path: string): string {
  // Only engine factories may admit .neo; all other worker exclusions remain authoritative.
  const masked = path.split('/').map(p => p === '.neo' ? 'neo-policy' : p).join('/');
  workspaceRelativePath(masked); return path;
}
export function createEngineWorkspaceFiles(root: string, maxFileBytes: number): WorkspaceFiles {
  return new WorkspaceFiles(root, maxFileBytes, engineAccess);
}
function compact(bytes:Buffer,count:number):Buffer {
  const result=Buffer.alloc(count);bytes.copy(result,0,0,count);return result;
}
function readPrefixDescriptor(fd:number,maxBytes:number):Buffer {
  const bytes=Buffer.alloc(Math.min(fstatSync(fd).size,maxBytes));let count=0;
  while(count<bytes.length){const n=readSync(fd,bytes,count,bytes.length-count,null);if(!n)break;count+=n;}
  return compact(bytes,count);
}
function readBoundedDescriptor(fd:number, maxBytes:number): Buffer {
  const size=fstatSync(fd).size;
  if (size > maxBytes) throw new Error('File exceeds byte limit');
  const bytes = Buffer.alloc(size+1); let count=0;
  while (count < bytes.length) { const n=readSync(fd,bytes,count,bytes.length-count,null); if (!n) break; count+=n; }
  if (count > maxBytes) throw new Error('File exceeds byte limit');
  if (count===bytes.length) throw new Error('File changed during read');
  return compact(bytes,count);
}

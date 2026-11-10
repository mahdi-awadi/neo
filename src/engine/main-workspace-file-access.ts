// Descriptor-anchored private checkout files. Callers hold the shared workspace operation lock.
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, opendirSync, realpathSync, renameSync, unlinkSync, writeFileSync, fchmodSync } from 'node:fs';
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
export class WorkspaceFiles {
  constructor(readonly root: string, readonly maxFileBytes: number) {
    if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new Error('Invalid workspace file binding');
    owned(lstatSync(root), true);
  }
  private parent<T>(path: string, work: (base: string, name: string) => T): T {
    const parts = workspaceRelativePath(path).split('/');
    const descriptors: number[] = [];
    try {
      let fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); descriptors.push(fd); owned(fstatSync(fd), true);
      for (const part of parts.slice(0, -1)) {
        const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        closeSync(descriptors.pop()!); fd = next; descriptors.push(fd); owned(fstatSync(fd), true);
      }
      return work(`/proc/self/fd/${fd}`, parts.at(-1)!);
    } finally { descriptors.reverse().forEach(closeSync); }
  }
  private bytes(path: string): { text: string; sha256: string; mode: number } {
    return this.parent(path, (base, name) => {
      const fd = openSync(join(base, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd); owned(stat, false);
        if (stat.size > this.maxFileBytes) throw new Error('File exceeds maxFileBytes');
        const bytes = readFileSync(fd);
        if (bytes.length > this.maxFileBytes) throw new Error('File exceeds maxFileBytes');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw new Error('Binary content unsupported');
        return { text, sha256: workspaceSha256(bytes), mode: stat.mode & 0o777 };
      } finally { closeSync(fd); }
    });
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
  edit(path: string, expectedSha256: string | null, content: string) {
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > this.maxFileBytes || bytes.toString('utf8') !== content || content.includes('\0')) throw new Error('Unsupported content or maxFileBytes exceeded');
    const current = () => { try { return this.bytes(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } };
    const before = current();
    if ((before?.sha256 ?? null) !== expectedSha256) throw new Error('File hash mismatch');
    return this.parent(path, (base, name) => {
      const temp = join(base, `.neo-edit-${randomUUID()}`), target = join(base, name);
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, bytes); fchmodSync(fd, before?.mode ?? 0o600); fsyncSync(fd); } finally { closeSync(fd); }
      try {
        if ((current()?.sha256 ?? null) !== expectedSha256) throw new Error('File hash changed');
        if (expectedSha256 === null) { linkSync(temp, target); unlinkSync(temp); } else renameSync(temp, target);
        const directory = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(directory); } finally { closeSync(directory); }
      } finally { try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
      return { path, sha256: workspaceSha256(bytes) };
    });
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
    const bytes = readFileSync(candidate.fd);
    if (bytes.length > this.maxFileBytes || !sameSearchFile(fstatSync(candidate.fd), candidate.stat)) throw new Error('Search file changed');
    const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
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

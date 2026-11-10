import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, symlinkSync, linkSync, chmodSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceFiles } from '../src/engine/main-workspace-file-access';

test('bounded UTF8 reads and hash CAS preserve modes and reject aliases', () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-files-'));
  try {
    const files = new WorkspaceFiles(root, 64);
    const created = files.edit('a.txt', null, 'hello');
    expect(files.read('a.txt', 1, 3).text).toBe('ell');
    expect(() => files.edit('a.txt', null, 'bad')).toThrow();
    expect(() => files.edit('a.txt', '0'.repeat(64), 'bad')).toThrow();
    chmodSync(join(root, 'a.txt'), 0o640);
    files.edit('a.txt', created.sha256, 'world');
    expect(statSync(join(root, 'a.txt')).mode & 0o777).toBe(0o640);
    symlinkSync('/etc/passwd', join(root, 'alias'));
    expect(() => files.read('alias')).toThrow();
    linkSync(join(root, 'a.txt'), join(root, 'hard'));
    expect(() => files.read('hard')).toThrow();
    for (const path of ['../outside', '/etc/passwd', '.git/config', '.env', '.neo/evidence/a']) expect(() => files.read(path)).toThrow();
    writeFileSync(join(root, 'binary'), Buffer.from([255]));
    expect(() => files.read('binary')).toThrow();
    expect(() => files.edit('large', null, 'x'.repeat(65))).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('character pages avoid broken unicode and secret previews; missing CAS never overwrites',()=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-pages-'));
  try {
    const files=new WorkspaceFiles(root,100);
    files.edit('unicode',null,'a😀b');
    expect(files.read('unicode',0,2).text).toBe('a');
    expect(files.read('unicode',1,2).text).toBe('😀');
    expect(()=>files.read('unicode',2,2)).toThrow();
    expect(()=>files.read('unicode',5,2)).toThrow();
    expect(()=>files.read('unicode',0,0)).toThrow();
    files.edit('secret.txt',null,'password = realSecretValue');
    expect(()=>files.read('secret.txt')).toThrow('Secret');
    expect(files.fingerprint('secret.txt')).toHaveLength(64);
    symlinkSync('/tmp',join(root,'folder'));
    expect(()=>files.edit('folder/escape',null,'unsafe')).toThrow();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('search discovery is metadata only and retains exact descriptors until explicitly closed',()=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-search-metadata-'));
  try {
    const files=new WorkspaceFiles(root,100);
    writeFileSync(join(root,'binary'),Buffer.from([255,0,1]));
    const {DEFAULT_WORKSPACE_TOOLS_CFG}=require('../src/engine/parallel-cfg');
    const selected=files.prepareSearch(undefined,{...DEFAULT_WORKSPACE_TOOLS_CFG,maxFileBytes:100},()=>{},0);
    expect(selected.candidates).toHaveLength(1);
    const batch=files.openSearchBatch(selected.candidates,DEFAULT_WORKSPACE_TOOLS_CFG);
    expect(batch.candidates[0]?.argument).toStartWith(`/proc/${process.pid}/fd/`);
    expect(()=>files.readSearchCandidate(batch.candidates[0]!)).toThrow();
    batch.close();expect(batch.candidates).toHaveLength(0);
  } finally {rmSync(root,{recursive:true,force:true});}
});

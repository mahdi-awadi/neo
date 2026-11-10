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

test('nested creation, guarded deletion and independent rename preserve executable modes', async()=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-mutations-'));
  try {
    const files=new WorkspaceFiles(root,100);
    expect(()=>files.edit('missing/deep/a','0'.repeat(64),'bad')).toThrow();
    expect(()=>statSync(join(root,'missing'))).toThrow();
    const a=files.edit('new/deep/a',null,'\uFEFFhello');
    chmodSync(join(root,'new/deep/a'),0o751);
    const moved=await files.rename('new/deep/a',a.sha256,'other/deep/b',async()=>true);
    expect(moved.deleted).toBe(true);expect(files.fingerprint('other/deep/b')).toBe(a.sha256);
    expect(statSync(join(root,'other/deep/b')).mode&0o777).toBe(0o751);
    expect(()=>files.read('new/deep/a')).toThrow();
    expect(()=>files.delete('other/deep/b','0'.repeat(64))).toThrow();
    files.delete('other/deep/b',a.sha256);
    expect(()=>files.read('other/deep/b')).toThrow();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('rename retains independent source on failed scan, collision and source change',async()=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-partial-'));
  try {
    const files=new WorkspaceFiles(root,100),a=files.edit('a',null,'original');
    const partial=await files.rename('a',a.sha256,'b',async()=>{throw new Error('scanner down');});
    expect(partial.deleted).toBe(false);expect(partial.warning).toContain('scanner down');
    expect(files.read('a').text).toBe('original');expect(statSync(join(root,'a')).ino).not.toBe(statSync(join(root,'b')).ino);
    await expect(files.rename('a',a.sha256,'b',async()=>true)).rejects.toThrow();
    const raced=await files.rename('a',a.sha256,'c',async()=>{writeFileSync(join(root,'a'),'changed');return true;});
    expect(raced.deleted).toBe(false);expect(files.read('a').text).toBe('changed');
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('rename detects ancestor swaps while scan is awaited and closes retained descriptors',async()=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-ancestors-'));
  const {renameSync,readdirSync,mkdirSync}=await import('node:fs');
  try {
    const files=new WorkspaceFiles(root,100),a=files.edit('src/a',null,'original');
    const before=readdirSync('/proc/self/fd').length;
    const partial=await files.rename('src/a',a.sha256,'dest/b',async()=>{
      await Promise.resolve();
      renameSync(join(root,'src'),join(root,'old-src'));mkdirSync(join(root,'src'));writeFileSync(join(root,'src/a'),'original');
      return true;
    });
    expect(partial.partial).toBe(true);expect(partial.warning).toContain('ancestor changed');
    expect(files.read('old-src/a').text).toBe('original');expect(files.read('dest/b').text).toBe('original');
    for(let i=0;i<20;i++) await expect(files.rename('src/a',a.sha256,'dest/b',async()=>true)).rejects.toThrow();
    expect(readdirSync('/proc/self/fd').length).toBe(before);
    symlinkSync(join(root,'dest'),join(root,'alias'));
    expect(()=>files.edit('alias/x/y',null,'unsafe')).toThrow();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('rename final synchronous source guard preserves both files when policy changes during scan',async()=>{
 const root=mkdtempSync(join(tmpdir(),'workspace-rename-fence-'));
 try {
  const files=new WorkspaceFiles(root,64),source=files.edit('source.ts',null,'original');let hold=false;
  const renamed=await files.rename('source.ts',source.sha256,'dest.ts',async()=>{hold=true;return true;},()=>{if(hold) throw new Error('policy held');});
  expect(renamed.partial).toBe(true);expect(renamed.deleted).toBe(false);expect(renamed.warning).toBe('policy held');
  expect(files.read('source.ts').text).toBe('original');expect(files.read('dest.ts').text).toBe('original');
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('engine descriptor reads binary with exact bounds and pins replaced roots',async()=>{
  const {createEngineWorkspaceFiles}=await import('../src/engine/main-workspace-file-access');
  const {renameSync,mkdirSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'workspace-engine-'));
  try {
    const files=createEngineWorkspaceFiles(root,32);
    files.writeBytes('.neo/contracts/api/dev-base.json',Buffer.from([0,255]));
    expect(files.readBytes('.neo/contracts/api/dev-base.json',2)).toEqual(Buffer.from([0,255]));
    expect(()=>files.readBytes('.neo/contracts/api/dev-base.json',1)).toThrow();
    expect(()=>files.readBytes('.neo/contracts/api/dev-base.json',33)).toThrow();
    renameSync(root,root+'-old');mkdirSync(root);
    writeFileSync(join(root,'replacement'),'unsafe');
    expect(()=>files.readBytes('replacement')).toThrow('root changed');
  } finally {rmSync(root,{recursive:true,force:true});rmSync(root+'-old',{recursive:true,force:true});}
});
test('bounded engine reads retain compact backing buffers for many tiny files',async()=>{
 const {createEngineWorkspaceFiles}=await import('../src/engine/main-workspace-file-access');const root=mkdtempSync(join(tmpdir(),'workspace-compact-'));try{
 const fs=createEngineWorkspaceFiles(root,1024*1024);const retained:Buffer[]=[];
 for(let i=0;i<32;i++){writeFileSync(join(root,`${i}.txt`),'x');retained.push(fs.readBytes(`${i}.txt`));}
 expect(retained.reduce((total,bytes)=>total+bytes.buffer.byteLength,0)).toBeLessThanOrEqual(32);
 }finally{rmSync(root,{recursive:true,force:true});}
});

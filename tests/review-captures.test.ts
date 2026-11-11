import {test,expect,afterEach} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,renameSync,mkdirSync,linkSync,symlinkSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createEvidenceStore,readPersistedCaptureReceipt,assertPersistedCaptureReceipt} from '../src/engine/verify-hub';
const roots:string[]=[];
afterEach(()=>{for(const p of roots.splice(0))rmSync(p,{recursive:true,force:true});});
const temp=()=>{const p=mkdtempSync('/tmp/neo-capture-test-');roots.push(p);return p;};
const png=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
test('real persisted receipts are opaque, pinned to issuance directory and bounded',async()=>{
 let dir=temp();const original=dir,store=createEvidenceStore(()=>dir),bytes=Buffer.from(png);
 const put=await store.putBytes!('order',bytes);if('error' in put)throw Error(put.error);
 expect(Object.isFrozen(put.receipt)).toBe(true);expect(Object.keys(put)).not.toContain('receipt');
 expect(assertPersistedCaptureReceipt(put.receipt!)).toMatchObject({orderId:'order',sha256:put.sha256,byteLength:png.length,mimeType:'image/png'});
 bytes.fill(0);dir=temp();expect(readPersistedCaptureReceipt(put.receipt!,png.length)).toEqual(png);
 expect(()=>readPersistedCaptureReceipt({...put.receipt!},png.length)).toThrow();
 for(const limit of [0,-1,NaN,Infinity,1.5,png.length-1])expect(()=>readPersistedCaptureReceipt(put.receipt!,limit)).toThrow();
 expect(put.ref).toContain(original);
});
test('receipt refuses replaced files, parents, hardlinks, symlinks, growth and same-size changes',async()=>{
 for(const mutation of ['file','parent','hardlink','symlink','growth','bytes'] as const){
  const dir=temp(),put=await createEvidenceStore(()=>dir).putBytes!('order',png);if('error' in put)throw Error(put.error);
  if(mutation==='file'){renameSync(put.ref,put.ref+'.old');writeFileSync(put.ref,png);}
  if(mutation==='parent'){renameSync(join(dir,'order'),join(dir,'old'));mkdirSync(join(dir,'order'));writeFileSync(put.ref,png);}
  if(mutation==='hardlink')linkSync(put.ref,put.ref+'.link');
  if(mutation==='symlink'){renameSync(put.ref,put.ref+'.old');symlinkSync(put.ref+'.old',put.ref);}
  if(mutation==='growth')writeFileSync(put.ref,Buffer.concat([png,png]));
  if(mutation==='bytes')writeFileSync(put.ref,Buffer.from([...png.slice(0,-1),9]));
  expect(()=>readPersistedCaptureReceipt(put.receipt!,png.length)).toThrow();
 }
});

import {captureLimits} from '../src/engine/review-captures';
test('capture limits reject invalid integer, base64 and aggregate arithmetic before allocation',()=>{
 for(const value of [0,-1,NaN,Infinity,1.1,Number.MAX_SAFE_INTEGER]){
  expect(()=>captureLimits(value,10)).toThrow();expect(()=>captureLimits(10,value)).toThrow();
 }
 expect(()=>captureLimits(2,Number.MAX_SAFE_INTEGER/2)).toThrow();
 expect(()=>captureLimits(24,10485760)).not.toThrow();
});


test('receipt reads close all descriptors on both success and refusal',async()=>{
 const dir=temp(),put=await createEvidenceStore(()=>dir).putBytes!('order',png);if('error' in put)throw Error(put.error);
 const before=readdirSync('/proc/self/fd').length;
 for(let i=0;i<16;i++)readPersistedCaptureReceipt(put.receipt!,png.length);
 writeFileSync(put.ref,Buffer.concat([png,png]));
 for(let i=0;i<16;i++)expect(()=>readPersistedCaptureReceipt(put.receipt!,png.length)).toThrow();
 expect(readdirSync('/proc/self/fd').length).toBe(before);
});

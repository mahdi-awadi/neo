import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,rename,symlink,rm,lstat,readdir} from 'node:fs/promises';
import {allocateNeutralSdkDirectory} from '../src/engine/main-checkout-storage';
import {join} from 'node:path';
test('neutral directory allocator proves parent, fresh child and exact cleanup identity',async()=>{
 const root=await mkdtemp('/tmp/neo-neutral-');try{
  const parent=join(root,'sdk');await mkdir(parent,{mode:0o700});
  const first=await allocateNeutralSdkDirectory(parent,'review-'),second=await allocateNeutralSdkDirectory(parent,'review-');expect(first.path).not.toBe(second.path);expect(await readdir(first.path)).toEqual([]);
  const displaced=first.path+'-old';await rename(first.path,displaced);await mkdir(first.path,{mode:0o700});await expect(first.cleanup()).rejects.toThrow('replaced');expect((await lstat(displaced)).isDirectory()).toBe(true);expect((await lstat(first.path)).isDirectory()).toBe(true);
  await second.cleanup();await second.cleanup();await expect(lstat(second.path)).rejects.toThrow();
  const alias=join(root,'alias');await symlink(parent,alias);await expect(allocateNeutralSdkDirectory(alias,'review-')).rejects.toThrow();
 }finally{await rm(root,{recursive:true,force:true});}
});

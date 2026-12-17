import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { developmentInventory, dependencyCoverage } from "../tools/ops/build-evidence";

function fixture() {
  const root = mkdtempSync(join(tmpdir(),"neo-development-"));
  const dir = (path:string) => join(root,path);
  const put = (path:string,data:string|Buffer) => writeFileSync(dir(path),data);
  const bundle = (platform:string) => "_expo/static/js/"+platform+"/index-"+"b".repeat(32)+".hbc";
  const description = { version:0,bundler:"metro",fileMetadata:Object.fromEntries(["ios","android"].map(platform=>{
    mkdirSync(dir("_expo/static/js/"+platform),{recursive:true});
    put(bundle(platform),Buffer.from("c61fbc03c103191f00000000","hex"));
    return [platform,{bundle:bundle(platform),assets:[]}];
  })) };
  put("metadata.json",JSON.stringify(description));
  return {root,put,bundle,dir,description,close:()=>rmSync(root,{recursive:true,force:true})};
}

test("local inventory identifies the exact bytes per platform and never authorizes a release", async () => {
  const f=fixture();
  try {
    const initial=await developmentInventory(f.root);
    expect(initial.ios.channel).toBe("testflight");
    expect(initial.android.channel).toBe("play-internal");
    expect(initial.ios.publishable).toBe(false);
    f.put(f.bundle("android"),Buffer.from("c61fbc03c103191f00000001","hex"));
    const changed=await developmentInventory(f.root);
    expect(changed.ios.digest).toBe(initial.ios.digest);
    expect(changed.android.digest).not.toBe(initial.android.digest);
    f.put(f.bundle("ios"),"not bytecode");
    await expect(developmentInventory(f.root)).rejects.toThrow();
  } finally { f.close(); }
});
test("a manifest cannot swap platforms, escape the export root or smuggle a linked file", async () => {
  const f=fixture();
  try {
    for (const path of [f.bundle("android"),"../outside","_expo/static/js/ios/index-"+"a".repeat(32)+".hbc"]) {
      if (path.includes("index-aaa")) symlinkSync(f.dir(f.bundle("android")),f.dir(path));
      f.description.fileMetadata.ios!.bundle=path;
      f.put("metadata.json", JSON.stringify(f.description));
      await expect(developmentInventory(f.root)).rejects.toThrow();
    }
  } finally {f.close();}
});
test("the offline scan must include all four manifests with zero unresolved high or critical findings", () => {
  const rows = ["bun.lock","apps/web/bun.lock","apps/mobile/package-lock.json","tools/scheduler-lab/go.mod"].map(Target=>({Target,Class:"lang-pkgs"}));
  expect(dependencyCoverage({Results:rows})).toBe(true);
  for(const bad of [rows.slice(1),[...rows,rows[0]],rows.map(r=>({...r,Vulnerabilities:[{Severity:"HIGH"}]})),[]])
    expect(dependencyCoverage({Results:bad})).toBe(false);
});

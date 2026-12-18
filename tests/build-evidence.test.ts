import { test, expect } from "bun:test";
import { renameSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { artifactInventory, verifyArtifactInventory, developmentInventory, dependencyCoverage, developmentEvidence, verifyDevelopmentEvidence } from "../tools/ops/build-evidence";

// Minimal envelope for the pinned Hermes v99 header and its format-defined footer.
function bytecode(payload: string, version = 99, lengthDelta = 0) {
  const header = Buffer.alloc(128);
  header.write("c61fbc03c103191f", 0, "hex");
  header.writeUInt32LE(version, 8);
  const bytes = Buffer.concat([header, Buffer.from(payload)]);
  bytes.writeUInt32LE(bytes.length + 20 + lengthDelta, 32);
  return Buffer.concat([bytes, createHash("sha1").update(bytes).digest()]);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(),"neo-development-"));
  const dir = (path:string) => join(root,path);
  const put = (path:string,data:string|Buffer) => writeFileSync(dir(path),data);
  const bundle = (platform:string) => "_expo/static/js/"+platform+"/index-"+"b".repeat(32)+".hbc";
  const description = { version:0,bundler:"metro",fileMetadata:Object.fromEntries(["ios","android"].map(platform=>{
    mkdirSync(dir("_expo/static/js/"+platform),{recursive:true});
    put(bundle(platform),bytecode(platform));
    return [platform,{bundle:bundle(platform),assets:[] as { path: string; ext: string }[]}];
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
    f.put(f.bundle("android"),bytecode("changed"));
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

test("a magic prefix, wrong version, inconsistent length or checksum cannot receive an inventory", async () => {
  const f = fixture();
  try {
    const corrupt = bytecode("ios");
    corrupt[128] ^= 1;
    for (const bad of [
      bytecode("ios").subarray(0, 12),
      bytecode("ios", 98),
      bytecode("ios", 99, 1),
      bytecode("ios").subarray(0, -1),
      corrupt,
    ]) {
      f.put(f.bundle("ios"), bad);
      await expect(developmentInventory(f.root)).rejects.toThrow("Hermes");
    }
  } finally { f.close(); }
});

test("identical bytecode in two platform directories cannot pass as distinct builds", async () => {
  const f = fixture();
  try {
    f.put(f.bundle("ios"), bytecode("android"));
    await expect(developmentInventory(f.root)).rejects.toThrow("distinct");
  } finally { f.close(); }
});

test("offline verification binds the recorded revision, exact artifacts, scan, SBOM and release blocks", async () => {
  const f = fixture();
  try {
    mkdirSync(f.dir("mobile"));
    for (const name of ["_expo", "metadata.json"]) renameSync(f.dir(name), f.dir("mobile/" + name));
    mkdirSync(f.dir("mobile/assets"));
    const path = "assets/" + "a".repeat(32);
    f.description.fileMetadata.ios!.assets = [{ path, ext: "png" }];
    f.put("mobile/metadata.json", JSON.stringify(f.description));
    mkdirSync(f.dir("web"));
    for (const name of ["index.html", "style.css", "app.js"]) f.put("web/" + name, "fixture");
    const rows = ["bun.lock","apps/web/bun.lock","apps/mobile/package-lock.json","tools/scheduler-lab/go.mod"].map(Target => ({Target, Class:"lang-pkgs"}));
    const manifests = ["package.json", "bun.lock", "apps/web/package.json", "apps/web/bun.lock",
      "apps/mobile/package.json", "apps/mobile/package-lock.json", "tools/scheduler-lab/go.mod", "tools/scheduler-lab/go.sum"];
    for (const name of manifests) mkdirSync(dirname(f.dir("manifests/" + name)), { recursive: true });
    const inputs = [
      ...manifests.map(name => ["manifests/" + name, "manifest"]),
      ["mobile/metadata.json", JSON.stringify(f.description)],
      ["mobile/" + path, "asset"],
      ["web/app.js", "fixture"],
      ["dependencies.json", JSON.stringify({ Results: rows })],
      ["sbom.cdx.json", JSON.stringify({ bomFormat: "CycloneDX", components: [{}] })],
    ];
    for (const [name, data] of inputs) f.put(name, data);
    const commit = "1".repeat(40), tree = "2".repeat(40);
    const inventory = await artifactInventory(f.root, commit, tree);
    expect(inventory.dependencies.status).toBe("unscanned");
    expect(inventory.dependencies.files).toHaveLength(8);
    expect(inventory.deployment).toBe("blocked");
    expect(inventory).not.toHaveProperty("sbom");
    expect(inventory.dependencies).not.toHaveProperty("highOrCritical");
    f.put("artifacts.json", JSON.stringify(inventory));
    await verifyArtifactInventory(f.root, commit, tree);
    f.put("development.json", JSON.stringify(inventory));
    await expect(verifyDevelopmentEvidence(f.root, commit, tree)).rejects.toThrow("mismatch");
    f.put("manifests/bun.lock", "other");
    await expect(verifyArtifactInventory(f.root, commit, tree)).rejects.toThrow("mismatch");
    f.put("manifests/bun.lock", "manifest");
    const receipt = JSON.stringify(await developmentEvidence(f.root, commit, tree));
    f.put("development.json", receipt);
    const verify = (rev = commit) => verifyDevelopmentEvidence(f.root, rev, tree);
    expect((await verify()).deployment).toBe("blocked");
    await expect(verify("3".repeat(40))).rejects.toThrow("mismatch");
    for (const [name, data] of inputs) {
      f.put(name, data + " ");
      await expect(verify()).rejects.toThrow("mismatch");
      f.put(name, data);
    }
    f.put("development.json", JSON.stringify({ ...JSON.parse(receipt), deployment: "authorized" }));
    await expect(verify()).rejects.toThrow("mismatch");
    f.put("development.json", receipt);
    f.put("mobile/" + f.bundle("android"), bytecode("rebuilt"));
    await expect(verify()).rejects.toThrow("mismatch");
  } finally { f.close(); }
}, 30_000);

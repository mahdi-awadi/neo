// Make reproducible, non-authorizing receipts for locally generated development bundles.
// No CLI option accepts a signing identity, account, publication flag or release token.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "../../src/engine/deploy-manifest";

const hash = (bytes:string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const manifestNames = ["apps/mobile/package-lock.json","apps/web/bun.lock","bun.lock","tools/scheduler-lab/go.mod"];
const metadata = z.object({
  bundle:z.string(),
  assets:z.array(z.object({ path:z.string().regex(/^assets\/[a-f0-9]{32}$/),ext:z.string().regex(/^[a-z0-9]{1,12}$/) })).max(512),
});
function localBytes(root:string, path:string, maximum = 16_777_216) {
  const full = join(root,path);
  if (!isAbsolute(root) || realpathSync(root) !== root || realpathSync(full) !== full || !full.startsWith(root+"/")) throw Error("Invalid export path");
  const fd = openSync(full,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > maximum) throw Error("Invalid export file");
    return readFileSync(fd);
  } finally {closeSync(fd);}
}
export async function developmentInventory(root:string) {
  const index = z.strictObject({version:z.literal(0),bundler:z.literal("metro"),fileMetadata:z.strictObject({ios:metadata,android:metadata})})
    .parse(JSON.parse(localBytes(root,"metadata.json",1_048_576).toString()));
  function inspect(os:"ios"|"android") {
    const { bundle, assets } = index.fileMetadata[os];
    if (!new RegExp("^_expo/static/js/"+os+"/index-[a-f0-9]{32}\\.hbc$").test(bundle)) throw Error("Wrong platform");
    const code = localBytes(root,bundle);
    if (code.length <= 8 || code.subarray(0,8).toString("hex") !== "c61fbc03c103191f") throw Error("Expected Hermes bytecode");
    const bytes = { bundle:hash(code), assets:assets.map(a=>({...a,sha256:hash(localBytes(root,a.path))})) };
    return { channel:os==="ios"?"testflight":"play-internal", digest:hash(canonicalJson({os,bytes})), bytes:code.length,
      bundleSha256:bytes.bundle, assets:bytes.assets.length, signed:false, publishable:false };
  }
  return {ios:inspect("ios"),android:inspect("android")};
}
export function dependencyCoverage(scan:unknown):boolean {
  const rows = z.object({Results:z.array(z.object({
    Target:z.string(),Class:z.literal("lang-pkgs"),Vulnerabilities:z.array(z.unknown()).max(0).optional(),
  }))}).safeParse(scan).data?.Results;
  return !!rows && rows.length === manifestNames.length && manifestNames.every(n=>rows.some(r=>r.Target===n));
}
if (import.meta.main) {
  try {
    const [root,commit,tree] = process.argv.slice(2);
    if (!root || ![commit,tree].every(v=>v && /^[a-f0-9]{40}$/.test(v))) throw Error();
    const mobile = await developmentInventory(join(root,"mobile"));
    const scan = localBytes(root,"dependencies.json",64*1024*1024);
    const sbom = localBytes(root,"sbom.cdx.json",64*1024*1024);
    const components = z.object({bomFormat:z.literal("CycloneDX"),components:z.array(z.unknown()).nonempty()})
      .parse(JSON.parse(sbom.toString())).components.length;
    if (!dependencyCoverage(JSON.parse(scan.toString()))) throw Error();
    const workspace = ["index.html","style.css","app.js"].map(name=>({name,sha256:hash(localBytes(root,"web/"+name))}));
    console.log(JSON.stringify({
      version:1, commit, tree, kind:"local development evidence", ...mobile,
      workspace:{digest:hash(canonicalJson(workspace)),channel:"staging",files:workspace,publishable:false},
      sbom:{sha256:hash(sbom),components}, dependencies:{sha256:hash(scan),manifests:manifestNames,highOrCritical:0},
      deployment:"blocked", reasons:["unsigned_development_exports","no_store_or_cloud_approval","billing_unverified"],
    },null,2));
  } catch { console.error("Build evidence incomplete or invalid. Run tools/ops/check-build.sh with fresh local outputs."); process.exitCode=1; }
}

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/engine/run-command";
import { createMainWorkspaceSecurity } from "../src/engine/main-workspace-security";
import { createHash } from "node:crypto";
// Exercise the real staging script repeatedly with disposable repositories.
setDefaultTimeout(60_000);
const roots:string[]=[];
afterEach(()=>{for(const r of roots.splice(0))rmSync(r,{recursive:true,force:true});});
const scan=join(import.meta.dir,"../tools/security/scan.sh");
const hash=(x:string)=>createHash("sha256").update(x).digest("hex");
const fakeDocker=`#!/usr/bin/env bash
[[ "$1" == --host ]] && shift 4
case "$1" in
 info|rm) exit 0;;
 inspect) exit 1;;
 run) if [[ " $* " == *" hadolint "* ]]; then cat >/dev/null; [[ "$FIXTURE" == hadolint-fail ]] && exit 137; echo '[]'; fi; exit 0;;
 exec)
  shift
  if [[ "$1" == -i ]]; then cat >/dev/null; exit 0; fi
  if [[ "$1" == -w ]]; then
   shift 3
   if [[ "$1" == semgrep ]]; then
    [[ "$FIXTURE" == semgrep-malformed ]] && { echo '{broken'; exit 0; }
    [[ "$FIXTURE" == semgrep-schema ]] && { echo '{}'; exit 0; }
    [[ "$FIXTURE" == semgrep-oom ]] && { echo '{"results":[]}'; exit 137; }
    [[ "$FIXTURE" == semgrep-errors ]] && { echo '{"results":[],"errors":[{"message":"parse failure"}]}'; exit 0; }
    printf '%s\\0' "$@" >> "$SCAN_ARGS"; echo '{"results":[]}'; exit 0
   fi
   [[ "$FIXTURE" == gitleaks-oom ]] && exit 137
   exit 0
  fi
  [[ "$2" == cat ]] && { [[ "$FIXTURE" == gitleaks-malformed ]] && echo '{broken' || echo '[]'; }
  exit 0;;
esac
`;
function setup(fixture="ok",name='src/مرحبا"test.ts') {
 const root=mkdtempSync(join(tmpdir(),"neo-staged-complete-"));roots.push(root);const repo=join(root,"repo"),bin=join(root,"bin");mkdirSync(repo);mkdirSync(bin);mkdirSync(join(repo,"src"));mkdirSync(join(repo,".security"));writeFileSync(join(repo,".security/config.json"),"{}");writeFileSync(join(repo,name),"safe");writeFileSync(join(repo,"Dockerfile"),"FROM scratch\n");
 Bun.spawnSync(["git","init","--template=",repo]);Bun.spawnSync(["git","-C",repo,"add","--all"]);
 writeFileSync(join(bin,"docker"),fakeDocker);chmodSync(join(bin,"docker"),0o700);
 writeFileSync(join(bin,"git"),'#!/usr/bin/env bash\nif [[ "$*" == *checkout-index* && "$FIXTURE" == extraction-fail ]]; then exit 128; fi\nif [[ "$*" == *ls-files* && "$FIXTURE" == inventory-fail ]]; then exit 128; fi\nif [[ "$*" == *log* && "$FIXTURE" == log-fail ]]; then exit 128; fi\nexec /usr/bin/git "$@"\n');chmodSync(join(bin,"git"),0o700);
 const env={...process.env,PATH:`${bin}:${process.env.PATH}`,FIXTURE:fixture,SCAN_ARGS:join(root,"args"),NEO_SEC_OSV_LOCK:join(root,"osv.lock")};
 const run=()=>Bun.spawnSync(["bash",scan,"staged",repo],{env});
 const report=()=>JSON.parse(readFileSync(join(repo,".security/reports",readdirSync(join(repo,".security/reports")).find(x=>x.startsWith("commit-"))!),"utf8"));
 return {root,repo,bin,env,run,report,name};
}
test("actual staged script scans Unicode and quoted filenames exactly",()=>{const x=setup();expect(x.run().exitCode).toBe(0);expect(x.report().incomplete).toEqual([]);expect(readFileSync(join(x.root,"args"),"utf8").split("\0")).toContain(x.name);});
test("index extraction failure is incomplete, never a fresh clean report",()=>{const x=setup("extraction-fail");expect(x.run().exitCode).toBe(0);expect(x.report().incomplete.length).toBeGreaterThan(0);});
test("malformed scanner JSON, invalid schema, execution failures and analysis errors stay incomplete",()=>{
 for(const fixture of ["semgrep-malformed","semgrep-schema","semgrep-oom","semgrep-errors","gitleaks-malformed","gitleaks-oom","hadolint-fail"]){const x=setup(fixture);expect(x.run().exitCode).toBe(0);expect(x.report().incomplete.length,fixture).toBeGreaterThan(0);}
});
test("actual staged kit issues clearance only when its scanner reports are complete",async()=>{
 for(const fixture of ["ok","semgrep-malformed","semgrep-schema","semgrep-oom","semgrep-errors","gitleaks-malformed","gitleaks-oom","hadolint-fail","extraction-fail"]){
 const x=setup(fixture,"src/a.ts");const neutral=join(x.root,"neutral");mkdirSync(neutral,{mode:0o700});const tree=Bun.spawnSync(["git","-C",x.repo,"write-tree"]).stdout.toString().trim();
 const files={"src/a.ts":"safe","Dockerfile":"FROM scratch\n",".security/config.json":"{}"};
 const gate=createMainWorkspaceSecurity({neutralRoot:neutral,scanPath:scan,kitIdentity:"trusted-test-kit",trustedPath:x.env.PATH!,endpoint:{uri:"unix:///tmp/validated.sock",socket:"/tmp/validated.sock"} as any,policy:{policyHash:"policy",files:[{path:".security/config.json",content:"{}",sha256:hash("{}")} ]},materializeStagedTree:async({root})=>{for(const [path,content] of Object.entries(files)){mkdirSync(join(root,path,".."),{recursive:true});writeFileSync(join(root,path),content);}return {treeSha:tree,files:Object.entries(files).map(([path,content])=>({path,sha256:hash(content),mode:"100644" as const}))};},run:(argv,opts)=>runCommand(argv,{...opts,env:{...opts.env,FIXTURE:fixture,SCAN_ARGS:join(x.root,"args")}})});
 expect((await gate.authorizeStagedTree({expectedTree:tree,paths:["src/a.ts"],policyHash:"policy",hookPlanDigest:"hooks"})).ok,fixture).toBe(fixture === "ok");
 }
});

test("production default runner scans a trusted installed 0644 kit using its trusted bash interpreter",async()=>{
 const x=setup("ok","src/a.ts");const kit=join(x.root,"installed-kit");cpSync(join(import.meta.dir,"../tools/security"),kit,{recursive:true});chmodSync(join(kit,"scan.sh"),0o644);
 writeFileSync(join(x.bin,"docker"),fakeDocker.replace("#!/usr/bin/env bash",`#!/usr/bin/env bash\nFIXTURE=ok\nSCAN_ARGS='${join(x.root,"args")}'`));chmodSync(join(x.bin,"docker"),0o700);
 const neutral=join(x.root,"neutral");mkdirSync(neutral,{mode:0o700});
 const gate=createMainWorkspaceSecurity({neutralRoot:neutral,scanPath:join(kit,"scan.sh"),kitIdentity:"trusted-install",trustedPath:x.env.PATH!,endpoint:{uri:"unix:///tmp/validated.sock",socket:"/tmp/validated.sock"} as any,policy:{policyHash:"policy",files:[{path:".security/config.json",content:"{}",sha256:hash("{}")} ]},materializeStagedTree:async()=>{throw new Error("unused staged producer");}});
 const r=await gate.scanEdit({path:"src/a.ts",content:"safe",contentHash:hash("safe"),policyHash:"policy"});expect(r.ok).toBe(true);expect(r.signals.available).toBe(true);expect(r.signals.incomplete).toBe(false);expect(r.warning).toBeUndefined();
});

test("the fake scanner uses a private lock instead of contending with live Go scans",()=>{
 const x=setup();
 expect(x.env.NEO_SEC_OSV_LOCK).toBe(join(x.root,"osv.lock"));
});
test("full and push inventories retain Unicode and quote filenames through the actual kit",()=>{
 for(const mode of ["full","push"]){const x=setup();expect(Bun.spawnSync(["git","-C",x.repo,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture"]).exitCode).toBe(0);
 if(mode === "push"){writeFileSync(join(x.repo,"src/second.ts"),"safe");Bun.spawnSync(["git","-C",x.repo,"add","--","src/second.ts"]);expect(Bun.spawnSync(["git","-C",x.repo,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","second"]).exitCode).toBe(0);}
 const r=Bun.spawnSync(["bash",scan,mode,x.repo,...(mode === "push"?["HEAD"]:[])],{env:x.env});expect(r.exitCode).toBe(0);expect(readFileSync(join(x.root,"args"),"utf8").split("\0")).toContain(x.name);}
});
test("full and push inventory failures produce incomplete reports",()=>{
 for(const [mode,fixture,label] of [["full","inventory-fail","nightly"],["push","inventory-fail","push"],["push","log-fail","push"]]){const x=setup(fixture);expect(Bun.spawnSync(["git","-C",x.repo,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture"]).exitCode).toBe(0);
 expect(Bun.spawnSync(["bash",scan,mode!,x.repo,...(mode === "push"?["HEAD"]:[])],{env:x.env}).exitCode).toBe(0);
 const report=JSON.parse(readFileSync(join(x.repo,".security/reports",readdirSync(join(x.repo,".security/reports")).find(p=>p.startsWith(`${label}-`))!),"utf8"));expect(report.incomplete.some((p:{tool:string})=>p.tool === "inventory")).toBe(true);}
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createMainWorkspaceSecurity, type SecurityPolicyFile, type WorkspaceSecurityDeps } from "../src/engine/main-workspace-security";
import { filterNew, type Finding } from "../tools/security/findings";
import { readVerifyCfg } from "../src/engine/verify-cfg";
import { runCommand } from "../src/engine/run-command";
const hash = (x: string | Uint8Array) => createHash("sha256").update(x).digest("hex");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive:true, force:true }); });
function setup(options: { report?: Record<string,unknown>; noReport?: boolean; incomplete?: boolean; high?: boolean; attack?: "symlink"|"hardlink"|"extra"|"gitconfig"; sourceFiles?:Record<string,string>; withoutBaseline?:boolean; timedOut?:boolean; baselinedHigh?:boolean; timeoutMs?:number; limits?: Pick<Partial<WorkspaceSecurityDeps>,"maxFindings"|"maxFindingChars"|"maxSnapshotBytes"|"maxSnapshotFiles"> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-neutral-test-")); roots.push(root);
  const policy: SecurityPolicyFile[] = [ {path:".security/config.json",content:"{}",sha256:hash("{}")}, {path:".security/baseline.json",content:'{"fingerprints":["old"]}',sha256:hash('{"fingerprints":["old"]}')} ];
  if(options.withoutBaseline)policy.pop();
  let calls = 0; let hostGitCalls=0; let scannedBody:string|undefined; let seenTimeout:number|undefined; let environment: Record<string,string> | undefined;
  let deps:WorkspaceSecurityDeps;
  const gate = createMainWorkspaceSecurity(deps={...options.limits, timeoutMs:options.timeoutMs, neutralRoot:root, scanPath:"/trusted/scan.sh", kitIdentity:"pinned-kit-v1", trustedPath:process.env.PATH!, endpoint:{uri:"unix:///tmp/test.sock",socket:"/tmp/test.sock"} as any,
    policy:{policyHash:"accepted",files:policy},
    materializeStagedTree: async ({root: target, expectedTree}) => {
      const files={"a.ts":"safe",...Object.fromEntries(policy.map(f=>[f.path,String(f.content)])),...options.sourceFiles};
      for(const [path,content] of Object.entries(files)){mkdirSync(join(target,path,".."),{recursive:true});writeFileSync(join(target,path),content);}
      if(options.attack === "symlink") symlinkSync("a.ts",join(target,"escape"));
      if(options.attack === "hardlink") linkSync(join(target,"a.ts"),join(target,"escape"));
      if(options.attack === "extra") writeFileSync(join(target,"escape"),"surprise");
      if(options.attack === "gitconfig"){mkdirSync(join(target,".git"));writeFileSync(join(target,".git/config"),'[core]\n hooksPath = /private/evil\n');}
      return {treeSha:expectedTree,files:Object.entries(files).map(([path,content])=>({path,sha256:hash(content),mode:"100644" as const}))};
    },
    run: async (argv, opts) => {
      seenTimeout=opts.timeoutMs;
      argv=argv[0] === "/bin/bash" ? argv.slice(1) : argv;
      expect(opts.cwd.startsWith(root)).toBe(true); expect(opts.replaceEnv).toBe(true);
      if(argv[0] === "git") {hostGitCalls++;return runCommand(argv, opts); }
      calls++; environment=opts.env;
      if(argv[1] === "file")scannedBody=readFileSync(String(argv[3]),"utf8");
      expect(argv[0]).toBe("/trusted/scan.sh");
      expect(statSync(opts.cwd).mode & 0o777).toBe(0o700);
      if(options.withoutBaseline)expect(existsSync(join(opts.cwd,".security/baseline.json"))).toBe(false);
      else { expect(readFileSync(join(opts.cwd,".security/baseline.json"),"utf8")).toBe(String(policy[1]!.content));
      expect(statSync(join(opts.cwd,".security/baseline.json")).mode & 0o222).toBe(0); }
      if(!options.noReport) {
        mkdirSync(join(opts.cwd,".security/reports"),{recursive:true});
        // Established reports are already normalized and baseline-filtered. Never parse stdout.
        writeFileSync(join(opts.cwd,".security/reports",`${argv[1] === "file" ? "write" : "commit"}-fresh.json`),JSON.stringify(options.report ?? {reportProtocol:"neo-security-report-v1",incomplete:options.incomplete ? [{tool:"semgrep",detail:"missing"}] : [],findings:filterNew([{tool:"semgrep",rule:"rule",severity:options.high||options.baselinedHigh?"high":"medium",file:"a.ts",line:1,message:"rule",fingerprint:options.baselinedHigh?"old":"new"} satisfies Finding],options.withoutBaseline?undefined:JSON.parse(readFileSync(join(opts.cwd,".security/baseline.json"),"utf8")))}));
      }
      return {exit:options.high?1:0,stdout:"secret scanner output must stay private",stderr:"",timedOut:options.timedOut ?? false,truncated:false,durationMs:1};
    },
  });
  return {root,gate,deps,policy,calls:()=>calls,hostGitCalls:()=>hostGitCalls,scannedBody:()=>scannedBody,seenTimeout:()=>seenTimeout,env:()=>environment};
}
test("edit scans exact bytes using accepted immutable baseline and exact trusted environment",async()=>{
 const x=setup(); const r=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});
 expect(r.ok).toBe(true);expect(r.signals.findings[0]?.severity).toBe("medium");expect(x.calls()).toBe(1);
 expect(x.env()?.NEO_SECURITY_DOCKER_HOST).toBe("unix:///tmp/test.sock");expect(x.env()?.HOME?.startsWith(x.root)).toBe(true);
 expect(x.env()?.DOCKER_HOST).toBeUndefined();expect(x.env()?.GIT_CONFIG_GLOBAL).toBe("/dev/null");
 expect(existsSync(join(x.root,"scan-"))).toBe(false);
});
test("new high blocks; missing and incomplete scans warn rather than fabricate clean",async()=>{
 for(const o of [{high:true},{noReport:true},{incomplete:true}]) {const x=setup(o);const r=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});expect(r.ok).toBe(!o.high);if(!o.high)expect(r.warning).toBeDefined();else expect(r.signals.findings[0]?.severity).toBe("high");}
});
test("changed bytes, changed policy and unsafe edit paths refuse before scanner",async()=>{
 const x=setup();for(const r of [{path:"../a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"},{path:".git/config",content:"safe",contentHash:hash("safe"),policyHash:"accepted"},{path:"a.ts",content:"changed",contentHash:hash("safe"),policyHash:"accepted"},{path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"other"}])expect((await x.gate.scanEdit(r)).ok).toBe(false);expect(x.calls()).toBe(0);
});
const treeOfSafe = async(extra:Record<string,string>={}) => {const files={"a.ts":"safe",".security/config.json":"{}",".security/baseline.json":'{"fingerprints":["old"]}',...extra};const r=mkdtempSync(join(tmpdir(),"neo-tree-"));roots.push(r);await runCommand(["git","init","--template=",r],{cwd:r});for(const [path,content] of Object.entries(files)){mkdirSync(join(r,path,".."),{recursive:true});writeFileSync(join(r,path),content);}await runCommand(["git","--literal-pathspecs","add","--force","--",...Object.keys(files)],{cwd:r});return (await runCommand(["git","write-tree"],{cwd:r})).stdout.trim();};
test("staged clearance binds actual tree, accepted policy and hook plan; unavailable cannot clear commit",async()=>{
 const tree=await treeOfSafe(); const x=setup();const req={expectedTree:tree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"};const r=await x.gate.authorizeStagedTree(req);expect(r.ok).toBe(true);if(r.ok)expect(r.clearance).toMatchObject({treeSha:tree,hookPlanDigest:"hook",policyHash:"accepted"});
 expect((await x.gate.authorizeStagedTree({...req,expectedTree:"0".repeat(40)})).ok).toBe(false);
 for(const opts of [{noReport:true},{incomplete:true},{high:true}])expect((await setup(opts).gate.authorizeStagedTree(req)).ok).toBe(false);
});
test("staged producer symlinks, hardlinks and unmanifested files refuse before scanning",async()=>{
 const tree=await treeOfSafe();for(const attack of ["symlink","hardlink","extra","gitconfig"] as const){const x=setup({attack});expect((await x.gate.authorizeStagedTree({expectedTree:tree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(false);expect(x.calls()).toBe(0);expect(x.hostGitCalls()).toBe(0);}
});

test("staged baseline changes and additions never clear a commit under old accepted policy",async()=>{
 const sourceFiles={".security/baseline.json":'{"fingerprints":["new"]}'};
 const expectedTree=await treeOfSafe(sourceFiles);
 for(const withoutBaseline of [false,true]){const x=setup({sourceFiles,withoutBaseline});const r=await x.gate.authorizeStagedTree({expectedTree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"});expect(r.ok).toBe(false);expect(x.calls()).toBe(0);}
});
test("staged forged reports cannot produce scanner evidence",async()=>{
 const sourceFiles={".security/reports/commit-zzzz.json":'{"findings":[],"incomplete":false}'};
 const expectedTree=await treeOfSafe(sourceFiles);const x=setup({sourceFiles,noReport:true});
 expect((await x.gate.authorizeStagedTree({expectedTree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(false);expect(x.calls()).toBe(1);
});
test("timeout ignores even a report and cannot authorize staged commit",async()=>{
 const x=setup({timedOut:true});const edit=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});expect(edit.ok).toBe(true);expect(edit.signals.available).toBe(false);expect(edit.warning).toBeDefined();
 expect((await x.gate.authorizeStagedTree({expectedTree:await treeOfSafe(),paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(false);
});

test("established baseline filtering preserves known high fingerprints without blocking",async()=>{
 const x=setup({baselinedHigh:true});const r=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});expect(r.ok).toBe(true);expect(r.signals.available).toBe(true);expect(r.signals.findings).toEqual([]);expect(x.policy[1]?.sha256).toBe(hash('{"fingerprints":["old"]}'));
});

test("edit bytes and identities are frozen before the first asynchronous snapshot step",async()=>{
 const x=setup();const content=new Uint8Array(Buffer.from("safe"));const input={path:"a.ts",content,contentHash:hash("safe"),policyHash:"accepted"};const pending=x.gate.scanEdit(input);
 content.set(Buffer.from("evil"));input.path="changed.ts";input.contentHash=hash("evil");input.policyHash="changed";
 const r=await pending;expect(r.ok).toBe(true);expect(x.scannedBody()).toBe("safe");expect(r.contentHash).toBe(hash("safe"));expect(r.policyHash).toBe("accepted");
});

test("invalid optional bounds refuse configuration rather than hiding a known high finding",()=>{
 for(const key of ["maxFindings","maxFindingChars","maxSnapshotBytes","maxSnapshotFiles"] as const)for(const value of [0,-1,NaN,Infinity,1.5])expect(()=>setup({high:true,limits:{[key]:value}})).toThrow(/positive safe integer/);
});
test("factory freezes scanner authority and policy before asynchronous edit work",async()=>{
 const x=setup();const pending=x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});
 x.deps.scanPath="/private/evil.sh";x.deps.trustedPath="/private";x.deps.kitIdentity="";x.deps.endpoint={uri:"unix:///evil",socket:"/evil"} as any;x.deps.policy.policyHash="changed";
 const r=await pending;expect(r.ok).toBe(true);expect(r.signals.available).toBe(true);expect(x.env()?.NEO_SECURITY_DOCKER_HOST).toBe("unix:///tmp/test.sock");
});

test("existing security config timeout zero reaches the service runner unchanged",async()=>{
 const cfg=readVerifyCfg({},"/trusted");expect(cfg.securitySignals.timeoutMs).toBe(0);const x=setup({timeoutMs:cfg.securitySignals.timeoutMs});const r=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});expect(r.ok).toBe(true);expect(x.seenTimeout()).toBe(0);
});

const invalidReports: Record<string,unknown>[] = [
 ...[{severity:["low"],tool:"semgrep"},{severity:"low",tool:["semgrep"]}].map(fields=>({reportProtocol:"neo-security-report-v1",incomplete:[],findings:[{...fields,file:"a.ts",line:1,message:"m",rule:"r",fingerprint:"abc"}]})),
 {findings:[],incomplete:[]},
 {reportProtocol:"old",findings:[],incomplete:[]},
 {reportProtocol:"neo-security-report-v1",findings:[]},
 ...[false,true,null,{},[null],[{tool:"semgrep"}],[{tool:1,detail:"missing"}]].map(incomplete=>({reportProtocol:"neo-security-report-v1",findings:[],incomplete})),
 ...[null,{},[null],[{}],[{severity:"unknown",file:"a.ts",line:1,message:"m",tool:"semgrep",rule:"r",fingerprint:"abc"}]].map(findings=>({reportProtocol:"neo-security-report-v1",findings,incomplete:[]})),
];
test("old or malformed reports cannot clear commits and retain edit warning semantics regardless of kit identity",async()=>{
 const expectedTree=await treeOfSafe();
 for(const report of invalidReports){
  const x=setup({report});
  const edit=await x.gate.scanEdit({path:"a.ts",content:"safe",contentHash:hash("safe"),policyHash:"accepted"});
  expect(edit.ok).toBe(true);expect(edit.warning).toBeDefined();expect(edit.signals.available).toBe(false);expect(edit.signals.incomplete).toBe(true);
  expect((await x.gate.authorizeStagedTree({expectedTree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(false);
 }
}, 30_000);
test("literal colon and Git pathspec filenames retain their exact staged tree identity",async()=>{
 const sourceFiles={":literal.ts":"colon",":(glob)*.ts":"pathspec","[x].ts":"brackets"};
 const expectedTree=await treeOfSafe(sourceFiles);const x=setup({sourceFiles});
 expect((await x.gate.authorizeStagedTree({expectedTree,paths:Object.keys(sourceFiles),hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(true);
});

test("array-valued severity and tool cannot authorize an actual staged workspace commit",async()=>{
 const expectedTree=await treeOfSafe();
 for(const fields of [{severity:["low"],tool:"semgrep"},{severity:"low",tool:["semgrep"]}]){
  const report={reportProtocol:"neo-security-report-v1",incomplete:[],findings:[{...fields,file:"a.ts",line:1,message:"m",rule:"r",fingerprint:"abc"}]};
  const x=setup({report});
  expect((await x.gate.authorizeStagedTree({expectedTree,paths:["a.ts"],hookPlanDigest:"hook",policyHash:"accepted"})).ok).toBe(false);
  expect(x.calls()).toBe(1);
 }
});

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecuritySignals, WORKSPACE_SECURITY_REPORT_PROTOCOL } from "../src/engine/security-signals";

const roots: string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
// Both scanner tools are deterministic local fixtures; no Docker daemon is contacted.
function scanFixture(scanner: "current"|"legacy", findings: "current"|"legacy") {
 const root=mkdtempSync(join(tmpdir(),"neo-protocol-scan-"));roots.push(root);
 const repo=join(root,"repo"),kit=join(root,"kit"),bin=join(root,"bin");
 for(const dir of [join(repo,".security"),kit,bin])mkdirSync(dir,{recursive:true});
 writeFileSync(join(repo,".security/config.json"),"{}");writeFileSync(join(repo,"a.ts"),"safe");
 expect(Bun.spawnSync(["git","init","--template=",repo]).exitCode).toBe(0);
 let scan=readFileSync(join(import.meta.dir,"../tools/security/scan.sh"),"utf8");
 // Legacy scan.sh did not select a report protocol, even after findings.ts was upgraded.
 if(scanner === "legacy")scan=scan.replace("--report-protocol neo-security-report-v1 ","");
 writeFileSync(join(kit,"scan.sh"),scan);
 writeFileSync(join(kit,"lib.sh"),`SEC_KIT="${kit}"
SEC_SEMGREP_CTR=semgrep; SEC_GITLEAKS_CTR=gitleaks; SEMGREP_IMAGE=fake; GITLEAKS_IMAGE=fake
sec_have_docker(){ return 0; }
sec_warn(){ echo "$*" >&2; }
sec_scannable(){ return 0; }
sec_warm(){ return 0; }
sec_stage(){ echo fixture; }
sec_unstage(){ return 0; }
`);
 writeFileSync(join(kit,"rules.ts"),'console.log("--config=fake")');
 if(findings === "current")symlinkSync(join(import.meta.dir,"../tools/security/findings.ts"),join(kit,"findings.ts"));
 else writeFileSync(join(kit,"findings.ts"),`// Old writer recognizes --out but has no versioned-report support.
const args=process.argv.slice(2);const out=args[args.indexOf("--out")+1];
await Bun.write(out,JSON.stringify({findings:[],incomplete:[]}));`);
 writeFileSync(join(bin,"docker"),`#!/bin/bash
case "$*" in
 *"semgrep scan"*) printf '{"results":[]}' ;;
 *" cat "*) printf '[]' ;;
esac
exit 0
`);chmodSync(join(bin,"docker"),0o700);
 const now=Date.now();
 const r=Bun.spawnSync(["bash",join(kit,"scan.sh"),"file",repo,join(repo,"a.ts")],{env:{...process.env,PATH:`${bin}:${process.env.PATH}`}});
 expect(r.exitCode).toBe(0);
 return {repo,now};
}
test("mixed installed kits never establish strict compatibility; legacy canonical reads still work",()=>{
 for(const [scanner,findings] of [["legacy","current"],["current","legacy"]] as const){
  const {repo,now}=scanFixture(scanner,findings);
  expect(readSecuritySignals(repo,"write",now,{strictWorkspaceReport:true})).toEqual({available:false,incomplete:true,findings:[]});
  expect(readSecuritySignals(repo,"write",now)).toEqual({available:true,incomplete:false,findings:[]});
 }
});
test("updated scan selects the supported complete report protocol explicitly",()=>{
 const {repo,now}=scanFixture("current","current");
 expect(WORKSPACE_SECURITY_REPORT_PROTOCOL).toBe("neo-security-report-v1");
 expect(readSecuritySignals(repo,"write",now,{strictWorkspaceReport:true})).toEqual({available:true,incomplete:false,findings:[]});
});

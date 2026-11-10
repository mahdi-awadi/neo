/** W8 neutral security snapshots. The host never receives or opens a private checkout path.
 * Producers supply exact edited bytes or a confined immutable staged-tree export. Only the
 * installed security kit executes on the host; its existing reports already apply filterNew.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile, chmod } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { runCommand } from "./run-command";
import { readSecuritySignals, UNAVAILABLE_SECURITY_SIGNALS } from "./security-signals";
import type { SecuritySignals } from "./review";
import type { ValidatedLocalDockerEndpoint, WorkspaceCommitClearance } from "./main-check-executor";

export interface SecurityPolicyFile { path: string; content: string | Uint8Array; sha256: string }
export interface SecurityTreeFile { path: string; sha256: string; mode: "100644" | "100755" }
export interface WorkspaceSecurityDeps {
  /** Engine-owned neutral directory; not SDK/private-checkout writable. */
  neutralRoot: string;
  /** Installed trusted kit, never a path from tool JSON or a private checkout. */
  scanPath: string;
  /** Diagnostic installed-kit identity. Compatibility is proven by the report protocol. */
  kitIdentity: string;
  trustedPath: string;
  /** Engine-selected trusted interpreter, never project/tool JSON. Source installs preserve 0644. */
  trustedBash?: string;
  endpoint: ValidatedLocalDockerEndpoint;
  policy: { policyHash: string; files: readonly SecurityPolicyFile[] };
  /** Required confined Git producer. Writes an immutable full tree (no .git) to root and
   * identifies every file. It must not execute Git against the private clone on the host. */
  materializeStagedTree(input: { root: string; expectedTree: string; paths: readonly string[] }): Promise<{ treeSha: string; files: readonly SecurityTreeFile[] }>;
  run?: typeof runCommand;
  timeoutMs?: number;
  maxSnapshotBytes?: number;
  maxSnapshotFiles?: number;
  maxFindings?: number;
  maxFindingChars?: number;
}
export interface WorkspaceEditScanInput { path: string; content: string | Uint8Array; contentHash: string; policyHash: string }
export interface WorkspaceEditScanResult { ok: boolean; contentHash: string; policyHash: string; signals: SecuritySignals; warning?: string; reason?: string }
export interface WorkspaceStagedScanInput { expectedTree: string; paths: readonly string[]; hookPlanDigest: string; policyHash: string }
export type WorkspaceStagedScanResult = { ok: true; clearance: WorkspaceCommitClearance } | { ok: false; reason: string };
const digest = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const safe = (p: string) => p.length > 0 && !isAbsolute(p) && !p.includes("\\") && !/[\x00-\x1f\x7f]/.test(p) && p.split("/").every(x => x !== "" && x !== "." && x !== ".." && x.toLowerCase() !== ".git");
const blocking = (s: SecuritySignals) => s.findings.some(f => /^(high|critical)$/i.test(f.severity));

export function createMainWorkspaceSecurity(d: WorkspaceSecurityDeps) {
  d={...d,endpoint:{...d.endpoint},policy:{...d.policy,files:[...d.policy.files]}};
  const trustedBash=d.trustedBash ?? "/bin/bash";
  const positive=(name:string,value:number|undefined,fallback:number)=>{
    if(value===undefined)return fallback;
    if(!Number.isSafeInteger(value)||value<=0)throw new Error(`${name} must be a positive safe integer`);
    return value;
  };
  if(d.timeoutMs!==undefined && (!Number.isSafeInteger(d.timeoutMs)||d.timeoutMs<0))throw new Error("timeoutMs must be a nonnegative safe integer");
  // Capture accepted inputs by value: later worker/config mutations cannot redefine a proof.
  const policyHash = d.policy.policyHash;
  const policy = d.policy.files.map(f => ({ ...f, content: Buffer.from(f.content) }));
  const runner = d.run ?? runCommand;
  const maxBytes = positive("maxSnapshotBytes",d.maxSnapshotBytes,268435456);
  const maxFiles = positive("maxSnapshotFiles",d.maxSnapshotFiles,100000);
  const maxFindings=positive("maxFindings",d.maxFindings,100);
  const maxFindingChars=positive("maxFindingChars",d.maxFindingChars,1000);
  async function snapshot<T>(fn: (root: string, env: Record<string,string>) => Promise<T>): Promise<T> {
    const parent = resolve(d.neutralRoot);
    const st = await lstat(parent);
    if (!st.isDirectory() || st.isSymbolicLink() || await realpath(parent) !== parent || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) throw new Error("untrusted neutral root");
    if (!isAbsolute(trustedBash) || !isAbsolute(d.scanPath) || !d.kitIdentity || !d.trustedPath || !/^unix:\/\/\//.test(d.endpoint.uri) || d.endpoint.uri !== `unix://${d.endpoint.socket}`) throw new Error("missing trusted scanner authority");
    const operationRoot = await mkdtemp(join(parent,"scan-"));
    const root=join(operationRoot,"tree");
    await mkdir(root,{mode:0o700});
    try {
      const home=join(operationRoot,"home"), config=join(home,"docker");
      await mkdir(config,{recursive:true,mode:0o700});
      const env = {PATH:d.trustedPath,HOME:home,LANG:"C.UTF-8",LC_ALL:"C.UTF-8",TMPDIR:home,
        GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null",GIT_ATTR_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0",GIT_CEILING_DIRECTORIES:operationRoot,
        NEO_SECURITY_DOCKER_HOST:d.endpoint.uri,NEO_SECURITY_DOCKER_CONFIG:config};
      return await fn(root,env);
    } finally { await rm(operationRoot,{recursive:true,force:true}); }
  }
  async function git(root:string,env:Record<string,string>,args:string[]) {
    const r=await runner(["git",...args],{cwd:root,env,replaceEnv:true,maxOutputChars:4096,timeoutMs:d.timeoutMs});
    if(r.spawnError || r.timedOut || r.truncated || r.exit !== 0) throw new Error("neutral Git failed");
    return r.stdout.trim();
  }
  async function put(root:string,path:string,content:Uint8Array,mode=0o600) {
    if(!safe(path)) throw new Error("unsafe snapshot path");
    await mkdir(join(root,path,".."),{recursive:true,mode:0o700});
    await writeFile(join(root,path),content,{flag:"wx",mode});
  }
  async function accepted(root:string) {
    if (!policyHash || !policy.some(f=>f.path === ".security/config.json")) throw new Error("accepted security configuration missing");
    // An absent accepted baseline means no baseline. A worker may never supply its own.
    for(const path of [".security/config.json",".security/baseline.json",".security/rules"]) await rm(join(root,path),{recursive:true,force:true});
    const seen=new Set<string>();
    for(const f of policy) {
      if(seen.has(f.path) || !safe(f.path) || !(/^\.security\/(?:config\.json|baseline\.json|rules\/.+)$/.test(f.path)) || digest(f.content)!==f.sha256) throw new Error("invalid accepted security input");
      seen.add(f.path);
      // The staged tree may have its own settings. Only the captured accepted policy governs scanning.
      await mkdir(join(root,f.path,".."),{recursive:true,mode:0o700});
      const target=join(root,f.path);
      try {const s=await lstat(target);if(!s.isFile()||s.nlink!==1)throw new Error("unsafe policy target");await rm(target);}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
      await writeFile(target,f.content,{flag:"wx",mode:0o400});
    }
  }
  async function scan(root:string,env:Record<string,string>,mode:"file"|"staged",path?:string):Promise<SecuritySignals> {
    await accepted(root);
    // Staged source may itself track old/forged report files. Only this invocation can
    // supply evidence; it cannot inherit reports from the producer.
    await rm(join(root,".security/reports"),{recursive:true,force:true});
    await mkdir(join(root,".security/reports"),{recursive:true,mode:0o700});
    const now=Date.now();
    const r=await runner([trustedBash,d.scanPath,mode,root,...(path?[join(root,path)]:[])],{cwd:root,env,replaceEnv:true,timeoutMs:d.timeoutMs,maxOutputChars:4096});
    if(r.spawnError || r.timedOut || (r.exit !== 0 && r.exit !== 1)) return {...UNAVAILABLE_SECURITY_SIGNALS,incomplete:true};
    const s=readSecuritySignals(root,mode === "file"?"write":"commit",now,{strictWorkspaceReport:true});
    // Exit 0 alone is never evidence: Docker-outage legacy mode emits only a warning.
    if(!s.available)return {...s,incomplete:true};
    // Keep high/critical visible when bounding a report. Cutting findings is incomplete,
    // never sufficient for commit authorization. Messages are the kit's redacted text.
    const findings=[...s.findings].sort((a,b)=>Number(/^(high|critical)$/i.test(b.severity))-Number(/^(high|critical)$/i.test(a.severity))).slice(0,maxFindings).map(f=>({...f,text:f.text.slice(0,maxFindingChars),...(f.file?{file:f.file.slice(0,maxFindingChars)}:{})}));
    return {...s,incomplete:s.incomplete||s.findings.length>maxFindings,findings};
  }
  async function validateTree(root:string,files:readonly SecurityTreeFile[]) {
    const rootFacts=await lstat(root);
    if(!rootFacts.isDirectory() || rootFacts.isSymbolicLink() || rootFacts.uid!==process.getuid?.() || await realpath(root)!==root)throw new Error("untrusted materialized root");
    if(files.length>maxFiles)throw new Error("snapshot file limit");
    const expected=new Map<string,SecurityTreeFile>();
    for(const f of files){if(!safe(f.path)||f.path.startsWith(".engine-home/")||expected.has(f.path)|| !["100644","100755"].includes(f.mode))throw new Error("invalid tree manifest");expected.set(f.path,f);}
    let bytes=0,count=0,entries=0;
    async function walk(dir:string,prefix="") {
      for(const name of await readdir(dir)) {
        if(++entries>maxFiles*4)throw new Error("snapshot entry limit");
        const path=prefix?`${prefix}/${name}`:name;
        if(!safe(path))throw new Error("unsafe materialized path");
        const st=await lstat(join(root,path));
        if(st.isSymbolicLink() || st.uid !== process.getuid?.())throw new Error("untrusted materialized file");
        if(st.isDirectory()){await walk(join(root,path),path);continue;}
        const f=expected.get(path);
        if(!st.isFile()||st.nlink!==1||!f || ++count>maxFiles || (bytes+=st.size)>maxBytes)throw new Error("invalid materialized tree");
        if(digest(await readFile(join(root,path)))!==f.sha256 || ((st.mode & 0o111)!==0)!==(f.mode === "100755"))throw new Error("tree content mismatch");
        expected.delete(path);
      }
    }
    await walk(root);if(expected.size)throw new Error("missing manifest file");
  }
  return {
    async scanEdit(input:WorkspaceEditScanInput):Promise<WorkspaceEditScanResult> {
      input={path:input.path,content:Buffer.from(input.content),contentHash:input.contentHash,policyHash:input.policyHash};
      const base={contentHash:input.contentHash,policyHash:input.policyHash};
      if(input.policyHash!==policyHash || digest(input.content)!==input.contentHash || !safe(input.path) || input.path.startsWith(".security/") || input.path.startsWith(".engine-home/") || Buffer.byteLength(input.content)>maxBytes) return {...base,ok:false,signals:UNAVAILABLE_SECURITY_SIGNALS,reason:"edit identity or path mismatch"};
      try {return await snapshot(async(root,env)=>{
        await put(root,input.path,Buffer.from(input.content));await git(root,env,["init","--template=",root]);
        const signals=await scan(root,env,"file",input.path);
        return {...base,ok:!blocking(signals),signals,...(!signals.available||signals.incomplete?{warning:"security signals unavailable or incomplete"}:{})};
      });}catch{return {...base,ok:false,signals:UNAVAILABLE_SECURITY_SIGNALS,reason:"neutral security snapshot refused"};}
    },
    async authorizeStagedTree(input:WorkspaceStagedScanInput):Promise<WorkspaceStagedScanResult> {
      input={...input,paths:[...input.paths]};
      if(input.policyHash!==policyHash || !/^[0-9a-f]{40,64}$/.test(input.expectedTree) || !input.hookPlanDigest || input.paths.some(p=>!safe(p)))return {ok:false,reason:"staged security identity mismatch"};
      try {return await snapshot(async(root,env)=>{
        const manifest=await d.materializeStagedTree({root,expectedTree:input.expectedTree,paths:input.paths});
        if(manifest.treeSha!==input.expectedTree)throw new Error("wrong staged tree");
        await validateTree(root,manifest.files);
        // Security inputs committed by the worker must themselves remain the accepted policy.
        // Scanning under an old baseline is insufficient if the commit changes that baseline.
        const stagedPolicy=new Map(manifest.files.filter(f=>f.path === ".security/config.json" || f.path === ".security/baseline.json" || f.path.startsWith(".security/rules/")).map(f=>[f.path,f.sha256]));
        for(const f of policy){if(stagedPolicy.get(f.path)!==f.sha256)throw new Error("staged policy differs from accepted policy");stagedPolicy.delete(f.path);}
        if(stagedPolicy.size)throw new Error("unaccepted staged security policy");
        await git(root,env,["init","--template=",root]);
        // No user attributes, filters, hooks or excludes: index exactly these verified bytes.
        await git(root,env,["--literal-pathspecs","-c","core.attributesFile=/dev/null","-c","core.excludesFile=/dev/null","-c","core.autocrlf=false","add","--force","--",...manifest.files.map(f=>f.path)]);
        if(await git(root,env,["write-tree"])!==input.expectedTree)throw new Error("staged tree hash mismatch");
        const signals=await scan(root,env,"staged");
        if(!signals.available||signals.incomplete||blocking(signals))return {ok:false as const,reason:"staged security signals blocked, unavailable or incomplete"};
        return {ok:true as const,clearance:{treeSha:input.expectedTree,hookPlanDigest:input.hookPlanDigest,policyHash,signals}};
      });}catch{return {ok:false,reason:"neutral staged security snapshot refused"};}
    },
  };
}

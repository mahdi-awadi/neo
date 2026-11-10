/** Engine-owned curl adapter. Numeric CONNECT_TO preserves original TLS/Host and NO_PROXY.
 * Requires curl >=8.12.1, no fallback and no executable discovery inside SDK vendor trees. */
import {readFileSync,realpathSync,statSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {isAbsolute,resolve,sep,join,dirname} from 'node:path';
import {rootCertificates} from 'node:tls';
import {X509Certificate} from 'node:crypto';
import {runCommand} from './run-command';
import {isPublicResearchAddress,parseResearchUrl,type PinnedResearchRequest,type ResearchResponse} from './main-workspace-fetch';
export interface CurlWorkspaceTransportDeps {
  /** Composition root resolves a reviewed engine PATH or explicit configured absolute executable. */
  executable:string;cwd:string;scratchDirectory:string;privateRoots:readonly string[];
  /** Snapshot from engine configuration, never binding.env or worker JSON. Only routing/trust keys survive. */
  env:Readonly<Record<string,string | undefined>>;
  run?:typeof runCommand;
}
function trustedPath(path:string,roots:readonly string[]):string {
  if(!isAbsolute(path) || resolve(path)!==path || realpathSync(path)!==path || roots.some(root=>path===root || path.startsWith(root+sep))) throw Error('Research requires an engine-owned canonical path');
  return path;
}
/** Check the executable and every ancestor under the engine/root ownership policy.
 * Root-owned sticky temporary directories preserve trusted child ownership. These checks
 * detect identity/mode changes at each execution boundary; they do not claim atomic exec. */
function executableIdentity(binary:string):string {
  const owner=process.geteuid?.() ?? process.getuid?.();
  if(owner===undefined)throw Error('Research executable ownership unavailable');
  const identities:string[]=[];
  let path=binary,childOwner:bigint|undefined;
  for(;;) {
    const info=statSync(path,{bigint:true}),mode=Number(info.mode);
    if(info.uid!==0n && info.uid!==BigInt(owner))throw Error('Untrusted research executable owner');
    if(path===binary) {
      if(!info.isFile() || (mode&0o111)===0 || (mode&0o022)!==0)throw Error('Untrusted research executable');
    } else {
      const protectedSticky=info.uid===0n && (mode&0o1000)!==0 && childOwner!==undefined && (childOwner===0n || childOwner===BigInt(owner));
      if(!info.isDirectory() || ((mode&0o022)!==0 && !protectedSticky))throw Error('Replaceable research executable ancestor');
    }
    identities.push([path,info.dev,info.ino,info.uid,info.gid,info.mode,
      ...(path===binary?[info.size,info.mtimeNs,info.ctimeNs]:[])].join(':'));
    if(path==='/')break;
    childOwner=info.uid;path=dirname(path);
  }
  return identities.join('\n');
}
const routing=['http_proxy','https_proxy','all_proxy','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','no_proxy','NO_PROXY'] as const;
function transportEnvironment(source:Readonly<Record<string,string|undefined>>):Record<string,string> {
  const env:Record<string,string>={LANG:'C.UTF-8'};
  for(const name of routing) {
    const value=source[name];if(value===undefined)continue;
    if(/[\x00-\x20\x7f]/.test(value))throw Error('Unsupported research proxy configuration');
    if(!/no_proxy/i.test(name) && value) {
      let url:URL;try{url=new URL(value);}catch{throw Error('Unsupported research proxy configuration');}
      if(!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname!=='/') throw Error('Unsupported research proxy configuration');
    }
    // curl deliberately ignores uppercase HTTP_PROXY; refusing avoids silently changing routing.
    if(name==='HTTP_PROXY' && value && source.http_proxy!==value) throw Error('Uppercase HTTP proxy is unrepresentable');
    env[name]=value;
  }
  if(source.SSL_CERT_DIR || source.CURL_SSL_BACKEND || source.SSLKEYLOGFILE)throw Error('Unsupported research trust configuration');
  if(source.CURL_CA_BUNDLE && source.SSL_CERT_FILE && source.CURL_CA_BUNDLE!==source.SSL_CERT_FILE)throw Error('Conflicting research trust configuration');
  return env;
}
function certificates(path:string,roots:readonly string[],max:number):string {
  trustedPath(path,roots);const stat=statSync(path);
  if(!stat.isFile() || stat.size>max)throw Error('Unsupported research CA file');
  const text=readFileSync(path,'utf8');const blocks=text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if(!blocks?.length || text.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,'').trim()) throw Error('Unsupported research CA material');
  for(const block of blocks)new X509Certificate(block);
  return blocks.join('\n')+'\n';
}
export function createCurlWorkspaceTransport(deps:CurlWorkspaceTransportDeps):(input:PinnedResearchRequest)=>Promise<ResearchResponse> {
  // Freeze authority at construction; no worker environment can replace proxy, trust or executable.
  const source=Object.freeze({...deps.env}),roots=deps.privateRoots.map(root=>resolve(root));
  const binary=trustedPath(deps.executable,roots),cwd=trustedPath(deps.cwd,roots),scratch=trustedPath(deps.scratchDirectory,roots);
  const identity=executableIdentity(binary);
  const run=deps.run ?? runCommand;
  return async input=>{
    const checkpoint=()=>{input.assertCurrent();if(input.signal.aborted)throw Error('Research transport cancelled');trustedPath(binary,roots);if(executableIdentity(binary)!==identity)throw Error('Research executable identity changed');};
    checkpoint();const env=transportEnvironment(source);
    if(!isPublicResearchAddress(input.address))throw Error('Invalid research pin');
    const url=parseResearchUrl(input.url);
    if(!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port)throw Error('Unsupported research URL');
    let folder:string|undefined;
    try {
      const base=source.CURL_CA_BUNDLE || source.SSL_CERT_FILE;
      if(base || source.NODE_EXTRA_CA_CERTS) {
        let pem=base ? certificates(base,roots,input.limits.maxFetchTrustBytes) : rootCertificates.join('\n')+'\n';
        if(source.NODE_EXTRA_CA_CERTS)pem+=certificates(source.NODE_EXTRA_CA_CERTS,roots,input.limits.maxFetchTrustBytes);
        if(Buffer.byteLength(pem)>input.limits.maxFetchTrustBytes)throw Error('Research trust budget exceeded');
        folder=mkdtempSync(join(scratch,'neo-research-ca-'));
        const bundle=join(folder,'ca.pem');writeFileSync(bundle,pem,{mode:0o600});env.CURL_CA_BUNDLE=bundle;env.SSL_CERT_FILE=bundle;
      }
      const options={cwd,env,replaceEnv:true,signal:input.signal,timeoutMs:input.timeoutMs,maxOutputChars:input.limits.maxFetchOutputChars};
      checkpoint();const version=await run([binary,'-q','--version'],{...options,maxOutputChars:input.limits.maxFetchMetadataBytes});
      checkpoint();
      const match=/^curl (\d+)\.(\d+)\.(\d+)\b/.exec(version.stdout);
      const supported=match && (Number(match[1])>8 || Number(match[1])===8 && (Number(match[2])>12 || Number(match[2])===12 && Number(match[3])>=1));
      if(version.exit!==0 || version.spawnError || version.timedOut || version.truncated || !supported
        || !/^Protocols:.*\bhttp\b.*\bhttps\b/m.test(version.stdout)
        || !['SSL','IPv6','HTTPS-proxy'].every(feature=>new RegExp(`^Features:.*\\b${feature}\\b`,'m').test(version.stdout))) throw Error('Supported trusted curl unavailable');
      const host=url.hostname,port=url.protocol==='https:'?'443':'80';
      const address=input.address.includes(':')?`[${input.address}]`:input.address;
      const argv=[binary,'-q','--silent','--globoff','--proto','=http,https','--proto-redir','=http,https',
        ...(env.CURL_CA_BUNDLE?['--cacert',env.CURL_CA_BUNDLE,'--proxy-cacert',env.CURL_CA_BUNDLE]:[]),
        '--request','GET','--connect-to',`${host}:${port}:${address}:${port}`,'--proxytunnel',
        '--max-redirs','0','--retry','0','--max-filesize',String(input.limits.maxFetchBytes),
        '--header','Accept-Encoding: identity','--header','Accept: text/*, application/json, application/xml',
        '--write-out','%{stderr}%{json}','--url',url.href];
      checkpoint();const result=await run(argv,options);checkpoint();
      if(result.exit!==0 || result.spawnError || result.timedOut || result.truncated
        || Buffer.byteLength(result.stderr)>input.limits.maxFetchMetadataBytes
        || Buffer.byteLength(result.stdout)>input.limits.maxFetchBytes || result.stdout.includes('\ufffd')) throw Error('Research transport unavailable');
      let metadata:Record<string,unknown>;
      try{metadata=JSON.parse(result.stderr);}catch{throw Error('Invalid research metadata');}
      const status=metadata?.response_code,type=metadata?.content_type,location=metadata?.redirect_url,size=metadata?.size_download;
      if(!Number.isInteger(status) || Number(status)<100 || Number(status)>599 || typeof type!=='string' || typeof location!=='string'
        || typeof size!=='number' || !Number.isFinite(size) || size<0 || size>input.limits.maxFetchBytes || size!==Buffer.byteLength(result.stdout)
        || Buffer.byteLength(location)>input.limits.maxUrlChars)throw Error('Invalid research metadata');
      return {status:Number(status),contentType:type,text:result.stdout,...(location?{location}:{})};
    } finally {if(folder)rmSync(folder,{recursive:true,force:true});}
  };
}

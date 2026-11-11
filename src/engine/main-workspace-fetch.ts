/** Governed public GETs. No worker-controlled transport options or ambient credentials. */
import {lookup} from 'node:dns/promises';
import {MIMEType} from 'node:util';
import {BlockList,isIP} from 'node:net';
import {startLimitTimer} from './limits';
import {findSecret} from './secret-patterns';
import {redactUrls} from './producers/probe';
import {readWorkspaceToolsCfg, type WorkspaceToolsCfg} from './parallel-cfg';
import type {WorkspaceToolBinding} from './main-workspace-tools';

export interface PinnedResearchRequest {
  assertCurrent(): void;
  url: string; address: string; signal: AbortSignal; timeoutMs: number;
  limits: Readonly<WorkspaceToolsCfg>;
}
export interface ResearchResponse {status:number;contentType:string;text:string;location?:string}
export interface WorkspaceFetchDeps<Binding extends {source: string} = WorkspaceToolBinding> {
  limits: Partial<WorkspaceToolsCfg>;
  /** Required engine policy checks include enabled/source/network restrictions and exact domain/admin rules.
   * A general public-network classification must never override an explicit destination denial. */
  assertAllowed(binding: Binding, url: URL): void;
  assertCurrent(binding: Binding): void;
  /** Composition root invokes the ordinary canonical WebFetch governor, including approval timeout. */
  authorize(binding:Binding, request:{tool:'WebFetch';input:{url:string}}, signal:AbortSignal):Promise<void>;
  request(input:PinnedResearchRequest):Promise<ResearchResponse>;
  lookup?: (hostname:string)=>Promise<readonly {address:string;family:number}[]>;
}
// Conservatively omit IANA special-purpose IPv4, including documentation, benchmark,
// shared, multicast and future-use space. IPv6 accepts ordinary global unicast only,
// omitting IANA special-use/transition allocations to prevent embedded IPv4 bypasses.
const denied4=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],['192.175.48.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as const) denied4.addSubnet(address,prefix,'ipv4');
const global6=new BlockList();global6.addSubnet('2000::',3,'ipv6');
const denied6=new BlockList();
for(const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20],['2620:4f:8000::',48]] as const) denied6.addSubnet(address,prefix,'ipv6');
export function isPublicResearchAddress(address:string):boolean {
  const family=isIP(address);
  return family===4 ? !denied4.check(address,'ipv4') : family===6 && !address.includes('%') && global6.check(address,'ipv6') && !denied6.check(address,'ipv6');
}
/** WHATWG parsing failures contain caller input on some runtimes; never expose those errors. */
export function parseResearchUrl(raw:string,base?:URL):URL {
  try{return new URL(raw,base);}catch{throw Error('Unsupported research URL');}
}
function decodedResearchUrl(raw:string):string {
  let decoded=raw;
  // Reject deep/invalid encoding rather than allow a credential hidden behind another decoder.
  for(let depth=0;depth<4;depth++) {
    if(!decoded.includes('%'))return decoded;
    try{decoded=decodeURIComponent(decoded);}catch{throw Error('Unsupported research URL encoding');}
  }
  if(decoded.includes('%'))throw Error('Unsupported research URL encoding');
  return decoded;
}
function researchContentType(raw:string,max:number):string {
  if(Buffer.byteLength(raw)>max || /[\x00-\x1f\x7f]/.test(raw))throw Error('Unsupported research content type');
  let type:MIMEType;try{type=new MIMEType(raw);}catch{throw Error('Unsupported research content type');}
  if(!/^(?:text\/[a-z0-9.+-]+|application\/(?:json|[a-z0-9.+-]+\+json|xml|[a-z0-9.+-]+\+xml))$/.test(type.essence))throw Error('Unsupported research content type');
  const charset=type.params.get('charset')?.toLowerCase();
  if(charset && !['utf-8','utf8','us-ascii'].includes(charset))throw Error('Unsupported research charset');
  return type.essence+(charset ? `; charset=${charset==='utf8'?'utf-8':charset}` : '');
}
function publicUrl(raw:string,max:number):URL {
  if (raw.length>max || /[\s\\\x00-\x1f\x7f]/.test(raw) || !/^https?:\/\//.test(raw)) throw Error('Unsupported research URL');
  const url=parseResearchUrl(raw);
  if(!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash || url.port || findSecret(raw) || findSecret(decodedResearchUrl(raw))) throw Error('Unsupported or credentialed research URL');
  const host=url.hostname.replace(/^\[|\]$/g,'');
  if (!host.includes('.') && !isIP(host) || host.endsWith('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|onion)$/.test(host)) throw Error('Private research destination');
  // Query credentials are refused even when they do not match a provider key fingerprint.
  for(const key of url.searchParams.keys()) if (/(?:token|secret|password|passwd|credential|authorization|api[_-]?key|signature|session|auth)/i.test(key)) throw Error('Credentialed research URL');
  if(isIP(host) && !isPublicResearchAddress(host)) throw Error('Private research destination');
  return url;
}
export function createWorkspaceFetch<Binding extends {source: string} = WorkspaceToolBinding>(deps:WorkspaceFetchDeps<Binding>) {
  const limits=readWorkspaceToolsCfg(deps.limits,message=>{throw Error(message);});
  return {async fetch(binding:Binding,raw:string,signal?:AbortSignal) {
    const controller=new AbortController();
    const onAbort=()=>controller.abort();
    if(signal?.aborted) controller.abort(); else signal?.addEventListener('abort',onAbort,{once:true});
    const started=performance.now();
    const timer=startLimitTimer(limits.fetchTimeoutMs,()=>controller.abort());
    const checkpoint=()=>{
      if(controller.signal.aborted) throw Error('Research cancelled or timed out');
      deps.assertCurrent(binding);
      if(binding.source!=='neo') throw Error('Research source is unavailable');
    };
    // Race cancellation so a non-cancellable DNS/governor promise cannot hold the tool open.
    const wait=async<T>(promise:Promise<T>):Promise<T>=>{
      let abort!:()=>void;
      const cancelled=new Promise<never>((_,reject)=>{abort=()=>reject(Error('Research cancelled or timed out'));controller.signal.addEventListener('abort',abort,{once:true});if(controller.signal.aborted)abort();});
      try{const result=await Promise.race([promise,cancelled]);checkpoint();return result;}
      finally{controller.signal.removeEventListener('abort',abort);}
    };
    try {
      checkpoint();let url=publicUrl(raw,limits.maxUrlChars);const seen=new Set<string>();
      for(let redirects=0;;redirects++) {
        checkpoint();deps.assertAllowed(binding,url);
        if(seen.has(url.href)) throw Error('Research redirect loop');seen.add(url.href);
        await wait(deps.authorize(binding,{tool:'WebFetch',input:{url:url.href}},controller.signal));
        checkpoint();deps.assertAllowed(binding,url);
        const hostname=url.hostname.replace(/^\[|\]$/g,'');
        const family=isIP(hostname);
        const addresses=family ? [{address:hostname,family}] : await wait((deps.lookup ?? (host=>lookup(host,{all:true,verbatim:true})))(hostname));
        checkpoint();deps.assertAllowed(binding,url);
        if(!addresses.length || addresses.length>limits.maxFetchAddresses || addresses.some(item=>isIP(item.address)!==item.family || !isPublicResearchAddress(item.address))) throw Error('Unsafe research DNS answer');
        // Transport is awaited until it drains; cancellation must stop its engine-owned child.
        const response=await deps.request({assertCurrent:()=>{checkpoint();deps.assertAllowed(binding,url);},url:url.href,address:addresses[0]!.address,signal:controller.signal,
          timeoutMs:limits.fetchTimeoutMs===0 ? 0 : Math.max(1,Math.ceil(limits.fetchTimeoutMs-(performance.now()-started))),limits});
        checkpoint();deps.assertAllowed(binding,url);
        if(!Number.isInteger(response.status) || response.status<100 || response.status>599 || Buffer.byteLength(response.text)>limits.maxFetchBytes) throw Error('Invalid research response');
        if([301,302,303,307,308].includes(response.status)) {
          if(redirects>=limits.maxFetchRedirects || !response.location) throw Error('Research redirect limit or missing target');
          if(/[\s\\\x00-\x1f\x7f]/.test(response.location)) throw Error('Ambiguous research redirect');
          const next=publicUrl(parseResearchUrl(response.location,url).href,limits.maxUrlChars);
          if(url.protocol==='https:' && next.protocol!=='https:') throw Error('Research redirect downgrade');
          url=next;continue;
        }
        if(response.status<200 || response.status>=300) throw Error('Research request unavailable');
        const contentType=researchContentType(response.contentType,limits.maxFetchMetadataBytes);
        if(findSecret(response.text) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(response.text)) throw Error('Unsupported or secret research content');
        const text=redactUrls(response.text);
        const result={untrusted:true as const,url:redactUrls(url.href),status:response.status,contentType,text};
        if(JSON.stringify(result).length>limits.maxFetchOutputChars) throw Error('Research output budget exceeded');
        return result;
      }
    } finally {if(timer)clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
  }};
}

import {describe,it,expect} from 'bun:test';
import {mkdtempSync,writeFileSync,rmSync,chmodSync} from 'node:fs';
import {rootCertificates} from 'node:tls';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCurlWorkspaceTransport} from '../src/engine/main-workspace-fetch-transport';
import {readWorkspaceToolsCfg} from '../src/engine/parallel-cfg';
const limits=readWorkspaceToolsCfg({},()=>{});
const version='curl 8.12.1 (test) libcurl/8.12.1 OpenSSL/3.0\nProtocols: http https\nFeatures: SSL IPv6 HTTPS-proxy\n';
const result=(stdout='',stderr='')=>({exit:0,stdout,stderr,timedOut:false,truncated:false,durationMs:0});
async function fixture(test:(s:any)=>Promise<void>,env:Record<string,string|undefined>={}) {
 const dir=mkdtempSync(join(tmpdir(),'neo-fetch-test-'));const binary=join(dir,'curl');writeFileSync(binary,'trusted');chmodSync(binary,0o700);
 const calls:any[]=[];
 let response=result('body',JSON.stringify({response_code:200,content_type:'text/plain',redirect_url:'',size_download:4}));
 const request=createCurlWorkspaceTransport({executable:binary,cwd:dir,scratchDirectory:dir,privateRoots:['/private','/project'],env,
  run:async(argv:any,opts:any)=>{calls.push({argv,opts});return argv.includes('--version')?result(version):response;}});
 try{await test({request,calls,dir,setResponse:(r:any)=>response=r});}finally{rmSync(dir,{recursive:true,force:true});}
}
const input={assertCurrent:()=>{},url:'https://example.com/research',address:'93.184.216.34',signal:new AbortController().signal,timeoutMs:0,limits};
describe('trusted curl pinned research transport',()=>{
 it('preserves original authority with pinned connect target and exact environment',async()=>fixture(async({request,calls}:any)=>{
  expect((await request(input)).text).toBe('body');const call=calls[1];
  expect(call.argv[1]).toBe('-q');expect(call.argv).toContain('--proxytunnel');expect(call.argv).toContain('example.com:443:93.184.216.34:443');
  expect(call.argv).toContain('--max-filesize');expect(call.argv).toContain(String(limits.maxFetchBytes));
  expect(call.argv).not.toContain('--location');expect(call.opts.replaceEnv).toBe(true);expect(call.opts.timeoutMs).toBe(0);
  expect(call.opts.env.https_proxy).toBe('http://proxy.example:8080');expect(call.opts.env.NO_PROXY).toBe('example.com');
  expect(call.opts.env.ANTHROPIC_API_KEY).toBeUndefined();expect(call.opts.env.HOME).toBeUndefined();
 },{https_proxy:'http://proxy.example:8080',NO_PROXY:'example.com',ANTHROPIC_API_KEY:'must not pass'}));
 it('formats IPv6 numeric pin without altering URL',async()=>fixture(async({request,calls}:any)=>{await request({...input,address:'2606:4700:4700::1111'});expect(calls[1].argv).toContain('example.com:443:[2606:4700:4700::1111]:443');expect(calls[1].argv.at(-1)).toBe(input.url);}));
 it('refuses malformed and truncated metadata/body without leaking output',async()=>fixture(async({request,setResponse}:any)=>{
  for(const response of [{...result('body','not json')},{...result('body','{}'),truncated:true},{...result('body','{}'),exit:7},{...result('x'.repeat(limits.maxFetchBytes+1),'{}')}]) {setResponse(response);await expect(request(input)).rejects.toThrow();}
 }));
 it('supports NODE_EXTRA_CA_CERTS by a validated combined CA snapshot',async()=>fixture(async({request,calls,dir}:any)=>{
  // Invalid/missing certificate material must refuse before request launch.
  await expect(request(input)).rejects.toThrow();expect(calls.filter((c:any)=>!c.argv.includes('--version'))).toHaveLength(0);
 },{NODE_EXTRA_CA_CERTS:'/no/such/cert'}));
 it('refuses unrepresentable proxy and client trust overrides',async()=>{for(const env of [{https_proxy:'socks5h://proxy.example:1080'},{SSL_CERT_DIR:'/some/dir'},{HTTPS_PROXY:'http://user:password@proxy.example:8080'}]) await fixture(async({request}:any)=>{await expect(request(input)).rejects.toThrow();},env);});
 it('does not start cancelled requests',async()=>fixture(async({request,calls}:any)=>{const c=new AbortController();c.abort();await expect(request({...input,signal:c.signal})).rejects.toThrow();expect(calls).toHaveLength(0);}));
});

 it('never starts network after a stale preflight boundary',async()=>fixture(async({request,calls}:any)=>{
   let checks=0;await expect(request({...input,assertCurrent:()=>{if(++checks>1)throw Error('stale attempt');}})).rejects.toThrow('stale attempt');
   expect(calls.filter((c:any)=>!c.argv.includes('--version'))).toHaveLength(0);
 }));
 it('builds and removes a combined NODE extra CA snapshot',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'neo-extra-ca-'));const extra=join(dir,'extra.pem');writeFileSync(extra,rootCertificates[0]!);
  try{await fixture(async({request,calls}:any)=>{await request(input);const env=calls[1].opts.env;expect(env.CURL_CA_BUNDLE).toBe(env.SSL_CERT_FILE);expect(env.CURL_CA_BUNDLE).not.toBe(extra);expect(()=>require('node:fs').statSync(env.CURL_CA_BUNDLE)).toThrow();},{NODE_EXTRA_CA_CERTS:extra});}
  finally{rmSync(dir,{recursive:true,force:true});}
 });
it('explicitly applies a combined CA snapshot to both HTTPS origin and proxy',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'neo-proxy-ca-'));const extra=join(dir,'extra.pem');writeFileSync(extra,rootCertificates[0]!);
 try{await fixture(async({request,calls}:any)=>{await request(input);const {argv,opts}=calls[1];expect(argv[argv.indexOf('--proxy-cacert')+1]).toBe(opts.env.CURL_CA_BUNDLE);expect(argv).toContain('--proxy-cacert');expect(argv[argv.indexOf('--cacert')+1]).toBe(opts.env.CURL_CA_BUNDLE);expect(argv).toContain('--cacert');},{NODE_EXTRA_CA_CERTS:extra,https_proxy:'https://proxy.example:443'});}finally{rmSync(dir,{recursive:true,force:true});}
});
it('refuses executable replacement during version preflight',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'neo-curl-identity-'));const binary=join(dir,'curl');writeFileSync(binary,'first');chmodSync(binary,0o700);let requests=0;
 try{
  const request=createCurlWorkspaceTransport({executable:binary,cwd:dir,scratchDirectory:dir,privateRoots:['/private'],env:{},run:async(argv:any)=>{
   if(argv.includes('--version')){rmSync(binary);writeFileSync(binary,'replacement');chmodSync(binary,0o700);return result(version);}requests++;return result();
  }});
  await expect(request(input)).rejects.toThrow();expect(requests).toBe(0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
it('refuses executable under a replaceable directory',()=>{
 const dir=mkdtempSync(join(tmpdir(),'neo-curl-writable-'));const binary=join(dir,'curl');writeFileSync(binary,'trusted');chmodSync(binary,0o700);chmodSync(dir,0o777);
 try{expect(()=>createCurlWorkspaceTransport({executable:binary,cwd:dir,scratchDirectory:dir,privateRoots:['/private'],env:{},run:async()=>result()})).toThrow();}finally{chmodSync(dir,0o700);rmSync(dir,{recursive:true,force:true});}
});
it('transport parser errors never expose raw request URLs',async()=>fixture(async({request}:any)=>{
 let error:unknown;try{await request({...input,url:'https://[bad]/private-marker'});}catch(e){error=e;}
 expect(error).toBeDefined();expect(String(error)).not.toContain('private-marker');
}));

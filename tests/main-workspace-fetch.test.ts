import {describe,it,expect} from 'bun:test';
import {createWorkspaceFetch,isPublicResearchAddress} from '../src/engine/main-workspace-fetch';
import {readWorkspaceToolsCfg} from '../src/engine/parallel-cfg';
const limits=readWorkspaceToolsCfg({},()=>{});
const binding={source:'neo',path:'/private',projectFolder:'/project'} as any;
function setup(overrides:any={}) {
 const events:string[]=[];
 const deps={limits,assertCurrent:()=>{events.push('current');},assertAllowed:()=>{events.push('policy');},
 authorize:async (_b:any,input:any)=>{events.push(`approve:${input.tool}:${input.input.url}`);},
 lookup:async()=>[{address:'93.184.216.34',family:4}],
 request:async(input:any)=>{events.push(`request:${input.address}`);return {status:200,contentType:'text/plain',text:'public research'};},...overrides};
 return {fetch:createWorkspaceFetch(deps).fetch,events};
}
describe('governed public workspace research',()=>{
 it('pins public DNS after canonical approval',async()=>{const s=setup();expect((await s.fetch(binding,'https://example.com/')).text).toBe('public research');expect(s.events).toContain('approve:WebFetch:https://example.com/');expect(s.events).toContain('request:93.184.216.34');});
 it.each(['127.0.0.1','10.1.2.3','100.64.0.1','169.254.169.254','192.0.2.1','198.18.0.1','224.0.0.1','::1','::ffff:8.8.8.8','64:ff9b::808:808','2002:808:808::1','2001:db8::1','fc00::1','fe80::1','ff00::1'])('blocks special address %s',address=>expect(isPublicResearchAddress(address)).toBe(false));
 it.each(['8.8.8.8','2606:4700:4700::1111'])('accepts public address %s',address=>expect(isPublicResearchAddress(address)).toBe(true));
 it.each(['file:///etc/passwd','https://a:b@example.com/','https://example.com:8443/','https://localhost/','https://example.com/\\admin','https://example.com/?token=abc'])('rejects unsafe URL %s',async url=>{const s=setup();await expect(s.fetch(binding,url)).rejects.toThrow();expect(s.events.some(e=>e.startsWith('request'))).toBe(false);});
 it('rejects every mixed DNS result before transport',async()=>{const s=setup({lookup:async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();expect(s.events.some(e=>e.startsWith('request'))).toBe(false);});
 it('enforces domain policy before approval and DNS',async()=>{const s=setup({assertAllowed:()=>{throw Error('domain denied');}});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow('domain denied');expect(s.events.some(e=>e.startsWith('approve'))).toBe(false);});
 it('checks cancellation after late DNS and starts no request',async()=>{const c=new AbortController();const s=setup({lookup:async()=>{c.abort();return [{address:'8.8.8.8',family:4}];}});await expect(s.fetch(binding,'https://example.com',c.signal)).rejects.toThrow();expect(s.events.some(e=>e.startsWith('request'))).toBe(false);});
 it('freshly approves and resolves each redirect',async()=>{let n=0;const s=setup({request:async()=>++n===1?{status:302,location:'https://other.example/research',contentType:'text/plain',text:''}:{status:200,contentType:'text/plain',text:'done'}});expect((await s.fetch(binding,'https://example.com')).text).toBe('done');expect(s.events.filter(e=>e.startsWith('approve'))).toHaveLength(2);});
 it('rejects downgrade and loops',async()=>{const s=setup({request:async()=>({status:302,location:'http://example.com/',text:'',contentType:'text/plain'})});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();});
 it('refuses customer before approval',async()=>{const s=setup();await expect(s.fetch({...binding,source:'customer'},'https://example.com')).rejects.toThrow();expect(s.events.some(e=>e.startsWith('approve'))).toBe(false);});
 it('refuses unsupported MIME and secret body',async()=>{for(const response of [{contentType:'application/octet-stream',text:'binary'},{contentType:'text/plain',text:'-----BEGIN PRIVATE KEY-----'}]){const s=setup({request:async()=>({status:200,...response})});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();}});
 it('redacts credentials from URLs returned as untrusted text',async()=>{const s=setup({request:async()=>({status:200,contentType:'text/plain',text:'https://foo.example/x?secret=value'})});const out=await s.fetch(binding,'https://example.com');expect(out.untrusted).toBe(true);expect(out.text).toBe('https://foo.example/x');});
});

it('rechecks current attempt inside transport boundaries',async()=>{const s=setup({request:async(input:any)=>{expect(typeof input.assertCurrent).toBe('function');input.assertCurrent();return {status:200,contentType:'text/plain',text:'done'};}});await s.fetch(binding,'https://example.com');});
it('refuses malformed redirect locations before URL normalization',async()=>{const s=setup({request:async()=>({status:302,location:'https://example.com/\\admin',text:'',contentType:'text/plain'})});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();});

it('late approval cancellation prevents DNS and transport',async()=>{
 const c=new AbortController();let dns=0;const s=setup({authorize:async()=>{c.abort();},lookup:async()=>{dns++;return [{address:'8.8.8.8',family:4}];}});
 await expect(s.fetch(binding,'https://example.com',c.signal)).rejects.toThrow();expect(dns).toBe(0);
});
it('stale approval cannot start DNS',async()=>{
 let stale=false,dns=0;const s=setup({assertCurrent:()=>{if(stale)throw Error('stale');},authorize:async()=>{stale=true;},lookup:async()=>{dns++;return [];}});
 await expect(s.fetch(binding,'https://example.com')).rejects.toThrow('stale');expect(dns).toBe(0);
});
it('cancelled non-cancellable DNS settles promptly without a late request',async()=>{
 const c=new AbortController();let finish!:(v:any)=>void;let began!:()=>void;
 const ready=new Promise<void>(resolve=>began=resolve);
 const s=setup({lookup:()=>{began();return new Promise(resolve=>finish=resolve);}});
 const pending=s.fetch(binding,'https://example.com',c.signal);await ready;c.abort();await expect(pending).rejects.toThrow();
 finish([{address:'8.8.8.8',family:4}]);await Promise.resolve();expect(s.events.some(e=>e.startsWith('request'))).toBe(false);
});
it('positive cumulative deadline cancels DNS',async()=>{
 const s=setup({limits:{...limits,fetchTimeoutMs:1},lookup:()=>new Promise(()=>{})});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow('timed out');
});
it('zero timeout is passed through and creates no timer',async()=>{
 const {spyOn}=await import('bun:test');const timer=spyOn(globalThis,'setTimeout');
 try{const s=setup({limits:{...limits,fetchTimeoutMs:0},request:async(input:any)=>{expect(input.timeoutMs).toBe(0);return {status:200,contentType:'text/plain',text:'done'};}});await s.fetch(binding,'https://example.com');expect(timer).not.toHaveBeenCalled();}finally{timer.mockRestore();}
});
it('each redirect gets exact domain policy and mixed-address validation',async()=>{
 const s=setup({assertAllowed:(_b:any,u:URL)=>{if(u.hostname==='denied.example')throw Error('domain denied');},request:async()=>({status:302,location:'https://denied.example/',contentType:'text/plain',text:''})});
 await expect(s.fetch(binding,'https://example.com')).rejects.toThrow('domain denied');expect(s.events.filter(e=>e.startsWith('approve'))).toHaveLength(1);
});
it('refuses empty, malformed and oversized DNS responses',async()=>{
 for(const addresses of [[],[{address:'public',family:4}],Array(65).fill({address:'8.8.8.8',family:4}),[{address:'8.8.8.8',family:6}]]){
  const s=setup({lookup:async()=>addresses});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();expect(s.events.some(e=>e.startsWith('request'))).toBe(false);
 }
});
it('redirect loops and zero redirect limits refuse before another request',async()=>{
 for(const count of [0,5]){let requests=0;const s=setup({limits:{...limits,maxFetchRedirects:count},request:async()=>{requests++;return {status:302,location:'https://example.com/',text:'',contentType:'text/plain'};}});await expect(s.fetch(binding,'https://example.com/')).rejects.toThrow();expect(requests).toBe(1);}
});
it('response body and output caps are independent',async()=>{
 for(const bound of [{maxFetchBytes:2},{maxFetchOutputChars:2}]) {const s=setup({limits:{...limits,...bound},request:async()=>({status:200,contentType:'text/plain',text:'three'})});await expect(s.fetch(binding,'https://example.com')).rejects.toThrow();}
});

it('refuses percent-encoded path and query credentials before approval',async()=>{
 for(const url of ['https://example.com/%73k-ant-abcdefghijklmnopqrstuvw','https://example.com/?q=%73k-ant-abcdefghijklmnopqrstuvw','https://example.com/?q=%2573k-ant-abcdefghijklmnopqrstuvw']){
  const s=setup();await expect(s.fetch(binding,url)).rejects.toThrow();expect(s.events.some(e=>e.startsWith('approve'))).toBe(false);
 }
});
it('URL parser errors never reveal raw initial or redirected URLs',async()=>{
 for(const target of ['https://[bad]/private-marker','https://example.com/%zz']) {
  for(const redirected of [false,true]){
   const s=setup(redirected?{request:async()=>({status:302,location:target,text:'',contentType:'text/plain'})}:{});
   let error:unknown;try{await s.fetch(binding,redirected?'https://example.com':target);}catch(e){error=e;}
   expect(error).toBeDefined();expect(String(error)).not.toContain('private-marker');expect(String(error)).not.toContain('%zz');
  }
 }
});
it('returns only normalized MIME type and supported charset without arbitrary header parameters',async()=>{
 const s=setup({request:async()=>({status:200,contentType:'Text/Plain; token=synthetic; charset="UTF-8"',text:'safe'})});
 expect((await s.fetch(binding,'https://example.com')).contentType).toBe('text/plain; charset=utf-8');
 const unsupported=setup({request:async()=>({status:200,contentType:'text/plain; charset=windows-1252',text:'safe'})});
 await expect(unsupported.fetch(binding,'https://example.com')).rejects.toThrow();
});
it('bounds serialized whole result including URL and metadata',async()=>{
 const s=setup({limits:{...limits,maxFetchOutputChars:100},request:async()=>({status:200,contentType:'text/plain',text:'a'})});
 await expect(s.fetch(binding,'https://example.com/'+'x'.repeat(100))).rejects.toThrow('output budget');
});

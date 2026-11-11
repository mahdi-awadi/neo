// Verification-approved store images. Opaque batches grant no caller-selected filesystem authority.
import {randomUUID} from 'node:crypto';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {assertPersistedCaptureReceipt,readPersistedCaptureReceipt,type PersistedCaptureReceipt} from './verify-hub';
import {assertWorkspaceReadView,type WorkspaceReadView} from './main-workspace-read-view';
import type {ReviewInput} from './review';
export interface ApprovedCaptureBatch {readonly kind:'approved-review-captures'}
export interface CaptureApprovalEntry {
 readonly receipt:PersistedCaptureReceipt;readonly ref:string;readonly sha256:string;
 readonly name:string;readonly locale:string;readonly phase:'before'|'after';readonly direction:'rtl'|'ltr';
}
interface Batch {
 orderId:string;head:string;worktree:string;maxFiles:number;maxBytes:number;
 entries:readonly Readonly<CaptureApprovalEntry>[];
}
const batches=new WeakMap<object,Batch>();
export function captureLimits(maxFiles:number,maxBytes:number):void {
 if(![maxFiles,maxBytes].every(n=>Number.isSafeInteger(n)&&n>0)
  ||!Number.isSafeInteger(maxFiles*maxBytes)||!Number.isSafeInteger(maxBytes+1)
  ||!Number.isSafeInteger(4*Math.ceil(maxBytes/3))||!Number.isSafeInteger(maxFiles*4*Math.ceil(maxBytes/3)))throw Error('Capture limits unavailable');
}
/** Each real producer map owns its association; only successful capture production invokes approve. */
export function createCaptureApprovalScope() {
 const byInput=new WeakMap<object,ApprovedCaptureBatch>();
 return {
  approve(input:object,facts:Omit<Batch,'entries'>,entries:readonly CaptureApprovalEntry[]) {
   captureLimits(facts.maxFiles,facts.maxBytes);
   if(!entries.length||entries.length>facts.maxFiles)throw Error('Capture count unavailable');
   for(const entry of entries){const stored=assertPersistedCaptureReceipt(entry.receipt);
    if(stored.orderId!==facts.orderId||stored.sha256!==entry.sha256||stored.ref!==entry.ref||stored.byteLength>facts.maxBytes)throw Error('Capture receipt mismatch');
    if(entry.name.length>160||entry.locale.length>64)throw Error('Capture label over limit');
   }
   const batch=Object.freeze({kind:'approved-review-captures' as const});
   batches.set(batch,{...facts,entries:Object.freeze(entries.map(entry=>Object.freeze({...entry})))});
   const old=byInput.get(input);if(old)batches.delete(old);byInput.set(input,batch);
  },
  get(input:object){return byInput.get(input);},
  clear(input:object){const batch=byInput.get(input);if(batch)batches.delete(batch);byInput.delete(input);},
 };
}
export function assertApprovedCaptureBatch(input:ReviewInput,view?:WorkspaceReadView):void {
 const batch=input.approvedCaptures&&batches.get(input.approvedCaptures);
 if(!batch||batch.orderId!==input.orderId||batch.worktree!==input.worktree)throw Error('Approved captures unavailable');
 if(view){const facts=assertWorkspaceReadView(view);
  if(facts.path!==batch.worktree||facts.revision!==batch.head||facts.reviewedOrderId!==batch.orderId)throw Error('Capture source mismatch');}
 const evidence=input.evidence.filter(e=>e.kind==='capture'&&!e.private);
 if(evidence.length!==batch.entries.length||evidence.some((e,index)=>{const entry=batch.entries[index]!;
  return !e.ok||e.ref!==entry.ref||e.sha256!==entry.sha256||e.name!==entry.name;}))throw Error('Capture evidence mismatch');
 const refs=input.captures??[];
 if(refs.length!==batch.entries.length||refs.some((ref,index)=>ref!==batch.entries[index]!.ref))throw Error('Capture reference mismatch');
 for(const entry of batch.entries){const stored=assertPersistedCaptureReceipt(entry.receipt);
  if(stored.sha256!==entry.sha256||stored.orderId!==batch.orderId)throw Error('Capture receipt mismatch');}
}
/** One launch, one view, one child, fresh handles and a serialized distinct-byte delivery budget. */
export function openReviewCaptureSession(input:ReviewInput,view:WorkspaceReadView,childOrderId:string,current:()=>void) {
 assertApprovedCaptureBatch(input,view);const batch=batches.get(input.approvedCaptures!)!;
 const handles=new Map<string,{entry:Readonly<CaptureApprovalEntry>;delivered:boolean}>(),byImage=new Map<string,string>();
 const catalogue=batch.entries.map(entry=>{
  const stored=assertPersistedCaptureReceipt(entry.receipt),key=entry.ref+'\0'+entry.sha256;
  let handle=byImage.get(key);if(!handle){handle=randomUUID();byImage.set(key,handle);handles.set(handle,{entry,delivered:false});}
  return JSON.stringify({name:entry.name,locale:entry.locale,phase:entry.phase,direction:entry.direction,handle,mimeType:stored.mimeType,sha256:entry.sha256});
 });
 let closed=false,failed=false,bytesDelivered=0,tail:Promise<unknown>=Promise.resolve();
 const assertCurrent=()=>{if(closed||failed||!childOrderId||batches.get(input.approvedCaptures!)!==batch)throw Error('Capture session unavailable');current();assertApprovedCaptureBatch(input,view);};
 return {
  catalogue:Object.freeze(catalogue),
  assertCurrent,
  assertReady(){assertCurrent();if([...handles.values()].some(entry=>!entry.delivered))throw Error('Required captures not delivered');},
  capture(handle:string):Promise<CallToolResult>{
   const work=tail.then(()=>{
    assertCurrent();const item=handles.get(handle);if(!item)throw Error('Unknown capture handle');
    if(item.delivered)return {content:[{type:'text' as const,text:'Capture already delivered'}]};
    try {
     const bytes=readPersistedCaptureReceipt(item.entry.receipt,batch.maxBytes);assertCurrent();
     if(bytesDelivered+bytes.length>batch.maxFiles*batch.maxBytes)throw Error('Capture budget exceeded');
     const data=bytes.toString('base64');if(data.length>4*Math.ceil(batch.maxBytes/3))throw Error('Capture encoding over limit');
     const stored=assertPersistedCaptureReceipt(item.entry.receipt);
     const result:CallToolResult={content:[{type:'image',data,mimeType:stored.mimeType}]};
     assertCurrent();bytesDelivered+=bytes.length;item.delivered=true;return result;
    }catch(error){failed=true;throw error;}
   });tail=work.catch(()=>{});return work;
  },
  async close(){await tail;closed=true;handles.clear();},
 };
}
export type ReviewCaptureSession=ReturnType<typeof openReviewCaptureSession>;

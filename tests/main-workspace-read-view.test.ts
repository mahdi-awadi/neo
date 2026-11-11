import {test,expect} from 'bun:test';
import {createWorkspaceReadViewIssuer,assertWorkspaceReadView} from '../src/engine/main-workspace-read-view';

test('issued views require the same live owner and registered B object, and cannot be copied',()=>{
 let live=true;
 const owner={rootTodoId:1};
 const b=Object.freeze({path:'/tmp/private/B',key:'B',revision:'b'.repeat(40),state:'ready' as const});
 let trees=[b];
 const issuer=createWorkspaceReadViewIssuer({owner,assertOwner:()=>{if(!live)throw Error('ended');},registeredTrees:()=>trees,
  projectFolder:'/tmp/canonical',reviewedOrderId:'parent',publicRevision:b.revision,publicTree:b});
 const view=issuer.issue();
 expect(assertWorkspaceReadView(view).path).toBe(b.path);
 expect(()=>assertWorkspaceReadView({...view})).toThrow();
 trees=[{...b}];expect(()=>assertWorkspaceReadView(view)).toThrow();
 trees=[b];live=false;expect(()=>assertWorkspaceReadView(view)).toThrow();
 live=true;issuer.revoke(view);expect(()=>assertWorkspaceReadView(view)).toThrow();
});

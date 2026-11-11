// Engine-only revocable read authority. A path, matching SHA or copied object is never authority.
import type { RegisteredWorkspaceTree } from './main-workspace-git';
export interface WorkspaceReadView { readonly kind: 'verification-read-view' }
export interface WorkspaceReadViewFacts {
 readonly path:string; readonly key:string; readonly revision:string;
 readonly projectFolder:string; readonly reviewedOrderId:string;
}
const issued=new WeakMap<object,{facts:Readonly<WorkspaceReadViewFacts>;assertCurrent():void}>();
export function assertWorkspaceReadView(view:WorkspaceReadView):Readonly<WorkspaceReadViewFacts> {
 const entry=issued.get(view);if(!entry)throw Error('Unissued or revoked verification read view');
 entry.assertCurrent();return entry.facts;
}
/** Construct only inside the actual owner producer, with its own validator and Git registry.
 * publicRevision is the verification producer's B; it is never selected by model JSON. */
export function createWorkspaceReadViewIssuer<Owner extends object>(deps:{owner:Owner;assertOwner(owner:Owner):void;
 registeredTrees():readonly Readonly<RegisteredWorkspaceTree>[];projectFolder:string;reviewedOrderId:string;publicRevision:string;publicTree:Readonly<RegisteredWorkspaceTree>}) {
 const {owner,assertOwner,registeredTrees,projectFolder,reviewedOrderId,publicRevision,publicTree}=deps;
 const active=new Set<WorkspaceReadView>();let closed=false;
 return {
  issue():WorkspaceReadView {
   const tree=publicTree;
   const path=tree.path,key=tree.key,revision=tree.revision;
   const assertCurrent=()=>{
    if(closed)throw Error('Read view issuer disposed');assertOwner(owner);
    if(tree.metadata?.purpose!=='verification-public'||tree.metadata.reviewedOrderId!==reviewedOrderId||tree.state!=='ready'||tree.path!==path||tree.key!==key||tree.revision!==revision||revision!==publicRevision
     ||!registeredTrees().includes(tree))throw Error('Stale or foreign verification tree');
   };
   assertCurrent();
   const view=Object.freeze({kind:'verification-read-view' as const});
   issued.set(view,{assertCurrent,facts:Object.freeze({path,key,revision,projectFolder,reviewedOrderId})});active.add(view);return view;
  },
  revoke(view:WorkspaceReadView){if(active.delete(view))issued.delete(view);},
  dispose(){closed=true;for(const view of active)issued.delete(view);active.clear();},
 };
}

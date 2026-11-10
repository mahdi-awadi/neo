/** Engine capability seam. Never decoded from worker/tool JSON. The resolver owns source lifetime. */
import type { BoundWorkspaceAttempt, WorkspaceConsumerToken } from './main-workspace-types';
import type { VerifyDeps, VerifyGit, VerifyInput } from './verify';
import type { VerifyFiles } from './verify-files';
import type { ProducerDeps } from './verify-producers';
import type { ContractCtx } from './contracts';

export type WorkspaceVerificationRef =
 | { kind: 'running'; attempt: BoundWorkspaceAttempt }
 | { kind: 'consumer'; token: WorkspaceConsumerToken };

export interface WorkspaceVerificationBundle {
 canonicalProjectFolder: string;
 folder: string;
 repoFolder: string;
 run: VerifyDeps['run'];
 git: VerifyGit;
 files: VerifyFiles;
 policyAtHead: VerifyDeps['policyAtHead'];
 heldOut: NonNullable<ProducerDeps['heldOut']>;
 securityScan: NonNullable<ProducerDeps['securityScan']>;
 /** Must use the sealed private runtime. The hub's host-worktree reviewer is never substituted. */
 review: NonNullable<ProducerDeps['review']>;
 /** Complete confined reader, including accepted registry/baselines; no asynchronous git cast to sync show. */
 contractContext(input: VerifyInput): Promise<ContractCtx>;
}

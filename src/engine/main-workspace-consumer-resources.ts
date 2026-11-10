// Durable consumer ownership adapts the shared owned-container lifetime without a workspace attempt.
import type { ContainerState, WorkspaceConsumer, WorkspaceConsumerToken } from './main-workspace-types';
import { withOwnedContainer, reconcileOwnedContainer, type OwnedContainerStore, type OwnedContainerDeps, type ResourceReason, type WorkspaceOperationLease, type WorkspaceOperationLock, type WorkspaceContainerController } from './main-workspace-resources';
export interface ConsumerContainerIdentity {
  scope: 'workspace-consumer';
  consumer: WorkspaceConsumerToken;
  opId: string;
  name: string;
}
export interface ConsumerResourceLedger {
  workspaceConsumer(id: string): WorkspaceConsumer | undefined;
  reserveWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string, name: string, at: number): boolean;
  transitionWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string, expected: ContainerState, next: ContainerState, containerId?: string): boolean;
  clearWorkspaceConsumerContainer(token: WorkspaceConsumerToken, opId: string): boolean;
  quarantineWorkspaceConsumer(token: WorkspaceConsumerToken, at: number): boolean;
  adoptWorkspaceConsumerContainerForCleanup(token: WorkspaceConsumerToken, opId: string, expected: ContainerState, name: string, containerId: string): boolean;
}
export function validConsumerToken(token: WorkspaceConsumerToken): boolean {
  return !!token && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(token.id)
    && [token.rootTodoId, token.sourceTodoId, token.sourceGeneration, token.requestedTodoId].every(n => Number.isSafeInteger(n) && n > 0)
    && typeof token.requestedOrderId === 'string' && token.requestedOrderId.length > 0;
}
export function sameConsumerToken(a: WorkspaceConsumerToken, b: WorkspaceConsumerToken): boolean {
  return a.id === b.id && a.rootTodoId === b.rootTodoId && a.sourceTodoId === b.sourceTodoId && a.sourceGeneration === b.sourceGeneration && a.requestedTodoId === b.requestedTodoId && a.requestedOrderId === b.requestedOrderId;
}
export function consumerContainerIdentity(consumer: WorkspaceConsumerToken, opId: string): ConsumerContainerIdentity {
  if (!validConsumerToken(consumer) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(opId))
    throw new Error('invalid consumer container identity');
  return { scope: 'workspace-consumer', consumer: { ...consumer }, opId, name: `neo-consumer-${consumer.id}-${opId}` };
}
export function consumerContainerLabels(identity: ConsumerContainerIdentity): Record<string, string> {
  const c = identity.consumer;
  return {
    'neo.workspace.scope': 'workspace-consumer',
    'neo.consumer.id': c.id,
    'neo.consumer.root': String(c.rootTodoId),
    'neo.consumer.source-todo': String(c.sourceTodoId),
    'neo.consumer.source-generation': String(c.sourceGeneration),
    'neo.consumer.requested-todo': String(c.requestedTodoId),
    'neo.consumer.requested-order': c.requestedOrderId,
    'neo.consumer.operation': identity.opId,
  };
}
export function makeConsumerContainerStore(ledger: ConsumerResourceLedger): OwnedContainerStore<WorkspaceConsumerToken> {
  return {
    read(token) {
      // Keep exact-token cleanup available even when current source ownership has changed.
      // Execution admission remains the ledger's source- and lifecycle-guarded reservation CAS.
      const row = validConsumerToken(token) ? ledger.workspaceConsumer(token.id) : undefined;
      return row && row.state !== 'released' && sameConsumerToken(row, token)
        ? { quarantined: row.state === 'quarantined', container: row.container } : undefined;
    },
    reserve: (token, identity, at) => ledger.reserveWorkspaceConsumerContainer(token, identity.opId, identity.name, at),
    transition: (token, opId, expected, next, id) => ledger.transitionWorkspaceConsumerContainer(token, opId, expected, next, id),
    clear: (token, opId) => ledger.clearWorkspaceConsumerContainer(token, opId),
    quarantine: (token, _opId, _reason, at) => ledger.quarantineWorkspaceConsumer(token, at),
    adoptForCleanup: (token, identity, expected, id) => ledger.adoptWorkspaceConsumerContainerForCleanup(token, identity.opId, expected, identity.name, id),
  };
}
export interface ConsumerResourceDeps<Operation, Result> {
  ledger: ConsumerResourceLedger;
  controller: WorkspaceContainerController<Operation, Result, ConsumerContainerIdentity>;
  lock: WorkspaceOperationLock;
  operationId(): string;
  now(): number;
  attention(token: WorkspaceConsumerToken, reason: ResourceReason): void | Promise<void>;
}
function adapter<O, R>(token: WorkspaceConsumerToken, deps: ConsumerResourceDeps<O, R>): OwnedContainerDeps<WorkspaceConsumerToken, O, R, ConsumerContainerIdentity> {
  return { ...deps, rootLockKey: token.rootTodoId, store: makeConsumerContainerStore(deps.ledger), identity: consumerContainerIdentity, labels: consumerContainerLabels };
}
export function withConsumerContainer<O, R>(token: WorkspaceConsumerToken, operation: O, deps: ConsumerResourceDeps<O, R>, lease?: WorkspaceOperationLease) {
  return withOwnedContainer(token, operation, adapter(token, deps), lease);
}
export function reconcileConsumerContainer<O, R>(token: WorkspaceConsumerToken, deps: ConsumerResourceDeps<O, R>, lease?: WorkspaceOperationLease) {
  return reconcileOwnedContainer(token, adapter(token, deps), lease);
}

// Semantic plan discovery from the same confined, attempt-bound runtime facts.
import { isAbsolute, resolve } from 'node:path';
import type { PlanChangeFacts } from './plans';
import type { ContainerResult, MainContainerOperation } from './main-check-executor';
import type { WorkspaceOperationLease, WorkspaceOperationLock } from './main-workspace-resources';

export interface MainWorkspacePlanFactsDeps {
  path: string;
  rootTodoId: number;
  lock: WorkspaceOperationLock;
  maxOutputBytes: number;
  assertCurrent(): void;
  refresh(lease: WorkspaceOperationLease): Promise<unknown>;
  head(): string | undefined;
  inventory(): (readonly string[] & { partial?: boolean }) | undefined;
  dirtyPaths(): readonly string[] | undefined;
  existingFiles(paths: readonly string[], lease: WorkspaceOperationLease): Promise<readonly string[]>;
  runOperation(operation: MainContainerOperation, lease: WorkspaceOperationLease): Promise<ContainerResult>;
}
const sha = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
function relativeName(path: string): string {
  if (typeof path !== 'string' || !path || path.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(path)
    || path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) throw Error('Invalid private plan path');
  return path;
}
export function createMainWorkspacePlanFacts(deps: MainWorkspacePlanFactsDeps): PlanChangeFacts {
  if (!isAbsolute(deps.path) || resolve(deps.path) !== deps.path || !Number.isSafeInteger(deps.rootTodoId) || deps.rootTodoId < 1
    || !Number.isSafeInteger(deps.maxOutputBytes) || deps.maxOutputBytes < 1) throw Error('Invalid private plan facts binding');
  deps = Object.freeze({...deps});
  const path = deps.path, max = deps.maxOutputBytes;
  function snapshot(folder: string) {
    deps.assertCurrent();
    if (folder !== path) throw Error('Unconfined private plan facts');
    const head = deps.head(), inventory = deps.inventory(), dirty = deps.dirtyPaths();
    if (!head || !sha(head) || !inventory || inventory.partial || !Array.isArray(inventory) || !Array.isArray(dirty)) throw Error('Private plan facts unavailable');
    inventory.forEach(relativeName); dirty.forEach(relativeName);
    return { head, inventory, dirty };
  }
  const match = (paths: readonly string[], globs: readonly string[]) => {
    const patterns = globs.map(g => new Bun.Glob(g));
    return [...new Set(paths)].filter(p => patterns.some(g => g.match(p))).sort();
  };
  return Object.freeze({
    head(folder: string) { return snapshot(folder).head; },
    list(folder: string, globs: readonly string[]) { return match(snapshot(folder).inventory, globs); },
    async changed(folder: string, base: string | undefined, globs: readonly string[]) {
      deps.assertCurrent();
      if (folder !== path || (base !== undefined && !sha(base))) throw Error('Unconfined private plan discovery');
      return deps.lock.withLease(deps.rootTodoId, async lease => {
        deps.assertCurrent(); await deps.refresh(lease);
        const {dirty} = snapshot(folder);
        const names = new Set(dirty);
        if (base !== undefined) {
          const result = await deps.runOperation({kind:'git',request:{kind:'changedPaths',base}},lease);
          deps.assertCurrent();
          if (result.exit !== 0 || result.truncated || result.timedOut || result.spawnError || Buffer.byteLength(result.stdout) > max) throw Error('Private plan discovery unavailable');
          const out = result.stdout;
          if (out && !out.endsWith('\0')) throw Error('Incomplete private plan path framing');
          for (const name of out ? out.slice(0,-1).split('\0') : []) names.add(relativeName(name));
        }
        const existing = await deps.existingFiles([...names],lease);
        deps.assertCurrent();
        for (const name of existing) if (!names.has(relativeName(name))) throw Error('Invalid existing private plan path');
        return match(existing,globs);
      });
    },
  });
}

import type { NeoConfig } from "../config";
import { createBackgroundReader } from "./background-reader";
import { connectionDirectory } from "./connection-store";
import { registryCfgOf, type RegistryCfg } from "./deploy-cfg";
import type { Environment } from "./deploy-types";
import { PROBE_STALE_SCANS } from "./project-view";
import { DEFAULT_GITHUB_CFG } from "./producers/github";
import type { Registry } from "./registry";
import type { WorkspaceView } from "./workspace";
import { sessionFacts, type SessionFact } from "./workspace-activity";
import { loadWorkspaceSettings } from "./workspace-goals";

interface Options {
  path: string;
  busyTimeoutMs?: number;
  cfg: NeoConfig;
  registry: Registry;
  neoFolder?: string;
  companion: boolean;
  workspaceConfig?: string;
  serviceDirectory?: string;
  now?: () => number;
}

export interface WorkspaceReaderOptions {
  path: string;
  busyTimeoutMs?: number;
  neoFolder: string;
  workRoot: string;
  companion: boolean;
  settings: ReturnType<typeof loadWorkspaceSettings>;
  serviceDirectory: string;
  deployment: RegistryCfg;
  probes: Record<string,{healthUrl:string}>;
  probeStaleMs: number;
  keepPatterns?: readonly string[];
}
export interface WorkspaceQuery {
  environment: Environment;
  now: number;
  sessions: SessionFact[];
}

// Only the project registry configuration, read settings and typed session
// facts belong on the reader. Never pass the web session, tokens or engine.
export function createWorkspaceJournal(options: Options) {
  const { cfg, registry, now = Date.now } = options;
  const settings: WorkspaceReaderOptions = {
    path:options.path, busyTimeoutMs:options.busyTimeoutMs, companion:options.companion,
    neoFolder:options.neoFolder ?? process.cwd(), workRoot:cfg.workRoot,
    settings:loadWorkspaceSettings(options.workspaceConfig),
    serviceDirectory:options.serviceDirectory ?? connectionDirectory(), deployment:registryCfgOf(cfg),
    probes:Object.fromEntries(Object.entries(cfg.projects ?? {}).flatMap(([name,p]) => p.healthUrl ? [[name,{healthUrl:p.healthUrl}]] : [])),
    probeStaleMs:PROBE_STALE_SCANS * (cfg.github ?? DEFAULT_GITHUB_CFG).scanEveryMs,
    keepPatterns:cfg.decisionSettle?.keepPatterns,
  };
  const reader = createBackgroundReader<WorkspaceQuery | null, {view?: WorkspaceView}>(
    new URL("./workspace-journal-worker.ts", import.meta.url), settings,
  );
  // Share only requests waiting to start. A refresh following an action
  // must never reuse an older in-flight snapshot. At most one read runs
  // and at most one more per environment can wait behind it.
  let tail = Promise.resolve();
  const waiting = new Map<Environment, Promise<WorkspaceView>>();
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn);
    tail = next.then(() => {}, () => {});
    return next;
  }
  function read(environment: Environment) {
    const existing = waiting.get(environment);
    if (existing) return existing;
    const pending = enqueue(async () => {
      waiting.delete(environment);
      const at = now();
      const { view: response } = await reader.read({ environment, now:at, sessions:sessionFacts(registry,at) });
      if (!response || response.environment !== environment) throw Error("Workspace snapshot unavailable");
      return response;
    });
    waiting.set(environment,pending);
    return pending;
  }
  return { warm:() => enqueue(async () => { await reader.read(null); }), read, close:reader.close };
}

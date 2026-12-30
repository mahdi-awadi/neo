import { parentPort, workerData } from "node:worker_threads";
import { listRepos } from "./dashboard";
import { isDeployKeyPath } from "./deploy-boot";
import { openLedger, type Ledger } from "./ledger";
import { acceptedCatalogsOf, createProjectRegistry, type ProjectRegistry } from "./project-registry";
import { projectSummaries } from "./project-view";
import { createRegistry } from "./registry";
import { readServiceSummary } from "./service-evidence";
import { workspaceView } from "./workspace";
import type { WorkspaceQuery, WorkspaceReaderOptions } from "./workspace-journal";

const options = workerData as WorkspaceReaderOptions;
const { path, busyTimeoutMs, neoFolder, workRoot, probeStaleMs, keepPatterns, companion } = options;
const registry = createRegistry();
let db: Ledger | undefined;
let mapping: ProjectRegistry | undefined;

parentPort!.on("message", (query: WorkspaceQuery | null) => {
  try {
    const ledger = db ??= openLedger(path, { readonly:true, busyTimeoutMs });
    const map = mapping ??= createProjectRegistry(options.deployment, {
      workRoot, isSecretPath:isDeployKeyPath, catalogs:() => acceptedCatalogsOf(ledger),
    });
    if (!query) { parentPort!.postMessage({}); return; }
    const { environment, now, sessions } = query;
    const composeFolders = new Set(listRepos(workRoot));
    const view = ledger.transaction(() => {
      // The registry has no worker controls here. Use the same checkout
      // priority and health inputs as the live project list.
      const list = projectSummaries({
        ledger, registry, projects:options.probes, neoFolder, probeStaleMs, keepPatterns,
        deployTargets:project => map.targets(project),
      }, now, Number.MAX_SAFE_INTEGER, sessions);
      const checkouts = new Map(list.rows.map(row => [row.name, row.folder]));
      return workspaceView({
        ledger, registry:map, sessions, list, companion, now, workRoot, composeFolders, includePortfolio: true, ...options.settings,
        services:(project, visible) => readServiceSummary(neoFolder, project, now, options.serviceDirectory, visible, checkouts.get(project)),
      }, environment);
    });
    parentPort!.postMessage({view});
  } catch { parentPort!.postMessage(null); }
});

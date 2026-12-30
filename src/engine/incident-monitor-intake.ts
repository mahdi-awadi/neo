import type { MonitorIncidentRef } from "./incident-monitor-identity";
import { readMonitorEpisode, monitorManifest, saveMonitorEpisode, type MonitorEpisode } from "./incident-monitor";
import type { Ledger } from "./ledger";
import { createEngineWorkspaceFiles, workspaceSha256 } from "./main-workspace-file-access";
import { openServiceMonitor } from "./service-monitor";
import type { VerifyHub } from "./verify-hub";
import { WIZARD_FILE_BYTES, wizardHead } from "./workspace-wizard-evidence";
import type { PortfolioScope } from "./workspace-portfolio";

export function monitorVerification(verify: Pick<VerifyHub, "modeFor" | "bugFor"> | undefined, project: string) {
  return verify?.modeFor(project) === "enforce" && verify.bugFor(project);
}

function readMonitor<T>(file: string, project: (monitor: ReturnType<typeof openServiceMonitor>) => T): T | undefined {
  try {
    const monitor = openServiceMonitor(file, { readOnly: true });
    try { return project(monitor); }
    finally { monitor.close(); }
  } catch { return undefined; }
}

export function wizardMonitorOptions(ledger: Ledger) {
  let manifest: string | undefined;
  try { manifest = monitorManifest(ledger); }
  catch { return []; }
  if (!manifest) return [];
  return readMonitor(manifest, monitor => (monitor.status().incidents ?? []).flatMap(row => {
    if (row.next !== "review-dev-bug") return [];
    const episode = readMonitorEpisode(ledger, row.id);
    if (!episode || episode.episode !== row.episode || episode.wizardId) return [];
    return [{ id: row.id, episode: row.episode, project: row.project, stamp: row.checkout,
      severity: row.severity, failureAt: row.failureAt }];
  })) ?? [];
}

type Binding = { wizardId?: string; planId?: number; todoId?: number; criteria?: string[] };
export function validateMonitorIntake(ledger: Ledger, reference: MonitorIncidentRef, scope: PortfolioScope, binding: Binding) {
  try {
    const episode = readMonitorEpisode(ledger, reference.id);
    if (!episode?.contract || episode.episode !== reference.episode || episode.status !== "active" ||
        episode.signal !== "behavior" || episode.environment !== "dev" || episode.checkout !== scope.stamp ||
        episode.project !== scope.project || episode.folder !== scope.folder || episode.manifest !== monitorManifest(ledger) ||
        episode.wizardId !== binding.wizardId || episode.planId !== binding.planId || episode.todoId !== binding.todoId ||
        ledger.todoPaused(scope.folder) ||
        binding.criteria && !binding.criteria.some(text => workspaceSha256(text) === episode.contract)) return;
    const currentHead = wizardHead(createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES));
    if (currentHead.status !== "observed" || currentHead.revision !== episode.baseSha) return;
    return readMonitor(episode.manifest, monitor => {
      const current = monitor.behavior(episode.id);
      if (!current || current.passed || current.observation !== episode.observation || current.sampledAt !== episode.failureAt ||
          current.pin !== episode.pin || current.grantRevision !== episode.grantRevision || current.revision !== episode.baseSha) return;
      if (!binding.todoId && !monitor.status().incidents?.some(row =>
        row.id === episode.id && row.episode === episode.episode && row.next === "review-dev-bug")) return;
      return episode;
    });
  } catch { return undefined; }
}

/** Called within the enclosing wizard or queue transaction. The validator supplies the preceding binding. */
export function bindMonitorIntake(ledger: Ledger, episode: MonitorEpisode,
  link: { wizardId: string } | { planId: number } | { todoId: number }, at: number) {
  saveMonitorEpisode(ledger, { ...episode, ...link }, at);
  ledger.recordEvent("monitor-incident-linked", { folder: episode.folder, at, data: { id: episode.id, episode: episode.episode, ...link } });
}

import { resolve } from "node:path";
import { readMonitorEpisode } from "./incident-monitor";
import type { Ledger } from "./ledger";
import { reportOperations } from "./operations-evidence";
import { openOperationsReceipts } from "./operations-receipts";
import { openServiceMonitor } from "./service-monitor";
import type { SupportProofDeps } from "./support-proof";

/** This bridge is opt-in in the isolated engine. The configured files are the same protected sources as the #11 CLI. */
export function supportRecoveryFor(ledger: Ledger, ledgerPath: string, policies?: Readonly<Record<string, string>>): SupportProofDeps["recovery"] {
  if (!policies || !Object.keys(policies).length) return;
  return (scope, taskId, todoId, incidentId, verificationId, head) => {
    try {
      if (!Object.hasOwn(policies, scope.project)) return;
      const policy = policies[scope.project];
      if (!policy) return;
      const episode = readMonitorEpisode(ledger, incidentId);
      if (!episode || episode.project !== scope.project || episode.folder !== scope.folder || episode.checkout !== scope.checkout ||
          episode.wizardId !== taskId || episode.todoId !== todoId) return;
      const config = openOperationsReceipts(policy);
      if (!config || config.ledger !== resolve(ledgerPath)) return;
      const monitor = openServiceMonitor(config.monitor, { readOnly: true });
      try {
        const report = reportOperations(ledger, { episode: id => readMonitorEpisode(ledger, id), behavior: monitor.behavior },
          incidentId, config.source);
        if (report.state !== "observed-recovery" || report.mode !== "observed" || report.incident !== incidentId ||
            report.episode !== episode.episode || report.verification !== verificationId || report.target.sha !== head ||
            report.target.project !== scope.project || report.target.checkout !== scope.checkout || !config.current()) return;
        return { mode: report.mode, environment: report.target.environment, deployment: report.deployment, observation: report.recovery.observation,
          observedAt: report.recovery.observedAt, episode: episode.episode, manifest: report.target.manifest };
      } finally { monitor.close(); }
    } catch { return; }
  };
}

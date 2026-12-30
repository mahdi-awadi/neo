// Operator-side import only. A GitHub issue is a historical reference for triage.
import { join } from "node:path";
import { openConnectionStore } from "./connection-store";
import { headOf } from "./git-read";
import { openInbox } from "./inbox";
import { openLedger } from "./ledger";
import { readMonitoredServiceFact } from "./service-evidence";
import { measuredAt } from "./service-monitor-fact";
import { containsPath, monitorDatabaseIdentity } from "./service-monitor-files";
import { loadMonitorScope } from "./service-monitor-scope";
import { serviceMonitorState } from "./service-monitor-state";
import { SupportError } from "./support-errors";
import { issueImport } from "./support-store";

const hold = (): never => { throw new SupportError("held"); };

export function importSupportIssue(manifest: string, alias: string, inboxPath: string) {
  try {
    const monitor = loadMonitorScope(manifest);
    const pin = monitor.pins.find(item => item.plan.identity.name === alias);
    if (!pin || pin.plan.target.service !== "githubIssue" || pin.mode !== "direct" || pin.task !== "issue" ||
      pin.scope.environment !== "dev") return hold();
    const { directory, ledger: path, workRoot } = monitor.settings;
    const { root, project, checkout, revision, freshMs } = pin.scope;
    const inboxIdentity = monitorDatabaseIdentity(inboxPath);
    if (inboxPath === manifest || inboxPath === path || containsPath(workRoot, inboxPath) ||
      containsPath(directory, inboxPath) || inboxIdentity === monitorDatabaseIdentity(path) ||
      inboxIdentity === monitorDatabaseIdentity(join(directory, "connections.sqlite"))) return hold();
    const ledger = openLedger(path, { noMigrate: true, readonly: true, busyTimeoutMs: 2000 });
    try {
      const state = serviceMonitorState(ledger, monitor.id, new Set(monitor.pins.map(item => item.ref)));
      const saved = state.get(state.read(), pin.ref);
      const now = Date.now();
      if (!monitor.admitted(pin.scope) || saved.lease || saved.failures || !saved.success ||
        now - saved.success.measuredAt >= freshMs || headOf(root) !== revision) return hold();
      const record = readMonitoredServiceFact(root, directory, pin.plan, pin.grantRevision, pin.ref, now);
      const target = pin.plan.target;
      if (!record || record.digest !== saved.success.digest || record.monitor.checkout !== checkout ||
        record.monitor.freshMs !== freshMs || record.monitor.delivery || record.fact.source !== "read" ||
        record.fact.service !== target.service || record.fact.environment !== "dev" || record.fact.revision !== revision ||
        record.fact.binding !== "mapped" || record.fact.issue !== "#" + target.number ||
        (record.fact.state !== "open" && record.fact.state !== "resolved") ||
        record.fact.observedAt !== saved.success.observedAt || measuredAt(record.fact) !== saved.success.measuredAt) return hold();
      const connection = openConnectionStore(directory, { existing: true });
      try {
        const grant = connection.get(pin.plan.identity);
        if (!grant || grant.revision !== pin.grantRevision || !connection.ready(grant)) return hold();
        const inbox = openInbox(inboxPath, { supportEnabled: true });
        try {
          const latest = state.get(state.read(), pin.ref);
          if (!monitor.admitted(pin.scope) || monitorDatabaseIdentity(inboxPath) !== inboxIdentity ||
            latest.lease || latest.failures || latest.success?.digest !== record.digest ||
            Date.now() - measuredAt(record.fact) >= freshMs || headOf(root) !== revision || !connection.ready(grant)) return hold();
          return inbox.support[issueImport]({ project, folder: root, checkout, customerId: null }, {
            account: pin.plan.connection.account, repository: target.repository, number: target.number,
            revision, pin: pin.ref, digest: record.digest, observedAt: record.fact.observedAt,
          });
        } finally { inbox.close(); }
      } finally { connection.close(); }
    } finally { ledger.close?.(); }
  } catch {
    // Refusals must never disclose file paths, tokens or provider responses.
    return hold();
  }
}

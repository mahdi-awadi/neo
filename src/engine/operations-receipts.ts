/** Protected operator-side input for the operations report. No project checkout can supply a receipt. */
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { operationsProfile, type OperationsReceipts } from "./operations-evidence";
import { opsName } from "./operations-inputs";
import { containsPath, monitorDatabaseIdentity, privateMonitorDirectory, readPrivateMonitorFile } from "./service-monitor-files";

const path = z.string().min(2).max(1024).refine(p => resolve(p) === p && !/[\p{Cc}\p{Cf}]/u.test(p));
const protectedProfile = z.strictObject({
  version: z.literal(1), ledger: path, monitor: path, directory: path, workRoot: path,
  workerUids: z.array(z.int().positive().max(4_294_967_294)).min(1).max(32), profile: operationsProfile,
});
const manifestLimit = 64 * 1024;
const reportLimit = 4 * 1024 * 1024;

export function openOperationsReceipts(policyPath: string) {
  try {
    const policy = readPrivateMonitorFile(policyPath, manifestLimit);
    const config = protectedProfile.parse(JSON.parse(policy.text));
    const { ledger, monitor, directory, workRoot, workerUids, profile } = config;
    const uid = process.geteuid?.();
    if (uid === undefined || uid !== process.getuid?.() || workerUids.includes(uid) || new Set(workerUids).size !== workerUids.length ||
        profile.folder !== join(workRoot, profile.project) ||
        [policyPath, ledger, monitor, directory].some(p => containsPath(workRoot, p)) ||
        [policyPath, ledger, monitor].some(p => containsPath(directory, p)) || dirname(policyPath) !== dirname(monitor)) return;
    privateMonitorDirectory(directory);
    const ledgerIdentity = monitorDatabaseIdentity(ledger);
    const monitorIdentity = readPrivateMonitorFile(monitor, manifestLimit);
    // Both sides must name the same private operator ledger and isolated worker identities.
    const monitorCfg = z.object({ ledger: path, workRoot: path, workerUids: protectedProfile.shape.workerUids }).parse(JSON.parse(monitorIdentity.text));
    if (monitorCfg.ledger !== ledger || monitorCfg.workRoot !== workRoot || monitorCfg.workerUids.length !== workerUids.length ||
        !monitorCfg.workerUids.every(uid => workerUids.includes(uid)) || new Set(monitorCfg.workerUids).size !== workerUids.length) return;
    const envelope = readPrivateMonitorFile(join(directory, "current.json"), reportLimit);
    const bundle = z.strictObject({
      version: z.literal(1), confirmation: z.unknown().optional(), security: z.unknown().optional(), restore: z.unknown().optional(),
      migration: z.unknown().optional(), rollout: z.unknown().optional(),
    }).parse(JSON.parse(envelope.text));
    const source: OperationsReceipts = {
      mode: "observed", profile,
      receipt: kind => bundle[kind],
      report: file => opsName.safeParse(file).success && file !== "current.json" ?
        readPrivateMonitorFile(join(directory, file), reportLimit).text : undefined,
    };
    return {
      ledger, monitor, source,
      current() {
        try {
          return policy.identity === readPrivateMonitorFile(policyPath, manifestLimit).identity &&
            monitorIdentity.identity === readPrivateMonitorFile(monitor, manifestLimit).identity &&
            ledgerIdentity === monitorDatabaseIdentity(ledger) &&
            envelope.identity === readPrivateMonitorFile(join(directory, "current.json"), reportLimit).identity;
        } catch { return false; }
      },
    };
  } catch {
    return;
  }
}

// A privately reviewed manifest binds catalogue selections to exact checkouts and grants.
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { connectionSolo } from "./connection-client";
import { connectionIdentity, schemaHash } from "./connections";
import { servicePlan, type ServicePlan } from "./service-adapters";
import { finopsMonitorPolicy } from "./service-monitor-samples";
import { operationSignal } from "./service-operations-metrics";
import { selectService } from "./service-capabilities";
import { containsPath, monitorDatabaseIdentity, privateMonitorDirectory, readPrivateMonitorFile } from "./service-monitor-files";
import { canDelegatePortfolio, portfolioScope } from "./workspace-portfolio";

export const monitorHash = z.string().regex(/^[a-f0-9]{64}$/);
export const monitorLimit = 32;
const path = z.string().min(2).max(1024).refine(v => resolve(v) === v && !/[\p{Cc}\p{Cf}]/u.test(v));
const task = z.enum(["workflow", "api", "database", "deployment", "issue", "container", "zone", "dashboard", "trace", "ci", "signal", "release", "operations"]);
const rawPin = z.strictObject({
  task, selection: z.record(z.string(), z.unknown()), grantRevision: z.number().int().positive(),
  intervalMs: z.number().int().min(60_000).max(86_400_000).optional(), secretFile: path.optional(),
});
const rawGroup = z.strictObject({
  root: path, project: connectionIdentity.shape.project, checkout: monitorHash,
  environment: connectionIdentity.shape.environment, revision: z.string().regex(/^[a-f0-9]{40}$/),
  freshMs: z.number().int().min(60_000).max(3_600_000), windowMs: z.number().int().min(1000).max(300_000),
  correlate: z.boolean(), pins: z.array(rawPin).min(1).max(monitorLimit),
});
export const incidentMonitorSignal = z.union([operationSignal,
  z.enum(["lastSeen", "connections", "overdue", "http5xx", "correlated"])]);
export const incidentSeverity = z.enum(["critical", "high", "normal", "low"]);
const incidentPolicy = z.strictObject({
  confirmations: z.number().int().min(2).max(8),
  prodTelemetry: z.enum(["never", "redacted"]).default("never"),
  severity: z.partialRecord(incidentMonitorSignal, incidentSeverity).default({}),
  maxTasksPerDay: z.number().int().min(0).max(20),
  topN: z.number().int().min(1).max(8),
});
const rawManifest = z.strictObject({
  version: z.literal(1), enabled: z.boolean(), workerUids: z.array(z.number().int().positive().max(4_294_967_294)).min(1).max(32),
  workRoot: path, operatorRoot: path, directory: path, ledger: path, maxPerPass: z.number().int().min(1).max(8),
  incidents: incidentPolicy.optional(),
  finops: finopsMonitorPolicy.optional(),
  groups: z.array(rawGroup).min(1).max(8),
});
const maxManifestBytes = 64 * 1024;
type GroupScope = Omit<z.infer<typeof rawGroup>, "pins">;
export type MonitorPin = Omit<z.infer<typeof rawPin>, "task"> & {
  ref: string; scope: GroupScope; plan: ServicePlan; task: z.infer<typeof task>; mode: "direct" | "proxy" | "event";
};

export const incidentRoles = ["workflow", "api", "database", "deployment", "issue"] as const;
function eligible(folder: GroupScope, workRoot: string) {
  const current = portfolioScope(folder.project, folder.root);
  return !!current && current.stamp === folder.checkout && canDelegatePortfolio(current, workRoot);
}
function reject(): never { throw Error("invalid service monitor manifest"); }

export function loadMonitorScope(file: string) {
  const snapshot = readPrivateMonitorFile(file, maxManifestBytes);
  const { groups: raw, ...settings } = rawManifest.parse(JSON.parse(snapshot.text));
  const { workRoot, operatorRoot, directory, ledger, workerUids } = settings;
  // A file reviewed on the protected side names all worker identities. An absent,
  // privileged or shared UID cannot qualify. Host/mount isolation is an operator prerequisite.
  const uid = process.geteuid?.();
  if (uid === undefined || uid !== process.getuid?.() || workerUids.includes(uid) || new Set(workerUids).size !== workerUids.length ||
    realpathSync(workRoot) !== workRoot || [file, operatorRoot, directory, ledger].some(p => containsPath(workRoot, p))) reject();
  privateMonitorDirectory(operatorRoot);
  privateMonitorDirectory(directory);
  const connectionDb = join(directory, "connections.sqlite");
  if (ledger === connectionDb || ledger === join(directory, "services.sqlite")) reject();
  const ledgerIdentity = monitorDatabaseIdentity(ledger);
  const storeIdentity = monitorDatabaseIdentity(connectionDb);
  if (ledgerIdentity === storeIdentity) reject();
  const aliases = new Set<string>();
  const groups = raw.map(({ pins, ...scope }) => {
    if (scope.windowMs > scope.freshMs || scope.root !== join(workRoot, scope.project)) reject();
    const ref = schemaHash(scope);
    const selected = pins.map((pin): MonitorPin => {
      const plan = servicePlan(pin.selection);
      const cap = selectService(plan, { project: scope.project, environment: scope.environment, task: pin.task, intent: "diagnose" });
      if (!cap || cap.mode === "import" || plan.revision !== scope.revision || aliases.has(plan.identity.name)) reject();
      if (cap.mode === "event") {
        if (plan.target.service !== "github" || pin.intervalMs !== undefined || !pin.secretFile ||
          dirname(pin.secretFile) !== directory || !/^webhook-[A-Za-z0-9_-]+\.key$/.test(pin.secretFile.slice(directory.length + 1))) reject();
      } else if (pin.intervalMs === undefined || pin.secretFile !== undefined) reject();
      aliases.add(plan.identity.name);
      return { ...pin, scope, plan, mode: cap.mode, ref: schemaHash([ref, pin.task, plan.connection, pin.grantRevision]) };
    });
    if (scope.correlate && incidentRoles.some(role => selected.filter(p => p.task === role && p.mode !== "event").length !== 1)) reject();
    return { ref, scope, pins: selected };
  });
  const pins = groups.flatMap(group => group.pins);
  if (pins.length > monitorLimit || new Set(groups.map(g => g.ref)).size !== groups.length) reject();
  function current() {
    try {
      return readPrivateMonitorFile(file, maxManifestBytes).identity === snapshot.identity &&
        monitorDatabaseIdentity(ledger) === ledgerIdentity && monitorDatabaseIdentity(connectionDb) === storeIdentity;
    } catch { return false; }
  }
  function admitted(scope?: GroupScope) {
    try {
      return settings.enabled && current() && !connectionSolo(operatorRoot) &&
        (!scope || (eligible(scope, workRoot) && !connectionSolo(scope.root)));
    } catch { return false; }
  }
  return { settings, groups, pins, current, admitted, id: schemaHash(file), eligible: (scope: GroupScope) => eligible(scope, workRoot) };
}
export type MonitorScope = ReturnType<typeof loadMonitorScope>;

/** Synthetic report producer for one existing delivery fixture. Never use as an operational producer. */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDrill } from "../../../src/engine/backup/drill";
import { snapshotBinding } from "../../../src/engine/backup/manifest";
import { takeSnapshot } from "../../../src/engine/backup/run";
import { canonicalJson, manifestHash, proposalKey } from "../../../src/engine/deploy-manifest";
import { liveMetaKey } from "../../../src/engine/deploy-runner";
import type { DeployManifest, HealthSample } from "../../../src/engine/deploy-types";
import type { Ledger } from "../../../src/engine/ledger";
import { regressionEvidence, type OperationsEpisode } from "../../../src/engine/operations-cause";
import type { OperationsReceipts } from "../../../src/engine/operations-evidence";
import { operationsDigest, type ArtifactSubject } from "../../../src/engine/operations-inputs";
import { candidateTree, exactMigrationFiles } from "../../../src/engine/operations-migration";
import { readPrivateMonitorFile } from "../../../src/engine/service-monitor-files";

type ReceiptKind = Parameters<OperationsReceipts["receipt"]>[0];

export async function prepareRecovery(options: {
  operator: string; ledger: Ledger; episode: OperationsEpisode; verificationId: number;
  imageDigest: string; previousImageDigest: string;
}) {
  const { operator, ledger, episode } = options;
  const v = ledger.verificationById(options.verificationId);
  const old = v?.baseSha;
  const evidence = v && regressionEvidence(v);
  if (!v || !old || !evidence || old !== episode.baseSha || episode.environment !== "dev" ||
      !/^sha256:[a-f0-9]{64}$/.test(options.imageDigest) || !/^sha256:[a-f0-9]{64}$/.test(options.previousImageDigest))
    throw new Error("Missing exact fixture repair and image inputs");
  const tree = candidateTree(episode.folder, v.headSha);
  if (!tree) throw new Error("Missing fixture tree");
  const reports = join(operator, "simulated-recovery");
  mkdirSync(reports, { mode: 0o700 });
  const put = (file: string, value: unknown) => {
    const bytes = JSON.stringify(value);
    writeFileSync(join(reports, file), bytes, { mode: 0o600 });
    return { file, digest: operationsDigest(bytes) };
  };
  const host = "fixture-dev";
  const service = "parcel";
  const images = { [service]: "fixture.invalid/parcel@" + options.imageDigest };
  const previous = { [service]: "fixture.invalid/parcel@" + options.previousImageDigest };
  const now = Math.max(Date.now(), v.endedAt + 1);
  const health = { windows: 1, windowMs: 120_000, sampleMs: 60_000, severeConsecutive: 1, restartDelta: 1,
    errorRateFactor: 2, minRequests: 1, absErrorRate: 0.02, sampleGapRestart: 2, rollbackWindowMs: 120_000 };
  const manifest: DeployManifest = {
    v: 1, kind: "deploy", project: episode.project, env: "dev", host, services: [service], images, sha: v.headSha, prevSha: old,
    migrations: [], compat: "none", backup: false, autoRollback: true,
    evidence: { verificationId: v.id, policyHash: v.policyHash! },
    verify: { windows: health.windows, windowMs: health.windowMs, sampleMs: health.sampleMs },
    prodConfigChanged: [], firstNeoDeploy: false, reason: "Synthetic approved-delivery exercise",
    cause: { incidentId: episode.id, todoId: episode.todoId },
  };
  const subject: ArtifactSubject = {
    project: episode.project, checkout: episode.checkout, environment: "dev", host, sha: v.headSha,
    tree, manifest: manifestHash(manifest), images,
  };
  const store = { name: "parcel", source: join(reports, "parcel.db") };
  const db = new Database(store.source, { create: true });
  try { db.exec("PRAGMA user_version=1; CREATE TABLE parcels(id INTEGER PRIMARY KEY); INSERT INTO parcels VALUES (1)"); }
  finally { db.close(); }
  const snapshots = join(reports, "snapshots");
  const snapshot = await takeSnapshot({ source: store.source, name: store.name, dir: snapshots, compress: true, minFreeGb: 0,
    keep: { keepRecent: 2, keepDaily: 0, keepWeekly: 0 } });
  if (!snapshot.ok) throw new Error(snapshot.code);
  const binding = snapshotBinding(snapshot.manifest);
  const drill = await runDrill({ dir: snapshots, names: [store.name] });
  if (!binding || !drill.ok) throw new Error("Synthetic restore could not be checked");
  const [{ counts: _counts, ...restored }] = drill.checked as [typeof drill.checked[number]];
  const baseline = put("baseline.json", { fingerprints: [], incomplete: [] });
  const raw = {
    semgrep: { results: [], errors: [] },
    gitleaks: [],
    osv: { results: [{ source: { path: "bun.lock" }, packages: [{ package: { name: "parcel-fixture", version: "1.0.0", ecosystem: "npm" }, groups: [] }] }] },
    trivy: { ArtifactType: "container_image", Metadata: { RepoDigests: [images[service]!] },
      Results: [{ Target: "parcel", Class: "lang-pkgs", Type: "npm" }] },
  };
  const pins: OperationsReceipts["profile"]["scans"] = (["semgrep", "gitleaks", "osv", "trivy"] as const).map(tool => ({
    tool, ...(tool === "trivy" && { service }),
    executable: "sha256:" + operationsDigest("synthetic-" + tool), coverage: ["parcel-fixture"],
  }));
  const scans = pins.map(pin => ({ ...pin, ...put(pin.tool + ".json", raw[pin.tool]),
    completedAt: Date.now(), dbAt: now, complete: true, skipped: [] }));
  const migrationGlobs = ["migrations/**"];
  const files = exactMigrationFiles(episode.folder, old, v.headSha, migrationGlobs);
  if (!files || files.length > 0) throw new Error("The fixture expected no migration changes");
  const cause = ledger.latestCause({ orderId: v.orderId, todoId: v.todoId });
  const boundCause = cause && !("noDefectFound" in cause.body) ? cause : undefined;
  const experiment = boundCause && "distinguishingExperiment" in boundCause.body ? boundCause.body.distinguishingExperiment : "fixture criterion";
  const receipts: Partial<Record<ReceiptKind, unknown>> = {
    confirmation: { incident: episode.id, episode: episode.episode, verification: v.id, base: old, head: v.headSha,
      criterion: episode.contract, checkedAt: Date.now(), experiment: operationsDigest(experiment), evidence,
      ...(boundCause && { cause: boundCause.id }) },
    security: { subject, baseline, scans },
    restore: { subject, snapshots: [binding], drills: [restored], failures: [] },
    migration: { subject, base: old, globs: operationsDigest(JSON.stringify(migrationGlobs)), checkedAt: Date.now(), files, claims: [] },
  };
  const at = Date.now();
  ledger.setMeta(liveMetaKey(episode.project, "dev"), { sha: old, digests: previous, at: at - 1 }, at - 1);
  const created = ledger.insertProposal({
    project: episode.project, folder: episode.folder, env: "dev", host, kind: "deploy", state: "proposed", manifest,
    manifestHash: subject.manifest, proposalKey: proposalKey(manifest), sha: v.headSha, prevSha: old, digests: images,
    prevDigests: previous, evidenceId: v.id, policyHash: v.policyHash, migrationCompat: "none", breakGlass: false,
    proposedBy: "fixture:synthetic",
  }, at);
  if (!("row" in created)) throw new Error("Expected one new simulated proposal");
  const row = created.row;
  const source: OperationsReceipts = {
    mode: "synthetic",
    profile: { project: episode.project, folder: episode.folder, checkout: episode.checkout, host, service, health,
      environment: "dev", baselineDigest: baseline.digest, scans: pins, stores: [store], migrationGlobs,
      maxAgeMs: 300_000, maxDbAgeMs: 300_000, restoreMaxAgeMs: 300_000 },
    receipt: kind => receipts[kind],
    report: file => readPrivateMonitorFile(join(reports, file), 1024 * 1024).text,
  };
  return {
    source, subject, deployment: row.id,
    writeOperatorPolicy(options: { ledgerPath: string; monitorPath: string; workRoot: string }) {
      // Only for the negative CLI check. The observed reader must reject this marked fixture deploy.
      put("current.json", { version: 1, ...receipts });
      const path = join(operator, "operations.json");
      writeFileSync(path, JSON.stringify({
        version: 1, ledger: options.ledgerPath, monitor: options.monitorPath, workRoot: options.workRoot,
        directory: reports, workerUids: [(process.geteuid?.() ?? 0) + 10_000], profile: source.profile,
      }), { mode: 0o600 });
      return path;
    },
    simulateRollout(at = Date.now()) {
      if (at < row.createdAt) throw new Error("Fixture rollout precedes proposal");
      const appliedAt = at + 1;
      const endedAt = appliedAt + health.windowMs;
      const samples: HealthSample[] = [appliedAt, appliedAt + health.sampleMs, endedAt].map(time => ({
        at: time, reached: true, services: [{ service, image: images[service], revision: v.headSha, state: "running", health: "healthy", restarts: 0 }],
      }));
      const approvedRef = "fixture:synthetic-approval";
      if (!ledger.transitionDeploy(row.id, ["proposed"], "live", { approvedBy: "fixture", approvedRef, approvedAt: at,
        attempt: 1, startedAt: appliedAt, endedAt, samples }, endedAt)) throw new Error("Cannot record simulated rollout");
      ledger.setMeta(liveMetaKey(episode.project, "dev"), { sha: v.headSha, deployId: row.id, digests: images, at: endedAt }, endedAt);
      receipts.rollout = { subject, incident: episode.id, episode: episode.episode, deployment: row.id, verification: v.id,
        approval: operationsDigest(approvedRef), appliedAt, checkedAt: endedAt, samples: operationsDigest(canonicalJson(samples)) };
      return { appliedAt, endedAt };
    },
  };
}

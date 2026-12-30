/** Read-only incident readiness. Inputs come from the engine monitor and protected operator sources. */
import { z } from "zod";
import { restoreReadiness, opsStore } from "./operations-backup";
import { exactIncidentTask, incidentCause, type OperationsEpisode } from "./operations-cause";
import { manifestHash } from "./deploy-manifest";
import { readFreeze, readLive } from "./deploy-runner";
import type { HealthJudgeCfg } from "./deploy-cfg";
import type { Ledger } from "./ledger";
import { exactImages, freshOperations, opsArtifact, opsCommit, opsEnvironment, opsHash, opsName, opsTime } from "./operations-inputs";
import { candidateTree, migrationReadiness } from "./operations-migration";
import { rolloutEvidence, rolloutReceipt, type OperationsBehavior } from "./operations-rollout";
import { reviewArtifact, scanPin } from "./operations-security";

export interface OperationsMonitor {
  episode(id: number): OperationsEpisode | undefined;
  behavior(id: number): OperationsBehavior | undefined;
}

export const operationsProfile = z.strictObject({
  project: opsName, folder: z.string().startsWith("/"), checkout: opsHash, environment: opsEnvironment,
  host: opsName, service: opsName, maxAgeMs: opsTime, maxDbAgeMs: opsTime, restoreMaxAgeMs: opsTime,
  baselineDigest: opsHash, scans: z.array(scanPin).min(4).max(67),
  stores: z.array(opsStore).min(1).max(64), migrationGlobs: z.array(z.string().max(512)).min(1).max(64),
  health: z.strictObject({
    windows: opsTime, windowMs: opsTime, sampleMs: opsTime, severeConsecutive: opsTime, restartDelta: opsTime,
    errorRateFactor: z.number().positive(), minRequests: opsTime, absErrorRate: z.number().min(0).max(1),
    sampleGapRestart: opsTime, rollbackWindowMs: opsTime,
  } satisfies Record<keyof HealthJudgeCfg, z.ZodType>),
});

export interface OperationsReceipts {
  readonly mode: "observed" | "synthetic";
  readonly profile: z.infer<typeof operationsProfile>;
  receipt(kind: "confirmation" | "security" | "restore" | "migration" | "rollout"): unknown;
  report(file: string): string | undefined;
}

export function reportOperations(ledger: Ledger, monitor: OperationsMonitor, id: number, source: OperationsReceipts, now = Date.now()) {
  const unavailable = { mode: source.mode, state: "unknown" as const, next: "incident" as const };
  try {
    const episode = monitor.episode(id);
    const profile = operationsProfile.safeParse(source.profile).data;
    if (!episode || !profile || source.mode === "synthetic" && profile.environment !== "dev" || episode.id !== id || episode.project !== profile.project ||
        episode.folder !== profile.folder || episode.checkout !== profile.checkout) return unavailable;
    const task = exactIncidentTask(ledger, episode, now);
    const cause = incidentCause(ledger, episode, task, source.receipt("confirmation"), now, profile.maxAgeMs);
    const scoped = { mode: source.mode, incident: id, episode: episode.episode, ...cause };
    if (!task || cause.defect !== "contract-reproduced" || !freshOperations(task.v.endedAt, now, profile.maxAgeMs)) return { ...scoped, state: "unknown" as const, next: "repair-proof" as const };
    const { v } = task;
    const row = ledger.deploysFor(profile.project, profile.environment, 1)[0];
    const m = row?.manifest;
    const base = row?.prevSha;
    const tree = candidateTree(episode.folder, v.headSha);
    const previous = readLive(ledger, episode.project, profile.environment);
    if (!row || !m || !tree || !base || !opsCommit.safeParse(base).success || base === v.headSha ||
        (source.mode === "synthetic") !== (row.proposedBy === "fixture:synthetic") ||
        row.project !== episode.project || row.folder !== episode.folder || row.env !== profile.environment || row.host !== profile.host ||
        row.kind !== "deploy" || m.kind !== row.kind || m.project !== row.project || m.env !== row.env || m.host !== row.host ||
        row.breakGlass || m.breakGlass || !["proposed", "live"].includes(row.state) || row.manifestHash !== manifestHash(m) ||
        row.sha !== v.headSha || m.sha !== v.headSha || m.prevSha !== base ||
        m.cause?.incidentId !== episode.id || m.cause.todoId !== episode.todoId ||
        m.compatibility?.some(cell => cell.result !== "pass") ||
        row.evidenceId !== v.id || row.policyHash !== v.policyHash || !("verificationId" in m.evidence) ||
        m.evidence.verificationId !== v.id || m.evidence.policyHash !== v.policyHash ||
        row.createdAt < v.endedAt || !freshOperations(row.updatedAt, now, profile.maxAgeMs) ||
        !exactImages(row.digests, m.images, m.services) || !m.services.includes(profile.service) ||
        row.state === "proposed" && (readFreeze(ledger) || !previous || previous.sha !== base || !row.prevDigests ||
          !exactImages(previous.digests, row.prevDigests, m.services) || previous.at > row.createdAt ||
          !freshOperations(previous.at, now, profile.maxAgeMs)) ||
        m.verify.windows !== profile.health.windows || m.verify.windowMs !== profile.health.windowMs ||
        m.verify.sampleMs !== profile.health.sampleMs) return { ...scoped, state: "unknown" as const, next: "change-packet" as const };
    const subject = opsArtifact.parse({ project: episode.project, checkout: episode.checkout, environment: row.env,
      host: row.host, sha: row.sha, tree, manifest: row.manifestHash, images: m.images });
    const restore = restoreReadiness({ subject, stores: profile.stores, now, maxAgeMs: profile.restoreMaxAgeMs }, source.receipt("restore"));
    const security = reviewArtifact({ subject, expected: profile.scans, baselineDigest: profile.baselineDigest,
      now, maxAgeMs: profile.maxAgeMs, maxDbAgeMs: profile.maxDbAgeMs, read: file => source.report(file) }, source.receipt("security"));
    const migrations = migrationReadiness({ subject, folder: row.folder, previous: base, globs: profile.migrationGlobs,
      listed: m.migrations, declared: m.compat, now, maxAgeMs: profile.maxAgeMs }, source.receipt("migration"));
    const packet = {
      ...scoped, target: subject, previous: base, deployment: row.id, verification: v.id, policy: v.policyHash,
      checks: v.evidence.filter(e => e.kind === "check" && e.source === "engine" && !e.private).map(e => e.name),
      restore, security, migrations,
    };
    if (migrations.compatibility === "unknown" || row.migrationCompat !== migrations.compatibility ||
        restore.state !== "ready" || security.state !== "clear" ||
        m.autoRollback && migrations.rollback !== "image-compatible") return { ...packet, state: "blocked" as const, next: "evidence" as const };
    const stillCurrent = () => {
      const current = monitor.episode(id);
      const latest = ledger.deploysFor(profile.project, profile.environment, 1)[0];
      return !!current && current.episode === episode.episode && current.failureAt === episode.failureAt &&
        latest?.id === row.id && latest.state === row.state && latest.updatedAt === row.updatedAt &&
        latest.manifestHash === row.manifestHash && exactIncidentTask(ledger, current, now)?.v.id === v.id;
    };
    if (row.state === "proposed") return stillCurrent() && !readFreeze(ledger) ?
      { ...packet, state: "ready-for-review" as const, next: "operator-approval" as const } : unavailable;
    const rawRollout = source.receipt("rollout");
    const rollout = rolloutReceipt.safeParse(rawRollout).data;
    const target = rollout && monitor.episode(rollout.incident);
    const targetBound = target?.episode === rollout?.episode && target?.environment === subject.environment &&
      target.project === episode.project && target.folder === episode.folder && target.checkout === episode.checkout &&
      target.signal === "behavior" && target.contract === episode.contract &&
      (target.id === episode.id || (target.environment === "prod" && target.baseSha === base &&
        rollout?.repair?.id === episode.id && rollout.repair.episode === episode.episode));
    if (!target || !targetBound) return { ...packet, state: "unknown" as const, next: "recovery-observation" as const };
    const behavior = monitor.behavior(target.id);
    const recovery = rolloutEvidence({ ledger, episode: target, behavior, subject, row, proof: v, health: profile.health,
      healthService: profile.service, now, maxAgeMs: profile.maxAgeMs }, rawRollout);
    const currentTarget = monitor.episode(target.id);
    if (!recovery || !stillCurrent() || currentTarget?.episode !== target.episode || currentTarget.failureAt !== target.failureAt)
      return { ...packet, state: "unknown" as const, next: "recovery-observation" as const };
    return { ...packet, recovery, state: source.mode === "synthetic" ? "simulated-recovery" as const : "observed-recovery" as const, next: "operator-review" as const };
  } catch {
    return unavailable;
  }
}

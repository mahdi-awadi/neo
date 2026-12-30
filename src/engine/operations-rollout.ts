import { z } from "zod";
import { recordedDeliveryDeploy } from "./delivery-status";
import type { HealthJudgeCfg } from "./deploy-cfg";
import { judgeWindow, observedPinnedHealth } from "./deploy-health";
import { canonicalJson } from "./deploy-manifest";
import { readLive } from "./deploy-runner";
import type { HealthSample } from "./deploy-types";
import type { DeployRow, Ledger, StoredVerification } from "./ledger";
import type { OperationsEpisode } from "./operations-cause";
import { exactArtifact, exactImages, freshOperations, operationsDigest, opsArtifact, opsHash, opsTime, type ArtifactSubject } from "./operations-inputs";

const rolloutEpisode = z.strictObject({ id: z.int().positive(), episode: opsHash });
export const rolloutReceipt = z.strictObject({
  subject: opsArtifact, incident: z.int().positive(), episode: opsHash, deployment: z.int().positive(), verification: z.int().positive(),
  repair: rolloutEpisode.optional(), approval: opsHash, appliedAt: opsTime, checkedAt: opsTime, samples: opsHash,
});

export interface OperationsBehavior {
  project: string;
  folder: string;
  checkout: string;
  environment: "dev" | "prod";
  resource: string;
  contract: string;
  revision: string;
  imageDigest?: string;
  sampledAt: number;
  observation: string;
  passed: boolean;
  pin: string;
  grantRevision: number;
}

export function rolloutEvidence(input: {
  ledger: Ledger;
  episode: OperationsEpisode;
  behavior?: OperationsBehavior;
  subject: ArtifactSubject;
  row: DeployRow;
  proof: StoredVerification;
  health: HealthJudgeCfg;
  healthService: string;
  now: number;
  maxAgeMs: number;
}, raw: unknown) {
  const { ledger, episode, behavior, subject, row, proof, now, maxAgeMs } = input;
  const receipt = rolloutReceipt.safeParse(raw).data;
  if (!receipt || !exactArtifact(receipt.subject, subject) || receipt.incident !== episode.id ||
      receipt.episode !== episode.episode || receipt.deployment !== row.id || receipt.verification !== proof.id ||
      receipt.approval !== operationsDigest(row.approvedRef ?? "") || !freshOperations(receipt.checkedAt, now, maxAgeMs) ||
      !recordedDeliveryDeploy(row, readLive(ledger, subject.project, subject.environment), subject.sha, proof.endedAt, now) ||
      receipt.appliedAt < row.startedAt! || receipt.appliedAt > row.endedAt! || receipt.checkedAt < row.endedAt!) return;
  const samples = row.samples;
  if (!Array.isArray(samples) || !samples.length || samples.length > 2000 ||
      operationsDigest(canonicalJson(samples)) !== receipt.samples ||
      !watchPassed(samples, row, input.health, receipt.appliedAt, now)) return;
  const digest = subject.images[input.healthService]?.split("@")[1];
  if (!behavior || subject.environment !== episode.environment || behavior.environment !== subject.environment ||
      behavior.project !== episode.project || behavior.folder !== episode.folder || behavior.checkout !== episode.checkout ||
      behavior.resource !== episode.resource || behavior.contract !== episode.contract ||
      behavior.revision !== subject.sha || !digest || behavior.imageDigest !== digest ||
      behavior.sampledAt <= Math.max(row.endedAt!, episode.failureAt, samples.at(-1)!.at) ||
      !freshOperations(behavior.sampledAt, now, maxAgeMs) || !behavior.passed || behavior.observation === episode.observation ||
      !opsHash.safeParse(behavior.observation).success || !opsHash.safeParse(behavior.pin).success ||
      !Number.isSafeInteger(behavior.grantRevision) || behavior.grantRevision < 1) return;
  return { deployment: row.id, observedAt: behavior.sampledAt, observation: behavior.observation,
    imageDigest: digest, healthThrough: samples.at(-1)!.at };
}

const watchCounters = z.strictObject({ requests: z.int().nonnegative(), errors: z.int().nonnegative() })
  .refine(({ requests, errors }) => errors <= requests).optional();

function watchPassed(samples: HealthSample[], row: DeployRow, cfg: HealthJudgeCfg, applied: number, now: number) {
  const { manifest } = row;
  const { windows, windowMs, sampleMs } = manifest.verify;
  if (windows !== cfg.windows || windowMs !== cfg.windowMs || sampleMs !== cfg.sampleMs ||
      ![windows, windowMs, sampleMs].every(n => Number.isSafeInteger(n) && n > 0) || windows * windowMs < sampleMs * 2 ||
      observedPinnedHealth(samples, manifest, applied, now) !== "observed") return false;
  const watch = samples.filter(sample => sample.at >= applied);
  if (watch.length < 2 || watch[0]!.at - applied > sampleMs ||
      watch.at(-1)!.at - applied < windows * windowMs || watch.at(-1)!.at > row.endedAt!) return false;
  if (!watch.every((sample, index) => {
    const prior = watch[index - 1];
    if (!Number.isSafeInteger(sample.at) || prior && (sample.at <= prior.at || sample.at - prior.at > sampleMs * cfg.sampleGapRestart) ||
        sample.reached !== true || sample.services.length !== manifest.services.length ||
        sample.services.some(service => service.revision !== row.sha || service.state !== "running" ||
          service.health !== "healthy" && service.health !== "none" ||
          !Number.isSafeInteger(service.restarts) || service.restarts < 0 ||
          prior && service.restarts < (prior.services.find(s => s.service === service.service)?.restarts ?? 0)) ||
        observedPinnedHealth([sample], manifest, applied, sample.at) !== "observed" ||
        !watchCounters.safeParse(sample.counters).success) return false;
    return exactImages(Object.fromEntries(sample.services.map(service => [service.service, service.image ?? ""])), manifest.images, manifest.services);
  })) return false;
  const baseline = z.object({ requests: z.number().nonnegative().optional(), errors: z.number().nonnegative().optional(),
    spanMs: z.number().nonnegative().optional() }).safeParse(row.baseline ?? {}).data;
  return !!baseline && judgeWindow(watch, baseline, manifest, cfg).kind === "ok";
}

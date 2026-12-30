import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { canonicalJson, manifestHash, proposalKey } from "../src/engine/deploy-manifest";
import { DEFAULT_DEPLOY_CFG } from "../src/engine/deploy-cfg";
import { liveMetaKey } from "../src/engine/deploy-runner";
import type { DeployManifest, HealthSample } from "../src/engine/deploy-types";
import { operationsDigest, type ArtifactSubject } from "../src/engine/operations-inputs";
import { rolloutEvidence, type OperationsBehavior } from "../src/engine/operations-rollout";
import { regressionEvidence, type OperationsEpisode } from "../src/engine/operations-cause";

test("rollout requires approved same-environment, revision, full watch and a strictly newer pinned behavior", () => {
  const ledger = openLedger(":memory:");
  try {
    const start = 1_800_000_000_000;
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const digest = "c".repeat(64);
    const imageDigest = "sha256:" + digest;
    const health = { ...DEFAULT_DEPLOY_CFG.verify, windows: 1, windowMs: 200, sampleMs: 100 };
    const episode: OperationsEpisode = { id: 1, episode: digest, project: "parcel", folder: "/fixture/parcel", checkout: digest,
      environment: "dev", baseSha: base, signal: "behavior", contract: digest, resource: digest, pin: digest, grantRevision: 1,
      failureAt: start - 100, observation: digest };
    const images = { app: "fixture.invalid/app@" + imageDigest };
    const m: DeployManifest = { v: 1, project: episode.project, env: "dev", host: "fixture", sha: head, prevSha: base, kind: "deploy",
      services: ["app"], images, migrations: [], compat: "none", autoRollback: true, backup: false,
      evidence: { verificationId: 1, policyHash: digest }, verify: { windows: 1, windowMs: 200, sampleMs: 100 },
      prodConfigChanged: [], firstNeoDeploy: false, reason: "Synthetic proof" };
    const subject: ArtifactSubject = { project: episode.project, checkout: digest, environment: "dev", host: m.host,
      sha: head, tree: head, manifest: manifestHash(m), images };
    const proposal = ledger.insertProposal({ project: episode.project, folder: episode.folder, env: "dev",
      host: m.host, kind: "deploy", manifest: m, manifestHash: subject.manifest, proposalKey: proposalKey(m),
      sha: head, prevSha: base, digests: images, evidenceId: 1, policyHash: digest, migrationCompat: "none",
      breakGlass: false, proposedBy: "fixture", state: "proposed" }, start - 20);
    if (!("row" in proposal)) throw new Error("Missing proposal");
    const id = proposal.row.id;
    const samples: HealthSample[] = [0, 100, 200].map(ms => ({ at: start + ms, reached: true, services: [{
      service: "app", image: images.app, revision: head, state: "running", health: "healthy", restarts: 0,
    }] }));
    const endedAt = start + 200;
    ledger.transitionDeploy(id, ["proposed"], "live", { approvedBy: "fixture", approvedRef: "fixture-approval", approvedAt: start - 10,
      startedAt: start, endedAt, attempt: 1, samples }, endedAt);
    ledger.setMeta(liveMetaKey(episode.project, "dev"), { sha: head, digests: images, deployId: id, at: endedAt }, endedAt);
    const row = ledger.deployById(id)!;
    const proof = { id: 1, orderId: "order", project: episode.project, folder: episode.folder,
      trigger: "reverify", workKind: "bug", required: [], result: "pass", reason: "passed", evidence: [], findings: [],
      baseSha: base, headSha: head, policyHash: digest, envId: "fixture", startedAt: start - 99, endedAt: start - 50 } as const;
    const behavior: OperationsBehavior = { project: episode.project, folder: episode.folder, environment: "dev", checkout: digest,
      resource: digest, contract: digest, revision: head, imageDigest, sampledAt: endedAt + 1, passed: true,
      observation: "d".repeat(64), pin: digest, grantRevision: 2 };
    const receipt = { subject, incident: 1, episode: episode.episode, deployment: id, verification: 1,
      approval: operationsDigest("fixture-approval"), checkedAt: endedAt, appliedAt: start, samples: operationsDigest(canonicalJson(samples)) };
    const input = { ledger, episode, behavior, subject, row, proof: { ...proof, required: [], evidence: [], findings: [] },
      health, healthService: "app", now: endedAt + 2, maxAgeMs: 1_000 };
    expect(rolloutEvidence(input, receipt)?.observedAt).toBe(behavior.sampledAt);
    expect(rolloutEvidence({ ...input, behavior: { ...behavior, environment: "prod" } }, receipt)).toBeUndefined();
    expect(rolloutEvidence({ ...input, behavior: { ...behavior, sampledAt: endedAt } }, receipt)).toBeUndefined();
    expect(rolloutEvidence({ ...input, behavior: { ...behavior, passed: false } }, receipt)).toBeUndefined();
    expect(rolloutEvidence({ ...input, behavior: { ...behavior, imageDigest: "sha256:" + "e".repeat(64) } }, receipt)).toBeUndefined();
    expect(rolloutEvidence({ ...input, episode: { ...episode, failureAt: endedAt + 2 } }, receipt)).toBeUndefined();
    expect(rolloutEvidence({ ...input, row: { ...row, breakGlass: true } }, receipt)).toBeUndefined();
    const inconsistent = samples.map(sample => ({ ...sample, counters: { requests: 2, errors: 3 } }));
    expect(rolloutEvidence({ ...input, row: { ...row, samples: inconsistent } },
      { ...receipt, samples: operationsDigest(canonicalJson(inconsistent)) })).toBeUndefined();
    const truncated = samples.slice(0, -1);
    expect(rolloutEvidence({ ...input, row: { ...row, samples: truncated } },
      { ...receipt, samples: operationsDigest(canonicalJson(truncated)) })).toBeUndefined();
    const partial = samples.slice(1);
    expect(rolloutEvidence({ ...input, row: { ...row, samples: partial } },
      { ...receipt, samples: operationsDigest(canonicalJson(partial)), appliedAt: start - 1 })).toBeUndefined();
    ledger.setMeta(liveMetaKey(episode.project, "dev"), { sha: head, digests: images, deployId: id + 1, at: endedAt }, endedAt);
    expect(rolloutEvidence(input, receipt)).toBeUndefined();
  } finally { ledger.close?.(); }
});

test("reproduction needs both exact engine command attempts and their expected classes", () => {
  const argv = ["bun", "test", "./parcel.test.ts"];
  const proof = {
    evidence: [
      { kind: "reproduction", name: "base-1", source: "engine", ok: true, cmd: argv, note: "assertion_failure", exit: 1 },
      { kind: "reproduction", name: "head-1", source: "engine", ok: true, cmd: argv, note: "pass", exit: 0 },
      { kind: "reproduction", name: "reproduced", source: "engine", ok: true, ref: "parcel.test.ts" },
    ],
  } as Parameters<typeof regressionEvidence>[0];
  expect(regressionEvidence(proof)).toMatch(/^[a-f0-9]{64}$/);
  expect(regressionEvidence({ ...proof, evidence: proof.evidence.slice(1) })).toBeUndefined();
  expect(regressionEvidence({ ...proof, evidence: [{ ...proof.evidence[0]!, note: "setup_error" }, ...proof.evidence.slice(1)] })).toBeUndefined();
  expect(regressionEvidence({ ...proof, evidence: [{ ...proof.evidence[0]!, cmd: ["bun", "test", "./unrelated.test.ts"] }, ...proof.evidence.slice(1)] })).toBeUndefined();
});

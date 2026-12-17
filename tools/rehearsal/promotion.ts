// Offline, single-image rehearsal only. It consumes synthetic operator choices and engine records.
// A matching hash binds a simulated choice to the displayed inputs. It does not authenticate an operator.
import { createHash } from "node:crypto";
import { DEFAULT_DEPLOY_CFG } from "../../src/engine/deploy-cfg";
import { findEvidence } from "../../src/engine/deploy-evidence";
import { judgeWindow } from "../../src/engine/deploy-health";
import { canonicalJson, manifestHash } from "../../src/engine/deploy-manifest";
import { ENVIRONMENTS, type DeployManifest, type DeployState, type HealthSample } from "../../src/engine/deploy-types";
import type { Ledger } from "../../src/engine/ledger";
import type { ProjectRegistry } from "../../src/engine/project-registry";
import { productTarget, type Product } from "./product";

export interface Promotion {
  manifest: DeployManifest;
  identity: string;
  previousImage: string;
}
interface Dependencies {
  ledger: Pick<Ledger, "verificationById" | "passingVerificationAt">;
  registry: ProjectRegistry;
  product: Product;
  review: string;
  policyHash: string;
  now: number;
}
interface PriorStage { manifest: DeployManifest; state: DeployState; sample: HealthSample }
interface Choice { hash: string; approvedAt: number }

const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const reports = ["tests", "dependencies", "secrets", "sbom", "provenance", "migration", "recovery"];
const pinned = (image: string) => /^\S+@sha256:[a-f0-9]{64}$/.test(image);
const verification = (m: DeployManifest, d: Dependencies) =>
  "verificationId" in m.evidence ? d.ledger.verificationById(m.evidence.verificationId) : undefined;

export function reportSubject(m: DeployManifest, previousImage: string) {
  const { evidence, ...subject } = m;
  return digest({ subject, previousImage });
}

export function approvalHash(p: Promotion, d: Dependencies) {
  return digest({ manifest: manifestHash(p.manifest), at: d.now, identity: p.identity, review: d.review,
    previousImage: p.previousImage, record: verification(p.manifest, d) });
}

export function checkPromotion(p: Promotion, d: Dependencies, choice: Choice, prior?: PriorStage) {
  const m = p.manifest;
  const cfg = DEFAULT_DEPLOY_CFG;
  const age = d.now - choice.approvedAt;
  if (!Number.isFinite(age) || age < 0 || age >= cfg.startWithinMs ||
    approvalHash(p, { ...d, now: choice.approvedAt }) !== choice.hash) return "approval";
  const scope = productTarget(d.registry, d.product, m.project, p.identity, m.env, d.review);
  const folder = d.registry.target(m.project, m.env)?.folder;
  if (!scope || !folder || scope.host !== m.host) return "target";
  if (m.kind !== "deploy" || m.breakGlass || m.services.length !== 1 || Object.keys(m.images).length !== 1 ||
    !pinned(m.images[m.services[0]!]!) || !pinned(p.previousImage) || !/^[a-f0-9]{40}$/.test(m.sha) ||
    !/^[a-f0-9]{40}$/.test(m.prevSha ?? "") || !m.backup || m.compat !== "backward" || !m.autoRollback) return "artifact";
  const v = verification(m, d);
  if (!v || v.result !== "pass" || v.project !== m.project || v.folder !== folder || v.envId !== m.env ||
    v.headSha !== m.sha || v.baseSha !== m.prevSha || v.policyHash !== d.policyHash ||
    !("policyHash" in m.evidence) || m.evidence.policyHash !== d.policyHash || v.endedAt > choice.approvedAt ||
    findEvidence(d.ledger, folder, m.sha, d.policyHash)?.at !== v.endedAt) return "verification";
  const subject = reportSubject(m, p.previousImage);
  if (v.evidence.length !== reports.length || new Set(v.evidence.map(e => e.sha256)).size !== reports.length ||
    !reports.every(name => v.evidence.some(e =>
    e.name === name && e.kind === "check" && e.source === "engine" && e.ok === true && e.ref === subject &&
    /^[0-9a-f]{64}$/.test(e.sha256 ?? "")))) return "reports";

  // Recheck the immediately preceding stage, including its running digest, before proceeding.
  const index = ENVIRONMENTS.indexOf(m.env);
  if (index === 0) return "ready";
  if (!prior || prior.state !== "live" || prior.manifest.env !== ENVIRONMENTS[index - 1] ||
    prior.manifest.project !== m.project || prior.manifest.sha !== m.sha ||
    prior.manifest.host !== d.registry.target(m.project, prior.manifest.env)?.host ||
    canonicalJson(prior.manifest.services) !== canonicalJson(m.services) ||
    canonicalJson(prior.manifest.images) !== canonicalJson(m.images)) return "prior";
  const { sample } = prior;
  const elapsed = d.now - sample.at;
  if (!sample.reached || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > cfg.verify.sampleMs ||
    sample.services.length !== 1 || sample.services[0]?.health !== "healthy" || sample.services[0]?.revision !== m.sha ||
    judgeWindow([sample], {}, prior.manifest, cfg.verify).kind !== "ok") return "health";
  return "ready";
}

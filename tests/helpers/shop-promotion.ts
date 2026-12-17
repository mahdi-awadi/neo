// Synthetic, per-environment verification evidence. All approvals are local fixture data.
import { createHash } from "node:crypto";
import type { DeployManifest, Environment } from "../../src/engine/deploy-types";
import { openLedger } from "../../src/engine/ledger";
import type { Evidence } from "../../src/engine/verdict";
import { productReview } from "../../tools/rehearsal/product";
import { approvalHash, reportSubject, type Promotion } from "../../tools/rehearsal/promotion";
import { shopFixture } from "./shop-rehearsal";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const now = 1_800_000_000_000;
export const sha = "1a2b3c4d".repeat(5);
const oldSha = "5e6f7a8b".repeat(5);
export const image = (revision: string) => "shop.invalid/api@sha256:" + hash("fixture image for " + revision);
export const checks = ["tests", "dependencies", "secrets", "sbom", "provenance", "migration", "recovery"];
export const previousImage = image(oldSha);

export function fixture(env: Environment, modify?: (rows: Evidence[]) => void, at = now) {
  const ledger = openLedger(":memory:");
  const { registry, product } = shopFixture();
  const review = productReview(registry, product);
  const identity = "shop-" + env;
  const policyHash = hash("shop verification policy");
  const m: DeployManifest = {
    v: 1, kind: "deploy", host: env, env, project: "shop", services: ["api"], images: { api: image(sha) }, sha, prevSha: oldSha,
    migrations: ["migrations/add-amount.sql"], compat: "backward", backup: true, autoRollback: true,
    evidence: { pending: "revision_check" }, verify: { windows: 2, windowMs: 300000, sampleMs: 30000 },
    reason: "Keep price while adding amount", prodConfigChanged: [], firstNeoDeploy: false,
  };
  const subject = reportSubject(m, previousImage);
  const evidence: Evidence[] = checks.map(name => ({
    kind: "check", source: "engine", name, ok: true, ref: subject, sha256: hash(name + subject),
  }));
  modify?.(evidence);
  const verificationId = ledger.recordVerification({
    folder: "/fixture/shop", project: "shop", headSha: sha, baseSha: oldSha, policyHash, envId: env,
    orderId: "fixture-" + env, trigger: "revision", workKind: "chore", required: ["checks"], evidence,
    startedAt: at - 2, endedAt: at - 1, result: "pass", reason: "synthetic check", findings: [],
  });
  m.evidence = { verificationId, policyHash };
  const request: Promotion = { manifest: m, identity, previousImage };
  const deps = { ledger, registry, product, policyHash, review, now: at };
  const tap = { hash: approvalHash(request, deps), approvedAt: at };
  return { request, deps, tap, verificationId };
}

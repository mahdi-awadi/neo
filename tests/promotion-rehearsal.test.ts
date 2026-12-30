// N26. Only synthetic approvals and reports. No daemon, container, registry, CI or network operation.
import { expect, test } from "bun:test";
import { DEFAULT_DEPLOY_CFG } from "../src/engine/deploy-cfg";
import { ENVIRONMENTS, type DeployManifest } from "../src/engine/deploy-types";
import { productTarget } from "../tools/rehearsal/product";
import { approvalHash, checkPromotion } from "../tools/rehearsal/promotion";
import { writeProof } from "./helpers/shop-rehearsal";
import { runShopDeploy } from "./helpers/shop-deploy";
import { checks, fixture, hash, image, now, previousImage, sha } from "./helpers/shop-promotion";

test("the same immutable artifact needs a separate verification and fresh approval in every environment", () => {
  const stages = [];
  let previous: (ReturnType<typeof runShopDeploy> & { manifest: DeployManifest }) | undefined;
  for (const env of ENVIRONMENTS) {
    const { request, deps, tap, verificationId } = fixture(env, undefined, previous?.sample.at);
    expect(checkPromotion(request, deps, tap, previous)).toBe("ready");
    const run = runShopDeploy(request, deps.now);
    expect(run.state).toBe("live");
    expect(run.image).toBe(image(sha));
    expect(run.steps).toEqual(["pull", "backup", "migrate", "up", "window1", "window2"]);
    expect(run.fields).toEqual({ price: 42, amount: 42 });
    const scope = productTarget(deps.registry, deps.product, "shop", request.identity, env, deps.review)!;
    const verification = deps.ledger.verificationById(verificationId)!;
    stages.push({ request, tap, run, scope, verification });
    previous = { ...run, manifest: request.manifest };
  }
  expect(new Set(stages.map(s => s.tap.hash)).size).toBe(3);
  expect(new Set(stages.map(s => s.scope.data)).size).toBe(3);
  expect(new Set(stages.map(s => s.verification.envId)).size).toBe(3);
  writeProof("promotion", { simulated: true, stages });
});

test("refuse stale approvals, replay, altered evidence, a shifted image or failed checks", () => {
  const dev = fixture("dev");
  const prior = { ...runShopDeploy(dev.request, now), manifest: dev.request.manifest };
  const staging = fixture("staging", undefined, prior.sample.at);
  const prod = fixture("prod", undefined, prior.sample.at);
  const results: Record<string, string> = {};
  const check = (x: ReturnType<typeof fixture>) => checkPromotion(x.request, x.deps, x.tap);
  expect(results.missingStage = check(prod)).toBe("prior");
  expect(results.wrongScope = checkPromotion(prod.request, prod.deps, staging.tap)).toBe("approval");
  expect(results.expired = checkPromotion(dev.request, { ...dev.deps, now: now + DEFAULT_DEPLOY_CFG.startWithinMs }, dev.tap)).toBe("approval");
  expect(results.wrongPolicy = checkPromotion(dev.request, { ...dev.deps, policyHash: hash("drift") }, dev.tap)).toBe("verification");
  const borrowed = { ...prod.request, identity: dev.request.identity };
  expect(results.wrongIdentity = checkPromotion(borrowed, prod.deps, {
    ...prod.tap, hash: approvalHash(borrowed, prod.deps),
  })).toBe("target");
  const stale = { ...staging.deps, now: prior.sample.at + DEFAULT_DEPLOY_CFG.verify.sampleMs + 1 };
  expect(results.stale = checkPromotion(staging.request, stale, staging.tap, prior)).toBe("health");
  const crossed = { ...prior, manifest: { ...prior.manifest, host: "prod" } };
  expect(results.crossHost = checkPromotion(staging.request, staging.deps, staging.tap, crossed)).toBe("prior");
  const unhealthy = structuredClone(prior);
  unhealthy.sample.services[0]!.image = previousImage;
  expect(results.wrongImage = checkPromotion(staging.request, staging.deps, staging.tap, unhealthy)).toBe("health");
  prior.sample.services[0]!.health = "unhealthy";
  expect(results.unhealthy = checkPromotion(staging.request, staging.deps, staging.tap, prior)).toBe("health");
  dev.request.manifest.images.api = image("changed");
  expect(results.digest = check(dev)).toBe("approval");
  expect(results.newTapOldReports = checkPromotion(dev.request, dev.deps, {
    ...dev.tap, hash: approvalHash(dev.request, dev.deps),
  })).toBe("reports");
  const altered = fixture("dev", rows => { rows[0]!.sha256 = hash("replaced after tap"); });
  expect(results.evidence = checkPromotion(altered.request, altered.deps, dev.tap)).toBe("approval");
  for (const name of checks) {
    const failed = fixture("dev", rows => { rows.find(e => e.name === name)!.ok = false; });
    expect(results[name] = check(failed)).toBe("reports");
  }
  expect(results.missing = check(fixture("dev", rows => rows.pop()))).toBe("reports");
  expect(results.crossArtifact = check(fixture("dev", rows => { rows[1]!.ref = "another image"; }))).toBe("reports");
  expect(results.duplicate = check(fixture("dev", rows => { rows[1]!.sha256 = rows[0]!.sha256; }))).toBe("reports");
  writeProof("promotion-refusals", results);
});

test("migration failure holds before up, repair preserves legacy reads, and a bad release rolls back by digest", () => {
  const { request, deps, tap } = fixture("dev");
  expect(checkPromotion(request, deps, tap)).toBe("ready");
  const mismatch = runShopDeploy(request, now, "digest");
  expect(mismatch.state).toBe("failed");
  expect(mismatch.steps).toEqual(["pull"]);
  expect(mismatch.image).toBe(previousImage);
  const migration = runShopDeploy(request, now, "migration");
  expect(migration.state).toBe("needs_operator");
  expect(migration.steps).toEqual(["pull", "backup", "migrate"]);
  expect(migration.image).toBe(previousImage);
  expect(migration.fields).toEqual({ price: 42, amount: 42 });
  expect(migration.repaired).toBe(true);
  expect(migration.restorePoint).toMatch(/^[a-f0-9]{64}$/);
  const rollback = runShopDeploy(request, now, "health");
  expect(rollback.state).toBe("rolled_back");
  expect(rollback.steps).toEqual(["pull", "backup", "migrate", "up", "window1", "rb_up", "rb_window"]);
  expect(rollback.image).toBe(previousImage);
  expect(rollback.fields).toEqual({ price: 42, amount: 42 });
  writeProof("promotion-recovery", { mismatch, migration, rollback });
});

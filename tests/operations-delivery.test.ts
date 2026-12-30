import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { browserTests } from "./browser-process";
import { runOperationsDelivery } from "./fixtures/operations/delivery";
import { writeProof } from "./helpers/shop-rehearsal";

browserTests(import.meta.path, existsSync(chromium.executablePath())).check(
  "the protected monitor and approved development bug reach a simulated recovery of the exact packaged repair",
  async () => {
    const temporary = mkdtempSync(join(tmpdir(), "neo-ops-delivery-"));
    const workRoot = join(temporary, "work");
    const operator = join(temporary, "operator");
    mkdirSync(workRoot);
    mkdirSync(operator, { mode: 0o700 });
    const ledgerPath = join(operator, "ledger.sqlite");
    writeFileSync(ledgerPath, "", { mode: 0o600 });
    try {
      const project = "parcel-quote";
      const result = await runOperationsDelivery({ workRoot, operator, ledgerPath, project });
      expect(result.before).toMatchObject({ state: "unknown", next: "change-packet" });
      expect(result.ready).toMatchObject({ state: "ready-for-review", mode: "synthetic", next: "operator-approval",
        verification: result.identities.verificationId, cause: "confirmed", defect: "contract-reproduced", checks: ["quote-tests"],
        restore: { state: "ready" }, security: { state: "clear" }, migrations: { compatibility: "none" } });
      expect(result.beforeObservation).toMatchObject({ state: "unknown", next: "recovery-observation" });
      expect(result.oldObservation).toMatchObject({ state: "unknown", next: "recovery-observation" });
      expect(result.recovered).toMatchObject({ state: "simulated-recovery", mode: "synthetic",
        recovery: { imageDigest: result.imageDigest, observation: result.behavior!.observation } });
      expect(result.revoked).toMatchObject({ state: "unknown", next: "recovery-observation" });
      expect(result.steps).toMatchObject({ todos: 1, workerStarts: 0, red: "assertion_failure", verified: "pass" });
      expect(result.behavior).toMatchObject({ passed: true, revision: result.candidate, capture: result.captures.recovered });
      expect(result.candidate).not.toBe(result.base);
      expect(result.production.state).toBe("unknown");
      expect(result.superseded.state).toBe("unknown");
      expect(result.isolatedCLI).toMatchObject({ state: "unknown", mode: "observed", next: "change-packet" });
      expect(result.unconfirmed).toMatchObject({ state: "unknown", next: "repair-proof", cause: "suspected" });
      const ids = result.identities;
      writeProof("operations-delivery", {
        mode: "synthetic", project, base: result.base, candidate: result.candidate,
        acceptanceDigest: ids.acceptanceDigest, policyHash: ids.policyHash, artifactDigest: result.imageDigest,
        detection: { incidentId: ids.incidentId, episode: ids.episode, firstCapture: result.captures.first,
          confirmedCapture: result.captures.broken },
        intake: { wizardId: ids.wizardId, planId: ids.planId, todoId: ids.todoId, todos: result.steps.todos },
        repair: { orderId: ids.orderId, reproduction: result.steps.red, sdkWorkerStarts: result.steps.workerStarts },
        verification: { id: ids.verificationId, result: result.steps.verified,
          checks: result.independent.checks, captures: result.independent.captures },
        operatorAcceptance: { by: result.operatorPass.by, verificationId: result.operatorPass.verificationId },
        releaseReadiness: { state: result.ready.state, next: result.ready.next, deploymentId: ids.deploymentId },
        recovery: { state: result.recovered.state, next: result.recovered.next, observation: result.behavior!.observation,
          capture: result.captures.recovered },
        controls: {
          mismatchedTarget: result.before.state, missingObservation: result.beforeObservation.state,
          preRolloutObservation: result.oldObservation.state, revokedAccess: result.revoked.state,
          production: result.production.state, supersededVerification: result.superseded.state,
          isolatedCLI: result.isolatedCLI.state, unconfirmedCause: result.unconfirmed.state,
        },
      });
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }, 100_000,
);

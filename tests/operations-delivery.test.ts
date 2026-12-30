import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { browserTests } from "./browser-process";
import { runOperationsDelivery } from "./fixtures/operations/delivery";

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
      const result = await runOperationsDelivery({ workRoot, operator, ledgerPath, project: "parcel-quote" });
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
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }, 100_000,
);

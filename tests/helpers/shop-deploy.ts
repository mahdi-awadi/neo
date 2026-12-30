// The host, clock, identity and health probe are local fakes. The deployment machine, health judge
// and SQL migration execute for real. Every call owns a separate SQLite database.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { DEFAULT_DEPLOY_CFG } from "../../src/engine/deploy-cfg";
import { autoRollbackAllowed } from "../../src/engine/deploy-compat";
import { afterWindow, judgeWindow } from "../../src/engine/deploy-health";
import { nextAction, type MachineFacts, type MachineRow } from "../../src/engine/deploy-machine";
import type { HealthSample } from "../../src/engine/deploy-types";
import type { Promotion } from "../../tools/rehearsal/promotion";

export function runShopDeploy(p: Promotion, start: number, fault?: "migration" | "health" | "digest") {
  const db = new Database(":memory:");
  const cfg = DEFAULT_DEPLOY_CFG;
  const steps: string[] = [];
  const row: MachineRow = {
    id: 1, kind: "deploy", state: "approved", manifest: p.manifest, prevDigests: { api: p.previousImage },
    attempt: 1, createdAt: start, approvedAt: start,
  };
  const facts: MachineFacts = { now: start, frozen: false, hostFrozen: false, samples: [] };
  let image = p.previousImage;
  let repaired = false;
  let unhealthySamples = 0;
  const sample = (): HealthSample => ({
    at: facts.now, reached: true,
    services: [{ service: "api", state: "running", restarts: 0, image,
      health: fault === "health" && image !== p.previousImage ? "unhealthy" : "healthy",
      revision: image === p.previousImage ? p.manifest.prevSha : p.manifest.sha }],
  });
  try {
    db.exec("CREATE TABLE items(price INTEGER NOT NULL); INSERT INTO items VALUES(42)");
    for (let i = 0; i < 100; i++) {
      const action = nextAction(row, facts, cfg, {
        autoRollbackAllowed, afterWindow, judgeWindow: (samples, _, manifest) => judgeWindow(samples, {}, manifest, cfg.verify),
      });
      if (action.do === "preflight") {
        row.state = "deploying";
        row.step = "pull";
      } else if (action.do === "start_job") {
        const { step, opId } = action;
        steps.push(step);
        const request = action.req as { images: { api: string } };
        const job: NonNullable<MachineFacts["job"]> = { opId, state: "done" };
        if (step === "pull") {
          job.result = { pulled: { api: { image: fault === "digest" ? p.previousImage : request.images.api, revision: p.manifest.sha } } };
        } else if (step === "backup") {
          job.result = { restorePoint: createHash("sha256").update(db.serialize()).digest("hex") };
        } else if (step === "migrate") {
          db.exec("ALTER TABLE items ADD COLUMN amount INTEGER CHECK(amount >= 0)");
          try {
            db.exec(fault === "migration" ? "UPDATE items SET amount = -1" : "UPDATE items SET amount = price");
          } catch (error) {
            if (fault !== "migration" || !String(error).includes("CHECK constraint failed")) throw error;
            job.state = "failed";
          }
        } else if (step === "up" || step === "rb_up") {
          image = request.images.api;
        }
        facts.job = job;
      } else if (action.do === "move") {
        Object.assign(row, action.patch, { state: action.to, step: action.step });
        facts.job = undefined;
        if (action.step?.includes("window")) {
          steps.push(action.step);
          facts.samples = [];
        }
      } else if (action.do === "sample") {
        const reading = sample();
        if (reading.services[0]?.health === "unhealthy") unhealthySamples++;
        facts.samples.push(reading);
        facts.now += cfg.verify.sampleMs;
      } else if (action.do === "wait" && ["live", "failed", "needs_operator", "rolled_back", "rollback_failed"].includes(row.state)) {
        if (row.state === "needs_operator" && fault === "migration") {
          // Independent, forward-only repair in the sandbox. The failed deployment stays held.
          db.exec("UPDATE items SET amount = price WHERE amount IS NULL");
          repaired = true;
        }
        const fields = db.query("SELECT * FROM items").get() as { price: number; amount?: number };
        return { state: row.state, image, steps, fields, repaired, unhealthySamples, sample: sample(), restorePoint: row.restorePoint };
      } else throw new Error("Unexpected deploy action " + JSON.stringify(action));
    }
    throw new Error("Deployment failed to settle");
  } finally {
    db.close();
  }
}

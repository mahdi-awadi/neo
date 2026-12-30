// N42–43. Throwaway data and simulated channel choices only. Nothing talks to a host or a store.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSecret } from "../src/engine/secret-patterns";
import { recoveryDrill } from "../tools/rehearsal/recovery";
import { channelDrill } from "./helpers/shop-channels";
import { writeProof } from "./helpers/shop-rehearsal";

test("N42 restores a frozen queue once and keeps alerts free of task text and credential fixtures", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-recovery-"));
  try {
    const limits = { lostTasks: 0, recoveryMs: 30_000, maxDepth: 2, maxWaitMs: 60_000 };
    const result = await recoveryDrill(root, limits);
    expect(result.tasks).toMatchObject({ before: 3, restored: 3, exactMatch: true, lost: 0 });
    expect(result.tasks.lost).toBeLessThanOrEqual(limits.lostTasks);
    expect(result.recoveryMs).toBeLessThanOrEqual(limits.recoveryMs);
    expect(result.authenticated).toBe(true);
    expect(result.tamperRejected).toBe(true);
    expect(result.schedulerStarts).toBe(1);
    expect(result.alerts.map(a => a.code)).toEqual(["low_space", "source_missing", "provider_unavailable", "assignment", "queue_depth", "queue_delay"]);
    expect(findSecret(JSON.stringify(result))).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private fixture");
    expect(result.hostCost).toBe("unknown");
    writeProof("operations", result);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("N43 staging precedes simulated Play internal and TestFlight, a health breach halts both channels", () => {
  const result = channelDrill();
  expect(result.refused).toEqual(["unsigned", "incompatible", "expired", "wrong_channel", "revision", "digest", "scope", "staging"]);
  expect(result.releases.map(row => row.channel)).toEqual(["staging", "play-internal", "testflight"]);
  expect(result.releases.every(row => row.status === "simulated")).toBe(true);
  expect(result.breach).toMatchObject({ halted: true, featureEnabled: false, server: "rolled_back", mobile: "forward-fix" });
  expect(result.breach.unhealthySamples).toBe(result.breach.threshold);
  expect(result.breach.legacyRead).toBe(42);
  expect(result.breach.forwardFixes).toHaveLength(2);
  for (const fix of result.breach.forwardFixes) {
    const original = result.releases.find(row => row.project === fix.project)!;
    expect(fix.installed).toBe(original.revision);
    expect(fix.channel).toBe(original.channel);
    expect(fix.revision).not.toBe(fix.installed);
    expect(fix.digest).not.toBe(original.digest);
    expect(fix.approval.subject).not.toBe(original.approval.subject);
    expect(fix.verified).toMatchObject({revision: fix.revision, digest: fix.digest});
    expect(fix.refused).toEqual({priorApproval: "scope", priorTests: "revision", unsigned: "unsigned", unstaged: "staging"});
    expect(fix.status).toBe("simulated-only");
    expect(fix.oldApiRead).toBe(42);
    expect(fix.newApiRead).toBe(42);
  }
  expect(result.costs).toEqual({ cloud: "unknown", play: "unknown", testflight: "unknown" });
  expect(result.liveActions).toBe(0);
  writeProof("release-channels", result);
});

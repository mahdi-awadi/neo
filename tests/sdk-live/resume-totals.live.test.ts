/** W4 T1 (K.1, K.2): do the first results after `resume` and after a fork carry the earlier totals? */
import { expect, test } from "bun:test";
import { modelUsageTotal, PROBE_TIMEOUT_MS, report, runOnce, SKIP_LIVE, usageTotal, withTempDir } from "./probe-kit";

test.skipIf(SKIP_LIVE)("K.1 resume totals and K.2 fork totals", async () => {
  await withTempDir(async (dir) => {
    const first = await runOnce(dir, "Reply with the single word: alpha");
    const r1 = first.results[0]!;
    const sid = first.sessionId!;
    expect(sid).toBeTruthy();
    const t1 = { usage: usageTotal(r1.usage), modelUsage: modelUsageTotal(r1.modelUsage), cost: r1.total_cost_usd ?? 0 };

    const resumed = await runOnce(dir, "Reply with the single word: beta", { resume: sid });
    const r2 = resumed.results[0]!;
    const t2 = { usage: usageTotal(r2.usage), modelUsage: modelUsageTotal(r2.modelUsage), cost: r2.total_cost_usd ?? 0 };

    const forked = await runOnce(dir, "Reply with the single word: gamma", { resume: sid, forkSession: true });
    const r3 = forked.results[0]!;
    const t3 = { usage: usageTotal(r3.usage), modelUsage: modelUsageTotal(r3.modelUsage), cost: r3.total_cost_usd ?? 0 };

    report("K.1-K.2", {
      turn1: t1, resumeFirstResult: t2, forkFirstResult: t3,
      k1_resumeTokensAtLeastT1: t2.usage >= t1.usage, k1_resumeModelUsageAtLeastT1: t2.modelUsage >= t1.modelUsage,
      k1_resumeCostAtLeastT1: t2.cost >= t1.cost,
      k2_forkTokensAtLeastT1: t3.usage >= t1.usage, k2_forkModelUsageAtLeastT1: t3.modelUsage >= t1.modelUsage,
      k2_forkCostAtLeastT1: t3.cost >= t1.cost,
      sessionIds: { first: sid, resumed: resumed.sessionId, fork: forked.sessionId },
      k2_forkSessionIdDiffers: !!forked.sessionId && forked.sessionId !== sid,
    });
    expect(forked.sessionId).not.toBe(sid);
  });
}, PROBE_TIMEOUT_MS);

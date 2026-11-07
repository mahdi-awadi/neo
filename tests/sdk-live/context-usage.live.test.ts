/** W4 T1 (K.7): getContextUsage({ detail: "summary" }) on a session at rest. */
import { expect, test } from "bun:test";
import { liveSession, PROBE_TIMEOUT_MS, report, SKIP_LIVE, withTempDir } from "./probe-kit";

test.skipIf(SKIP_LIVE)("K.7 live context usage", async () => {
  await withTempDir(async (dir) => {
    const s = liveSession(dir);
    try {
      s.send("Reply with the single word: ready");
      await s.waitFor((c) => c.results.length >= 1, 90_000, "turn 1");
      await s.waitFor((c) => c.all.some((x) => x.msg.subtype === "session_state_changed" && x.msg.state === "idle"), 30_000, "idle");
      const t = performance.now();
      let usage: Record<string, unknown> | undefined;
      let error: string | undefined;
      try { usage = (await s.q.getContextUsage({ detail: "summary" })) as unknown as Record<string, unknown>; } catch (e) { error = String(e); }
      const ms = Math.round(performance.now() - t);
      const cats = Array.isArray(usage?.categories) ? (usage!.categories as Array<Record<string, unknown>>) : [];
      report("K.7", {
        latencyMs: ms, error, keys: usage ? Object.keys(usage) : undefined,
        totalTokens: usage?.totalTokens, maxTokens: usage?.maxTokens, percentage: usage?.percentage,
        categoryCount: cats.length, categories: cats.slice(0, 12).map((c) => ({ name: c.name, tokens: c.tokens })),
      });
      expect(error).toBeUndefined();
    } finally { s.close(); }
  });
}, PROBE_TIMEOUT_MS);

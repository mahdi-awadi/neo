/** W4 T1 (K.6): the first-call cache read of a second fresh query, with the rules in the brief vs in the system prompt. */
import { expect, test } from "bun:test";
import { PROBE_TIMEOUT_MS, report, runOnce, SKIP_LIVE, withTempDir } from "./probe-kit";

/** A long, fixed rules block (well above the cache minimum of the smallest model). */
const RULES = Array.from({ length: 700 }, (_, i) => `Worker rule ${i + 1}: state facts you checked, keep changes small, and test before you finish item ${i + 1}.`).join("\n");

async function mode(carrier: "brief" | "system"): Promise<{ firstCallCacheRead: number | undefined; firstCallCacheWrite: number | undefined; firstCallInput: number | undefined }> {
  return withTempDir(async (a) => withTempDir(async (b) => {
    const run = (dir: string, order: string) => carrier === "brief"
      ? runOnce(dir, `${RULES}\n\nOrder: ${order}`, { maxTurns: 1 })
      : runOnce(dir, `Order: ${order}`, { maxTurns: 1, systemPrompt: { type: "preset", preset: "claude_code", append: RULES, excludeDynamicSections: true } });
    await run(a, "reply with the word red");
    const second = await run(b, "reply with the word blue");
    const u = second.assistantUsage[0];
    return { firstCallCacheRead: u?.cache_read_input_tokens, firstCallCacheWrite: u?.cache_creation_input_tokens, firstCallInput: u?.input_tokens };
  }));
}

test.skipIf(SKIP_LIVE)("K.6 carrier first-call cache read", async () => {
  const brief = await mode("brief");
  const system = await mode("system");
  report("K.6", { brief, system });
  expect(system.firstCallInput).toBeDefined();
}, PROBE_TIMEOUT_MS);

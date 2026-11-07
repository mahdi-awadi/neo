/** W4 T1 (K.5): is `cached_input_tokens <= input_tokens` on a cached second Codex turn? Only when Codex is configured. */
import { expect, test } from "bun:test";
import { Codex } from "@openai/codex-sdk";
import { PROBE_TIMEOUT_MS, report, SKIP_CODEX, withTempDir } from "./probe-kit";

interface U { input_tokens: number; cached_input_tokens: number; output_tokens: number }

async function turn(thread: ReturnType<Codex["startThread"]>, text: string): Promise<U | undefined> {
  const { events } = await thread.runStreamed(text);
  let usage: U | undefined;
  for await (const e of events as AsyncIterable<{ type: string; usage?: U }>) if (e.type === "turn.completed") usage = e.usage;
  return usage;
}

test.skipIf(SKIP_CODEX)("K.5 Codex cached input vs input", async () => {
  await withTempDir(async (dir) => {
    const prefix = Array.from({ length: 400 }, (_, i) => `Rule ${i + 1}: keep line ${i + 1} short, plain and true.`).join("\n");
    let u1: U | undefined;
    let u2: U | undefined;
    try {
      const thread = new Codex().startThread({ workingDirectory: dir, skipGitRepoCheck: true, sandboxMode: "read-only", approvalPolicy: "never" });
      u1 = await turn(thread, `${prefix}\n\nReply with the word: one`);
      u2 = await turn(thread, `${prefix}\n\nReply with the word: two`);
    } catch (e) {
      // Codex could not start or run its session (for example its user MCP config failed to connect): not an SDK answer.
      report("K.5", { skipped: true, reason: `Codex session failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300) });
      return;
    }
    if (!u2) {
      report("K.5", { skipped: true, reason: "Codex returned no turn.completed usage", turn1: u1 });
      return;
    }
    report("K.5", { turn1: u1, turn2: u2, cachedLeInputOnTurn2: u2.cached_input_tokens <= u2.input_tokens, turn2Cached: u2.cached_input_tokens });
    expect(u2.cached_input_tokens).toBeGreaterThanOrEqual(0);
  });
}, PROBE_TIMEOUT_MS);

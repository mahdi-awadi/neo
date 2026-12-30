import { expect, test } from "bun:test";
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import { Codex } from "@openai/codex-sdk";

// Verify the guard is installed before invoking anything, even when the preload is missing.
test.skipIf(process.env.NEO_SDK_LIVE === "1" || process.env.NEO_LIVE === "1")("ordinary tests cannot launch a real SDK worker", () => {
  expect(query.name).toBe("blockedClaudeQuery");
  expect(Codex.name).toBe("BlockedCodex");
  expect(() => query({ prompt: "offline fixture" })).toThrow("inject");
  expect(() => query({ prompt: "offline fixture", options: { pathToClaudeCodeExecutable: "/bin/false" } })).toThrow("inject");
  expect(() => new Codex()).toThrow("inject");
  expect(createSdkMcpServer).toBeFunction();
});

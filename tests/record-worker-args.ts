import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";

// Capture before the preload replaces query. Only this fixed local recorder can run.
// Never accept an executable, spawn callback or prompt from the caller.
const sdkQuery = query;

/** Spawn the SDK with these options against a fake `claude` that writes its argv and its STITCH env value. */
export async function recordWorkerArgs(options: Record<string, unknown>, key: string): Promise<{ argv: string; envKey: string }> {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error("invalid environment name");
  const dir = mkdtempSync(join(tmpdir(), "neo-argv-"));
  const exe = join(dir, "fake-claude.sh");
  writeFileSync(exe, `#!/bin/sh\nprintf '%s\\n' "$@" > "$0.argv"\nprintf '%s' "$${key}" > "$0.env"\nexit 1\n`);
  chmodSync(exe, 0o755);
  // Exercise argv delivery even when newer CLIs choose another transport by default.
  const q = sdkQuery({ prompt: "hi", options: {
    env: options.env, mcpServers: options.mcpServers, mcpServersDelivery: "argv",
    pathToClaudeCodeExecutable: exe,
  } as never });
  try { for await (const _ of q) { /* the fake exits at once */ } } catch { /* expected: the fake is not claude */ }
  return { argv: readFileSync(exe + ".argv", "utf8"), envKey: readFileSync(exe + ".env", "utf8") };
}

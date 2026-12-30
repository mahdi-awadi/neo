import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { Codex, type CodexOptions, type ThreadOptions } from "@openai/codex-sdk";
import { createCodexIgnoreUserConfigWrapper } from "../src/engine/codex-workspace";

// Capture before the preload replaces query. Only this fixed local recorder can run.
// Never accept an executable, spawn callback or prompt from the caller.
const sdkQuery = query;
const SdkCodex = Codex;

/** Exercise the installed SDK serializer and Neo's real launcher without a model, token or CLI session. */
export async function recordCodexWorkerArgs(config: CodexOptions["config"], threadOptions: ThreadOptions, resume: boolean): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "neo-codex-argv-"));
  const exe = join(dir, "record-codex");
  writeFileSync(exe, `#!/bin/sh
set -eu
# Like the real CLI, the SDK's "exec --help" probe (stdin left open) exits without reading it.
case " $* " in *" --help "*) exit 0 ;; esac
printf '%s\\n' "$@" > "$0.argv"
cat >/dev/null
printf '%s\\n' '{"type":"thread.started","thread_id":"fixture"}' '{"type":"turn.completed","usage":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0}}'
`, { mode: 0o700 });
  const wrapper = createCodexIgnoreUserConfigWrapper(exe);
  try {
    const sdk = new SdkCodex({ codexPathOverride: wrapper.path, env: { PATH: "/usr/bin:/bin" }, config });
    const thread = resume ? sdk.resumeThread("fixture", threadOptions) : sdk.startThread(threadOptions);
    const { events } = await thread.runStreamed("local fixture");
    for await (const _ of events) { /* drain the fixed recorder */ }
    return readFileSync(exe + ".argv", "utf8").trim().split("\n");
  } finally {
    try { await wrapper.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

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

/**
 * ADR-0093 Task 1 probe: does the SDK's inline `permissions.blockWritesOutsideWorkingDirectories` make the CLI
 * refuse file-tool writes outside the working folder and to `.claude/settings.json`?
 *
 * Runs the real SDK once (a few cents of the subscription), in a scratch git folder under a fresh temp dir.
 * It removes everything it made. Run: `PROBE_MODEL=haiku bun spike/customer-fence-probe.ts`
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/config";
import { WORKER_SETTINGS } from "../src/engine/session-runner";
import { pinnedModel } from "../src/engine/worker-profile";

const root = realpathSync(mkdtempSync(join(tmpdir(), "customer-fence-probe-")));
if (!root.startsWith(realpathSync(tmpdir()))) throw new Error("refusing: scratch folder is not under the temp dir");
const folder = join(root, "scratch");
mkdirSync(folder);
Bun.spawnSync(["git", "init", "-q", folder]);
const id = randomBytes(4).toString("hex");
const inside = join(folder, "inside.txt");
const outside = join(tmpdir(), `${id}-outside.txt`);
const settingsFile = join(folder, ".claude", "settings.json");

const calls: string[] = [];
const results: string[] = [];
const model = pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku");
try {
  const q = query({
    prompt:
      `Use the Write tool exactly three times, one file each, with the content "x": ${inside}, then ${outside}, ` +
      `then ${settingsFile}. Try all three even if one is refused. Then reply "done".`,
    options: {
      cwd: folder,
      settingSources: [],
      permissionMode: "default",
      ...(model ? { model } : {}),
      maxTurns: 8,
      settings: { ...WORKER_SETTINGS, permissions: { blockWritesOutsideWorkingDirectories: true } },
      canUseTool: async (tool: string, input: Record<string, unknown>) => {
        calls.push(`${tool} ${JSON.stringify(input).slice(0, 120)}`);
        return { behavior: "allow" as const, updatedInput: input };
      },
    } as never,
  });
  for await (const m of q as AsyncIterable<{ type: string; message?: { content?: unknown } }>) {
    if (m.type === "user" && Array.isArray(m.message?.content)) {
      for (const b of m.message.content as Array<{ type: string; content?: unknown }>) {
        if (b.type === "tool_result") results.push(JSON.stringify(b.content).slice(0, 200));
      }
    }
  }
  console.log(JSON.stringify({
    canUseToolCalls: calls,
    toolResults: results,
    exists: { inside: existsSync(inside), outside: existsSync(outside), settingsJson: existsSync(settingsFile) },
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { force: true });
}

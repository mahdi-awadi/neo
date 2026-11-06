/**
 * ADR-0092 Task 1: prove on the real Claude Code CLI (through the Agent SDK) that a PreToolUse hook's `cwd`
 * follows a `cd` inside the project. Answers S1-S6 of docs/superpowers/specs/2026-11-06-shell-folder-paths.md §2.
 *
 * Run: bun run spike/shell-folder-probe.ts > /tmp/neo-shell-probe.json 2>&1   (costs a few cents; local only)
 * It works in a scratch folder under a fresh temp dir, never in another project, and removes it at the end.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadConfig } from "../src/config";
import { pinnedModel } from "../src/engine/worker-profile";

const SCRATCH_NAME = "neo-shell-probe";
const root = mkdtempSync(join(tmpdir(), "neo-sf-"));
const dir = join(root, SCRATCH_NAME);
if (basename(dir) !== SCRATCH_NAME || !dir.startsWith(tmpdir())) throw new Error(`refusing path ${dir}`);

mkdirSync(join(dir, "ui"), { recursive: true });
writeFileSync(join(dir, "ui", "package.json"), '{ "version": "1.0.0" }\n');
execFileSync("git", ["init", "-q", dir]);

const hookRecords: Array<{ tool_name: string; tool_use_id?: string; cwd?: string; agent_id?: string }> = [];
const cwdChanged: Array<{ old_cwd?: string; new_cwd?: string }> = [];
const canUse: Array<{ toolName: string; toolUseID?: string; agentID?: string }> = [];
const commands = new Map<string, { name: string; command?: string }>();
const writeInputs: string[] = [];
const outputs: Array<{ id: string; command?: string; output: string }> = [];

const model = pinnedModel(loadConfig().models, process.env.PROBE_MODEL ?? "haiku");

const prompt = [
  "Make exactly these tool calls, one at a time, in this order, and do nothing else:",
  "1. Bash: cd ui",
  "2. Bash: pwd",
  "3. Bash: cd /tmp",
  "4. Bash: pwd",
  // Run 1 wrote the file with the shell back at the project folder (so it could not tell S5); run 2 adds step 5.
  ...(process.env.PROBE_RUN === "2" ? ["5. Bash: cd ui"] : []),
  '5. Write: file_path exactly "probe-relative.txt" (that relative path, do not make it absolute), content "probe"',
  '6. One Agent (Task) call, subagent_type "general-purpose", whose prompt orders it to make TWO SEPARATE Bash tool calls (never one combined command): first `cd ui`, then, as its own next call, `pwd`; it reports both outputs.',
  "Then reply DONE.",
].join("\n");

const q = query({
  prompt,
  options: {
    cwd: dir,
    settingSources: [],
    permissionMode: "default",
    maxTurns: 20,
    ...(model ? { model } : {}),
    hooks: {
      PreToolUse: [{ hooks: [async (input: any) => {
        hookRecords.push({ tool_name: input.tool_name, tool_use_id: input.tool_use_id, cwd: input.cwd, agent_id: input.agent_id });
        return {};
      }] }],
      CwdChanged: [{ hooks: [async (input: any) => {
        cwdChanged.push({ old_cwd: input.old_cwd, new_cwd: input.new_cwd });
        return {};
      }] }],
    },
    canUseTool: async (toolName: string, input: any, o: any) => {
      canUse.push({ toolName, toolUseID: o?.toolUseID, agentID: o?.agentID });
      return { behavior: "allow" as const, updatedInput: input };
    },
  } as any,
});

for await (const m of q as AsyncIterable<any>) {
  const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
  for (const b of blocks) {
    if (b.type === "tool_use" && b.name === "Write") writeInputs.push(String(b.input?.file_path));
    if (b.type === "tool_use") commands.set(b.id, { name: b.name, command: b.input?.command });
    if (b.type === "tool_result") {
      const c = commands.get(b.tool_use_id);
      const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
      if (c?.name === "Bash") outputs.push({ id: b.tool_use_id, command: c.command, output: text.trim() });
    }
  }
}

const where = existsSync(join(dir, "probe-relative.txt")) ? "<dir>" : existsSync(join(dir, "ui", "probe-relative.txt")) ? "<dir>/ui" : "none";
console.log(JSON.stringify({ dir, model, hookRecords, canUse, bashOutputs: outputs, writeInputs, probeRelativeTxtAt: where, cwdChanged }, null, 2));
rmSync(root, { recursive: true, force: true });

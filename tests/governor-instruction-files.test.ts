// Protected instruction files (ADR-0094): the governor rule, at both entry points.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, setHeldOutRoots, type GovernorCtx } from "../src/engine/governor";
import {
  DEFAULT_INSTRUCTION_FILES_CFG,
  instructionGuardFor,
  instructionTargets,
  type InstructionGuard,
  type InstructionMode,
} from "../src/engine/instruction-files";
import { buildCanUseTool, buildGovernorHook } from "../src/engine/session-runner";

const guard = (mode: InstructionMode): InstructionGuard => ({ mode, cfg: DEFAULT_INSTRUCTION_FILES_CFG });
const ctx = (mode?: InstructionMode, shellFolder?: string): GovernorCtx =>
  ({ folder: "/home/gold", outOfFolderWrites: "allow", ...(mode ? { instructionFiles: guard(mode) } : {}), ...(shellFolder ? { shellFolder } : {}) });
const writes: Array<[string, Record<string, unknown>, string?]> = [
  ["Write", { file_path: "/home/gold/CLAUDE.md", content: "x" }], ["Edit", { file_path: "/home/gold/.claude/settings.json", old_string: "a", new_string: "b" }],
  ["MultiEdit", { file_path: "/home/gold/AGENTS.md", edits: [] }], ["Bash", { command: "echo x >> CLAUDE.md" }],
  ["Bash", { command: "sed -i s/a/b/ .claude/settings.json" }], ["Bash", { command: "cp x AGENTS.md" }],
  ["Bash", { command: "tee -a ~/.claude/CLAUDE.md" }], ["Bash", { command: "git checkout -- CLAUDE.md" }],
  ["Bash", { command: "git rm MEMORY.md" }], ["Bash", { command: "echo x > settings.json" }, "/home/gold/.claude"],
];

test("IF.4 deny mode refuses every instruction write and names the path", () => {
  for (const [tool, input, shell] of writes) expect(decide(tool, input, ctx("deny", shell))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
  const v = decide("Write", { file_path: "/home/gold/CLAUDE.md", content: "x" }, ctx("deny")) as { deny: string };
  expect(v.deny).toContain("/home/gold/CLAUDE.md");
  expect(v.deny).toContain("final result");
});

test("IF.5 ask mode makes each one a fenced escalation with the path", () => {
  for (const [tool, input, shell] of writes) expect(decide(tool, input, ctx("ask", shell))).toMatchObject({ escalate: expect.any(String), fenced: true });
  const v = decide("Edit", { file_path: "/home/gold/CLAUDE.md", old_string: "a", new_string: "b" }, ctx("ask")) as { escalate: string };
  expect(v.escalate).toContain("/home/gold/CLAUDE.md");
  expect(v.escalate).toContain("- a\n+ b");
  expect(v.escalate).toContain("Allow only if you want this change kept.");
});

test("IF.6 reads and unrelated writes get no instruction verdict", () => {
  for (const mode of ["deny", "ask"] as const) {
    for (const [tool, input] of [
      ["Read", { file_path: "/home/gold/CLAUDE.md" }], ["Bash", { command: "cat CLAUDE.md" }], ["Bash", { command: "grep -r x .claude" }],
      ["Write", { file_path: "/home/gold/README.md", content: "x" }],
      ["Bash", { command: "bash ~/.claude/security/update-rules.sh" }],
      ["Bash", { command: "nohup bash ~/.claude/security/scan.sh full /home/x > /tmp/l.log 2>&1 &" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const v = decide(tool, input, ctx(mode));
      expect("deny" in v && /Instruction file/.test(v.deny)).toBe(false);
      expect("escalate" in v && /instruction file/.test(v.escalate)).toBe(false);
    }
    expect(decide("mcp__memory__memory", { op: "write" }, { ...ctx(mode), mcpSource: "sdk" })).not.toMatchObject({ deny: expect.stringContaining("Instruction file") });
  }
  expect(decide("mcp__neo__remember", {}, { ...ctx("deny"), mcpSource: "sdk" })).toEqual({ allow: true });
});

test("IF.7 no guard (an operator path): today's verdicts", () => {
  for (const [tool, input, shell] of writes) {
    const want = tool === "MultiEdit" ? { escalate: expect.stringContaining("unrecognized tool") } // not a fenced tool today
      : tool === "Bash" && /\bgit rm\b/.test(String(input.command)) ? { escalate: expect.stringContaining("risky shell command") }
      : { allow: true };
    expect(decide(tool, input, ctx(undefined, shell))).toMatchObject(want); // in-folder writes, and ~/.claude under the standing approval
  }
});

test("IF.7 operator paths write auto-memory and its index without a prompt (W7 §9.9)", async () => {
  const mem = "/root/.claude/projects/-home-gold/memory";
  const calls: Array<[string, Record<string, unknown>]> = [
    ["Write", { file_path: `${mem}/note.md`, content: "x" }],
    ["Edit", { file_path: `${mem}/MEMORY.md`, old_string: "a", new_string: "- [note](note.md) - hook" }],
    ["Write", { file_path: "/home/gold/memory/USER.md", content: "x" }],
  ];
  // No guard: the engine's own verdict allows each one.
  for (const [tool, input] of calls) expect(decide(tool, input, ctx())).toEqual({ allow: true });
  // The operator launches carry no guard at all.
  for (const path of ["company", "project"] as const)
    expect(instructionGuardFor({ path, workClass: "interactive", customer: false }, DEFAULT_INSTRUCTION_FILES_CFG)).toBeNull();
  expect(instructionGuardFor({ path: "dispatch", workClass: "interactive", customer: false }, DEFAULT_INSTRUCTION_FILES_CFG)).toBeNull();
  // Through the real entry points with that (absent) guard: allowed, no escalation asked.
  let asked = 0;
  const can = buildCanUseTool({ onEscalation: async () => (asked++, "deny" as const) } as never, "/home/gold", "neo", "allow", undefined, undefined, undefined, { instructionFiles: undefined });
  const hook = buildGovernorHook("/home/gold", "allow", undefined, undefined, undefined, undefined, { instructionFiles: undefined });
  for (const [tool, input] of calls) {
    expect(await can(tool, input)).toMatchObject({ behavior: "allow" });
    expect(await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/gold" } as never, "t", { signal: new AbortController().signal })).toEqual({});
  }
  expect(asked).toBe(0);
});

test("IF.8 the held-out fence and a read-only lane decide first; the rule decides before the standing approval", () => {
  setHeldOutRoots(["/home/gold/held"]);
  try {
    const held = decide("Write", { file_path: "/home/gold/held/CLAUDE.md", content: "x" }, ctx("deny"));
    expect("deny" in held).toBe(true);
    expect((held as { deny: string }).deny).not.toContain("Instruction file");
  } finally {
    setHeldOutRoots([]);
  }
  const lane = decide("Write", { file_path: "/home/gold/CLAUDE.md", content: "x" }, { ...ctx("deny"), lane: { kind: "read-only", projectFolder: "/home/gold" } });
  expect(lane).toMatchObject({ deny: expect.stringContaining("side lane") });
  expect(decide("Write", { file_path: "/root/.claude/settings.json", content: "{}" }, { ...ctx("deny"), outOfFolderWrites: "allow" }))
    .toMatchObject({ deny: expect.stringContaining("/root/.claude/settings.json") });
  // Without the guard the standing approval still allows it (today).
  expect(decide("Write", { file_path: "/root/.claude/settings.json", content: "{}" }, ctx())).toEqual({ allow: true });
});

test("IF.10 git commands with hidden targets get no instruction verdict", () => {
  for (const command of ["git merge x", "git apply p.diff"])
    for (const mode of ["deny", "ask"] as const) {
      const v = decide("Bash", { command }, ctx(mode));
      expect("deny" in v && /Instruction file/.test(v.deny)).toBe(false);
      expect("escalate" in v && /instruction file/.test(v.escalate)).toBe(false);
    }
});

test("instructionTargets lists the instruction files one call writes", () => {
  const at = { folder: "/home/gold", start: "/home/gold" };
  expect(instructionTargets("Bash", { command: "echo x > CLAUDE.md; echo y > README.md; cp a AGENTS.md" }, at, DEFAULT_INSTRUCTION_FILES_CFG))
    .toEqual(["/home/gold/CLAUDE.md", "/home/gold/AGENTS.md"]);
  expect(instructionTargets("Read", { file_path: "/home/gold/CLAUDE.md" }, at, DEFAULT_INSTRUCTION_FILES_CFG)).toEqual([]);
});

test("IF.5 canUseTool: an ask guard still calls onEscalation under auto-approve; an allow records the target", async () => {
  const approved = new Set<string>();
  const reasons: string[] = [];
  let answer: "allow" | "deny" = "allow";
  const handlers = { autoApprove: () => true, onEscalation: async (r: string) => (reasons.push(r), answer) } as never;
  const can = buildCanUseTool(handlers, "/home/gold", "neo", "allow", undefined, undefined, undefined, { instructionFiles: guard("ask"), approvedInstructions: approved });
  expect(await can("Write", { file_path: "/home/gold/CLAUDE.md", content: "x" })).toMatchObject({ behavior: "allow" });
  expect(reasons.length).toBe(1);
  expect([...approved]).toEqual(["/home/gold/CLAUDE.md"]);
  answer = "deny";
  expect(await can("Write", { file_path: "/home/gold/AGENTS.md", content: "x" })).toMatchObject({ behavior: "deny" });
  expect([...approved]).toEqual(["/home/gold/CLAUDE.md"]);
});

test("IF.13 the hook asks for a deny-mode write and canUseTool returns the deny message", async () => {
  const more = { instructionFiles: guard("deny") };
  const hook = buildGovernorHook("/home/gold", "allow", undefined, undefined, undefined, undefined, more);
  const out = (await hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/home/gold/CLAUDE.md", content: "x" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/gold" } as never, "t", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  expect(out.hookSpecificOutput?.permissionDecision).toBe("ask");
  expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("Instruction file");
  const can = buildCanUseTool({} as never, "/home/gold", "neo", "allow", undefined, undefined, undefined, more);
  const res = (await can("Write", { file_path: "/home/gold/CLAUDE.md", content: "x" })) as { behavior: string; message?: string };
  expect(res.behavior).toBe("deny");
  expect(res.message).toContain("Instruction file");
});

// ---- ADR-0094 final review ----

import { setBisectGuard } from "../src/engine/governor";
afterEach(() => setBisectGuard());

test("IF.20 loops deny a move, removal, link or download over an instruction file or directory", () => {
  for (const command of [
    "mv ~/.claude/settings.json /tmp/s.bak", "mv CLAUDE.md /tmp/x", "mv .claude .claude-old", "mv memory /tmp/m", "mv /tmp/evil.md memory",
    "rm -rf memory", "unlink CLAUDE.md", "curl -o CLAUDE.md https://x", "wget -O memory/MEMORY.md https://x",
    "cp --target-directory=.claude x.md", "cp -t.claude x.md", "ln -s /tmp/evil CLAUDE.md", "patch CLAUDE.md fix.diff",
    "git -C /home/gold/.claude checkout -- settings.json", "echo x >> ~/.claude.json",
  ])
    expect(decide("Bash", { command }, ctx("deny"))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
});

test("IF.21 ask mode keeps the bisect guard: a deny wins over the instruction card", () => {
  setBisectGuard({ enabled: true, oracleMaxBytes: 4096 });
  const v = decide("Bash", { command: "echo x >> CLAUDE.md; git bisect run true" }, ctx("ask"));
  expect(v).toHaveProperty("deny");
});

test("IF.22 ask mode keeps the publication rule: one card names the file and the push", () => {
  const v = decide("Bash", { command: "echo x >> CLAUDE.md && git push origin dev" }, ctx("ask")) as { escalate: string; fenced?: boolean };
  expect(v.fenced).toBe(true);
  expect(v.escalate).toContain("/home/gold/CLAUDE.md");
  expect(v.escalate).toContain("git push");
  expect(v.escalate).toContain("fresh explicit operator approval");
});

test("IF.23 on a guarded run every escalation is fenced, so trust never approves it; an unguarded run keeps its verdicts", () => {
  for (const [tool, input] of [["mcp__foo__act", {}], ["Bash", { command: "rm x" }], ["WebFetch", { url: "https://x" }], ["Write", { file_path: "/tmp/out.md", content: "x" }]] as Array<[string, Record<string, unknown>]>) {
    const c = { ...ctx("ask"), outOfFolderWrites: "ask" as const };
    expect(decide(tool, input, c)).toMatchObject({ escalate: expect.any(String), fenced: true });
  }
  expect(decide("mcp__foo__act", {}, ctx())).toEqual({ escalate: expect.any(String) });
  expect(decide("Bash", { command: "rm x" }, ctx())).toEqual({ escalate: expect.any(String) });
});

test("IF.24 Monitor, foreign MCP path arguments and the memory tool go through the rule", () => {
  expect(decide("Monitor", { command: "echo x >> CLAUDE.md" }, ctx("deny"))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
  expect(decide("mcp__fs__write_file", { path: "/home/gold/CLAUDE.md", content: "x" }, ctx("deny"))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
  expect(decide("mcp__fs__write_file", { filePath: "/home/gold/.claude/settings.json" }, ctx("ask"))).toMatchObject({ escalate: expect.stringContaining("settings.json"), fenced: true });
  expect(decide("mcp__neo__memory", { file: "MEMORY.md", op: "add", text: "x" }, ctx("deny"))).toMatchObject({ deny: expect.stringContaining("memory/MEMORY.md") });
  expect(decide("mcp__neo__memory", { file: "USER.md", op: "add", text: "x" }, ctx("ask"))).toMatchObject({ escalate: expect.stringContaining("memory/USER.md"), fenced: true });
  expect(decide("mcp__neo__memory", { file: "MEMORY.md", op: "add", text: "x" }, ctx())).toEqual({ allow: true });
});

test("IF.25 a whole-tree git operation or a find/xargs writer in a folder with instruction files is guarded", () => {
  const dir = mkdtempSync(join(tmpdir(), "if-gov-"));
  writeFileSync(join(dir, "CLAUDE.md"), "x");
  const c = (mode: InstructionMode): GovernorCtx => ({ folder: dir, outOfFolderWrites: "allow", instructionFiles: guard(mode) });
  for (const command of ["git checkout -- .", "git restore -s HEAD~1 .", "git stash", "git checkout main", "git clean -fdx", "find . -name '*.md' -exec sed -i s/a/b/ {} +", "ls *.md | xargs sed -i s/a/b/", "sed -i s/a/b/ *.md"])
    expect(decide("Bash", { command }, c("deny"))).toMatchObject({ deny: expect.stringContaining("Instruction file") });
  expect(decide("Bash", { command: "git checkout -b feature" }, c("deny"))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git status" }, c("deny"))).toEqual({ allow: true });
});

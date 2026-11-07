// Protected instruction files (ADR-0094): the set, the launch->mode table, the preview.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGovernorCfg } from "../src/config";
import { DEFAULT_GOVERNOR_CFG } from "../src/engine/governor";
import {
  DEFAULT_INSTRUCTION_FILES_CFG,
  instructionFileOf,
  instructionGuardFor,
  instructionPreview,
  readInstructionFilesCfg,
} from "../src/engine/instruction-files";
import type { WorkClass } from "../src/engine/budget";
import type { WorkerPathName } from "../src/config";

describe("instruction files: set, table, preview", () => {
  test("IF.1 the config reader keeps the defaults for bad values", () => {
    expect(readInstructionFilesCfg(undefined)).toEqual(DEFAULT_INSTRUCTION_FILES_CFG);
    for (const bad of [{ names: "CLAUDE.md" }, { names: [""] }, { names: ["a/CLAUDE.md"] }, { previewChars: 0 }, { check: { maxFiles: 0 } }])
      expect(readInstructionFilesCfg(bad)).toEqual(DEFAULT_INSTRUCTION_FILES_CFG);
  });

  test("IF.1 good values are kept key by key", () => {
    const c = readInstructionFilesCfg({ previewChars: 50, check: { maxFiles: 5 } });
    expect(c.previewChars).toBe(50);
    expect(c.check.maxFiles).toBe(5);
    expect(c.names).toEqual(DEFAULT_INSTRUCTION_FILES_CFG.names);
    expect(readInstructionFilesCfg({ enabled: false }).enabled).toBe(false);
  });

  test("IF.2 names anywhere, .claude and .codex segments, memory/ only at the project's top", () => {
    const cfg = DEFAULT_INSTRUCTION_FILES_CFG;
    for (const p of ["/home/gold/CLAUDE.md", "/home/gold/sub/AGENTS.md", "/home/gold/.claude/settings.json",
                     "/root/.claude/projects/-home-gold/memory/MEMORY.md", "/home/gold/.mcp.json", "/home/gold/memory/USER.md",
                     "/home/gold/.codex/config.toml", "/root/.claude/CLAUDE.md"])
      expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeDefined();
    for (const p of ["/home/gold/src/memory/cache.ts", "/home/gold/docs/claude.md", "/home/gold/README.md",
                     "/home/gold/HANDOFF.md", "/home/gold/.neo/checks.json"])
      expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeUndefined();
  });

  test("IF.2 a symlink inside the project that leads into ~/.claude is protected by its real path", () => {
    const base = mkdtempSync(join(tmpdir(), "if-sym-"));
    const project = join(base, "proj");
    const home = join(base, "home");
    mkdirSync(join(project, "docs"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), "{}");
    symlinkSync(join(home, ".claude", "settings.json"), join(project, "docs", "x"));
    expect(instructionFileOf(join(project, "docs", "x"), project, DEFAULT_INSTRUCTION_FILES_CFG, home)).toBeDefined();
  });

  test("IF.3 the mode table", () => {
    const m = (path: WorkerPathName, workClass: WorkClass, customer = false) =>
      instructionGuardFor({ path, workClass, customer }, DEFAULT_INSTRUCTION_FILES_CFG)?.mode ?? null;
    expect([m("company", "interactive"), m("project", "interactive"), m("dispatch", "interactive")]).toEqual([null, null, null]);
    expect(m("dispatch", "background")).toBe("ask");
    expect([m("dispatch", "background", true), m("dispatch", "interactive", true)]).toEqual(["deny", "deny"]);
    for (const p of ["ingress", "loop", "secretary", "judge", "handoff", "consult", "review"] as const) expect(m(p, "background")).toBe("deny");
    expect(instructionGuardFor({ path: "loop", workClass: "background", customer: false }, { ...DEFAULT_INSTRUCTION_FILES_CFG, enabled: false })).toBeNull();
  });

  test("IF.9 the preview is short and never shows a secret", () => {
    expect(instructionPreview("Edit", { file_path: "/p/CLAUDE.md", old_string: "a", new_string: "b" }, 600)).toBe("- a\n+ b");
    expect(instructionPreview("Write", { file_path: "/p/CLAUDE.md", content: "1\n2\n3\n" }, 600)).toContain("(3 lines in all)");
    expect(instructionPreview("Edit", { file_path: "/p/CLAUDE.md", old_string: "", new_string: `ghp_${"a".repeat(36)}` }, 600))
      .toBe("(preview withheld: it looks like a secret: github_token)");
  });

  test("IF.9 the preview is capped with a marker; MultiEdit, NotebookEdit and Bash are shown", () => {
    const long = instructionPreview("Edit", { file_path: "/p/CLAUDE.md", old_string: "a", new_string: "b".repeat(1000) }, 100);
    expect(long.length).toBeLessThanOrEqual(130);
    expect(long).toContain("…");
    expect(instructionPreview("MultiEdit", { file_path: "/p/a.md", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] }, 600))
      .toBe("- a\n+ b\n- c\n+ d");
    expect(instructionPreview("NotebookEdit", { notebook_path: "/p/n.ipynb", new_source: "print(1)" }, 600)).toContain("print(1)");
    expect(instructionPreview("Bash", { command: "echo x >> CLAUDE.md" }, 600)).toBe("echo x >> CLAUDE.md");
  });

  test("readGovernorCfg keeps the other governor defaults and the default instructionFiles", () => {
    const c = readGovernorCfg({ outOfFolderWrites: "ask" });
    expect(c.outOfFolderWrites).toBe("ask");
    expect(c.approvalRemindMs).toBe(DEFAULT_GOVERNOR_CFG.approvalRemindMs);
    expect(c.instructionFiles).toEqual(DEFAULT_INSTRUCTION_FILES_CFG);
    expect(readGovernorCfg(undefined)).toEqual({ ...DEFAULT_GOVERNOR_CFG, instructionFiles: DEFAULT_INSTRUCTION_FILES_CFG });
    expect(readGovernorCfg({ instructionFiles: { previewChars: 9 } }).instructionFiles.previewChars).toBe(9);
  });
});

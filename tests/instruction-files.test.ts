// Protected instruction files (ADR-0094): the set, the launch->mode table, the preview.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGovernorCfg } from "../src/config";
import { DEFAULT_GOVERNOR_CFG } from "../src/engine/governor";
import {
  DEFAULT_INSTRUCTION_FILES_CFG,
  instructionChanges,
  instructionFileOf,
  instructionGuardFor,
  instructionPreview,
  readInstructionFilesCfg,
  snapshotInstructions,
  type SnapshotFs,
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

// ---- The instruction check (IF.15, IF.16) ----

/** A fake file system over a map path -> { text, mtimeMs }. Records every content read. */
function fakeFs(files: Record<string, { text?: string; size?: number; mtimeMs?: number }>, git: string[] | undefined = []) {
  const reads: string[] = [];
  const fs: SnapshotFs = {
    list: (dir, maxDepth) =>
      Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && f.slice(dir.length + 1).split("/").length <= maxDepth).sort(),
    stat: (path) => {
      const f = files[path];
      return f ? { size: f.size ?? (f.text ?? "").length, mtimeMs: f.mtimeMs ?? 1 } : undefined;
    },
    read: (path) => {
      reads.push(path);
      const f = files[path];
      return f ? Buffer.from(f.text ?? "") : undefined;
    },
    gitFiles: () => git,
  };
  return { fs, reads };
}

describe("instruction check: snapshot and diff", () => {
  test("IF.15 only spec 6.2's files are read", () => {
    const files: Record<string, { text: string }> = {};
    for (const f of [
      "/p/CLAUDE.md", "/p/sub/AGENTS.md", "/p/src/notes.md", "/p/.claude/settings.json", "/p/.claude/rules/x.md", "/p/.claude/worktrees/w/CLAUDE.md",
      "/p/.claude/stuff.log", "/p/.codex/config.toml", "/p/memory/USER.md", "/p/memory/cache.ts", "/h/.claude/CLAUDE.md", "/h/.claude/settings.json",
      "/h/.claude/projects/-p/memory/MEMORY.md", "/h/.claude/projects/-p/abc.jsonl", "/h/.claude/security/rules.json", "/h/.codex/config.toml", "/h/.codex/AGENTS.md",
      "/h/.codex/sessions/s.jsonl",
    ]) files[f] = { text: f };
    const { fs, reads } = fakeFs(files, ["CLAUDE.md", "sub/AGENTS.md", "src/notes.md"]);
    const snap = snapshotInstructions("/p", DEFAULT_INSTRUCTION_FILES_CFG, fs, "/h");
    expect([...reads].sort()).toEqual([
      "/h/.claude/CLAUDE.md", "/h/.claude/projects/-p/memory/MEMORY.md", "/h/.claude/settings.json", "/h/.codex/AGENTS.md", "/h/.codex/config.toml",
      "/p/.claude/rules/x.md", "/p/.claude/settings.json", "/p/.codex/config.toml", "/p/CLAUDE.md", "/p/memory/USER.md", "/p/sub/AGENTS.md",
    ]);
    expect([...snap.hashes.keys()].sort()).toEqual([...reads].sort());
    expect(snap.truncated).toBe(false);
  });

  test("IF.15 maxFiles stops the hashing and says truncated; a big file is hashed by size and mtime, never read", () => {
    const five: Record<string, { text: string }> = {};
    for (const n of ["a", "b", "c", "d", "e"]) five[`/p/memory/${n}.md`] = { text: n };
    const small = snapshotInstructions("/p", { ...DEFAULT_INSTRUCTION_FILES_CFG, check: { ...DEFAULT_INSTRUCTION_FILES_CFG.check, maxFiles: 3 } }, fakeFs(five).fs, "/h");
    expect(small.hashes.size).toBe(3);
    expect(small.truncated).toBe(true);

    const cfg = { ...DEFAULT_INSTRUCTION_FILES_CFG, check: { ...DEFAULT_INSTRUCTION_FILES_CFG.check, maxFileBytes: 10 } };
    const big = (mtimeMs: number) => fakeFs({ "/p/CLAUDE.md": { text: "x".repeat(50), size: 50, mtimeMs } });
    const a = big(1);
    const b = big(2);
    const h1 = snapshotInstructions("/p", cfg, a.fs, "/h").hashes.get("/p/CLAUDE.md");
    const h2 = snapshotInstructions("/p", cfg, b.fs, "/h").hashes.get("/p/CLAUDE.md");
    expect(h1).toBeDefined();
    expect(h1).not.toBe(h2);
    expect(a.reads).toEqual([]);
  });

  test("IF.16 instructionChanges lists changed, added and removed paths, sorted", () => {
    const snap = (o: Record<string, string>) => ({ hashes: new Map(Object.entries(o)), truncated: false });
    const before = snap({ "/p/CLAUDE.md": "1", "/p/AGENTS.md": "1", "/p/same.md": "1", "/p/B.md": "1", "/p/A.md": "1" });
    const after = snap({ "/p/CLAUDE.md": "2", "/p/.claude/rules/x.md": "1", "/p/same.md": "1", "/p/B.md": "2", "/p/A.md": "2" });
    expect(instructionChanges(before, after)).toEqual({
      changed: ["/p/A.md", "/p/B.md", "/p/CLAUDE.md"],
      added: ["/p/.claude/rules/x.md"],
      removed: ["/p/AGENTS.md"],
    });
  });
});

describe("instruction files: ADR-0094 final review", () => {
  const cfg = DEFAULT_INSTRUCTION_FILES_CFG;

  test("IF.8 a protected directory is itself protected (memory, .claude); a lookalike below the project is not", () => {
    for (const p of ["/home/gold/memory", "/home/gold/.claude", "/home/gold/.claude-x/.claude"]) expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeDefined();
    for (const p of ["/home/gold/src/memory", "/home/gold/.claude-old", "/home/gold"]) expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeUndefined();
  });

  test("IF.9 ~/.claude.json, the managed settings and Codex override/skills are protected", () => {
    for (const p of ["/root/.claude.json", "/etc/claude-code/managed-settings.json", "/etc/claude-code/managed-mcp.json", "/etc/claude-code/managed-settings.d/x.json",
                     "/home/gold/AGENTS.override.md", "/home/gold/.agents/skills/x/SKILL.md"])
      expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeDefined();
    for (const p of ["/home/gold/.claude.json", "/root/.claude.json.bak", "/etc/claude-codex/x.json", "/etc/hosts"])
      expect(instructionFileOf(p, "/home/gold", cfg, "/root")).toBeUndefined();
  });

  test("IF.9 `files` reads absolute or ~/ paths only; a bad value keeps the default", () => {
    expect(readInstructionFilesCfg({ files: ["~/x.json", "/etc/y"] }).files).toEqual(["~/x.json", "/etc/y"]);
    for (const bad of [{ files: ["relative/x"] }, { files: [""] }, { files: "/etc/y" }]) expect(readInstructionFilesCfg(bad).files).toEqual(cfg.files);
  });

  test("IF.9 ~/.claude.json is protected but not hashed by the check", () => {
    const { fs, reads } = fakeFs({ "/h/.claude.json": { text: "{}" }, "/h/.claude/settings.json": { text: "{}" } });
    const snap = snapshotInstructions("/p", cfg, fs, "/h");
    expect([...snap.hashes.keys()]).toEqual(["/h/.claude/settings.json"]);
    expect(reads).not.toContain("/h/.claude.json");
  });
});

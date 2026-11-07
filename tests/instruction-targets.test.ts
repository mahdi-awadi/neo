// What one call writes into the instruction set (ADR-0094 final review): operands, globs, trees, MCP, Monitor.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_INSTRUCTION_FILES_CFG as cfg, instructionTargets } from "../src/engine/instruction-files";

const base = mkdtempSync(join(tmpdir(), "if-targets-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const mk = (rel: string, text = "x") => {
  const p = join(base, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  return p;
};
mk("proj/CLAUDE.md");
mk("proj/README.md");
mk("proj/memory/MEMORY.md");
mk("plain/README.md");
mk("repo/docs/CLAUDE.md");
spawnSync("git", ["init", "-q"], { cwd: join(base, "repo") });
spawnSync("git", ["add", "-A"], { cwd: join(base, "repo") });
const proj = join(base, "proj");
const t = (tool: string, input: Record<string, unknown>, folder = proj) => instructionTargets(tool, input, { folder, start: folder }, cfg);
const bash = (command: string, folder = proj) => t("Bash", { command }, folder);

test("IT.1 a move, removal or link of a protected file or directory is a write to it", () => {
  expect(bash("mv CLAUDE.md /tmp/x")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("mv memory /tmp/m")).toEqual([join(proj, "memory")]);
  expect(bash("mv /tmp/evil.md memory")).toEqual([join(proj, "memory")]);
  expect(bash("mv .claude .claude-old")).toEqual([join(proj, ".claude")]);
  expect(bash("rm -rf memory")).toEqual([join(proj, "memory")]);
  expect(bash("unlink CLAUDE.md")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("cp --target-directory=.claude x.md")).toEqual([join(proj, ".claude")]);
  expect(bash("cp -t.claude x.md")).toEqual([join(proj, ".claude")]);
  expect(bash("ln -s /tmp/evil CLAUDE.md")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("ln -s CLAUDE.md /tmp/link")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("curl -o CLAUDE.md https://x")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("wget -O memory/MEMORY.md https://x")).toEqual([join(proj, "memory/MEMORY.md")]);
  expect(bash("patch CLAUDE.md fix.diff")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("git -C . checkout -- CLAUDE.md")).toEqual([join(proj, "CLAUDE.md")]);
  expect(bash("mv a.txt b.txt")).toEqual([]);
});

test("IT.2 a glob that expands to an instruction file is a write; one that does not is not", () => {
  expect(bash("sed -i s/a/b/ *.md")).toEqual([join(proj, "*.md")]);
  expect(bash("rm *")).toEqual([join(proj, "*")]);
  expect(bash("sed -i s/a/b/ *.ts")).toEqual([]);
  expect(bash("rm /tmp/does-not-exist-*")).toEqual([]);
  expect(bash("sed -i s/a/b/ *.md", join(base, "plain"))).toEqual([]);
});

test("IT.3 find -exec, find -delete and xargs with a writer are guarded; reads are not", () => {
  expect(bash("find . -name '*.md' -exec sed -i s/a/b/ {} +")).toHaveLength(1);
  expect(bash("find . -name CLAUDE.md -delete")).toHaveLength(1);
  expect(bash("ls *.md | xargs sed -i s/a/b/")).toHaveLength(1);
  expect(bash("find . -name '*.md' -exec cat {} +")).toEqual([]);
  expect(bash("ls | xargs wc -l")).toEqual([]);
});

test("IT.4 a whole-tree git operation counts as a write to the instruction files in that folder", () => {
  for (const c of ["git checkout -- .", "git restore -s HEAD~1 .", "git stash", "git checkout main", "git clean -fdx"])
    expect(bash(c)).toContain(join(proj, "CLAUDE.md"));
  expect(bash("git stash")).toContain(join(proj, "memory"));
  expect(bash("git checkout main", join(base, "plain"))).toEqual([]);
  expect(bash("git checkout -b feature")).toEqual([]);
  expect(bash("git status")).toEqual([]);
});

test("IT.4 a nested tracked instruction file counts for a tree operation in a git repo", () => {
  expect(bash("git stash", join(base, "repo"))).toEqual([join(base, "repo", "docs/CLAUDE.md")]);
});

test("IT.5 Monitor is a shell tool", () => {
  expect(t("Monitor", { command: "echo x >> CLAUDE.md" })).toEqual([join(proj, "CLAUDE.md")]);
});

test("IT.6 a foreign MCP tool with a path argument is judged like a file write; a Neo tool is not", () => {
  expect(t("mcp__fs__write_file", { path: "CLAUDE.md", content: "x" })).toEqual([join(proj, "CLAUDE.md")]);
  expect(t("mcp__fs__save", { filePath: join(proj, ".claude/settings.json") })).toEqual([join(proj, ".claude/settings.json")]);
  expect(t("mcp__x__export", { output: "memory/MEMORY.md" })).toEqual([join(proj, "memory/MEMORY.md")]);
  expect(t("mcp__fs__write_file", { path: "README.md" })).toEqual([]);
  expect(t("mcp__neo__dispatch", { path: "CLAUDE.md" })).toEqual([]);
});

test("IT.7 the memory tool writes memory/MEMORY.md or USER.md", () => {
  expect(t("mcp__neo__memory", { file: "MEMORY.md", op: "add", text: "x" })).toEqual([join(proj, "memory/MEMORY.md")]);
  expect(t("mcp__memory__memory", { file: "USER.md", op: "add", text: "x" })).toEqual([join(proj, "memory/USER.md")]);
  expect(t("mcp__neo__memory", { file: "OTHER.md", op: "add" })).toEqual([]);
});

test("IT.8 item 16: rm -r or mv of a folder that holds protected files is a write to them (a tree item)", () => {
  expect(bash("rm -rf .")).toEqual([join(proj, "CLAUDE.md"), join(proj, "memory")]);
  expect(bash("rm -r ../proj")).toEqual([join(proj, "CLAUDE.md"), join(proj, "memory")]);
  expect(bash(`rm -rf ${base}`)).toContain(join(proj, "CLAUDE.md"));
  expect(bash(`rm -rf ${base}`)).toContain(join(base, "repo", "docs", "CLAUDE.md"));
  expect(bash(`mv ${proj} /tmp/gone`)).toEqual([join(proj, "CLAUDE.md"), join(proj, "memory")]);
  expect(bash("rm -R ./")).toContain(join(proj, "CLAUDE.md"));
  // No protected file inside, a plain file, or no recursion: not a write.
  expect(bash("rm -rf .", join(base, "plain"))).toEqual([]);
  expect(bash("rm -f README.md")).toEqual([]);
  expect(bash("rm README.md")).toEqual([]);
  expect(bash(`rm ${join(base, "plain")}`)).toEqual([]);
  // A protected folder named directly is still just that folder.
  expect(bash("rm -rf memory")).toEqual([join(proj, "memory")]);
});

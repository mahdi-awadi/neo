import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditPreload, loadedMemoryStats, parsePreloadArgs } from "../tools/claude-preload-audit";

function fixture(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "neo-preload-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("skill descriptions are metadata, full bodies are separate and never emitted", () => fixture(dir => {
  mkdirSync(join(dir, "one"));
  const content = '---\nname: testing\ndescription: >-\n  Run tests\n  carefully\n---\nPRIVATE BODY';
  writeFileSync(join(dir, "one", "SKILL.md"), content);
  writeFileSync(join(dir, "settings.json"), "DO NOT READ");
  const report = auditPreload({ skillRoots: [dir] });
  expect(report.skills).toHaveLength(1);
  expect(report.skills[0]!.name).toBe("testing");
  expect(report.skills[0]!.metadata.bytes).toBe(Buffer.byteLength("testing\nRun tests carefully"));
  expect(report.skills[0]!.availableOnDemand.bytes).toBe(Buffer.byteLength(content));
  expect(JSON.stringify(report)).not.toContain("PRIVATE BODY");
  expect(JSON.stringify(report)).not.toContain("Run tests carefully");
}));

test("memory prefix follows both existing line and UTF8 byte limits", () => {
  expect(loadedMemoryStats("one\ntwo\nthree\n", { maxLines: 2, maxBytes: 100 })).toMatchObject({ bytes: 8, lines: 2 });
  expect(loadedMemoryStats("ع\nx\n", { maxLines: 200, maxBytes: 3 })).toMatchObject({ bytes: 3, characters: 2, lines: 1 });
  expect(loadedMemoryStats("", { maxLines: 200, maxBytes: 25_000 }).lines).toBe(0);
});

test("duplicate paths, hardlinks and symlinks are not double-counted or followed", () => fixture(dir => {
  mkdirSync(join(dir, "one")); mkdirSync(join(dir, "two"));
  writeFileSync(join(dir, "one", "SKILL.md"), "---\nname: one\ndescription: d\n---\nbody");
  linkSync(join(dir, "one", "SKILL.md"), join(dir, "two", "SKILL.md"));
  symlinkSync(join(dir, "one"), join(dir, "alias"));
  const report = auditPreload({ skillRoots: [dir, dir, join(dir, "alias")] });
  expect(report.skills).toHaveLength(1);
  expect(report.issues.some(i => i.reason === "duplicate")).toBe(true);
  expect(report.issues.some(i => i.reason === "symlink")).toBe(true);
}));

test("only allowlisted instruction/memory files are read; secret/settings and linked parent paths refused", () => fixture(dir => {
  for (const name of ["settings.json", ".env", "credentials.md", "config.json", "anything.md"]) {
    const report = auditPreload({ instructions: [join(dir, name)] });
    expect(report.instructions).toHaveLength(0);
    expect(report.issues[0]!.reason).toBe("refused");
  }
  mkdirSync(join(dir, "real")); writeFileSync(join(dir, "real", "CLAUDE.md"), "hidden");
  symlinkSync(join(dir, "real"), join(dir, "linked"));
  expect(auditPreload({ instructions: [join(dir, "linked", "CLAUDE.md")] }).issues[0]!.reason).toBe("symlink");
}));

test("missing and unreadable files are explicit, not empty successful measurements", () => fixture(dir => {
  const missing = auditPreload({ instructions: [join(dir, "CLAUDE.md")] });
  expect(missing.issues[0]!.reason).toBe("unreadable");
  writeFileSync(join(dir, "CLAUDE.md"), "abc");
  const denied = auditPreload({ instructions: [join(dir, "CLAUDE.md")] }, { read: () => { throw new Error("denied"); } });
  expect(denied.instructions).toHaveLength(0);
  expect(denied.issues[0]!.reason).toBe("unreadable");
}));

test("instruction and memory byte statistics are distinct, token estimates explicitly heuristic", () => fixture(dir => {
  writeFileSync(join(dir, "CLAUDE.md"), "abc\ndef\n");
  writeFileSync(join(dir, "MEMORY.md"), Array(205).fill("memory").join("\n"));
  const report = auditPreload({ instructions: [join(dir, "CLAUDE.md")], memories: [join(dir, "MEMORY.md")] });
  expect(report.instructions[0]!.stats).toMatchObject({ bytes: 8, characters: 8, lines: 2, estimatedTokens: 2 });
  expect(report.memories[0]!.loaded.lines).toBe(200);
  expect(report.memories[0]!.full.lines).toBe(205);
  expect(report.limitations.join(" ")).toContain("not actual SDK prompt tokens");
}));

test("CLI requires explicit roots and rejects unknown or missing options", () => {
  expect(() => parsePreloadArgs([])).toThrow();
  expect(() => parsePreloadArgs(["--skills"])).toThrow();
  expect(() => parsePreloadArgs(["--secrets", "x"])).toThrow();
  expect(parsePreloadArgs(["--skills", "/tmp/skills", "--instruction", "/tmp/CLAUDE.md", "--memory", "/tmp/MEMORY.md"])).toEqual({ skillRoots: ["/tmp/skills"], instructions: ["/tmp/CLAUDE.md"], memories: ["/tmp/MEMORY.md"] });
});

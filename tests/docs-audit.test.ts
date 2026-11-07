// W4 T14 (AC D.1): each docs-audit finding kind on a fixture folder, a clean folder, an unreadable file, no throw.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditDocs, auditDocsReport, fsDocsReader, type DocsReader } from "../src/engine/docs-audit";
import { DOCS_AUDIT_DEFAULTS, readDocsAuditCfg, type DocsAuditCfg } from "../src/engine/efficiency-cfg";

let dir = "";
let home = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "docs-audit-")); home = mkdtempSync(join(tmpdir(), "docs-audit-home-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });

const put = (rel: string, text: string): void => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const cfg = (o: Partial<DocsAuditCfg> = {}): DocsAuditCfg => ({ ...DOCS_AUDIT_DEFAULTS, ...o });
const run = (c: DocsAuditCfg = cfg()) => auditDocs(fsDocsReader(dir, c, { env: {}, home }), c);
const kinds = (c?: DocsAuditCfg) => run(c).map((f) => f.kind);

test("a clean folder has no findings", () => {
  put("CLAUDE.md", "# Project\nSee [the ADR](docs/adr/0001-a.md) and `src/a.ts`.\n");
  put("src/a.ts", "");
  put("docs/adr/0001-a.md", "# 1\n**Status:** accepted\n");
  put(".claude/rules/r.md", "---\npaths:\n  - src/**\n---\nbody\n");
  expect(run()).toEqual([]);
});

test("an empty folder has no findings", () => { expect(run()).toEqual([]); });

test("claude_md_long: over the line limit only", () => {
  put("CLAUDE.md", "a\n".repeat(5));
  expect(kinds(cfg({ claudeMdMaxLines: 5 }))).toEqual([]);
  const f = run(cfg({ claudeMdMaxLines: 4 }));
  expect(f.map((x) => x.kind)).toEqual(["claude_md_long"]);
  expect(f[0]!.path).toBe("CLAUDE.md");
  expect(f[0]!.key).toBe("claude_md_long:CLAUDE.md");
  expect(f[0]!.detail).toContain("5");
});

test("memory_index_long: lines or bytes, at the auto-memory location", () => {
  const memDir = join(home, ".claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"), "memory");
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, "MEMORY.md"), "x\n".repeat(3));
  expect(kinds(cfg({ memoryIndexMaxLines: 3, memoryIndexMaxBytes: 100 }))).toEqual([]);
  expect(kinds(cfg({ memoryIndexMaxLines: 2, memoryIndexMaxBytes: 100 }))).toEqual(["memory_index_long"]);
  expect(kinds(cfg({ memoryIndexMaxLines: 10, memoryIndexMaxBytes: 5 }))).toEqual(["memory_index_long"]);
});

test("rule_unscoped: no paths: in the front matter", () => {
  put(".claude/rules/a.md", "no front matter\n");
  put(".claude/rules/b.md", "---\ndescription: x\n---\nbody\n");
  put(".claude/rules/c.md", "---\npaths:\n  - src/**\n---\nbody\n");
  put(".claude/rules/d.txt", "ignored\n");
  const f = run();
  expect(f.map((x) => x.key)).toEqual(["rule_unscoped:.claude/rules/a.md", "rule_unscoped:.claude/rules/b.md"]);
});

test("rulesDir is configurable", () => {
  put("rules/a.md", "x\n");
  expect(kinds(cfg({ rulesDir: "rules" }))).toEqual(["rule_unscoped"]);
});

test("adr_supersede_unmarked: supersedes without the old status, case-insensitive", () => {
  put("docs/adr/0001-old.md", "# 1\n**Status:** accepted\n");
  put("docs/adr/0002-new.md", "# 2\nStatus: accepted\nThis ADR Supersedes ADR-0001.\n");
  const f = run();
  expect(f.map((x) => x.kind)).toEqual(["adr_supersede_unmarked"]);
  expect(f[0]!.path).toBe("docs/adr/0001-old.md");
  expect(f[0]!.detail).toContain("0002");
});

test("a superseded status line satisfies the supersedes rule", () => {
  put("docs/adr/0001-old.md", "# 1\n**Status:** Superseded by ADR-0002\n");
  put("docs/adr/0002-new.md", "# 2\nStatus: accepted\nsupersedes ADR-0001\n");
  expect(run()).toEqual([]);
});

test("adr_supersede_unmarked: superseded by a missing ADR", () => {
  put("docs/adr/0001-old.md", "# 1\n**Status:** superseded by ADR-0009\n");
  const f = run();
  expect(f.map((x) => x.kind)).toEqual(["adr_supersede_unmarked"]);
  expect(f[0]!.detail).toContain("0009");
});

test("adr_number_duplicate: two files share a number", () => {
  put("docs/adr/0003-a.md", "**Status:** accepted\n");
  put("docs/adr/0003-b.md", "**Status:** accepted\n");
  put("docs/adr/0004-c.md", "**Status:** accepted\n");
  const f = run();
  expect(f.map((x) => x.kind)).toEqual(["adr_number_duplicate"]);
  expect(f[0]!.detail).toContain("0003-a.md");
  expect(f[0]!.detail).toContain("0003-b.md");
});

test("doc_link_missing: markdown and backticked links; skips web, anchors, ~, absolute, globs, code fences", () => {
  put("CLAUDE.md", [
    "[ok](docs/ok.md) [gone](docs/gone.md#top) [web](https://x.y/z.md) [a](#anchor) [h](~/x.md)",
    "`src/there.ts` `src/missing.ts` `docs/dir/` `docs/nodir/` `bun run src/x.ts` `src/*.ts` `/etc/a.conf` `../out/a.md` `word`",
    "```",
    "`src/infence.ts` [x](docs/infence.md)",
    "```",
  ].join("\n"));
  put("docs/ok.md", ""); put("src/there.ts", ""); put("docs/dir/.keep", "");
  const f = run();
  expect(f.every((x) => x.kind === "doc_link_missing")).toBe(true);
  expect(f.map((x) => x.key)).toEqual([
    "doc_link_missing:CLAUDE.md:docs/gone.md",
    "doc_link_missing:CLAUDE.md:docs/nodir/",
    "doc_link_missing:CLAUDE.md:src/missing.ts",
  ]);
});

test("checkLinks false turns the link check off", () => {
  put("CLAUDE.md", "[gone](docs/gone.md)\n");
  expect(kinds(cfg({ checkLinks: false }))).toEqual([]);
});

test("a link that leaves the repo through a symlink is not followed", () => {
  put("CLAUDE.md", "[x](link/a.md)\n");
  symlinkSync(home, join(dir, "link"));
  writeFileSync(join(home, "a.md"), "");
  expect(kinds()).toEqual(["doc_link_missing"]);
});

test("an unreadable file gives no finding for that check and one note", () => {
  put("CLAUDE.md", "a\n".repeat(50));
  put("docs/adr/0001-a.md", "x\n");
  const c = cfg({ claudeMdMaxLines: 5, maxFileBytes: 20 });
  const rep = auditDocsReport(fsDocsReader(dir, c, { env: {}, home }), c);
  expect(rep.findings.map((f) => f.kind)).not.toContain("claude_md_long");
  expect(rep.unreadable).toContain("CLAUDE.md");
});

test("a chmod-000 file is unreadable (skipped, noted)", () => {
  put("CLAUDE.md", "a\n".repeat(50));
  chmodSync(join(dir, "CLAUDE.md"), 0);
  const c = cfg({ claudeMdMaxLines: 5 });
  const rep = auditDocsReport(fsDocsReader(dir, c, { env: {}, home }), c);
  chmodSync(join(dir, "CLAUDE.md"), 0o644);
  if (process.getuid?.() === 0) return; // root reads anything
  expect(rep.findings).toEqual([]);
  expect(rep.unreadable).toEqual(["CLAUDE.md"]);
});

test("maxFiles caps the ADR and rule files looked at (0 = none)", () => {
  for (const n of ["a", "b", "c"]) put(`.claude/rules/${n}.md`, "x\n");
  expect(run(cfg({ maxFiles: 2 }))).toHaveLength(2);
  expect(run(cfg({ maxFiles: 0 }))).toHaveLength(3);
});

test("auditDocs never throws, whatever the reader does", () => {
  const bad: DocsReader = {
    read: () => { throw new Error("boom"); }, list: () => { throw new Error("boom"); },
    exists: () => { throw new Error("boom"); }, memoryIndex: () => { throw new Error("boom"); },
  };
  const rep = auditDocsReport(bad, readDocsAuditCfg(undefined));
  expect(rep.findings).toEqual([]);
  expect(rep.unreadable.length).toBeGreaterThan(0);
  expect(() => auditDocs(bad, cfg())).not.toThrow();
});

test("the reader will not read outside the folder", () => {
  writeFileSync(join(home, "outside.md"), "s");
  const r = fsDocsReader(dir, cfg(), { env: {}, home });
  expect(r.read("../" + home.split("/").pop() + "/outside.md")).toBeUndefined();
  expect(r.exists("../x")).toBe(false);
});

test("findings are sorted by key and stable between runs", () => {
  put(".claude/rules/b.md", "x\n"); put(".claude/rules/a.md", "x\n"); put("CLAUDE.md", "a\n".repeat(9));
  const c = cfg({ claudeMdMaxLines: 1 });
  const a = run(c);
  expect(a.map((f) => f.key)).toEqual([...a.map((f) => f.key)].sort());
  expect(run(c)).toEqual(a);
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMIT_LOG_FORMAT, parseAdr, parseCommitLog, parseMemoryNote, parseTerms } from "../src/engine/history/repo-parse";

const FIX = join(import.meta.dir, "fixtures", "repo-parse");
const read = (rel: string) => readFileSync(join(FIX, rel), "utf8");
const adr = (name: string) => parseAdr(`docs/adr/${name}`, read(`adr/${name}`));

describe("parseAdr (S.9)", () => {
  test("bold status line, number padded, supersedes mentions", () => {
    expect(adr("0042-bold-line.md")).toEqual({
      title: "Bold line form", number: "0042", status: "accepted", supersededBy: [], supersedes: ["0012", "0007"],
    });
  });
  test("**Status**: form", () => expect(adr("0043-bold-colon.md").status).toBe("proposed"));
  test("front matter status, title after the front matter", () => {
    const a = adr("0044-front-matter.md");
    expect([a.status, a.title]).toEqual(["deprecated", "Front matter form"]);
  });
  test("## Status section: first non-empty line", () => expect(adr("0045-status-section.md").status).toBe("rejected"));
  test("superseded by lists every target, zero-padded", () => {
    const a = adr("0046-superseded.md");
    expect(a.status).toBe("superseded");
    expect(a.supersededBy).toEqual(["0089"]);
  });
  test("no status: unknown; no number; title is the file name", () => {
    const a = adr("notes-no-number.md");
    expect(a.status).toBe("unknown");
    expect(a.number).toBeUndefined();
    expect(a.title).toBe("notes-no-number.md");
  });
  test("a status line after line 40 does not count", () => {
    const text = `# T\n${"x\n".repeat(45)}**Status:** accepted\n`;
    expect(parseAdr("0001-a.md", text).status).toBe("unknown");
  });
  test("a word that is not a status is unknown", () => {
    expect(parseAdr("0001-a.md", "# T\n\nStatus: maybe later\n").status).toBe("unknown");
  });
  test("a supersedes mention is never a status", () => {
    expect(parseAdr("0001-a.md", "# T\n\nThis supersedes ADR-0002.\n").status).toBe("unknown");
  });
});

describe("parseTerms (S.10)", () => {
  const terms = parseTerms("CONTEXT.md", read("CONTEXT.md"));
  test("Neo's real CONTEXT.md yields at least 250 terms", () => expect(terms.length).toBeGreaterThanOrEqual(250));
  test("no term starts at a mid-paragraph bold line", () => {
    const lines = read("CONTEXT.md").split("\n");
    for (const t of terms) {
      const prev = lines[t.line - 2];
      expect(prev === undefined || prev.trim() === "" || /^#{1,6}\s/.test(prev)).toBe(true);
    }
    expect(terms.some((t) => t.line === 27)).toBe(false);
  });
  test("qualifier, section, slug and the _Avoid_ line", () => {
    const lane = terms.find((t) => t.term === "Lane");
    expect(lane?.qualifier).toBe("ADR-0057");
    expect(lane?.slug).toBe("lane");
    expect(lane?.section).toBeTruthy();
    expect(terms.some((t) => /_Avoid_/.test(t.text))).toBe(true);
  });
  test("slugs are unique per file; a duplicate gets -2, then -3", () => {
    const text = "# T\n\n## S\n\n**Foo Bar!**:\nOne.\n\n**Foo bar**:\nTwo.\n\n**foo-bar**:\nThree.\n";
    const t = parseTerms("CONTEXT.md", text);
    expect(t.map((x) => x.slug)).toEqual(["foo-bar", "foo-bar-2", "foo-bar-3"]);
    expect(new Set(terms.map((x) => x.slug)).size).toBe(terms.length);
  });
  test("a term runs to the next term or heading; the line is 1-based", () => {
    const text = "**A**: first\nmore\n\n**B** (q): second\n\n## H\n\nafter heading\n";
    const t = parseTerms("CONTEXT.md", text);
    expect(t.map((x) => [x.term, x.qualifier, x.line, x.text])).toEqual([
      ["A", undefined, 1, "first\nmore"], ["B", "q", 4, "second"],
    ]);
  });
  test("a bold-colon line inside a definition is not a term; fenced code is skipped", () => {
    const text = "**A**: x\n**Not**: y\n\n```\n\n**Code**: z\n```\n";
    expect(parseTerms("CONTEXT.md", text).map((x) => x.term)).toEqual(["A"]);
  });
  test("slug is at most 80 characters", () => {
    expect(parseTerms("C.md", `**${"a".repeat(200)}**: x\n`)[0]!.slug.length).toBe(80);
  });
});

describe("parseMemoryNote (S.11 parse half)", () => {
  test("front matter: name, description, type, modified, body", () => {
    const n = parseMemoryNote("rtl.md", read("notes/with-front-matter.md"));
    expect(n).toEqual({
      name: "rtl-numbers", description: "Numbers are always LTR", type: "feedback",
      modified: Date.parse("2026-10-10T20:46:56.520Z"), body: "The body line.",
    });
  });
  test("no front matter: type unknown, whole text is the body", () => {
    const n = parseMemoryNote("a.md", read("notes/no-front-matter.md"));
    expect(n.type).toBe("unknown");
    expect(n.name).toBeUndefined();
    expect(n.body.split("\n")[0]).toBe("First line is the title");
  });
  test("broken front matter: treated as no front matter, never throws", () => {
    const n = parseMemoryNote("b.md", read("notes/broken-front-matter.md"));
    expect(n.type).toBe("unknown");
    expect(n.body).toContain("Body after broken.");
  });
});

describe("parseCommitLog", () => {
  const rec = (f: string[], files = "") => `\x1e${f.join("\x1f")}\x1f${files}`;
  const sha = "a".repeat(40);
  const base = [sha, "1700000000", "Ann", "b".repeat(40) + " " + "c".repeat(40), "subj", "body\n\nNeo-Todo: 5\n", "m1\x1dm2", "5", "", "none"];
  test("format string names every field in order and is one line of git placeholders", () => {
    expect(COMMIT_LOG_FORMAT.startsWith("%x1e%H%x1f%ct%x1f%an%x1f%P%x1f%s%x1f%b%x1f")).toBe(true);
    expect(COMMIT_LOG_FORMAT).not.toContain("%ae");
    expect(COMMIT_LOG_FORMAT).not.toContain("%ce");
  });
  test("parses a record: author name only, parents, trailers, files", () => {
    const [c] = parseCommitLog(rec(base, "\n\nsrc/a.ts\nsrc/b.ts\n"));
    expect(c).toEqual({
      sha, at: 1700000000, author: "Ann", parents: ["b".repeat(40), "c".repeat(40)], subject: "subj",
      body: "body\n\nNeo-Todo: 5", files: ["src/a.ts", "src/b.ts"],
      trailers: { trace: ["m1", "m2"], todo: ["5"], order: [], plan: ["none"] },
    });
  });
  test("several records, a root commit has no parents, empty output gives none", () => {
    const out = rec(base) + rec([...base.slice(0, 3), "", ...base.slice(4)]);
    const cs = parseCommitLog(out);
    expect(cs.length).toBe(2);
    expect(cs[1]!.parents).toEqual([]);
    expect(parseCommitLog("")).toEqual([]);
  });
  test("a malformed record or a bad sha is skipped, not thrown", () => {
    const bad = rec(["nothex", ...base.slice(1)]);
    expect(parseCommitLog(`\x1eonly\x1ftwo${bad}${rec(base)}`).length).toBe(1);
  });
  test("round trip against real git", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "rp-"));
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=Ann", "-c", "user.email=ann@x.io", ...a]);
    git("init", "-q");
    writeFileSync(join(dir, "f.txt"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "the subject", "-m", "body text\n\nNeo-Trace: m4f2\nNeo-Todo: 1189\nNeo-Plan: none");
    const out = git("log", "--name-only", `--format=${COMMIT_LOG_FORMAT}`).stdout.toString();
    const [c] = parseCommitLog(out);
    expect(c?.subject).toBe("the subject");
    expect(c?.author).toBe("Ann");
    expect(c?.files).toEqual(["f.txt"]);
    expect(c?.trailers).toEqual({ trace: ["m4f2"], todo: ["1189"], order: [], plan: ["none"] });
    expect(JSON.stringify(c)).not.toContain("ann@x.io");
  });
});

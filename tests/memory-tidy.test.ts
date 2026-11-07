// Memory tidy check and proposal layout (WCCA W7 T12, spec §9.7, M.11 pure half).
import { describe, expect, test } from "bun:test";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import { checkTidy, proposalLayout, type DirSnapshot, type TidyInput } from "../src/engine/memory-tidy";

const note = (type: string, body: string) => `---\nname: n\ndescription: d\ntype: ${type}\n---\n${body}\n`;
const before: DirSnapshot = {
  project: "eticket",
  dir: "/mem/eticket",
  index: "- [Style](feedback_style.md) - style\n- [Db](project_db.md) - db notes\n- [Old](reference_old.md) - old\n",
  notes: [
    { file: "feedback_style.md", type: "feedback", text: note("feedback", "Short answers.") },
    { file: "project_db.md", type: "project", text: note("project", "Long long long long long long long long db text.") },
    { file: "reference_old.md", type: "reference", text: note("reference", "Old link.") },
  ],
};
const limits = { maxLines: 200, maxBytes: 25_000 };
const cfg = AUTO_MEMORY_DEFAULTS.tidy;
const good = (): TidyInput => ({
  project: "eticket",
  index: "- [Style](feedback_style.md) - style\n- [Db](project_db.md) - db\n",
  remove: ["reference_old.md"],
  rewrite: [{ file: "project_db.md", text: note("project", "Short db text.") }],
  why: "Merge the old link away and shorten the db note.",
});
const refused = (t: TidyInput, c = cfg, l = limits, b = before) => {
  const r = checkTidy(t, b, c, l);
  return r.ok ? "" : r.reason;
};

describe("checkTidy", () => {
  test("accepts a valid proposal with a diff and stats", () => {
    const r = checkTidy(good(), before, cfg, limits);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.diff).toContain("--- a/project_db.md");
    expect(r.diff).toContain("-Long long");
    expect(r.diff).toContain("+Short db text.");
    expect(r.diff).toContain("--- a/reference_old.md");
    expect(r.diff).toContain("+++ b/MEMORY.md");
    expect(r.stats.removed).toBe(1);
    expect(r.stats.rewritten).toBe(1);
    expect(r.stats.bytesAfter).toBeLessThan(r.stats.bytesBefore);
  });
  test("refuses another project", () => expect(refused({ ...good(), project: "other" })).toMatch(/project/));
  test("refuses a file name that is not a plain .md name", () => {
    for (const f of ["../x.md", "a/b.md", "x.txt", "MEMORY.md", ""]) {
      expect(refused({ ...good(), remove: [f] })).toMatch(/file name/);
    }
  });
  test("refuses a file that does not exist", () => expect(refused({ ...good(), remove: ["nope.md"] })).toMatch(/does not exist/));
  test("refuses removing or rewriting a kept type", () => {
    const rm = refused({ ...good(), remove: ["feedback_style.md"], index: "- [Db](project_db.md) - d\n" });
    expect(rm).toMatch(/feedback/);
    const rw = refused({ ...good(), rewrite: [{ file: "feedback_style.md", text: note("feedback", "x") }] });
    expect(rw).toMatch(/feedback/);
  });
  test("keepTypes comes from the config", () => {
    expect(refused(good(), { ...cfg, keepTypes: ["reference"] })).toMatch(/reference/);
  });
  test("refuses a file both removed and rewritten, and duplicates", () => {
    expect(refused({ ...good(), rewrite: [{ file: "reference_old.md", text: note("reference", "x") }] })).toMatch(/both|more than once/);
    expect(refused({ ...good(), remove: ["reference_old.md", "reference_old.md"] })).toMatch(/more than once/);
  });
  test("refuses a rewrite that changes the note type", () => {
    expect(refused({ ...good(), rewrite: [{ file: "project_db.md", text: note("feedback", "x") }] })).toMatch(/type/);
  });
  test("reads the type nested under metadata", () => {
    const nested = (type: string, body: string) => `---\nname: n\ndescription: d\nmetadata:\n  type: ${type}\n---\n${body}\n`;
    const b: DirSnapshot = { ...before, notes: [
      { file: "feedback_style.md", type: "feedback", text: nested("feedback", "Short answers.") },
      { file: "project_db.md", type: "project", text: nested("project", "Long long long long long long long long db text.") },
      { file: "reference_old.md", type: "reference", text: nested("reference", "Old link.") },
    ] };
    expect(refused({ ...good(), rewrite: [{ file: "project_db.md", text: nested("project", "Short.") }] }, cfg, limits, b)).toBe("");
    expect(refused({ ...good(), rewrite: [{ file: "feedback_style.md", text: nested("feedback", "x") }] }, cfg, limits, b)).toMatch(/feedback/);
    expect(refused({ ...good(), rewrite: [{ file: "project_db.md", text: nested("reference", "x") }] }, cfg, limits, b)).toMatch(/type/);
  });
  test("refuses an index link to a missing or removed file", () => {
    expect(refused({ ...good(), index: good().index + "- [Gone](gone.md) - x\n" })).toMatch(/gone\.md/);
    expect(refused({ ...good(), index: good().index + "- [Old](reference_old.md) - x\n" })).toMatch(/reference_old\.md/);
  });
  test("refuses a remaining note that no index line links", () => {
    expect(refused({ ...good(), index: "- [Style](feedback_style.md) - s\n" })).toMatch(/project_db\.md.*not linked|not linked.*project_db\.md/);
  });
  test("refuses an index over the load limit", () => {
    expect(refused(good(), cfg, { maxLines: 1, maxBytes: 25_000 })).toMatch(/load limit/);
    expect(refused(good(), cfg, { maxLines: 200, maxBytes: 20 })).toMatch(/load limit/);
  });
  test("refuses a total size that grows", () => {
    const t = { ...good(), rewrite: [{ file: "project_db.md", text: note("project", "x".repeat(500)) }] };
    expect(refused(t)).toMatch(/grow/);
  });
  test("refuses more changed notes than maxNoteChanges (0 = no limit)", () => {
    expect(refused(good(), { ...cfg, maxNoteChanges: 1 })).toMatch(/at most 1/);
    expect(refused(good(), { ...cfg, maxNoteChanges: 2 })).toBe("");
  });
  test("refuses a secret or an injection shape", () => {
    const secret = "token ghp_" + "a".repeat(36);
    expect(refused({ ...good(), rewrite: [{ file: "project_db.md", text: note("project", secret) }] })).toMatch(/secret|token|GitHub/i);
    expect(refused({ ...good(), why: secret })).not.toBe("");
    expect(refused({ ...good(), index: good().index + "​" })).not.toBe("");
  });
  test("refuses a why over 600 characters or empty", () => {
    expect(refused({ ...good(), why: "w".repeat(601) })).toMatch(/why/);
    expect(refused({ ...good(), why: " " })).toMatch(/why/);
  });
  test("refuses a proposal that changes nothing", () => {
    const t: TidyInput = { project: "eticket", index: before.index, remove: [], rewrite: [], why: "none" };
    expect(refused(t)).toMatch(/nothing/);
  });
});

describe("proposalLayout", () => {
  const at = Date.UTC(2026, 10, 7, 9, 5, 3);
  test("names the folder and lists the files", () => {
    const l = proposalLayout(good(), before, at);
    expect(l.dirName).toBe("memory-eticket-20261107T090503Z");
    expect(l.files.map((f) => f.path).sort()).toEqual(["MEMORY.md", "project_db.md", "snapshot.json", "tidy.diff"]);
    expect(l.files.find((f) => f.path === "MEMORY.md")?.content).toBe(good().index);
  });
  test("snapshot holds the sha256 of every file read and a stable hash", () => {
    const l = proposalLayout(good(), before, at);
    const snap = JSON.parse(l.files.find((f) => f.path === "snapshot.json")!.content);
    expect(Object.keys(snap.files).sort()).toEqual(["MEMORY.md", "feedback_style.md", "project_db.md", "reference_old.md"]);
    expect(snap.files["MEMORY.md"]).toMatch(/^[0-9a-f]{64}$/);
    expect(l.hash).toBe(proposalLayout(good(), before, at).hash);
    expect(l.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  test("hash changes with the proposal", () => {
    expect(proposalLayout({ ...good(), why: "other" }, before, at).hash).toBe(proposalLayout(good(), before, at).hash);
    expect(proposalLayout({ ...good(), remove: [], index: before.index }, before, at).hash).not.toBe(proposalLayout(good(), before, at).hash);
  });
  test("a project name is made safe for the folder name", () => {
    expect(proposalLayout(good(), { ...before, project: "a/../b c" }, at).dirName).toBe("memory-a----b-c-20261107T090503Z");
  });
});

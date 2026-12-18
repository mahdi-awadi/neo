// W7 (ADR-0099, spec §7 and §13): history.db v3 (F.4), embed priority (K.2), keyword-only kinds (K.3).
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openHistoryStore, type SourceInput } from "../src/engine/history/store";
import { HISTORY_MIGRATIONS } from "../src/engine/history/migrations";
import { migrate } from "../src/engine/ledger-migrations";

const dbPath = () => join(mkdtempSync(join(tmpdir(), "neo-hist-v3-")), "history.db");
const src = (over: Partial<SourceInput> = {}): SourceInput => ({
  ref: "todo:1", kind: "todo", project: "eticket", at: 1_000, title: "Seats", hash: "h1", meta: { todo: 1, commits: [] }, ...over,
});
const vec = (...xs: number[]) => Float32Array.from(xs);
const names = (db: Database, type: string) => (db.query(`SELECT name FROM sqlite_master WHERE type = '${type}'`).all() as Array<{ name: string }>).map((r) => r.name);

test("F.4 history.db v2 migrates through v3 to v4 with its rows and a .bak-v2; the new tables are empty", () => {
  const path = dbPath();
  const old = new Database(path);
  migrate(old, { path, migrations: HISTORY_MIGRATIONS.filter((m) => m.version <= 2), label: "history" });
  old.run(`INSERT INTO sources (ref, kind, project, at, title, hash, meta, indexed_at) VALUES ('todo:1', 'todo', 'p', 1, 'T', 'h', '{}', 1)`);
  old.run(`INSERT INTO chunks (ref, seq, text, text_hash) VALUES ('todo:1', 0, 'seat text', 'th')`);
  old.close();

  const s = openHistoryStore(path);
  s.close();
  expect(existsSync(`${path}.bak-v2`)).toBe(true);
  const db = new Database(path);
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(4);
  expect((db.query("SELECT count(*) AS n FROM sources").get() as { n: number }).n).toBe(1);
  expect((db.query("SELECT count(*) AS n FROM chunks").get() as { n: number }).n).toBe(1);
  for (const t of ["repo_heads", "repo_walk", "repo_files", "source_paths"]) {
    expect(names(db, "table")).toContain(t);
    expect((db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n).toBe(0);
  }
  expect(names(db, "index")).toEqual(expect.arrayContaining(["source_paths_project_path", "source_paths_state"]));
  const cols = (t: string) => (db.query(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
  expect(cols("source_paths")).toEqual(["ref", "project", "path", "line_from", "line_to", "anchor", "anchor_hash", "state", "now_path", "now_from", "now_to", "checked_head", "checked_at"]);
  expect(cols("repo_heads")).toEqual(["project", "folder", "tips", "files_head", "scanned_at", "ok_at", "fails"]);
  expect(cols("repo_files")).toEqual(["project", "path", "kind", "sig", "refs", "seen_at"]);
  db.close();
  // Reopening runs nothing more.
  openHistoryStore(path).close();
  expect(existsSync(`${path}.bak-v3`)).toBe(false);
});

test("F.4 removeSource deletes the ref's source_paths and only that ref's", () => {
  const path = dbPath();
  const s = openHistoryStore(path);
  s.putSource(src({ ref: "adr:p/docs/adr/0001.md", kind: "adr" }), [{ text: "an adr chunk of enough text" }], 1);
  s.putSource(src({ ref: "adr:p/docs/adr/0002.md", kind: "adr" }), [{ text: "another adr chunk of text" }], 1);
  const raw = new Database(path);
  const ins = (ref: string) => raw.run(`INSERT INTO source_paths (ref, project, path, line_from, line_to) VALUES ('${ref}', 'p', 'src/a.ts', 1, 5)`);
  ins("adr:p/docs/adr/0001.md");
  ins("adr:p/docs/adr/0002.md");
  s.removeSource("adr:p/docs/adr/0001.md", 2);
  expect((raw.query("SELECT ref FROM source_paths").all() as Array<{ ref: string }>).map((r) => r.ref)).toEqual(["adr:p/docs/adr/0002.md"]);
  raw.close();
  s.close();
});

test("K.2 with waiting chunks of commit and todo, the first embed batch takes the todo chunks", () => {
  const s = openHistoryStore(dbPath());
  s.putSource(src({ ref: "commit:p/" + "a".repeat(40), kind: "commit" }), [{ text: "commit chunk one text" }, { text: "commit chunk two text" }], 1);
  s.putSource(src({ ref: "todo:7", kind: "todo" }), [{ text: "todo chunk text here" }], 1);
  expect(s.textsWithoutVector("A", 1).map((t) => t.text)).toEqual(["todo chunk text here"]);
  // Then by rank, and within a kind by chunk id.
  expect(s.textsWithoutVector("A", 10).map((t) => t.text)).toEqual(["todo chunk text here", "commit chunk one text", "commit chunk two text"]);
  s.close();
});

test("K.2 the order follows the configured list; a kind not in the list ranks last", () => {
  const s = openHistoryStore(dbPath(), { embedPriority: ["commit", "adr"] });
  s.putSource(src({ ref: "todo:7", kind: "todo" }), [{ text: "todo chunk text here" }], 1);
  s.putSource(src({ ref: "adr:p/x.md", kind: "adr" }), [{ text: "adr chunk text here" }], 1);
  s.putSource(src({ ref: "commit:p/" + "b".repeat(40), kind: "commit" }), [{ text: "commit chunk text here" }], 1);
  expect(s.textsWithoutVector("A", 10).map((t) => t.text)).toEqual(["commit chunk text here", "adr chunk text here", "todo chunk text here"]);
  s.close();
});

test("K.2 a text shared by two sources takes the best rank of the two", () => {
  const s = openHistoryStore(dbPath());
  s.putSource(src({ ref: "commit:p/" + "c".repeat(40), kind: "commit" }), [{ text: "shared chunk text here" }], 1);
  s.putSource(src({ ref: "todo:8", kind: "todo" }), [{ text: "shared chunk text here" }], 1);
  s.putSource(src({ ref: "adr:p/y.md", kind: "adr" }), [{ text: "adr only chunk text" }], 1);
  expect(s.textsWithoutVector("A", 10).map((t) => t.text)).toEqual(["shared chunk text here", "adr only chunk text"]);
  s.close();
});

test("K.3 a keyword-only kind gets no vector wait, no point, and coverage reaches 1 when the rest is uploaded", () => {
  const s = openHistoryStore(dbPath(), { keywordOnlyKinds: ["commit"] });
  s.putSource(src({ ref: "commit:p/" + "d".repeat(40), kind: "commit" }), [{ text: "commit chunk text here" }], 1);
  s.putSource(src({ ref: "todo:9", kind: "todo" }), [{ text: "todo chunk text here" }], 1);
  expect(s.textsWithoutVector("A", 10).map((t) => t.text)).toEqual(["todo chunk text here"]);
  expect(s.countWithoutVector("A")).toBe(1);
  expect(s.coverage("A")).toEqual({ chunks: 1, uploaded: 0, ratio: 0 });
  const [todo] = s.chunksOf("todo:9");
  const [commit] = s.chunksOf("commit:p/" + "d".repeat(40));
  // Even a vector for the commit text (stored by another path) gets no point.
  s.putVectors("A", [{ textHash: todo!.textHash, vec: vec(1, 2) }, { textHash: commit!.textHash, vec: vec(3, 4) }]);
  expect(s.addMissingPoints("A", 10)).toBe(1);
  const up = s.pointsToUpload("A", 10);
  expect(up.map((p) => p.chunkId)).toEqual([todo!.id]);
  s.markUploaded([up[0]!.pointId], 5);
  expect(s.coverage("A")).toEqual({ chunks: 1, uploaded: 1, ratio: 1 });
  expect(s.countWithoutVector("A")).toBe(0);
  s.close();
});

test("K.3 a text shared with an embeddable source is still embedded; no keyword-only kinds changes nothing", () => {
  const s = openHistoryStore(dbPath(), { keywordOnlyKinds: ["commit"] });
  s.putSource(src({ ref: "commit:p/" + "e".repeat(40), kind: "commit" }), [{ text: "shared chunk text here" }], 1);
  s.putSource(src({ ref: "todo:10", kind: "todo" }), [{ text: "shared chunk text here" }], 1);
  expect(s.textsWithoutVector("A", 10).map((t) => t.text)).toEqual(["shared chunk text here"]);
  expect(s.coverage("A").chunks).toBe(1);
  s.close();
  const all = openHistoryStore(dbPath());
  all.putSource(src({ ref: "commit:p/" + "f".repeat(40), kind: "commit" }), [{ text: "commit chunk text here" }], 1);
  expect(all.coverage("A").chunks).toBe(1);
  all.close();
});

test("v4 upgrades populated v3 stores with a compact vector lookup and preserves model boundaries", () => {
  const path = dbPath();
  const old = new Database(path);
  migrate(old, { path, migrations: HISTORY_MIGRATIONS.filter(m => m.version <= 3), label: "history" });
  old.run("INSERT INTO chunks (ref, seq, text, text_hash) VALUES ('todo:1', 0, 'original', 'hash')");
  old.run("INSERT INTO vectors (tag, text_hash, vec) VALUES ('A', 'hash', ?)", [new Uint8Array(vec(1, 2).buffer)]);
  old.close();
  const store = openHistoryStore(path);
  try {
    expect(existsSync(path + ".bak-v3")).toBe(true);
    expect(store.countWithoutVector("A")).toBe(0);
    expect(store.textsWithoutVector("A", 3)).toEqual([]);
    expect(store.countWithoutVector("B")).toBe(1);
    expect(store.textsWithoutVector("B", 3)).toEqual([{ textHash: "hash", text: "original" }]);
    expect(store.addMissingPoints("A", 5)).toBe(1);
  } finally { store.close(); }
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    expect(db.query("SELECT hex(vec) AS bytes FROM vectors").get()).toEqual({ bytes: "0000803F00000040" });
    expect(db.query("SELECT name FROM pragma_index_info('vectors_tag_hash') ORDER BY seqno").all())
      .toEqual([{ name: "tag" }, { name: "text_hash" }]);
  } finally { db.close(); }
});

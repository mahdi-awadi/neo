import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistoryWorkIndex, openHistoryStore, type HistoryStore, type SourceInput } from "../src/engine/history/store";

const file = () => join(mkdtempSync(join(tmpdir(), "history-work-")), "test.db");
const source = (ref: string, kind: SourceInput["kind"] = "todo"): SourceInput =>
  ({ ref, kind, at: 100, title: ref, hash: ref, meta: {} });

test("the first scan yields between slices and readers never see half-built coverage", async () => {
  const s = openHistoryStore(file());
  try {
    const ref = "todo:1";
    s.putSource(source(ref), Array.from({ length: 11 }, (_, n) => ({ text: "note " + n })), 10);
    const row = s.chunksOf(ref)[0]!;
    let turns = 0;
    await s.prepareWork("alpha", 3, async () => {
      if (++turns === 1) {
        s.putVectors("alpha", [{ textHash: row.textHash, vec: new Float32Array([1]) }]);
      }
    });
    expect(turns).toBe(3);
    expect(s.countWithoutVector("alpha")).toBe(10);
    expect(s.addMissingPoints("alpha", 20)).toBe(1);
    s.markUploaded(s.pointIdsOfTag("alpha"), 12);
    expect(s.coverage("alpha").uploaded).toBe(1);
    await s.prepareWork("beta", 3, async () => {
      expect(s.countWithoutVector("beta")).toBe(11);
      expect(s.coverage("beta")).toEqual({ chunks: 11, uploaded: 0, ratio: 0 });
    });
    await s.prepareWork("alpha", 3, async () => { throw new Error("unnecessary scan"); });
  } finally { s.close(); }
});

test("one scan per model, then only changed chunks, even after rollback or a write by another connection", () => {
  const path = file();
  const store = openHistoryStore(path);
  store.putSource(source("todo:1"), Array.from({ length: 64 }, (_, n) => ({ text: "note " + n })), 10);
  const db = new Database(path);
  try {
    const work = createHistoryWorkIndex(db);
    const read = db.transaction((tag: string) => work.refresh(tag));
    expect(read("alpha")).toBe("rebuilt");
    expect(read("alpha")).toBe(0);
    expect(read("beta")).toBe("rebuilt");
    const edit = db.query("UPDATE chunks SET text_hash = ? WHERE seq = 2");
    edit.run("changed");
    edit.run("changed again");
    expect(read("alpha")).toBe(1);
    expect(read("alpha")).toBe(0);
    expect(read("beta")).toBe(1);
    expect(() => db.transaction(() => {
      edit.run("rolled back");
      expect(read("alpha")).toBe(1);
      throw new Error("rollback");
    })()).toThrow("rollback");
    expect(read("alpha")).toBe(0);
    expect(read("beta")).toBe(0);
    store.putSource(source("todo:2"), [{ text: "outside" }], 20);
    expect(read("alpha")).toBe("rebuilt");
    expect(read("alpha")).toBe(0);
    expect(read("beta")).toBe("rebuilt");
  } finally { db.close(); store.close(); }
});

test("coverage and work match a fresh reader for sharing, filtering, retries, model retirement and external writes", () => {
  const path = file();
  const options = { keywordOnlyKinds: ["order"], embedPriority: ["todo", "thread"] };
  const s = openHistoryStore(path, options);
  const snapshot = (db: HistoryStore, tag: string) => ({
    texts: db.textsWithoutVector(tag, 20).map(row => row.text),
    count: db.countWithoutVector(tag),
    coverage: db.coverage(tag),
  });
  const check = () => {
    const fresh = openHistoryStore(path, options);
    try {
      for (const tag of ["alpha", "beta"]) expect(snapshot(s, tag)).toEqual(snapshot(fresh, tag));
    } finally { fresh.close(); }
  };
  try {
    const first = source("todo:1");
    const second = source("order:2", "order");
    const texts = [{ text: "shared" }, { text: "second" }];
    check();
    s.putSource(first, texts, 1);
    s.putSource(second, [{ text: "shared" }, { text: "ignored" }], 2);
    expect(snapshot(s, "alpha")).toEqual({ texts: ["shared", "second"], count: 2, coverage: { chunks: 2, uploaded: 0, ratio: 0 } });
    const shared = s.chunksOf(first.ref)[0]!;
    s.putVectors("alpha", [{ textHash: shared.textHash, vec: new Float32Array([1]) }]);
    expect(s.addMissingPoints("alpha", 1)).toBe(1);
    expect(s.addMissingPoints("alpha", 1)).toBe(0);
    const ids = s.pointIdsOfTag("alpha");
    s.markUploaded(ids, 3);
    expect(s.coverage("alpha").ratio).toBe(0.5);
    expect(s.countWithoutVector("alpha")).toBe(1);
    expect(s.countWithoutVector("beta")).toBe(2);
    check();
    s.putSource({ ...second, kind: "todo" }, [{ text: "shared" }, { text: "ignored" }], 4);
    expect(s.addMissingPoints("alpha", 2)).toBe(1);
    expect(s.coverage("alpha").ratio).toBe(0.25);
    check();
    s.unmarkPoints(ids);
    expect(s.coverage("alpha").uploaded).toBe(0);
    s.markUploaded(ids, 5);
    s.putSource(first, [{ text: "replacement" }], 6);
    expect(s.coverage("alpha").uploaded).toBe(0);
    check();
    expect(() => s.transaction(() => {
      s.removeSource(first.ref, 7);
      expect(s.coverage("alpha").chunks).toBe(2);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(s.coverage("alpha").chunks).toBe(3);
    check();
    const other = openHistoryStore(path, options);
    try { other.removeSource(second.ref, 8); } finally { other.close(); }
    expect(s.coverage("alpha").chunks).toBe(1);
    s.dropTag("alpha");
    check();
    expect(s.addMissingPoints("alpha", 2)).toBe(0);
  } finally { s.close(); }
});

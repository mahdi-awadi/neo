// A transaction that reads and then writes must hold the write lock from the start: a deferred one
// fails at once with "database is locked" when another connection commits in between.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { reconcile, type AttentionDraft } from "../src/engine/attention";

const draft: AttentionDraft = {
  project: "gold", folder: "/home/gold", source: "git", kind: "unpushed", key: "dev",
  title: "dev is 2 commits ahead of origin/dev", severity: "normal",
};

let dir: string;
let path: string;
let other: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "neo-write-lock-"));
  path = join(dir, "ledger.db");
});
afterEach(() => {
  other?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A second connection that never waits: its write either lands now or reports why not. */
function competitor(): () => string {
  other = new Database(path);
  other.run("PRAGMA busy_timeout = 0");
  other.run("CREATE TABLE IF NOT EXISTS competing (n INTEGER)");
  return () => {
    try { other.run("INSERT INTO competing VALUES (1)"); return "written"; }
    catch (e) { return (e as { code?: string }).code ?? String(e); }
  };
}

test("a read-then-write transaction holds the write lock from its start", () => {
  const l = openLedger(path);
  const [id] = reconcile(l, "git", "gold", [draft], 100).opened;
  const compete = competitor();
  let during = "";
  l.transaction(() => {
    l.attentionById(id!);
    during = compete();
    l.updateAttention(id!, { resolvedAt: 200 });
  });
  expect(l.attentionById(id!)?.resolvedAt).toBe(200);
  expect(during).toStartWith("SQLITE_BUSY");
  expect(compete()).toBe("written");
});

test("reconcile survives a competing write between its read and its update", () => {
  const l = openLedger(path);
  const [id] = reconcile(l, "git", "gold", [draft], 100).opened;
  const compete = competitor();
  const read = l.attentionRows;
  let during: string | undefined;
  l.attentionRows = (...args) => {
    const rows = read.apply(l, args);
    during ??= compete();
    return rows;
  };
  expect(reconcile(l, "git", "gold", [], 200).resolved).toEqual([id!]);
  expect(l.attentionById(id!)?.resolvedAt).toBe(200);
  expect(during).toStartWith("SQLITE_BUSY");
  expect(compete()).toBe("written");
});

test("a read-only handle's transaction reads while another connection holds the write lock", () => {
  const w = openLedger(path);
  const [id] = reconcile(w, "git", "gold", [draft], 100).opened;
  const ro = openLedger(path, { readonly: true, busyTimeoutMs: 0 });
  competitor();
  other.run("BEGIN IMMEDIATE");
  try {
    expect(ro.transaction(() => ro.attentionById(id!)?.title)).toBe(draft.title);
  } finally { other.run("ROLLBACK"); }
});

test("ledger.ts opens transactions only through writeTx, except the pure read workspaceFacts", () => {
  const source = readFileSync(join(import.meta.dir, "../src/engine/ledger.ts"), "utf8");
  const bare = [...source.matchAll(/\bdb\s*\.\s*transaction\s*\(/g)].map((m) => {
    const before = source.slice(0, m.index);
    return [...before.matchAll(/^\s*(?:const (\w+) = <|(\w+)\([^\n]*\) \{$)/gm)].map((h) => h[1] ?? h[2]).at(-1);
  });
  expect(bare).toEqual(["writeTx", "workspaceFacts"]);
});

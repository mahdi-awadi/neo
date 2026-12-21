// P4 Task 4.1 (ADR-0018, spec §7): one table, one reconcile for every producer.
import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { reconcile, reconcileAll, reconcileScan, raise, snooze, dismiss, listOpen, type AttentionDraft } from "../src/engine/attention";

const draft = (over: Partial<AttentionDraft> = {}): AttentionDraft => ({
  project: "gold",
  folder: "/home/gold",
  source: "git",
  kind: "unpushed",
  key: "dev",
  title: "dev is 2 commits ahead of origin/dev",
  severity: "normal",
  ...over,
});

test("a single alert looks up its full identity without reading the whole source", () => {
  const l = openLedger(":memory:");
  const d = draft({ source: "verify", kind: "todo_wait", key: "todo:10" });
  const others = [{ ...d, source: "git" as const }, { ...d, project: "other" },
    { ...d, kind: "acceptance" }, { ...d, key: "todo:1" }].map(x => raise(l, x, 100));
  const scan = spyOn(l, "attentionRows");
  try {
    const id = raise(l, d, 200);
    expect(others).not.toContain(id);
    expect(raise(l, { ...d, title: "second" }, 300)).toBe(id);
    l.updateAttention(id, { resolvedAt: 350 });
    expect(raise(l, { ...d, title: "third" }, 400)).toBe(id);
    expect(l.attentionById(id)).toMatchObject({ firstSeen: 200, lastSeen: 400, title: "third" });
    expect(l.attentionById(id)?.resolvedAt).toBeUndefined();
    expect(others.map(i => l.attentionById(i)?.lastSeen)).toEqual([100, 100, 100, 100]);
    expect(scan).not.toHaveBeenCalled();
  } finally { scan.mockRestore(); }
});

test("a new draft opens an item; the same draft again only moves last_seen", () => {
  const l = openLedger(":memory:");
  const a = reconcile(l, "git", "gold", [draft()], 100);
  expect(a.opened).toHaveLength(1);
  expect(a.resolved).toEqual([]);
  const b = reconcile(l, "git", "gold", [draft({ title: "dev is 3 commits ahead of origin/dev" })], 200);
  expect(b).toEqual({ opened: [], resolved: [] });
  const [row] = listOpen(l, { now: 200 });
  expect(row).toMatchObject({ id: a.opened[0], firstSeen: 100, lastSeen: 200, title: "dev is 3 commits ahead of origin/dev", source: "git", kind: "unpushed", key: "dev" });
});

test("a draft that is gone resolves its item; when it comes back the same row reopens", () => {
  const l = openLedger(":memory:");
  const [id] = reconcile(l, "git", "gold", [draft()], 100).opened;
  expect(reconcile(l, "git", "gold", [], 200)).toEqual({ opened: [], resolved: [id!] });
  expect(listOpen(l, { now: 200 })).toEqual([]);
  expect(reconcile(l, "git", "gold", [draft()], 300)).toEqual({ opened: [id!], resolved: [] });
  expect(listOpen(l, { now: 300 })[0]).toMatchObject({ id, firstSeen: 100, lastSeen: 300 });
});

test("'error' (the producer could not read) changes nothing", () => {
  const l = openLedger(":memory:");
  reconcile(l, "github", "gold", [draft({ source: "github", kind: "ci_failed", key: "main" })], 100);
  expect(reconcile(l, "github", "gold", "error", 200)).toEqual({ opened: [], resolved: [] });
  expect(listOpen(l, { now: 200 })).toHaveLength(1);
});

test("two producers for the same project never resolve each other's items", () => {
  const l = openLedger(":memory:");
  reconcile(l, "git", "gold", [draft()], 100);
  reconcile(l, "engine", "gold", [draft({ source: "engine", kind: "thread_failed", key: "m4" })], 100);
  expect(reconcile(l, "engine", "gold", [], 200).resolved).toHaveLength(1);
  expect(listOpen(l, { now: 200 }).map((r) => r.kind)).toEqual(["unpushed"]);
  // Another project's run of the same producer leaves gold alone.
  reconcile(l, "git", "waselni", [], 300);
  expect(listOpen(l, { now: 300 }).map((r) => r.project)).toEqual(["gold"]);
});

test("a snoozed item is hidden until its time; listOpen is severity first, then newest", () => {
  const l = openLedger(":memory:");
  const { opened } = reconcile(l, "engine", "gold", [
    draft({ source: "engine", kind: "thread_waiting", key: "m1", severity: "normal" }),
    draft({ source: "engine", kind: "approval_stuck", key: "a1", severity: "high" }),
    draft({ source: "engine", kind: "decision_stale", key: "d1", severity: "low" }),
  ], 100);
  expect(listOpen(l, { now: 100 }).map((r) => r.severity)).toEqual(["high", "normal", "low"]);
  snooze(l, opened[0]!, 500);
  expect(listOpen(l, { now: 400 }).map((r) => r.key)).toEqual(["a1", "d1"]);
  expect(listOpen(l, { now: 500 }).map((r) => r.key)).toEqual(["a1", "m1", "d1"]);
  expect(listOpen(l, { now: 500, project: "waselni" })).toEqual([]);
});

test("dismiss resolves by the operator: not reopened while the key stays, reopened after it goes and comes back", () => {
  const l = openLedger(":memory:");
  const [id] = reconcile(l, "git", "gold", [draft()], 100).opened;
  dismiss(l, id!, 150);
  expect(listOpen(l, { now: 150 })).toEqual([]);
  expect(reconcile(l, "git", "gold", [draft()], 200)).toEqual({ opened: [], resolved: [] });
  expect(listOpen(l, { now: 200 })).toEqual([]);
  reconcile(l, "git", "gold", [], 300); // the key disappeared
  expect(reconcile(l, "git", "gold", [draft()], 400)).toEqual({ opened: [id!], resolved: [] });
});

test("listOpen is bounded", () => {
  const l = openLedger(":memory:");
  reconcile(l, "git", "gold", Array.from({ length: 150 }, (_, i) => draft({ key: `b${i}` })), 100);
  expect(listOpen(l, { now: 100 })).toHaveLength(100);
  expect(listOpen(l, { now: 100, limit: 5 })).toHaveLength(5);
});

test("reconcileAll: one producer's drafts across projects; a project whose items all went away is resolved too", () => {
  const l = openLedger(":memory:");
  const a = reconcileAll(l, "engine", [draft({ source: "engine", kind: "queue_paused", key: "/home/gold" }), draft({ project: "acme", folder: "/home/acme", source: "engine", kind: "queue_paused", key: "/home/acme" })], 100);
  expect(a.opened).toHaveLength(2);
  const b = reconcileAll(l, "engine", [draft({ source: "engine", kind: "queue_paused", key: "/home/gold" })], 200);
  expect(b).toEqual({ opened: [], resolved: [a.opened[1]!] });
  // Another source's items in the same project are never touched.
  reconcile(l, "git", "acme", [draft({ project: "acme", folder: "/home/acme" })], 200);
  expect(reconcileAll(l, "engine", [], 300).resolved).toEqual([a.opened[0]!]);
  expect(listOpen(l, { now: 300 }).map((r) => r.source)).toEqual(["git"]);
  expect(reconcileAll(l, "engine", "error", 400)).toEqual({ opened: [], resolved: [] });
});

test("the engine publishes a single set of refreshed projects and rolls back only a broken project", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-attention-"));
  const path = join(dir, "ledger.db");
  const l = openLedger(path);
  const reader = new Database(path, { readonly: true });
  try {
    const refreshed = reader.query("SELECT COUNT(*) FROM attention_items WHERE last_seen = 200");
    const visible: unknown[] = [];
    const drafts = ["one", "two", "three", "four"].map(project => draft({ project, source: "engine" }));
    reconcileAll(l, "engine", drafts, 100);
    const update = l.updateAttention;
    const badId = l.attentionRows("two", "engine")[0]!.id;
    l.updateAttention = (id, fields) => {
      update(id, fields);
      visible.push(refreshed.values()[0]?.[0]);
      if (id === badId) throw new Error("project refresh failed");
    };
    expect(reconcileAll(l, "engine", drafts, 200)).toEqual({ opened: [], resolved: [] });
    expect(visible).toEqual([0, 0, 0, 0]);
    expect(refreshed.values()[0]?.[0]).toBe(3);
    expect(l.attentionRows("two", "engine")[0]!.lastSeen).toBe(100);
    expect(l.attentionRows("four", "engine")[0]!.lastSeen).toBe(200);
  } finally { reader.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a producer never returns open IDs from a failed outer commit", () => {
  const l = openLedger(":memory:");
  const transaction = l.transaction;
  const drafts = ["one", "two"].map(project => draft({ project, source: "engine" }));
  let outer = true;
  l.transaction = fn => {
    if (!outer) return transaction(fn);
    outer = false;
    return transaction(() => { fn(); throw new Error("commit failure"); });
  };
  expect(() => reconcileAll(l, "engine", drafts, 100)).toThrow("commit failure");
  expect(l.attentionProjects("engine")).toEqual([]);
});

test("two sources may report the same kind and key for one project — each owns its own row", () => {
  const l = openLedger(":memory:");
  reconcile(l, "git", "gold", [draft({ kind: "dirty", key: "/home/gold" })], 100);
  expect(() => reconcile(l, "engine", "gold", [draft({ source: "engine", kind: "dirty", key: "/home/gold" })], 100)).not.toThrow();
  expect(listOpen(l, { now: 100 }).map((r) => r.source).sort()).toEqual(["engine", "git"]);
});

test("reconcileAll prunes resolved rows older than keepResolvedMs; dismissed and open rows stay", () => {
  const l = openLedger(":memory:");
  const [a, b] = reconcileAll(l, "engine", [draft({ source: "engine", key: "a" }), draft({ source: "engine", key: "b" })], 100).opened;
  dismiss(l, b!, 150);
  reconcileAll(l, "engine", [draft({ source: "engine", key: "b" })], 200); // a resolves at 200
  reconcileAll(l, "engine", [draft({ source: "engine", key: "b" })], 10_000, { keepResolvedMs: 1_000 });
  expect(l.attentionById(a!)).toBeUndefined();
  expect(l.attentionById(b!)?.dismissed).toBe(true);
});

test("raise opens or refreshes ONE item and never resolves the source's others; a resolved one reopens, a dismissed one stays closed", () => {
  const l = openLedger(":memory:");
  const [other] = reconcile(l, "git", "gold", [draft({ key: "dev" })], 100).opened;
  const id = raise(l, draft({ kind: "dirty", key: "/home/gold", severity: "high", title: "3 uncommitted files" }), 200);
  expect(raise(l, draft({ kind: "dirty", key: "/home/gold", severity: "high", title: "4 uncommitted files" }), 300)).toBe(id);
  expect(listOpen(l, { now: 300 }).map((r) => [r.id, r.title])).toEqual([[id, "4 uncommitted files"], [other, "dev is 2 commits ahead of origin/dev"]]);
  reconcile(l, "git", "gold", [draft({ key: "dev" })], 400); // the git scan no longer sees it: resolved
  expect(raise(l, draft({ kind: "dirty", key: "/home/gold", severity: "high", title: "again" }), 500)).toBe(id);
  expect(l.attentionById(id)?.resolvedAt).toBeUndefined();
  dismiss(l, id, 600);
  raise(l, draft({ kind: "dirty", key: "/home/gold", severity: "high", title: "again" }), 700);
  expect(l.attentionById(id)?.resolvedAt).toBe(600);
});

test("raise with reopenOnChange: a dismissed item comes back when its facts changed, and only then (final review 17)", () => {
  const l = openLedger(":memory:");
  const d = (local: string) => draft({ source: "loop", kind: "pr_diverged", key: "link:1", severity: "normal", title: "diverged", facts: { pr: 12, local, remote: "r1" } });
  const id = raise(l, d("aaa"), 100, { reopenOnChange: true });
  dismiss(l, id, 200);
  raise(l, d("aaa"), 300, { reopenOnChange: true }); // the same finding: the dismissal holds
  expect(l.attentionById(id)).toMatchObject({ resolvedAt: 200, dismissed: true });
  expect(raise(l, d("bbb"), 400, { reopenOnChange: true })).toBe(id); // a new finding: raised again
  expect(l.attentionById(id)).toMatchObject({ dismissed: false });
  expect(l.attentionById(id)?.resolvedAt).toBeUndefined();
  expect(l.attentionById(id)?.facts).toMatchObject({ local: "bbb" });
  dismiss(l, id, 500);
  raise(l, d("ccc"), 600); // without the option a dismissed item stays closed, as before
  expect(l.attentionById(id)?.resolvedAt).toBe(500);
});

test("reconcileScan: a kind whose read failed keeps its live rows; the kinds that were read reconcile", () => {
  const l = openLedger(":memory:");
  reconcile(l, "github", "gold", [draft({ source: "github", kind: "pr_open", key: "12" }), draft({ source: "github", kind: "dependabot", key: "3" })], 100);
  const r = reconcileScan(l, "github", "gold", [], new Set(["dependabot"]), 200);
  expect(r.resolved).toHaveLength(1); // pr_open #12 is gone; dependabot could not be read
  expect(listOpen(l, { now: 200 }).map((x) => x.kind)).toEqual(["dependabot"]);
});

test("meta: one small JSON value per key", () => {
  const l = openLedger(":memory:");
  expect(l.getMeta("gh:gold")).toBeUndefined();
  l.setMeta("gh:gold", { lastGoodAt: 5, counts: { pr_open: 2 } }, 10);
  expect(l.getMeta("gh:gold")).toEqual({ value: { lastGoodAt: 5, counts: { pr_open: 2 } }, updatedAt: 10 });
});

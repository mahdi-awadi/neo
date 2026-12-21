import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DISPATCHER_INBOX_KEEP, EVENTS_PRUNE_INTERVAL, TODOS_KEEP, openLedger, type Ledger } from "../src/engine/ledger";
import { createMessageRoutes } from "../src/engine/message-routes";

const target = { sessionId: "s", project: "p", folder: "/p" };

function fixture(check: (ledger: Ledger, db: Database) => void, busyTimeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), "neo-retention-"));
  const path = join(dir, "ledger.db");
  const ledger = openLedger(path, { routeKeep: 2, busyTimeoutMs });
  const db = new Database(path);
  try { check(ledger, db); }
  finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a heartbeat with no expired attention items does not compete for the SQLite writer", () => {
  fixture((ledger, db) => {
    const draft = { project: "p", folder: "/p", source: "note" as const, kind: "k", title: "t", severity: "normal" as const };
    const id = ledger.insertAttention({ ...draft, key: "recent" }, 5);
    ledger.updateAttention(id, { resolvedAt: 10 });
    const dismissed = ledger.insertAttention({ ...draft, key: "dismissed" }, 1);
    ledger.updateAttention(dismissed, { resolvedAt: 2, dismissed: true });
    db.run("BEGIN IMMEDIATE");
    try {
      ledger.pruneAttention("note", 10);
      ledger.pruneAttention("engine", 11);
      expect(() => ledger.pruneAttention("note", 11)).toThrow(/locked|busy/i);
    } finally { db.run("ROLLBACK"); }
    ledger.pruneAttention("note", 11);
    expect(ledger.attentionById(id)).toBeUndefined();
    expect(ledger.attentionById(dismissed)).toBeDefined();
  }, 1);
});

test("history pruning skips the write when all rows fit, even with holes in the feed", () => {
  fixture((ledger, db) => {
    for (let i = 1; i <= 5; i++)
      ledger.recordOrder({ id: String(i), source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: i });
    db.run("DELETE FROM history_feed WHERE id = 2");
    db.run("BEGIN IMMEDIATE");
    try {
      expect(ledger.pruneHistoryFeed(200_000)).toBe(0);
      expect(ledger.pruneHistoryFeed(4)).toBe(0);
      expect(() => ledger.pruneHistoryFeed(3)).toThrow(/locked|busy/i);
    } finally { db.run("ROLLBACK"); }
    expect(ledger.pruneHistoryFeed(3)).toBe(1);
    expect(ledger.historyFeed(0, 10).map(r => r.key)).toEqual(["3", "4", "5"]);
  }, 1);
});

test("the route and its eviction commit together, including a binding in another chat", () => {
  fixture((ledger, db) => {
    const id = ledger.insertMessage({ chatId: 7, content: "x", role: "assistant", at: 1 });
    const routes = createMessageRoutes({ ledger });
    routes.remember(1, 1, target);
    routes.remember(1, 2, target);
    db.run("CREATE TRIGGER blocked BEFORE DELETE ON message_routes BEGIN SELECT RAISE(ABORT,'held'); END");
    expect(() => routes.remember(1, 3, target)).toThrow("held");
    expect(ledger.routeFor(1, 3)).toBeUndefined();
    expect(routes.lookup(1, 3)).toBeUndefined();
    expect(() => ledger.setChannelMsg(id, 1, 4)).toThrow("held");
    expect(db.query("SELECT message_id FROM message_routes ORDER BY message_id").values()).toEqual([[1], [2]]);
    db.run("DROP TRIGGER blocked");
    ledger.setChannelMsg(id, 1, 4);
    expect(db.query("SELECT message_id FROM message_routes ORDER BY message_id").values()).toEqual([[2], [4]]);
  });
});

test("eviction uses time before insertion order, including ties and out-of-order writes", () => {
  fixture((ledger, db) => {
    for (let i = 1; i <= 5; i++) {
      db.query("INSERT INTO message_routes (chat_id,message_id,session_id,folder,project,at) VALUES (1,?,'s','/p','p',?)")
        .run(i, i === 1 || i === 2 ? 99 : i);
    }
    ledger.rememberRoute(1, 6, target);
    expect(db.query("SELECT message_id FROM message_routes ORDER BY message_id").values()).toEqual([[2], [6]]);
    ledger.rememberRoute(1, 2, { ...target, sessionId: "new" });
    expect(ledger.routeFor(1, 2)?.sessionId).toBe("new");
    expect(ledger.routeFor(1, 6)).toBeDefined();
  });
  const ledger = openLedger(":memory:", { eventsKeep: 2 });
  for (let i = 0; i < EVENTS_PRUNE_INTERVAL; i++) ledger.recordEvent("e" + i, { at: i < 3 ? 9 : 1 });
  expect(ledger.listEvents().map(e => e.kind)).toEqual(["e2", "e1"]);
});

test("a delivery cannot leave a partial enqueue, or evict any pending report", () => {
  fixture((ledger, db) => {
    const first = ledger.queueDispatcherReport("p", "pending");
    ledger.transaction(() => {
      for (let i = 0; i <= DISPATCHER_INBOX_KEEP; i++) {
        const id = ledger.queueDispatcherReport("p", "done");
        ledger.setDispatcherReportsDelivered([id], 100);
      }
    });
    db.run("CREATE TRIGGER blocked BEFORE DELETE ON dispatcher_inbox BEGIN SELECT RAISE(ABORT,'held'); END");
    expect(() => ledger.queueDispatcherReport("p", "again")).toThrow("held");
    expect(ledger.pendingDispatcherReports().map(r => r.id)).toEqual([first]);
    db.run("DROP TRIGGER blocked");
    const last = ledger.queueDispatcherReport("p", "again");
    expect(ledger.pendingDispatcherReports().map(r => r.id)).toEqual([first, last]);
    expect(db.query("SELECT count(*),min(id) FROM dispatcher_inbox WHERE delivered_at IS NOT NULL").values())
      .toEqual([[DISPATCHER_INBOX_KEEP, first + 2]]);
  });
});

test("zero and unbounded retention preserve SQLite's existing limits", () => {
  for (const keep of [0, -1]) {
    const ledger = openLedger(":memory:", { routeKeep: keep, eventsKeep: keep });
    ledger.rememberRoute(1, 1, target);
    expect(!!ledger.routeFor(1, 1)).toBe(keep < 0);
    for (let i = 0; i < EVENTS_PRUNE_INTERVAL; i++) ledger.recordEvent("tick", { at: i });
    expect(ledger.listEvents({ limit: EVENTS_PRUNE_INTERVAL })).toHaveLength(keep < 0 ? EVENTS_PRUNE_INTERVAL : 0);
  }
});

test("terminal status alone requires no workspace ownership lookup, and excludes failed rows from retention", () => {
  const ledger = openLedger(":memory:");
  const todo = { project: "p", folder: "/p", brief: "x", workClass: "background" as const, createdBy: "operator" as const };
  const failed = ledger.addTodo(todo).id;
  const ids = Array.from({ length: TODOS_KEEP + 1 }, () => ledger.addTodo(todo).id);
  let probes = 0;
  const probe = ledger.mainWorkspaceForTodo;
  ledger.mainWorkspaceForTodo = id => { probes++; return probe(id); };
  ledger.updateTodo(failed, { status: "failed" });
  for (const id of ids.slice(0, -1)) ledger.updateTodo(id, { status: id % 2 ? "done" : "cancelled" });
  expect(ledger.todoById(ids[0])).toBeDefined();
  ledger.updateTodo(ids.at(-1)!, { status: "cancelled" });
  expect(ledger.todoById(ids[0])).toBeUndefined();
  expect(ledger.todoById(ids[1])).toBeDefined();
  expect(ledger.todoById(failed)?.status).toBe("failed");
  expect(probes).toBe(0);
});

function seedClosed(db: Database, count: number) {
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
    INSERT INTO project_todos(project,folder,brief,work_class,created_by,created_at,status,position)
    SELECT 'p','/p','older','background','operator',i,CASE WHEN i%2 THEN 'done' ELSE 'cancelled' END,i FROM seq`, [count]);
}

test("closing older tasks rolls back their status, retention and metadata together", () => {
  fixture((ledger, db) => {
    const todo = { project: "p", folder: "/p", brief: "x", workClass: "background" as const,
      createdBy: "operator" as const, cause: { msgId: 1, threadId: 1 } };
    const oldest = ledger.addTodo(todo, 1).id;
    ledger.updateTodo(oldest, { status: "done" });
    const key = `queue-timing:v1:${oldest}`;
    ledger.setMeta(key, "retained", 1);
    seedClosed(db, TODOS_KEEP - 1);
    const failed = ledger.addTodo(todo, 2).id;
    ledger.updateTodo(failed, { status: "failed", endedAt: 3 });
    const successor = ledger.addTodo(todo, 4).id;
    db.run(`CREATE TRIGGER stop_cleanup BEFORE DELETE ON meta WHEN OLD.key LIKE 'queue-timing:%'
      BEGIN SELECT RAISE(ABORT,'interrupted metadata cleanup'); END`);
    const settle = () => ledger.closeSupersededTodos(1, "/p", successor, 5);
    expect(settle).toThrow(/interrupted metadata cleanup/);
    expect(ledger.todoById(failed)?.status).toBe("failed");
    expect(ledger.todoById(oldest)?.status).toBe("done");
    expect(ledger.getMeta(key)?.value).toBe("retained");
    db.run("DROP TRIGGER stop_cleanup");
    expect(settle()).toEqual([failed]);
    expect(ledger.todoById(failed)?.status).toBe("done");
    expect(ledger.todoById(oldest)).toBeUndefined();
    expect(ledger.getMeta(key)).toBeUndefined();
  });
});

for (const excess of [1, TODOS_KEEP, TODOS_KEEP + 1, 3 * TODOS_KEEP]) {
  test(`retention keeps exactly the newest terminal rows with ${excess} excess, even with holes`, () => {
    fixture((ledger, db) => {
      seedClosed(db, TODOS_KEEP + excess + 2);
      db.run("DELETE FROM project_todos WHERE id=2");
      db.run("UPDATE project_todos SET status='failed' WHERE id=3");
      const last = TODOS_KEEP + excess + 2;
      ledger.updateTodo(last, { status: "done" });
      expect(ledger.todoById(3)?.status).toBe("failed");
      const rows = db.query("SELECT id FROM project_todos WHERE status IN ('done','cancelled') ORDER BY id").values();
      expect(rows).toEqual(Array.from({ length: TODOS_KEEP }, (_, i) => [last - TODOS_KEEP + i + 1]));
    });
  });
}

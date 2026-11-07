// W3 T14 (spec §11, M.1): PR metrics over a fixture ledger, with hand-computed values.
import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { prMetrics } from "../src/engine/pr-metrics";

const H = 3_600_000;
const D = 86_400_000;
const SINCE = Date.UTC(2026, 10, 1);
const UNTIL = SINCE + 14 * D; // two weeks

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** A real ledger file (real migrations) and a second handle on it, filled with hand-picked rows. */
function prFixture() {
  const dir = mkdtempSync(join(tmpdir(), "prm-"));
  dirs.push(dir);
  const path = join(dir, "l.db");
  const ledger = openLedger(path);
  const db = new Database(path);
  const link = (id: number, o: { origin?: string; state: string; mergedAt?: number; rounds?: number; todoId?: number; orderId?: string }) =>
    db.query(
      `INSERT INTO pr_links (id, repo, number, project, folder, origin, title, url, head_branch, base_branch, todo_id, order_id, state, rounds, created_at, updated_at, merged_at)
       VALUES (?, 'o/r', ?, 'p', '/f', ?, 't', 'u', 'h', 'main', ?, ?, ?, ?, 1, 1, ?)`,
    ).run(id, id, o.origin ?? "agent", o.todoId ?? null, o.orderId ?? null, o.state, o.rounds ?? 0, o.mergedAt ?? null);
  const todo = (o: { linkId?: number; round?: number; status: string; endedAt: number }) => {
    const t = ledger.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "background", createdBy: "operator" }, 1);
    db.query(`UPDATE project_todos SET status = ?, ended_at = ?, pr_link_id = ?, pr_round = ? WHERE id = ?`).run(o.status, o.endedAt, o.linkId ?? null, o.round ?? null, t.id);
    return t.id;
  };
  const order = (id: string, todoId: number) => {
    ledger.recordOrder({ id, source: "neo", folder: "/f", task: "t", chatId: 1, createdAt: 1 });
    db.query(`UPDATE orders SET todo_id = ? WHERE id = ?`).run(todoId, id);
  };
  const attention = (key: string, o: { grouped?: boolean; firstSeen: number; resolved?: boolean }) =>
    db.query(
      `INSERT INTO attention_items (project, folder, source, kind, key, title, severity, first_seen, last_seen, resolved_at, facts)
       VALUES ('p', '/f', 'github', 'pr_open', ?, 't', 'normal', ?, ?, ?, ?)`,
    ).run(key, o.firstSeen, o.firstSeen, o.resolved ? o.firstSeen + 1 : null, JSON.stringify(o.grouped ? { pr: 1, grouped: 1 } : { pr: 1 }));
  return { ledger, db, link, todo, order, attention };
}

test("M.1: prMetrics gives the hand-computed numbers", () => {
  const f = prFixture();
  // L1: merged day 3 12:00; origin todo ended 07:00, a round todo ended 09:00 (the newest done before the merge) → 3 h.
  const t1 = f.todo({ status: "done", endedAt: SINCE + 2 * D + 7 * H });
  f.link(1, { state: "merged", mergedAt: SINCE + 2 * D + 12 * H, rounds: 2, todoId: t1 });
  f.todo({ linkId: 1, round: 1, status: "done", endedAt: SINCE + 2 * D + 9 * H });
  f.todo({ linkId: 1, round: 2, status: "done", endedAt: SINCE + 2 * D + 13 * H }); // after the merge: not "ready"
  f.order("o1", t1);
  f.db.query(`INSERT INTO decisions (id, kind, order_id, question, status, created_at) VALUES ('d1','decision','o1','q','open',?)`).run(SINCE + 2 * D);
  f.db.query(`INSERT INTO decisions (id, kind, order_id, question, status, created_at) VALUES ('a1','alert','o1','q','open',?)`).run(SINCE + 2 * D); // an alert is not an intervention
  f.ledger.recordEvent("approval_timeout", { orderId: "o1", at: SINCE + 2 * D });
  // L2: merged day 5 10:00, ready 04:00 → 6 h; no rounds, no decisions.
  const t2 = f.todo({ status: "done", endedAt: SINCE + 4 * D + 4 * H });
  f.link(2, { state: "merged", mergedAt: SINCE + 4 * D + 10 * H, rounds: 0, todoId: t2 });
  // L3: merged day 6, no todo: no ready time (left out and counted), 1 round.
  f.link(3, { state: "merged", mergedAt: SINCE + 5 * D, rounds: 1 });
  // Not counted: adopted, merged before the window, still open.
  f.link(4, { origin: "adopted", state: "merged", mergedAt: SINCE + 3 * D, rounds: 5 });
  f.link(5, { state: "merged", mergedAt: SINCE - D, rounds: 5 });
  f.link(6, { state: "open", rounds: 5 });
  // Dependency PRs open: ages 10, 2, 6 days at UNTIL.
  f.attention("a", { grouped: true, firstSeen: UNTIL - 10 * D });
  f.attention("b", { grouped: true, firstSeen: UNTIL - 2 * D });
  f.attention("c", { grouped: true, firstSeen: UNTIL - 6 * D });
  f.attention("d", { grouped: true, firstSeen: UNTIL - 9 * D, resolved: true });
  f.attention("e", { firstSeen: UNTIL - 20 * D });

  const m = prMetrics(f.db, SINCE, UNTIL);
  expect(m).toEqual({
    available: true,
    mergedAgentPrsPerWeek: 1.5, // 3 merged over 2 weeks
    medianHoursReadyToMerge: 4.5, // L1 3 h, L2 6 h
    mergedWithoutReady: 1,
    interventionsPerPr: 5 / 3, // L1: 2 rounds + 1 decision + 1 timeout = 4; L2 0; L3 1
    roundsPerPr: 1, // (2 + 0 + 1) / 3
    depOpen: 3,
    depMedianAgeDays: 6,
    depOldestDays: 10,
  });
});

test("an empty window gives zeros and no ratios", () => {
  const f = prFixture();
  expect(prMetrics(f.db, SINCE, UNTIL)).toEqual({ available: true, mergedAgentPrsPerWeek: 0, mergedWithoutReady: 0, depOpen: 0 });
});

test("a ledger below v21 (no pr_links) reports zeros and never throws", () => {
  const db = new Database(":memory:");
  expect(prMetrics(db, SINCE, UNTIL)).toEqual({ available: false, mergedAgentPrsPerWeek: 0, mergedWithoutReady: 0, depOpen: 0 });
});

// WCCA W3 T20: the Ledger accessor is a plain wrapper of prMetrics over its own handle (the /usage reader).
import { openLedger as openLedgerForMetrics } from "../src/engine/ledger";
test("Ledger.prMetrics wraps prMetrics: a merged agent PR counts per week", () => {
  const led = openLedgerForMetrics(":memory:");
  const link = led.upsertPrLink({ repo: "o/r", number: 1, project: "p", folder: "/p", origin: "agent", title: "t", url: "u", headBranch: "b", baseBranch: "main" }, 1);
  led.updatePrLink(link.id, { state: "merged", mergedAt: 5 * 86_400_000, rounds: 2 }, 5 * 86_400_000);
  const m = led.prMetrics(0, 7 * 86_400_000);
  expect(m.available).toBe(true);
  expect(m.mergedAgentPrsPerWeek).toBeCloseTo(1, 5);
  expect(m.roundsPerPr).toBe(2);
  expect(led.prMetrics(6 * 86_400_000, 7 * 86_400_000).mergedAgentPrsPerWeek).toBe(0);
});

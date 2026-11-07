/**
 * PR metrics (ADR-0097, spec §11): merged agent PRs per week, hours from ready to merge, interventions and
 * rounds per PR, and the open dependency PRs' age. Read-only queries over a SQLite handle, so the snapshot
 * tool can pass its `readonly: true` handle. A ledger older than v21 (no `pr_links`) reports zeros with
 * `available: false`; nothing here throws for a missing table.
 */
import type { Database } from "bun:sqlite";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface PrMetrics {
  /** false: the ledger has no `pr_links` table (below v21). */
  available: boolean;
  mergedAgentPrsPerWeek: number;
  /** Median hours from ready to merge, over the merged links that have a ready time. */
  medianHoursReadyToMerge?: number;
  /** Merged links with no ready time: left out of the median. */
  mergedWithoutReady: number;
  /** (rounds + decisions + approval timeouts of the link's orders) per merged link. */
  interventionsPerPr?: number;
  roundsPerPr?: number;
  /** Open dependency PRs (rows with `grouped: 1`), and their age in days since the engine first saw them. */
  depOpen: number;
  depMedianAgeDays?: number;
  depOldestDays?: number;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const hasTable = (db: Database, name: string): boolean =>
  db.query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== null;

interface LinkRow { id: number; merged_at: number; rounds: number; todo_id: number | null; order_id: string | null }

export function prMetrics(db: Database, since: number, until: number): PrMetrics {
  const none: PrMetrics = { available: false, mergedAgentPrsPerWeek: 0, mergedWithoutReady: 0, depOpen: 0 };
  if (!hasTable(db, "pr_links")) return none;
  const out: PrMetrics = { available: true, mergedAgentPrsPerWeek: 0, mergedWithoutReady: 0, depOpen: 0 };

  const links = db
    .query(`SELECT id, merged_at, rounds, todo_id, order_id FROM pr_links WHERE origin = 'agent' AND state = 'merged' AND merged_at >= ? AND merged_at <= ?`)
    .all(since, until) as LinkRow[];
  const weeks = Math.max((until - since) / (7 * DAY_MS), Number.EPSILON);
  out.mergedAgentPrsPerWeek = links.length / weeks;

  if (links.length) {
    const readyHours: number[] = [];
    let interventions = 0;
    let rounds = 0;
    for (const l of links) {
      rounds += l.rounds;
      const todos = (
        db.query(`SELECT id FROM project_todos WHERE pr_link_id = ?1 OR id = ?2`).all(l.id, l.todo_id) as Array<{ id: number }>
      ).map((t) => t.id);
      const ready = db
        .query(`SELECT max(ended_at) AS at FROM project_todos WHERE (pr_link_id = ?1 OR id = ?2) AND status = 'done' AND ended_at IS NOT NULL AND ended_at <= ?3`)
        .get(l.id, l.todo_id, l.merged_at) as { at: number | null } | null;
      if (ready?.at != null) readyHours.push((l.merged_at - ready.at) / HOUR_MS);
      else out.mergedWithoutReady++;
      const orders = new Set<string>(l.order_id ? [l.order_id] : []);
      if (todos.length) {
        const marks = todos.map(() => "?").join(",");
        for (const o of db.query(`SELECT id FROM orders WHERE todo_id IN (${marks})`).all(...todos) as Array<{ id: string }>) orders.add(o.id);
      }
      let extra = 0;
      if (orders.size) {
        const ids = [...orders];
        const marks = ids.map(() => "?").join(",");
        extra += (db.query(`SELECT count(*) AS n FROM decisions WHERE kind = 'decision' AND order_id IN (${marks})`).get(...ids) as { n: number }).n;
        extra += (db.query(`SELECT count(*) AS n FROM events WHERE kind = 'approval_timeout' AND order_id IN (${marks})`).get(...ids) as { n: number }).n;
      }
      interventions += l.rounds + extra;
    }
    if (readyHours.length) out.medianHoursReadyToMerge = median(readyHours);
    out.interventionsPerPr = interventions / links.length;
    out.roundsPerPr = rounds / links.length;
  }

  const ages = (
    db
      .query(`SELECT first_seen FROM attention_items WHERE source = 'github' AND kind = 'pr_open' AND resolved_at IS NULL AND json_extract(facts, '$.grouped') = 1`)
      .all() as Array<{ first_seen: number }>
  ).map((r) => Math.max(0, (until - r.first_seen) / DAY_MS));
  out.depOpen = ages.length;
  if (ages.length) {
    out.depMedianAgeDays = median(ages);
    out.depOldestDays = Math.max(...ages);
  }
  return out;
}

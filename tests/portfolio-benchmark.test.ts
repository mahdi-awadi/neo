import { expect, test } from "bun:test";
import { fixture, percentiles, score, compare, type Event } from "../tools/bench/portfolio/trace";
import { exercise } from "../tools/bench/portfolio/worker";

test("portfolio fixtures are reproducible, skewed and cover every project", () => {
  const rows = fixture(10, 3);
  expect(rows).toEqual(fixture(10, 3));
  expect(rows).not.toEqual(fixture(10, 4));
  expect(rows.length).toBeGreaterThanOrEqual(100);
  expect(new Set(rows.map(r => r.project)).size).toBe(10);
  expect(rows.filter(r => r.project === "P01").length).toBeGreaterThanOrEqual(40);
  expect(rows.filter(r => r.approval)).toHaveLength(1);
});

test("measure actual ready-to-start separately from backlog, approval and worker time", () => {
  const rows: Event[] = [
    { id: 1, project: "P01", released: 0, starts: [3], done: 40 },
    { id: 2, project: "P01", released: 0, starts: [47], done: 120 },
    { id: 3, project: "P02", released: 700, starts: [705], done: 750 },
  ];
  const facts = score(rows);
  expect(facts.readyMs).toEqual({ p50: 5, p90: 7, p99: 7 });
  expect(facts.backlogMs.p90).toBe(47);
  expect(facts.approvalMs).toBe(700);
  expect(facts.missing).toBe(0);
  expect(percentiles([9, 4, 7, 3, 6, 10, 8, 2, 1, 5])).toEqual({ p50: 5, p90: 9, p99: 10 });
  expect(compare(facts, facts)).toEqual({ ratio: 1, pass: true });
  expect(compare(facts, score([{ ...rows[0]!, starts: [8] }])).pass).toBe(false);
  expect(compare(facts, score([{ ...rows[0]!, starts: [0] }])).ratio).toBeNull();
});

test("missing or repeated work and starvation cannot pass on a good percentile", () => {
  const facts = score([
    { id: 1, project: "P01", released: 0, starts: [1, 2], done: 5 },
    { id: 2, project: "P01", released: 0, starts: [6] },
    { id: 3, project: "P02", released: 0, starts: [] },
    { id: 4, project: "P03", released: 0, starts: [10], done: 12 },
  ]);
  expect(facts).toMatchObject({ duplicates: 1, missing: 2, unstarted: 1, starved: ["P02", "P03"] });
  expect(compare(facts, facts).pass).toBe(false);
});

test.each(["git", "folder"] as const)("real queue drains the %s fixture and never double-starts with fake workers", async mode => {
  const run = await exercise(fixture(3, 42, 15), mode);
  expect(run.admitted).toBe(15);
  expect(run.cleanLocalRepos).toBe(mode === "git" ? 3 : 0);
  expect(run.mode).toBe(mode);
  expect(run.events).toHaveLength(15);
  expect(score(run.events)).toMatchObject({ duplicates: 0, missing: 0, unstarted: 0, starved: [] });
  const held = run.events.find(row => row.released > 0)!;
  expect(run.events.filter(row => row.done! <= held.released).length).toBeGreaterThanOrEqual(7);
  expect(held.starts[0]).toBeGreaterThanOrEqual(held.released);
  expect(run.peakWorkers).toBe(3);
}, 60_000);

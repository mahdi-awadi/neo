import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finopsDashboard } from "../src/engine/finops-dashboard";
import { openLedger } from "../src/engine/ledger";
import type { PlannerConfirmedFact, PlannerScope } from "../src/engine/planner-types";
import { portfolioScope } from "../src/engine/workspace-portfolio";
import { EMPTY_GRAPH } from "../src/engine/project-graph";
const at = Date.UTC(2026, 8, 1, 12);
const since = Date.UTC(2026, 7, 1);
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-finops-test-"));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const ledger = openLedger(":memory:");
  cleanup.push(() => ledger.close?.());
  const byName = new Map<string, string>();
  for (const project of ["alpha", "beta"]) {
    const folder = join(root, project);
    mkdirSync(folder);
    expect(Bun.spawnSync(["git", "init", "-q", folder]).exitCode).toBe(0);
    byName.set(project, folder);
  }
  const scope = (project: string) => ({
    kind: "project" as const, environment: "dev" as const, project, stamp: portfolioScope(project, byName.get(project)!)!.stamp,
  });
  const sources = { graph: EMPTY_GRAPH, ambiguous: new Set<string>(), byName, selected: [], total: 0 };
  return { ledger, root, byName, scope, sources };
}

function fact(scope: PlannerScope, id: string, patch: Partial<PlannerConfirmedFact> = {}): PlannerConfirmedFact {
  return { scope, id, revision: 1, kind: "infrastructure-cost", money: { currency: "USD", minor: 500, exponent: 2 },
    sourceId: "source", sourceLine: id, observed: "2026-08-22", effective: "2026-08-01",
    digest: "a".repeat(64), confirmedAt: at - 1, ...patch };
}

test("scoped portfolio preserves money category, exact period, explicit zero, unknown time and real backlog age", () => {
  const f = fixture();
  const scope = f.scope("alpha"), beta = f.scope("beta");
  const folder = f.byName.get("alpha")!;
  f.ledger.addTodo({ project: "alpha", folder, brief: "canary", workClass: "background", createdBy: "operator" }, at - 8000);
  f.ledger.addTodo({ project: "alpha", folder, brief: "canary", workClass: "background", createdBy: "operator" }, at - 5000);
  const input = {
    ledger: f.ledger, sources: { ...f.sources, work: f.ledger.workspaceTasks() },
    workRoot: f.root, now: at, facts: { since, partial: false, money: [
      fact(scope, "a"), fact(scope, "b", { money: { currency: "USD", minor: 0, exponent: 2 }, kind: "realized-revenue" }),
      fact(scope, "c", { money: { currency: "KWD", minor: 500, exponent: 3 } }),
      fact(scope, "d", { period: { start: "2026-08-01", end: "2026-09-01" } }),
      fact({ ...scope, stamp: "b".repeat(64) }, "e"),
      fact({ kind: "company" }, "f"),
    ], intervals: [
      { id: "elapsed", start: at - 3600000, end: at - 1800000, scope, sourceId: "operator-1" },
      { id: "old", start: since - 60000, end: since, scope, sourceId: "operator-2" },
    ] },
  };
  const out = finopsDashboard(input);
  expect(out.rows).toHaveLength(2);
  expect(out.company.money.map(row => row.facts)).toEqual([["f"]]);
  const a = out.rows.find(row => row.stamp === scope.stamp)!;
  const b = out.rows.find(row => row.stamp === beta.stamp)!;
  expect(a.money).toHaveLength(4);
  expect(a.money.find(row => row.kind === "realized-revenue")?.money.minor).toBe(0);
  expect(a.activeMs).toBe(1800000);
  expect(a.backlog).toEqual({ count: 2, oldestMs: 8000 });
  expect(b.backlog).toEqual({ count: 0, oldestMs: null });
  expect(b.activeMs).toBeNull();
  expect(b.incidents).toBeNull();
  expect(b.money).toEqual([]);
  expect(JSON.stringify(out)).not.toContain("canary");
});

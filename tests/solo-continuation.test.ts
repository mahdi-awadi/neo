import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { isDue } from "../src/engine/trigger";
import { applyLoopFile } from "../tools/create-loop";
import { canContinue, planState } from "../tools/ops/solo-continue";
import progress from "../docs/superpowers/plans/neo-solo-progress.json";

const name = "neo-solo-continue";
const folder = "/home/neo";
const file = join(import.meta.dir, "../docs/loops/neo-solo-continue.json");

test("Solo continuation uses the scheduler interval and never grants itself live mode", () => {
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "solo-loop-")), "test.db");
  const result = applyLoopFile({ file, ledgerPath, update: false });
  if (!result.ok) throw Error(result.error);
  expect(result.def).toMatchObject({ name, folder, enabledByDefault: true, observe: true,
    trigger: { kind: "interval", everyMs: 900000 }, gate: { kind: "command" }, bounds: { maxIterations: 1 } });
  expect(isDue(result.def.trigger, 100, 900099)).toBe(false);
  expect(isDue(result.def.trigger, 100, 900100)).toBe(true);
});

test("incomplete, externally blocked, and fully evidenced plans stay distinct", () => {
  const complete = structuredClone(progress);
  complete.states.N44.status = "";
  expect(planState({ ...complete, continuation: "active" })).toBe("active");
  expect(planState({ ...complete, continuation: "waiting" })).toBe("waiting");
  expect(() => planState({ states: {} })).toThrow();
  for (const row of Object.values(complete.states)) row.status = "Verified";
  expect(planState(complete)).toBe("complete");
  complete.states.N44.note = "";
  expect(() => planState(complete)).toThrow();
});

test("loop gate holds conflicting workers, paid routes, repeat observations and unfinished fires", () => {
  const path = join(mkdtempSync(join(tmpdir(), "solo-gate-")), "test.db");
  const ledger = openLedger(path);
  const db = new Database(path, { readonly: true });
  const start = (loop: string, observe: boolean) => ledger.startLoopRun({ loop, folder, observe, mode: "worker", how: "scheduled", gate: "none", startedAt: 200 });
  try {
    ledger.setMeta("worker_sdk_provider", "claude-api", 1);
    const first = start(name, true);
    expect(canContinue(db, folder)).toBe(false);
    ledger.setMeta("worker_sdk_provider", "subscription", 2);
    expect(canContinue(db, folder)).toBe(true);
    ledger.endLoopRun(first, { gate: "fire", outcome: "max-iterations", endedAt: 300 });
    const observe = start(name, true);
    expect(canContinue(db, folder)).toBe(false);
    ledger.endLoopRun(observe, { gate: "skip", outcome: "gated", endedAt: 400 });
    const active = start(name, false);
    const other = start("other", false);
    expect(canContinue(db, folder)).toBe(false);
    ledger.endLoopRun(other, { outcome: "goal-met", endedAt: 500 });
    expect(canContinue(db, folder)).toBe(true);
    ledger.endLoopRun(active, { gate: "fire", outcome: "error", endedAt: 501 });
    start(name, false);
    expect(canContinue(db, folder)).toBe(false);
    ledger.endLoopRun(active, { outcome: "max-iterations", endedAt: 600 });
    expect(canContinue(db, folder)).toBe(true);
    const todo = ledger.addTodo({ folder, project: "neo", brief: "test", workClass: "interactive", createdBy: "operator" });
    ledger.updateTodo(todo.id, { status: "running" });
    expect(canContinue(db, folder)).toBe(false);
  } finally { db.close(); }
});

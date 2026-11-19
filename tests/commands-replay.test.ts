// ADR-0114 T11: `/replay report` on a golden cohort.
import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { handleCommand, type CommandDeps } from "../src/engine/commands";
import { entryToGoldenRow } from "../src/engine/golden";
import type { GoldenEntry } from "../src/engine/golden";

const gEntry = (todoId: number): GoldenEntry => ({
  cohort: "g", todoId, label: "bug", project: "p", folder: "/f", workKind: "bug", size: "standard", brief: "b", baseSha: "abc", headSha: "def",
  policyHash: "h", verifyMode: "observe", orderIds: ["o1"], how: "named",
  overlay: { key: "1-aaaaaaaaaaaa", files: [{ path: "t.test.ts", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bytes: 1 }], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
});

test("/replay report routes a golden cohort", () => {
  const ledger = openLedger(":memory:");
  ledger.putGoldenEntry(entryToGoldenRow(gEntry(1), 1));
  const id = ledger.startReplayRun({ batch: "b1", cohort: "g", todoId: 1, harnessSha: "deadbeefcafe0000", harnessCfg: "cfg1cfg1cfg1", startedAt: 5 });
  ledger.endReplayRun(id, { state: "done", tokens: 10, interventions: 0, minutes: 1, endedAt: 9 });
  ledger.gradeReplayRun(id, "pass", JSON.stringify({ grade: "pass", checks: [] }));
  const d = { registry: createRegistry(), ledger, isAdmin: () => true } as unknown as CommandDeps;
  const text = handleCommand("/replay report g", 1, d)!.text;
  expect(text).toContain("Golden");
  expect(text).toContain("one-run");
  expect(text).toContain("3 of 3");
});

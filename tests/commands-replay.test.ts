// ADR-0114 T11: `/replay report` on a golden cohort.
import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { handleCommand, type CommandDeps } from "../src/engine/commands";
import { entryToGoldenRow } from "../src/engine/golden";
import type { GoldenEntry } from "../src/engine/golden";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import { goldenRunnerWiring } from "../src/engine/golden-wiring";
import { createReplayRunner } from "../src/engine/replay-runner";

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

test("/replay run --candidate refuses an unknown name", () => {
  // ADR-0114 T12: the candidate goes to the runner, which refuses a name `applyCandidate` does not know.
  const ledger = openLedger(":memory:");
  ledger.putGoldenEntry(entryToGoldenRow(gEntry(1), 1));
  const cfg = readReplayCfg({ enabled: true, golden: { enabled: true }, candidates: { lean: { models: {} } } });
  const wiring = goldenRunnerWiring({
    cfg: () => ({ replay: { candidates: { lean: { models: {} } } } }) as never, replay: () => cfg, ledger,
    verify: { cfg: () => ({}) as never, modeFor: () => "off" }, memoryDir: () => undefined, dispatchDepsFor: () => ({}) as never, harnessSha: () => "s", home: "/h",
  });
  const asked: Array<string | undefined> = [];
  const runner = createReplayRunner({
    ledger, dispatchDeps: () => ({}) as never, cfg: () => cfg, harness: () => ({ sha: "s", cfgHash: "c" }), now: () => 1, heldByReserve: () => false,
    holdPollMs: () => 1, announce: () => {}, report: () => {}, golden: wiring.golden,
    forCandidate: (n) => (asked.push(n), wiring.forCandidate(n)),
  });
  const d = { registry: createRegistry(), ledger, isAdmin: () => true, replay: runner } as unknown as CommandDeps;
  const text = handleCommand("/replay run g --candidate nope", 1, d)!.text;
  expect(asked).toEqual(["nope"]);
  expect(text).toContain("refused");
  expect(text).toContain('unknown candidate "nope"');
  expect(handleCommand("/replay run g --candidate", 1, d)!.text).toContain("Usage");
});

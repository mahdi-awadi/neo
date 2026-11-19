// Plan v2 L.3 (ADR-0119): a correction turned into a rule stays live only when the golden set does not get worse. With
// `corrections.goldenCheck`, the golden runs of the rule's project under the live harness before and after the apply are
// compared with the existing golden report: worse = a governor rule is removed (a rule line or a check raises one item
// to revert it); the same or better = kept; no runs on a side = wait, until `probationDays` ends it as unproven.
import { describe, expect, test } from "bun:test";
import { entryToGoldenRow, harnessKey, type GoldenEntry } from "../src/engine/golden";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import type { GoldenGateDeps } from "../src/engine/golden-loop";
import { CORRECTIONS_DEFAULTS, type CorrectionsCfg } from "../src/engine/learn-cfg";
import { openLedger, type ReplayRun } from "../src/engine/ledger";
import { attentionClass } from "../src/engine/needs-you";
import { goldenSince, ruleProbationTick, RULE_GOLDEN_EVENT } from "../src/engine/rule-probation";

const DAY = 86_400_000;
const SHA = "a".repeat(40);
const CFG = "b".repeat(64);
const LIVE = harnessKey(SHA, CFG);
const AT = 100 * DAY;
const entry = (todoId: number, project = "app"): GoldenEntry => ({
  cohort: "golden-v1", todoId, label: "bug", project, folder: `/w/${project}`, workKind: "bug", size: "standard", brief: "b", baseSha: "abc", headSha: "def",
  policyHash: "h", verifyMode: "observe", orderIds: ["o1"], how: "named",
  overlay: { key: `${todoId}-aaaaaaaaaaaa`, files: [{ path: "t.test.ts", sha256: "a".repeat(64), bytes: 1 }], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
});
let id = 0;
const run = (todoId: number, at: number, grade: string): ReplayRun =>
  ({ id: ++id, batch: "b", cohort: "golden-v1", todoId, harnessSha: SHA, harnessCfg: CFG, state: "done", startedAt: at, grade, tokens: 10 }) as ReplayRun;

describe("goldenSince", () => {
  const es = [entry(1), entry(2)];
  test("same or better after: kept; lower pass rate after: worse; a side with no runs: none", () => {
    const before = [run(1, AT - DAY, "pass"), run(2, AT - DAY, "fail")];
    expect(goldenSince(es, [...before, run(1, AT + DAY, "pass"), run(2, AT + DAY, "pass")], LIVE, AT).result).toBe("kept");
    expect(goldenSince(es, [...before, run(1, AT + DAY, "fail"), run(2, AT + DAY, "fail")], LIVE, AT)).toMatchObject({ result: "worse", before: 0.5, after: 0 });
    expect(goldenSince(es, before, LIVE, AT).result).toBe("none");
    expect(goldenSince([], [], LIVE, AT).result).toBe("none");
  });
  test("runs under another harness do not count", () => {
    const other = { ...run(1, AT + DAY, "fail"), harnessCfg: "c".repeat(64) } as ReplayRun;
    expect(goldenSince(es, [run(1, AT - DAY, "pass"), run(2, AT - DAY, "pass"), other], LIVE, AT).result).toBe("none");
  });
});

describe("the probation tick", () => {
  function world(o: { runs?: ReplayRun[]; cfg?: Partial<CorrectionsCfg>; kind?: string; now?: number } = {}) {
    const ledger = openLedger(":memory:");
    ledger.recordEvent("proposal_applied", { folder: "/w/app", at: AT, data: { project: "app", kind: o.kind ?? "policy_rule", hash: "h1", item: 9, ...(o.kind && o.kind !== "policy_rule" ? {} : { rule: "op-3" }) } });
    const removed: string[] = [];
    const golden: GoldenGateDeps = {
      replay: () => readReplayCfg({ golden: { cohort: "golden-v1" } }),
      ledger: { goldenEntries: () => [entry(1), entry(2), entry(3, "other")].map((e) => entryToGoldenRow(e, 1)), replayRunsByHarness: () => o.runs ?? [], replaySpendSince: () => 0 },
      runner: () => undefined,
      harness: () => ({ sha: SHA, cfgHash: CFG }),
      guardHeld: () => false,
      now: () => o.now ?? AT + DAY,
    };
    const cfg = (): CorrectionsCfg => ({ ...CORRECTIONS_DEFAULTS, goldenCheck: true, ...o.cfg });
    const tick = () => ruleProbationTick({ cfg, golden, ledger, now: () => o.now ?? AT + DAY, removeRule: (k) => (removed.push(k), true) });
    return { ledger, removed, tick };
  }
  const worse = [run(1, AT - DAY, "pass"), run(2, AT - DAY, "pass"), run(1, AT + 1, "fail"), run(2, AT + 1, "pass")];
  const results = (l: ReturnType<typeof openLedger>) => l.listEvents({ kind: RULE_GOLDEN_EVENT }).map((e) => e.data);

  test("off by default: nothing is read or removed", () => {
    expect(CORRECTIONS_DEFAULTS.goldenCheck).toBe(false);
    const w = world({ runs: worse, cfg: { goldenCheck: false } });
    w.tick();
    expect(w.removed).toEqual([]);
    expect(results(w.ledger)).toEqual([]);
  });
  test("worse: the governor rule is removed and the result recorded once", () => {
    const w = world({ runs: worse });
    w.tick();
    w.tick();
    expect(w.removed).toEqual(["op-3"]);
    expect(results(w.ledger)).toEqual([expect.objectContaining({ result: "worse", item: 9, removed: "op-3", before: 1, after: 0.5 })]);
  });
  test("worse for a rule line: one item asks the operator to revert it", () => {
    const w = world({ runs: worse, kind: "rule_line" });
    w.tick();
    expect(w.removed).toEqual([]);
    const items = w.ledger.attentionRows("app", "learn");
    expect(items.map((i) => i.kind)).toEqual(["rule_golden_worse"]);
    expect(attentionClass("rule_golden_worse")).toBe("needs_you");
  });
  test("kept is recorded; no after-runs waits, then ends as unproven after probationDays", () => {
    const k = world({ runs: [run(1, AT - DAY, "pass"), run(2, AT - DAY, "pass"), run(1, AT + 1, "pass"), run(2, AT + 1, "pass")] });
    k.tick();
    expect(results(k.ledger)).toEqual([expect.objectContaining({ result: "kept" })]);
    const wait = world({ runs: [run(1, AT - DAY, "pass"), run(2, AT - DAY, "pass")] });
    wait.tick();
    expect(results(wait.ledger)).toEqual([]);
    const late = world({ runs: [run(1, AT - DAY, "pass")], now: AT + 15 * DAY });
    late.tick();
    expect(results(late.ledger)).toEqual([expect.objectContaining({ result: "unproven" })]);
  });
});

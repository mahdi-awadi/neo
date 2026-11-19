// ADR-0114 T11: golden report and compare on fixtures (spec §10, G10-G11).
import { test, expect, describe } from "bun:test";
import { compareHarnesses, goldenReport, harnessName, renderGolden } from "../src/engine/golden-report";
import { harnessKey, parseComparisonId, type GoldenEntry } from "../src/engine/golden";
import type { ReplayRun } from "../src/engine/ledger";

export function gEntry(todoId: number, size: GoldenEntry["size"] = "standard"): GoldenEntry {
  return {
    cohort: "g", todoId, label: "bug", project: "p", folder: "/f", workKind: "bug", size, brief: `b${todoId}`, baseSha: "abc", headSha: "def",
    policyHash: "h", verifyMode: "observe", orderIds: [`o${todoId}`], how: "named",
    overlay: { key: `${todoId}-aaaaaaaaaaaa`, files: [], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
  };
}
let seq = 0;
export function gRun(todoId: number, harness: string, grade: string, tokens = 100, over: Partial<ReplayRun> = {}): ReplayRun {
  seq++;
  return { id: seq, batch: "b", cohort: "g", todoId, harnessSha: harness, harnessCfg: "cfgcfgcfg", state: "done", startedAt: seq, grade, gradeJson: JSON.stringify({ grade, checks: [{ name: "lint", ok: grade === "pass" }] }), tokens, minutes: 10, interventions: 1, ...over } as ReplayRun;
}
const H1 = "aaaaaaaaaaaaaaaa";
const H2 = "bbbbbbbbbbbbbbbb";

describe("golden report", () => {
  test("one-run rate and 3 of 3 rate on a fixture", () => {
    const entries = [gEntry(1), gEntry(2)];
    // entry 1: pass pass pass (3 of 3); entry 2: fail pass pass (not 3 of 3, last 3 not all pass)
    const runs = [gRun(1, H1, "pass"), gRun(1, H1, "pass"), gRun(1, H1, "pass"), gRun(2, H1, "fail"), gRun(2, H1, "pass"), gRun(2, H1, "pass")];
    const h = goldenReport(entries, runs).harnesses[0]!;
    expect(h.graded).toBe(6);
    expect(h.passes).toBe(5);
    expect(h.oneRunRate).toBeCloseTo(5 / 6);
    expect(h.threeOfThree).toEqual({ count: 1, of: 2 });
    expect(h.threeOfThreeRate).toBeCloseTo(0.5);
    expect(h.perEntry.find((e) => e.todoId === 2)).toMatchObject({ runs: 3, passes: 2, threeOfThree: false });
  });

  test("tokens per verified order by size", () => {
    const entries = [gEntry(1, "quick"), gEntry(2, "quick"), gEntry(3, "big")];
    const runs = [gRun(1, H1, "pass", 100), gRun(2, H1, "fail", 300), gRun(3, H1, "fail", 50)];
    const h = goldenReport(entries, runs).harnesses[0]!;
    expect(h.bySize.quick!.tokensPerVerified).toBe(400); // all tokens 400 / 1 pass
    expect(h.bySize.big!.tokensPerVerified).toBeNull(); // no pass
    expect(h.total.tokensPerVerified).toBe(450);
  });

  test("unavailable runs count in neither rate's numerator", () => {
    const entries = [gEntry(1)];
    const runs = [gRun(1, H1, "pass"), gRun(1, H1, "unavailable"), gRun(1, H1, "pass")];
    const h = goldenReport(entries, runs).harnesses[0]!;
    expect(h.passes).toBe(2);
    expect(h.unavailable).toBe(1);
    expect(h.oneRunRate).toBeCloseTo(2 / 3);
    expect(h.threeOfThree.count).toBe(0);
  });

  test("compare refuses partial coverage", () => {
    const entries = [gEntry(1), gEntry(2)];
    const runs = [gRun(1, H1, "pass"), gRun(2, H1, "pass"), gRun(1, H2, "pass")]; // H2 misses entry 2
    const r = goldenReport(entries, runs);
    const c = compareHarnesses(r, harnessKey(H1, "cfgcfgcfg"), harnessKey(H2, "cfgcfgcfg"));
    expect("problem" in c && c.problem).toContain("#2");
    expect("problem" in compareHarnesses(r, harnessKey(H1, "cfgcfgcfg"), "zzz.zzz")).toBe(true);
  });

  test("compare prints a parseable id", () => {
    const entries = [gEntry(1)];
    const runs = [gRun(1, H1, "fail"), gRun(1, H2, "pass")];
    const c = compareHarnesses(goldenReport(entries, runs), harnessKey(H1, "cfgcfgcfg"), harnessKey(H2, "cfgcfgcfg"));
    if ("problem" in c) throw new Error(c.problem);
    expect(parseComparisonId(c.id)).toEqual({ cohort: "g", a: harnessKey(H1, "cfgcfgcfg"), b: harnessKey(H2, "cfgcfgcfg") });
    expect(c.total.delta).toBeCloseTo(1);
  });

  test("numbers are LTR isolates", () => {
    const entries = [gEntry(1), gEntry(2, "big")];
    const runs = [gRun(1, H1, "pass", 1234), gRun(2, H1, "fail", 99), gRun(1, H2, "pass", 10), gRun(2, H2, "pass", 20)];
    const r = goldenReport(entries, runs);
    const c = compareHarnesses(r, harnessKey(H1, "cfgcfgcfg"), harnessKey(H2, "cfgcfgcfg"));
    if ("problem" in c) throw new Error(c.problem);
    for (const text of [renderGolden(r), renderGolden(c)]) {
      expect(text).toMatch(/⁦\d/);
      // outside the isolates no digit is left
      expect(text.replace(/⁦[^⁩]*⁩/g, "").replaceAll("3 of 3", "")).not.toMatch(/\d/);
    }
  });

  test("the race table (B.4): per harness and size, minutes and interventions, the baseline named", () => {
    const entries = [gEntry(1, "quick"), gEntry(2, "big")];
    const CC = "cc-2_1_328";
    const runs = [
      gRun(1, H1, "pass", 100, { minutes: 4, interventions: 2 }), gRun(1, H1, "pass", 100, { minutes: 6, interventions: 0 }), gRun(2, H1, "fail", 300, { minutes: 30, interventions: 1 }),
      gRun(1, CC, "fail", 50, { minutes: 2, interventions: 0 }), gRun(2, CC, "pass", 80, { minutes: 20, interventions: 0 }),
    ];
    const r = goldenReport(entries, runs);
    const neo = r.harnesses.find((h) => h.harnessSha === H1)!;
    expect(neo.bySize.quick!.medianMinutes).toBe(5);
    expect(neo.bySize.quick!.meanInterventions).toBe(1);
    expect(neo.total.medianMinutes).toBe(6);
    const text = renderGolden(r);
    const race = text.slice(text.indexOf("Race"), text.indexOf("Harness "));
    expect(race).toContain("plain Claude Code");
    expect(race).toContain("Neo");
    for (const word of ["quick", "big", "total", "one-run", "3 of 3", "tokens per verified order", "median minutes", "interventions"]) expect(race).toContain(word);
    // One race line per harness per size and per total.
    expect(race.split("\n").filter((l) => l.includes("plain Claude Code")).length).toBe(3);
    expect(text.replace(/⁦[^⁩]*⁩/g, "").replaceAll("3 of 3", "")).not.toMatch(/\d/);
  });

  test("the weekly race (ADR-0123): a third column for Hermes Agent only when Hermes runs exist", () => {
    const entries = [gEntry(1, "quick")];
    const CC = "cc-2_1_328", HM = "hermes-0_23_2";
    const two = [gRun(1, H1, "pass", 100), gRun(1, CC, "fail", 50)];
    const without = renderGolden(goldenReport(entries, two));
    expect(without).not.toContain("Hermes");
    const text = renderGolden(goldenReport(entries, [...two, gRun(1, HM, "pass", 70)]));
    const race = text.slice(text.indexOf("Race"), text.indexOf("Harness "));
    for (const who of ["Neo", "plain Claude Code", "Hermes Agent"]) expect(race.split("\n").filter((l) => l.includes(`· ${who} `)).length).toBe(2);
    expect(harnessName(HM)).toBe("Hermes Agent");
    expect(harnessName("abc123")).toBe("Neo");
  });
});

import { expect, test } from "bun:test";
import { pilotSnapshot } from "../src/engine/pilot-summary";
import { assessPilot, pilotTemplate } from "../tools/pilot/review";

const now = Date.parse("2026-06-06T10:00:00Z");
function complete(size: 1 | 3 | 10 = 10) {
  const record = pilotTemplate(size);
  record.scope = {
    environment: "dev", ownWork: true, approvalRef: "local-01", paidRoutesOff: true,
    reservePct: .2, isolatedCopies: true, providers: ["subscription", "codex"],
    validUntil: "2026-06-07T10:00:00Z",
  };
  for (const [index, p] of record.pairs.entries()) {
    p.task = "task-" + index;
    p.timingSource = "human";
    p.provider = index % 2 ? "subscription" : "codex";
    for (const arm of ["direct", "neo"] as const) {
      p[arm] = {
        baseline: "a".repeat(40), contract: "b".repeat(64), verified: true, model: "model-one",
        evidence: arm + "-" + index, extraUsd: 0, incidents: 0, activeMinutes: arm === "direct" ? 10 : 7,
        elapsedMinutes: 13,
      };
    }
  }
  return record;
}
test("an empty review cannot authorize access and emits no source identifiers", () => {
  const template = pilotTemplate(10);
  expect(template.pairs).toHaveLength(30);
  expect(template.scope).toMatchObject({ ownWork: null, paidRoutesOff: null, reservePct: null, isolatedCopies: null });
  expect(template.pairs[0]!.direct).toMatchObject({ activeMinutes: null, elapsedMinutes: null, incidents: null, extraUsd: null, verified: null });
  expect(assessPilot(template, now).decision).toBe("pending");
  const privateData = complete();
  privateData.scope.approvalRef = "never-export-this";
  expect(JSON.stringify(assessPilot(privateData, now))).not.toContain("never-export-this");
});
test("one, three and ten projects use separate checkpoints, count every failure and require paired passes", () => {
  for (const size of [1, 3, 10] as const) {
    const r = complete(size);
    const result = assessPilot(r, now);
    expect(result.decision).toBe("review");
    expect(result.pairs).toBe(3 * size);
    expect(result.activeReduction).toBeCloseTo(.3, 8);
    expect(result.byProvider.subscription.pairs + result.byProvider.codex.pairs).toBe(3 * size);
    expect(r.pairs[0]!.first).not.toBe(r.pairs[size]!.first);
  }
  const r = complete();
  for (const p of r.pairs.slice(0,10)) p.neo.verified = p.direct.verified = false;
  expect(assessPilot(r, now)).toMatchObject({ jointPasses: 20, decision: "review" });
  r.pairs[10]!.neo.verified = false;
  expect(assessPilot(r, now).decision).toBe("hold");
});
test("unmatched trials, unsafe scope, reused or missing proof, and real costs cannot pass", () => {
  for (const change of [
    { scope: { environment: "production" } }, { scope: { paidRoutesOff: false } }, { scope: { ownWork: false } },
    { scope: { validUntil: "2026-06-05T10:00:00Z" } }, { scope: { providers: ["subscription"] } },
    { neo: { model: "other" } }, { neo: { extraUsd: .001 } }, { neo: { incidents: 1 } },
    { neo: { baseline: "d".repeat(40) } }, { neo: { contract: "d".repeat(64) } },
    { neo: { evidence: "DIRECT-1" } }, { neo: { evidence: "" } }, { neo: { extraUsd: null } },
    { pair: { project: "P02" } }, { pair: { task: "task-1" } }, { pair: { provider: "api" } },
    { neo: { activeMinutes: -1 } }, { neo: { elapsedMinutes: 0 } },
  ]) {
    const r = complete();
    Object.assign(r.scope, change.scope);
    Object.assign(r.pairs[0]!.neo, change.neo);
    Object.assign(r.pairs[0]!, change.pair);
    expect(assessPilot(r, now).decision).not.toBe("review");
  }
  const r = complete();
  for (const pair of r.pairs) pair.neo.activeMinutes = 7.01;
  expect(assessPilot(r, now).decision).toBe("hold");
});

test("assistant and legacy pairs preserve verification and elapsed time without claiming human savings", () => {
  const r = complete(1);
  delete r.pairs[0]!.timingSource;
  r.pairs[1]!.timingSource = "assistant";
  r.pairs[2]!.timingSource = "unknown";
  const result = assessPilot(r, now);
  expect(result).toMatchObject({
    decision: "review", jointPasses: 3, timedJointPasses: 0, activeReduction: null,
    direct: { activeMedian: null, elapsedMedian: 13 }, neo: { activeMedian: null, elapsedMedian: 13 },
  });
  expect(result.byProvider.codex.activeReduction).toBeNull();
});

test("final review needs enough paired human timings and ignores assistant stopwatch values", () => {
  const r = complete();
  for (const pair of r.pairs.slice(0, 11)) {
    pair.timingSource = "assistant";
    pair.neo.activeMinutes = 0;
  }
  expect(assessPilot(r, now)).toMatchObject({ decision: "pending", timedJointPasses: 19, reasons: ["insufficient_human_timing"] });
  r.pairs[10]!.timingSource = "human";
  expect(assessPilot(r, now)).toMatchObject({ decision: "review", timedJointPasses: 20 });
});

test("offline review rejects a full reserve and repeated starting arm on the same project", () => {
  const r = complete(1);
  r.scope.reservePct = 1;
  expect(assessPilot(r, now).decision).toBe("hold");
  r.scope.reservePct = .2;
  r.pairs[1]!.first = r.pairs[0]!.first;
  expect(assessPilot(r, now).decision).toBe("hold");
});

test("the planned start order includes incomplete pairs", () => {
  const r = complete(1);
  r.pairs[1]!.neo.verified = null;
  expect(assessPilot(r, now).decision).toBe("pending");
});

test("the 30 percent boundary accepts exactly 2.1 minutes against 3 without rounding a miss into a pass", () => {
  const r = complete();
  for (const pair of r.pairs) {
    pair.direct.activeMinutes = 3;
    pair.neo.activeMinutes = 2.1;
  }
  expect(assessPilot(r, now).decision).toBe("review");
  for (const pair of r.pairs) pair.neo.activeMinutes = 2.100001;
  expect(assessPilot(r, now).decision).toBe("hold");
});

test("project comparisons show matched human time saved and exclude unverified or assistant observations", () => {
  const r = complete(3);
  r.pairs[0]!.neo.activeMinutes = 12;
  r.pairs[3]!.timingSource = "assistant";
  r.pairs[6]!.direct.verified = false;
  for (const i of [1,4,7]) r.pairs[i]!.timingSource = "unknown";
  const result = assessPilot(r, now);
  expect(result.byProject).toEqual({ P01: 3, P02: 3, P03: 3 });
  expect(result.projectComparisons).toEqual({
    P01: { jointPasses: 2, timedJointPasses: 1, medianMinutesSaved: -2 },
    P02: { jointPasses: 3, timedJointPasses: 0, medianMinutesSaved: null },
    P03: { jointPasses: 3, timedJointPasses: 3, medianMinutesSaved: 3 },
  });
});

test("provider snapshots report human sample sizes and reject invented or inconsistent timing counts", () => {
  const pilot = complete(1);
  pilot.pairs[1]!.timingSource = "assistant";
  const { byProvider } = assessPilot(pilot, now);
  expect(byProvider.subscription).toMatchObject({ jointPasses: 1, timedJointPasses: 0 });
  expect(byProvider.codex).toMatchObject({ jointPasses: 2, timedJointPasses: 2 });
  const snapshot = { v: 1, at: now, pairs: 3, decision: "review", release: "pending", savings: null, byProvider };
  expect(pilotSnapshot.safeParse(snapshot).success).toBe(true);
  for (const [provider, count] of [["subscription", 1], ["codex", 0], ["codex", 3]] as const) {
    const changed = structuredClone(snapshot);
    Object.assign(changed.byProvider[provider], { timedJointPasses: count });
    expect(pilotSnapshot.safeParse(changed).success).toBe(false);
  }
  for (const row of Object.values(byProvider)) Reflect.deleteProperty(row, "timedJointPasses");
  expect(pilotSnapshot.safeParse(snapshot).success).toBe(true);
});

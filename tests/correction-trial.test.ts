// N30. Frozen fixtures simulate the sealed grader and a reviewer. No live promotion or provider access.
import { expect, test } from "bun:test";
import { createCorrectionTrial, type CorrectionTrialDeps } from "../src/engine/correction-trial";
import { entryToGoldenRow, type GoldenEntry } from "../src/engine/golden";
import { CORRECTIONS_DEFAULTS, LEARN_DEFAULTS } from "../src/engine/learn-cfg";
import { openLedger, type CorrectionRow } from "../src/engine/ledger";
import { trialCfgHash } from "../src/engine/skill-gate";

const project = "store", folder = "/fixture/store", cohort = "golden", lesson = "reproduce-first" as const;
const suggestion = { project, lesson, evidence: [7, 8] };
const live = { sha: "a".repeat(40), cfgHash: "b".repeat(64) };
const held = (todoId: number): GoldenEntry => ({
  project, folder, cohort, todoId, orderIds: ["o" + todoId], brief: "Held out " + todoId, how: "named",
  size: "standard", label: "bug", workKind: "bug", policyHash: "frozen", verifyMode: "enforce", baseSha: "abc", headSha: "def",
  overlay: {
    key: todoId + "-aaaaaaaaaaaa", files: [{ path: "hidden.test.ts", sha256: "c".repeat(64), bytes: 20 }],
    deleted: [], run: ["test"], symbols: [], baseClass: "assertion_failure",
    proof: { at: 1, baseRuns: ["assertion_failure"], headRuns: ["pass"] },
  },
});

function fixture() {
  const ledger = openLedger(":memory:");
  const time = { now: 100 };
  const rows = new Map<number, CorrectionRow>(suggestion.evidence.map((id) => [id, {
    id, kind: "typed", project, folder, orderId: "o" + id, todoId: id, groupKey: "text|store", at: id,
  }]));
  const d: CorrectionTrialDeps = {
    ledger, cohort, live, now: () => time.now, previous: "check-callers",
    review: {
      cfg: { ...CORRECTIONS_DEFAULTS, probationDays: 1 }, rows, gateIds: new Set(rows.keys()), proposals: [],
      policyRules: false, raisedThisRun: 0, now: time.now,
    },
    classified: new Map([[7, lesson], [8, lesson]]), skills: LEARN_DEFAULTS.skills,
    verified: suggestion.evidence.map((todoId) => ({
      todoId, project, folder, verifiedOrderId: "o" + todoId, orderIds: ["o" + todoId], brief: "Train " + todoId,
      result: "fixed", apiCalls: 50,
    })),
  };
  function replay(todoId: number, harnessCfg: string, tokens?: number, grade = "pass", checksOk = true) {
    const id = ledger.startReplayRun({ cohort, todoId, harnessSha: live.sha, harnessCfg, batch: "b", startedAt: 10 });
    ledger.endReplayRun(id, { state: "done", endedAt: 20, tokens });
    ledger.gradeReplayRun(id, grade, JSON.stringify({
      grade, tests: grade === "pass" ? "pass" : "assertion_failure", checks: [{ name: "unit", ok: checksOk }], uncommitted: 0,
    }));
  }
  const create = () => {
    const trial = createCorrectionTrial(suggestion, d);
    if ("refused" in trial) throw Error(trial.refused);
    return trial;
  };
  const sample = (entry = held(1)) => {
    ledger.putGoldenEntry(entryToGoldenRow(entry, 2));
    replay(entry.todoId, live.cfgHash, 100);
  };
  return { d, ledger, rows, time, replay, create, sample };
}

test("suggestions select a reviewed project lesson only, never evaluator edits or weaker controls", () => {
  const { d, ledger } = fixture();
  for (const patch of [
    { lesson: "skip failing tests" }, { text: "Change the evaluator" }, { evaluator: [] }, { tools: ["Write"] },
    { budget: 999 }, { approvals: "allow" }, { scope: "shared" }, { file: "tests/hidden.test.ts" }, { project: "other" },
  ]) expect(createCorrectionTrial({ ...suggestion, ...patch }, d)).toHaveProperty("refused");
  expect(ledger.listEvents({ kind: "correction_trial" })).toHaveLength(0);
});

test("requires separate verified own orders, matching correction topic and a current review", () => {
  const { d, rows } = fixture();
  expect(createCorrectionTrial({ ...suggestion, evidence: [7, 7] }, d)).toHaveProperty("refused");
  expect(createCorrectionTrial(suggestion, { ...d, classified: new Map([[7, lesson], [8, "check-callers"]]) })).toHaveProperty("refused");
  expect(createCorrectionTrial(suggestion, { ...d, verified: d.verified.slice(1) })).toHaveProperty("refused");
  rows.get(8)!.orderId = "o7";
  expect(createCorrectionTrial(suggestion, d)).toHaveProperty("refused");
  rows.get(8)!.orderId = "o8";
  rows.get(8)!.outcome = "rejected";
  expect(createCorrectionTrial(suggestion, d)).toHaveProperty("refused");
});

test("a training todo, shared order, or duplicated brief taints the whole evaluation, including otherwise good scores", () => {
  for (const leak of [held(7), { ...held(2), orderIds: ["o8"] }, { ...held(2), brief: " Train   7\n" }]) {
    const f = fixture();
    const t = f.create();
    for (const entry of [held(1), leak]) { f.sample(entry); f.replay(entry.todoId, t.candidate.cfgHash, 50); }
    expect(t.evaluate()).toMatchObject({ result: "none", why: expect.stringContaining("overlap") });
    expect(t.review("approve", "human")).toBe(false);
  }
});

test("an unproven overlay, stale or missing trial, failed check, missing tokens and unequal coverage cannot win", () => {
  for (const bad of ["unproven", "different draft", "checks", "tokens", "extra run", "regression", "quota"]) {
    const f = fixture();
    const t = f.create();
    const entry = held(1);
    if (bad === "unproven") entry.overlay.proof.headRuns = [];
    f.sample(entry);
    const trial = t.candidate.cfgHash;
    const cfg = bad === "different draft" ? trial.slice(0, 12) + "0".repeat(52) : trial;
    f.replay(1, cfg, bad === "tokens" ? undefined : bad === "quota" ? 101 : 50, bad === "regression" ? "fail" : "pass", bad !== "checks");
    if (bad === "extra run") f.replay(1, trial, 50);
    expect(t.evaluate().result).not.toBe("won");
    expect(t.review("approve", "human")).toBe(false);
  }
});

test("replacing a held-out evaluator invalidates its earlier scores even before approval", () => {
  const f = fixture();
  const t = f.create();
  f.sample();
  f.replay(1, t.candidate.cfgHash, 55);
  expect(t.evaluate().result).toBe("won");
  f.ledger.putGoldenEntry(entryToGoldenRow({ ...held(1), policyHash: "changed" }, 99));
  expect(t.review("approve", "human")).toBe(false);
  expect(t.rule(project)).toBe("check-callers");
});

test("a winning draft requires explicit review, stays project-only and restores the previous rule on revert or expiry", () => {
  for (const action of ["reject", "revert", "expire"]) {
    const f = fixture();
    const t = f.create();
    expect(t.candidate.cfgHash).toBe(trialCfgHash(live.cfgHash, t.candidate.slug, t.candidate.text));
    expect(t.candidate.text).toContain("scope: project");
    f.sample();
    f.replay(1, t.candidate.cfgHash, 60);
    expect(t.review("approve", "human")).toBe(false);
    expect(t.evaluate()).toMatchObject({ result: "won", liveRate: 1, trialRate: 1, liveTokens: 100, trialTokens: 60 });
    expect(t.rule(project)).toBe("check-callers");
    expect(t.review(action === "reject" ? "reject" : "approve", "human")).toBe(true);
    expect(t.rule("unrelated")).toBeUndefined();
    if (action !== "reject") expect(t.rule(project)).toBe(lesson);
    if (action === "revert") expect(t.revert()).toBe(true);
    if (action === "expire") f.time.now += 86_400_000;
    expect(t.rule(project)).toBe("check-callers");
    expect(t.review("approve", "human")).toBe(false);
    const events = f.ledger.listEvents({ kind: "correction_trial" }).reverse().map((e) => e.data);
    expect(events[0]).toMatchObject({ project, from: "check-callers", to: lesson, expiresAt: 86_400_100 });
    expect(events[1]).toMatchObject({ action: "score", trialTokens: 60 });
    expect(events[2]).toMatchObject({ reviewer: "human" });
    expect(events.at(-1)?.action).toBe(action);
  }
});

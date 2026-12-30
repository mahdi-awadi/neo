import { test, expect } from "bun:test";
import { existsSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { entryToGoldenRow } from "../src/engine/golden";
import { openLedger } from "../src/engine/ledger";
import { correction } from "../tools/pilot/learn";

function world() {
  const dir = mkdtempSync(join(tmpdir(), "neo-trial-"));
  const ledger = openLedger(join(dir, "ledger.db"));
  chmodSync(join(dir, "ledger.db"), 0o600);
  const at = Date.now(), folder = join(dir, "unopened"), project = "test-project", cohort = "private";
  const live = { sha: "a".repeat(40), cfgHash: "b".repeat(64) };
  const lesson = "reproduce-first" as const;
  const rows = [];
  for (const n of [1, 2]) {
    const orderId = "order-" + n;
    const brief = "PRIVATE TASK " + n;
    const { id: todoId } = ledger.addTodo({ project, folder, brief, createdBy: "operator", workClass: "interactive" }, at - 500);
    ledger.updateTodo(todoId, { status: "done", endedAt: at - 100 });
    ledger.recordOrder({ id: orderId, folder, source: "neo", chatId: 1, task: brief, createdAt: at - 400 });
    ledger.setOrderStart(orderId, { todoId, verifyMode: "enforce" });
    ledger.recordOutcome(orderId, "done", "verified", at - 200);
    ledger.setOrderEnd(orderId, { verdict: "ready" });
    const rd = { input: 12, output: 3, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
    ledger.bookSpend({ provider: "claude", sdkSessionId: orderId, runKey: orderId, rule: "fresh", seq: 1, at: at - 200,
      source: "dispatch", workClass: "interactive", orderId, todoId, booked: rd, spent: rd, streamed: false, apiCalls: 50, subagentCalls: 0 });
    rows.push({ lesson, id: ledger.recordCorrection({ project, folder, todoId, orderId, kind: "typed", groupKey: "text|" + project, at: at - 100 }) });
  }
  const review = { project, folder, live, cohort, classified: rows, previous: "check-callers",
    approvalRef: "local-1", validUntil: new Date(at + 100_000).toISOString() };
  const proposal = { project, lesson, evidence: rows.map(r => r.id) };
  writeFileSync(join(dir, "review.json"), JSON.stringify(review), { mode: 0o600 });
  ledger.putGoldenEntry(entryToGoldenRow({
    project, folder, cohort, todoId: 3, orderIds: ["holdout"], brief: "Independent case", how: "named", size: "standard", label: "bug",
    workKind: "bug", policyHash: "frozen", verifyMode: "enforce", baseSha: "abc", headSha: "def", overlay: {
      key: "3-aaaaaaaaaaaa", files: [{ path: "hold.test.ts", sha256: "a".repeat(64), bytes: 20 }], deleted: [],
      run: ["test"], symbols: [], baseClass: "assertion_failure", proof: { at: at - 100, baseRuns: ["assertion_failure"], headRuns: ["pass"] },
    },
  }, at - 100));
  const run = (harnessCfg: string, tokens: number) => {
    const id = ledger.startReplayRun({ cohort, todoId: 3, harnessSha: live.sha, harnessCfg, batch: "b", startedAt: at + 1 });
    ledger.endReplayRun(id, { state: "done", endedAt: at + 2, tokens });
    ledger.gradeReplayRun(id, "pass", JSON.stringify({ grade: "pass", tests: "pass", checks: [{ name: "unit", ok: true }], uncommitted: 0 }));
  };
  return { at, dir, project, ledger, lesson, folder, proposal, run, live };
}

test("a private ledger copy supports a measured project-only lesson, explicit review and reversible access across invocations", () => {
  const { at, dir, ledger, lesson, project, folder, proposal, run, live } = world();
  expect(() => correction(dir, { type: "propose", suggestion: { ...proposal, approvals: "auto" } }, at)).toThrow();
  const draft = correction(dir, { type: "propose", suggestion: proposal }, at);
  expect(draft.candidate?.text).toContain("failing regression test");
  expect(correction(dir, { type: "score" }, at).score?.result).toBe("none");
  run(live.cfgHash, 100);
  run(draft.candidate!.cfgHash, 60);
  const scored = correction(dir, { type: "score" }, at + 10);
  expect(scored.score).toMatchObject({ result: "won", trialTokens: 60, liveTokens: 100 });
  expect(() => correction(dir, { type: "approve", reviewer: "op1", digest: "0".repeat(64) }, at + 11)).toThrow();
  const approval = { type: "approve", reviewer: "op1", digest: scored.digest };
  correction(dir, approval, at + 11);
  expect(correction(dir, { type: "rule", project }, at + 20).lesson).toBe(lesson);
  expect(() => correction(dir, { type: "rule", project: "other" }, at + 20)).toThrow();
  correction(dir, { type: "revert", reviewer: "op1" }, at + 21);
  expect(correction(dir, { type: "rule", project }, at + 22).lesson).toBe("check-callers");
  expect(() => correction(dir, approval, at + 23)).toThrow();
  expect(existsSync(folder)).toBe(false);
  expect(ledger.listEvents({ kind: "correction_trial" })).toHaveLength(0);
  const state = readFileSync(join(dir, "lesson.json"), "utf8");
  expect(state).not.toContain("PRIVATE TASK");
  expect(state).toContain("revert");
  expect(JSON.parse(state).events).toContainEqual(expect.objectContaining({
    action: "score", score: expect.objectContaining({ result: "won", liveTokens: 100, trialTokens: 60 }),
  }));
});

test("an expired approval or a changed evaluation cannot serve a lesson", () => {
  for (const expired of [false, true]) {
    const { at, dir, project, proposal, run, live } = world();
    const draft = correction(dir, { type: "propose", suggestion: proposal }, at);
    run(live.cfgHash, 120);
    run(draft.candidate!.cfgHash, 75);
    const { digest } = correction(dir, { type: "score" }, at + 5);
    correction(dir, { type: "approve", reviewer: "op1", digest }, at + 9);
    if (!expired) run(draft.candidate!.cfgHash, 200);
    const result = correction(dir, { type: "rule", project }, at + (expired ? 100_000 : 10));
    expect(result.lesson).toBe("check-callers");
    expect(result.status).toBe(expired ? "expired" : "invalidated");
  }
});

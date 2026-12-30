import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMeter } from "../src/engine/budget";
import { loadConfig } from "../src/config";
import { trackHandoff } from "../src/engine/context-policy";
import { dispatchToProject } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openTrustStore } from "../src/engine/trust";
import { readReplayCfg, readGoldenCfg } from "../src/engine/efficiency-cfg";
import { entryToGoldenRow, harnessKey, storeOverlay, type GoldenEntry, type GoldenOverlay } from "../src/engine/golden";
import { realGradeDeps } from "../src/engine/golden-grade";
import { compareHarnesses, goldenReportOf, renderGolden } from "../src/engine/golden-report";
import { openLedger } from "../src/engine/ledger";
import { createReplayRunner, type ReplayRunnerDeps } from "../src/engine/replay-runner";
import { runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import { emptyReading } from "../src/engine/spend";
import { createSpendBook } from "../src/engine/spend-book";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { policyHash, type ResolvedPolicy } from "../src/engine/verify-policy";
import { commit, fixtureRepo, gitIn } from "./fixtures/golden/repos";

const testPath = "tests/sum.test.ts";
const policy: ResolvedPolicy = {
  version: 1, setup: [], checks: [{ name: "fixture check", argv: ["bun", "--version"], timeoutMs: 2000 }],
  groups: { migration: [], contract: [] }, paths: { tests: ["tests/**"], docs: [], ui: [], migration: [], contract: [] },
  locales: [], heldOut: false, files: [], envProbe: [], programs: ["bun"],
};
const repair = (ok: boolean) => `export function sum(a: number, b: number): number { return a ${ok ? "+" : "*"} b; }\n`;
function result(sessionId: string, input: number, costUsd: number | undefined): RunDeps["query"] {
  return (() => (async function* () {
    yield { type: "result", subtype: "success", session_id: sessionId, is_error: false, result: "done", total_cost_usd: costUsd,
      modelUsage: { fixture: { inputTokens: input - 10, outputTokens: 2, cacheReadInputTokens: 4, cacheCreationInputTokens: 4, cacheCreationEphemeral1hInputTokens: 3, cacheCreationEphemeral5mInputTokens: 1, costUSD: costUsd } } };
  })()) as RunDeps["query"];
}

test("all replay attempts reconcile real journal deltas and only independent sealed proof supplies the denominator", async () => {
  const repo = fixtureRepo("assertion");
  const dir = mkdtempSync(join(tmpdir(), "neo-efficiency-golden-"));
  const file = join(dir, "ledger.sqlite");
  const projectFolder = join(dir, "fixture");
  renameSync(repo.dir, projectFolder);
  let ledger = openLedger(file);
  const overlayRoot = join(dir, "overlays");
  const replayRoot = join(dir, "replays");
  try {
    const bytes = Buffer.from(gitIn(projectFolder, ["show", `${repo.head}:${testPath}`]));
    const overlay: GoldenOverlay = {
      key: `5-${repo.head.slice(0, 12)}`, files: [{ path: testPath, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
      run: ["bun", "test", "{files}"], baseClass: "assertion_failure", deleted: [], symbols: [], proof: { baseRuns: ["assertion_failure"], headRuns: ["pass"], at: 1 },
    };
    storeOverlay(overlayRoot, overlay, new Map([[testPath, bytes]]));
    const entry: GoldenEntry = {
      cohort: "matched", label: "bug", todoId: 5, project: "fixture", folder: projectFolder, workKind: "bug", size: "quick", brief: "Fix sum",
      baseSha: repo.base, headSha: repo.head, policyHash: policyHash(policy), verifyMode: "enforce", orderIds: ["historical"], how: "run_commits", overlay,
    };
    ledger.putGoldenEntry(entryToGoldenRow(entry, 1));
    ledger.putGoldenEntry(entryToGoldenRow({ ...entry, todoId: 6 }, 2));

    let at = 1_800_000_000_000;
    const cfg = readReplayCfg({ enabled: true, worktreeRoot: replayRoot, golden: { enabled: true, projectChecks: true } });
    const sink = createSpendBook({ ledger, limits: () => [], now: () => at });
    let harness = "candidate";
    let useEngineDispatch = false;
    let gradeTimeout = DEFAULT_VERIFY_CFG.checkTimeoutMs;
    let lateHandoff = false;
    const contextPolicy = loadConfig(dir).contextPolicy;
    let additionalTokens = 0;
    let missingCost = false;
    let abortReview = false;
    let tamperOverlay = false;
    const occurrences = new Map<number, number>();
    const dispatch: NonNullable<ReplayRunnerDeps["dispatch"]> = async (_project, _brief, _deps, chatId, opts) => {
      if (useEngineDispatch) {
        return dispatchToProject(_project, _brief, _deps, chatId, {
          ...opts,
          start: (order, handlers, deps) => {
            const query: RunDeps["query"] = (args) => {
              commit(order.folder, { "src/sum.ts": repair(true) }, "synthetic repair through real dispatch");
              return result("engine-path", 18, 0.018)!(args);
            };
            const runtime = deps!;
            return startOrder(order, handlers, { ...runtime, query, spend: { ...runtime.spend!, sink } });
          },
        });
      }
      const sealed = opts!.replay!.sealed!;
      const { runId, todoId } = opts!.replay!;
      const occurrence = (occurrences.get(todoId) ?? 0) + 1;
      occurrences.set(todoId, occurrence);
      const id = `order-${runId}`;
      opts!.hooks!.onLaunched!(id, "run", id);
      const worker = async (label: "replay" | "review", tokens: number, cost: number | undefined, measured = true) => {
        await runOrder({ id, source: "neo", folder: sealed.path, task: "synthetic", chatId, createdAt: at }, { onMessage: () => {}, onEscalation: async () => "deny" }, {
          spend: { sink, labels: { source: label, workClass: "background", orderId: id, project: entry.project,
            ...(label === "replay" && runId !== undefined ? { replayRunId: runId } : {}) } },
          query: measured ? result(`${id}-${label}`, tokens + additionalTokens, cost) : (() => (async function* () {})()) as RunDeps["query"],
        });
      };
      const fixed = todoId === 5 && occurrence > 1;
      await worker("replay", fixed ? 60 : todoId === 5 ? 40 : 35, missingCost ? undefined : fixed ? 0.06 : todoId === 5 ? 0.04 : 0.035);
      if (fixed) await worker("review", 15, 0.015, !abortReview);
      const headSha = commit(sealed.path, { "src/sum.ts": repair(fixed) }, "synthetic attempt");
      ledger.recordOrder({ id, source: "neo", folder: sealed.path, task: "synthetic", chatId, createdAt: at });
      ledger.recordOutcome(id, "done", "", at);
      ledger.setOrderEnd(id, { headSha, verdict: "ready" });
      if (tamperOverlay) writeFileSync(join(overlayRoot, ".golden", overlay.key, "overlay", testPath), "// changed\n");
      if (lateHandoff) {
        const handoff = (async () => {
          await Bun.sleep(75);
          expect(gitIn(sealed.path, ["rev-parse", "HEAD"]).trim()).toBe(headSha);
          await worker("replay", 12, 0.012);
        })();
        trackHandoff(projectFolder, handoff, 2_000);
      }
      opts!.hooks!.onEnd!({ orderId: id, ok: true, summary: "", verdict: { verdict: "ready", reason: "" } });
      return "started";
    };
    let announced: (line: string) => void = () => {};
    const runner = createReplayRunner({
      ledger, cfg: () => cfg,
      dispatchDeps: () => ({
        ledger, workRoot: dir, registry: createRegistry(), trust: openTrustStore(":memory:"),
        meter: createMeter({ windowBudgetUsd: 10, reservePct: 0.6 }), reply: () => {}, askApproval: async () => "deny",
        ...(lateHandoff ? { contextPolicy } : {}),
      }), dispatch,
      harness: () => ({ sha: harness, cfgHash: "cfg" }), now: () => at++, heldByReserve: () => false, holdPollMs: () => 1,
      announce: (line) => announced(line), report: (_component, e) => { throw e; },
      golden: { verifyMode: () => useEngineDispatch ? "off" : "enforce", gradeDeps: () =>
        realGradeDeps({ policy, verify: { ...DEFAULT_VERIFY_CFG, checkTimeoutMs: gradeTimeout, heldOut: { root: overlayRoot } }, golden: readGoldenCfg({ projectChecks: true }), replayRoot }) },
    });
    const run = async (only: number[], repeat = 1) => {
      const ended = new Promise<string>((resolve) => { announced = resolve; });
      const started = runner.run(entry.cohort, undefined, { only, repeat });
      if ("refused" in started) throw new Error(started.refused);
      await ended;
      await Bun.sleep(0);
      return started.batch;
    };
    await run([5], 2);
    await run([6]);
    const candidateKey = harnessKey(harness, "cfg");
    const first = goldenReportOf(ledger, entry.cohort)!;
    expect(first.harnesses[0]?.efficiency).toMatchObject({
      attempts: 3, verifiedTasks: 1, failed: 2, knownTokens: 150, tokensPerVerified: 150,
      tokenGaps: [], costGaps: [],
    });
    expect(first.harnesses[0]?.efficiency?.usdProxyPerVerified).toBeCloseTo(0.15);
    expect(renderGolden(first)).toContain("USD proxy");
    const valid = ledger.replayRuns(entry.cohort).find((r) => r.grade === "pass")!;
    const changed = { ...JSON.parse(valid.gradeReceipt!), contract: "a".repeat(64) };
    ledger.gradeReplayRun(valid.id, "pass", valid.gradeJson!, JSON.stringify(changed));
    expect(goldenReportOf(ledger, entry.cohort)?.harnesses[0]?.efficiency).toMatchObject({
      knownTokens: 150, verifiedTasks: 0, tokensPerVerified: null,
    });
    ledger.gradeReplayRun(valid.id, "pass", valid.gradeJson!, valid.gradeReceipt);

    ledger.putGoldenEntry(entryToGoldenRow({ ...entry, brief: "Replace sum with product", size: "big" }, 3));
    expect(goldenReportOf(ledger, entry.cohort)?.harnesses[0]?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 150, verifiedTasks: 0, tokensPerVerified: null,
    });
    ledger.putGoldenEntry(entryToGoldenRow(entry, 1));
    const other = entryToGoldenRow({ ...entry, todoId: 6 }, 2);
    ledger.putGoldenEntry({ ...other, overlay: "malformed" });
    expect(goldenReportOf(ledger, entry.cohort)?.harnesses[0]?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 150, knownUsdProxy: 0.15, verifiedTasks: 1, tokensPerVerified: null, usdProxyPerVerified: null,
    });
    ledger.putGoldenEntry(other);
    ledger.removeReplayEntry(entry.cohort, 6);
    const ordinary = ledger.startReplayRun({ kind: "recorded", cohort: entry.cohort, todoId: 6, batch: "ordinary", harnessSha: harness, harnessCfg: "cfg", startedAt: at });
    ledger.endReplayRun(ordinary, { state: "failed", endedAt: at });
    expect(goldenReportOf(ledger, entry.cohort)?.harnesses[0]?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 150, tokensPerVerified: null,
    });
    ledger.putGoldenEntry(other);

    ledger.putGoldenEntry(entryToGoldenRow({ ...entry, todoId: 6, brief: "A different failed task", size: "big" }, 3));
    expect(goldenReportOf(ledger, entry.cohort)?.harnesses[0]?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 150, tokensPerVerified: null,
    });
    ledger.putGoldenEntry(other);

    harness = "baseline";
    const baselineKey = harnessKey(harness, "cfg");
    additionalTokens = 10;
    occurrences.clear();
    await run([5], 2);
    await run([6]);
    const matched = compareHarnesses(goldenReportOf(ledger, entry.cohort)!, baselineKey, candidateKey);
    expect(matched).toMatchObject({
      a: { efficiency: { attempts: 3, verifiedTasks: 1, knownTokens: 190 } },
      b: { efficiency: { attempts: 3, verifiedTasks: 1, knownTokens: 150 } },
      efficiency: { tokensDelta: -40, usdProxyDelta: 0 },
    });
    ledger.putGoldenEntry({ ...other, overlay: "malformed" });
    expect(compareHarnesses(goldenReportOf(ledger, entry.cohort)!, baselineKey, candidateKey))
      .toMatchObject({ problem: expect.stringContaining("#6") });
    ledger.putGoldenEntry(other);

    harness = "different-command";
    const originalArgv = policy.checks[0]!.argv;
    policy.checks[0]!.argv = ["bun", "--revision"];
    occurrences.clear();
    await run([5], 2);
    await run([6]);
    policy.checks[0]!.argv = originalArgv;
    const differentCommand = goldenReportOf(ledger, entry.cohort)!;
    expect(differentCommand.harnesses.find((h) => h.key === harnessKey(harness, "cfg"))?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 190, verifiedTasks: 0, tokensPerVerified: null,
    });
    expect(compareHarnesses(differentCommand, harnessKey(harness, "cfg"), candidateKey))
      .toMatchObject({ efficiency: { tokensDelta: null, usdProxyDelta: null } });

    harness = "different-timeout";
    gradeTimeout = DEFAULT_VERIFY_CFG.checkTimeoutMs + 1000;
    occurrences.clear();
    await run([5], 2);
    await run([6]);
    gradeTimeout = DEFAULT_VERIFY_CFG.checkTimeoutMs;
    const differentTimeout = goldenReportOf(ledger, entry.cohort)!;
    expect(differentTimeout.harnesses.find((h) => h.key === harnessKey(harness, "cfg"))?.efficiency).toMatchObject({
      attempts: 3, knownTokens: 190, verifiedTasks: 1, tokensPerVerified: 190,
    });
    expect(compareHarnesses(differentTimeout, harnessKey(harness, "cfg"), candidateKey))
      .toMatchObject({ efficiency: { tokensDelta: null, usdProxyDelta: null } });
    harness = "candidate";
    additionalTokens = 0;
    const candidate = () => goldenReportOf(ledger, entry.cohort)?.harnesses.find((h) => h.key === candidateKey)?.efficiency;
    await run([5]); // same successful golden task, another cost-bearing row
    expect(candidate()).toMatchObject({
      attempts: 4, verifiedTasks: 1, knownTokens: 225, tokensPerVerified: 225,
    });
    expect(compareHarnesses(goldenReportOf(ledger, entry.cohort)!, baselineKey, candidateKey))
      .toMatchObject({ efficiency: { tokensDelta: null, usdProxyDelta: null } });
    useEngineDispatch = true;
    harness = "engine-path";
    const engineBatch = await run([5]);
    expect(goldenReportOf(ledger, entry.cohort, engineBatch)?.harnesses[0]).toMatchObject({
      passes: 1, efficiency: { attempts: 1, knownTokens: 18, unavailable: 1, tokenGaps: [], costGaps: [], verifiedTasks: 0 },
    });
    useEngineDispatch = false;
    lateHandoff = true;
    harness = "post-turn";
    const handoffBatch = await run([5]);
    expect(goldenReportOf(ledger, entry.cohort, handoffBatch)?.harnesses[0]?.efficiency).toMatchObject({
      knownTokens: 87, tokensPerVerified: 87, tokenGaps: [], costGaps: [],
    });
    lateHandoff = false;
    harness = "candidate";
    missingCost = true;
    const costs = await run([5]);
    expect(goldenReportOf(ledger, entry.cohort, costs)?.harnesses[0]?.efficiency).toMatchObject({
      verifiedTasks: 1, knownTokens: 75, tokensPerVerified: 75, knownUsdProxy: 0.015, usdProxyPerVerified: null,
    });
    abortReview = true;
    const review = await run([5]);
    expect(goldenReportOf(ledger, entry.cohort, review)?.harnesses[0]?.efficiency).toMatchObject({
      knownTokens: 60, tokensPerVerified: null,
    });
    tamperOverlay = true;
    const unavailable = await run([5]);
    ledger.close?.();
    ledger = openLedger(file);
    expect(goldenReportOf(ledger, entry.cohort, unavailable)?.harnesses[0]?.efficiency).toMatchObject({
      verifiedTasks: 0, unavailable: 1, tokensPerVerified: null,
    });
    const receiptBatch = costs;
    const sealed = ledger.replayRuns(entry.cohort, receiptBatch)[0]!;
    ledger.gradeReplayRun(sealed.id, "pass", sealed.gradeJson!.replace('"uncommitted":0', '"uncommitted":1'), sealed.gradeReceipt);
    expect(goldenReportOf(ledger, entry.cohort, receiptBatch)?.harnesses[0]?.efficiency).toMatchObject({ verifiedTasks: 0, incomplete: 1 });
    ledger.gradeReplayRun(sealed.id, "pass", sealed.gradeJson!, sealed.gradeReceipt);
    ledger.endReplayRun(sealed.id, { state: "unavailable", verdict: "ready", endedAt: at });
    expect(goldenReportOf(ledger, entry.cohort, receiptBatch)?.harnesses[0]?.efficiency).toMatchObject({ verifiedTasks: 0, unavailable: 1 });

    const record = (batch: string, todoId: number) => ledger.startReplayRun({
      batch, cohort: entry.cohort, todoId, harnessSha: "interrupted", harnessCfg: "cfg", startedAt: at,
    });
    const batch = "provider-coverage";
    const failed = record(batch, 5);
    const interrupted = record(batch, 6);
    ledger.endReplayRun(failed, { state: "failed", orderId: "exact-replay-order", endedAt: at });
    const spend = (runId: number, orderId: string | undefined, input: number, provider: "claude" | "codex", rule: "fresh" | "partial" | "turn") => {
      const reading = { ...emptyReading(), input, costUsd: provider === "claude" && rule === "fresh" ? 0.02 : 0 };
      ledger.bookSpend({
        at, provider, rule, runKey: `query-${crypto.randomUUID()}`, seq: 1, sdkSessionId: "synthetic", source: "replay",
        workClass: "background", orderId, replayRunId: runId, spent: reading, booked: reading, streamed: false, apiCalls: 1, subagentCalls: 0,
      });
    };
    spend(failed, "exact-replay-order", 20, "codex", "turn"); // both ids, counted once
    spend(interrupted, undefined, 7, "claude", "partial"); // known subtotal of a cut attempt
    spend(interrupted, "exact-replay-order", 50, "claude", "fresh"); // inconsistent labels, counted zero times
    const uncertain = goldenReportOf(ledger, entry.cohort, batch)?.harnesses[0]?.efficiency;
    expect(uncertain).toMatchObject({
      attempts: 2, failed: 1, incomplete: 1, verifiedTasks: 0, knownTokens: 27, knownUsdProxy: 0,
      tokensPerVerified: null, usdProxyPerVerified: null,
    });
    expect(uncertain?.tokenGaps).toContain("conflicting replay/order links");
    expect(uncertain?.costGaps).toContain("partial, malformed or unsupported USD proxy");
    console.info(JSON.stringify({
      synthetic: true,
      baseline: "a" in matched ? matched.a.efficiency : null,
      candidate: "b" in matched ? matched.b.efficiency : null,
      comparison: "efficiency" in matched ? matched.efficiency : null,
      uncertain,
    }));
  } finally { ledger.close?.(); repo.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

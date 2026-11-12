// W4 T15 (ADR-0090): replay core — entries, batches, replay deps, report. AC R.1, unit half of R.4, R.7.
import type { GitRunner } from "../src/engine/git-read";
import { test, expect, describe } from "bun:test";
import {
  buildEntry, runBatch, replayToolDeps, replayAskStub, compareBatches, renderReport, REPLAY_ASK_ANSWER, REPLAY_DEPS_CLASS,
  entryToRow, entryFromRow,
  type ReplayEntry, type ReplayLedger, type ReplayDeps, type ReplaySink, type ReplayOutcome,
} from "../src/engine/replay";
import { REPLAY_CHAT, SUB_CHAT, CUSTOMER_CHAT, SIDE_CHAT } from "../src/engine/chats";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import type { DispatchDeps } from "../src/engine/dispatch";
import type { ReplayRun, ReplayRunEnd, ReplayRunStart } from "../src/engine/ledger";

const OK_GIT: GitRunner = () => "";
const NO_GIT: GitRunner = () => undefined;

function fakeLedger(over: Record<string, unknown> = {}): ReplayLedger {
  const base = {
    todoById: (id: number) => (id === 7 ? { id: 7, project: "p", folder: "/f", brief: "fix it", workKind: "bug", size: "standard", acceptance: [{ id: "a1", text: "t", kind: "info" }] } : undefined),
    todoReplayFacts: () => ({ verdict: "ready", baseSha: "abc", policyHash: "h1", verifyMode: "enforce", orderIds: ["o1", "o2"], minutes: 12 }),
    interventionsFor: () => 3,
    orderTokens: (id: string) => (id === "o1" ? { input: 10, output: 5, cacheRead: 100, cacheCreation: 0 } : { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }),
    policyByHash: () => ({ hash: "h1" }),
    verifiedRows: () => [],
    verificationsForOrder: () => [],
  };
  return { ...base, ...over } as unknown as ReplayLedger;
}

describe("chats", () => {
  test("REPLAY_CHAT is -6 and distinct from the taken ids", () => {
    expect(REPLAY_CHAT).toBe(-6);
    expect(new Set([REPLAY_CHAT, SUB_CHAT, CUSTOMER_CHAT, SIDE_CHAT]).size).toBe(4);
  });
});

describe("buildEntry (R.1)", () => {
  test("a full entry fills every field", () => {
    const e = buildEntry(fakeLedger(), "c", 7, "bug", OK_GIT) as ReplayEntry;
    expect(e).toEqual({
      cohort: "c", todoId: 7, label: "bug", project: "p", folder: "/f", workKind: "bug", size: "standard", brief: "fix it",
      baseSha: "abc", policyHash: "h1", acceptance: [{ id: "a1", text: "t", kind: "info" }], verifyMode: "enforce",
      recorded: { verdict: "ready", tokens: 117, tokensSource: "journal", interventions: 3, minutes: 12, orderIds: ["o1", "o2"] },
    });
  });
  test("raw tokens come from the outcomes and the verifications when the journal is empty", () => {
    const l = fakeLedger({
      orderTokens: () => undefined,
      verifiedRows: () => [{ orderId: "o1", tokens: { input: 5, output: 5, cacheRead: 0, cacheCreation: 0 } }, { orderId: "zz", tokens: { input: 99, output: 0, cacheRead: 0, cacheCreation: 0 } }],
      verificationsForOrder: (id: string) => (id === "o1" ? [{ tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } }] : []),
    });
    const e = buildEntry(l, "c", 7, "feature", OK_GIT) as ReplayEntry;
    expect(e.recorded.tokensSource).toBe("raw");
    expect(e.recorded.tokens).toBe(12);
  });
  const skip = (over: Record<string, unknown>, git = OK_GIT, label: string = "bug") => buildEntry(fakeLedger(over), "c", 7, label as never, git) as { skip: string };
  test("each missing fact is a skip with its reason", () => {
    expect((buildEntry(fakeLedger(), "c", 8, "bug", OK_GIT) as { skip: string }).skip).toMatch(/no such todo/);
    expect(skip({ todoReplayFacts: () => ({ baseSha: "a", policyHash: "h", verifyMode: "observe", orderIds: ["o1"], minutes: 1 }) }).skip).toBe("no recorded verdict");
    expect(skip({ todoReplayFacts: () => ({ verdict: "ready", policyHash: "h", verifyMode: "observe", orderIds: ["o1"], minutes: 1 }) }).skip).toBe("no base commit");
    expect(skip({}, NO_GIT).skip).toMatch(/not in the repository/);
    expect(skip({ todoReplayFacts: () => ({ verdict: "ready", baseSha: "a", verifyMode: "observe", orderIds: ["o1"], minutes: 1 }) }).skip).toBe("no recorded policy");
    expect(skip({ policyByHash: () => undefined }).skip).toMatch(/policy body/);
    expect(skip({ todoReplayFacts: () => ({ verdict: "ready", baseSha: "a", policyHash: "h", orderIds: ["o1"], minutes: 1 }) }).skip).toBe("no recorded verify mode");
    expect(skip({ todoReplayFacts: () => ({ verdict: "ready", baseSha: "a", policyHash: "h", verifyMode: "observe", orderIds: ["o1"] }) }).skip).toBe("no recorded minutes");
    expect(skip({ orderTokens: () => undefined }).skip).toBe("no recorded tokens");
    expect(skip({}, OK_GIT, "nonsense").skip).toMatch(/label/);
    expect(skip({ todoById: () => ({ project: "p", folder: "/f", workKind: "bug", size: "standard", brief: "x", acceptance: [], createdBy: "customer" }) }).skip).toMatch(/customer/);
  });
  test("the base is checked in the todo's folder", () => {
    let seen: string[] = [];
    buildEntry(fakeLedger(), "c", 7, "bug", (folder, args) => { seen = [folder, ...args]; return ""; });
    expect(seen[0]).toBe("/f");
    expect(seen.join(" ")).toContain("abc");
  });
  test("row round trip; a corrupt row reads as undefined", () => {
    const e = buildEntry(fakeLedger(), "c", 7, "bug", OK_GIT) as ReplayEntry;
    expect(entryFromRow(entryToRow(e, 5))).toEqual(e);
    expect(entryFromRow({ ...entryToRow(e, 5), recorded: "junk" })).toBeUndefined();
    expect(entryFromRow({ ...entryToRow(e, 5), label: "nope" })).toBeUndefined();
  });
});

// ---- runBatch -------------------------------------------------------------------------------------------------
function batchHarness(opts: { enabled?: boolean; todos?: number[]; dispatch?: ReplayDeps["dispatch"]; stopAfter?: number; held?: number[] } = {}) {
  const todos = opts.todos ?? [1, 2, 3];
  const runs: ReplayRun[] = [];
  const log: string[] = [];
  const entries = todos.map((t) => {
    const e = buildEntry(fakeLedger({ todoById: () => ({ id: t, project: "p", folder: "/f", brief: "b" + t, workKind: "bug", size: "big", acceptance: [] }) }), "c", t, t === 2 ? "feature" : "bug", OK_GIT) as ReplayEntry;
    return entryToRow(e, 1);
  });
  const ledger = {
    replayEntries: () => entries,
    startReplayRun: (r: ReplayRunStart) => { runs.push({ ...r, id: runs.length + 1, state: "running" }); log.push("start" + r.todoId); return runs.length; },
    endReplayRun: (id: number, r: ReplayRunEnd) => { Object.assign(runs[id - 1]!, r); log.push("end" + runs[id - 1]!.todoId); },
  } as unknown as ReplayLedger;
  let ticks = 0;
  let done = 0;
  const heldSeq = [...(opts.held ?? [])];
  const d: ReplayDeps = {
    ledger,
    dispatch: opts.dispatch ?? (async (e) => { log.push("run" + e.todoId); done++; return { state: "done", verdict: "ready", tokens: 50, interventions: 1, minutes: 2 }; }),
    cfg: () => readReplayCfg({ enabled: opts.enabled ?? true }),
    harness: () => ({ sha: "sha1", cfgHash: "cfg1" }),
    now: () => 1000 + ticks,
    stopRequested: () => opts.stopAfter !== undefined && done >= opts.stopAfter,
    heldByReserve: () => (heldSeq.length ? heldSeq.shift() === 1 : false),
    sleep: async (ms) => { ticks += ms; log.push("sleep" + ms); },
    holdPollMs: 7,
  };
  return { d, runs, log };
}

describe("runBatch (R.3, R.6)", () => {
  test("refuses the whole batch when replay is off, and starts no run", async () => {
    const h = batchHarness({ enabled: false });
    const b = await runBatch("c", h.d);
    expect(b.refused).toMatch(/replay\.enabled/);
    expect(h.runs.length).toBe(0);
  });
  test("runs entries one at a time in order, one row each with the harness facts", async () => {
    const h = batchHarness();
    const b = await runBatch("c", h.d);
    expect(h.log.filter((l) => !l.startsWith("sleep"))).toEqual(["start1", "run1", "end1", "start2", "run2", "end2", "start3", "run3", "end3"]);
    expect(h.runs.every((r) => r.state === "done" && r.harnessSha === "sha1" && r.harnessCfg === "cfg1" && r.batch === b.batch)).toBe(true);
    expect(h.runs[1]!.label).toBe("feature");
    expect(b.counts.done).toBe(3);
    expect(b.stopped).toBe(false);
  });
  test("a label filter and an only list narrow the entries", async () => {
    const a = batchHarness();
    await runBatch("c", a.d, { label: "bug" });
    expect(a.runs.map((r) => r.todoId)).toEqual([1, 3]);
    const b = batchHarness();
    await runBatch("c", b.d, { only: [2] });
    expect(b.runs.map((r) => r.todoId)).toEqual([2]);
  });
  test("stop ends the batch after the current entry", async () => {
    const h = batchHarness({ stopAfter: 1 });
    const b = await runBatch("c", h.d);
    expect(h.runs.map((r) => r.todoId)).toEqual([1]);
    expect(b.stopped).toBe(true);
  });
  test("a hold waits on the injected clock, polling, and then runs", async () => {
    const h = batchHarness({ todos: [1], held: [1, 1, 0] });
    await runBatch("c", h.d);
    expect(h.log.filter((l) => l === "sleep7").length).toBe(2);
    expect(h.runs.length).toBe(1);
  });
  test("a stop during a hold ends the batch without a run", async () => {
    const h = batchHarness({ todos: [1], held: [1, 1, 1, 1] });
    let n = 0;
    h.d.stopRequested = () => ++n > 2;
    const b = await runBatch("c", h.d);
    expect(h.runs.length).toBe(0);
    expect(b.stopped).toBe(true);
  });
  test("repeat runs each entry n times", async () => {
    const h = batchHarness({ todos: [1, 2] });
    const b = await runBatch("c", h.d, { repeat: 2 });
    expect(h.runs.map((r) => r.todoId)).toEqual([1, 1, 2, 2]);
    expect(b.counts.done).toBe(4);
  });
  test("allowNext no ends the batch before the next run", async () => {
    const h = batchHarness();
    let asked = 0;
    h.d.allowNext = () => (++asked > 2 ? { ok: false, reason: "budget" } : { ok: true, reason: "" });
    const b = await runBatch("c", h.d);
    expect(h.runs.map((r) => r.todoId)).toEqual([1, 2]);
    expect(b.stopped).toBe(true);
    expect(b.stopReason).toBe("budget");
  });
  test("allowNext absent keeps today's order", async () => {
    const h = batchHarness();
    const b = await runBatch("c", h.d);
    expect(h.runs.map((r) => r.todoId)).toEqual([1, 2, 3]);
    expect(b.stopReason).toBeUndefined();
  });
  test("a throw gives a failed row with the reason, and the batch goes on", async () => {
    let n = 0;
    const h = batchHarness({ dispatch: async () => { if (++n === 1) throw new Error("boom"); return { state: "done", verdict: "ready" } as ReplayOutcome; } });
    const b = await runBatch("c", h.d);
    expect(h.runs[0]!.state).toBe("failed");
    expect(h.runs[0]!.detail).toContain("boom");
    expect(h.runs[1]!.state).toBe("done");
    expect(b.counts.failed).toBe(1);
  });
  test("a done outcome without a verdict is not a done row (fail closed)", async () => {
    const h = batchHarness({ todos: [1], dispatch: async () => ({ state: "done" }) });
    await runBatch("c", h.d);
    expect(h.runs[0]!.state).toBe("unavailable");
  });
  test("an unreadable entry row is skipped with a row; never throws on a ledger failure", async () => {
    const h = batchHarness({ todos: [1] });
    (h.d.ledger as unknown as { replayEntries: () => unknown }).replayEntries = () => { throw new Error("db down"); };
    const b = await runBatch("c", h.d);
    expect(b.refused).toMatch(/db down/);
  });
});

// ---- replayToolDeps -------------------------------------------------------------------------------------------
function sinkOf() {
  const s = { interventions: 0, replies: [] as string[], reports: [] as string[] };
  const sink: ReplaySink = {
    intervention: () => { s.interventions++; },
    reply: (_c, text) => { s.replies.push(text); },
    report: (_p, text) => { s.reports.push(text); },
  };
  return { s, sink };
}
function fullDeps(): DispatchDeps {
  const fn = () => undefined;
  const raw: Record<string, unknown> = {};
  for (const k of Object.keys(REPLAY_DEPS_CLASS)) raw[k] = { tag: k };
  raw.reply = fn;
  raw.askApproval = async () => "allow";
  raw.postDecision = async () => ({ chatId: 1, messageId: 2 });
  raw.history = { remember: () => ({ ok: true }), forget: async () => ({ ok: true }), search: async () => ({}) };
  raw.ledger = { queueDispatcherReport: () => 9, other: () => "kept" };
  return raw as unknown as DispatchDeps;
}

describe("replayToolDeps seams (T5)", () => {
  test("historyUntil drops a later hit and a hit with no time", async () => {
    const seen: Array<{ until?: number }> = [];
    const deps = fullDeps();
    (deps as unknown as { history: unknown }).history = {
      search: async (q: { until?: number }) => { seen.push(q); return { ok: true, mode: { meaning: "off" }, hits: [{ at: 5 }, { at: 50 }, {}] }; },
    };
    const out = replayToolDeps(deps, sinkOf().sink, { historyUntil: 10 });
    const r = (await out.history!.search({ query: "x", until: 99 })) as { hits: Array<{ at?: number }> };
    expect(r.hits).toEqual([{ at: 5 }]);
    expect(seen[0]!.until).toBe(10);
    await out.history!.search({ query: "x", until: 3 });
    expect(seen[1]!.until).toBe(3);
  });
  test("noCodebaseMemory removes the codebaseMemory dep", () => {
    const deps = fullDeps();
    expect(replayToolDeps(deps, sinkOf().sink).codebaseMemory).toBeDefined();
    expect(replayToolDeps(deps, sinkOf().sink, { noCodebaseMemory: true }).codebaseMemory).toBeUndefined();
  });
  test("REPLAY_DEPS_CLASS still covers every DispatchDeps key", () => {
    expect(REPLAY_DEPS_CLASS.codebaseMemory).toBeDefined();
    const out = replayToolDeps(fullDeps(), sinkOf().sink, { noCodebaseMemory: true }) as unknown as Record<string, unknown>;
    for (const k of Object.keys(REPLAY_DEPS_CLASS)) expect(k in out).toBe(true);
  });
});

describe("replayToolDeps (R.4)", () => {
  const deps = fullDeps();
  const { s, sink } = sinkOf();
  const out = replayToolDeps(deps, sink) as unknown as Record<string, unknown>;
  const src = deps as unknown as Record<string, unknown>;

  test("every DispatchDeps key is classified, and the result follows the class", () => {
    for (const [k, how] of Object.entries(REPLAY_DEPS_CLASS)) {
      if (how === "kept") expect(out[k]).toBe(src[k]);
      else if (how === "stripped") expect(out[k]).toBeUndefined();
      else expect(out[k]).toBeDefined();
    }
  });
  test("the side-effect deps are gone", () => {
    for (const k of ["mainWorkspaceRuntime", "notes", "projectMessage", "sendFile", "postPlan", "editPlan", "todo", "postDecision", "companyFolder", "governor"]) expect(out[k]).toBeUndefined();
  });
  test("escalations are denied and counted", async () => {
    const before = s.interventions;
    expect(await (out.askApproval as () => Promise<string>)()).toBe("deny");
    expect(s.interventions).toBe(before + 1);
  });
  test("a replay's auto-deny is no operator verdict: no correction row is recorded", async () => {
    const { patientApproval } = await import("../src/engine/escalation");
    const { noteDenyCorrection } = await import("../src/engine/escalation");
    const { openLedger } = await import("../src/engine/ledger");
    const ledger = openLedger(":memory:");
    expect(out.autoVerdicts).toBe(true);
    expect(out.corrections).toBeUndefined();
    // the wiring dispatch.ts / pipeline.ts use: onOperatorDeny is withheld when autoVerdicts is set
    const deny = await patientApproval(() => (out.askApproval as () => Promise<"allow" | "deny">)(), "r", {
      patience: { approvalRemindMs: 0, approvalTimeoutMs: 0 }, say: () => {},
      ...(out.autoVerdicts ? {} : { onOperatorDeny: () => noteDenyCorrection({ ledger, now: () => 1 }, { tool: "Bash", input: { command: "x" }, project: "p", folder: "/f" }) }),
    });
    expect(deny).toBe("deny");
    expect(ledger.correctionsSince(0).length).toBe(0);
  });
  test("the ask stub text answers and counts", () => {
    const before = s.interventions;
    expect(replayAskStub(sink)).toBe(REPLAY_ASK_ANSWER);
    expect(REPLAY_ASK_ANSWER).toBe("No operator in a replay: choose your recommended option, say so in your report, and continue.");
    expect(s.interventions).toBe(before + 1);
  });
  test("no decision is posted: postDecision is stripped; ask_operator and plans are counted through replayHooks", () => {
    expect(out.postDecision).toBeUndefined();
    const hooks = out.replayHooks as { ask: () => string; plans: (n: number) => void };
    const before = s.interventions;
    expect(hooks.ask()).toBe(REPLAY_ASK_ANSWER);
    hooks.plans(2);
    expect(s.interventions).toBe(before + 3);
  });
  test("remember and forget are refused, search is kept", async () => {
    const h = out.history as { remember: () => { ok: boolean }; forget: () => Promise<{ ok: boolean }>; search: () => unknown };
    expect(h.remember().ok).toBe(false);
    expect((await h.forget()).ok).toBe(false);
    expect(await (h.search as () => Promise<unknown>)()).toEqual({});
  });
  test("reply goes to the sink; the dispatcher report goes to the sink; other ledger calls pass through", () => {
    (out.reply as (c: number, t: string) => void)(1, "hello");
    expect(s.replies).toEqual(["hello"]);
    const l = out.ledger as { queueDispatcherReport: (p: string, t: string) => number; other: () => string };
    l.queueDispatcherReport("p", "result");
    expect(s.reports).toEqual(["result"]);
    expect(l.other()).toBe("kept");
  });
  test("the dispatcher link delivers nowhere", async () => {
    const link = out.dispatcher as { deliver: (t: string, o: { wake: boolean }) => boolean };
    expect(link.deliver("x", { wake: true })).toBe(true);
  });
});

// ---- compare / render -----------------------------------------------------------------------------------------
const entry = (todoId: number, label: ReplayEntry["label"], verdict: string, tokens: number, interventions = 1, minutes = 10): ReplayEntry => ({
  cohort: "c", todoId, label, project: "p", folder: "/f", workKind: "bug", size: "big", brief: "b", baseSha: "x", policyHash: "h", acceptance: [], verifyMode: "observe",
  recorded: { verdict: verdict as never, tokens, tokensSource: "journal", interventions, minutes, orderIds: ["o"] },
});
const run = (batch: string, todoId: number, o: Partial<ReplayRun> = {}): ReplayRun => ({
  id: todoId, batch, cohort: "c", todoId, label: "bug", harnessSha: "s-" + batch, harnessCfg: "cfg-" + batch, state: "done", verdict: "ready", tokens: 50, interventions: 1, minutes: 5, ...o,
});

describe("compareBatches and renderReport (R.7)", () => {
  const entries = [entry(1, "bug", "failed", 100), entry(2, "bug", "ready", 100), entry(3, "feature", "ready", 200), entry(4, "feature", "ready", 100), entry(5, "other", "failed", 100)];
  const runs: ReplayRun[] = [
    run("b1", 1, { verdict: "ready", tokens: 50 }),                                  // better
    run("b1", 2, { verdict: "failed", tokens: 150, interventions: 3 }),              // worse
    run("b1", 3, { verdict: "no_change_needed", tokens: 100, label: "feature" }),    // same (both solved)
    run("b1", 4, { state: "failed", verdict: undefined, tokens: undefined, label: "feature" }), // unavailable
    run("b1", 5, { state: "done", verdict: undefined, label: "other" }),             // missing verdict: never better
  ];
  const r = compareBatches(entries, runs);
  test("verdict changes follow solved = ready or no_change_needed", () => {
    const b = r.batches[0]!;
    expect(b.rows.map((x) => [x.todoId, x.change])).toEqual([[1, "better"], [2, "worse"], [3, "same"], [4, "unavailable"], [5, "unavailable"]]);
    expect(b.totals.better).toBe(1);
    expect(b.totals.worse).toBe(1);
    expect(b.totals.same).toBe(1);
    expect(b.totals.unavailable).toBe(2);
  });
  test("a missing fact is never better", () => {
    expect(r.batches[0]!.rows.find((x) => x.todoId === 5)!.change).not.toBe("better");
  });
  test("token change is in percent, null when a side is missing", () => {
    const rows = r.batches[0]!.rows;
    expect(rows[0]!.tokenChangePct).toBe(-50);
    expect(rows[1]!.tokenChangePct).toBe(50);
    expect(rows[3]!.tokenChangePct).toBeNull();
    expect(rows[1]!.interventionChange).toBe(2);
  });
  test("totals over entries with both token sides, and groups per label", () => {
    const t = r.batches[0]!.totals;
    expect(t.recordedTokens).toBe(100 + 100 + 200 + 100);
    expect(t.runTokens).toBe(50 + 150 + 100 + 50);
    expect(t.tokenChangePct).toBeCloseTo(-30);
    const g = r.batches[0]!.byLabel;
    expect(g.bug!.better).toBe(1);
    expect(g.bug!.worse).toBe(1);
    expect(g.feature!.same).toBe(1);
  });
  test("two batches keep their own sha and config hash", () => {
    const two = compareBatches(entries.slice(0, 1), [run("b1", 1), run("b2", 1, { verdict: "failed" })]);
    expect(two.batches.map((b) => [b.batch, b.harnessSha, b.harnessCfg])).toEqual([["b1", "s-b1", "cfg-b1"], ["b2", "s-b2", "cfg-b2"]]);
    expect(two.batches[1]!.rows[0]!.change).toBe("same");
  });
  test("fresh-start cache share is summed per batch, null with no data", () => {
    const x = compareBatches(entries.slice(0, 2), [run("b1", 1, { freshCacheRead: 30, freshInputSide: 100 }), run("b1", 2, { freshCacheRead: 10, freshInputSide: 100 })]);
    expect(x.batches[0]!.totals.freshCacheShare).toBeCloseTo(0.2);
    expect(r.batches[0]!.totals.freshCacheShare).toBeNull();
  });
  test("a recorded run that did not solve stays 'same' when the run does not solve either", () => {
    const x = compareBatches([entry(1, "bug", "failed", 10)], [run("b1", 1, { verdict: "blocked" })]);
    expect(x.batches[0]!.rows[0]!.change).toBe("same");
  });
  test("render lists the batch, counts and numbers as LTR isolates", () => {
    const text = renderReport(r);
    expect(text).toContain("b1");
    expect(text).toContain("s-b1");
    expect(text).toMatch(/better/);
    expect(text).toContain("⁦");
  });
  test("render of an empty report says so", () => {
    expect(renderReport(compareBatches([], []))).toMatch(/no replay runs/i);
  });
});

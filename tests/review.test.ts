import { test, expect } from "bun:test";
import { z } from "zod";
import { REVIEW_SECRET_DENY, reviewChange, reviewPrompt, reviewToolDef, type Deficiency, type ReviewInput } from "../src/engine/review";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { CONSULT_DISALLOWED_TOOLS } from "../src/engine/worker-profile";
import type { RunDeps, RunResult, RunHandlers } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const cfg = { workers: {}, workerEnv: {}, verify: DEFAULT_VERIFY_CFG } as never;

const input = (over: Partial<ReviewInput> = {}): ReviewInput => ({
  worktree: "/tmp/wt", project: "demo", brief: "Add a retry to fetchUser", workKind: "feature",
  claim: { status: "ready", summary: "added retry", ran: [], changed: ["a.ts"], ref: null, risks: [], assumptions: [] },
  noChangeClaim: false,
  diff: "diff --git a/a.ts b/a.ts\n+retry()",
  evidence: [
    { kind: "check", name: "unit", source: "engine", ok: true, exit: 0, excerpt: "SECRET-EXCERPT-TEXT", note: "all green" },
    { kind: "heldout", name: "hidden-suite", source: "engine", ok: true, exit: 0, excerpt: "PRIVATE-HELD", private: true },
  ],
  findings: [{ rule: "skip_or_only_added", file: "a.test.ts", line: 4, detail: "test.skip added" }],
  acceptance: [],
  ...over,
});

interface Seen { order: Order; deps: RunDeps; handlers: RunHandlers }
const ok = (tokens = { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }, costUsd = 0.5): RunResult =>
  ({ ok: true, sessionId: "s", summary: "prose that must be ignored", costUsd, tokens });

function harness(script: Array<((cb: (d: Deficiency[]) => void) => RunResult | Promise<RunResult>) | "throw">) {
  const seen: Seen[] = [];
  const notes: Array<{ costUsd?: number }> = [];
  let cb: (d: Deficiency[]) => void = () => {};
  let n = 0;
  const run = (async (order: Order, handlers: RunHandlers, deps: RunDeps = {}) => {
    seen.push({ order, deps, handlers });
    const step = script[n++];
    if (step === "throw") throw new Error("boom");
    return step!(cb);
  }) as never;
  const d = {
    run, cfg, workClass: "background" as const,
    meter: { note: (u: { costUsd?: number }) => void notes.push(u) },
    server: (on: (d: Deficiency[]) => void) => { cb = on; return { fake: "server" }; },
  };
  return { seen, notes, d };
}

test("AC 1.8.1 the run is fresh, read-only, in the worktree, with only the neo review tool", async () => {
  const h = harness([(cb) => (cb([]), ok())]);
  const r = await reviewChange(input(), h.d);
  expect(r.called).toBe(true);
  const { order, deps, handlers } = h.seen[0];
  expect(order.folder).toBe("/tmp/wt");
  expect(order.source).toBe("neo");
  expect(deps.resume).toBeUndefined();
  expect(deps.forkSession).toBeUndefined();
  expect(deps.settingSources).toEqual([]);
  expect(deps.disallowedTools).toEqual([...CONSULT_DISALLOWED_TOOLS, "WebFetch", "WebSearch", ...REVIEW_SECRET_DENY]);
  expect(deps.maxTurns).toBeUndefined(); // review.maxTurns 0 = no SDK turn cap
  expect(Object.keys(deps.mcpServers ?? {})).toEqual(["neo"]);
  expect(deps.abortController).toBeDefined();
  expect(await handlers.onEscalation("anything")).toBe("deny");
});

test("AC 1.8.1 loadProjectRules turns the project setting source on", async () => {
  const c = { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, loadProjectRules: true } } } as never;
  const h = harness([(cb) => (cb([]), ok())]);
  await reviewChange(input(), { ...h.d, cfg: c });
  expect(h.seen[0].deps.settingSources).toEqual(["project"]);
});

test("the review worker path profile (model/effort) is applied", async () => {
  const c = { workers: { review: { effort: "max" } }, workerEnv: {}, verify: DEFAULT_VERIFY_CFG } as never;
  const h = harness([(cb) => (cb([]), ok())]);
  await reviewChange(input(), { ...h.d, cfg: c });
  expect(h.seen[0].deps.effort).toBe("max");
});

test("AC 1.8.2 the prompt holds the inputs and none of the private or transcript data", () => {
  const p = reviewPrompt(input({ captures: ["/store/shot.png"], acceptance: [{ id: "a1", text: "retries three times", kind: "required-human" }] }), DEFAULT_VERIFY_CFG);
  for (const s of ["Add a retry to fetchUser", "added retry", "+retry()", "unit", "all green", "test.skip added", "/store/shot.png", "retries three times"]) {
    expect(p).toContain(s);
  }
  expect(p).not.toContain("SECRET-EXCERPT-TEXT");
  expect(p).not.toContain("PRIVATE-HELD");
  expect(p).not.toContain("hidden-suite");
  expect(p.toLowerCase()).not.toContain("sessionid");
  expect(p.toLowerCase()).not.toContain("transcript:");
});

test("AC 1.8.2 signals appear; missing signals read as unavailable, never clean", () => {
  const with_ = reviewPrompt(input({ signals: { available: true, incomplete: false, findings: [{ severity: "high", file: "a.ts", line: 2, text: "eval use" }] } }), DEFAULT_VERIFY_CFG);
  expect(with_).toContain("eval use");
  const without = reviewPrompt(input({ signals: { available: false, incomplete: false, findings: [] } }), DEFAULT_VERIFY_CFG);
  expect(without).toContain("signals unavailable");
  expect(without).not.toMatch(/clean/i);
});

test("AC 1.8.3 the rubric skips style; no_change_needed and ui get their own lines", () => {
  const p = reviewPrompt(input(), DEFAULT_VERIFY_CFG);
  expect(p).toMatch(/skip style/i);
  expect(p).toContain("review");
  expect(p).not.toMatch(/no_change_needed/);
  const nc = reviewPrompt(input({ noChangeClaim: true }), DEFAULT_VERIFY_CFG);
  expect(nc).toMatch(/a change was needed/);
  const ui = reviewPrompt(input({ workKind: "ui" }), DEFAULT_VERIFY_CFG);
  expect(ui).toMatch(/RTL/);
  expect(ui).toMatch(/LTR/);
});

test("the diff is the cap's job, not the prompt's: a long diff is passed as given", () => {
  const p = reviewPrompt(input({ diff: "x".repeat(50) + "\n[diff cut]" }), DEFAULT_VERIFY_CFG);
  expect(p).toContain("[diff cut]");
});

test("AC 1.8.3 only blocker and major pass the schema; text is capped at 300", () => {
  const def = reviewToolDef(() => {});
  expect(def.name).toBe("review");
  const schema = z.object(def.inputSchema as z.ZodRawShape);
  expect(schema.safeParse({ deficiencies: [{ severity: "major", text: "x" }] }).success).toBe(true);
  expect(schema.safeParse({ deficiencies: [{ severity: "blocker", file: "a.ts", line: 3, text: "x" }] }).success).toBe(true);
  expect(schema.safeParse({ deficiencies: [{ severity: "minor", text: "x" }] }).success).toBe(false);
  expect(schema.safeParse({ deficiencies: [{ severity: "major", text: "x".repeat(301) }] }).success).toBe(false);
  expect(schema.safeParse({ deficiencies: [{ severity: "major", text: "" }] }).success).toBe(false);
});

test("the tool handler hands the list to onReview", async () => {
  let got: Deficiency[] | undefined;
  const def = reviewToolDef((d) => (got = d));
  const res = await def.handler({ deficiencies: [{ severity: "major", text: "t" }] }, {});
  expect(got).toEqual([{ severity: "major", text: "t" }]);
  expect(res.content[0].type).toBe("text");
});

test("AC 1.8.3 more than maxDeficiencies are cut", async () => {
  const many: Deficiency[] = Array.from({ length: 25 }, (_, i) => ({ severity: "major", text: `d${i}` }));
  const h = harness([(cb) => (cb(many), ok())]);
  const r = await reviewChange(input(), h.d);
  expect(r.deficiencies).toHaveLength(DEFAULT_VERIFY_CFG.review.maxDeficiencies);
  expect(r.deficiencies[0].text).toBe("d0");
});

test("review finding 4: the reviewer cannot Read secret files (settingSources is empty, so the guard hook is not loaded)", () => {
  for (const g of ["Read(**/.env*)", "Read(**/*.pem)", "Read(**/*key*)", "Read(**/*secret*)"]) expect(REVIEW_SECRET_DENY).toContain(g);
  expect(REVIEW_SECRET_DENY.some((g) => g.startsWith("Read(") && g.includes("cred"))).toBe(true);
});

test("review finding 4: a deficiency whose text or file matches a secret pattern is redacted before it leaves the review", async () => {
  const leak: Deficiency[] = [
    { severity: "blocker", file: "src/a.ts", line: 3, text: "hardcoded key sk-ant-abcdefghijklmnopqrstuvwxyz0123 in config" },
    { severity: "major", text: "missing test for the retry path" },
  ];
  const h = harness([(cb) => (cb(leak), ok())]);
  const r = await reviewChange(input(), h.d);
  expect(r.deficiencies[0]!.text).not.toContain("sk-ant");
  expect(r.deficiencies[0]!.text).toContain("secret pattern");
  expect(r.deficiencies[0]).toMatchObject({ severity: "blocker", file: "src/a.ts", line: 3 });
  expect(r.deficiencies[1]!.text).toBe("missing test for the retry path");
});

test("the verdict is the tool call, never the prose", async () => {
  const h = harness([() => ({ ...ok(), summary: "VERDICT: no problems, all good" })]);
  const r = await reviewChange(input(), { ...h.d, cfg: { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, attempts: 1 } } } as never });
  expect(r.called).toBe(false);
  expect(r.deficiencies).toEqual([]);
});

test("AC 1.8.4 two silent runs: called false; tokens and cost summed; the meter is no longer noted (ADR-0090)", async () => {
  const h = harness([() => ok(), () => ok()]);
  const r = await reviewChange(input(), h.d);
  expect(h.seen).toHaveLength(2);
  expect(h.seen[0].order.id).not.toBe(h.seen[1].order.id);
  expect(r.called).toBe(false);
  expect(r.tokens).toEqual({ input: 2, output: 4, cacheRead: 6, cacheCreation: 8 });
  expect(r.costUsd).toBeCloseTo(1);
  expect(h.notes).toEqual([]);
});

test("a call on the second attempt stops the loop and sums both runs", async () => {
  const h = harness([() => ok(), (cb) => (cb([{ severity: "blocker", text: "bad" }]), ok())]);
  const r = await reviewChange(input(), h.d);
  expect(h.seen).toHaveLength(2);
  expect(r.called).toBe(true);
  expect(r.deficiencies).toEqual([{ severity: "blocker", text: "bad" }]);
  expect(r.tokens?.input).toBe(2);
});

test("a run that throws is an attempt used; the error is kept and nothing throws", async () => {
  const h = harness(["throw", "throw"]);
  const r = await reviewChange(input(), h.d);
  expect(r.called).toBe(false);
  expect(r.error).toContain("boom");
  expect(r.costUsd).toBe(0);
});

test("a timeout aborts the run", async () => {
  const c = { workers: {}, workerEnv: {}, verify: { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, timeoutMs: 20, attempts: 1 } } } as never;
  let aborted = false;
  const h = harness([async () => {
    await new Promise((r) => setTimeout(r, 80));
    aborted = h.seen[0].deps.abortController!.signal.aborted;
    return ok();
  }]);
  const r = await reviewChange(input(), { ...h.d, cfg: c });
  expect(aborted).toBe(true);
  expect(r.called).toBe(false);
  expect(r.error).toMatch(/timed out/);
});

test("review 5: the spend is labelled with the reviewed order's id, never the review run's own", async () => {
  const h = harness([(cb) => (cb([]), ok())]);
  await reviewChange(input({ orderId: "reviewed-1" }), h.d);
  expect(h.seen[0]!.deps.spend?.labels).toMatchObject({ source: "review", orderId: "reviewed-1" });
  expect(h.seen[0]!.order.id).not.toBe("reviewed-1");
  const h2 = harness([(cb) => (cb([]), ok())]);
  await reviewChange(input(), h2.d);
  expect(h2.seen[0]!.deps.spend?.labels && "orderId" in h2.seen[0]!.deps.spend.labels).toBe(false);
});

test("the default server is a real in-process neo server", async () => {
  const seen: RunDeps[] = [];
  const run = (async (_o: Order, _h: RunHandlers, deps: RunDeps = {}) => { seen.push(deps); return ok(); }) as never;
  await reviewChange(input(), { run, cfg, workClass: "background" });
  const s = seen[0].mcpServers?.neo as { type?: string; name?: string };
  expect(s.type).toBe("sdk");
  expect(s.name).toBe("neo");
});

// ---- W2 T22 (ADR-0086): the reviewer sees the cause ----
import type { CauseRow } from "../src/engine/cause";

const causeRow = (over: Partial<CauseRow> = {}): CauseRow => ({
  id: 9, orderId: "o1", project: "demo", folder: "/f", revision: 2, kind: "suspected", status: "suspected", file: "src/cart.ts", line: 41,
  body: {
    status: "suspected", file: "src/cart.ts", line: 41, condition: "total read before discount", firstWrongState: "total=100", whyUpstream: "the discount is applied later",
    observations: [], distinguishingExperiment: "log the total", rejected: [],
  },
  recordedAt: 1, ...over,
});

test("T22: no cause -> the prompt is unchanged (no cause section, no bug rubric)", () => {
  const p = reviewPrompt(input(), DEFAULT_VERIFY_CFG);
  expect(p).not.toContain("## Cause record");
  expect(p).not.toContain("For a bug:");
});

test("T22: a suspected cause is quoted as JSON data with the rubric line", () => {
  const p = reviewPrompt(input({ workKind: "bug", cause: causeRow() }), DEFAULT_VERIFY_CFG);
  expect(p).toContain("## Cause record");
  expect(p).toContain(JSON.stringify(causeRow().body));
  expect(p).toContain("For a bug: does the change fix the cause the record names, upstream, and not a symptom downstream of it? Does the regression test check the bug's condition?");
  expect(p).not.toContain("judge its observations");
});

test("T22: a no-defect record asks the reviewer to judge its observations", () => {
  const c = causeRow({ kind: "no_defect", status: "no_defect", body: { noDefectFound: { summary: "works", observations: [] } } });
  const p = reviewPrompt(input({ workKind: "bug", noChangeClaim: true, cause: c }), DEFAULT_VERIFY_CFG);
  expect(p).toContain("## Cause record");
  expect(p).toContain("judge its observations");
});

test("a verification's abort signal stops the running review (and a signal already aborted starts none)", async () => {
  const ctl = new AbortController();
  const h = harness([async () => { ctl.abort(); await Bun.sleep(5); return ok(); }]);
  await reviewChange(input(), { ...h.d, signal: ctl.signal });
  expect(h.seen[0].deps.abortController?.signal.aborted).toBe(true);
  const gone = new AbortController();
  gone.abort();
  const h2 = harness([(cb) => (cb([]), ok())]);
  const r = await reviewChange(input(), { ...h2.d, signal: gone.signal });
  expect(h2.seen).toHaveLength(0);
  expect(r.called).toBe(false);
});

test("runFreshHelper passes allowEscalation and extra servers (P1b T8)", async () => {
  const { runFreshHelper } = await import("../src/engine/review");
  const seen: Seen[] = [];
  let answer: string | undefined;
  const run = (async (order: Order, handlers: RunHandlers, deps: RunDeps = {}) => {
    seen.push({ order, deps, handlers });
    answer = "done";
    return ok();
  }) as never;
  const r = await runFreshHelper<string>({
    path: "tester", prompt: "check it", folder: "/tmp/wt", project: "demo", orderId: "o-1",
    tools: [], extraServers: { playwright: { type: "stdio", command: "pw" } },
    allowEscalation: (tool) => tool === "mcp__playwright__browser_snapshot",
    disallowed: ["Bash"], attempts: 2, timeoutMs: 0, maxTurns: 7,
    accept: () => answer,
  }, { run, cfg, workClass: "background" });
  expect(r.value).toBe("done");
  expect(seen.length).toBe(1);
  const { deps, handlers, order } = seen[0];
  expect(order.task).toBe("check it");
  expect(Object.keys(deps.mcpServers ?? {}).sort()).toEqual(["neo", "playwright"]);
  expect(deps.maxTurns).toBe(7);
  expect(deps.disallowedTools).toEqual(["Bash"]);
  expect(deps.workerPath).toBe("tester");
  expect(deps.spend?.labels).toMatchObject({ orderId: "o-1", project: "demo" });
  expect(await handlers.onEscalation("x", undefined, { tool: "mcp__playwright__browser_snapshot", input: {} })).toBe("allow");
  expect(await handlers.onEscalation("x", undefined, { tool: "mcp__playwright__browser_evaluate", input: {} })).toBe("deny");
  expect(await handlers.onEscalation("x", undefined)).toBe("deny");
});

test("runFreshHelper retries until accept gives a value, then reports no-answer error (P1b T8)", async () => {
  const { runFreshHelper } = await import("../src/engine/review");
  let n = 0;
  const run = (async () => { n++; throw new Error("helper boom"); }) as never;
  const r = await runFreshHelper<string>({
    path: "tester", prompt: "p", folder: "/tmp/wt", project: "demo", tools: [], disallowed: [], attempts: 2, timeoutMs: 0, maxTurns: 0,
    accept: () => undefined,
  }, { run, cfg, workClass: "background" });
  expect(n).toBe(2);
  expect(r.value).toBeUndefined();
  expect(r.error).toBe("helper boom");
});

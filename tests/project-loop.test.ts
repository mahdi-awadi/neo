import { test, expect } from "bun:test";
import { runProjectLoop } from "../src/engine/project-loop";
import { loopBrief } from "../src/engine/standing-rules";
import type { RunResult } from "../src/engine/session-runner";

const ok = (sessionId: string, costUsd = 0): RunResult => ({ ok: true, sessionId, summary: "", costUsd });

test("runProjectLoop runs the worker until the goal passes, resuming each time", async () => {
  const checks = [false, false, true];
  let ci = 0;
  let runs = 0;
  const resumes: Array<string | undefined> = [];
  const out = await runProjectLoop(
    { folder: "/p/gold", prompt: "make tests pass", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 5 } },
    {
      run: async (_o, h, d) => {
        runs++;
        resumes.push(d?.resume);
        h.onMessage("working");
        return ok(`s${runs}`);
      },
      check: async () => ({ met: checks[ci++] ?? true, detail: "c" }),
    },
  );
  expect(out.met).toBe(true);
  expect(runs).toBe(2);
  expect(resumes).toEqual([undefined, "s1"]); // first fresh, then resume the prior session
});

test("loop workers auto-deny risky escalations (no autonomous push/deploy)", async () => {
  let decision: "allow" | "deny" | undefined;
  await runProjectLoop(
    { folder: "/p/gold", prompt: "x", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 1 } },
    {
      run: async (_o, h) => {
        decision = await h.onEscalation("git push");
        return ok("s");
      },
      check: async () => ({ met: false, detail: "" }),
    },
  );
  expect(decision).toBe("deny");
});

test("runProjectLoop routes worker text to onMessage, engine progress to onProgress", async () => {
  const messages: string[] = [];
  const progress: string[] = [];
  await runProjectLoop(
    {
      folder: "/p",
      prompt: "x",
      goal: { kind: "command", command: ["true"] },
      bounds: { maxIterations: 1 },
      onMessage: (t) => void messages.push(t),
      onProgress: (m) => void progress.push(m),
    },
    {
      run: async (_o, h) => {
        h.onMessage("hello from worker");
        return ok("s");
      },
      check: async () => ({ met: false, detail: "not yet" }),
    },
  );
  // Worker assistant text goes to onMessage, NOT duplicated onto the engine progress channel.
  expect(messages).toContain("hello from worker");
  expect(progress.some((p) => p.includes("hello from worker"))).toBe(false);
  // The engine's per-iteration chrome stays on onProgress.
  expect(progress.some((p) => p.includes("iteration 1"))).toBe(true);
});

test("runProjectLoop still forwards worker text to onProgress when onMessage is absent", async () => {
  const progress: string[] = [];
  await runProjectLoop(
    { folder: "/p", prompt: "x", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 1 }, onProgress: (m) => void progress.push(m) },
    { run: async (_o, h) => (h.onMessage("legacy line"), ok("s")), check: async () => ({ met: false, detail: "" }) },
  );
  expect(progress).toContain("legacy line"); // backward-compatible fallback
});

test("runProjectLoop stops over-budget using worker cost", async () => {
  const out = await runProjectLoop(
    { folder: "/p", prompt: "x", goal: { kind: "command", command: ["false"] }, bounds: { maxIterations: 10, budgetUsd: 1 } },
    { run: async (_o, _h) => ok("s", 1), check: async () => ({ met: false, detail: "" }) },
  );
  expect(out.reason).toBe("over-budget");
});

test("ADR-0063: each loop iteration's brief is the standing rules, then the loop's own prompt unchanged", async () => {
  const tasks: string[] = [];
  await runProjectLoop(
    { folder: "/p/gold", prompt: "make tests pass", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 1 } },
    { run: async (o) => (tasks.push(o.task), ok("s1")), check: async () => ({ met: tasks.length > 0, detail: "c" }) },
  );
  expect(tasks).toEqual([loopBrief("make tests pass")]);
  expect(tasks[0]!.startsWith("Standing rules (Neo):")).toBe(true);
});

test('a provider switch between loop iterations starts a fresh SDK thread', async () => {
  let provider: 'subscription' | 'codex' = 'subscription';
  const seen: Array<{ provider?: string; resume?: string }> = [];
  let checks = 0;
  await runProjectLoop({ folder: '/tmp', prompt: 'work', goal: { kind: 'judge', criteria: 'done' }, bounds: { maxIterations: 2 }, resolveRunDeps: () => ({ provider }) }, {
    check: async () => ({ met: ++checks > 2, detail: 'checking' }),
    run: (async (_order: unknown, _handlers: unknown, deps?: import("../src/engine/session-runner").RunDeps) => { seen.push({ provider: deps?.provider, resume: deps?.resume }); provider = 'codex'; return { ok: true, sessionId: 'claude-id', summary: 'done', costUsd: 0 }; }) as never,
  });
  expect(seen).toEqual([{ provider: 'subscription', resume: undefined }, { provider: 'codex', resume: undefined }]);
});

test("runProjectLoop carries tokens and denial counts, passes maxTokens (T9)", async () => {
  let ci = 0;
  const out = await runProjectLoop(
    { folder: "/p", prompt: "x", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 9, maxTokens: 150 } },
    {
      run: async () => ({
        ...ok("s"),
        tokens: { input: 100, output: 0, cacheRead: 0, cacheCreation: 0 },
        permissionDenials: [{ tool: "Bash" }, { tool: "Bash" }, { tool: "Write" }],
      }),
      check: async () => ({ met: ci++ > 5, detail: "" }),
    },
  );
  expect(out.reason).toBe("over-budget");
  expect(out.iterations).toBe(2);
  expect(out.denials).toEqual({ Bash: 4, Write: 2 });
});

test("runProjectLoop uses opts.brief for every iteration; default equals loopBrief (T9)", async () => {
  const run = async (tasks: string[], brief?: (p: string) => string) => {
    let ci = 0;
    await runProjectLoop(
      { folder: "/p", prompt: "do it", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 5 }, ...(brief ? { brief } : {}) },
      { run: async (o) => (tasks.push(o.task), ok("s")), check: async () => ({ met: ci++ >= 2, detail: "" }) },
    );
  };
  const custom: string[] = [];
  await run(custom, (p) => `B:${p}`);
  expect(custom).toEqual(["B:do it", "B:do it"]);
  const def: string[] = [];
  await run(def);
  expect(def).toEqual([loopBrief("do it"), loopBrief("do it")]);
});

test("W4 §6.4: the PreCompact and compact hooks and the trim flag reach the run of a loop iteration", async () => {
  const pre = async () => {};
  const done = () => {};
  let seen: { h?: Record<string, unknown>; gc?: boolean } = {};
  await runProjectLoop(
    { folder: "/p/gold", prompt: "x", goal: { kind: "command", command: ["true"] }, bounds: { maxIterations: 1 }, onPreCompact: pre, onCompacted: done, transcriptGc: true },
    { run: async (_o, h, d) => { seen = { h: h as unknown as Record<string, unknown>, gc: d?.transcriptGc }; return ok("s"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect(seen.h?.onPreCompact).toBe(pre);
  expect(seen.h?.onCompacted).toBe(done);
  expect(seen.gc).toBe(true);
});

test("held context resumes never launch another project worker and resolve its target once", async () => {
  let resolved = 0;
  let runs = 0;
  const out = await runProjectLoop({
    folder: "/tmp/held-loop", prompt: "finish owned work", goal: { kind: "command", command: ["true"] },
    bounds: { maxIterations: 3 },
    resolveRunDeps: () => { resolved++; return { provider: "subscription", model: "small" }; },
    gateResume: async (_id, target) => { expect(target?.model).toBe("small"); return { held: true, reason: "unsafe worker transition" }; },
  }, {
    check: async () => ({ met: false, detail: "unfinished" }),
    run: async () => { runs++; return { ok: true, sessionId: "large", summary: "unfinished", costUsd: 0 }; },
  });
  expect(out.reason).toBe("stopped");
  expect(runs).toBe(1);
  expect(resolved).toBe(2);
});

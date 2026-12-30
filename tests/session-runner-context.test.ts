import { test, expect, afterEach } from "bun:test";
import {
  runOrder, startOrder, takeRateLimitSample, resetRateLimitSamples, setRateLimitSampleEveryMs, getRateLimitSampleEveryMs,
  runConfig, mergedSdkEnv, setDefaultEnvScrub, WORKER_SETTINGS, type RunHandlers, type RunDeps,
} from "../src/engine/session-runner";
import { efficiencyEnv, EFFICIENCY_ENV_NAMES } from "../src/engine/worker-env";
import { readClaudeAuthCfg } from "../src/engine/claude-auth";
import { MAX_COUNT, setEngineTimeouts, engineTimeouts } from "../src/engine/limits";
import type { Order } from "../src/types";

const order = (): Order => ({ id: "o1", source: "neo", folder: "/tmp", task: "do it", chatId: 1, createdAt: 1 });
const okResult = (extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s", ...extra });
const baseHandlers = (over: Partial<RunHandlers> = {}): RunHandlers => ({ onMessage() {}, onEscalation: async () => "deny", ...over });

type Hook = (i: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>;
type Opts = Record<string, unknown> & { hooks?: Record<string, Array<{ hooks: Hook[]; timeout?: number }>> };
const sig = { signal: new AbortController().signal };

/** Run once on a fake query and return the captured SDK options. */
async function optionsOf(deps: Partial<RunDeps> = {}, handlers: Partial<RunHandlers> = {}, msgs: unknown[] = [okResult()]): Promise<{ opts: Opts; summary: string }> {
  let opts: Opts = {};
  const q = (args: { options: Opts }) => {
    opts = args.options;
    return (async function* () { for (const m of msgs) yield m; })();
  };
  const r = await runOrder(order(), baseHandlers(handlers), { query: q as never, ...deps });
  return { opts, summary: r.summary };
}

const savedTimeouts = engineTimeouts();
afterEach(() => {
  setEngineTimeouts(savedTimeouts);
  setRateLimitSampleEveryMs(15 * 60_000);
  resetRateLimitSamples();
});

// ---- P.4 the system prompt -------------------------------------------------------------------------------------
test("P.4 with RunDeps.systemPrompt the options carry the preset with append, excludeDynamicSections and snapshot:false", async () => {
  const { opts } = await optionsOf({ systemPrompt: { append: "RULES", excludeDynamicSections: true } });
  expect(opts.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "RULES", excludeDynamicSections: true, snapshot: false });
});

test("P.4 without RunDeps.systemPrompt the object is today's preset, byte for byte", async () => {
  const { opts } = await optionsOf();
  expect(JSON.stringify(opts.systemPrompt)).toBe('{"type":"preset","preset":"claude_code"}');
});

// ---- P.9 settings ----------------------------------------------------------------------------------------------
test("P.9 subagentCacheTtl reaches the settings flag layer; unset, the key is absent", async () => {
  const on = await optionsOf({ subagentCacheTtl: "1h" });
  expect(on.opts.settings).toMatchObject({ ...WORKER_SETTINGS, subagentPromptCacheTtl: "1h", forceLoginMethod: "claudeai", apiKeyHelper: "" });
  const off = await optionsOf();
  expect(off.opts.settings).toMatchObject({ ...WORKER_SETTINGS, forceLoginMethod: "claudeai", apiKeyHelper: "" });
  expect("subagentPromptCacheTtl" in (off.opts.settings as object)).toBe(false);
});

// ---- S.2 env ---------------------------------------------------------------------------------------------------
const envOf = async (deps: Partial<RunDeps>) => ((await optionsOf(deps)).opts.env ?? {}) as Record<string, string>;

test("S.2 maxConcurrentSubagents: unset sets no env, 0 is MAX_COUNT, N is N", async () => {
  expect((await envOf({})).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBeUndefined();
  expect((await envOf({ maxConcurrentSubagents: 0 })).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(String(MAX_COUNT));
  expect((await envOf({ maxConcurrentSubagents: 4 })).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("4");
});

test("S.2 efficiencyEnv is pure and the scrub keeps both names", () => {
  expect(efficiencyEnv({})).toEqual({});
  expect(efficiencyEnv({ maxConcurrentSubagents: 3, transcriptGc: true })).toEqual({ CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "3", CLAUDE_CODE_TRANSCRIPT_LOCAL_GC: "1" });
  expect(efficiencyEnv({ transcriptGc: false })).toEqual({});
  setDefaultEnvScrub({ engineKeys: new Set(EFFICIENCY_ENV_NAMES), relayKeys: new Set(), inherit: new Set(), mode: "strip" });
  try {
    const merged = mergedSdkEnv("subscription", efficiencyEnv({ maxConcurrentSubagents: 3, transcriptGc: true }), undefined, [...EFFICIENCY_ENV_NAMES]);
    expect(merged.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("3");
    expect(merged.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBe("1");
  } finally {
    setDefaultEnvScrub(undefined);
  }
});

test("review 16: an ambient transcript-GC variable is stripped unless this run's efficiencyEnv set it", async () => {
  const saved = process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC;
  process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC = "1";
  setDefaultEnvScrub({ engineKeys: new Set(EFFICIENCY_ENV_NAMES), relayKeys: new Set(), inherit: new Set(), mode: "strip" });
  try {
    expect((await envOf({})).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined();
    expect((await envOf({ transcriptGc: false })).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined();
    expect((await envOf({ transcriptGc: true })).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBe("1");
    expect((await envOf({ maxConcurrentSubagents: 2 })).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("2");
  } finally {
    setDefaultEnvScrub(undefined);
    if (saved === undefined) delete process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC;
    else process.env.CLAUDE_CODE_TRANSCRIPT_LOCAL_GC = saved;
  }
});

// ---- C.9 the GC env --------------------------------------------------------------------------------------------
test("C.9 the GC env is set only when transcriptGc is true", async () => {
  expect((await envOf({})).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined();
  expect((await envOf({ transcriptGc: false })).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBeUndefined();
  expect((await envOf({ transcriptGc: true })).CLAUDE_CODE_TRANSCRIPT_LOCAL_GC).toBe("1");
});

// ---- S.3 task budget -------------------------------------------------------------------------------------------
test("S.3 taskBudgetTokens becomes taskBudget { total }; unset or 0, it is absent", async () => {
  expect((await optionsOf({ taskBudgetTokens: 50_000 })).opts.taskBudget).toEqual({ total: 50_000 });
  expect("taskBudget" in (await optionsOf()).opts).toBe(false);
  expect("taskBudget" in (await optionsOf({ taskBudgetTokens: 0 })).opts).toBe(false);
});

test("S.3 a budget_exhausted result ends the summary with the line that names the knob", async () => {
  const { summary } = await optionsOf({ taskBudgetTokens: 1234 }, {}, [okResult({ terminal_reason: "budget_exhausted" })]);
  expect(summary).toBe("done\n\nstopped at its token budget (workers.<path>.taskBudgetTokens = 1234)");
  const other = await optionsOf({ taskBudgetTokens: 1234 }, {}, [okResult({ terminal_reason: "completed" })]);
  expect(other.summary).toBe("done");
});

test("S.3 on Codex taskBudgetTokens is dropped with a compatibility warning", async () => {
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const codexFactory = () => ({
    startThread: () => ({ id: "t", runStreamed: async () => ({ events: (async function* () { yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }; })() }) }),
    resumeThread: () => { throw new Error("no"); },
  });
  await runOrder(order(), baseHandlers({ onEvent: (kind, data) => void events.push({ kind, data }) }), { provider: "codex", codexFactory: codexFactory as never, taskBudgetTokens: 10, codexWorkspaceFactory: async () => ({ env: {}, close: async () => {} }) as never });
  const warn = events.find((e) => e.kind === "worker_compat_warning");
  expect((warn?.data?.unsupported as string[]) ?? []).toContain("taskBudgetTokens");
});

// ---- C.6 / C.7 hooks -------------------------------------------------------------------------------------------
test("C.7 PreCompact: no handler, no hook; with one the timeout is ceil(archiveHookMs / 1000)", async () => {
  expect((await optionsOf()).opts.hooks?.PreCompact).toBeUndefined();
  setEngineTimeouts({ ...engineTimeouts(), archiveHookMs: 1_500 });
  const { opts } = await optionsOf({}, { onPreCompact: async () => {} });
  expect(opts.hooks?.PreCompact?.[0]?.timeout).toBe(2);
});

test("C.7 the PreCompact hook awaits a slow handler and passes it the session, path and trigger", async () => {
  let done = false;
  let seen: unknown;
  const { opts } = await optionsOf({}, { onPreCompact: async (i) => { seen = i; await new Promise((r) => setTimeout(r, 30)); done = true; } });
  const out = await opts.hooks!.PreCompact![0]!.hooks[0]!({ hook_event_name: "PreCompact", session_id: "S", transcript_path: "/t.jsonl", trigger: "auto" }, undefined, sig);
  expect(done).toBe(true);
  expect(out).toEqual({});
  expect(seen).toEqual({ sessionId: "S", transcriptPath: "/t.jsonl", trigger: "auto" });
});

test("C.7 the PreCompact hook never throws, whatever the handler does or the input is", async () => {
  const { opts } = await optionsOf({}, { onPreCompact: async () => { throw new Error("disk full"); } });
  const hook = opts.hooks!.PreCompact![0]!.hooks[0]!;
  expect(await hook({ hook_event_name: "PreCompact", session_id: "S", transcript_path: "/t", trigger: "manual" }, undefined, sig)).toEqual({});
  expect(await hook({}, undefined, sig)).toEqual({});
  expect(await hook(null, undefined, sig)).toEqual({});
});

test("C.11 SessionStart with source compact returns the handler text as additionalContext", async () => {
  const { opts } = await optionsOf({}, { onSessionStartCompact: (id) => `facts for ${id}` });
  const hook = opts.hooks!.SessionStart![0]!.hooks[0]!;
  expect(await hook({ hook_event_name: "SessionStart", source: "compact", session_id: "S" }, undefined, sig)).toEqual({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "facts for S" },
  });
  expect(await hook({ hook_event_name: "SessionStart", source: "startup", session_id: "S" }, undefined, sig)).toEqual({});
});

test("C.11 SessionStart returns nothing when the handler gives no text or throws; with no handler there is no hook", async () => {
  expect((await optionsOf()).opts.hooks?.SessionStart).toBeUndefined();
  const none = (await optionsOf({}, { onSessionStartCompact: () => undefined })).opts.hooks!.SessionStart![0]!.hooks[0]!;
  expect(await none({ hook_event_name: "SessionStart", source: "compact", session_id: "S" }, undefined, sig)).toEqual({});
  const boom = (await optionsOf({}, { onSessionStartCompact: () => { throw new Error("x"); } })).opts.hooks!.SessionStart![0]!.hooks[0]!;
  expect(await boom({ hook_event_name: "SessionStart", source: "compact", session_id: "S" }, undefined, sig)).toEqual({});
});

test("C.6 a compact_boundary message calls onCompacted with the metadata", async () => {
  const seen: unknown[] = [];
  await optionsOf({}, { onCompacted: (m) => void seen.push(m) }, [
    { type: "system", subtype: "compact_boundary", session_id: "S", compact_metadata: { trigger: "auto", pre_tokens: 900, post_tokens: 100, duration_ms: 42 } },
    { type: "system", subtype: "compact_boundary", session_id: "S", compact_metadata: { trigger: "manual", pre_tokens: 5 } },
    okResult(),
  ]);
  expect(seen).toEqual([
    { sessionId: "S", trigger: "auto", preTokens: 900, postTokens: 100, durationMs: 42 },
    { sessionId: "S", trigger: "manual", preTokens: 5 },
  ]);
});

test("C.6 a throwing onCompacted does not stop the run", async () => {
  const { summary } = await optionsOf({}, { onCompacted: () => { throw new Error("x"); } }, [
    { type: "system", subtype: "compact_boundary", session_id: "S", compact_metadata: { trigger: "auto", pre_tokens: 1 } },
    okResult(),
  ]);
  expect(summary).toBe("done");
});

// ---- live context ----------------------------------------------------------------------------------------------
function liveSession(getContextUsage?: (o: unknown) => Promise<unknown>) {
  const gate: { release?: () => void } = {};
  const parked = new Promise<void>((r) => (gate.release = r));
  const q = () => {
    const it = (async function* () { await parked; yield okResult(); })();
    return Object.assign(it, getContextUsage ? { getContextUsage } : {});
  };
  const run = startOrder(order(), baseHandlers(), { query: q as never });
  return { run, finish: async () => { gate.release!(); run.close(); await run.done; } };
}

test("contextUsage maps the summary: categories by id for used rows, and asks for detail summary", async () => {
  let asked: unknown;
  const { run, finish } = liveSession(async (o) => {
    asked = o;
    return {
      totalTokens: 28_304, maxTokens: 200_000, percentage: 14, model: "claude-x",
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 106, kind: "used" },
        { id: "messages", name: "Messages", tokens: 1, kind: "used" },
        { id: "free", name: "Free space", tokens: 171_696, kind: "free" },
        { id: "mcp_deferred", name: "MCP tools (deferred)", tokens: 84_236, kind: "deferred" },
      ],
    };
  });
  const live = await run.contextUsage!();
  await finish();
  expect(asked).toEqual({ detail: "summary" });
  expect(live).toEqual({ totalTokens: 28_304, maxTokens: 200_000, percentage: 14, model: "claude-x", categories: { system_prompt: 106, messages: 1 } });
});

test("contextUsage gives undefined on an error, on a timeout and on a missing method", async () => {
  const err = liveSession(async () => { throw new Error("closed"); });
  expect(await err.run.contextUsage!()).toBeUndefined();
  await err.finish();

  setEngineTimeouts({ ...engineTimeouts(), contextUsageMs: 20 });
  const slow = liveSession(() => new Promise(() => {}));
  const t0 = Date.now();
  expect(await slow.run.contextUsage!()).toBeUndefined();
  expect(Date.now() - t0).toBeLessThan(1000);
  await slow.finish();

  const none = liveSession();
  expect(await none.run.contextUsage!()).toBeUndefined();
  await none.finish();
});

test("contextUsage gives undefined for a malformed answer", async () => {
  const bad = liveSession(async () => ({ nope: true }));
  expect(await bad.run.contextUsage!()).toBeUndefined();
  await bad.finish();
});

// ---- A.11 samples ----------------------------------------------------------------------------------------------
test("A.11 a sample is due on the first sight, on a status change and on a resetsAt change", () => {
  const info = { rateLimitType: "five_hour", status: "allowed", resetsAt: 100 };
  expect(takeRateLimitSample(info, 0, 1000)).toBe(true);
  expect(takeRateLimitSample(info, 10, 1000)).toBe(false);
  expect(takeRateLimitSample({ ...info, status: "allowed_warning" }, 20, 1000)).toBe(true);
  expect(takeRateLimitSample({ ...info, status: "allowed_warning" }, 30, 1000)).toBe(false);
  expect(takeRateLimitSample({ ...info, status: "allowed_warning", resetsAt: 200 }, 40, 1000)).toBe(true);
  expect(takeRateLimitSample({ rateLimitType: "seven_day", status: "allowed" }, 50, 1000)).toBe(true);
});

test("A.11 otherwise a sample is due once the interval has passed, and the interval is a setter", () => {
  const info = { rateLimitType: "five_hour", status: "allowed", resetsAt: 100 };
  expect(takeRateLimitSample(info, 0, 1000)).toBe(true);
  expect(takeRateLimitSample(info, 999, 1000)).toBe(false);
  expect(takeRateLimitSample(info, 1000, 1000)).toBe(true);
  setRateLimitSampleEveryMs(50);
  expect(getRateLimitSampleEveryMs()).toBe(50);
  expect(takeRateLimitSample(info, 1049)).toBe(false);
  expect(takeRateLimitSample(info, 1050)).toBe(true);
});

test("A.11 review 15: with a boot sink every run's samples go to it, and the run's onEvent is not used", async () => {
  const got: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const { configureRateLimitSamples } = await import("../src/engine/spend-sink");
  configureRateLimitSamples((s) => void got.push({ ...s }));
  try {
    const ev = (status: string) => ({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", status, resetsAt: 9, utilization: 0.4 } });
    // A run whose handlers have no onEvent at all (a loop, judge or review run) still records.
    await optionsOf({}, { onEvent: undefined }, [ev("allowed"), ev("allowed"), ev("allowed_warning"), okResult()]);
    await optionsOf({}, { onEvent: (kind) => void events.push(kind) }, [ev("rejected"), okResult()]);
  } finally {
    configureRateLimitSamples(undefined);
  }
  expect(got.map((s) => s.status)).toEqual(["allowed", "allowed_warning", "rejected"]);
  expect(got[0]).toEqual({ type: "five_hour", utilization: 0.4, resetsAt: 9, status: "allowed" });
  expect(events).not.toContain("rate_limit_sample");
});

test("A.11 the stream records a rate_limit_sample on a status change", async () => {
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const ev = (status: string) => ({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", status, resetsAt: 9 } });
  await optionsOf({}, { onEvent: (kind, data) => void events.push({ kind, data }) }, [ev("allowed"), ev("allowed"), ev("allowed_warning"), okResult()]);
  expect(events.filter((e) => e.kind === "rate_limit_sample").map((e) => e.data?.status)).toEqual(["allowed", "allowed_warning"]);
});

test("Claude context capability overrides ambient and caller env at the actual query boundary", async () => {
  const saved = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "0";
  try {
    const ordinary = await optionsOf({ model: "claude-opus-5-5[1m]", env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "false" } });
    expect((ordinary.opts.env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
    expect(ordinary.opts.model).toBe("claude-opus-5-5");
    const big = await optionsOf({ orderSize: "big", contextTokens: 1_000_000, env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" } });
    expect((big.opts.env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("0");
    expect((await envOf({ contextTokens: 1_000_000 })).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = saved;
  }
});


for (const billing of ["subscription", "api"] as const) {
  test(`actual query emits separate ${billing} launch provenance and reported session window facts`, async () => {
    const events: Array<[string, unknown]> = [];
    const windows: unknown[] = [];
    const auth = readClaudeAuthCfg({ mode: billing });
    const { opts } = await optionsOf({
      orderSize: "big", contextTokens: 1000000,
      ...(billing === "api" ? { claudeAuth: auth, env: { [auth.apiKeyEnv]: crypto.randomUUID() } } : {}),
    }, {
      onEvent: (kind, data) => { events.push([kind, data]); },
      onContextWindow: (...args) => { windows.push(args); },
    }, [
      { type: "system", subtype: "init", session_id: "big-session", apiKeySource: billing === "api" ? "ANTHROPIC_API_KEY" : "oauth" },
      okResult({ session_id: "big-session", modelUsage: { "claude-opus-5-5": { contextWindow: 1000000 } } }),
    ]);
    expect(events).toContainEqual(["worker_context_launch", {
      sdkSessionId: "big-session", provider: "subscription", claudeBilling: billing,
      model: undefined, effort: "high", orderSize: "big", contextTokens: 1000000,
    }]);
    expect(opts.settings).toMatchObject({ forceLoginMethod: billing === "api" ? "console" : "claudeai" });
    expect(windows).toEqual([["claude-opus-5-5", 1000000, "big-session"]]);
    expect(runConfig({ provider: "codex", orderSize: "big", contextTokens: 1000000 }).env).toBeUndefined();
  });
}

test("governed Claude fallback applies the Claude context policy at the actual query boundary", async () => {
  const { opts } = await optionsOf({ provider: "subscription", requestedProvider: "codex", lane: { kind: "read-only", projectFolder: "/tmp" }, env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "0" } });
  expect((opts.env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
  expect(opts.settingSources).toEqual([]);
});


test("Claude runner forwards helper tool provenance through shell/tracking wrappers", async () => {
  const seen: unknown[] = [];
  const frames = [
    { type: "assistant", session_id: "s", parent_tool_use_id: "agent", message: { content: [{ type: "tool_use", id: "child", name: "Bash", input: { command: "git commit -m child" } }] } },
    { type: "user", session_id: "s", parent_tool_use_id: "agent", message: { content: [{ type: "tool_result", tool_use_id: "child", content: "committed" }] } },
    { type: "assistant", session_id: "s", message: { content: [{ type: "tool_use", id: "parent", name: "TodoWrite", input: { todos: [] } }] } },
    { type: "user", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "parent", content: "ok" }] } },
    okResult(),
  ];
  await optionsOf({}, {
    onToolUse: (id, _name, _input, _folder, mainThread) => { seen.push(["use", id, mainThread]); },
    onToolResult: (id, _error, _text, mainThread) => { seen.push(["result", id, mainThread]); },
  }, frames);
  expect(seen).toEqual([["use", "child", false], ["result", "child", false], ["use", "parent", true], ["result", "parent", true]]);
});

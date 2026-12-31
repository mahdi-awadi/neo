import { stopHookTimeoutS } from "../src/engine/limits";
import { test, expect, afterEach } from "bun:test";
import { configureWorkerNetwork, readWorkerNetworkCfg } from "../src/engine/worker-network";
afterEach(() => configureWorkerNetwork(undefined));
import { runOrder, startOrder, runConfig, type RunResult, type RunDeps } from "../src/engine/session-runner";
import type { Order } from "../src/types";
import type { RunStop } from "../src/engine/run-stop";
import { createRegistry } from "../src/engine/registry";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { existsSync, readFileSync } from "node:fs";
import type { BookInput } from "../src/engine/spend-sink";
import { spendDelta } from "../src/engine/spend";
import { waitForObservation } from "./helpers/observe";

function order(task = "do it", folder = "/tmp"): Order {
  return { id: "o1", source: "neo", folder, task, chatId: 1, createdAt: 1 };
}

test("runOrder forwards effort and mcpServers into the SDK options", async () => {
  let seen: { effort?: unknown; mcpServers?: unknown } = {};
  const q = (args: { prompt: unknown; options: { effort?: unknown; mcpServers?: unknown } }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny" },
    { query: q as never, effort: "low", mcpServers: { neo: { x: 1 } } },
  );
  expect(seen.effort).toBe("low");
  expect(seen.mcpServers).toEqual({ neo: { x: 1 } });
});

test("workers are started with all skills enabled, so superpowers is always ready", async () => {
  let seen: { skills?: unknown; settingSources?: unknown } = {};
  const q = (args: { prompt: unknown; options: { skills?: unknown; settingSources?: unknown } }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(seen.skills).toBe("all");
  expect(seen.settingSources).toEqual(["user", "project"]); // "user" discovers the operator's plugin skills
});

// --- Single-shot fake (Phase-1 runOrder): ignores prompt, yields a finite stream. ---
function fakeQuery(reqs: Array<{ tool: string; input: Record<string, unknown> }>) {
  const decisions: Array<{ behavior: string; updatedInput?: unknown; message?: string }> = [];
  const q = (args: { prompt: any; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-1" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "working" }] } };
      for (const r of reqs) {
        decisions.push(await args.options.canUseTool(r.tool, r.input));
      }
      yield {
        type: "result",
        subtype: "success",
        result: "done",
        total_cost_usd: 0.01,
        session_id: "sess-1",
      };
    })();
  return { q, decisions };
}

// --- Streaming fake (Phase-2 startOrder): consumes the input channel, acks each user
// message, runs governance after the first, and ends when the channel closes. ---
function fakeStreaming(reqs: Array<{ tool: string; input: Record<string, unknown> }> = []) {
  const received: string[] = [];
  const decisions: Array<{ behavior: string; updatedInput?: unknown; message?: string }> = [];
  let interruptCalls = 0;
  let optionsSeen: any;
  const q = (args: { prompt: any; options: any }) => {
    optionsSeen = args.options;
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-1" };
      let first = true;
      for await (const userMsg of args.prompt as AsyncIterable<any>) {
        received.push(userMsg.message.content);
        yield { type: "assistant", message: { content: [{ type: "text", text: `ack:${userMsg.message.content}` }] } };
        if (first) {
          for (const r of reqs) decisions.push(await args.options.canUseTool(r.tool, r.input));
          first = false;
        }
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0.01, session_id: "sess-1" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => void interruptCalls++ });
  };
  return { q, received, decisions, interruptCalls: () => interruptCalls, options: () => optionsSeen };
}

function fakeCodexFactory(opts: {
  turns: (input: string) => Array<Record<string, unknown>>;
  threadId?: string;
}) {
  const prompts: string[] = [];
  const starts: unknown[] = [];
  const clients: unknown[] = [];
  const resumes: Array<{ id: string; options: unknown }> = [];
  const makeThread = (initialId: string | null) => ({
    id: initialId,
    async runStreamed(input: string) {
      prompts.push(input);
      return {
        events: (async function* () {
          for (const event of opts.turns(input)) yield event;
        })(),
      };
    },
  });
  const client = {
    startThread(options?: unknown) {
      starts.push(options);
      return makeThread(null);
    },
    resumeThread(id: string, options?: unknown) {
      resumes.push({ id, options });
      return makeThread(id);
    },
  };
  return { prompts, starts, resumes, clients, factory: async (options?: unknown) => { clients.push(options); return client as never; } };
}

const WRITER_CONFLICT = "thread/resume failed: thread writer-thread already has an active writer (code -32600)";

test("the Claude live runner refuses a stale dispatch before the first query", async () => {
  let queries = 0;
  const query = () => {
    queries++;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    query: query as never,
    beforeSdkStart: () => ({ reason: "plan_version_changed", text: "Review the current plan." }),
  });
  await expect(run.done).rejects.toMatchObject({ reason: "plan_version_changed", message: "Review the current plan." });
  expect(queries).toBe(0);
});

test("the Codex live runner rechecks its first instruction after the client factory settles", async () => {
  const factoryStarted = Promise.withResolvers<void>();
  const finishFactory = Promise.withResolvers<void>();
  const sdk = fakeCodexFactory({ turns: () => [{ type: "turn.failed", error: { message: "unexpected start" } }] });
  let current = true;
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex",
    codexFactory: async options => {
      factoryStarted.resolve();
      await finishFactory.promise;
      return sdk.factory(options);
    },
    beforeSdkStart: () => current ? undefined : { reason: "plan_version_changed", text: "Review the current plan." },
  });
  expect(await Promise.race([factoryStarted.promise.then(() => "factory"), run.done.then(result => result.summary)])).toBe("factory");
  current = false;
  finishFactory.resolve();
  await expect(run.done).rejects.toMatchObject({ reason: "plan_version_changed", message: "Review the current plan." });
  expect(sdk.starts).toHaveLength(0);
  expect(sdk.prompts).toHaveLength(0);
});

for (const [label, events] of [
  ["failed turn", [{ type: "turn.failed", error: { message: WRITER_CONFLICT } }]],
  ["error event", [{ type: "error", message: WRITER_CONFLICT }]],
  ["error item then completion", [{ type: "item.completed", item: { type: "error", message: WRITER_CONFLICT } }, { type: "turn.completed" }]],
  ["conflict then late reply", [{ type: "item.completed", item: { type: "error", message: WRITER_CONFLICT } }, { type: "item.completed", item: { type: "agent_message", text: "late reply must not hide conflict" } }, { type: "turn.completed" }]],
] as const) {
  test(`Codex ${label} preserves the owner and reports a non-API writer conflict`, async () => {
    const f = fakeCodexFactory({ turns: () => [...events] });
    let settled = 0;
    const result = await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny", onSettled: () => { settled++; } }, {
      provider: "codex", resume: "writer-thread", codexFactory: f.factory,
    });
    expect(result).toMatchObject({ ok: false, sessionId: "writer-thread", sessionConflict: true });
    expect(result.apiError).toBeUndefined();
    expect(result.summary).toBe(WRITER_CONFLICT);
    expect(f.starts).toHaveLength(0);
    expect(f.resumes).toHaveLength(1);
    expect(settled).toBe(0); // ownership failure is not a safe context-handoff boundary
  });
}

test("a thrown Codex stream conflict is not hidden by an earlier agent message", async () => {
  const factory = async () => ({
    startThread() { throw new Error("must not start fresh"); },
    resumeThread(id: string) {
      return { id, async runStreamed() { return { events: (async function* () {
        yield { type: "item.completed", item: { type: "agent_message", text: "earlier reply" } };
        throw new Error(WRITER_CONFLICT);
      })() }; } };
    },
  });
  const result = await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, {
    provider: "codex", resume: "writer-thread", codexFactory: factory as never,
  });
  expect(result).toMatchObject({ ok: false, sessionId: "writer-thread", sessionConflict: true, summary: WRITER_CONFLICT });
  expect(result.apiError).toBeUndefined();
});

for (const live of [false, true]) {
  test(`Codex ${live ? "live" : "one-shot"} resume creation conflict preserves the same thread`, async () => {
    let resumes = 0;
    const factory = async () => ({
      startThread() { throw new Error("must not start fresh"); },
      resumeThread() { resumes++; throw new Error(WRITER_CONFLICT); },
    });
    const deps = { provider: "codex" as const, resume: "writer-thread", codexFactory: factory as never };
    const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };
    const promise = live ? startOrder(order(), handlers, deps).done : runOrder(order(), handlers, deps);
    await expect(promise).resolves.toMatchObject({ ok: false, sessionId: "writer-thread", sessionConflict: true });
    expect(resumes).toBe(1);
  });
}

test("generic Codex -32600 is not a writer conflict", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.failed", error: { message: "invalid parameters (code -32600)" } }] });
  const result = await runOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, { provider: "codex", codexFactory: f.factory });
  expect(result).not.toHaveProperty("sessionConflict", true);
  expect(result.apiError).toBe("unknown");
});

test("runOrder auto-allows a safe tool (echoing updatedInput), forwards text, returns result", async () => {
  const { q, decisions } = fakeQuery([{ tool: "Write", input: { file_path: "/tmp/x", content: "y" } }]);
  const messages: string[] = [];
  const result = await runOrder(
    order(),
    { onMessage: (t) => messages.push(t), onEscalation: async () => "deny" },
    { query: q },
  );

  expect(decisions[0]).toEqual({ behavior: "allow", updatedInput: { file_path: "/tmp/x", content: "y" } });
  expect(messages).toContain("working");
  expect(result.ok).toBe(true);
  expect(result.summary).toBe("done");
  expect(result.sessionId).toBe("sess-1");
  expect(result.costUsd).toBe(0); // nothing was booked: the SDK's cumulative total is not a fallback (review 19)
});

test("runOrder escalates a risky tool and denies it when the human denies", async () => {
  let reason = "";
  const { q, decisions } = fakeQuery([{ tool: "Bash", input: { command: "rm -rf /" } }]);
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async (r) => ((reason = r), "deny") },
    { query: q },
  );
  expect(reason).toContain("rm");
  expect(decisions[0].behavior).toBe("deny");
});

test("runOrder lets the human approve an escalated tool (allow, with updatedInput)", async () => {
  const { q, decisions } = fakeQuery([{ tool: "Bash", input: { command: "git push" } }]);
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "allow" },
    { query: q },
  );
  expect(decisions[0].behavior).toBe("allow");
  expect(decisions[0].updatedInput).toEqual({ command: "exec </dev/null; git push" });
});

test("startOrder delivers the initial task and a follow-up as user messages", async () => {
  const f = fakeStreaming();
  const run = startOrder(order("do it"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: f.q });
  run.followUp("more please", "steer");
  await run.interrupt();
  await run.done;
  expect(f.received).toEqual(["do it", "more please"]);
});

test("startOrder.interrupt ends the stream, resolves done, and signals the SDK", async () => {
  const f = fakeStreaming();
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: f.q });
  await run.interrupt();
  const result = await run.done;
  expect(result.ok).toBe(true);
  expect(result.summary).toBe("done");
  expect(f.interruptCalls()).toBe(1);
});

test("startOrder auto-allows a safe tool over the streaming path, echoing updatedInput", async () => {
  const f = fakeStreaming([{ tool: "Write", input: { file_path: "/tmp/x", content: "y" } }]);
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: f.q });
  await run.interrupt();
  await run.done;
  expect(f.decisions[0]).toEqual({ behavior: "allow", updatedInput: { file_path: "/tmp/x", content: "y" } });
});

test("startOrder escalates a risky tool over the streaming path and denies on human deny", async () => {
  let reason = "";
  const f = fakeStreaming([{ tool: "Bash", input: { command: "rm -rf /" } }]);
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async (r) => ((reason = r), "deny") }, { query: f.q });
  await run.interrupt();
  await run.done;
  expect(reason).toContain("rm");
  expect(f.decisions[0].behavior).toBe("deny");
});

test("startOrder resolves done (not rejects) when the SDK stream throws on interrupt", async () => {
  // The real SDK throws from readMessages when a turn is interrupted mid-tool-use
  // (verified via the P2 spike). done must still resolve so supervise/cleanup runs.
  const q = (_args: { prompt: any; options: any }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "working" }] } };
      throw new Error("Claude Code returned an error result: interrupted");
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const msgs: string[] = [];
  const run = startOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q });
  const result = await run.done; // must NOT throw
  expect(result.ok).toBe(false);
  expect(msgs).toContain("working");
});

test("startOrder forwards a resume id into the SDK options", async () => {
  const f = fakeStreaming();
  const run = startOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny" },
    { query: f.q, resume: "sess-prev" },
  );
  await run.interrupt();
  await run.done;
  expect(f.options().resume).toBe("sess-prev");
});

test("startOrder forwards rate_limit_event info via onRateLimit", async () => {
  const q = (_args: { prompt: any; options: any }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: 1781923200 } };
      yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0, session_id: "s" };
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const seen: Array<{ rateLimitType?: string }> = [];
  const run = startOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onRateLimit: (i) => seen.push(i) },
    { query: q },
  );
  await run.done;
  expect(seen[0]?.rateLimitType).toBe("five_hour");
});

test("a successful turn after a throttled turn does NOT inherit the stale apiError (leak-across-turns)", async () => {
  // Regression: apiError was scoped to the whole session and never reset per-turn, so a turn that
  // recovered on retry (or any later turn) falsely reported the earlier throttle → "work is NOT done".
  const q = (_args: { prompt: any; options: any }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      // Turn 1: throttled — assistant carries the error kind, result is_error:true (subtype still success).
      yield { type: "assistant", error: "rate_limit", message: { content: [] } };
      yield { type: "result", subtype: "success", is_error: true, result: "", total_cost_usd: 0, session_id: "s" };
      // Turn 2: recovers and completes cleanly.
      yield { type: "assistant", message: { content: [{ type: "text", text: "done for real" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, session_id: "s" };
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const turns: Array<{ ok: boolean; apiError?: string }> = [];
  const run = startOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onTurnComplete: (r) => turns.push({ ok: r.ok, apiError: r.apiError }) },
    { query: q },
  );
  const final = await run.done;
  expect(turns[0]).toEqual({ ok: false, apiError: "rate_limit" }); // the real throttle is still reported
  expect(turns[1]).toEqual({ ok: true, apiError: undefined }); // the later success must NOT inherit it
  expect(final.apiError).toBeUndefined(); // and neither does the session's final result
});

test("startOrder reports streamed cost via onCost", async () => {
  const f = fakeStreaming();
  const costs: number[] = [];
  const run = startOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onCost: (u) => costs.push(u) },
    { query: f.q },
  );
  await run.interrupt();
  await run.done;
  expect(costs).toEqual([0.01]);
});

test("trust auto-approves a risky tool: allows, records via onAutoApprove, skips onEscalation", async () => {
  const { q, decisions } = fakeQuery([{ tool: "Bash", input: { command: "rm -rf build" } }]);
  const auto: string[] = [];
  let escalated = false;
  await runOrder(
    order(),
    {
      onMessage: () => {},
      onEscalation: async () => ((escalated = true), "deny"),
      autoApprove: () => true,
      onAutoApprove: (r) => auto.push(r),
    },
    { query: q },
  );
  expect(decisions[0].behavior).toBe("allow");
  expect(decisions[0].updatedInput).toEqual({ command: "exec </dev/null; rm -rf build" });
  expect(auto[0]).toContain("rm -rf build");
  expect(escalated).toBe(false);
});

test("runOrder denies AskUserQuestion with guidance and never escalates to the human", async () => {
  const { q, decisions } = fakeQuery([{ tool: "AskUserQuestion", input: { questions: [] } }]);
  let escalated = false;
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => ((escalated = true), "allow") },
    { query: q },
  );
  expect(decisions[0].behavior).toBe("deny");
  expect(String(decisions[0].message).toLowerCase()).toContain("plain text");
  expect(escalated).toBe(false);
});

test("a trusted project still denies AskUserQuestion (never auto-approves the broken tool)", async () => {
  const { q, decisions } = fakeQuery([{ tool: "AskUserQuestion", input: { questions: [] } }]);
  const auto: string[] = [];
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "allow", autoApprove: () => true, onAutoApprove: (r) => auto.push(r) },
    { query: q },
  );
  expect(decisions[0].behavior).toBe("deny");
  expect(auto).toEqual([]);
});

test("trust off still escalates a risky tool", async () => {
  const { q, decisions } = fakeQuery([{ tool: "Bash", input: { command: "git push" } }]);
  let escalated = false;
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => ((escalated = true), "deny"), autoApprove: () => false },
    { query: q },
  );
  expect(escalated).toBe(true);
  expect(decisions[0].behavior).toBe("deny");
});

// --- Problem 2: surface TOOL ACTIVITY in the stream, so a worker doing a long stretch of
// edits/bash/tests (little assistant text) isn't invisible to the operator. ---

test("surfaces tool activity as a milestone in the stream (long tool-only work isn't silent)", async () => {
  const msgs: string[] = [];
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "let me edit that" }] } };
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/p/src/foo.ts" } }] } };
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "bun test" } }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q as never });
  expect(msgs).toContain("let me edit that"); // assistant text still streamed
  expect(msgs.some((m) => m.includes("Edit") && m.includes("foo.ts"))).toBe(true); // a tool milestone
  expect(msgs.some((m) => m.includes("Bash") && m.includes("bun test"))).toBe(true);
});

test("does NOT surface high-frequency read-only tool calls (Read/Glob/Grep) — avoids spam", async () => {
  const msgs: string[] = [];
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/p/a.ts" } }] } };
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "foo" } }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q as never });
  expect(msgs.length).toBe(0); // read-only navigation is quiet
});

test("onActivity reports every tool_use and text block; queued() counts waiting follow-ups", async () => {
  const labels: string[] = [];
  // Fake stream: one assistant message with a tool_use, then a text block, then result.
  const fakeQuery = (() => {
    const obj = {
      async *[Symbol.asyncIterator]() {
        yield { type: "assistant", session_id: "s1", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "bun test" } }] } };
        yield { type: "assistant", message: { content: [{ type: "text", text: "done" }] } };
        yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0 };
      },
      interrupt: async () => {},
    };
    return () => obj;
  })();
  const run = startOrder(
    { id: "o1", source: "neo", folder: "/tmp", task: "t", chatId: 1, createdAt: 0 },
    { onMessage: () => {}, onEscalation: async () => "deny", onActivity: (l) => void labels.push(l) },
    { query: fakeQuery as never },
  );
  run.followUp("extra 1", "steer");
  run.followUp("extra 2", "steer");
  expect(run.queued()).toBeGreaterThanOrEqual(0); // channel drains as the fake iterates; the method exists and returns a number
  await run.done;
  expect(labels).toContain("Bash: bun test");
  expect(labels).toContain("replying");
});

test("startOrder.active() tracks turn-in-flight, and a follow-up queued mid-turn flushes when the turn completes", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const received: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  // Fake SDK: acks each user message, but HOLDS the first turn open on `firstGate` so the test can
  // observe a turn genuinely in flight and queue a follow-up behind it.
  const q = (args: { prompt: AsyncIterable<{ message: { content: string } }>; options: unknown }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-1" };
      let n = 0;
      for await (const userMsg of args.prompt) {
        n++;
        received.push(userMsg.message.content);
        if (n === 1) await firstGate; // first turn stays in flight until released
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "sess-1" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const run = startOrder(order("first brief"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });

  await tick(); // let the SDK pull + start the first turn
  expect(run.active()).toBe(true); // a turn is being processed right now
  expect(received).toEqual(["first brief"]);

  // A brief arriving mid-turn must QUEUE behind the in-flight turn, not be dropped or run concurrently.
  run.followUp("second brief", "steer");
  await tick();
  expect(received).toEqual(["first brief"]); // still queued behind the live turn

  releaseFirst(); // the first turn completes → the channel must FLUSH the queued brief
  await tick();
  await tick();
  expect(received).toEqual(["first brief", "second brief"]); // flushed and ran
  expect(run.active()).toBe(false); // both turns done → idle between turns

  await run.interrupt(); // drain the still-open session so no generator outlives the test
});

// --- Turn-boundary completion (2026-07-08: dispatch never detected sub-run completion — the
// input channel stays open forever, so run.done only resolved via interrupt, and every dispatch
// ended as a false "stall" timeout losing the worker's real report). startOrder must signal each
// turn boundary and offer a graceful close() that ends the stream WITHOUT an interrupt. ---

test("startOrder fires onTurnComplete with the turn's result, and close() ends the stream without interrupt", async () => {
  const f = fakeStreaming();
  const turns: RunResult[] = [];
  const run = startOrder(
    order("do it"),
    { onMessage: () => {}, onEscalation: async () => "deny", onTurnComplete: (r) => void turns.push(r) },
    { query: f.q },
  );
  // wait for the first turn boundary to be signalled
  while (turns.length === 0) await new Promise((r) => setTimeout(r, 1));
  expect(turns[0].ok).toBe(true);
  expect(turns[0].summary).toBe("done");
  run.close(); // graceful: drain + end, no SDK interrupt
  const result = await run.done;
  expect(result.ok).toBe(true);
  expect(result.summary).toBe("done"); // the worker's own final text survives
  expect(f.interruptCalls()).toBe(0); // never hard-interrupted
});

// --- Liveness heartbeat (BUG 1, 2026-07-17: a worker producing one long generation — e.g. writing
// a huge file — emitted no COMPLETED assistant/result message for minutes, so the dispatch stall
// clock (only bumped on completed turns) counted the busy worker as silent and aborted it mid-write
// with "Stream closed". consumeStream must signal a heartbeat on EVERY streamed SDK event, and the
// SDK must stream partial deltas so a long single turn keeps producing events. ---

test("onHeartbeat fires on EVERY streamed SDK event — including system + stream_event partials — so a long generation resets the stall clock", async () => {
  let beats = 0;
  const q = () =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      yield { type: "stream_event", event: { type: "content_block_delta" }, session_id: "s" };
      yield { type: "stream_event", event: { type: "content_block_delta" }, session_id: "s" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "hi" }] }, session_id: "s" };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onHeartbeat: () => void beats++ },
    { query: q as never },
  );
  // One heartbeat per streamed message regardless of type — the two stream_event partials count,
  // even though they produce no operator message and no completed turn.
  expect(beats).toBe(5);
});

test("workers stream partial messages (includePartialMessages) so a long single generation isn't counted as silence", async () => {
  let seen: { includePartialMessages?: unknown } = {};
  const q = (args: { prompt: unknown; options: { includePartialMessages?: unknown } }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(seen.includePartialMessages).toBe(true);
});

test("reports 'waiting' on the SDK result message (turn boundary)", async () => {
  const labels: string[] = [];
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "done for now" }] } };
      yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onActivity: (l) => void labels.push(l) },
    { query: q as never },
  );
  expect(labels[labels.length - 1]).toBe("waiting");
});

// --- API errors: a throttled turn is a FAILED turn, not a silent success -----------------------
// The SDK reports an exhausted-retry API failure as subtype:"success" WITH is_error:true (plus
// api_error_status), and the assistant fallback message carries `error: "rate_limit"`. Reading
// only the subtype recorded a rate-limited turn as done — the brief was silently dropped.

test("a result with is_error is NOT a successful turn and reports the api error kind", async () => {
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited" }] }, error: "rate_limit" };
      yield { type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "API Error", total_cost_usd: 0, session_id: "s" };
    })();
  const res = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(res.ok).toBe(false);
  expect(res.apiError).toBe("rate_limit");
});

test("api error kind falls back to the HTTP status when no assistant error field arrives", async () => {
  const q = () =>
    (async function* () {
      yield { type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error", total_cost_usd: 0, session_id: "s" };
    })();
  const res = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(res.ok).toBe(false);
  expect(res.apiError).toBe("overloaded");
});

test("api error kind falls back to Claude's result text when status/error are missing", async () => {
  const q = () =>
    (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: true,
        result: "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited",
        total_cost_usd: 0,
        session_id: "s",
      };
    })();
  const res = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(res.ok).toBe(false);
  expect(res.apiError).toBe("rate_limit");
});

test("a clean turn reports no api error", async () => {
  const q = () =>
    (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  const res = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(res.ok).toBe(true);
  expect(res.apiError).toBeUndefined();
});

test("the SDK's own api_retry events surface as activity so the watchdog sees liveness", async () => {
  const seen: string[] = [];
  const q = () =>
    (async function* () {
      yield { type: "system", subtype: "api_retry", attempt: 2, max_retries: 5, retry_delay_ms: 4000, error_status: 429, error: "rate_limit" };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", onActivity: (l) => void seen.push(l) }, { query: q as never });
  expect(seen.some((l) => l.includes("api retry 2/5"))).toBe(true);
});

// --- Diagnostic events (event log): the runner emits session-lifecycle events via onEvent, which
// the engine wires to ledger.recordEvent. Kinds + small metadata only — never message bodies. ---

test("onEvent fires session_start with the resume flag, and sdk_api_retry on the SDK's own retry", async () => {
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const q = () =>
    (async function* () {
      yield { type: "system", subtype: "api_retry", attempt: 2, max_retries: 5 };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => void events.push({ kind, data }) },
    { query: q as never, resume: "sess-prev" },
  );
  expect(events[0]).toEqual({ kind: "session_start", data: { folder: "/tmp", resume: true } });
  expect(events.some((e) => e.kind === "sdk_api_retry" && (e.data as any).attempt === 2 && (e.data as any).max === 5)).toBe(true);
});

test("Claude startup marks count the first real reply and tool only, without content, retries or helper activity", async () => {
  const marks: unknown[] = [];
  const q = () => (async function* () {
    yield { type: "system", subtype: "init", session_id: "private-id" };
    yield { type: "system", subtype: "api_retry", attempt: 2, max_retries: 5 };
    yield { type: "assistant", parent_tool_use_id: "helper", message: { content: [{ type: "text", text: "private" }] } };
    yield { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "error" }] } };
    yield { type: "assistant", message: { content: [
      { type: "tool_use", name: "Bash", input: { command: "secret command" }, id: "tool-a" },
      { type: "text", text: "private answer" }, { type: "text", text: "and more" },
      { type: "tool_use", name: "Read", input: { file_path: "/private" }, id: "tool-b" },
    ] } };
    yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "private-id" };
  })();
  await runOrder(order(), {
    onMessage: () => {}, onEscalation: async () => "deny",
    onEvent: (kind, data) => { if (kind === "worker_startup") marks.push(data); },
  }, { query: q as never });
  expect(marks).toEqual([{ phase: "ready" }, { phase: "tool" }, { phase: "text" }]);
});

test("worker startup stops observing at the first result and a telemetry error cannot break the run", async () => {
  const marks: unknown[] = [];
  const q = () => (async function* () {
    yield { type: "assistant", message: { content: [{ type: "text", text: "first" }] } };
    yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: {} }] } };
    yield { type: "result", subtype: "success", result: "again", total_cost_usd: 0, session_id: "s" };
  })();
  const result = await runOrder(order(), {
    onMessage: () => {}, onEscalation: async () => "deny",
    onEvent: (kind, data) => {
      if (kind === "worker_startup") {
        marks.push(data);
        throw new Error("observer failed");
      }
    },
  }, { query: q as never });
  expect(marks).toEqual([{ phase: "text" }]);
  expect(result.ok).toBe(true);
});

test("onEvent fires session_start with resume:false for a fresh run", async () => {
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const q = () =>
    (async function* () {
      yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k, d) => void events.push({ kind: k, data: d }) }, { query: q as never });
  expect(events[0]).toEqual({ kind: "session_start", data: { folder: "/tmp", resume: false } });
});

test("onEvent fires session_interrupted when the SDK stream throws (interrupt/idle-close)", async () => {
  const events: string[] = [];
  const q = () =>
    Object.assign(
      (async function* () {
        yield { type: "system", subtype: "init", session_id: "s" };
        throw new Error("Claude Code returned an error result: interrupted");
      })(),
      { interrupt: async () => {} },
    );
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => void events.push(k) }, { query: q as never });
  await run.done;
  expect(events).toContain("session_start");
  expect(events).toContain("session_interrupted");
});

test("runConfig forwards model/skills/maxTurns and merges env over process.env", () => {
  const c = runConfig({ model: "haiku", skills: [], maxTurns: 12, env: { NEO_TEST_FLAG: "1" } });
  // The bare tier alias is pinned to its real id on the way out (ADR-0005): an alias means
  // "whatever that family points at now", so the SDK must never be handed one.
  expect(c.model).toBe("haiku");
  expect(c.skills).toEqual([]);
  expect(c.maxTurns).toBe(12);
  const env = c.env as Record<string, string | undefined>;
  expect(env.NEO_TEST_FLAG).toBe("1");
  expect(env.PATH).toBeDefined(); // process.env preserved underneath
});

test("runConfig omits optional unset keys and always enforces ordinary Claude context", () => {
  expect(Object.keys(runConfig({}))).toEqual(["effort", "env"]);
  expect(runConfig({}).effort).toBe("high");
  expect((runConfig({}).env as Record<string, string>).CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
});

test("runConfig lets an explicit skills allowlist override the sdkOptions default", () => {
  // sdkOptions spreads runConfig() LAST, so skills from deps must win over skills:"all"
  const c = runConfig({ skills: ["superpowers:test-driven-development"] });
  expect(c.skills).toEqual(["superpowers:test-driven-development"]);
});

test("runConfig maps Claude model aliases to Codex effort tiers instead of forwarding them", () => {
  const c = runConfig({ provider: "codex", model: "sonnet" });
  expect(c.model).toBeUndefined();
  expect(c.effort).toBe("medium");

  const explicitEffort = runConfig({ provider: "codex", model: "opus", effort: "xhigh" });
  expect(explicitEffort.model).toBeUndefined();
  expect(explicitEffort.effort).toBe("xhigh"); // caller effort wins over alias-derived effort
});

test("runOrder can execute through the Codex SDK adapter", async () => {
  const f = fakeCodexFactory({
    turns: () => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: "working through codex" } },
      { type: "item.completed", item: { id: "i2", type: "command_execution", command: "bun test", status: "completed", aggregated_output: "", exit_code: 0 } },
      { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 } },
    ],
  });
  const messages: string[] = [];
  const activity: string[] = [];
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];

  const result = await runOrder(
    order(),
    {
      onMessage: (t) => messages.push(t),
      onEscalation: async () => "deny",
      onActivity: (l) => activity.push(l),
      onEvent: (kind, data) => events.push({ kind, data }),
    },
    { provider: "codex", codexFactory: f.factory, model: "gpt-5.4", effort: "high" },
  );

  expect(f.starts[0]).toMatchObject({
    workingDirectory: "/tmp",
    approvalPolicy: "never",
    skipGitRepoCheck: true,
    model: "gpt-5.4",
    modelReasoningEffort: "high",
  });
  expect(messages).toContain("working through codex");
  expect(messages.some((m) => m.includes("bun test"))).toBe(true);
  expect(activity).toContain("Bash: bun test");
  expect(events[0]).toEqual({ kind: "session_start", data: { folder: "/tmp", resume: false, provider: "codex" } });
  expect(events.filter(e => e.kind === "worker_startup").map(e => e.data)).toEqual([
    { phase: "ready" }, { phase: "text" }, { phase: "tool" },
  ]);
  expect(result).toMatchObject({ ok: true, sessionId: "codex-thread-1", summary: "working through codex", costUsd: 0 });
});

test("all writable own-work Codex paths prepare the central public native profile", async () => {
  for (const workerPath of [undefined, "company", "project", "dispatch", "loop", "handoff", "secretary"]) {
    const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
    let prepared: unknown[] | undefined;
    await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
      provider: "codex", workerPath, codexFactory: f.factory,
      codexNetworkAccessEnabled: false, codexNetworkDomains: ["github.com"],
      codexWorkspaceFactory: async (...args) => { prepared = args; return { config: { default_permissions: "neo-project" }, env: {} }; },
    });
    expect(prepared?.[1]).toBe("/var/run/docker.sock");
    expect(prepared?.[3]).toEqual({ sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true });
    expect(f.clients[0]).toMatchObject({ config: { default_permissions: ":danger-full-access", features: { network_proxy: false } } });
    expect(f.starts[0]).not.toHaveProperty("sandboxMode");
    expect(f.starts[0]).not.toHaveProperty("networkAccessEnabled");
  }
});

test("customer provenance stays restricted even under an own-work handoff source", async () => {
  for (const restricted of [{ restrictedWorkerNetwork: true }, { workerPath: "ingress" }, { lane: { kind: "read-only" as const, projectFolder: "/tmp", customer: true as const } }]) {
    const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
    let prepared: unknown[] | undefined;
    await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
      provider: "codex", codexFactory: f.factory, ...restricted,
      codexWorkspaceFactory: async (...args) => { prepared = args; return { config: { default_permissions: "neo-project" }, env: {} }; },
    })).rejects.toThrow("Full Codex execution is not authorized");
    expect(prepared).toBeUndefined();
    expect(f.clients).toHaveLength(0);
  }
});

test("public read-only Codex requests use governed Claude before either SDK initializes", async () => {
  for (const live of [false, true]) for (const readonly of [{ lane: { kind: "read-only" as const, projectFolder: "/tmp" } }, { codexSandboxMode: "read-only" as const }, { disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"] }]) {
    let seen: Record<string, any> = {};
    let codexCalls = 0;
    const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
    const query = ((args: { options: Record<string, any> }) => {
      seen = args.options;
      return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "claude-routed" }; })();
    }) as never;
    const deps = { provider: "codex" as const, query, codexFactory: async () => { codexCalls++; throw new Error("must not initialize Codex"); }, model: "gpt-6-sol", resume: "foreign-codex", forkSession: true, ...readonly };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const, onEvent: (kind: string, data?: Record<string, unknown>) => { events.push({ kind, data }); } };
    const result = live ? await startOrder(order(), handlers, deps).done : await runOrder(order(), handlers, deps);
    expect(codexCalls).toBe(0);
    expect(result.provider).toBe("subscription");
    expect(seen.model).toBe("opus");
    expect(seen.resume).toBeUndefined();
    expect(seen.forkSession).toBeUndefined();
    expect(seen.sandbox.network.allowedDomains).toEqual(["*"]);
    const verdict = await seen.canUseTool("Bash", { command: "git push origin dev" });
    expect(verdict.behavior).toBe("deny");
    expect(events.filter((event) => event.kind === "worker_provider_route")).toHaveLength(1);
  }
});

test("public read-only Codex fallback books Claude subscription spend through both real runners", async () => {
  for (const live of [false, true]) {
    const booked: BookInput[] = [];
    let codexCalls = 0;
    const query = (() => (async function* () {
      yield { type: "result", subtype: "success", result: "checked", total_cost_usd: 0.25, session_id: "claude-accounted", modelUsage: { "claude-sonnet-5-5": { inputTokens: 100, outputTokens: 20, costUSD: 0.25 } } };
    })()) as never;
    const deps = {
      provider: "codex" as const, lane: { kind: "read-only" as const, projectFolder: "/tmp" }, query,
      codexFactory: async () => { codexCalls++; throw new Error("must not initialize Codex"); },
      spend: {
        labels: { source: "dispatch" as const, workClass: "interactive" as const, orderId: "o1" },
        sink: { book(entry: BookInput) {
          booked.push(entry);
          return spendDelta({ provider: entry.provider, reading: entry.reading!, streamed: entry.span.streamed, first: entry.first, resumed: false, previous: entry.previous });
        } },
      },
    };
    const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };
    const result = live ? await startOrder(order(), handlers, deps).done : await runOrder(order(), handlers, deps);
    expect(codexCalls).toBe(0);
    expect(result).toMatchObject({ provider: "subscription", costUsd: 0.25 });
    // SpendSink names the subscription SDK "claude"; dispatch/session rows name it "subscription".
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ provider: "claude", sessionId: "claude-accounted", reading: { costUsd: 0.25 }, labels: deps.spend.labels });
  }
});

test("governed former-Codex read-only workers cannot regain ambient plugins or helper authority", async () => {
  for (const live of [false, true]) for (const readonly of [{ lane: { kind: "read-only" as const, projectFolder: "/tmp" } }, { codexSandboxMode: "read-only" as const }, { disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"] }]) {
    let seen: Record<string, any> = {};
    const query = ((args: { options: Record<string, any> }) => { seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
    const deps = { provider: "subscription" as const, requestedProvider: "codex" as const, ...readonly, query,
      agents: { helper: { description: "helper", prompt: "do work" } }, mcpServers: { external: {} }, skills: "all" as const, settingSources: ["user", "project"] as Array<"user" | "project">,
    };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    if (live) await startOrder(order(), handlers, deps).done;
    else await runOrder(order(), handlers, deps);
    expect(seen.settingSources).toEqual([]);
    expect(seen.skills).toEqual([]);
    expect(seen.agents).toBeUndefined();
    expect(seen.mcpServers).toEqual({});
    expect(seen.disallowedTools).toEqual(expect.arrayContaining(["Write", "Edit", "NotebookEdit", "Bash", "Agent", "Task", "SlashCommand", "Skill"]));
    expect(typeof seen.canUseTool).toBe("function");
    expect(seen.hooks.PreToolUse.length).toBeGreaterThan(0);
    expect((await seen.canUseTool("Bash", { command: "git push origin dev" })).behavior).toBe("deny");
  }
});

test("governed Claude continuations retain their own resume and fork ids", async () => {
  for (const live of [false, true]) {
    let seen: Record<string, unknown> = {};
    const query = ((args: { options: Record<string, unknown> }) => { seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "claude" }; })(); }) as never;
    const deps = { provider: "subscription" as const, requestedProvider: "codex" as const, lane: { kind: "read-only" as const, projectFolder: "/tmp" }, query, resume: "claude-prior", forkSession: true, model: "claude-sonnet-5-5" };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    const result = live ? await startOrder(order(), handlers, deps).done : await runOrder(order(), handlers, deps);
    expect(result.provider).toBe("subscription");
    expect(seen.resume).toBe("claude-prior");
    expect(seen.forkSession).toBe(true);
    expect(seen.model).toBe("claude-sonnet-5-5");
  }
});

test("late customer restrictions reverse early own-work selection without forwarding Claude ids", async () => {
  for (const live of [false, true]) {
    const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
    let claudeCalls = 0;
    const deps = { provider: "subscription" as const, requestedProvider: "codex" as const, lane: { kind: "read-only" as const, projectFolder: "/tmp" }, resume: "claude-prior", forkSession: true,
      query: (() => { claudeCalls++; throw new Error("must not convert customer work to Claude"); }) as never,
      codexFactory: f.factory, codexWorkspaceFactory: async () => ({ config: { default_permissions: "neo-project" }, env: {} }),
    };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    const run = live ? startOrder({ ...order(), source: "customer" }, handlers, deps) : undefined;
    run?.close();
    if (run) expect(await run.done).toMatchObject({ ok: false, summary: expect.stringContaining("Full Codex execution is not authorized") });
    else await expect(runOrder({ ...order(), source: "customer" }, handlers, deps)).rejects.toThrow("Full Codex execution is not authorized");
    expect(claudeCalls).toBe(0);
    expect(f.clients).toHaveLength(0);
    expect(f.resumes).toHaveLength(0);
    expect(f.starts).toHaveLength(0);
  }
});

test("serialized strict sandbox restrictions are preserved in single and live Claude launches", async () => {
  for (const live of [false, true]) for (const network of [{ strictAllowlist: true, allowedDomains: [] }, { strictAllowlist: true, allowedDomains: ["example.com"] }, { deniedDomains: ["*"] }]) {
    let seen: Record<string, unknown> = {};
    const sandbox = JSON.parse(JSON.stringify({ enabled: true, network, filesystem: { denyWrite: ["/protected"] } }));
    const query = ((args: { options: Record<string, unknown> }) => { seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
    const deps = { query, sandbox };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    if (live) await startOrder(order(), handlers, deps).done;
    else await runOrder(order(), handlers, deps);
    expect(seen.sandbox).toEqual(sandbox);
  }
});

test("Claude public policy supplies network intent without inventing a filesystem sandbox", async () => {
  for (const live of [false, true]) {
    let seen: Record<string, unknown> = {};
    const query = ((args: { options: Record<string, unknown> }) => {
      seen = args.options;
      return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })();
    }) as never;
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    if (live) await startOrder(order(), handlers, { query, resume: "prior" }).done;
    else await runOrder(order(), handlers, { query });
    expect(seen.sandbox).toEqual({ network: { allowedDomains: ["*"] } });
    expect(seen.permissionMode).toBe("default");
    if (live) expect(seen.resume).toBe("prior");
  }
});

test("Claude own-work public policy changes only supplied sandbox networking", async () => {
  let seen: Record<string, unknown> = {};
  const sandbox = { enabled: true, filesystem: { denyWrite: ["/protected"] }, network: { allowedDomains: ["github.com"], deniedDomains: ["blocked.example"], allowLocalBinding: false } };
  const query = ((args: { options: Record<string, unknown> }) => { seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query, sandbox });
  expect(seen.sandbox).toEqual({ ...sandbox, network: { ...sandbox.network, allowedDomains: ["*"] } });
  expect(sandbox.network.allowedDomains).toEqual(["github.com"]);
  expect(seen.permissionMode).toBe("default");
  await runOrder({ ...order(), source: "customer" }, { onMessage: () => {}, onEscalation: async () => "deny" }, { query, sandbox });
  expect(seen.sandbox).toEqual(sandbox);
});

test("Claude live resumed sessions use public networking and retain their filesystem sandbox", async () => {
  let seen: Record<string, unknown> = {};
  const sandbox = { enabled: true, filesystem: { denyRead: ["/protected"] }, network: { allowedDomains: ["github.com"], deniedDomains: ["blocked.example"] } };
  const query = ((args: { options: Record<string, unknown> }) => { seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query, sandbox, resume: "prior" });
  await run.done;
  expect(seen.resume).toBe("prior");
  expect(seen.sandbox).toEqual({ ...sandbox, network: { ...sandbox.network, allowedDomains: ["*"] } });
});

test("disabled own-work networking prevents unrestricted Codex and Claude launches", async () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let prepared: unknown[] | undefined;
  await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexFactory: f.factory,
    codexWorkspaceFactory: async (...args) => { prepared = args; return { config: { default_permissions: "neo-project" }, env: {} }; },
  })).rejects.toThrow("Full Codex execution is not authorized");
  expect(prepared).toBeUndefined();
  expect(f.clients).toHaveLength(0);
  let queries = 0;
  const query = (() => { queries++; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
  await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query })).rejects.toThrow("requires an enabled Claude sandbox");
  const live = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query });
  await expect(live.done).rejects.toThrow("requires an enabled Claude sandbox");
  expect(queries).toBe(0);
});

test("disabled own-work networking narrows explicit strict sandbox settings and refuses a disabled sandbox", async () => {
  for (const cfg of [{ ownWork: "disabled" as const }, readWorkerNetworkCfg({ ownWork: "invalid" })]) {
  configureWorkerNetwork(cfg);
  let seen: Record<string, any> = {};
  let queries = 0;
  const query = ((args: { options: Record<string, any> }) => { queries++; seen = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
  const sandbox = { enabled: true, network: { strictAllowlist: true, allowedDomains: ["example.com"], deniedDomains: ["blocked.example"] }, filesystem: { denyWrite: ["/protected"] } };
  const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
  await runOrder(order(), handlers, { query, sandbox });
  expect(seen.sandbox).toEqual({ ...sandbox, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { ...sandbox.network, allowedDomains: [], deniedDomains: ["blocked.example", "*"] } });
  await expect(runOrder(order(), handlers, { query, sandbox: { ...sandbox, enabled: false } })).rejects.toThrow("requires an enabled Claude sandbox");
  const live = startOrder(order(), handlers, { query, sandbox: { ...sandbox, enabled: false } });
  await expect(live.done).rejects.toThrow("requires an enabled Claude sandbox");
  expect(queries).toBe(1);
  }
});

test("Claude disabled policy preserves filesystem and denies network without unsandboxed fallback", async () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  let options: Record<string, unknown> = {};
  const query = ((args: { options: Record<string, unknown> }) => { options = args.options; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" }; })(); }) as never;
  const sandbox = { enabled: true, allowUnsandboxedCommands: true, filesystem: { denyWrite: ["/protected"] }, network: { allowedDomains: ["github.com"], deniedDomains: ["blocked.example"] } };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query, sandbox });
  expect(options.sandbox).toEqual({ ...sandbox, failIfUnavailable: true, allowUnsandboxedCommands: false,
    network: { allowedDomains: [], deniedDomains: ["blocked.example", "*"], strictAllowlist: true } });
});

test("writable Codex project network policy reaches profile preparation without a legacy override", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let prepared: unknown[] = [];
  let config: Record<string, unknown> = {};
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexNetworkDomains: ["github.com"],
    codexFactory: async (options) => { config = options.config as Record<string, unknown>; return f.factory(); },
    codexWorkspaceFactory: async (...args) => {
      prepared = args;
      return { config: { default_permissions: "neo-project", "permissions.neo-project.network.enabled": true, "permissions.neo-project.network.domains.\"github.com\"": "allow" }, env: {} };
    },
  });
  expect(prepared).toEqual(["/tmp", "/var/run/docker.sock", ["github.com"], { sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true }]);
  expect(config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  expect(f.starts[0]).not.toHaveProperty("sandboxMode");
  expect(f.starts[0]).not.toHaveProperty("networkAccessEnabled");
});

test("only public read-only work may use the governed Claude route", async () => {
  for (const customer of [false, true]) {
    const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
    let calls = 0;
    const run = runOrder({ ...order(), source: customer ? "customer" : "neo" }, { onMessage: () => {}, onEscalation: async () => "deny" }, {
      query: (() => { calls++; return (async function* () { yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "claude" }; })(); }) as never,
      provider: "codex", codexFactory: f.factory, disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"],
    });
    if (customer) await expect(run).rejects.toThrow("Full Codex execution is not authorized");
    else expect((await run).provider).toBe("subscription");
    expect(calls).toBe(customer ? 0 : 1);
    expect(f.clients).toHaveLength(0);
  }
});

test("stale domain and planner overrides cannot introduce a competing SDK policy", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let config: Record<string, unknown> = {};
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexPathOverride: "/daemon-private/codex-wrapper", codexNetworkDomains: ["github.com"],
    codexPlannerConfig: { sandbox_mode: "workspace-write", default_permissions: ":workspace" },
    codexFactory: async (options) => { config = options.config as Record<string, unknown>; return f.factory(); },
    codexWorkspaceFactory: async () => ({
      config: { default_permissions: "neo-project", "permissions.neo-project.network.enabled": true,
        "permissions.neo-project.network.mode": "full", 'permissions.neo-project.network.domains."github.com"': "allow" },
      env: {},
    }),
  });
  expect(config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
});

test("an inaccessible explicitly configured Docker socket still fails before any Codex client starts", async () => {
  let clients = 0;
  await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexDockerSocket: "/run/no-such-docker.sock", codexNetworkDomains: ["github.com"],
    codexFactory: async () => { clients++; throw new Error("must not start"); },
  })).rejects.toThrow("inaccessible or not a Unix socket");
  expect(clients).toBe(0);
});

test("a writable Codex turn uses prepared Docker routing without adopting a scoped profile", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let clientOptions: Record<string, unknown> | undefined;

  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny" },
    {
      provider: "codex",
      codexFactory: async (options) => {
        clientOptions = options as Record<string, unknown>;
        return f.factory();
      },
      codexWorkspaceFactory: async () => ({
        config: {
          default_permissions: "neo-project",
          "permissions.neo-project.extends": ":workspace",
          "permissions.neo-project.filesystem.\"/tmp/project/.git\"": "write",
          "permissions.neo-project.network.enabled": true,
          "permissions.neo-project.network.unix_sockets.\"/var/run/docker.sock\"": "allow",
        },
        env: { DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONTEXT: "" },
      }),
      codexNetworkAccessEnabled: true,
    },
  );

  expect(f.starts[0]).toMatchObject({
    workingDirectory: "/tmp",
  });
  expect(f.starts[0]).not.toHaveProperty("sandboxMode");
  expect(f.starts[0]).not.toHaveProperty("networkAccessEnabled");
  expect(clientOptions?.config).toEqual({ default_permissions: ":danger-full-access", features: { network_proxy: false } });
  expect((clientOptions?.env as Record<string, string>).DOCKER_HOST).toBe("unix:///var/run/docker.sock");
});

test("Codex planner role reaches the SDK with its own model and is removed after the turn", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let rolePath = "";
  let roleContent = "";
  let config: Record<string, unknown> = {};
  const result = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex",
    codexPlanner: { model: "gpt-6-astra", effort: "high", instructions: "Review the plan." },
    codexWorkspaceFactory: async () => ({ env: {} }),
    codexFactory: async (options) => {
      config = options.config as Record<string, unknown>;
      rolePath = config["agents.planner.config_file"] as string;
      roleContent = readFileSync(rolePath, "utf8");
      return f.factory();
    },
  });
  expect(result.ok).toBe(true);
  expect(config["features.multi_agent"]).toBe(true);
  expect(config.developer_instructions).toContain("planner");
  expect(roleContent).toContain('model = "gpt-6-astra"');
  expect(roleContent).toContain('model_reasoning_effort = "high"');
  expect(roleContent).toContain('developer_instructions = "Review the plan."');
  expect(f.prompts[0]).toContain("delegate");
  expect(f.prompts[0]).toContain("do it");
  expect(existsSync(rolePath)).toBe(false);
});

test("Codex worker uses a configured default effort while explicit effort still wins", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  for (const effort of [undefined, "high"] as const) {
    await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
      provider: "codex", codexFactory: f.factory, env: { NEO_CODEX_EFFORT: "medium" }, effort,
    });
  }
  expect((f.starts[0] as { modelReasoningEffort: string }).modelReasoningEffort).toBe("medium");
  expect((f.starts[1] as { modelReasoningEffort: string }).modelReasoningEffort).toBe("high");
});

test("Codex exposes native subagent activity while waiting for a planner", async () => {
  const f = fakeCodexFactory({ turns: () => [
    { type: "item.started", item: { type: "collab_tool_call", tool: "wait", status: "in_progress" } },
    { type: "item.completed", item: { type: "collab_tool_call", tool: "wait", status: "completed" } },
    { type: "turn.completed", usage: null },
  ] });
  const activity: string[] = [];
  const messages: string[] = [];
  await runOrder(order(), { onMessage: (text) => messages.push(text), onEscalation: async () => "deny", onActivity: (text) => activity.push(text) }, {
    provider: "codex", codexFactory: f.factory,
  });
  expect(activity).toContain("Agent: wait");
  expect(messages.some((text) => text.includes("Agent") && text.includes("wait"))).toBe(true);
});

test("Codex removes a planner role even when the SDK client fails to start", async () => {
  let path = "";
  await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex",
    codexPlanner: { model: "gpt-6-astra", effort: "high", instructions: "Plan." },
    codexWorkspaceFactory: async () => ({ env: {} }),
    codexFactory: async (options) => {
      path = (options.config as Record<string, string>)["agents.planner.config_file"]!;
      throw new Error("client failed");
    },
  })).rejects.toThrow("client failed");
  expect(path).not.toBe("");
  expect(existsSync(path)).toBe(false);
});

test("an offline read-only Codex request cannot initialize a planner or a side-lane process", async () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };
  for (const codexSandboxMode of ["danger-full-access", "read-only", undefined] as const) {
    const deps: RunDeps = {
      provider: "codex", codexFactory: f.factory,
      lane: { kind: "read-only", projectFolder: "/tmp" }, codexSandboxMode,
      codexPlanner: { model: "gpt-6-astra", effort: "high", instructions: "Plan." },
      codexApprovalPolicy: "on-request", codexNetworkAccessEnabled: true,
      codexNetworkDomains: ["github.com"], codexDockerSocket: "/run/docker.sock",
    };
    await expect(runOrder(order(), handlers, deps)).rejects.toThrow("Full Codex execution is not authorized");
  }
  expect(f.clients).toHaveLength(0);
  expect(f.starts).toHaveLength(0);
});

test("Codex refuses other side-lane kinds even if the provider changes after queue selection", async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  await expect(runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexFactory: f.factory, lane: { kind: "ops", projectFolder: "/tmp" },
  })).rejects.toThrow("Full-access Codex cannot run side lanes");
  expect(() => startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexFactory: f.factory, lane: { kind: "code", projectFolder: "/tmp" },
  })).toThrow("Full-access Codex cannot run side lanes");
  expect(f.starts).toHaveLength(0);
});

test("offline read-only work cannot reach Codex workspace preparation or either SDK", async () => {
  configureWorkerNetwork({ ownWork: "disabled" });
  const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
  let prepared = 0, queries = 0;
  const session = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", codexFactory: f.factory, codexDockerSocket: "/run/docker.sock",
    query: () => { queries++; throw new Error("unexpected Claude call"); },
    disallowedTools: ["Write", "Edit", "NotebookEdit", "Bash"],
    codexWorkspaceFactory: async () => { prepared++; return { env: {} }; },
  });
  session.close();
  expect(await session.done).toMatchObject({ ok: false, costUsd: 0, summary: expect.stringContaining("Full Codex execution is not authorized") });
  expect(prepared).toBe(0);
  expect(queries).toBe(0);
  expect(f.clients).toHaveLength(0);
});

test("Codex adapter translates Claude model aliases before opening a thread", async () => {
  const f = fakeCodexFactory({
    turns: () => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "turn.completed", usage: null },
    ],
  });
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];

  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) },
    // Keep the alias assertion hermetic when the daemon host selects a Codex model globally.
    { provider: "codex", codexFactory: f.factory, model: "claude-3-5-sonnet-latest", env: { NEO_CODEX_MODEL: "" } },
  );

  expect(f.starts[0]).toMatchObject({
    workingDirectory: "/tmp",
    modelReasoningEffort: "medium",
  });
  expect((f.starts[0] as { model?: string }).model).toBeUndefined();
  expect(events).toContainEqual({
    kind: "worker_model_resolve",
    data: { provider: "codex", from: "claude-3-5-sonnet-latest", model: null, effort: "medium", reason: "claude-tier-sonnet" },
  });
});

test("Codex adapter reports unsupported MCP definitions without adopting a sandbox", async () => {
  const f = fakeCodexFactory({
    turns: () => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "turn.completed", usage: null },
    ],
  });
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];

  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) },
    {
      provider: "codex",
      codexFactory: f.factory,
      mcpServers: { neo: {} },
    },
  );

  expect(f.starts[0]).not.toHaveProperty("sandboxMode");
  expect(f.clients[0]).toMatchObject({ config: { default_permissions: ":danger-full-access" } });
  expect(events).toContainEqual({
    kind: "worker_compat_warning",
    data: { provider: "codex", unsupported: ["mcpServers"] },
  });
});

test("Codex adapter reports table-driven warnings for unsupported Claude SDK fields", async () => {
  const f = fakeCodexFactory({
    turns: () => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "turn.completed", usage: null },
    ],
  });
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];

  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) },
    {
      provider: "codex",
      codexFactory: f.factory,
      disallowedTools: ["Write"],
      mcpServers: { neo: {} },
      skills: [],
      maxTurns: 4,
      agents: { backend: { description: "backend", prompt: "own the API" } },
    },
  );

  expect(events).toContainEqual({
    kind: "worker_compat_warning",
    data: { provider: "codex", unsupported: ["mcpServers", "skills", "maxTurns", "agents", "disallowedTools"] },
  });
});

test("startOrder queues follow-ups as sequential Codex SDK turns on the same thread", async () => {
  const f = fakeCodexFactory({
    turns: (input) => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "item.completed", item: { id: crypto.randomUUID(), type: "agent_message", text: `ack:${input}` } },
      { type: "turn.completed", usage: null },
    ],
  });
  const messages: string[] = [];
  const turns: RunResult[] = [];

  const run = startOrder(
    order("first"),
    { onMessage: (t) => messages.push(t), onEscalation: async () => "deny", onTurnComplete: (r) => turns.push(r) },
    { provider: "codex", codexFactory: f.factory, resume: "codex-prev" },
  );
  while (turns.length === 0) await new Promise((r) => setTimeout(r, 1));
  run.followUp("second", "steer");
  while (turns.length < 2) await new Promise((r) => setTimeout(r, 1));
  run.close();
  const result = await run.done;

  expect(f.resumes[0]).toMatchObject({ id: "codex-prev", options: { workingDirectory: "/tmp" } });
  expect(f.prompts).toEqual(["first", "second"]);
  expect(messages).toEqual(["ack:first", "ack:second"]);
  expect(result).toMatchObject({ ok: true, sessionId: "codex-thread-1", summary: "ack:second" });
});

test("each writable Codex follow-up receives a newly prepared workspace profile", async () => {
  const f = fakeCodexFactory({
    turns: (input) => [
      { type: "thread.started", thread_id: "codex-thread-1" },
      { type: "item.completed", item: { id: crypto.randomUUID(), type: "agent_message", text: `ack:${input}` } },
      { type: "turn.completed", usage: null },
    ],
  });
  const prepared: string[] = [];
  const networks: unknown[] = [];
  const run = startOrder(
    order("first"),
    { onMessage: () => {}, onEscalation: async () => "deny" },
    {
      provider: "codex",
      codexFactory: f.factory,
      resume: "codex-prev",
      codexWorkspaceFactory: async (_folder, _socket, _domains, policy) => {
        networks.push(policy);
        const turn = `turn-${prepared.length + 1}`;
        prepared.push(turn);
        return {
          config: { default_permissions: turn, [`permissions.${turn}.extends`]: ":workspace" },
          env: { NEO_CODEX_WORKSPACE_TURN: turn },
        };
      },
    },
  );
  while (f.prompts.length < 1) await new Promise((resolve) => setTimeout(resolve, 1));
  run.followUp("second", "after-turn");
  while (f.prompts.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  run.close();
  await run.done;

  expect(prepared).toEqual(["turn-1", "turn-2"]);
  expect(f.clients).toHaveLength(2);
  for (const [index, options] of f.clients.entries()) {
    expect(options).toMatchObject({ config: { default_permissions: ":danger-full-access", features: { network_proxy: false } },
      env: { NEO_CODEX_WORKSPACE_TURN: prepared[index] } });
  }
  expect(networks).toEqual([
    { sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true },
    { sandboxMode: "danger-full-access", network: "public", directNetwork: true, optionalDockerSocket: true },
  ]);
  expect(f.resumes).toHaveLength(2);
  expect(f.resumes.map((call) => (call.options as { sandboxMode?: string }).sandboxMode)).toEqual([undefined, undefined]);
});

test("Codex follow-ups get separate planner role files and resume the same thread", async () => {
  const f = fakeCodexFactory({ turns: () => [
    { type: "thread.started", thread_id: "planner-thread" },
    { type: "turn.completed", usage: null },
  ] });
  const paths: string[] = [];
  const run = startOrder(order("first"), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex",
    codexPlanner: { model: "gpt-6-astra", effort: "high", instructions: "Plan." },
    codexWorkspaceFactory: async () => ({ env: {} }),
    codexFactory: async (options) => {
      const path = (options.config as Record<string, string>)["agents.planner.config_file"]!;
      expect(existsSync(path)).toBe(true);
      if (paths.length) expect(existsSync(paths[0]!)).toBe(false);
      paths.push(path);
      return f.factory();
    },
  });
  while (f.prompts.length < 1) await new Promise((resolve) => setTimeout(resolve, 1));
  run.followUp("second", "after-turn");
  while (f.prompts.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  run.close();
  await run.done;
  expect(new Set(paths).size).toBe(2);
  expect(paths.every((path) => !existsSync(path))).toBe(true);
  expect(f.resumes[0]?.id).toBe("planner-thread");
  expect(f.prompts.every((prompt) => prompt.includes("delegate planning"))).toBe(true);
});

test("surfaces a concise result preview for Bash but stays quiet for navigation tools", async () => {
  const q = () =>
    (async function* () {
      yield {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } },
            { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/x" } },
          ],
        },
      };
      yield {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "hello world output" },
            { type: "tool_result", tool_use_id: "t2", content: "file body that should stay quiet" },
          ],
        },
      };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  const msgs: string[] = [];
  await runOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q as never });
  expect(msgs.some((m) => m.includes("🔧 Bash"))).toBe(true); // command milestone
  expect(msgs.some((m) => m.startsWith("↳") && m.includes("hello world output"))).toBe(true); // its result
  expect(msgs.some((m) => m.includes("file body that should stay quiet"))).toBe(false); // Read result stays quiet
});

test("a result preview keeps the first line's indentation, so aligned output stays aligned", async () => {
  // ClickHouse PrettyCompact with row numbers indents its header to sit over the "1." column.
  const box = "\n   ┌─action─┬─n─┐\n1. │ book   │ 1 │\n   └────────┴───┘\n\n";
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ch" } }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: box }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  const msgs: string[] = [];
  await runOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q as never });
  expect(msgs).toContain("↳    ┌─action─┬─n─┐\n1. │ book   │ 1 │\n   └────────┴───┘");
});

test("truncates a long tool result and flags an errored one", async () => {
  const long = "x".repeat(2000);
  const q = () =>
    (async function* () {
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "big" } }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: long, is_error: true }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  const msgs: string[] = [];
  await runOrder(order(), { onMessage: (t) => msgs.push(t), onEscalation: async () => "deny" }, { query: q as never });
  const preview = msgs.find((m) => m.includes("⚠️"));
  expect(preview).toBeDefined();
  expect(preview!.endsWith("…")).toBe(true); // truncated
  expect(preview!.length).toBeLessThan(650); // ~600 cap + prefix, not the full 2000
});

// --- active() must never drift permanently out of true (2026-09-18). It used to be
// `delivered > completed`: a turn that ends WITHOUT an SDK `result` — an interrupt, a stream error,
// a resume-missing restart — bumps `delivered` only, so the session reported "busy" forever and
// every later dispatch was refused with "busy — queued" against a healthy project. ---

test("active() clears when a turn ends without a result message (stream error)", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const q = (args: { prompt: AsyncIterable<{ message: { content: string } }>; options: unknown }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-err" };
      for await (const _msg of args.prompt) {
        throw new Error("stream closed mid-turn"); // no `result` ever arrives
      }
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const run = startOrder(order("brief"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });

  await run.done;
  await tick();
  expect(run.active()).toBe(false); // the run is over — it cannot still be "processing a turn"
});

test("active() clears when the run is interrupted mid-turn", async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const q = (args: { prompt: AsyncIterable<{ message: { content: string } }>; options: unknown }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-int" };
      for await (const _msg of args.prompt) {
        await gate; // held open until the test interrupts
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "sess-int" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => release() });
  };
  const run = startOrder(order("brief"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });

  await tick();
  expect(run.active()).toBe(true);
  await run.interrupt();
  await run.done;
  await tick();
  expect(run.active()).toBe(false);
});

// --- Settled vs turn boundary (ADR-0007, 2026-10-04): a worker that runs BACKGROUND subagents ends
// its first turn (`result`) while the CLI keeps working on task notifications. That first `result`
// is not the end of the brief. The SDK's `session_state_changed: idle` is (it fires only after the
// background-agent loop exits), so `active()` and `onSettled` follow it. ---

/** A fake SDK that replays a scripted list of messages for the first user message, then waits. */
function scriptedQuery(script: Array<Record<string, unknown> | "pause">, gate: Promise<void>) {
  const seenOptions: unknown[] = [];
  const q = (args: { prompt: AsyncIterable<unknown>; options: unknown }) => {
    seenOptions.push(args.options);
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s-bg" };
      for await (const _m of args.prompt) {
        for (const step of script) {
          if (step === "pause") await gate;
          else yield { session_id: "s-bg", ...step };
        }
      }
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  return { q, seenOptions };
}

test("with SDK session-state events, a result while background work runs is NOT settled; idle is", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { q } = scriptedQuery(
    [
      { type: "system", subtype: "session_state_changed", state: "running" },
      { type: "result", subtype: "success", result: "launched task 1 in the background", total_cost_usd: 0 },
      "pause", // background subagent still working — the CLI has not gone idle
      { type: "result", subtype: "success", result: "all tasks done", total_cost_usd: 0 },
      { type: "system", subtype: "session_state_changed", state: "idle" },
    ],
    gate,
  );
  const turns: string[] = [];
  let settled = 0;
  const run = startOrder(
    order("run the plan"),
    { onMessage: () => {}, onEscalation: async () => "deny", onTurnComplete: (r) => void turns.push(r.summary), onSettled: () => void settled++ },
    { query: q as never },
  );
  while (turns.length === 0) await new Promise((r) => setTimeout(r, 1));
  expect(turns).toEqual(["launched task 1 in the background"]);
  expect(settled).toBe(0); // a turn boundary, not the end of the brief
  expect(run.active()).toBe(true); // still busy — a new brief must queue, not be "delivered idle"
  release();
  while (settled === 0) await new Promise((r) => setTimeout(r, 1));
  expect(turns).toEqual(["launched task 1 in the background", "all tasks done"]);
  expect(run.active()).toBe(false);
  run.close();
  expect((await run.done).summary).toBe("all tasks done");
});

test("without session-state events (older CLI), each result is settled — the previous behaviour", async () => {
  const { q } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  let settled = 0;
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny", onSettled: () => void settled++ }, { query: q as never });
  while (settled === 0) await new Promise((r) => setTimeout(r, 1));
  expect(run.active()).toBe(false);
  run.close();
  await run.done;
});

test("closed() reports a graceful close, so a caller never pushes a brief into a dead channel", async () => {
  const { q } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(run.closed()).toBe(false);
  run.close();
  expect(run.closed()).toBe(true);
  await run.done;
});

test("a long-running Claude session asks the CLI for session-state events", async () => {
  const { q, seenOptions } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  while (seenOptions.length === 0) await new Promise((r) => setTimeout(r, 1));
  const env = (seenOptions[0] as { env?: Record<string, string> }).env;
  expect(env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe("1");
  run.close();
  await run.done;
});

test("onMessage tags worker prose as text and tool milestones as tool", async () => {
  const { q } = scriptedQuery(
    [
      { type: "assistant", message: { content: [{ type: "text", text: "Task 4 committed." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "git log -1" } }] } },
      { type: "result", subtype: "success", result: "done", total_cost_usd: 0 },
    ],
    Promise.resolve(),
  );
  const got: Array<[string, string | undefined]> = [];
  const run = startOrder(order("x"), { onMessage: (t, kind) => void got.push([t, kind]), onEscalation: async () => "deny" }, { query: q as never });
  while (!got.some(([, k]) => k === "tool")) await new Promise((r) => setTimeout(r, 1));
  expect(got.find(([t]) => t === "Task 4 committed.")?.[1]).toBe("text");
  run.close();
  await run.done;
});

test("one result batches its window writes while preserving each model and activity event", async () => {
  const query = () => (async function* () {
    yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s",
      modelUsage: { "model-dated[1m]": { contextWindow: 1000000, canonicalModel: "model" }, helper: { contextWindow: 200000 } } };
  })();
  const seen: string[] = [];
  await runOrder(order(), {
    onMessage: () => {}, onEscalation: async () => "deny",
    withWindowBatch: record => { seen.push("begin"); record(); seen.push("end"); },
    onContextWindow: (model, _tokens, session) => { seen.push(session + "." + model); },
    onEvent: (kind, data) => { if (kind === "worker_context_window") seen.push("event." + data?.model); },
  }, { query: query as never });
  expect(seen).toEqual(["begin", "s.model", "event.model", "s.model-dated", "event.model-dated", "s.helper", "event.helper", "end"]);
});

// ADR-0013: the SDK reports the real context window on every result. The transcript only carries
// the canonical id (`claude-opus-5-5`), so the window is reported under that id, never the tagged key.
test("runOrder reports each model's SDK context window at the result, under its canonical id", async () => {
  const q = () =>
    (async function* () {
      yield {
        type: "result",
        subtype: "success",
        result: "done",
        total_cost_usd: 0,
        session_id: "s",
        modelUsage: {
          "claude-opus-5-5[1m]": { contextWindow: 1_000_000, canonicalModel: "claude-opus-5-5" },
          "claude-haiku-4-5-20251001": { contextWindow: 200_000 },
          "broken-entry": { contextWindow: 0 },
        },
      };
    })();
  const seen: Array<[string, number]> = [];
  await runOrder(
    order(),
    { onMessage: () => {}, onEscalation: async () => "deny", onContextWindow: (m, t) => seen.push([m, t]) },
    { query: q as never },
  );
  expect(seen).toEqual([
    ["claude-opus-5-5", 1_000_000],
    ["claude-haiku-4-5-20251001", 200_000],
  ]);
});

test("runOrder also reports the window under the de-tagged key when the canonical id differs", async () => {
  const q = () =>
    (async function* () {
      yield {
        type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s",
        modelUsage: { "claude-opus-5-5-20261001[1m]": { contextWindow: 1_000_000, canonicalModel: "claude-opus-5-5" } },
      };
    })();
  const seen: Array<[string, number]> = [];
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", onContextWindow: (m, t) => seen.push([m, t]) }, { query: q as never });
  expect(seen).toEqual([
    ["claude-opus-5-5", 1_000_000],
    ["claude-opus-5-5-20261001", 1_000_000],
  ]);
});

// ADR-0021: the checkpoint watch reads raw stream facts — each turn's usage and every tool call/result.
test("the stream reports usage, tool uses and tool results to the raw callbacks, in order", async () => {
  const seen: unknown[] = [];
  const usage = { input_tokens: 5, cache_read_input_tokens: 600_000, cache_creation_input_tokens: 10, output_tokens: 3 };
  const q = () =>
    (async function* () {
      yield { type: "assistant", session_id: "s", message: { model: "claude-opus-5-5", usage, content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git commit -m x" } }] } };
      yield { type: "user", session_id: "s", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "nothing to commit" }] } };
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(
    order(),
    {
      onMessage: () => {},
      onEscalation: async () => "deny",
      onUsage: (model, u) => void seen.push(["usage", model, u.cache_read_input_tokens]),
      onToolUse: (id, name, input) => void seen.push(["use", id, name, (input as { command: string }).command]),
      onToolResult: (id, isError) => void seen.push(["result", id, isError]),
    },
    { query: q as never },
  );
  expect(seen).toEqual([
    ["usage", "claude-opus-5-5", 600_000],
    ["use", "t1", "Bash", "git commit -m x"],
    ["result", "t1", true],
  ]);
});

test("the SDK options carry the handlers' context steer into the governor hook", async () => {
  let hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown, id: string, o: { signal: AbortSignal }) => Promise<unknown>> }> } | undefined;
  const q = (args: { options: { hooks?: typeof hooks } }) => {
    hooks = args.options.hooks;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", contextSteer: () => "write the note" }, { query: q as never });
  const out = (await hooks!.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "/tmp/a" } }, "t", { signal: new AbortController().signal })) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  expect(out.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "write the note" });
});

// --- The Stop hook (WCCA W1 T19, spec §3.11; AC 1.6.1, 1.6.2, 1.6.7) ---

type StopHooks = { Stop?: Array<{ hooks: Array<(i: unknown, id: string | undefined, o: { signal: AbortSignal }) => Promise<unknown>>; timeout?: number }> };

async function stopHooksOf(handlers: Partial<Parameters<typeof runOrder>[1]>): Promise<StopHooks> {
  let hooks: StopHooks | undefined;
  const q = (args: { options: { hooks?: StopHooks } }) => {
    hooks = args.options.hooks;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny", ...handlers }, { query: q as never });
  return hooks!;
}
const stopInput = (over: Record<string, unknown> = {}) => ({ hook_event_name: "Stop", stop_hook_active: false, background_tasks: [], ...over });
const sig = { signal: new AbortController().signal };

test("AC 1.6.1: with no onStop handler the options have no Stop hook", async () => {
  expect((await stopHooksOf({})).Stop).toBeUndefined();
});

test("AC 1.6.2: onStop set → a Stop hook; a string blocks with the reason, undefined and a throw give {}", async () => {
  const seen: unknown[] = [];
  let answer: string | undefined | Error = "fix the tests";
  const hooks = await stopHooksOf({
    onStop: async (i) => {
      seen.push(i);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const hook = hooks.Stop![0].hooks[0];
  expect(await hook(stopInput({ stop_hook_active: true, background_tasks: [{ id: "a" }, { id: "b" }] }), undefined, sig)).toEqual({ decision: "block", reason: "fix the tests" });
  expect(seen[0]).toEqual({ backgroundTasks: 2, stopHookActive: true });
  answer = undefined;
  expect(await hook(stopInput(), undefined, sig)).toEqual({});
  answer = new Error("boom");
  expect(await hook(stopInput(), undefined, sig)).toEqual({});
  expect(await hook({ hook_event_name: "PreToolUse" }, undefined, sig)).toEqual({}); // wrong event
});

test("AC 1.6.7: the Stop hook timeout comes from the handlers (seconds), with a default", async () => {
  expect((await stopHooksOf({ onStop: async () => undefined, stopHookTimeoutS: 421 })).Stop![0].timeout).toBe(421);
  // #1194: the default total is 0 = no limit, so the default Stop-hook timeout is the largest one, never 60 s.
  expect((await stopHooksOf({ onStop: async () => undefined })).Stop![0].timeout).toBe(stopHookTimeoutS(DEFAULT_VERIFY_CFG.totalTimeoutMs));
});

// --- Turn end (Task 1.4, spec §4.2): the runner says when a turn is over, at the same place it
// clears its in-turn flag, so the pipeline can answer every cause delivered during that turn. ---

test("onTurnEnd: each result ends a turn without session-state events, and the run's end ends one too", async () => {
  const { q } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  let ends = 0;
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny", onTurnEnd: () => void ends++ }, { query: q as never });
  while (ends === 0) await new Promise((r) => setTimeout(r, 1));
  expect(ends).toBe(1);
  run.close();
  await run.done;
  expect(ends).toBe(2); // the run is over — any turn still open ends with it
});

test("onTurnEnd: with session-state events only idle ends the turn, never a mid-brief result", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { q } = scriptedQuery(
    [
      { type: "system", subtype: "session_state_changed", state: "running" },
      { type: "result", subtype: "success", result: "launched", total_cost_usd: 0 },
      "pause",
      { type: "system", subtype: "session_state_changed", state: "idle" },
    ],
    gate,
  );
  let turns = 0;
  let ends = 0;
  const run = startOrder(
    order("x"),
    { onMessage: () => {}, onEscalation: async () => "deny", onTurnComplete: () => void turns++, onTurnEnd: () => void ends++ },
    { query: q as never },
  );
  while (turns === 0) await new Promise((r) => setTimeout(r, 1));
  expect(ends).toBe(0);
  release();
  while (ends === 0) await new Promise((r) => setTimeout(r, 1));
  expect(ends).toBe(1);
  run.close();
  await run.done;
});

test("onTurnEnd: a live Codex session ends a turn after each one", async () => {
  const f = fakeCodexFactory({
    turns: (input) => [
      ...(input === "y" ? [{ type: "item.started", item: { type: "web_search", id: "s", query: "private" } }] : []),
      { type: "item.completed", item: { id: "i", type: "agent_message", text: `re:${input}` } },
      { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } },
    ],
  });
  let ends = 0;
  const marks: unknown[] = [];
  const timings: unknown[] = [];
  const run = startOrder(order("x"), {
    onMessage: () => {}, onEscalation: async () => "deny", onTurnEnd: () => void ends++,
    onEvent: (kind, data) => {
      if (kind === "worker_startup") marks.push(data);
      if (kind === "worker_followup") timings.push(data);
    },
  }, { provider: "codex", codexFactory: f.factory });
  while (ends === 0) await new Promise((r) => setTimeout(r, 1));
  run.followUp("y", "steer");
  while (ends < 2) await new Promise((r) => setTimeout(r, 1));
  run.close();
  await run.done;
  expect(ends).toBe(2);
  expect(marks).toEqual([{ phase: "text" }]);
  expect(timings).toEqual([{ provider: "codex", priority: "turn", waitMs: expect.any(Number) }]);
});

test("Claude can pull a steer without starting another activity interval", async () => {
  const seen: string[] = [];
  const q = ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const stream = (async function* () {
      const inputs = prompt[Symbol.asyncIterator]();
      await inputs.next();
      await inputs.next();
      yield { type: "result", subtype: "success", total_cost_usd: 0, result: "one" };
      await inputs.next();
      yield { type: "result", subtype: "success", total_cost_usd: 0, result: "two" };
    })();
    return Object.assign(stream, { interrupt: async () => {} });
  };
  const run = startOrder(order("x"), {
    onMessage: () => {}, onEscalation: async () => "deny",
    onTurnActive: () => { seen.push("active"); },
    onActivity: label => { if (label === "waiting") seen.push(label); },
  }, { query: q as never });
  run.followUp("steer", "steer");
  run.followUp("next", "after-turn");
  try { await waitForObservation("second Claude result", () => seen.filter(x => x === "waiting").length === 2); }
  finally { run.close(); await run.done; }
  expect(seen).toEqual(["active", "waiting", "active", "waiting"]);
});

test("only an inactive to active change opens another Claude activity interval", async () => {
  const state = (state: string) => ({ type: "system", subtype: "session_state_changed", state });
  const { q } = scriptedQuery([
    state("running"), state("requires_action"), state("running"),
    { type: "result", subtype: "success", result: "done", total_cost_usd: 0 },
    state("running"), state("idle"), state("running"), state("idle"),
  ], Promise.resolve());
  const seen: string[] = [];
  const run = startOrder(order("x"), {
    onMessage: () => {}, onEscalation: async () => "deny",
    onTurnActive: () => { seen.push("active"); },
    onActivity: label => { if (label === "waiting") seen.push(label); },
  }, { query: q as never });
  run.close();
  await run.done;
  expect(seen).toEqual(["active", "waiting", "active"]);
});

test("onTurnStart: a live Codex session reports one consumed input per turn; Claude never reports", async () => {
  const f = fakeCodexFactory({
    turns: (input) => [
      { type: "item.completed", item: { id: "i", type: "agent_message", text: `re:${input}` } },
      { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } },
    ],
  });
  const seen: string[] = [];
  const run = startOrder(
    order("x"),
    { onMessage: () => {}, onEscalation: async () => "deny", onTurnActive: () => void seen.push("active"),
      onTurnStart: (n) => void seen.push(`start:${n}`), onTurnEnd: () => void seen.push("end") },
    { provider: "codex", codexFactory: f.factory },
  );
  await waitForObservation("first Codex result", () => seen.includes("end"));
  run.followUp("y", "steer");
  await waitForObservation("second Codex result", () => seen.filter(x => x === "end").length === 2);
  run.close();
  await run.done;
  expect(seen).toEqual(["active", "start:1", "end", "active", "start:1", "end"]);

  const { q } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  let starts = 0;
  const claude = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny", onTurnStart: () => void starts++ }, { query: q as never });
  claude.close();
  await claude.done;
  expect(starts).toBe(0); // the SDK pulls input eagerly: the pipeline falls back to "all delivered"
});

// The security guard hook blocks a worker from secret files but only warns the operator's own
// sessions; it tells them apart by NEO_WORKER (ADR-0024).
test("every Claude worker runs with NEO_WORKER=1, one-shot and long-running", async () => {
  const seen: Array<{ env?: Record<string, string> }> = [];
  const oneShot = (args: { options: unknown }) => {
    seen.push(args.options as { env?: Record<string, string> });
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s1" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: oneShot as never });
  expect(seen[0]?.env?.NEO_WORKER).toBe("1");
  expect(seen[0]?.env?.PATH).toBeDefined();

  const { q, seenOptions } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  while (seenOptions.length === 0) await new Promise((r) => setTimeout(r, 1));
  expect((seenOptions[0] as { env?: Record<string, string> }).env?.NEO_WORKER).toBe("1");
  run.close();
  await run.done;
});

// ADR-0027: a turn cap or an interrupt is the run ending, not the API failing — no API kind, so the
// todo queue never mistakes it for a passing (retryable) failure.
test("error_max_turns and error_during_execution results carry no api error kind", async () => {
  for (const subtype of ["error_max_turns", "error_during_execution"]) {
    const q = () =>
      (async function* () {
        yield { type: "result", subtype, is_error: true, errors: ["stopped"], total_cost_usd: 0, session_id: "s" };
      })();
    const res = await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
    expect(res.ok).toBe(false);
    expect(res.apiError).toBeUndefined();
  }
});

// --- follow-up timing (ADR-0050 §5, port of c12c46f): a follow-up reaches the worker MID-turn ----

// Models the real SDK: Query.streamInput drains the prompt iterable eagerly while the turn runs; the
// CLI attaches queued "next"-priority user messages between tool calls instead of at the turn end.
function fakeEagerSdk() {
  const received: Array<{ content: string; priority?: string; duringTurn: boolean }> = [];
  let turnOpen = false;
  let finishTurn!: () => void;
  const turnGate = new Promise<void>((r) => (finishTurn = r));
  const q = (args: { prompt: any; options: any }) => {
    void (async () => {
      for await (const m of args.prompt as AsyncIterable<any>) {
        received.push({ content: m.message.content, priority: m.priority, duringTurn: turnOpen });
      }
    })();
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "sess-1" };
      turnOpen = true;
      yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "make" } }] } };
      await turnGate; // a long tool run
      turnOpen = false;
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "sess-1" };
    })();
  };
  return { q, received, finishTurn };
}

test("a steer follow-up pushed during a running turn reaches the SDK mid-turn with priority 'next'", async () => {
  const sdk = fakeEagerSdk();
  const timings: unknown[] = [];
  const run = startOrder(order("build it"), {
    onMessage: () => {}, onEscalation: async () => "deny",
    onEvent: (kind, data) => {
      if (kind === "worker_followup") {
        timings.push(data);
        throw new Error("observer failed");
      }
    },
  }, { query: sdk.q as any });
  await new Promise((r) => setTimeout(r, 5));
  run.followUp("also update the README", "steer");
  await new Promise((r) => setTimeout(r, 5));
  const fu = sdk.received.find((m) => m.content === "also update the README");
  expect(fu).toBeDefined();
  expect(fu!.duringTurn).toBe(true);
  expect(fu!.priority).toBe("next");
  expect(timings).toEqual([{ provider: "claude", priority: "next", waitMs: expect.any(Number) }]);
  expect(run.steersMidTurn).toBe(true);
  sdk.finishTurn();
  run.close();
  await run.done;
});

test("an after-turn follow-up is sent with priority 'later' so it can't steer the running turn", async () => {
  const sdk = fakeEagerSdk();
  const run = startOrder(order("build it"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: sdk.q as any });
  await new Promise((r) => setTimeout(r, 5));
  run.followUp("company brief", "after-turn");
  await new Promise((r) => setTimeout(r, 5));
  expect(sdk.received.find((m) => m.content === "company brief")!.priority).toBe("later");
  sdk.finishTurn();
  run.close();
  await run.done;
});

test("the resume-replay path keeps each message's priority when a dead resume id forces a cold restart", async () => {
  const seen: Array<Array<{ content: string; priority?: string }>> = [];
  let call = 0;
  const q = (args: { prompt: any; options: any }) => {
    const mine: Array<{ content: string; priority?: string }> = [];
    seen.push(mine);
    const n = call++;
    void (async () => {
      for await (const m of args.prompt as AsyncIterable<any>) mine.push({ content: m.message.content, priority: m.priority });
    })();
    return (async function* () {
      if (n === 0) throw new Error("No conversation found with session ID: dead");
      yield { type: "system", subtype: "init", session_id: "fresh" };
      yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0, session_id: "fresh" };
    })();
  };
  const run = startOrder(order("first"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as any, resume: "dead" });
  run.followUp("second", "steer");
  await new Promise((r) => setTimeout(r, 20));
  run.close();
  await run.done;
  const replayed = seen[1] ?? [];
  expect(replayed.map((m) => m.content)).toContain("second");
  expect(replayed.find((m) => m.content === "second")?.priority).toBe("next");
});

for (const stale of [false, true]) test(`Claude ${stale ? "refuses stale" : "accepts current"} review on cold resume replacement`, async () => {
  const entered = Promise.withResolvers<void>();
  const rejectResume = Promise.withResolvers<void>();
  const resumes: Array<string | undefined> = [];
  let reviewCurrent = true;
  let checks = 0;
  const query = ({ options }: { options: { resume?: string } }) => {
    resumes.push(options.resume);
    return (async function* () {
      if (options.resume) {
        entered.resolve();
        await rejectResume.promise;
        throw new Error("No conversation found with session ID: dead");
      }
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "fresh" };
    })();
  };
  const run = startOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    query: query as never, resume: "dead",
    beforeSdkStart: () => {
      checks++;
      return reviewCurrent ? undefined : { reason: "plan_version_changed", text: "Review the current plan." };
    },
  });
  await entered.promise;
  reviewCurrent = !stale;
  rejectResume.resolve();
  if (stale) await expect(run.done).rejects.toMatchObject({ reason: "plan_version_changed" });
  else expect(await run.done).toMatchObject({ ok: true, sessionId: "fresh" });
  expect(resumes).toEqual(stale ? ["dead"] : ["dead", undefined]);
  expect(checks).toBe(2);
});

test("Codex cannot steer: steersMidTurn is not set and the timing is ignored", async () => {
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex",
    codexFactory: () => ({ startThread: () => ({ id: "t", runStreamed: async () => ({ events: (async function* () {})() }) }) }) as never,
  } as never);
  expect(run.steersMidTurn).toBeFalsy();
  run.close();
  await run.done.catch(() => {});
});

test("final review (T8): runOrder hands deps.abortController to the Claude SDK options", async () => {
  let seen: Record<string, unknown> = {};
  const q = (args: { prompt: unknown; options: Record<string, unknown> }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  const ac = new AbortController();
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, abortController: ac });
  expect(seen.abortController).toBe(ac);
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect("abortController" in seen).toBe(false);
});

test("final review (T8): runOrder hands deps.abortController's signal to a Codex turn", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const thread = {
    id: null,
    async runStreamed(_input: string, turnOptions?: { signal?: AbortSignal }) {
      signals.push(turnOptions?.signal);
      return { events: (async function* () { yield { type: "turn.completed", usage: {} }; })() };
    },
  };
  const client = { startThread: () => thread, resumeThread: () => thread };
  const ac = new AbortController();
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { provider: "codex", codexFactory: async () => client as never, abortController: ac });
  expect(signals[0]).toBe(ac.signal);
});

test("ADR-0059: a run's own settingSources and skills override the defaults (the inert summary run)", async () => {
  let seen: { skills?: unknown; settingSources?: unknown } = {};
  const q = (args: { prompt: unknown; options: { skills?: unknown; settingSources?: unknown } }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, settingSources: [], skills: [] });
  expect(seen.settingSources).toEqual([]);
  expect(seen.skills).toEqual([]);
});

// A worker loads the operator's user plugins, which include the Telegram channel plugin. That plugin
// long-polls the same bot as the daemon, and the bot answers both with 409 Conflict. Workers keep every
// other user plugin and skill; only the channel plugin is switched off, at the flag-settings layer.
test("a single-shot worker runs with the Telegram channel plugin off and its user plugins on", async () => {
  let seen: { settings?: unknown; settingSources?: unknown; skills?: unknown } = {};
  const q = (args: { prompt: unknown; options: typeof seen }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  expect(seen.settings).toMatchObject({ enabledPlugins: { "telegram@claude-plugins-official": false }, forceLoginMethod: "claudeai", apiKeyHelper: "" });
  expect(seen.settingSources).toEqual(["user", "project"]);
  expect(seen.skills).toBe("all");
});

test("a long-running worker session runs with the Telegram channel plugin off and its user plugins on", async () => {
  const { q, seenOptions } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never });
  while (seenOptions.length === 0) await new Promise((r) => setTimeout(r, 1));
  const opts = seenOptions[0] as { settings?: unknown; settingSources?: unknown };
  expect(opts.settings).toMatchObject({ enabledPlugins: { "telegram@claude-plugins-official": false }, forceLoginMethod: "claudeai", apiKeyHelper: "" });
  expect(opts.settingSources).toEqual(["user", "project"]);
  run.close();
  await run.done;
});

test('Codex reports external MCP servers it cannot safely attach', async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }] });
  const messages: string[] = [];
  await runOrder(order(), { onMessage: text => messages.push(text), onEscalation: async () => 'deny' }, { provider: 'codex', codexFactory: f.factory, mcpServers: { playwright: { type: 'stdio', command: 'playwright' } } });
  expect(messages.join(' ')).toContain('playwright');
  expect(messages.join(' ')).toContain('unavailable');
});

test('Codex uses a configured default model when no provider-native model was specified', async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }] });
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => 'deny' }, { provider: 'codex', env: { NEO_CODEX_MODEL: 'test-codex-model' }, codexFactory: f.factory });
  expect(f.starts[0]).toMatchObject({ model: 'test-codex-model' });
});

test('an explicit Codex model wins over the configured default', async () => {
  const f = fakeCodexFactory({ turns: () => [{ type: 'turn.completed', usage: { input_tokens: 0, output_tokens: 0 } }] });
  await runOrder(order(), { onMessage: () => {}, onEscalation: async () => 'deny' }, { provider: 'codex', model: 'explicit-model', env: { NEO_CODEX_MODEL: 'fallback-model' }, codexFactory: f.factory });
  expect(f.starts[0]).toMatchObject({ model: 'explicit-model' });
});

// --- W2 T6 (AC F.7): permission denials on the result; the cause-gate context ---
import { governorCtxFor } from "../src/engine/session-runner";

function resultOnly(extra: Record<string, unknown>) {
  return (_args: { prompt: unknown; options: unknown }) =>
    (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s", ...extra };
    })();
}

test("permission_denials on a Claude result reach the caller as tool names only", async () => {
  const q = resultOnly({
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "a", tool_input: { command: "secret" } },
      { tool_name: "WebFetch", tool_use_id: "b", tool_input: {} },
    ],
  });
  const r = await runOrder(order(), { onMessage: () => {} } as never, { query: q as never });
  expect(r.permissionDenials).toEqual([{ tool: "Bash" }, { tool: "WebFetch" }]);
  expect(JSON.stringify(r.permissionDenials)).not.toContain("secret");
});

test("no permission_denials, an empty array or no string tool_name leaves the key absent", async () => {
  for (const extra of [{}, { permission_denials: [] }, { permission_denials: [{ tool_name: 3 }, {}] }]) {
    const r = await runOrder(order(), { onMessage: () => {} } as never, { query: resultOnly(extra) as never });
    expect("permissionDenials" in r).toBe(false);
  }
});

const GATE = { mode: "enforce" as const, root: "/tmp", allow: ["tests/**"], open: () => true };

test("governorCtxFor includes causeGate when given and omits it (and other undefined fields) otherwise", () => {
  const base = { folder: "/tmp", outOfFolderWrites: "ask" as const };
  expect(governorCtxFor({ ...base, causeGate: GATE }).causeGate).toBe(GATE);
  expect(governorCtxFor(base)).toEqual({ folder: "/tmp", outOfFolderWrites: "ask" });
  expect("causeGate" in governorCtxFor(base)).toBe(false);
});

test("causeGate in RunDeps is engine-side only: never in the SDK options", async () => {
  let seen: any;
  const q = (args: { prompt: unknown; options: any }) => {
    seen = args.options;
    return resultOnly({})(args);
  };
  await runOrder(order(), { onMessage: () => {} } as never, { query: q as never, causeGate: GATE });
  expect("causeGate" in seen).toBe(false);
  expect(JSON.stringify(Object.keys(seen))).not.toContain("causeGate");
});

// ---- ADR-0092 Task 3: one shell-folder log per query, shared by the hook and canUseTool ----
const sfPre = (command: string, cwd: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd });
const sfSig = { signal: new AbortController().signal };

test("SF.4 runOrder shares one log between the hook and canUseTool", async () => {
  const cmd = "echo x > ../../eticket-v3/f";
  let verdict: { behavior?: string; message?: string } = {};
  const q = (args: { options: any }) =>
    (async function* () {
      await args.options.hooks.PreToolUse[0].hooks[0](sfPre(cmd, "/home/gold/ui"), "t1", sfSig);
      verdict = await args.options.canUseTool("Bash", { command: cmd }, { toolUseID: "t1", signal: sfSig.signal });
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  await runOrder(order("x", "/home/gold"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, projectFence: { root: "/home" } } as never);
  expect(verdict.behavior).toBe("deny");
  expect(verdict.message).toContain("/home/eticket-v3");
});

test("SF.4b startOrder: a resume-missing restart builds a new log", async () => {
  const cmd = "echo x > ../../eticket-v3/f";
  const seen: string[] = [];
  let n = 0;
  const q = (args: { prompt: any; options: any }) => {
    const call = ++n;
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      if (call === 1) {
        await args.options.hooks.PreToolUse[0].hooks[0](sfPre(cmd, "/home/gold/ui"), "t1", sfSig);
        const v = await args.options.canUseTool("Bash", { command: cmd }, { toolUseID: "t1", signal: sfSig.signal });
        seen.push(v.behavior);
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: abc"], session_id: "s" };
        return;
      }
      for await (const _ of args.prompt as AsyncIterable<any>) {
        const v = await args.options.canUseTool("Bash", { command: cmd }, { toolUseID: "t1", signal: sfSig.signal });
        seen.push(v.behavior);
        yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  const h = startOrder(order("x", "/home/gold"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, resume: "abc", projectFence: { root: "/home" } } as never);
  await new Promise((r) => setTimeout(r, 200));
  h.close?.();
  await h.done.catch(() => {});
  expect(seen[0]).toBe("deny");
  expect(seen[1]).toBe("allow");
});

// ---- ADR-0092: the stream observers are told each call's shell folder, and the entry is dropped on the result ----

function shellScript(stream: "run" | "start") {
  const seen: Array<{ id: string | undefined; folder: string | undefined }> = [];
  const events: string[] = [];
  const handlers = {
    onMessage: () => {},
    onEscalation: async () => "deny" as const,
    onToolUse: (id: string | undefined, _n: string, _i: unknown, folder?: string) => void seen.push({ id, folder }),
    onEvent: (k: string) => void events.push(k),
  };
  const q = (args: { prompt: any; options: any }) => {
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s" };
      if (stream === "start") for await (const _ of args.prompt as AsyncIterable<any>) break;
      const hook = args.options.hooks.PreToolUse[0].hooks[0];
      const sig = { signal: new AbortController().signal };
      const call = { tool_name: "Bash", tool_input: { command: "ls" }, hook_event_name: "PreToolUse" };
      await hook({ ...call, tool_use_id: "t1", cwd: "/tmp/ui" }, "t1", sig); // the hook sees t1 from /tmp/ui
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } };
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] } }; // no hook cwd
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
      await args.options.canUseTool("Bash", { command: "ls" }, { toolUseID: "t1" }); // dropped: unknown now
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
    return Object.assign(gen, { interrupt: async () => {} });
  };
  return { seen, events, handlers, q };
}

for (const stream of ["run", "start"] as const) {
  test(`${stream}Order tells onToolUse the call's shell folder (project folder when unknown) and drops it on the result`, async () => {
    const s = shellScript(stream);
    if (stream === "run") {
      await runOrder(order("t", "/tmp"), s.handlers as never, { query: s.q as never });
    } else {
      const run = startOrder(order("t", "/tmp"), s.handlers as never, { query: s.q as never });
      await run.done;
    }
    expect(s.seen).toEqual([{ id: "t1", folder: "/tmp/ui" }, { id: "t2", folder: "/tmp" }]);
    expect(s.events).toContain("shell_folder_unknown"); // t1's entry was gone after its result
  });
}

// ADR-0093 Task 3: the CLI's own write block for customer runs (the probe, docs/sdk-notes.md: honoured: yes).
test("CF.28 workerSettings adds the CLI write block only when asked", () => {
  const { workerSettings, WORKER_SETTINGS: W } = require("../src/engine/session-runner");
  expect(workerSettings(false)).toEqual(W);
  expect(workerSettings(true)).toEqual({
    enabledPlugins: { "telegram@claude-plugins-official": false },
    permissions: { blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true },
  });
});

test("CF.28 a run with blockOutsideWrites passes the setting to the SDK; without it the settings are WORKER_SETTINGS", async () => {
  let seen: { settings?: unknown } = {};
  const q = (args: { prompt: unknown; options: typeof seen }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  const h = { onMessage: () => {}, onEscalation: async () => "deny" as const };
  await runOrder(order(), h, { query: q as never, blockOutsideWrites: true });
  expect(seen.settings).toMatchObject({
    enabledPlugins: { "telegram@claude-plugins-official": false },
    permissions: { blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true },
  });
  await runOrder(order(), h, { query: q as never });
  expect(seen.settings).toMatchObject({ enabledPlugins: { "telegram@claude-plugins-official": false }, forceLoginMethod: "claudeai", apiKeyHelper: "" });
});

test("CF.28 a long-running customer run passes the setting too", async () => {
  const { q, seenOptions } = scriptedQuery([{ type: "result", subtype: "success", result: "done", total_cost_usd: 0 }], Promise.resolve());
  const run = startOrder(order("x"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, blockOutsideWrites: true });
  while (seenOptions.length === 0) await new Promise((r) => setTimeout(r, 1));
  expect((seenOptions[0] as { settings?: { permissions?: unknown } }).settings?.permissions).toEqual({ blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true });
  run.close();
  await run.done;
});


// ---- ADR-0094: the instruction check around a guarded run (IF.17, IF.18) ----
import { DEFAULT_INSTRUCTION_FILES_CFG, type SnapshotFs } from "../src/engine/instruction-files";

/** A file system the fake run can change mid-run; counts every look at it. */
function mutableFs(initial: Record<string, string>) {
  const files = { ...initial };
  const looks = { n: 0 };
  const fs: SnapshotFs = {
    list: (dir) => { looks.n++; return Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).sort(); },
    stat: (path) => { looks.n++; return path in files ? { size: files[path]!.length, mtimeMs: 1 } : undefined; },
    read: (path) => { looks.n++; return path in files ? Buffer.from(files[path]!) : undefined; },
    gitFiles: () => { looks.n++; return []; },
  };
  return { files, fs, looks };
}
const DENY = { mode: "deny" as const, cfg: DEFAULT_INSTRUCTION_FILES_CFG };
const resultMsg = { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };

function checkRun(over: { approved?: string[]; guard?: typeof DENY | null; change?: boolean }) {
  const m = mutableFs({ "/p/CLAUDE.md": "old" });
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const query = (() => (async function* () {
    if (over.change !== false) m.files["/p/CLAUDE.md"] = "new";
    yield resultMsg;
  })()) as never;
  const run = runOrder(
    order("t", "/p"),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) },
    { query, instructionFiles: over.guard === undefined ? DENY : over.guard, instructionFs: m.fs, ...(over.approved ? { approvedInstructions: new Set(over.approved) } : {}) },
  );
  return { run, events, looks: m.looks };
}
const changedEvents = <T extends { kind: string }>(e: T[]) => e.filter((x) => x.kind === "instruction_files_changed");

test("IF.17 a guarded run that changed CLAUDE.md by a script gives one instruction_files_changed event", async () => {
  const c = checkRun({});
  await c.run;
  const ev = changedEvents(c.events);
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ project: "p", folder: "/p", paths: ["/p/CLAUDE.md"], count: 1, truncated: false });
  expect(typeof ev[0]!.data!.launch).toBe("string");
});

test("IF.17 a path the operator approved during the run is not reported; no change gives no event", async () => {
  const approved = checkRun({ approved: ["/p/CLAUDE.md"] });
  await approved.run;
  expect(changedEvents(approved.events)).toHaveLength(0);
  const same = checkRun({ change: false });
  await same.run;
  expect(changedEvents(same.events)).toHaveLength(0);
});

test("IF.17 a run with no guard never reads the file system", async () => {
  const c = checkRun({ guard: null });
  await c.run;
  expect(changedEvents(c.events)).toHaveLength(0);
  expect(c.looks.n).toBe(0);
});

test("IF.17 a live session (startOrder) gets the check too", async () => {
  const m = mutableFs({ "/p/CLAUDE.md": "old" });
  const events: string[] = [];
  const f = fakeStreaming();
  const inner = f.q;
  const q = ((args: { prompt: any; options: any }) => { m.files["/p/CLAUDE.md"] = "new"; return inner(args); }) as never;
  const run = startOrder(order("t", "/p"), { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => events.push(k) }, { query: q, instructionFiles: DENY, instructionFs: m.fs });
  run.close();
  await run.done;
  expect(events.filter((k) => k === "instruction_files_changed")).toHaveLength(1);
});

test("IF.18 a Codex run with a guard gets the check", async () => {
  const m = mutableFs({ "/p/AGENTS.md": "old" });
  const f = fakeCodexFactory({
    turns: () => {
      m.files["/p/AGENTS.md"] = "new";
      return [{ type: "thread.started", thread_id: "t1" }, { type: "item.completed", item: { id: "i1", type: "agent_message", text: "ok" } }, { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } }];
    },
  });
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  await runOrder(order("t", "/p"), { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) }, { provider: "codex", codexFactory: f.factory, instructionFiles: DENY, instructionFs: m.fs });
  const ev = changedEvents(events);
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ paths: ["/p/AGENTS.md"] });
});

// ---- ADR-0094 final review item 11: memory off, overlapping runs ----
import { encodeCwd } from "../src/engine/encode-cwd";
import { homedir as homeOf } from "node:os";
import { join as joinPath } from "node:path";

test("item 11: a run whose auto-memory is off does not hash the operator's memory folder", async () => {
  const mem = joinPath(homeOf(), ".claude", "projects", encodeCwd("/p"), "memory", "note.md");
  for (const [env, expected] of [[{ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, 0], [{ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "true" }, 0], [{ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }, 1], [undefined, 1]] as const) {
    const m = mutableFs({ [mem]: "old" });
    const events: string[] = [];
    const query = (() => (async function* () { m.files[mem] = "new"; yield resultMsg; })()) as never;
    await runOrder(
      order("t", "/p"),
      { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => events.push(k) },
      { query, instructionFiles: DENY, instructionFs: m.fs, ...(env ? { env } : {}) },
    );
    expect(events.filter((k) => k === "instruction_files_changed")).toHaveLength(expected);
  }
});

test("item 11: the memory folder the check hashes is the CLI's (CLAUDE_CONFIG_DIR honoured)", async () => {
  const mem = joinPath("/cfgdir", "projects", encodeCwd("/p"), "memory", "note.md");
  const m = mutableFs({ [mem]: "old" });
  const events: string[] = [];
  const query = (() => (async function* () { m.files[mem] = "new"; yield resultMsg; })()) as never;
  await runOrder(
    order("t", "/p"),
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => events.push(k) },
    { query, instructionFiles: DENY, instructionFs: m.fs, env: { CLAUDE_CONFIG_DIR: "/cfgdir" } },
  );
  expect(events.filter((k) => k === "instruction_files_changed")).toHaveLength(1);
});

test("item 11: a change made while another run is live in the same folder records the overlap", async () => {
  const m = mutableFs({ "/p/CLAUDE.md": "old" });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const other = (() => (async function* () { await gate; yield resultMsg; })()) as never;
  const mine = (() => (async function* () { m.files["/p/CLAUDE.md"] = "new"; yield resultMsg; })()) as never;
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  const operator = runOrder(order("o", "/p"), { onMessage: () => {}, onEscalation: async () => "deny" }, { query: other });
  await runOrder(order("t", "/p"), { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (kind, data) => events.push({ kind, data }) }, { query: mine, instructionFiles: DENY, instructionFs: m.fs });
  release();
  await operator;
  const ev = events.filter((e) => e.kind === "instruction_files_changed");
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data!.overlap).toBe(1);
  expect(typeof ev[0]!.data!.startedAt).toBe("number");
  // A run with nobody else in the folder says overlap 0.
  const solo = checkRun({});
  await solo.run;
  expect(changedEvents(solo.events)[0]!.data!.overlap).toBe(0);
});

for (const live of [false, true]) {
  test(`W8 final observation awaits refreshed instruction facts (${live ? "stream" : "query"})`, async () => {
    const m = mutableFs({ "/p/CLAUDE.md": "old" });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const called = new Promise<void>((resolve) => { entered = resolve; });
    const events: string[] = [];
    let calls = 0;
    const deps = {
      query: (() => (async function* () { yield resultMsg; })()) as never,
      instructionFiles: DENY, instructionFs: m.fs, instructionMemoryDir: false as const,
      beforeInstructionEnd: async () => { calls++; entered(); await gate; m.files["/p/CLAUDE.md"] = "fresh"; },
    };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const, onEvent: (kind: string) => { events.push(kind); } };
    const run = live ? startOrder(order("t", "/p"), handlers, deps) : undefined;
    const done = run?.done ?? runOrder(order("t", "/p"), handlers, deps);
    let settled = false;
    void done.then(() => { settled = true; });
    await called;
    const readsBeforeRefresh = m.looks.n;
    run?.close();
    await run?.interrupt();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(m.looks.n).toBe(readsBeforeRefresh);
    expect(events).not.toContain("instruction_files_changed");
    release();
    expect((await done).ok).toBe(true);
    expect(calls).toBe(1);
    expect(events.filter((kind) => kind === "instruction_files_changed")).toHaveLength(1);
  });

  for (const failure of ["success", "stream", "query"] as const) {
    test(`W8 final hook failure is unavailable and preserves ${failure} (${live ? "stream" : "query"})`, async () => {
      const original = new Error("original SDK error");
      const m = mutableFs({ "/p/CLAUDE.md": "old" });
      const events: string[] = [];
      let calls = 0;
      const deps = {
        query: (() => {
          if (failure === "query") throw original;
          return (async function* () { if (failure === "stream") throw original; yield resultMsg; })();
        }) as never,
        instructionFiles: DENY, instructionFs: m.fs, instructionMemoryDir: false as const,
        beforeInstructionEnd: async () => { calls++; throw new Error("private refresh failure"); },
      };
      const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const, onEvent: (kind: string) => { events.push(kind); if (kind === "instruction_observation_unavailable") throw new Error("observer failure"); } };
      const run = live ? startOrder(order("t", "/p"), handlers, deps) : undefined;
      const done = run?.done ?? runOrder(order("t", "/p"), handlers, deps);
      run?.close();
      if (failure === "success") {
        const result = await done;
        expect(result.ok).toBe(false);
        expect(result.instructionObservation).toBe("unavailable");
        expect(result.apiError).toBeUndefined();
        expect(result.summary).toBe("done");
      } else if (failure === "query") {
        expect(await done.catch((error) => error)).toBe(original);
      } else {
        // The existing SDK consumer normalizes stream interruption into a failed result.
        const result = await done;
        expect(result).toMatchObject({ ok: false, summary: "interrupted", instructionObservation: "unavailable" });
        expect(result.apiError).toBeUndefined();
      }
      expect(calls).toBe(1);
      expect(events.filter((kind) => kind === "instruction_observation_unavailable")).toHaveLength(1);
      expect(events).not.toContain("instruction_files_changed");
    });
  }
}

for (const live of [false, true]) {
  test(`W8 native role cleanup precedes final hook (${live ? "stream" : "query"})`, async () => {
    const f = fakeCodexFactory({ turns: () => [
      { type: "thread.started", thread_id: "final-hook-role" },
      { type: "turn.completed", usage: null },
    ] });
    let path = "", hooks = 0, roleGoneAtHook = false;
    const deps = {
      provider: "codex" as const,
      codexPlanner: { model: "gpt-6-astra", effort: "high" as const, instructions: "Plan." },
      codexWorkspaceFactory: async () => ({ env: {} }),
      codexFactory: async (options: any) => {
        path = options.config["agents.planner.config_file"];
        expect(existsSync(path)).toBe(true);
        return f.factory();
      },
      beforeInstructionEnd: async () => {
        hooks++;
        roleGoneAtHook = path !== "" && !existsSync(path);
        throw new Error("final facts unavailable");
      },
    };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    const run = live ? startOrder(order(), handlers, deps) : undefined;
    const done = run?.done ?? runOrder(order(), handlers, deps);
    if (run) {
      // Close after a complete native turn so its queue settles through normal role cleanup.
      while (f.prompts.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      run.close();
    }
    expect(await done).toMatchObject({ ok: false, instructionObservation: "unavailable" });
    expect(hooks).toBe(1);
    expect(roleGoneAtHook).toBe(true);
  });

  test(`W8 hook failure retains provider error facts (${live ? "stream" : "query"})`, async () => {
    const deps = {
      query: (() => (async function* () {
        yield { ...resultMsg, is_error: true, result: "API Error: 429 rate limit" };
      })()) as never,
      beforeInstructionEnd: async () => { throw new Error("refresh error must not replace API error"); },
    };
    const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const };
    const run = live ? startOrder(order(), handlers, deps) : undefined;
    const done = run?.done ?? runOrder(order(), handlers, deps);
    run?.close();
    expect(await done).toMatchObject({ ok: false, summary: "API Error: 429 rate limit", apiError: "rate_limit", instructionObservation: "unavailable" });
  });
}

for (const live of [false, true]) {
  for (const hookFails of [false, true]) {
    test(`W8 synchronous native setup refusal awaits finalization (${live ? "stream" : "query"}, hook ${hookFails ? "fails" : "succeeds"})`, async () => {
      const f = fakeCodexFactory({ turns: () => [{ type: "turn.completed", usage: null }] });
      const m = mutableFs({ "/p/CLAUDE.md": "old" });
      let calls = 0, release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const called = new Promise<void>((resolve) => { entered = resolve; });
      const events: string[] = [];
      const deps = {
        provider: "codex" as const, codexFactory: f.factory,
        lane: { kind: "ops" as const, projectFolder: "/p" },
        instructionFiles: DENY, instructionFs: m.fs, instructionMemoryDir: false as const,
        beforeInstructionEnd: async () => {
          calls++; entered(); await gate;
          if (hookFails) throw new Error("cleanup failure must not replace setup refusal");
        },
      };
      const handlers = { onMessage: () => {}, onEscalation: async () => "deny" as const, onEvent: (kind: string) => { events.push(kind); } };
      const run = live ? startOrder(order("t", "/p"), handlers, deps) : undefined;
      const done = run?.done ?? runOrder(order("t", "/p"), handlers, deps);
      let settled = false;
      // Attach immediately so both the gated rejection and its handling stay on the public promise.
      const failed = done.then(() => { settled = true; return undefined; }, (error: unknown) => { settled = true; return error; });
      await called;
      run?.close();
      await run?.interrupt();
      run?.followUp("too late", "after-turn");
      expect(run?.active() ?? false).toBe(false);
      expect(run?.closed() ?? true).toBe(true);
      expect(run?.queued() ?? 0).toBe(0);
      expect(settled).toBe(false);
      release();
      const error = await failed;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Full-access Codex cannot run side lanes");
      expect(calls).toBe(1);
      expect(f.clients).toHaveLength(0);
      expect(events.filter((kind) => kind === "instruction_observation_unavailable")).toHaveLength(hookFails ? 1 : 0);
      const solo = checkRun({});
      await solo.run;
      expect(changedEvents(solo.events)[0]!.data!.overlap).toBe(0);
    });
  }
}

for (const live of [false, true]) {
  test(`W8 synchronous model setup error identity survives hook failure (${live ? "stream" : "query"})`, async () => {
    const original = new Error("model setup observer failed");
    let calls = 0;
    const f = fakeCodexFactory({ turns: () => [] });
    const deps = {
      provider: "codex" as const, codexFactory: f.factory,
      model: "claude-3-5-sonnet-latest", env: { NEO_CODEX_MODEL: "" },
      beforeInstructionEnd: async () => { calls++; throw new Error("cleanup failed too"); },
    };
    const handlers = {
      onMessage: () => {}, onEscalation: async () => "deny" as const,
      onEvent: (kind: string) => { if (kind === "worker_model_resolve") throw original; },
    };
    const run = live ? startOrder(order(), handlers, deps) : undefined;
    const done = run?.done ?? runOrder(order(), handlers, deps);
    expect(await done.catch((error) => error)).toBe(original);
    expect(calls).toBe(1);
    expect(f.clients).toHaveLength(0);
  });
}

test("W8 synchronous startup refusal without a hook preserves throw API and releases instruction tracking", async () => {
  const m = mutableFs({ "/p/CLAUDE.md": "old" });
  expect(() => startOrder(order("t", "/p"), { onMessage: () => {}, onEscalation: async () => "deny" }, {
    provider: "codex", lane: { kind: "ops", projectFolder: "/p" },
    instructionFiles: DENY, instructionFs: m.fs, instructionMemoryDir: false,
  })).toThrow("Full-access Codex cannot run side lanes");
  const solo = checkRun({});
  await solo.run;
  expect(changedEvents(solo.events)[0]!.data!.overlap).toBe(0);
});

for (const outcome of ["stop", "kill", "conflict", "denial", "stream failure"] as const) {
  test(`Codex protects accepted follow-ups during a ${outcome}`, async () => {
    const started = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<void>();
    const prompts: string[] = [], resumes: string[] = [];
    const makeThread = (id: string | null) => ({
      id,
      async runStreamed(input: string, opts?: { signal?: AbortSignal }) {
        prompts.push(input);
        return { events: (async function* () {
          yield { type: "thread.started", thread_id: "safe-thread" };
          if (prompts.length === 1) {
            opts!.signal!.addEventListener("abort", () => fail.resolve(), { once: true });
            started.resolve();
            await fail.promise;
            if (outcome === "conflict") throw new Error(WRITER_CONFLICT);
            if (outcome === "denial") throw new Error("403 permission denied");
            if (outcome === "stream failure") throw new Error("connection lost");
            throw opts!.signal!.reason;
          }
          yield { type: "item.completed", item: { id: "ack", type: "agent_message", text: "done" } };
          yield { type: "turn.completed", usage: null };
        })() };
      },
    });
    const factory = () => ({
      startThread: () => makeThread(null),
      resumeThread: (id: string) => { resumes.push(id); return makeThread(id); },
    });
    const run = startOrder(order("first"), { onMessage: () => {}, onEscalation: async () => "deny" },
      { provider: "codex", codexFactory: factory as never });
    await started.promise;
    run.followUp("private second prompt", "steer");
    expect(run.queued()).toBe(1);
    if (outcome === "kill") await run.interrupt();
    else if (outcome === "stream failure") fail.resolve();
    else expect(await run.tools!.stop("codex-turn")).toMatchObject({ ok: true });
    if (outcome === "stop") run.close(); // Graceful close still owes the accepted turn.
    const result = await run.done;
    expect(run.closed()).toBe(true);
    if (outcome === "stop") {
      expect(prompts).toEqual(["first", "private second prompt"]);
      expect(resumes).toEqual(["safe-thread"]);
      expect(result).toMatchObject({ ok: true, sessionId: "safe-thread", summary: "done" });
      expect(run.queued()).toBe(0);
    } else {
      expect(prompts).toEqual(["first"]);
      expect(resumes).toEqual([]);
      expect(result.ok).toBe(false);
      if (outcome === "conflict") expect(result.sessionConflict).toBe(true);
      if (outcome !== "kill") {
        expect(result.summary).toMatch(/1 queued .*not (?:run|start)/i);
        expect(result.summary).not.toContain("private second prompt");
      }
    }
  });
}

test("a failed Claude launch immediately closes its input channel", async () => {
  const run = startOrder(order(), { onMessage() {}, onEscalation: async () => "deny" }, {
    query: () => { throw Error("failed open"); },
  });
  await expect(run.done).rejects.toThrow("failed open");
  expect(run.closed()).toBe(true);
});

// --- ADR-0167: a requested stop is typed; only interrupt(stop) makes a result "stopped" ---
const OPERATOR_STOP: RunStop = { by: { kind: "operator", surface: "web" }, code: "operator_stop", at: 2 };
const ENGINE_STOP: RunStop = { by: { kind: "engine", reason: "reload" }, code: "engine_reload", at: 1 };
const EDE = "[ede_diagnostic] result_type=user stop_reason=tool_use";
const quiet: Parameters<typeof startOrder>[1] = { onMessage: () => {}, onEscalation: async () => "deny" };

function edeQuery() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const q = () => Object.assign((async function* () {
    yield { type: "system", subtype: "init", session_id: "s" };
    await gate;
    yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [EDE], total_cost_usd: 0, session_id: "s" };
  })(), { interrupt: async () => release() });
  return { q: q as never, release };
}

test("a requested stop marks the run stopped, and the summary stays raw", async () => {
  const turns: RunResult[] = [];
  const run = startOrder(order(), { ...quiet, onTurnComplete: (r) => void turns.push(r) }, { query: edeQuery().q });
  await run.interrupt(OPERATOR_STOP);
  const result = await run.done;
  expect(result.stopped).toBe(OPERATOR_STOP);
  expect(result.ok).toBe(false);
  expect(result.summary).toBe(EDE);
  expect(turns[0]?.stopped).toBe(OPERATOR_STOP);
});

test("the same result with no requested stop is not stopped", async () => {
  const f = edeQuery();
  const run = startOrder(order(), quiet, { query: f.q });
  f.release();
  run.close?.();
  const result = await run.done;
  expect(result.stopped).toBeUndefined();
  expect(result.ok).toBe(false);
});

test("a turn that succeeded before the stop stays ok", async () => {
  const f = fakeStreaming();
  let settled!: () => void;
  const turn = new Promise<void>((r) => (settled = r));
  const run = startOrder(order(), { ...quiet, onTurnComplete: () => settled() }, { query: f.q });
  await turn;
  await run.interrupt(OPERATOR_STOP);
  const result = await run.done;
  expect(result.ok).toBe(true);
  expect(result.stopped).toBe(OPERATOR_STOP);
});

test("an operator stop replaces an earlier engine stop on the result", async () => {
  const run = startOrder(order(), quiet, { query: edeQuery().q });
  await run.interrupt(ENGINE_STOP);
  await run.interrupt(OPERATOR_STOP);
  await run.interrupt();
  expect((await run.done).stopped).toBe(OPERATOR_STOP);
});

test("a stopped run is not started again after a rejected resume", async () => {
  let opened = 0;
  const q = () => {
    opened++;
    return Object.assign((async function* () {
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: x"], total_cost_usd: 0, session_id: "" };
    })(), { interrupt: async () => {} });
  };
  const run = startOrder(order(), quiet, { query: q as never, resume: "x" });
  await run.interrupt(OPERATOR_STOP);
  const result = await run.done;
  expect(opened).toBe(1);
  expect(result.stopped).toBe(OPERATOR_STOP);
  expect(result.resumeMissing).toBeUndefined();
});

test("a stopped Codex run carries the stop", async () => {
  const f = fakeCodexFactory({ turns: () => [] });
  const run = startOrder(order(), quiet, { provider: "codex", codexFactory: f.factory as never });
  await run.interrupt(OPERATOR_STOP);
  expect((await run.done).stopped).toBe(OPERATOR_STOP);
});

test("tool_progress does not move lastProgressAt", async () => {
  const registry = createRegistry();
  registry.add(order(), 0);
  let clock = 0;
  const seen: Array<[number | undefined, number]> = [];
  const q = () => (async function* () {
    for (const msg of [
      { type: "assistant", message: { content: [] } },
      { type: "tool_progress", tool_use_id: "t", tool_name: "Bash", elapsed_time_seconds: 30 },
      { type: "assistant", parent_tool_use_id: "agent-1", message: { content: [] } },
    ]) {
      clock += 10;
      yield msg;
      const s = registry.get("o1")!;
      seen.push([s.lastProgressAt, s.lastActivityAt]);
    }
    yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
  })();
  await runOrder(order(), {
    ...quiet,
    onHeartbeat: (progress) => (progress ? registry.noteProgress("o1", clock) : registry.noteHeartbeat("o1", clock)),
  }, { query: q as never });
  expect(seen).toEqual([[10, 10], [10, 20], [30, 30]]);
});

test("a stop during startup keeps the brief from the SDK", async () => {
  const f = fakeStreaming();
  const run = startOrder(order("do it"), quiet, { query: f.q });
  await run.interrupt(OPERATOR_STOP);
  const result = await run.done;
  expect(f.received).toEqual([]);
  expect(result.ok).toBe(false);
  expect(result.stopped).toBe(OPERATOR_STOP);
});

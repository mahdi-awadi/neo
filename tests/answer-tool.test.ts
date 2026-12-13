// The `answer` tool (ADR-0127, S4): where it attaches, and what a call sends.
import { describe, expect, test } from "bun:test";
import { CUSTOMER_CHAT, neoMcpServers, type DispatchDeps, type ReplyMeta } from "../src/engine/dispatch";
import { REPLAY_CHAT } from "../src/engine/chats";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { ANSWER_TOOL, createAnswerPins, type AnswersCfg } from "../src/engine/answer-pins";

interface Tool { alwaysLoad?: boolean; _meta?: Record<string, unknown>; handler: (a: unknown, e: unknown) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }> }
const regOf = (servers: Record<string, unknown> | undefined) =>
  ((servers?.neo as { instance?: { _registeredTools?: Record<string, Tool> } } | undefined)?.instance?._registeredTools ?? {});

const CHAT = 100;
interface Sent { chat: number; text: string; project?: string; priority?: string; meta?: ReplyMeta }
function setup(answers: AnswersCfg | null = { pin: true, pinMax: 1 }) {
  const sent: Sent[] = [];
  const ledger = openLedger(":memory:");
  const deps: DispatchDeps = {
    ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), askApproval: async () => "deny",
    reply: (chat, text, project, priority, meta) => { sent.push({ chat, text, project, priority, meta }); },
    ...(answers ? { answers } : {}),
  };
  const user = (surface: "telegram" | "engine" = "telegram", threadId?: number) =>
    ledger.insertMessage({ chatId: CHAT, role: "user", content: "how is it going?", at: Date.now(), surface, ...(threadId ? { threadId } : {}) });
  return { deps, ledger, sent, user };
}
const base = { dispatch: false, folder: "/work/proj", projectName: "proj", orderId: "o1", sessionId: "s1", answer: true };
const tools = (d: DispatchDeps, chat = CHAT, o: Record<string, unknown> = {}) => regOf(neoMcpServers(d, chat, { ...base, ...o } as never));
const call = (t: Tool, text: string) => t.handler({ text }, {});

describe("answer tool: presence", () => {
  test("listed and always loaded on an operator session", () => {
    const t = tools(setup().deps)[ANSWER_TOOL];
    expect(t).toBeDefined();
    expect(JSON.stringify(t)).toContain("alwaysLoad");
  });
  test("absent when answer is unset, consult, customer chat, replay chat or pin off", () => {
    const s = setup();
    expect(tools(s.deps, CHAT, { answer: undefined })[ANSWER_TOOL]).toBeUndefined();
    expect(tools(s.deps, CHAT, { profile: "consult" })[ANSWER_TOOL]).toBeUndefined();
    expect(tools(s.deps, CUSTOMER_CHAT)[ANSWER_TOOL]).toBeUndefined();
    expect(tools(s.deps, REPLAY_CHAT)[ANSWER_TOOL]).toBeUndefined();
    expect(tools(setup({ pin: false, pinMax: 1 }).deps)[ANSWER_TOOL]).toBeUndefined();
    expect(tools(setup(null).deps)[ANSWER_TOOL]).toBeUndefined();
  });
});

describe("answer tool: a call", () => {
  test("an operator cause: one answer line, pinned", async () => {
    const s = setup();
    const m = s.user();
    const r = await call(tools(s.deps, CHAT, { cause: () => ({ msgId: m, threadId: m }) })[ANSWER_TOOL]!, "all good");
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ chat: CHAT, text: "all good", project: "proj", priority: "done", meta: { kind: "answer", answerTo: m, cause: { msgId: m, threadId: m } } });
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toMatch(/pinned/i);
    expect(r.content[0]!.text).not.toMatch(/already|not pinned/i);
  });
  test("a loop-root cause: plain line with the reason", async () => {
    const s = setup();
    const root = s.user("engine");
    const eng = s.user("engine", root);
    const r = await call(tools(s.deps, CHAT, { cause: () => ({ msgId: eng, threadId: root, engine: true as const }) })[ANSWER_TOOL]!, "report");
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.meta?.kind).toBeUndefined();
    expect(s.sent[0]!.meta?.answerTo).toBeUndefined();
    expect(r.content[0]!.text).toMatch(/not pinned/i);
  });
  test("no cause: plain line", async () => {
    const s = setup();
    await call(tools(s.deps)[ANSWER_TOOL]!, "hi");
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.meta?.answerTo).toBeUndefined();
  });
  test("a second call for the same message: plain line, already pinned", async () => {
    const s = setup();
    const m = s.user();
    const t = tools(s.deps, CHAT, { cause: () => ({ msgId: m, threadId: m }) })[ANSWER_TOOL]!;
    await call(t, "one");
    const r = await call(t, "two");
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]!.meta?.kind).toBeUndefined();
    expect(s.sent[1]!.meta?.answerTo).toBeUndefined();
    expect(s.sent[1]!.text).toBe("two");
    expect(r.content[0]!.text).toMatch(/already pinned an answer/i);
  });
  test("empty text: an error, nothing sent", async () => {
    const s = setup();
    const m = s.user();
    const r = await call(tools(s.deps, CHAT, { cause: () => ({ msgId: m, threadId: m }) })[ANSWER_TOOL]!, "   ");
    expect(r.isError).toBe(true);
    expect(s.sent).toHaveLength(0);
  });
});

describe("answer tool: customer-driven sessions", () => {
  const driven = (how: "marked" | "source") => {
    const s = setup();
    const m = s.user();
    const order = { id: "s1", source: how === "source" ? "customer" : "neo", folder: "/work/proj", task: "t", chatId: CHAT, createdAt: 0 } as never;
    s.deps.registry!.add(order, 0);
    if (how === "marked") s.deps.registry!.markCustomerDriven("s1");
    return { s, m };
  };
  for (const how of ["marked", "source"] as const) {
    test(`${how}: refused, nothing sent, nothing pinned`, async () => {
      const { s, m } = driven(how);
      const t = tools(s.deps, CHAT, { cause: () => ({ msgId: m, threadId: m }) })[ANSWER_TOOL]!;
      const r = await call(t, "secret operator answer");
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/customer/i);
      expect(s.sent).toHaveLength(0);
      expect(createAnswerPins({ ledger: s.ledger, cfg: () => ({ pin: true, pinMax: 1 }), now: () => Date.now() }).claim(m)).toBe(true);
    });
  }
});

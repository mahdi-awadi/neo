import { describe, expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { CUSTOMER_CHAT, REPLAY_CHAT } from "../src/engine/chats";
import { ANSWER_DESCRIPTION, ANSWER_TOOL, createAnswerPins, readAnswersCfg, answerTarget, type AnswersCfg, type PinPort } from "../src/engine/answer-pins";

const CHAT = 100;
function setup(cfg: AnswersCfg = { pin: true, pinMax: 1 }) {
  const ledger = openLedger(":memory:");
  let t = 1000;
  const state = { cfg };
  const mk = (over: Partial<Parameters<typeof createAnswerPins>[0]> = {}) =>
    createAnswerPins({ ledger, cfg: () => state.cfg, now: () => ++t, ...over });
  const user = (chatId = CHAT, surface: "telegram" | "web" | "engine" = "telegram") =>
    ledger.insertMessage({ chatId, role: "user", content: "how is it going?", at: ++t, surface });
  const answer = (asked: number) =>
    ledger.insertMessage({ chatId: CHAT, role: "assistant", content: "fine", at: ++t, surface: "telegram", kind: "answer", threadId: asked });
  const calls: string[] = [];
  const port = (over: Partial<PinPort> = {}): PinPort => ({
    pin: async (c, i) => { calls.push(`pin ${c} ${i}`); },
    unpin: async (c, i) => { calls.push(`unpin ${c} ${i}`); },
    ...over,
  });
  return { ledger, state, mk, user, answer, calls, port };
}

describe("readAnswersCfg", () => {
  test("defaults", () => expect(readAnswersCfg(undefined)).toEqual({ pin: true, pinMax: 1 }));
  test("bad pinMax falls back to 1", () => {
    for (const v of [0, 11, 2.5, "3", null, NaN]) expect(readAnswersCfg({ pinMax: v }).pinMax).toBe(1);
  });
  test("bad pin falls back to true; good values kept", () => {
    expect(readAnswersCfg({ pin: "yes" }).pin).toBe(true);
    expect(readAnswersCfg({ pin: false, pinMax: 3 })).toEqual({ pin: false, pinMax: 3 });
    expect(readAnswersCfg({ pinMax: 10 }).pinMax).toBe(10);
  });
});

test("the tool name and description", () => {
  expect(ANSWER_TOOL).toBe("answer");
  expect(ANSWER_DESCRIPTION).toMatch(/question/i);
  expect(ANSWER_DESCRIPTION).toMatch(/once/i);
  expect(ANSWER_DESCRIPTION).toMatch(/ack|plan|progress/i);
});

describe("answerTarget", () => {
  test("operator message in telegram and web", () => {
    const s = setup();
    const a = s.user(CHAT, "telegram");
    const b = s.user(0, "web");
    expect(answerTarget(s.ledger, { msgId: a, threadId: a }, CHAT)).toEqual({ asked: a });
    expect(answerTarget(s.ledger, { msgId: b, threadId: b }, 0)).toEqual({ asked: b });
  });
  test("customer chat, replay chat, no cause", () => {
    const s = setup();
    const a = s.user();
    expect("noPin" in answerTarget(s.ledger, { msgId: a, threadId: a }, CUSTOMER_CHAT)).toBe(true);
    expect("noPin" in answerTarget(s.ledger, { msgId: a, threadId: a }, REPLAY_CHAT)).toBe(true);
    expect("noPin" in answerTarget(s.ledger, undefined, CHAT)).toBe(true);
  });
  test("an assistant-written cause", () => {
    const s = setup();
    const m = s.ledger.insertMessage({ chatId: CHAT, role: "assistant", content: "x", at: 1, surface: "telegram" });
    expect("noPin" in answerTarget(s.ledger, { msgId: m, threadId: m }, CHAT)).toBe(true);
  });
  test("engine cause: root decides", () => {
    const s = setup();
    const root = s.user();
    const eng = s.ledger.insertMessage({ chatId: CHAT, role: "user", content: "report", at: 5, surface: "engine", threadId: root });
    expect(answerTarget(s.ledger, { msgId: eng, threadId: root, engine: true }, CHAT)).toEqual({ asked: root });
    const loopRoot = s.ledger.insertMessage({ chatId: CHAT, role: "user", content: "loop", at: 6, surface: "engine" });
    expect("noPin" in answerTarget(s.ledger, { msgId: eng, threadId: loopRoot, engine: true }, CHAT)).toBe(true);
  });
});

describe("claim", () => {
  test("first true, second false", () => {
    const s = setup();
    const p = s.mk();
    expect(p.claim(7)).toBe(true);
    expect(p.claim(7)).toBe(false);
    expect(p.claim(8)).toBe(true);
  });
  test("pin off", () => {
    const s = setup({ pin: false, pinMax: 1 });
    expect(s.mk().claim(7)).toBe(false);
  });
});

describe("posted", () => {
  test("pins once; unclaimed does nothing", async () => {
    const s = setup();
    const p = s.mk();
    await p.posted(5, CHAT, 50, s.port());
    expect(s.calls).toEqual([]);
    p.claim(5);
    await p.posted(5, CHAT, 50, s.port());
    expect(s.calls).toEqual([`pin ${CHAT} 50`]);
    await p.posted(5, CHAT, 51, s.port());
    expect(s.calls).toEqual([`pin ${CHAT} 50`]);
  });
  test("cap 1 unpins the previous in the same chat", async () => {
    const s = setup();
    const p = s.mk();
    for (const [asked, msg] of [[1, 10], [2, 20]] as const) { p.claim(asked); await p.posted(asked, CHAT, msg, s.port()); }
    expect(s.calls).toEqual([`pin ${CHAT} 10`, `pin ${CHAT} 20`, `unpin ${CHAT} 10`]);
  });
  test("no cross-chat unpin", async () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); await p.posted(1, 1, 10, s.port());
    p.claim(2); await p.posted(2, 2, 20, s.port());
    expect(s.calls).toEqual(["pin 1 10", "pin 2 20"]);
  });
  test("lowering pinMax from 3 to 1 unpins two", async () => {
    const s = setup({ pin: true, pinMax: 3 });
    const p = s.mk();
    for (const n of [1, 2, 3]) { p.claim(n); await p.posted(n, CHAT, n * 10, s.port()); }
    expect(s.calls.filter((c) => c.startsWith("unpin"))).toEqual([]);
    s.state.cfg = { pin: true, pinMax: 1 };
    p.claim(4); await p.posted(4, CHAT, 40, s.port());
    expect(s.calls.filter((c) => c.startsWith("unpin")).sort()).toEqual([`unpin ${CHAT} 10`, `unpin ${CHAT} 20`, `unpin ${CHAT} 30`]);
  });
  test("a failed pin unpins nothing and resolves", async () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); await p.posted(1, CHAT, 10, s.port());
    p.claim(2);
    await p.posted(2, CHAT, 20, s.port({ pin: async () => { throw new Error("400"); } }));
    expect(s.calls).toEqual([`pin ${CHAT} 10`]);
    // the first pin is still ours: the next good pin unpins it
    p.claim(3); await p.posted(3, CHAT, 30, s.port());
    expect(s.calls).toEqual([`pin ${CHAT} 10`, `pin ${CHAT} 30`, `unpin ${CHAT} 10`]);
  });
  test("a failed unpin still clears tg", async () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); await p.posted(1, CHAT, 10, s.port());
    p.claim(2); await p.posted(2, CHAT, 20, s.port({ unpin: async () => { throw new Error("gone"); } }));
    p.claim(3); await p.posted(3, CHAT, 30, s.port());
    expect(s.calls.filter((c) => c.startsWith("unpin"))).toEqual([`unpin ${CHAT} 20`]);
  });
  test("pin off: nothing", async () => {
    const s = setup({ pin: false, pinMax: 1 });
    const p = s.mk();
    p.claim(1);
    await p.posted(1, CHAT, 10, s.port());
    expect(s.calls).toEqual([]);
  });
  test("restart: a new instance unpins the old pin", async () => {
    const s = setup();
    const a = s.mk();
    a.claim(1); await a.posted(1, CHAT, 10, s.port());
    const b = s.mk();
    b.claim(2); await b.posted(2, CHAT, 20, s.port());
    expect(s.calls).toEqual([`pin ${CHAT} 10`, `pin ${CHAT} 20`, `unpin ${CHAT} 10`]);
  });
});

describe("list and pruning", () => {
  test("newest first, at most pinMax, skips missing rows", () => {
    const s = setup({ pin: true, pinMax: 2 });
    const p = s.mk();
    const a1 = s.answer(1), a2 = s.answer(2), a3 = s.answer(3);
    for (const [asked, ans] of [[1, a1], [2, a2], [3, a3]] as const) { p.claim(asked); p.recorded(asked, ans); }
    expect(p.list().map((r) => r.id)).toEqual([a3, a2]);
    p.recorded(3, 99999);
    expect(p.list().map((r) => r.id)).toEqual([a2]);
  });
  test("5 answers with pinMax 1 keep one entry (plus pinned)", async () => {
    const s = setup();
    const p = s.mk();
    for (let n = 1; n <= 5; n++) { p.claim(n); p.recorded(n, s.answer(n)); await p.posted(n, CHAT, n * 10, s.port()); }
    const v = s.ledger.getMeta("answers:pins")?.value as { entries: unknown[] };
    expect(v.entries.length).toBe(1);
  });
  test("an unpinned old entry is dropped, a pinned one stays", async () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); await p.posted(1, CHAT, 10, s.port());
    p.claim(2); p.claim(3); // 2 and 3 never posted: 1 still holds tg
    const v = s.ledger.getMeta("answers:pins")?.value as { entries: { asked: number }[] };
    expect(v.entries.map((e) => e.asked)).toContain(1);
    expect(v.entries.length).toBeLessThanOrEqual(2);
  });
});

describe("review defects (ADR-0127)", () => {
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
  test("overlapping claims at pinMax 1 end with one pin held and the older unpinned", async () => {
    const s = setup();
    const p = s.mk();
    const g = gate();
    p.claim(1); p.claim(2);
    const a = p.posted(1, CHAT, 10, s.port({ pin: async (c, i) => { await g.p; s.calls.push(`pin ${c} ${i}`); } }));
    const b = p.posted(2, CHAT, 20, s.port());
    await b; g.open(); await a;
    expect(s.calls.filter((c) => c.startsWith("unpin"))).toEqual([`unpin ${CHAT} 10`]);
    const v = s.ledger.getMeta("answers:pins")?.value as { entries: { asked: number; tg?: unknown }[] };
    expect(v.entries.filter((e) => e.tg).map((e) => e.asked)).toEqual([2]);
  });
  test("a claim made while an older pin is in flight does not lose that pin", async () => {
    const s = setup();
    const p = s.mk();
    const g = gate();
    p.claim(1);
    const a = p.posted(1, CHAT, 10, s.port({ pin: async () => { await g.p; } }));
    p.claim(2);
    g.open(); await a;
    await p.posted(2, CHAT, 20, s.port());
    expect(s.calls).toEqual([`pin ${CHAT} 20`, `unpin ${CHAT} 10`]);
  });
  test("recorded after the entry was pruned still records the answer", () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); p.claim(2);
    const a1 = s.answer(1);
    p.recorded(1, a1);
    p.recorded(2, s.answer(2));
    expect(p.list().map((r) => r.id).length).toBe(1);
  });
  test("a pruned question stays answered", async () => {
    const s = setup();
    const p = s.mk();
    p.claim(1); await p.posted(1, CHAT, 10, s.port());
    p.claim(2); await p.posted(2, CHAT, 20, s.port());
    expect(p.claim(1)).toBe(false);
    expect(s.mk().claim(1)).toBe(false);
    expect(p.claim(3)).toBe(true);
  });
  test("a follow-up question in a thread is matched by its own message", () => {
    const s = setup();
    const root = s.user();
    const follow = s.user();
    const eng = s.ledger.insertMessage({ chatId: CHAT, role: "user", content: "r", at: 9, surface: "engine", threadId: root });
    expect(answerTarget(s.ledger, { msgId: follow, threadId: root, engine: true }, CHAT)).toEqual({ asked: follow });
    expect(answerTarget(s.ledger, { msgId: eng, threadId: root, engine: true }, CHAT)).toEqual({ asked: root });
  });
});

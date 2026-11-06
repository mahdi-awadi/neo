import { test, expect } from "bun:test";
import { createDecisionPoster } from "../src/frontends/telegram";

const rec = { id: "d1", project: "acme", folder: "/home/acme" };

test("the decision poster sends the card to the Decisions chat and routes a reply back to the project", async () => {
  const sent: Array<{ chat: number; text: string }> = [];
  const remembered: unknown[] = [];
  const post = createDecisionPoster(
    { sendMessage: (async (chat: number, text: string) => (sent.push({ chat, text }), { message_id: 77 })) as never },
    { target: () => -100, showRefs: () => "off", registry: { findByFolder: () => ({ id: "s1", name: "acme" }) as never }, routes: { remember: (...a) => void remembered.push(a) } },
  );
  const out = await post(rec, "Which database?", ["A", "B"]);
  expect(out).toEqual({ chatId: -100, messageId: 77 });
  expect(sent[0]!.chat).toBe(-100);
  expect(sent[0]!.text).toContain("Which database?");
  expect(remembered).toHaveLength(1);
});

test("no operator chat yet: nothing is sent, the queue keeps the decision", async () => {
  let called = false;
  const post = createDecisionPoster(
    { sendMessage: (async () => ((called = true), { message_id: 1 })) as never },
    { target: () => undefined, showRefs: () => "off", registry: { findByFolder: () => undefined }, routes: { remember: () => {} } },
  );
  expect(await post(rec, "q")).toBeUndefined();
  expect(called).toBe(false);
});

test("a failed send returns undefined, never throws", async () => {
  const post = createDecisionPoster(
    { sendMessage: (async () => { throw new Error("429"); }) as never },
    { target: () => 5, showRefs: () => "off", registry: { findByFolder: () => undefined }, routes: { remember: () => {} } },
  );
  expect(await post(rec, "q")).toBeUndefined();
});

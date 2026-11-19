// P1b T2: ledger v33, review findings (ADR-0115 spec §4).
import { test, expect } from "bun:test";
import { openLedger, type Ledger, type NewReviewFinding } from "../src/engine/ledger";
import type { Verification } from "../src/engine/verdict";

const mem = (): Ledger => openLedger(":memory:");
const ver = (over: Partial<Verification> = {}): Verification & { folder: string; project: string; todoId?: number } => ({
  orderId: "o1", folder: "/f", project: "p", trigger: "settle", workKind: "feature", required: ["review"],
  headSha: "h1", envId: "e1", result: "pass", reason: "ok", evidence: [], findings: [], startedAt: 10, endedAt: 20, ...over,
});
const f = (over: Partial<NewReviewFinding> = {}): NewReviewFinding => ({
  profile: "review", severity: "major", file: "a.ts", line: 3, text: "Bug 42 in a.ts", norm: "bug in a ts", headSha: "h1", ...over,
});
const setup = (led: Ledger, orderId = "o1", todoId?: number) => {
  led.recordOrder({ id: orderId, source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 1 });
  return led.recordVerification(ver({ orderId, ...(todoId ? { todoId } : {}) }));
};

test("record then open by todo, else by order", () => {
  const led = mem();
  const v1 = setup(led, "o1", 7);
  const v2 = setup(led, "o2");
  led.recordReviewFindings(v1, [f(), f({ text: "second", kept: false })], 100);
  led.recordReviewFindings(v2, [f({ text: "order only" })], 101);
  const byTodo = led.openFindings({ todoId: 7, orderId: "o1" });
  expect(byTodo.map((r) => r.text)).toEqual(["Bug 42 in a.ts"]); // kept only
  expect(byTodo[0]).toMatchObject({ verificationId: v1, orderId: "o1", todoId: 7, profile: "review", pass: 0, kept: true, status: "open", headSha: "h1", file: "a.ts", line: 3 });
  expect(led.openFindings({ orderId: "o2" }).map((r) => r.text)).toEqual(["order only"]);
  expect(led.openFindings({ orderId: "nope" })).toEqual([]);
});

test("resolve sets status once", () => {
  const led = mem();
  const v = setup(led, "o1", 7);
  led.recordReviewFindings(v, [f()], 100);
  const id = led.openFindings({ orderId: "o1" })[0]!.id;
  expect(led.resolveFindings([{ id, status: "fixed", by: v, at: 200 }])).toBe(1);
  expect(led.resolveFindings([{ id, status: "persisted", by: v, at: 300 }])).toBe(0);
  expect(led.openFindings({ orderId: "o1" })).toEqual([]);
});

test("stats by profile and window", () => {
  const led = mem();
  const v = setup(led, "o1", 7);
  led.recordReviewFindings(v, [f(), f({ profile: "review-vote", pass: 1 })], 100);
  led.recordReviewFindings(v, [f({ text: "late" })], 5000);
  const id = led.openFindings({ orderId: "o1" })[0]!.id;
  led.resolveFindings([{ id, status: "fixed", by: v, at: 150 }]);
  const rows = led.findingStats({ since: 0, until: 1000 });
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({ profile: "review", status: "fixed", kept: true, todoEnded: false });
  expect(rows).toContainEqual({ profile: "review-vote", status: "open", kept: true, todoEnded: false });
  expect(led.findingStats({ since: 0, until: 1000, folder: "/other" })).toEqual([]);
  expect(led.findingStats({ since: 0, until: 9000 })).toHaveLength(3);
});

test("verifiedRows carries verifyMode", () => {
  const led = mem();
  led.recordOrder({ id: "o1", source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 1 });
  led.recordOrder({ id: "o2", source: "neo", folder: "/f", task: "t", chatId: -2, createdAt: 1 });
  led.setOrderStart("o1", { verifyMode: "observe" });
  led.recordOutcome("o1", "done", "s", 5);
  led.recordOutcome("o2", "done", "s", 6);
  const rows = led.verifiedRows({ since: 0, until: 100 });
  expect(rows.find((r) => r.orderId === "o1")!.verifyMode).toBe("observe");
  expect(rows.find((r) => r.orderId === "o2")!.verifyMode).toBeUndefined();
});

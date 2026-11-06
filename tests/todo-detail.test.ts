// ADR-0065: tapping a todo opens its detail — the plain summary, the full brief, project, lane, state,
// times, result or last note, links, and the actions the engine allows for its state.
import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { todoDetail } from "../src/engine/dashboard";

function setup() {
  const led = openLedger(":memory:");
  const add = (brief: string, over: Record<string, unknown> = {}) =>
    led.addTodo({ project: "gold", folder: "/home/gold", brief, workClass: "interactive", createdBy: "operator", ...over } as never, 100);
  return { led, add };
}

test("a queued todo: summary, full brief, project, lane, position and its allowed actions", () => {
  const { led, add } = setup();
  add("first task");
  const t = add("Operator order (2026-10-29): fix the wallet refund. Then write the tests.", { summary: "Fix the wallet refund" });
  const d = todoDetail(led, t.id, 200)!;
  expect(d).toMatchObject({
    id: t.id,
    project: "gold",
    title: "Fix the wallet refund",
    brief: "Operator order (2026-10-29): fix the wallet refund. Then write the tests.",
    lane: "main",
    status: "queued",
    position: 2,
    createdAt: 100,
    actions: ["up", "cancel"],
    pinned: false,
  });
});

test("a failed todo: its reason and result, retry allowed, and the attention items it was made from", () => {
  const { led, add } = setup();
  const t = add("deploy fix");
  led.updateTodo(t.id, { status: "failed", startedAt: 150, endedAt: 300, result: "tests failed: 3", failure: "stall" } as never);
  const att = led.insertAttention({ project: "gold", folder: "/home/gold", source: "git", kind: "unpushed", key: "dev", title: "dev: 3 unpushed", severity: "normal" }, 1);
  led.updateAttention(att, { todoId: t.id });
  led.setPin(`todo:${t.id}`, "pinned", 5);
  const d = todoDetail(led, t.id, 400)!;
  expect(d).toMatchObject({ status: "failed", startedAt: 150, endedAt: 300, result: "tests failed: 3", failure: "stall", actions: ["retry", "cancel"], pinned: true });
  expect(d.attention).toEqual([{ id: att, title: "dev: 3 unpushed" }]);
  expect(d.position).toBe(0);
});

test("a done todo has no actions; an unknown id is undefined; a huge brief and result are capped", () => {
  const { led, add } = setup();
  const t = add("x".repeat(20_000));
  led.updateTodo(t.id, { status: "done", endedAt: 300, result: "y".repeat(20_000) } as never);
  const d = todoDetail(led, t.id, 400)!;
  expect(d.actions).toEqual([]);
  expect(d.brief.length).toBeLessThanOrEqual(4000);
  expect(d.result!.length).toBeLessThanOrEqual(4000);
  expect(todoDetail(led, 9_999, 400)).toBeUndefined();
});

// ADR-0072: the size, who set it and the latest move up reach the queue rows and the detail.
test("activeTodos and todoDetail carry size, sizeBy and sizeUp; an old row reads big with no setter", async () => {
  const { activeTodos } = await import("../src/engine/dashboard");
  const { led, add } = setup();
  const old = add("an old todo");
  const q = add("fix the picker", { size: "quick", sizeBy: "operator" });
  const up = { from: "quick", to: "big", rule: "money", path: "src/wallet/refund.ts", at: 150 } as const;
  led.updateTodo(q.id, { size: "big", sizeUp: up } as never);
  const rows = activeTodos(led, "/home/gold", 200);
  expect(rows.find((r) => r.id === old.id)).toMatchObject({ size: "big" });
  expect(rows.find((r) => r.id === old.id)!.sizeBy).toBeUndefined();
  expect(rows.find((r) => r.id === q.id)).toMatchObject({ size: "big", sizeBy: "operator", sizeUp: up });
  expect(todoDetail(led, q.id, 200)).toMatchObject({ size: "big", sizeBy: "operator", sizeUp: up });
  const d = todoDetail(led, old.id, 200)!;
  expect(d.size).toBe("big");
  expect(d.sizeUp).toBeUndefined();
});

// ── WCCA W1 T23 (ADR-0085, spec 7.3): the detail sheet carries the verification ───────────────────────
import { activeTodos } from "../src/engine/dashboard";

function verified() {
  const { led, add } = setup();
  const t = add("ship the login", {
    workKind: "bug",
    acceptance: [
      { id: "a1", text: "login works", kind: "required-human" },
      { id: "a2", text: "tests pass", kind: "required-auto" },
      { id: "a3", text: "logo noted", kind: "info" },
    ],
  });
  led.recordOrder({ id: "o1", source: "neo", folder: "/home/gold", task: "t", chatId: -2, createdAt: 1 });
  led.updateTodo(t.id, { orderId: "o1", status: "awaiting-acceptance", endedAt: 300, passes: { a2: { by: "engine", at: 250 } } } as never);
  led.recordOutcome("o1", "done", "s", 290);
  led.setOrderEnd("o1", {
    claim: { status: "ready", summary: "login fixed", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
    verdict: "ready", verdictReason: "checks pass at 1a2b3c4",
  });
  const vid = led.recordVerification({
    orderId: "o1", folder: "/home/gold", project: "gold", todoId: t.id, trigger: "settle", workKind: "bug", required: ["checks"],
    headSha: "1a2b3c4d5e6f", policyHash: "ph123", envId: "env-1", result: "pass", reason: "ok", findings: [], startedAt: 10, endedAt: 20,
    evidence: [
      { kind: "check", name: "unit", source: "engine", ok: true, exit: 0, durationMs: 1200, excerpt: "42 tests pass" },
      { kind: "heldout", name: "secret-suite", source: "engine", ok: true, exit: 0, durationMs: 50, excerpt: "SECRET OUTPUT", private: true },
    ],
  });
  led.setOrderEnd("o1", { verificationId: vid });
  return { led, id: t.id };
}

test("a todo waiting for your check shows its work kind, verdict, claim, last check and acceptance items", () => {
  const { led, id } = verified();
  const d = todoDetail(led, id, 400)!;
  expect(d.status).toBe("awaiting-acceptance");
  expect(d.workKind).toBe("bug");
  expect(d.verdict).toBe("ready");
  expect(d.verdictReason).toBe("checks pass at 1a2b3c4");
  expect(d.claim).toEqual({ status: "ready", summary: "login fixed" });
  expect(d.verification).toMatchObject({ result: "pass", headSha: "1a2b3c4d5e6f", policyHash: "ph123", envId: "env-1" });
  expect(d.verification!.evidence[0]).toMatchObject({ name: "unit", ok: true, exit: 0, durationMs: 1200, excerpt: "42 tests pass" });
  expect(d.acceptance).toEqual([
    { id: "a1", text: "login works", kind: "required-human", passed: false },
    { id: "a2", text: "tests pass", kind: "required-auto", passed: true },
    { id: "a3", text: "logo noted", kind: "info", passed: false },
  ]);
  expect(d.actions).toEqual([]);
});

test("private (held-out) evidence never reaches the sheet, not even its name or output", () => {
  const { led, id } = verified();
  const json = JSON.stringify(todoDetail(led, id, 400));
  expect(json).not.toContain("secret-suite");
  expect(json).not.toContain("SECRET OUTPUT");
});

test("a todo with no verification still has a work kind, no verdict, and no acceptance rows", () => {
  const { led, add } = setup();
  const t = add("plain");
  const d = todoDetail(led, t.id, 200)!;
  expect(d).toMatchObject({ workKind: "feature", acceptance: [] });
  expect(d.verdict).toBeUndefined();
  expect(d.verification).toBeUndefined();
  expect(d.claim).toBeUndefined();
});

test("the dashboard lists a todo waiting for your check (never hidden, never plain done)", () => {
  const { led, id } = verified();
  expect(activeTodos(led, "/home/gold", 400).map((x) => [x.id, x.status])).toEqual([[id, "awaiting-acceptance"]]);
});

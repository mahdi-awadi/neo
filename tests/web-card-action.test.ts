// ADR-0102 Task 8: the console's one route for card actions, and the views that carry what the buttons need.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { createWebApp } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { createEscalationDesk } from "../src/engine/escalation";
import { parseCardAction, type ActionResult, type CardAction, type CardActions, type CardActor } from "../src/engine/card-actions";
import { publicationReason } from "../src/engine/governor";
import { consoleHeaders, csrfOf } from "./helpers/console-headers";

const BOT = "123456:CARD";
const ADMIN = 555;

function rig(o: { cards?: CardActions } = {}) {
  const ledger = openLedger(":memory:");
  const sessions = createSessionStore({ secret: "card-secret", ttlSec: 100000 });
  const admin = openAdminStore(":memory:");
  const desk = createEscalationDesk({ ledger, consoleLive: () => true, announce: () => {} });
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: BOT };
  const app = createWebApp({
    engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: BOT, botUsername: "neo_bot", sessions, admin, now: () => 1000, desk,
    ...(o.cards ? { cards: o.cards } : {}),
  });
  let cookie: string | undefined;
  const login = async (): Promise<string> => {
    const data: Record<string, string> = { id: String(ADMIN), auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(BOT).digest()).update(dcs).digest("hex");
    return (await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`))).headers.get("set-cookie")!.split(";")[0]!;
  };
  const send = async (method: string, path: string, body?: unknown): Promise<Response> => {
    cookie ??= await login();
    return app.fetch(new Request(`http://neo.test${path}`, { method, headers: consoleHeaders(cookie, csrfOf(sessions, cookie)), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  };
  return { ledger, desk, send, post: (path: string, body?: unknown) => send("POST", path, body), get: (path: string) => send("GET", path) };
}

const recorder = () => {
  const calls: Array<[CardAction, CardActor]> = [];
  const result: ActionResult = { ok: true, outcome: "applied", code: "done" };
  const cards: CardActions = { apply: async (a, w) => (calls.push([a, w]), result), registerResumer: () => () => {} };
  return { calls, cards };
};

describe("POST /api/card-action", () => {
  const KINDS: CardAction[] = [
    { kind: "escalation", id: "e1", verdict: "allow" },
    { kind: "decision", id: "d1", answer: { text: "yes" } },
    { kind: "decision", id: "d2", answer: { picks: [[0], [1, 2]] } },
    { kind: "plan", id: 3, version: 2, action: "approve", stamp: "awaiting" },
    { kind: "attention", id: 4, action: "snooze", stamp: "o.0" },
    { kind: "tool", sessionId: "s1", toolUseId: "toolu_1", action: "stop" },
    { kind: "inbox", id: "i1", action: "send", text: "hello", stamp: "2" },
  ];

  test.each(KINDS)("maps %o to apply with the web actor and the session user", async (action) => {
    const { calls, cards } = recorder();
    const r = rig({ cards });
    const res = await r.post("/api/card-action", action);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "applied", code: "done" });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toEqual(action);
    expect(calls[0]![1]).toMatchObject({ surface: "web", operatorId: ADMIN });
  });

  test("an extra key in the body is dropped before apply", async () => {
    const { calls, cards } = recorder();
    const r = rig({ cards });
    await r.post("/api/card-action", { kind: "escalation", id: "e1", verdict: "deny", scope: "all", operatorId: 1 });
    expect(calls[0]![0]).toEqual({ kind: "escalation", id: "e1", verdict: "deny" });
    expect(calls[0]![1].operatorId).toBe(ADMIN);
  });

  test.each([
    [{ kind: "escalation", verdict: "allow" }, "id"],
    [{ kind: "escalation", id: "e", verdict: "always" }, "verdict"],
    [{ kind: "decision", id: "d" }, "answer"],
    [{ kind: "decision", id: "d", answer: { text: "a", option: 1 } }, "answer"],
    [{ kind: "decision", id: "d", answer: { picks: Array.from({ length: 30 }, () => [0]) } }, "picks"],
    [{ kind: "plan", id: 1, action: "approve" }, "version"],
    [{ kind: "plan", id: 1, version: 1, action: "explode" }, "plan"],
    [{ kind: "attention", action: "dismiss" }, "id"],
    [{ kind: "tool", sessionId: "s", action: "stop" }, "toolUseId"],
    [{ kind: "inbox", id: "i", action: "edit" }, "text"],
    [{ kind: "inbox", id: "i", action: "send", text: "x".repeat(5000) }, "text"],
    [{ kind: "teleport" }, "kind"],
    [{}, "kind"],
    ["text", "body"],
    [[], "body"],
  ])("a malformed body %o is 400 invalid and names the field", async (body, field) => {
    const { calls, cards } = recorder();
    const r = rig({ cards });
    const res = await r.post("/api/card-action", body);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { ok: boolean; outcome: string; error: string };
    expect(json).toMatchObject({ ok: false, outcome: "invalid" });
    expect(json.error).toContain(field);
    expect(calls).toEqual([]);
  });

  test("a body that is not JSON is 400 invalid", async () => {
    const r = rig({ cards: recorder().cards });
    const res = await r.send("POST", "/api/card-action");
    expect(res.status).toBe(400);
  });

  test("the status follows the outcome", async () => {
    const outcomes: Array<[ActionResult["outcome"], number]> = [["already", 409], ["busy", 409], ["changed", 409], ["refused", 409], ["gone", 404], ["invalid", 400], ["unavailable", 503]];
    for (const [outcome, status] of outcomes) {
      const cards: CardActions = { apply: async () => ({ ok: false, outcome, code: "gone" }), registerResumer: () => () => {} };
      const res = await rig({ cards }).post("/api/card-action", { kind: "escalation", id: "e", verdict: "allow" });
      expect([outcome, res.status]).toEqual([outcome, status]);
    }
  });

  test("parseCardAction returns the typed action for a well-formed body", () => {
    expect(parseCardAction({ kind: "decision", id: "d", answer: { acknowledge: true } })).toEqual({ kind: "decision", id: "d", answer: { acknowledge: true } });
    expect(parseCardAction({ kind: "plan", id: 1, version: 1, action: "changes", text: "tighten it" })).toEqual({ kind: "plan", id: 1, version: 1, action: "changes", text: "tighten it" });
  });
});

describe("the per-kind routes are gone", () => {
  test.each([
    ["POST", "/approve", { id: "x", decision: "allow" }], ["POST", "/api/decision/answer", { id: "x", answer: "y" }],
    ["POST", "/api/plan", { id: 1, action: "approve", version: 1 }], ["POST", "/api/attention", { id: 1, action: "dismiss" }],
    ["POST", "/api/tool/stop", { session: "s", toolUseId: "t" }], ["POST", "/api/tool/background", { session: "s", toolUseId: "t" }],
    ["POST", "/api/inbox/draft", { id: "i" }], ["POST", "/api/inbox/send", { id: "i", reply: "r" }], ["DELETE", "/api/inbox/i", undefined],
  ] as Array<[string, string, unknown]>)("%s %s is 404", async (method, path, body) => {
    const { calls, cards } = recorder();
    const res = await rig({ cards }).send(method, path, body);
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe("the views carry what the buttons need", () => {
  const item = async (r: ReturnType<typeof rig>, ref: string) => (await (await r.get(`/api/item?ref=${encodeURIComponent(ref)}`)).json()) as Record<string, any>;

  test("item: a waiting escalation is live with its reason html; one left by a boot is not live; a closed one names who answered and when", async () => {
    const r = rig();
    const reason = publicationReason("git push", "git push origin dev");
    void r.desk.ask({ reason, project: "neo", chatId: 1, sessionId: "s-live" });
    const live = r.desk.pending()[0]!.id;
    const left = r.ledger.openDecision({ kind: "decision", question: "risky shell command: rm -rf x", project: "neo", sessionId: "s-old" }, 5);
    const waiting = await item(r, `dec:${live}`);
    expect(waiting.decision).toMatchObject({ live: true, answerable: true });
    expect(waiting.decision.html).toContain("git push needs fresh explicit operator approval");
    expect(waiting.decision.html).toContain('data-lang="bash"');
    expect(waiting.decision.answeredVia).toBeUndefined();
    expect((await item(r, `dec:${left}`)).decision).toMatchObject({ live: false, answerable: true });
    const out = r.desk.answer(live, "deny", { via: "web", operatorId: ADMIN });
    expect(out.outcome).toBe("applied");
    const closed = await item(r, `dec:${live}`);
    expect(closed.decision).toMatchObject({ live: false, status: "answered", answeredVia: "web" });
    expect(typeof closed.decision.answeredAt).toBe("number");
  });

  test("a decision that is not an escalation carries no live or html", async () => {
    const r = rig();
    const id = r.ledger.openDecision({ kind: "decision", question: "Which bank?", folder: "/home/q", project: "q", orderId: "o1" }, 2);
    const d = (await item(r, `dec:${id}`)).decision;
    expect(d.live).toBeUndefined();
    expect(d.html).toBeUndefined();
  });

  test("needs-you: an escalation is kind escalation with action open; plan and attention items carry their stamp", async () => {
    const r = rig();
    const esc = r.ledger.openDecision({ kind: "decision", question: "risky shell command: git push", project: "q" }, 3);
    const card = r.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p" }, 1);
    r.ledger.upsertPlan({ project: "p", folder: "/home/p", path: "docs/p.md", title: "P", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: card } as never);
    const att = r.ledger.insertAttention({ project: "p", folder: "/home/p", source: "engine", kind: "thread_failed", key: "t1", title: "run failed", severity: "high" } as never, 6);
    const items = ((await (await r.get("/api/needs-you")).json()) as { items: Array<Record<string, any>> }).items;
    expect(items.find((i) => i.ref === `dec:${esc}`)).toMatchObject({ kind: "escalation", action: "open" });
    expect(items.find((i) => i.ref === `dec:${card}`)).toMatchObject({ kind: "plan", stamp: "awaiting" });
    expect(items.find((i) => i.ref === `att:${att}`)?.stamp).toBe("o.0");
  });

  test("item: a plan view and an attention view carry their stamp", async () => {
    const r = rig();
    const card = r.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p" }, 1);
    r.ledger.upsertPlan({ project: "p", folder: "/home/p", path: "docs/p.md", title: "P", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: card } as never);
    const att = r.ledger.insertAttention({ project: "p", folder: "/home/p", source: "engine", kind: "thread_failed", key: "t1", title: "run failed", severity: "high" } as never, 6);
    expect((await item(r, `dec:${card}`)).plan.stamp).toBe("awaiting");
    expect((await item(r, `att:${att}`)).attention.stamp).toBe("o.0");
  });

  test("approval_stuck opens with the open escalation of its session linked; of two escalations, the open one", async () => {
    const r = rig();
    const session = "sess-1";
    const first = r.ledger.openDecision({ kind: "decision", question: "risky shell command: a", project: "p", sessionId: session }, 1);
    r.ledger.claimDecision(first, "deny", { via: "web", operatorId: ADMIN }, { from: ["open"] });
    const second = r.ledger.openDecision({ kind: "decision", question: "risky shell command: b", project: "p", sessionId: session }, 2);
    const att = r.ledger.insertAttention({ project: "p", folder: "/home/p", source: "engine", kind: "approval_stuck", key: session, title: "approval pending 5m: b", severity: "high" } as never, 3);
    const v = await item(r, `att:${att}`);
    expect(v.linked).toMatchObject({ type: "decision", decision: { id: second } });
    // No open escalation for the session: nothing is linked.
    r.ledger.claimDecision(second, "deny", { via: "web", operatorId: ADMIN }, { from: ["open"] });
    expect((await item(r, `att:${att}`)).linked).toBeUndefined();
  });

  test("/api/inbox items carry their stamp", async () => {
    const { openInbox } = await import("../src/engine/inbox");
    const inbox = openInbox(":memory:");
    const i = inbox.record({ from: "a@x.com", subject: "Q", text: "hello" });
    const ledger = openLedger(":memory:");
    const sessions = createSessionStore({ secret: "x", ttlSec: 100000 });
    const admin = openAdminStore(":memory:");
    const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: BOT };
    const app = createWebApp({ engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") }, botToken: BOT, botUsername: "b", sessions, admin, now: () => 1000, inbox });
    const data: Record<string, string> = { id: String(ADMIN), auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(BOT).digest()).update(dcs).digest("hex");
    const cookie = (await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`))).headers.get("set-cookie")!.split(";")[0]!;
    const res = await app.fetch(new Request("http://neo.test/api/inbox", { headers: { cookie } }));
    const items = ((await res.json()) as { items: Array<{ id: string; stamp: string }> }).items;
    expect(items.find((x) => x.id === i.id)?.stamp).toBe(String(i.draftVersion));
  });
});

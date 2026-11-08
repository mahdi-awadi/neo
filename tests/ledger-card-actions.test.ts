import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { MIGRATIONS, migrate } from "../src/engine/ledger-migrations";

const N = 26;
const ask = (l: ReturnType<typeof openLedger>, extra: Record<string, unknown> = {}) =>
  l.openDecision({ kind: "decision", question: "risky shell command: rm -rf build", ...extra } as never);

test("claimDecision: the first answer wins; the loser sees the winner's answer, surface and time", () => {
  const l = openLedger(":memory:");
  const id = l.openDecision({ kind: "decision", question: "risky shell command: rm -rf build" });
  expect(l.claimDecision(id, "allow", { via: "telegram", operatorId: 7 }, { from: ["open"], at: 1_000 }).won).toBe(true);
  const lost = l.claimDecision(id, "deny", { via: "web", operatorId: 7 }, { from: ["open"], at: 1_001 });
  expect(lost.won).toBe(false);
  expect(lost.row).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram", answeredBy: 7, answeredAt: 1_000 });
});

test("claimDecision from ['open'] leaves an expired row; from ['open','expired'] answers it", () => {
  const l = openLedger(":memory:");
  const id = ask(l);
  l.expireDecision(id, "moved on", 5);
  expect(l.claimDecision(id, "allow", { via: "web" }, { from: ["open"] }).won).toBe(false);
  expect(l.decisionById(id)?.status).toBe("expired");
  const r = l.claimDecision(id, "allow", { via: "web" }, { from: ["open", "expired"], at: 9 });
  expect(r.won).toBe(true);
  expect(r.row).toMatchObject({ status: "answered", answer: "allow", answeredVia: "web" });
});

test("resolveDecision and dismissDecision never overwrite a closed row", () => {
  const l = openLedger(":memory:");
  const id = ask(l);
  expect(l.claimDecision(id, "allow", { via: "telegram", operatorId: 3 }).won).toBe(true);
  expect(l.resolveDecision(id, "deny")).toBe(false);
  expect(l.dismissDecision(id)).toBe(false);
  expect(l.decisionById(id)).toMatchObject({ status: "answered", answer: "allow", answeredVia: "telegram", answeredBy: 3 });
  const a = ask(l);
  const b = ask(l);
  l.supersedeDecision(a, "old");
  l.expireDecision(b, "gone");
  expect(l.decisionById(a)?.answeredVia).toBe("engine");
  expect(l.decisionById(b)?.answeredVia).toBe("engine");
  const c = ask(l);
  expect(l.resolveDecision(c, "ok")).toBe(true);
  expect(l.decisionById(c)?.answeredVia).toBe("engine");
  const d = ask(l);
  expect(l.dismissDecision(d, { via: "web", operatorId: 2 })).toBe(true);
  expect(l.decisionById(d)).toMatchObject({ status: "dismissed", answeredVia: "web", answeredBy: 2 });
});

test("onDecisionClosed fires once per close of an open or expired row, with status and via", () => {
  const l = openLedger(":memory:");
  const seen: Array<{ id: string; status: string; via?: string }> = [];
  l.onDecisionClosed((e) => seen.push({ id: e.id, status: e.status, via: e.via }));
  const a = ask(l); l.claimDecision(a, "x", { via: "web" });
  const b = ask(l); l.resolveDecision(b, "x");
  const c = ask(l); l.dismissDecision(c, { via: "telegram" });
  const d = ask(l); l.supersedeDecision(d, "r");
  const e = ask(l); l.expireDecision(e, "r");
  l.claimDecision(e, "late", { via: "web" }, { from: ["open", "expired"] });
  l.claimDecision(e, "again", { via: "web" }, { from: ["open", "expired"] });
  expect(seen).toHaveLength(6);
  expect(seen[0]).toEqual({ id: a, status: "answered", via: "web" });
  expect(seen[2]).toEqual({ id: c, status: "dismissed", via: "telegram" });
  expect(seen[4]).toEqual({ id: e, status: "expired", via: "engine" });
  expect(seen[5]).toEqual({ id: e, status: "answered", via: "web" });
});

test("lastAppliedCardAction is the newest applied row of a subject; busy, already and refused rows do not count", () => {
  const l = openLedger(":memory:");
  const base = { subject: "decision:a", action: "answer", via: "web" as const, at: 1 };
  l.recordCardAction({ ...base, outcome: "applied", code: "ok" });
  const second = l.recordCardAction({ ...base, outcome: "applied", code: "ok", at: 2, operatorId: 4 });
  l.recordCardAction({ ...base, outcome: "already", code: "already", at: 3 });
  l.recordCardAction({ ...base, outcome: "busy", code: "busy", at: 4 });
  l.recordCardAction({ ...base, outcome: "refused", code: "forbidden", at: 5 });
  l.recordCardAction({ ...base, subject: "decision:b", outcome: "applied", code: "ok", at: 6 });
  expect(l.lastAppliedCardAction("decision:a")).toMatchObject({ id: second, at: 2, operatorId: 4 });
  expect(l.lastAppliedCardAction("none")).toBeUndefined();
});

test("the journal prune drops rows older than the cut", () => {
  const l = openLedger(":memory:");
  const r = { subject: "s", action: "a", outcome: "applied", code: "ok", via: "web" as const };
  l.recordCardAction({ ...r, at: 10 });
  l.recordCardAction({ ...r, at: 100 });
  expect(l.pruneCardActions(50)).toBe(1);
  expect(l.lastAppliedCardAction("s")?.at).toBe(100);
});

test("cardPostsFor is newest first and capped; cardPostRows keeps row order; settle marks one subject; prune drops old rows", () => {
  const l = openLedger(":memory:");
  l.recordCardPosts({ chatId: 1, messageId: 10, kind: "attention_list", at: 100, rows: [{ subject: "a", actions: ["ok"] }, { subject: "b", actions: ["x", "y"] }] });
  l.recordCardPosts({ chatId: 1, messageId: 11, kind: "digest", at: 200, rows: [{ subject: "a", actions: ["ok"] }] });
  l.recordCardPosts({ chatId: 1, messageId: 12, kind: "inbox_view", at: 300, rows: [{ subject: "a", actions: [] }] });
  expect(l.cardPostsFor("a", 2).map((p) => p.messageId)).toEqual([12, 11]);
  const rows = l.cardPostRows(1, 10);
  expect(rows.map((r) => [r.row, r.subject, r.actions])).toEqual([[0, "a", ["ok"]], [1, "b", ["x", "y"]]]);
  l.settleCardPost(1, 10, "b", 500);
  const after = l.cardPostRows(1, 10);
  expect(after[0]!.settledAt).toBeUndefined();
  expect(after[1]!.settledAt).toBe(500);
  expect(l.pruneCardPosts(250)).toBe(3);
  expect(l.cardPostRows(1, 12)).toHaveLength(1);
});

test("openEscalationForSession finds the open row of that session that has no order", () => {
  const l = openLedger(":memory:");
  ask(l, { sessionId: "s1", orderId: "o1" });
  expect(l.openEscalationForSession("s1")).toBeUndefined();
  const id = ask(l, { sessionId: "s1" });
  expect(l.openEscalationForSession("s1")?.id).toBe(id);
  expect(l.openEscalationForSession("s2")).toBeUndefined();
  l.resolveDecision(id, "ok");
  expect(l.openEscalationForSession("s1")).toBeUndefined();
});

test("the migration adds the two columns and two tables once; a ledger one version older upgrades in place", () => {
  expect(MIGRATIONS.find((m) => m.version === N)).toMatchObject({ version: N, name: "card actions" });
  const db = new Database(":memory:");
  migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((m) => m.version < N) });
  const cols = () => (db.query("PRAGMA table_info(decisions)").all() as Array<{ name: string }>).map((c) => c.name);
  expect(cols()).not.toContain("answered_via");
  expect(migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((m) => m.version <= N) })).toMatchObject({ from: N - 1, to: N });
  expect(cols()).toEqual(expect.arrayContaining(["answered_via", "answered_by"]));
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name);
  expect(tables).toEqual(expect.arrayContaining(["card_actions", "card_posts"]));
  expect(migrate(db, { path: ":memory:", migrations: MIGRATIONS.filter((m) => m.version <= N) })).toMatchObject({ from: N, to: N });
});

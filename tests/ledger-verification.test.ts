import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, MIGRATIONS } from "../src/engine/ledger-migrations";
import { openLedger, type Ledger } from "../src/engine/ledger";
import type { Claim, Verification } from "../src/engine/verdict";

const tok = (n: number) => ({ input: n, output: n, cacheRead: 0, cacheCreation: 0 });
const mem = (): Ledger => openLedger(":memory:");
const order = (led: Ledger, id = "o1", folder = "/f") =>
  led.recordOrder({ id, source: "neo", folder, task: "t", chatId: -2, createdAt: 1 });
const claim = (status: Claim["status"] = "ready"): Claim => ({
  status, summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [],
});
const ver = (over: Partial<Verification> = {}): Verification & { folder: string; project: string; todoId?: number } => ({
  orderId: "o1", folder: "/f", project: "p", trigger: "settle", workKind: "feature", required: ["checks"],
  headSha: "h1", envId: "e1", result: "pass", reason: "ok",
  evidence: [{ kind: "check", name: "unit", source: "engine", ok: true, excerpt: "output" }],
  findings: [], startedAt: 10, endedAt: 20, ...over,
});

test("migration 19 upgrades a v18 ledger and keeps its rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-v19-"));
  const path = join(dir, "ledger.db");
  const v18 = new Database(path);
  migrate(v18, { path, migrations: MIGRATIONS.filter((x) => x.version <= 18) });
  v18.run(`INSERT INTO project_todos (project, folder, brief, work_class, created_by, created_at, status, position) VALUES ('p', '/f', 'b', 'interactive', 'operator', 1, 'queued', 1)`);
  v18.run(`INSERT INTO orders (id, source, folder, task, chat_id, created_at) VALUES ('o1', 'neo', '/f', 'x', -2, 1)`);
  v18.run(`INSERT INTO outcomes (order_id, status, summary, at) VALUES ('o1', 'done', 's', 2)`);
  v18.close();
  const db = new Database(path);
  expect(migrate(db, { path, migrations: MIGRATIONS.filter((x) => x.version <= 19) })).toEqual({ from: 18, to: 19, backup: `${path}.bak-v18` });
  expect(db.query(`SELECT todo_id, work_kind, base_sha, policy_hash, verify_mode FROM orders`).get()).toEqual({ todo_id: null, work_kind: null, base_sha: null, policy_hash: null, verify_mode: null });
  expect(db.query(`SELECT status, summary, claim, verdict, tokens FROM outcomes`).get()).toEqual({ status: "done", summary: "s", claim: null, verdict: null, tokens: null });
  expect(db.query(`SELECT work_kind, acceptance, passes FROM project_todos`).get()).toEqual({ work_kind: null, acceptance: null, passes: null });
  expect((db.query(`SELECT count(*) AS n FROM verifications`).get() as { n: number }).n).toBe(0);
  expect((db.query(`SELECT count(*) AS n FROM verify_policies`).get() as { n: number }).n).toBe(0);
  db.close();
  const t = openLedger(path).listTodos({})[0]!;
  expect([t.workKind, t.acceptance, t.passes]).toEqual(["feature", [], {}]);
});

test("setOrderStart / orderFacts round-trip; unset facts read as undefined", () => {
  const led = mem();
  order(led);
  expect(led.orderFacts("o1")).toEqual({});
  led.setOrderStart("o1", { todoId: 5, workKind: "bug", baseSha: "b1", policyHash: "ph", verifyMode: "enforce" });
  const f = led.orderFacts("o1");
  expect(f).toMatchObject({ todoId: 5, workKind: "bug", baseSha: "b1", policyHash: "ph", verifyMode: "enforce" });
  led.setOrderStart("o1", { baseSha: "b2" });
  expect(led.orderFacts("o1")).toMatchObject({ todoId: 5, baseSha: "b2" });
  expect(led.orderFacts("nope")).toEqual({});
});

test("recordOutcome then setOrderEnd keeps both; recordOutcome AFTER setOrderEnd wipes the end facts", () => {
  const led = mem();
  order(led);
  led.recordOutcome("o1", "done", "sum", 5);
  led.setOrderEnd("o1", { claim: claim(), verdict: "ready", verdictReason: "r", headSha: "h", verificationId: 3, tokens: tok(1) });
  expect(led.orderFacts("o1")).toMatchObject({ claim: claim(), verdict: "ready", verdictReason: "r", headSha: "h", verificationId: 3, tokens: tok(1) });
  // Required order is recordOutcome first. The reverse wipes (INSERT OR REPLACE): documented, not supported.
  led.recordOutcome("o1", "done", "sum2", 6);
  expect(led.orderFacts("o1").verdict).toBeUndefined();
});

test("setOrderEnd merges: a later call only changes the fields it gives", () => {
  const led = mem();
  order(led);
  led.recordOutcome("o1", "done", "s", 1);
  led.setOrderEnd("o1", { verdict: "unreported", verdictReason: "r" });
  led.setOrderEnd("o1", { verdict: "ready", verificationId: 9 });
  expect(led.orderFacts("o1")).toMatchObject({ verdict: "ready", verdictReason: "r", verificationId: 9 });
});

test("recordVerification round-trips; byId, forOrder (oldest first)", () => {
  const led = mem();
  order(led);
  const a = led.recordVerification(ver({ todoId: 4 } as never));
  const b = led.recordVerification(ver({ trigger: "reverify", result: "fail", reason: "bad", startedAt: 30, endedAt: 40, tokens: tok(2) }));
  expect(b).toBeGreaterThan(a);
  const got = led.verificationById(a)!;
  expect(got).toMatchObject({ id: a, orderId: "o1", trigger: "settle", workKind: "feature", required: ["checks"], headSha: "h1", envId: "e1", result: "pass", startedAt: 10, endedAt: 20 });
  expect(got.evidence[0]!.excerpt).toBe("output");
  expect(led.verificationById(b)!.tokens).toEqual(tok(2));
  expect(led.verificationsForOrder("o1").map((v) => v.id)).toEqual([a, b]);
  expect(led.verificationsForOrder("zz")).toEqual([]);
  expect(led.verificationById(999)).toBeUndefined();
});

test("latestClaim reads the newest claim_recorded event", () => {
  const led = mem();
  order(led);
  expect(led.latestClaim("o1")).toBeUndefined();
  led.recordEvent("claim_recorded", { orderId: "o1", at: 1, data: claim("blocked") as never });
  led.recordEvent("claim_recorded", { orderId: "o1", at: 2, data: claim("ready") as never });
  led.recordEvent("claim_recorded", { orderId: "o2", at: 3, data: claim("failed") as never });
  expect(led.latestClaim("o1")?.status).toBe("ready");
});

test("policies: savePolicy is insert-or-ignore; acceptedPolicy is the newest accepted", () => {
  const led = mem();
  led.savePolicy("/f", "h1", { a: 1 }, 100);
  led.savePolicy("/f", "h1", { a: 2 }, 200);
  expect(led.policyByHash("/f", "h1")).toMatchObject({ hash: "h1", body: { a: 1 }, createdAt: 100 });
  expect(led.acceptedPolicy("/f")).toBeUndefined();
  led.savePolicy("/f", "h2", { b: 1 }, 300);
  led.savePolicy("/f", "h3", { c: 1 }, 400);
  led.acceptPolicy("/f", "h2", "neo", 500);
  led.acceptPolicy("/f", "h1", "neo", 600);
  led.acceptPolicy("/f", "h3", "neo", 550);
  expect(led.acceptedPolicy("/f")).toMatchObject({ hash: "h1", acceptedBy: "neo", acceptedAt: 600 });
  expect(led.acceptedPolicy("/other")).toBeUndefined();
  expect(led.policyByHash("/f", "zz")).toBeUndefined();
});

test("todo workKind, acceptance and passes round-trip; NULL defaults", () => {
  const led = mem();
  const plain = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator" });
  expect([plain.workKind, plain.acceptance, plain.passes]).toEqual(["feature", [], {}]);
  const items = [{ id: "a1", text: "looks right", kind: "required-human" as const }];
  const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator", workKind: "ui", acceptance: items });
  expect(t.workKind).toBe("ui");
  expect(t.acceptance).toEqual(items);
  led.updateTodo(t.id, { passes: { a1: { by: "operator", at: 9 } } });
  expect(led.todoById(t.id)!.passes).toEqual({ a1: { by: "operator", at: 9 } });
  led.updateTodo(t.id, { status: "awaiting-acceptance" });
  expect(led.listTodos({ statuses: ["awaiting-acceptance"] }).map((x) => x.id)).toEqual([t.id]);
});

test("awaiting-acceptance todos are never pruned", () => {
  const led = mem();
  const t = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator" });
  led.updateTodo(t.id, { status: "awaiting-acceptance" });
  const d = led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "interactive", createdBy: "operator" });
  led.updateTodo(d.id, { status: "done" });
  expect(led.todoById(t.id)).toBeDefined();
});

test("retention: every 50 inserts, excerpts of old verifications are dropped, the rest stays", () => {
  const led = mem();
  order(led);
  led.setVerificationRetention(1);
  const day = 86_400_000;
  const old = led.recordVerification(ver({ endedAt: Date.now() - 5 * day }));
  const fresh = led.recordVerification(ver({ endedAt: Date.now() }));
  for (let i = 0; i < 48; i++) led.recordVerification(ver({ endedAt: Date.now() }));
  // 50th insert triggered the sweep
  const o = led.verificationById(old)!;
  expect(o.evidence[0]!.excerpt).toBeUndefined();
  expect(o.evidence[0]).toMatchObject({ kind: "check", name: "unit", ok: true });
  expect(led.verificationById(fresh)!.evidence[0]!.excerpt).toBe("output");
});

test("verifiedRows returns per-order cohort rows in the window", () => {
  const led = mem();
  order(led, "o1", "/f");
  order(led, "o2", "/g");
  led.recordOutcome("o1", "done", "s", 100);
  led.setOrderStart("o1", { todoId: 7 });
  led.setOrderEnd("o1", { claim: claim("ready"), verdict: "ready", tokens: tok(5) });
  led.recordOutcome("o2", "done", "s", 5000);
  const rows = led.verifiedRows({ since: 0, until: 1000 });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ orderId: "o1", todoId: 7, folder: "/f", verdict: "ready", claimStatus: "ready", tokens: tok(5), createdAt: 1 });
  expect(led.verifiedRows({ since: 0, until: 9000, folder: "/g" }).map((r) => r.orderId)).toEqual(["o2"]);
});

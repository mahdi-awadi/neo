import assert from "node:assert/strict";
import { createCompanion } from "../../../src/engine/companion";
import { createCardActions } from "../../../src/engine/card-actions";
import { openLedger } from "../../../src/engine/ledger";
import { createEscalationDesk } from "../../../src/engine/escalation";
import { createRegistry } from "../../../src/engine/registry";
import { createSessionStore } from "../../../src/engine/web-session";
import { Phone } from "../src/phone.ts";

// Bun only. All requests are in memory, with a fresh disposable ledger for each case.
for (const scenario of ["approve", "revoked", "race", "stale", "offline"]) {
  const now = () => 2_000_000;
  const sessions = createSessionStore({ secret: crypto.randomUUID(), ttlSec: 3600 });
  const cookie = sessions.issue(27, now()/1000);
  const ledger = openLedger(":memory:");
  const desk = createEscalationDesk({ ledger, announce() {}, consoleLive: () => true });
  const cards = createCardActions({ ledger, desk, registry: createRegistry(), answers: { worker: "subscription" }, now });
  const project = { name: "P01", revision: "a".repeat(40), health: "attention" as const, failed: 1, passed: 5, queued: 2, clients: ["web"] };
  const source = { project: "P01", kind: "decision" as const, orderId: "own", question: "Pick a layout", options: ["List", "Grid"] };
  ledger.recordOrder({ id: "own", task: "task", folder: "/tmp/P01", source: "neo", createdAt: 1, chatId: 1 });
  const id = ledger.openDecision(source, now());
  const api = createCompanion({ ledger, cards, admin: { isAdmin: id => id === 27 }, sessions, now,
      projects: () => [{ ...project, folder: "/tmp/P01", decisions: ledger.listOpenDecisions() }] });
  const base = "https://neo.invalid";
  const admin = (op: string, body: object) => api.admin(new Request(base + "/api/companion/" + op, { method: "POST",
      headers: { "content-type": "application/json", "x-neo-csrf": sessions.csrf(cookie) }, body: JSON.stringify(body) }), 27, cookie);
  const { code } = await (await admin("code", { project: project.name })).json() as { code: string };
  const trace: string[] = [];
  let saved: string | null = null;
  const phone = new Phone({
      store: { get: async () => saved, set: async x => { saved=x; }, remove: async () => { saved=null; } },
      async fetch(url, init) {
          const response = await api.device(new Request(url, init));
          trace.push(new URL(url).pathname + " " + response.status);
          return { status: response.status, redirected: false, url, headers: response.headers, text: async () => response.text() };
      }, now, async authenticate() {
          if (scenario === "revoked") assert.equal((await admin("revoke", {})).status, 200);
          if (scenario === "race") ledger.claimDecision(id, "Grid", { via: "web", operatorId: 27 });
          if (scenario === "stale") project.revision = "f".repeat(40);
          if (scenario === "offline") await phone.network(false);
          return true;
      },
  });
  await phone.resume(true);
  await phone.pair(base, code);
  assert.deepEqual(phone.state().inbox?.project, project);
  const row = phone.state().inbox?.decisions[0];
  assert.ok(row);
  await phone.review(row, 0);
  assert.equal(phone.state().review?.answer, "List");
  await phone.confirm();
  await phone.confirm();
  assert.equal(trace.filter(item => item.startsWith("/companion/answer")).length, scenario === "approve" ? 1 : 0);
  assert.equal(ledger.decisionById(id)?.answer, scenario === "approve" ? "List" : scenario === "race" ? "Grid" : undefined);
  if (scenario === "revoked") {
      assert.equal(phone.state().paired, false);
      assert.equal(phone.state().inbox, null);
      assert.equal(saved, null);
  }
  console.log(scenario, "OK", trace.join(" -> "));
}

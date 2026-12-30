import { expect, test } from "bun:test";
import { openInbox } from "../src/engine/inbox";
import { draftInboxReply, sendInboxReply } from "../src/engine/inbox-actions";
import type { SupportIngress, SupportOperator, SupportScope, SupportTriage } from "../src/engine/support-types";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const neo = { role: "operator", id: "operator" } as const satisfies SupportOperator;
const scope = { project: "fixture", folder: "/work/fixture", checkout: "e".repeat(64), customerId: crypto.randomUUID() } satisfies SupportScope;
const email = { channel: "email", from: "sender@example.test", to: "support@example.test", text: "Cannot save boxes", messageId: "<a@example.test>" } as const satisfies SupportIngress;
const triage = {
  kind: "bug", priority: "high", owner: "fixture-owner", impact: "Cannot submit",
  expected: "Two boxes", observed: "One box", steps: "Use the fixture", fixture: "fixture-01", nextAction: "Review reproduction",
} as const satisfies SupportTriage;

test("authenticated deliveries survive restart, conflicting bodies stay attributable, and legacy paths cannot touch managed rows", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "support-intake-")), "inbox.db");
  const inbox = openInbox(path, { supportEnabled: true });
  const intake = inbox.support!;
  const first = intake.ingest("gateway", email);
  expect(first.status).toBe("new");
  expect(intake.ingest("gateway", email)).toEqual({ ...first, status: "replay" });
  intake.assign(neo, first.caseId, 1, scope);
  const conflict = intake.ingest("gateway", { ...email, text: "Cannot save crates" });
  expect(conflict.status).toBe("conflict");
  expect(conflict.caseId).not.toBe(first.caseId);
  expect(intake.get(conflict.caseId)?.scope).toBeNull();
  expect(conflict.requestId).not.toBe(first.requestId);
  expect(intake.ingest("gateway", { ...email, text: "Cannot save crates" })).toEqual(conflict);
  expect(intake.sources(first.caseId).items[0]?.item?.text).toBe("Cannot save boxes");
  expect(intake.sources(conflict.caseId).items[0]).toMatchObject({ conflictOf: first.requestId, item: { text: "Cannot save crates" } });

  const disabled = openInbox(path);
  expect(disabled.support).toBeUndefined();
  expect(disabled.list()).toEqual([]);
  expect(disabled.get(first.requestId)).toBeUndefined();
  expect(() => disabled.record(email)).toThrow("held");
  disabled.setDraft(first.requestId, "Edited");
  disabled.setStatus(first.requestId, "replied");
  disabled.delete(first.requestId);
  expect(await draftInboxReply(disabled, first.requestId, "", {} as never)).toBeUndefined();
  expect(await sendInboxReply(disabled, first.requestId, "attempt", {} as never, (() => {
    throw Error("unexpected gateway call");
  }) as never)).toBe("failed");
  const restored = openInbox(path, { supportEnabled: true }).support!;
  expect(restored.get(first.caseId)).toMatchObject({ requestCount: 1, conflictCount: 1, scope, revision: 3 });
});

test("id-less WhatsApp handoffs remain separate and pagination retains more than one hundred reports", () => {
  const intake = openInbox(":memory:", { supportEnabled: true }).support!;
  const handoff = { channel: "whatsapp", from: "+15555550199", subject: "WhatsApp · Support issue", text: "The box count is wrong" } as const;
  const ids = new Set(Array.from({ length: 106 }, () => intake.ingest("gateway", handoff).caseId));
  const firstPage = intake.list(100);
  expect(firstPage.items.length).toBe(100);
  const next = intake.list(100, firstPage.next!);
  expect(next.next).toBeNull();
  expect(new Set([...firstPage.items, ...next.items].map(c => c.id))).toEqual(ids);
});

test("manual same-customer grouping retains both requests, prioritizes confirmed triage and rejects stale/crossed assignments", () => {
  const intake = openInbox(":memory:", { supportEnabled: true }).support!;
  function assigned(customerId = scope.customerId) {
    const { caseId } = intake.ingest("gateway", { ...email, messageId: "" });
    const assigned = intake.assign(neo, caseId, 1, { ...scope, customerId });
    return intake.triage(neo, caseId, assigned.revision, triage);
  }
  const first = assigned(), same = assigned(), different = assigned(crypto.randomUUID());
  expect(() => intake.group(neo, first.id, first.revision, different.id, different.revision)).toThrow("scope");
  expect(() => intake.group(neo, first.id, 1, same.id, same.revision)).toThrow("stale");
  const grouped = intake.group(neo, first.id, first.revision, same.id, same.revision);
  expect(grouped.requestCount).toBe(2);
  expect(intake.get(same.id)).toBeUndefined();
  expect(intake.sources(first.id).items).toHaveLength(2);
  const untriaged = intake.ingest("gateway", { ...email, messageId: "" });
  expect(intake.list().items.map(c => c.id).at(-1)).toBe(untriaged.caseId);
});

test("adoption waits for an in-flight legacy send across Inbox handles and rejects touched rows", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "support-adopt-")), "inbox.db");
  const legacy = openInbox(path);
  const old = legacy.record(email);
  const untouched = legacy.record({ ...email, messageId: "<b@example.test>" });
  const active = openInbox(path, { supportEnabled: true });
  const pending = Promise.withResolvers<Response>();
  const send = sendInboxReply(legacy, old.id, "fixture reply", { url: "https://gateway.example.test/send", secret: "fixture" },
    Object.assign(() => pending.promise, { preconnect: () => {} }));
  expect(() => active.support.adopt(neo, old.id)).toThrow("busy");
  pending.resolve(new Response(null, { status: 503 }));
  expect(await send).toBe("failed");
  expect(() => active.support.adopt(neo, old.id)).toThrow("held");

  const receipt = active.support.adopt(neo, untouched.id);
  expect(receipt.requestId).toBe(untouched.id);
  expect(active.support.adopt(neo, untouched.id)).toEqual({ ...receipt, status: "replay" });
  expect(legacy.get(untouched.id)).toBeUndefined();
  expect(() => legacy.record({ ...email, messageId: "<b@example.test>" })).toThrow("held");
  active.close();
  legacy.close?.();
});

test("classification is a bounded hint and staff can propose without altering operator decisions", () => {
  const support = openInbox(":memory:", { supportEnabled: true }).support;
  for (const [text, suggestion] of [
    ["لا يعمل زر حفظ الصناديق", "bug"], ["Please add export", "feature"],
    ["الخدمة متوقفة منذ ساعة", "incident"], ["Where is my receipt?", "question"], ["How can I report this crash?", null],
  ] as const) {
    const { caseId } = support.ingest("gateway", { ...email, text, messageId: "" });
    expect(support.get(caseId)?.suggestion).toBe(suggestion);
    expect(support.get(caseId)?.triage).toBeNull();
  }
  const receipt = support.ingest("gateway", { ...email, text: "How do I find my receipt?", messageId: "" });
  const staff = { role: "triager", id: "staff-fixture" } as const;
  const assigned = support.assign(neo, receipt.caseId, 1, scope);
  const question = { ...triage, kind: "question" } as const;
  const proposed = support.mutate(staff, assigned.id, assigned.revision, { action: "propose-triage", triage: question });
  expect(proposed.triageProposal).toMatchObject({ value: question, actorId: staff.id });
  expect(proposed.triage).toBeNull();
  const confirmed = support.triage(neo, receipt.caseId, proposed.revision, question);
  expect(confirmed.triageProposal).toBeNull();
  expect(support.list().items[0]?.triage).toEqual({ kind: "question", priority: question.priority, owner: question.owner });
  const draft = support.mutate(staff, receipt.caseId, confirmed.revision, { action: "propose-draft", requestId: receipt.requestId, body: "Fixture proposed response" });
  const source = support.sources(receipt.caseId).items[0]!;
  expect(source.draftProposal?.value).toBe("Fixture proposed response");
  expect(source.reply).toBeNull();
  expect(() => support.mutate(staff, receipt.caseId, draft.revision, { action: "stage", requestId: receipt.requestId, body: "Unapproved stage" })).toThrow("scope");
  expect(support.audit().actions).toContainEqual({ role: "triager", id: staff.id, action: "propose-draft", count: 1 });
});

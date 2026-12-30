import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openInbox } from "../src/engine/inbox";
import { supportDeliveryIdentity } from "../src/engine/support-intake";
import { report, supportFixture } from "./fixtures/support/workflow";

test("incident grouping requires the same confirmed target in either direction", async () => {
  const f = supportFixture();
  try {
    const customerId = crypto.randomUUID();
    async function prepare(messageId: string, environment?: "dev" | "prod") {
      const { caseId } = await (await f.ingest(messageId)).json();
      const path = "/api/support/cases/" + caseId;
      expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId })).status).toBe(200);
      expect((await f.post(path, { action: "triage", revision: 2, triage: { ...report, kind: "incident", environment } })).status).toBe(200);
      return { path, caseId };
    }
    const dev = await prepare("dev", "dev");
    const prod = await prepare("prod", "prod");
    const unknown = await prepare("unknown");
    const anotherUnknown = await prepare("unknown-again");
    const group = (primary: typeof dev, duplicate: typeof dev) => f.post(primary.path, {
      action: "group", revision: 3, duplicateId: duplicate.caseId, duplicateRevision: 3,
    });
    for (const [a, b] of [[dev, prod], [prod, dev], [dev, unknown], [unknown, dev], [unknown, anotherUnknown]]) {
      expect((await group(a!, b!)).status).toBe(409);
    }
    for (const [item, environment] of [[dev, "dev"], [prod, "prod"], [unknown, undefined]] as const) {
      const detail = await (await f.get(item.path)).json();
      expect(detail.case.revision).toBe(3);
      expect(detail.case.triage.environment).toBe(environment);
      expect(detail.sources.items).toHaveLength(1);
    }
    const duplicate = await prepare("same-target", "dev");
    expect((await group(dev, duplicate)).status).toBe(200);
    expect((await (await f.get(dev.path)).json()).sources.items).toHaveLength(2);
  } finally { f.stop(); }
});

for (const variant of ["new", "historical", "historical changed first", "idless", "other sender"] as const) {
  test("adopted email preserves identity and approval across retries: " + variant, async () => {
    const f = supportFixture();
    try {
      const legacy = openInbox(f.folder("inbox.db"));
      const input = {
        from: "private-contact@example.invalid", to: "team@example.invalid", text: "PRIVATE_CUSTOMER_INSTRUCTIONS",
        messageId: variant === "idless" ? "" : "same-id",
      };
      const row = legacy.record(input);
      legacy.close?.();
      const adopted = await (await f.post("/api/support/adopt", { inboxId: row.id })).json();
      const path = "/api/support/cases/" + adopted.caseId;
      if (variant.startsWith("historical")) {
        // Restore the old storage shape before any gateway retry.
        const db = new Database(f.folder("inbox.db"));
        try {
          db.run("UPDATE support_request SET delivery_key = NULL, legacy_key = ?, digest = ? WHERE id = ?",
            [supportDeliveryIdentity("email", input.from, input.to, input.messageId), "a".repeat(64), row.id]);
        } finally { db.close(); }
      }
      expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: crypto.randomUUID() })).status).toBe(200);
      expect((await f.post(path, { action: "triage", revision: 2, triage: report })).status).toBe(200);
      expect((await f.post(path, { action: "accept", revision: 3, answer: "Fixture answer" })).status).toBe(200);
      expect((await f.post(path, { action: "stage", revision: 4, requestId: row.id, body: "Fixture answer" })).status).toBe(200);
      const old = await (await f.get(path)).json();
      const { version, digest } = old.sources.items[0].reply;
      expect((await f.post(path, { action: "approve", revision: 5, requestId: row.id, version, digest,
        acceptanceDigest: old.case.acceptance.digest })).status).toBe(200);
      const send = (payload: typeof input) => f.post("/inbox", payload, { authorization: "Bearer inbox-fixture" });
      const stable = variant !== "idless" && variant !== "other sender";
      if (stable && variant !== "historical changed first") {
        expect(await (await send(input)).json()).toMatchObject({ status: "replay", id: row.id, caseId: adopted.caseId });
        const unchanged = await (await f.get(path)).json();
        expect(unchanged.case.revision).toBe(6);
        expect(unchanged.sources.items[0].reply.approval).toBeDefined();
        expect(f.inbox.support.audit().cases).toBe(1);
      }
      const payload = stable ? { ...input, text: "Changed content" } :
        variant === "other sender" ? { ...input, from: "other@example.invalid" } : input;
      const response = await send(payload);
      const incoming = await response.json();
      expect(response.status).toBe(stable ? 409 : 200);
      expect(incoming.status).toBe(stable ? "conflict" : "new");
      expect(incoming.caseId).not.toBe(adopted.caseId);
      const conflict = await (await f.get("/api/support/cases/" + incoming.caseId)).json();
      expect(conflict.case.scope).toBeNull();
      const current = await (await f.get(path)).json();
      expect(!!current.sources.items[0].reply.approval).toBe(!stable);
      expect(current.case.revision).toBe(stable ? 7 : 6);
      if (stable) {
        expect(conflict.sources.items[0].conflictOf).toBe(row.id);
        expect(await (await send(payload)).json()).toEqual(incoming);
        expect(await (await send(input)).json()).toMatchObject({ status: "replay", id: row.id, caseId: adopted.caseId });
        expect((await (await f.get(path)).json()).case.revision).toBe(7);
      }
      expect(f.inbox.support.audit().cases).toBe(2);
      expect(f.workerStarts()).toBe(0);
    } finally { f.stop(); }
  });
}

test("competing historical adoptions hold the delivery without selecting a case", async () => {
  const f = supportFixture();
  try {
    const input = {
      from: "private-contact@example.invalid", to: "team@example.invalid", text: "PRIVATE_CUSTOMER_INSTRUCTIONS",
    };
    const legacy = openInbox(f.folder("inbox.db"));
    const rows = ["same-id", "other-id"].map(messageId => legacy.record({ ...input, messageId }));
    legacy.close?.();
    for (const row of rows) expect((await f.post("/api/support/adopt", { inboxId: row.id })).status).toBe(200);
    const db = new Database(f.folder("inbox.db"));
    try {
      const key = supportDeliveryIdentity("email", input.from, input.to, "same-id");
      for (const row of rows) {
        db.run("UPDATE inbox SET message_id = ? WHERE id = ?", ["same-id", row.id]);
        db.run("UPDATE support_request SET delivery_key = NULL, legacy_key = ? WHERE id = ?", [key, row.id]);
      }
    } finally { db.close(); }
    const result = await f.ingest("same-id");
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ ok: false, code: "held" });
    expect(f.inbox.support.audit().cases).toBe(2);
  } finally { f.stop(); }
});

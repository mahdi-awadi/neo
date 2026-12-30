import type { Database } from "bun:sqlite";
import { z } from "zod";
import { SupportError } from "./support-errors";
import { prepareSupportIngress, supportDeliveryDigest, supportDeliveryIdentity } from "./support-intake";
import { prepareSupportMedia, SUPPORT_MEDIA_BYTES, SUPPORT_MEDIA_COUNT, supportHash } from "./support-media";
import { decodePrivate, sameSupportScope, supportDigest, supportId, supportReads, supportScope, type RequestRow } from "./support-read";
import { suggestSupportKind, supportEnvironment, supportTriage } from "./support-triage";
import type { SupportActor, SupportCase, SupportChannel, SupportIssueRef, SupportLink, SupportMutation, SupportReceipt, SupportScope,
  SupportStore } from "./support-types";
import type { InboxItem } from "./inbox";

export const issueImport = Symbol("private support issue import");
export const supportIssueRef = z.strictObject({
  account: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(256),
  number: z.number().int().positive(),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  pin: supportDigest, digest: supportDigest, observedAt: z.number().int().nonnegative(),
});
type AuditAction = SupportMutation["action"] | "intake" | "conflict" | "adopt" | "assign" | "triage" | "group" | "attach" | "issue";
type LegacyRow = { status: string; draft: string; draft_version: number; legacy_send_pending: number; legacy_touched: number;
  id: string; channel: string; from_addr: string; from_name: string; to_addr: string; subject: string; body_text: string;
  body_html: string; message_id: string; received_at: number };
function legacyDelivery(row: LegacyRow, channel: "email" | "whatsapp") {
  const item = { channel, from: row.from_addr.trim(), fromName: row.from_name, to: row.to_addr.trim(),
    subject: row.subject, text: row.body_text, html: row.body_html, messageId: row.message_id.trim() };
  return { key: supportDeliveryIdentity(channel, item.from, item.to, item.messageId), digest: supportDeliveryDigest(item) };
}
const gateway = { role: "gateway", id: "gateway" } as const;
const safeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const validated = schema.safeParse(value);
  if (!validated.success) throw new SupportError("invalid");
  return validated.data;
};
const mutationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("link"), link: z.strictObject({
    taskId: safeId, criteriaDigest: supportDigest, owner: z.string().trim().min(1).max(160),
    priority: z.enum(["high", "normal", "low"]), workKind: safeId,
    taskDigest: supportDigest.optional(), linkedAt: z.int().positive().optional(), environment: supportEnvironment.optional(),
    plan: z.strictObject({ id: z.int().positive(), version: z.int().nonnegative(), sha256: supportDigest }).optional(),
  }) }),
  z.strictObject({ action: z.literal("accept"), acceptance: z.strictObject({
    kind: z.enum(["engineering", "question", "recovery"]), digest: supportDigest,
    answer: z.string().trim().min(1).max(16_384).optional(),
  }) }),
  z.strictObject({ action: z.literal("stage"), requestId: supportId, body: z.string().trim().min(1).max(16_384) }),
  z.strictObject({ action: z.literal("propose-draft"), requestId: supportId, body: z.string().trim().min(1).max(16_384) }),
  z.strictObject({ action: z.literal("propose-triage"), triage: supportTriage }),
  z.strictObject({ action: z.literal("approve"), requestId: supportId, version: z.number().int().positive(),
    digest: supportDigest, acceptanceDigest: supportDigest }),
  z.strictObject({ action: z.literal("reopen"), unlink: z.literal(true).optional() }),
]);

/** Link timestamps record when each case adopted the task. Grouping keeps the primary case's timestamp. */
function sameEngineeringLink(current: SupportLink | null, duplicate: SupportLink) {
  if (!current) return false;
  const fields = ["taskId", "criteriaDigest", "owner", "priority", "workKind", "taskDigest", "environment"] as const;
  return fields.every(field => current[field] === duplicate[field]) &&
    current.plan?.id === duplicate.plan?.id &&
    current.plan?.version === duplicate.plan?.version &&
    current.plan?.sha256 === duplicate.plan?.sha256;
}

type PrivateSupportStore = SupportStore & {
  [issueImport](scope: SupportScope, reference: SupportIssueRef): SupportReceipt;
};

export function openSupportStore(db: Database, writeInbox: (input: Partial<InboxItem> & { from: string }, now: number) => InboxItem): PrivateSupportStore {
  const reads = supportReads(db);
  const request = db.query<RequestRow, [string, string]>("SELECT * FROM support_request WHERE id = ? AND case_id = ?");
  const legacyInboxRow = db.query<LegacyRow, [string]>("SELECT * FROM inbox WHERE id = ?");
  const findLegacyKey = db.query<RequestRow, [string]>(
    "SELECT * FROM support_request WHERE legacy_key = ? AND delivery_key IS NULL LIMIT 2");
  const findAdopted = db.query<RequestRow, [string]>("SELECT * FROM support_request WHERE inbox_id = ?");
  const findDelivery = db.query<RequestRow, [string, string]>("SELECT * FROM support_request WHERE delivery_key = ? AND digest = ?");
  const findOriginal = db.query<RequestRow, [string]>("SELECT * FROM support_request WHERE delivery_key = ? AND conflict_of IS NULL");

  function audit(actor: SupportActor, action: AuditAction, id: string, revision: number, at: number) {
    parse(safeId, actor.id);
    db.run("INSERT INTO support_audit_event(at, case_id, revision, role, actor_id, action) VALUES (?, ?, ?, ?, ?, ?)",
      [at, id, revision, actor.role, actor.id, action]);
    db.run(`INSERT INTO support_audit_count(role, actor_id, action, total) VALUES (?, ?, ?, 1)
      ON CONFLICT(role, actor_id, action) DO UPDATE SET total = total + 1`, [actor.role, actor.id, action]);
  }
  function requireOperator(actor: SupportActor) {
    if (actor.role !== "operator") throw new SupportError("scope");
  }
  function current(id: string, revision: number) {
    const record = reads.get(id);
    if (!record) throw new SupportError("not-found");
    if (record.revision !== revision) throw new SupportError("stale");
    return record;
  }
  function advance(record: SupportCase, at: number, actor: SupportActor, action: AuditAction) {
    const result = db.run("UPDATE support_case SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? AND merged_into IS NULL",
      [at, record.id, record.revision]);
    if (result.changes !== 1) throw new SupportError("stale");
    audit(actor, action, record.id, record.revision + 1, at);
    return reads.get(record.id)!;
  }
  function reopen(id: string) {
    db.run("UPDATE support_case SET acceptance = NULL WHERE id = ?", [id]);
    db.run("UPDATE support_reply SET approval = NULL WHERE request_id IN (SELECT id FROM support_request WHERE case_id = ?)", [id]);
  }
  function appendMedia(requestId: string, media: ReturnType<typeof prepareSupportMedia>) {
    for (const entry of media) {
      db.run("INSERT INTO support_media(id, request_id, mime, size, digest, bytes) VALUES (?, ?, ?, ?, ?, ?)",
        [entry.id, requestId, entry.mime, entry.size, entry.digest, entry.bytes]);
    }
  }
  function addCase(at: number, suggestion: SupportCase["suggestion"], scope?: SupportScope) {
    const id = crypto.randomUUID();
    db.run("INSERT INTO support_case(id, created_at, updated_at, suggestion, scope) VALUES (?, ?, ?, ?, ?)",
      [id, at, at, suggestion, scope ? JSON.stringify(scope) : null]);
    return id;
  }
  function addRequest(id: string, caseId: string, channel: SupportChannel, at: number, digest: string,
    key: string | null, inboxId: string | null, options: { conflictOf?: string; issue?: SupportIssueRef } = {}) {
    db.run(`INSERT INTO support_request(id, case_id, inbox_id, channel, received_at, delivery_key, digest, conflict_of, issue)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, caseId, inboxId, channel, at, key, digest, options.conflictOf ?? null,
      options.issue ? JSON.stringify(options.issue) : null]);
  }
  // Older adoptions stored a lookup key without the canonical delivery receipt.
  // Upgrade on the first matching gateway delivery and preserve all case state.
  function reconcileAdoptedDelivery(key: string) {
    const adopted = findLegacyKey.all(key);
    if (!adopted.length) return;
    if (adopted.length !== 1 || findOriginal.get(key)) throw new SupportError("held");
    const previous = adopted[0]!;
    const row = previous.inbox_id && legacyInboxRow.get(previous.inbox_id);
    if (!row || row.channel !== previous.channel || (row.channel !== "email" && row.channel !== "whatsapp"))
      throw new SupportError("held");
    const canonical = legacyDelivery(row, row.channel);
    if (canonical.key !== key) throw new SupportError("held");
    db.run("UPDATE support_request SET delivery_key = ?, digest = ? WHERE id = ?", [key, canonical.digest, previous.id]);
  }

  function replay(row: RequestRow): SupportReceipt {
    return { status: row.conflict_of ? "conflict" : "replay", requestId: row.id, caseId: row.case_id };
  }

  return {
    ...reads,
    ingest(route, incoming) {
      if (route !== "gateway") throw new SupportError("scope");
      const { item, key, digest, attachments } = prepareSupportIngress(incoming);
      return db.transaction((): SupportReceipt => {
        if (key) reconcileAdoptedDelivery(key);
        const previous = key ? findDelivery.get(key, digest) : null;
        if (previous) return replay(previous);
        const original = key ? findOriginal.get(key) : null;
        const now = Date.now();
        const saved = writeInbox(item, now);
        const active = original ? reads.get(original.case_id) : undefined;
        if (original && !active) throw new SupportError("held");
        // A data conflict must never inherit an assigned customer's access scope.
        const caseId = addCase(now, suggestSupportKind(item.subject, item.text));
        addRequest(saved.id, caseId, item.channel, now, digest, key, saved.id, { conflictOf: original?.id });
        appendMedia(saved.id, attachments);
        if (active) {
          db.run("UPDATE support_case SET conflict_count = conflict_count + 1 WHERE id IN (?, ?)", [active.id, caseId]);
          reopen(active.id);
          advance(active, now, gateway, "conflict");
        }
        audit(gateway, active ? "conflict" : "intake", caseId, 1, now);
        return { status: active ? "conflict" : "new", requestId: saved.id, caseId };
      }).immediate();
    },
    adopt(actor, inboxId) {
      requireOperator(actor);
      return db.transaction((): SupportReceipt => {
        const previous = findAdopted.get(inboxId);
        if (previous) return replay(previous);
        const row = legacyInboxRow.get(inboxId);
        if (!row) throw new SupportError("not-found");
        if (row.legacy_send_pending || row.status === "with-agent") throw new SupportError("busy");
        if (row.status !== "new" || row.draft || row.draft_version || row.legacy_touched) throw new SupportError("held");
        const channel = parse(z.enum(["email", "whatsapp"]), row.channel);
        const { key, digest } = legacyDelivery(row, channel);
        if (key && (findOriginal.get(key) || findLegacyKey.get(key))) throw new SupportError("held");
        const now = Date.now();
        const caseId = addCase(row.received_at, suggestSupportKind(row.subject, row.body_text));
        db.run("UPDATE support_case SET updated_at = ? WHERE id = ?", [now, caseId]);
        const requestId = supportId.safeParse(row.id).success ? row.id : crypto.randomUUID();
        addRequest(requestId, caseId, channel, row.received_at, digest, key, row.id);
        audit(actor, "adopt", caseId, 1, now);
        return { status: "new", requestId, caseId };
      }).immediate();
    },
    [issueImport](unvalidatedScope, unvalidatedReference) {
      const scope = parse(supportScope, unvalidatedScope);
      const ref = parse(supportIssueRef, unvalidatedReference);
      if (scope.customerId !== null) throw new SupportError("scope");
      const key = supportHash(JSON.stringify(["issue", scope, ref.account.toLowerCase(), ref.repository.toLowerCase(), ref.number]));
      return db.transaction((): SupportReceipt => {
        const previous = findOriginal.get(key);
        if (previous) return replay(previous);
        const now = Date.now();
        const caseId = addCase(now, null, scope);
        const id = crypto.randomUUID();
        addRequest(id, caseId, "github", now, ref.digest, key, null, { issue: ref });
        audit({ role: "operator", id: "operator-cli" }, "issue", caseId, 1, now);
        return { status: "new", caseId, requestId: id };
      }).immediate();
    },
    assign(actor, id, revision, proposed) {
      requireOperator(actor);
      const scope = parse(supportScope, proposed);
      if (scope.customerId === null) throw new SupportError("scope");
      return db.transaction(() => {
        const record = current(id, revision);
        if (record.scope) throw new SupportError("scope");
        db.run("UPDATE support_case SET scope = ? WHERE id = ?", [JSON.stringify(scope), id]);
        return advance(record, Date.now(), actor, "assign");
      }).immediate();
    },
    triage(actor, id, revision, proposed) {
      requireOperator(actor);
      const triage = parse(supportTriage, proposed);
      const rank = { high: 0, normal: 1, low: 2 }[triage.priority];
      return db.transaction(() => {
        const record = current(id, revision);
        if (!record.scope) throw new SupportError("scope");
        if (record.link && (record.triage?.kind !== triage.kind || record.link.owner !== triage.owner ||
          record.link.priority !== triage.priority || record.link.environment !== triage.environment)) throw new SupportError("held");
        db.run("UPDATE support_case SET triage = ?, triage_proposal = NULL, rank = ? WHERE id = ?", [JSON.stringify(triage), rank, id]);
        reopen(id);
        return advance(record, Date.now(), actor, "triage");
      }).immediate();
    },
    group(actor, id, revision, duplicateId, duplicateRevision) {
      requireOperator(actor);
      return db.transaction(() => {
        const record = current(id, revision);
        const duplicate = current(duplicateId, duplicateRevision);
        if (id === duplicateId || !record.scope?.customerId || !sameSupportScope(duplicate.scope, record.scope)) throw new SupportError("scope");
        if (!record.triage || record.triage.kind !== duplicate.triage?.kind ||
          (record.triage.kind === "incident" && (!record.triage.environment ||
            record.triage.environment !== duplicate.triage.environment)) ||
          (duplicate.link && !sameEngineeringLink(record.link, duplicate.link))) throw new SupportError("held");
        const now = Date.now();
        db.run("UPDATE support_request SET case_id = ? WHERE case_id = ?", [id, duplicateId]);
        db.run("UPDATE support_case SET request_count = request_count + ?, conflict_count = conflict_count + ? WHERE id = ?",
          [duplicate.requestCount, duplicate.conflictCount, id]);
        reopen(id);
        advance(duplicate, now, actor, "group");
        db.run("UPDATE support_case SET merged_into = ?, acceptance = NULL WHERE id = ?", [id, duplicateId]);
        return advance(record, now, actor, "group");
      }).immediate();
    },
    attach(actor, id, revision, requestId, media) {
      requireOperator(actor);
      const attachments = prepareSupportMedia(media);
      if (!attachments.length) throw new SupportError("media");
      return db.transaction(() => {
        const record = current(id, revision);
        if (!record.scope) throw new SupportError("scope");
        if (!request.get(requestId, id)) throw new SupportError("not-found");
        const totals = db.query<{ count: number; bytes: number }, [string]>(`SELECT count(*) AS count,
          coalesce(sum(size), 0) AS bytes FROM support_media WHERE request_id = ?`).get(requestId)!;
        if (totals.count + attachments.length > SUPPORT_MEDIA_COUNT ||
          totals.bytes + attachments.reduce((sum, item) => sum + item.size, 0) > SUPPORT_MEDIA_BYTES) throw new SupportError("too-large");
        appendMedia(requestId, attachments);
        reopen(id);
        return advance(record, Date.now(), actor, "attach");
      }).immediate();
    },
    mutate(actor, id, revision, proposed) {
      const change = parse(mutationSchema, proposed);
      const proposal = change.action === "propose-triage" || change.action === "propose-draft";
      if (proposal) {
        if (actor.role !== "triager") throw new SupportError("scope");
      } else requireOperator(actor);
      return db.transaction(() => {
        const record = current(id, revision);
        if (!record.scope) throw new SupportError("scope");
        const at = Date.now();
        if (change.action === "propose-triage") {
          db.run("UPDATE support_case SET triage_proposal = ? WHERE id = ?",
            [JSON.stringify({ value: change.triage, actorId: actor.id, at }), id]);
          return advance(record, at, actor, change.action);
        }
        if (change.action === "propose-draft") {
          if (!request.get(change.requestId, id)?.inbox_id || !record.scope.customerId) throw new SupportError("not-found");
          db.run(`INSERT INTO support_reply_proposal(request_id, proposal) VALUES (?, ?)
            ON CONFLICT(request_id) DO UPDATE SET proposal = excluded.proposal`,
            [change.requestId, JSON.stringify({ value: change.body, actorId: actor.id, at })]);
          return advance(record, at, actor, change.action);
        }
        if (!record.triage) throw new SupportError("scope");
        if (change.action === "stage" || change.action === "approve") {
          changeReply(record, at, actor, change);
        } else {
          if (change.action === "link") {
            if (record.link || record.triage.kind === "question" || change.link.owner !== record.triage.owner ||
              change.link.priority !== record.triage.priority || change.link.environment !== record.triage.environment ||
              (record.triage.kind === "incident" && !change.link.environment)) throw new SupportError("held");
            db.run("UPDATE support_case SET link = ? WHERE id = ?", [JSON.stringify(change.link), id]);
          }
          if (change.action === "reopen" && change.unlink) db.run("UPDATE support_case SET link = NULL WHERE id = ?", [id]);
          reopen(id);
          if (change.action === "accept") {
            const expected = record.triage.kind === "question" ? "question" : record.triage.kind === "incident" ? "recovery" : "engineering";
            if (change.acceptance.kind !== expected || (expected !== "question" && (!record.link || change.acceptance.answer !== undefined))) throw new SupportError("held");
            db.run("UPDATE support_case SET acceptance = ? WHERE id = ?", [JSON.stringify(change.acceptance), id]);
          }
        }
        return advance(record, at, actor, change.action);
      }).immediate();
    },
  };

  function changeReply(record: SupportCase, at: number, actor: SupportActor,
    change: Extract<SupportMutation, { action: "stage" | "approve" }>) {
    const row = request.get(change.requestId, record.id);
    if (!row?.inbox_id || !record.scope?.customerId) throw new SupportError("not-found");
    const reply = db.query<{ version: number; digest: string; approval: string | null }, [string]>(
      "SELECT version, digest, approval FROM support_reply WHERE request_id = ?").get(row.id);
    if (change.action === "stage") {
      const recipient = db.query<{ from_addr: string }, [string]>("SELECT from_addr FROM inbox WHERE id = ?").get(row.inbox_id);
      if (!recipient) throw new SupportError("held");
      const version = (reply?.version ?? 0) + 1;
      const digest = supportHash(JSON.stringify([row.id, row.channel, recipient.from_addr, version, change.body]));
      db.run(`INSERT INTO support_reply(request_id, body, version, digest) VALUES (?, ?, ?, ?)
        ON CONFLICT(request_id) DO UPDATE SET version = excluded.version, body = excluded.body, digest = excluded.digest, approval = NULL`,
        [row.id, change.body, version, digest]);
      db.run("DELETE FROM support_reply_proposal WHERE request_id = ?", [row.id]);
      return;
    }
    const previousApproval = decodePrivate(reply?.approval ?? null);
    if (!reply || previousApproval || record.acceptance?.digest !== change.acceptanceDigest ||
      reply.version !== change.version || reply.digest !== change.digest) throw new SupportError("stale");
    const approval = { acceptanceDigest: change.acceptanceDigest, revision: record.revision + 1, at, actorId: actor.id };
    db.run("UPDATE support_reply SET approval = ? WHERE request_id = ?", [JSON.stringify(approval), row.id]);
  }
}

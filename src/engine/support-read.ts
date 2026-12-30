import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { InboxItem } from "./inbox";
import { SupportError } from "./support-errors";
import type { SupportAcceptance, SupportActor, SupportCase, SupportCaseSummary, SupportChannel, SupportIssueRef, SupportKind,
  SupportLink, SupportMedia, SupportPage, SupportProposal, SupportReply, SupportScope, SupportSource, SupportTriage } from "./support-types";

export const supportId = z.uuidv4();
export const supportDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const supportScope = z.strictObject({
  project: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/),
  folder: z.string().min(2).max(1024).regex(/^\/[^\p{Cc}\p{Cf}]+$/u),
  checkout: supportDigest,
  customerId: supportId.nullable(),
});
export function sameSupportScope(a: SupportScope | null, b: SupportScope) {
  return !!a && a.project === b.project && a.folder === b.folder && a.checkout === b.checkout && a.customerId === b.customerId;
}

export type CaseRow = {
  id: string; revision: number; created_at: number; updated_at: number; rank: number;
  scope: string | null; suggestion: SupportKind | null; triage: string | null; triage_proposal: string | null;
  link: string | null; acceptance: string | null; request_count: number; conflict_count: number;
};
export type RequestRow = {
  id: string; case_id: string; inbox_id: string | null; channel: SupportChannel;
  received_at: number; issue: string | null; conflict_of: string | null; digest: string;
};
type ReplyRow = { request_id: string; body: string; version: number; digest: string; approval: string | null };
type InboxProjection = { from_addr: string; from_name: string; to_addr: string; subject: string; body_text: string; message_id: string };

export const decodePrivate = <T>(stored: string | null): T | null => stored === null ? null : JSON.parse(stored) as T;

export function projectSupportCase(row: CaseRow): SupportCase {
  return {
    id: row.id, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
    scope: decodePrivate<SupportScope>(row.scope), suggestion: row.suggestion,
    triage: decodePrivate<SupportTriage>(row.triage), triageProposal: decodePrivate<SupportProposal<SupportTriage>>(row.triage_proposal),
    link: decodePrivate<SupportLink>(row.link),
    acceptance: decodePrivate<SupportAcceptance>(row.acceptance), requestCount: row.request_count,
    conflictCount: row.conflict_count,
  };
}

const cursorType = z.tuple([z.number().int().min(0).max(3), z.number().int().nonnegative(), supportId]);
function paging(limit: number, cursor?: string) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new SupportError("invalid");
  if (cursor === undefined) return { limit, after: [-1, 0, ""] as const };
  if (cursor.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new SupportError("invalid");
  try {
    return { limit, after: cursorType.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))) };
  } catch { throw new SupportError("invalid"); }
}
function paginate<T, R>(rows: T[], limit: number, position: (r: T) => readonly [number, number, string], convert: (r: T) => R): SupportPage<R> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { items: page.map(convert), next: rows.length > limit && last ? Buffer.from(JSON.stringify(position(last))).toString("base64url") : null };
}

export function supportReads(db: Database) {
  const caseRow = db.query<CaseRow, [string]>("SELECT * FROM support_case WHERE id = ? AND merged_into IS NULL");
  const inbox = db.query<InboxProjection, [string]>("SELECT from_addr, from_name, to_addr, subject, body_text, message_id FROM inbox WHERE id = ?");
  const media = db.query<SupportMedia, [string]>("SELECT id, mime, size, digest FROM support_media WHERE request_id = ? ORDER BY rowid");
  const replies = db.query<ReplyRow, [string]>("SELECT * FROM support_reply WHERE request_id = ?");
  const proposals = db.query<{ proposal: string }, [string]>("SELECT proposal FROM support_reply_proposal WHERE request_id = ?");

  function source(row: RequestRow): SupportSource {
    const raw = row.inbox_id ? inbox.get(row.inbox_id) : null;
    const item: InboxItem | null = raw ? {
      id: row.inbox_id!, channel: row.channel, receivedAt: row.received_at,
      from: raw.from_addr, fromName: raw.from_name, to: raw.to_addr, subject: raw.subject,
      text: raw.body_text, messageId: raw.message_id, html: "", status: "new", draft: "", draftVersion: 0,
    } : null;
    const saved = replies.get(row.id);
    const reply: SupportReply | null = saved ? {
      requestId: row.id, body: saved.body, version: saved.version, digest: saved.digest,
      approval: decodePrivate<NonNullable<SupportReply["approval"]>>(saved.approval) ?? undefined,
    } : null;
    return {
      id: row.id, channel: row.channel, receivedAt: row.received_at, item, conflictOf: row.conflict_of,
      issue: decodePrivate<SupportIssueRef>(row.issue), media: media.all(row.id), reply,
      draftProposal: decodePrivate<SupportProposal<string>>(proposals.get(row.id)?.proposal ?? null),
    };
  }
  return {
    get(id: string) {
      const row = caseRow.get(id);
      return row ? projectSupportCase(row) : undefined;
    },
    list(limit = 50, cursor?: string) {
      const { after } = paging(limit, cursor);
      const rows = db.query<CaseRow, [number, number, string, number]>(`SELECT * FROM support_case
        WHERE merged_into IS NULL AND (rank, created_at, id) > (?, ?, ?) ORDER BY rank, created_at, id LIMIT ?`)
        .all(after[0], after[1], after[2], limit + 1);
      return paginate(rows, limit, row => [row.rank, row.created_at, row.id], (row): SupportCaseSummary => {
        const { triage, triageProposal: _, acceptance: _acceptance, ...record } = projectSupportCase(row);
        return { ...record, triage: triage ? { kind: triage.kind, priority: triage.priority, owner: triage.owner } : null };
      });
    },
    sources(id: string, limit = 20, cursor?: string) {
      const { after } = paging(limit, cursor);
      const rows = db.query<RequestRow, [string, number, string, number]>(`SELECT * FROM support_request
        WHERE case_id = ? AND (received_at, id) > (?, ?) ORDER BY received_at, id LIMIT ?`)
        .all(id, after[1], after[2], limit + 1);
      return paginate(rows, limit, row => [0, row.received_at, row.id], source);
    },
    media(id: string, scope: SupportScope, mediaId: string) {
      const row = caseRow.get(id);
      if (!row || !sameSupportScope(decodePrivate<SupportScope>(row.scope), scope)) return;
      return db.query<{ bytes: Uint8Array }, [string, string]>(`SELECT m.bytes FROM support_media AS m
        JOIN support_request AS r ON m.request_id = r.id WHERE m.id = ? AND r.case_id = ?`).get(mediaId, id)?.bytes;
    },
    audit() {
      const totals = db.query<{ cases: number; unassigned: number; untriaged: number; conflicts: number; oldestAt: number | null; awaitingAcceptance: number }, []>(
        `SELECT count(*) AS cases, coalesce(sum(scope IS NULL), 0) AS unassigned,
        coalesce(sum(triage IS NULL), 0) AS untriaged, coalesce(sum(triage IS NOT NULL AND acceptance IS NULL), 0) AS awaitingAcceptance,
        (SELECT count(*) FROM support_request WHERE conflict_of IS NOT NULL) AS conflicts,
        min(CASE WHEN acceptance IS NULL THEN created_at END) AS oldestAt FROM support_case WHERE merged_into IS NULL`).get()!;
      const { pendingReplies, stagedAwaitingApproval } = db.query<{ pendingReplies: number; stagedAwaitingApproval: number }, []>(`SELECT count(*) AS pendingReplies, coalesce(sum(p.request_id IS NOT NULL), 0) AS stagedAwaitingApproval FROM support_request AS r
        JOIN support_case AS c ON c.id = r.case_id LEFT JOIN support_reply AS p ON p.request_id = r.id
        WHERE c.acceptance IS NOT NULL AND r.inbox_id IS NOT NULL AND p.approval IS NULL`).get()!;
      const actions = db.query<{ role: SupportActor["role"]; id: string; action: string; count: number }, []>(
        `SELECT role, actor_id AS id, action, total AS count FROM support_audit_count
        ORDER BY total DESC, role, actor_id, action LIMIT 100`).all();
      return { ...totals, pendingReplies, stagedAwaitingApproval, actions };
    },
  };
}

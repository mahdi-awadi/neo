// The customer inbox — plain data, NO AI. Inbound customer messages (email now, other channels
// later) are stored here and shown in the web dashboard for the operator to review. Receiving,
// storing, and displaying a message never involves Claude or Gemini; the agent is invoked only
// when the operator explicitly sends an item to it. Backed by bun:sqlite, like the ledger.
import { openSqlite } from "./sqlite";
import { SupportError } from "./support-errors";
import { supportDeliveryIdentity } from "./support-intake";
import { createSupportSchema } from "./support-schema";
import { openSupportStore } from "./support-store";
import type { SupportStore } from "./support-types";

export type InboxStatus = "new" | "with-agent" | "drafted" | "replied";

/** A received customer message (channel-agnostic; email fills these in). */
export interface InboxInput {
  channel?: string; // "email" (default), later "whatsapp" | "web" | ...
  from: string;
  fromName?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  messageId?: string;
}

export interface InboxItem extends Required<Omit<InboxInput, "channel">> {
  id: string;
  channel: string;
  receivedAt: number;
  status: InboxStatus;
  draft: string; // the agent's draft reply (empty until drafted)
  /** Bumped by every `setDraft`. A send names the version the operator approved, so an edit made
   *  meanwhile — or a repeat send of a version already sent — is refused (send idempotency key). */
  draftVersion: number;
}

export interface Inbox {
  support?: SupportStore;
  close?(): void;
  /** Claim legacy actions atomically so concurrent support adoption cannot race them. */
  claimDraft?(id: string, version: number, status: InboxStatus): boolean;
  claimSend?(id: string, version: number, status: InboxStatus): boolean;
  finishSend?(id: string, sent: boolean): void;
  /** Store a received message (status "new"). Pure data — no AI. */
  record(input: InboxInput, now?: number): InboxItem;
  /** Newest-first list for the dashboard. */
  list(limit?: number): InboxItem[];
  get(id: string): InboxItem | undefined;
  /** Update status (e.g. "with-agent" while drafting, "replied" after the operator sends). */
  setStatus(id: string, status: InboxStatus): void;
  /** Store the agent's draft reply, bump its `draftVersion`, and mark the item "drafted" (awaiting
   *  operator approval). */
  setDraft(id: string, draft: string): void;
  /** Permanently remove an item (operator dismisses a customer message). No-op if unknown. */
  delete(id: string): void;
}

type Row = {
  id: string;
  channel: string;
  from_addr: string;
  from_name: string;
  to_addr: string;
  subject: string;
  body_text: string;
  body_html: string;
  message_id: string;
  received_at: number;
  status: string;
  draft: string;
  draft_version: number;
};

function rowToItem(r: Row): InboxItem {
  return {
    id: r.id,
    channel: r.channel,
    from: r.from_addr,
    fromName: r.from_name,
    to: r.to_addr,
    subject: r.subject,
    text: r.body_text,
    html: r.body_html,
    messageId: r.message_id,
    receivedAt: r.received_at,
    status: r.status as InboxStatus,
    draft: r.draft,
    draftVersion: r.draft_version ?? 0,
  };
}

type InboxOptions = { busyTimeoutMs?: number; supportEnabled?: boolean };

export function openInbox(path: string, opts: InboxOptions & { supportEnabled: true }): Inbox & { support: ReturnType<typeof openSupportStore>; close(): void };
export function openInbox(path: string, opts?: InboxOptions): Inbox;
export function openInbox(path: string, opts: InboxOptions = {}): Inbox {
  const db = openSqlite(path, { ...opts, privateFile: true });
  db.run("PRAGMA foreign_keys = ON");
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS inbox (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL DEFAULT 'email',
      from_addr TEXT NOT NULL,
      from_name TEXT NOT NULL DEFAULT '',
      to_addr TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      body_html TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      received_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      draft TEXT NOT NULL DEFAULT '',
      draft_version INTEGER NOT NULL DEFAULT 0,
      legacy_send_pending INTEGER NOT NULL DEFAULT 0,
      legacy_touched INTEGER NOT NULL DEFAULT 0
    )`);
    const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(inbox)").all().map(row => row.name));
    for (const column of ["draft_version", "legacy_send_pending", "legacy_touched"]) {
      if (!cols.has(column)) db.run(`ALTER TABLE inbox ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
    createSupportSchema(db);
  }).immediate();
  // This guard is unconditional, including across restart or with support disabled.
  const legacy = "NOT EXISTS (SELECT 1 FROM support_request WHERE inbox_id = inbox.id)";

  function writeInbox(input: InboxInput, now: number): InboxItem {
    const item: InboxItem = {
      id: crypto.randomUUID(),
      channel: input.channel ?? "email",
      from: input.from,
      fromName: input.fromName ?? "",
      to: input.to ?? "",
      subject: input.subject ?? "",
      text: input.text ?? "",
      html: input.html ?? "",
      messageId: input.messageId ?? "",
      receivedAt: now,
      status: "new",
      draft: "",
      draftVersion: 0,
    };
    db.run(`INSERT INTO inbox (id,channel,from_addr,from_name,to_addr,subject,body_text,body_html,message_id,received_at,status,draft)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [item.id, item.channel, item.from, item.fromName, item.to, item.subject, item.text, item.html, item.messageId, item.receivedAt, item.status, item.draft]);
    return item;
  }

  return {
    ...(opts.supportEnabled ? { support: openSupportStore(db, writeInbox) } : {}),
    close: () => db.close(),
    record(input, now = Date.now()) {
      const channel = input.channel ?? "email";
      if (channel !== "email" && channel !== "whatsapp") return writeInbox(input, now);
      if (opts.supportEnabled) throw new SupportError("held");
      return db.transaction(() => {
        const key = supportDeliveryIdentity(channel, input.from, input.to ?? "", input.messageId ?? "");
        if (key && db.query("SELECT 1 FROM support_request WHERE delivery_key = ? OR legacy_key = ? LIMIT 1").get(key, key)) {
          throw new SupportError("held");
        }
        return writeInbox(input, now);
      }).immediate();
    },
    list(limit = 100) {
      return db.query<Row, [number]>(`SELECT * FROM inbox WHERE ${legacy} ORDER BY received_at DESC LIMIT ?`).all(limit).map(rowToItem);
    },
    get(id) {
      const row = db.query<Row, [string]>(`SELECT * FROM inbox WHERE id = ? AND ${legacy}`).get(id);
      return row ? rowToItem(row) : undefined;
    },
    setStatus(id, status) {
      db.run(`UPDATE inbox SET status = ?, legacy_touched = 1 WHERE id = ? AND legacy_send_pending = 0 AND ${legacy}`, [status, id]);
    },
    setDraft(id, draft) {
      db.run(`UPDATE inbox SET draft = ?, draft_version = draft_version + 1, status = 'drafted', legacy_touched = 1
        WHERE id = ? AND legacy_send_pending = 0 AND ${legacy}`, [draft, id]);
    },
    delete(id) {
      db.run(`DELETE FROM inbox WHERE id = ? AND legacy_send_pending = 0 AND ${legacy}`, [id]);
    },
    claimDraft(id, version, status) {
      return db.run(`UPDATE inbox SET status = 'with-agent', legacy_touched = 1
        WHERE id = ? AND status = ? AND draft_version = ? AND legacy_send_pending = 0 AND ${legacy}`,
        [id, status, version]).changes === 1;
    },
    claimSend(id, version, status) {
      return db.run(`UPDATE inbox SET legacy_send_pending = 1, legacy_touched = 1
        WHERE id = ? AND status = ? AND draft_version = ? AND legacy_send_pending = 0 AND ${legacy}`,
        [id, status, version]).changes === 1;
    },
    finishSend(id, sent) {
      db.run(`UPDATE inbox SET legacy_send_pending = 0, status = CASE WHEN ? THEN 'replied' ELSE status END
        WHERE id = ? AND legacy_send_pending = 1 AND ${legacy}`, [Number(sent), id]);
    },
  };
}

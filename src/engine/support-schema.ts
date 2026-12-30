import type { Database } from "bun:sqlite";

/** Customer content lives beside the legacy inbox, outside the engineering ledger. */
export function createSupportSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_case (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      scope TEXT, suggestion TEXT, triage TEXT, triage_proposal TEXT, link TEXT, acceptance TEXT,
      rank INTEGER NOT NULL DEFAULT 3, merged_into TEXT REFERENCES support_case(id),
      request_count INTEGER NOT NULL DEFAULT 1, conflict_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS support_rank ON support_case(rank, created_at, id) WHERE merged_into IS NULL;
    CREATE TABLE IF NOT EXISTS support_request (
      id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES support_case(id),
      inbox_id TEXT UNIQUE REFERENCES inbox(id), channel TEXT NOT NULL, received_at INTEGER NOT NULL,
      delivery_key TEXT, digest TEXT NOT NULL, conflict_of TEXT REFERENCES support_request(id),
      legacy_key TEXT, issue TEXT, UNIQUE(delivery_key, digest)
    );
    CREATE INDEX IF NOT EXISTS support_case_requests ON support_request(case_id, received_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS support_original_delivery ON support_request(delivery_key)
      WHERE conflict_of IS NULL AND delivery_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS support_adopted_delivery ON support_request(legacy_key) WHERE legacy_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS support_media (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES support_request(id),
      mime TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS support_request_media ON support_media(request_id);
    CREATE TABLE IF NOT EXISTS support_reply (
      request_id TEXT PRIMARY KEY REFERENCES support_request(id),
      version INTEGER NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, approval TEXT
    );
    CREATE TABLE IF NOT EXISTS support_reply_proposal (
      request_id TEXT PRIMARY KEY REFERENCES support_request(id), proposal TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS support_audit_event (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, case_id TEXT NOT NULL REFERENCES support_case(id),
      revision INTEGER NOT NULL, role TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS support_audit_count (
      role TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, total INTEGER NOT NULL,
      PRIMARY KEY(role, actor_id, action)
    ) WITHOUT ROWID;
  `);
}

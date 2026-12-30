/** A short-lived support capability has no authority anywhere outside its assigned case. */
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { openSqlite } from "./sqlite";
import { supportHash } from "./support-media";
import type { SupportScope } from "./support-types";

export const supportRole = z.enum(["viewer", "triager"]);
export type SupportRole = z.infer<typeof supportRole>;
export const MAX_SUPPORT_GRANT_MINUTES = 60;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
const scopeDigest = (scope: SupportScope) =>
  supportHash(JSON.stringify([scope.project, scope.folder, scope.checkout, scope.customerId]));

type Grant = { id: string; owner: number; subject: string; role: SupportRole; caseId: string; binding: string; expiresAt: number };

export function openSupportAccess(path: string, busyTimeoutMs?: number) {
  const db = openSqlite(path, { busyTimeoutMs, privateFile: true });
  db.run(`CREATE TABLE IF NOT EXISTS support_grant (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, owner INTEGER NOT NULL,
    subject TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('viewer', 'triager')),
    case_id TEXT NOT NULL, binding TEXT NOT NULL, expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS support_grant_active ON support_grant(expires_at) WHERE revoked_at IS NULL;
  CREATE TABLE IF NOT EXISTS support_grant_totals (
    id INTEGER PRIMARY KEY CHECK(id = 1), issued INTEGER NOT NULL, revoked INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO support_grant_totals VALUES (1, 0, 0)`);
  const issue = db.transaction((grant: Grant, hash: string) => {
    db.run(`INSERT INTO support_grant(id, digest, owner, subject, role, case_id, binding, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
      grant.id, hash, grant.owner, grant.subject, grant.role, grant.caseId, grant.binding, grant.expiresAt,
    ]);
    db.run("UPDATE support_grant_totals SET issued = issued + 1 WHERE id = 1");
  });
  const revoke = db.transaction((id: string, owner: number, at: number) => {
    const row = db.run("UPDATE support_grant SET revoked_at = ? WHERE id = ? AND owner = ? AND revoked_at IS NULL",
      [at, id, owner]);
    if (row.changes !== 1) return false;
    db.run("UPDATE support_grant_totals SET revoked = revoked + 1 WHERE id = 1");
    return true;
  });
  const lookup = db.query<Grant, [string, number]>(`SELECT id, owner, subject, role, case_id AS caseId,
    binding, expires_at AS expiresAt FROM support_grant WHERE digest = ? AND expires_at > ? AND revoked_at IS NULL`);

  const find = (token: string, at: number) => tokenShape.test(token) ? lookup.get(supportHash(token), at) ?? undefined : undefined;

  return {
    close: () => db.close(),
    issue(owner: number, caseId: string, scope: SupportScope, subject: string, role: SupportRole, ttlMinutes: number, at: number) {
      if (!scope.customerId || !Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_SUPPORT_GRANT_MINUTES) return;
      const token = randomBytes(32).toString("base64url");
      const record = { id: randomUUID(), role, owner, caseId, subject, binding: scopeDigest(scope), expiresAt: at + ttlMinutes * 60_000 };
      issue.immediate(record, supportHash(token));
      return { id: record.id, role, subject, caseId, expiresAt: record.expiresAt, token };
    },
    revoke: (id: string, owner: number, at: number) => revoke.immediate(id, owner, at),
    find,
    whileCurrent<T>(token: string, now: () => number, effect: (grant: Grant) => T): T | undefined {
      return db.transaction(() => {
        const grant = find(token, now());
        return grant && effect(grant);
      }).immediate();
    },
    matches: (grant: Grant, caseId: string, scope: SupportScope) =>
      !!scope.customerId && grant.caseId === caseId && grant.binding === scopeDigest(scope),
    summary(at: number) {
      const row = db.query<{ issued: number; revoked: number }, []>("SELECT issued, revoked FROM support_grant_totals WHERE id = 1").get()!;
      const { count } = db.query<{ count: number }, [number]>(
        "SELECT count(*) AS count FROM support_grant WHERE revoked_at IS NULL AND expires_at > ?").get(at)!;
      return { ...row, active: count };
    },
  };
}

export type SupportAccess = ReturnType<typeof openSupportAccess>;

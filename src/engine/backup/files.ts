// Shared by scheduled snapshots and pre-migration copies.
import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync } from "node:fs";

/** `PRAGMA integrity_check` of a file, read-only; the answer lines joined. */
export function integrityOf(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check).join("\n");
  } finally {
    db.close();
  }
}

/** fsync a file (by path). */
export function syncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

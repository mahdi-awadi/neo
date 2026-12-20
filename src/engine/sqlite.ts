// One way to open a SQLite store (ADR-0010). WAL lets readers run while one writer writes, and
// `busy_timeout` makes a locked database SQLite's own retry-and-wait instead of an immediate
// SQLITE_BUSY — which, thrown on a hot path, used to take the whole daemon down.
import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Default wait for a locked database. The daemon passes `cfg.sqliteBusyTimeoutMs`. */
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export class StoreVersionError extends Error {}

/** When the main file is not a database, closing even a failed writable connection can
 *  unlink the WAL and its shared memory. A normal read-only open can also rewrite -shm.
 *  Test only for an invalid main header, ignoring the result (it may lag the WAL).
 *  Only the normal connection may decide the schema version or perform recovery. */
function checkWalHeader(path: string): void {
  if (!existsSync(path + "-wal") && !existsSync(path + "-shm")) return;
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  const probe = new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  try {
    probe.query("PRAGMA user_version").get();
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_NOTADB") throw error;
  } finally {
    probe.close();
  }
}

export function openSqlite(path: string, opts: {
  busyTimeoutMs?: number;
  /** A maintenance tool must attach to an existing store at the running schema.
   * Check on the same connection before changing any persistent settings. */
  current?: { version: number; label: string; readonly?: boolean };
} = {}): Database {
  const { current } = opts;
  if (!current?.readonly && path !== ":memory:" && path !== "") checkWalHeader(path);
  const db = current
    ? new Database(path, current.readonly ? { readonly: true } : { readwrite: true, create: false })
    : new Database(path);
  try {
    db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(opts.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS))}`);
    if (current) {
      const have = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (have !== current.version) {
        throw new StoreVersionError(`the ${current.label} at ${path} is at version ${have}, the code expects ${current.version}: only the engine migrates it, so start the engine first`);
      }
    } else if (path !== ":memory:" && path !== "") db.run("PRAGMA journal_mode = WAL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

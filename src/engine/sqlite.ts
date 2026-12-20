// One way to open a SQLite store (ADR-0010). WAL lets readers run while one writer writes, and
// `busy_timeout` makes a locked database SQLite's own retry-and-wait instead of an immediate
// SQLITE_BUSY — which, thrown on a hot path, used to take the whole daemon down.
import { constants, Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

/** Default wait for a locked database. The daemon passes `cfg.sqliteBusyTimeoutMs`. */
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export class StoreVersionError extends Error {}

/** When the main file is not a database, closing even a failed writable connection can
 *  unlink the WAL and its shared memory. A normal read-only open can also rewrite -shm.
 *  Test only for an invalid main header, ignoring the result (it may lag the WAL).
 *  Only the normal connection may decide the schema version or perform recovery. */
function checkRecoveryFiles(path: string): void {
  const wal = existsSync(path + "-wal") || existsSync(path + "-shm");
  if (!wal && !existsSync(path + "-journal")) return;
  // SQLite accepts a zero-length main file as a new database. Opening it can
  // discard the only remaining evidence of the original store, even on a read.
  if (!statSync(path, { throwIfNoEntry: false })?.size) {
    throw new Error("Missing or empty database beside SQLite recovery files. Preserve the files and restore the database before opening it.");
  }
  if (!wal) return; // Let SQLite replay a hot rollback journal on the existing file.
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
  /** Create the main file with private permissions before SQLite creates its sidecars. */
  privateFile?: boolean;
  /** A maintenance tool must attach to an existing store at the running schema.
   * Check on the same connection before changing any persistent settings. */
  current?: { version: number; label: string; readonly?: boolean };
} = {}): Database {
  const { current } = opts;
  if (path !== ":memory:" && path !== "") {
    checkRecoveryFiles(path);
    if (opts.privateFile && !current) {
      mkdirSync(dirname(path), { recursive: true });
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600, flag: "wx" });
      chmodSync(path, 0o600);
    }
  }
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

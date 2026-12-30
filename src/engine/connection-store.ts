// Operator-only settings. The database stores approved references, never credentials.
// One private file per active grant. A new revision invalidates old queued reads.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, realpathSync,
  unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { connectionIdentity, connectionSettings, schemaHash, type Connection, type Identity } from "./connections";
import { findSecret } from "./secret-patterns";

export const connectionDirectory = (home = homedir()) => join(home, ".neo", "connections");
const owner = (stat: Stats) => stat.uid === process.geteuid?.();
const privateFile = (s: Stats) => owner(s) && s.isFile() && (s.mode & 0o777) === 0o600 && s.nlink === 1;
function check(ok: boolean) { if (!ok) throw Error("Unsafe connection store"); }

// Check each parent before creating a child. Permit root-owned sticky /tmp for local test stores.
function databasePath(dir: string, readOnly: boolean) {
  check(resolve(dir) === dir && dir !== sep);
  let here = sep as string;
  for (const part of dir.slice(1).split(sep)) {
    here = join(here, part);
    if (!readOnly && !lstatSync(here, { throwIfNoEntry: false })) {
      try { mkdirSync(here, 0o700); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    const st = lstatSync(here);
    check(st.isDirectory() && (owner(st) || st.uid === 0) &&
      (!(st.mode & 0o022) || (st.uid === 0 && !!(st.mode & 0o1000))));
    if (here === dir) check(owner(st) && (st.mode & 0o777) === 0o700);
  }
  const path = join(dir, "connections.sqlite");
  if (!readOnly && !lstatSync(path, { throwIfNoEntry: false })) {
    try { closeSync(openSync(path, "wx", 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (stat || !suffix) check(!!stat && privateFile(stat));
  }
  return path;
}

const grant = z.strictObject({
  value: z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~+/-]+=*$/),
  scopes: z.array(z.string()).min(1).max(128), expiresAt: z.number().int().positive(),
});
const savedGrant = z.strictObject({ grant, pin: z.string() });
const live = connectionSettings.refine(c => !findSecret(JSON.stringify(c))
  && (c.endpoint.startsWith("https://") || (c.environment === "dev" && c.credentialRef.startsWith("LOCAL_")
    && c.actions.every(a => a.method === "MCP")))
  && new Set(c.actions.filter(a => a.method === "MCP").map(a => a.path)).size === c.actions.filter(a => a.method === "MCP").length
  && c.maxCostMicros === 0 && c.actions.every(a => a.method === "GET" || (a.method === "MCP" && a.access === "read"))
  && c.scopes.every(s => c.actions.some(a => a.scope === s)));
const identity = (scope: Identity) => schemaHash(connectionIdentity.parse(scope));
const pin = (c: Connection, revision: number) => schemaHash({ connection: c, revision });
const grantId = z.uuidv4();
function grantFile(name: string) {
  return name.length === 47 && name.startsWith("grant-") && name.endsWith(".json")
    && name === name.toLowerCase() && grantId.safeParse(name.slice(6, -5)).success;
}
const refuse = <T extends string>(reason: T) => ({ ok: false as const, reason });
type Row = { k: string; revision: number; config: string | null; file: string | null; retry_at: number };
type Entry = { connection: Connection; revision: number };
export type ReadFailure = "denied" | "unavailable" | "backoff" | "invalid" | "stale" | "unsafe" | "credential" | "rate";
export type ConnectionStore = ReturnType<typeof openConnectionStore>;

function decode(row?: Row): Entry | undefined {
  if (!row?.config) return;
  const connection = live.parse(JSON.parse(row.config));
  check(identity(connection) === row.k);
  return { connection, revision: row.revision };
}

function grantMatches(c: Connection, token: z.infer<typeof grant>) {
  return token.expiresAt > Date.now() && token.scopes.every(s => c.scopes.includes(s))
    && c.scopes.every(s => token.scopes.includes(s));
}

export function openConnectionStore(dir = connectionDirectory(), { readOnly = false, existing = false } = {}) {
  const path = databasePath(dir, readOnly || existing);
  const original = lstatSync(path);
  const db = new Database(path, { readonly: readOnly, create: false, strict: true });
  // A persistent handle may outlive a permission change or a store replacement.
  function intact() {
    try {
      const current = lstatSync(databasePath(dir, true));
      return original.dev === current.dev && original.ino === current.ino;
    } catch { return false; }
  }
  // An interrupted rotation can leave an untracked grant on disk. A worker
  // store only needs SQLite files. Never read or remove unknown entries.
  function dedicated() {
    if (!intact()) return false;
    const entries = opendirSync(dir);
    try {
      for (let entry; (entry = entries.readSync()); ) {
        if (!["connections.sqlite", "connections.sqlite-journal", "connections.sqlite-wal", "connections.sqlite-shm"].includes(entry.name)) return false;
      }
      return true;
    } finally { entries.closeSync(); }
  }
  // Checkouts with the same basename and directories replaced in place are different subjects.
  function checkout(folder: string) {
    check(dedicated());
    check(resolve(folder) === folder && folder !== sep && realpathSync(folder) === folder);
    check(!(dir + sep).startsWith(folder + sep) && !(folder + sep).startsWith(dir + sep));
    const st = lstatSync(folder);
    check(st.isDirectory());
    return schemaHash([folder, st.dev, st.ino, st.birthtimeMs]);
  }
  const current = (k: string) => db.query<Row, [string]>("SELECT * FROM slots WHERE k=?").get(k) ?? undefined;
  function log(k: string, revision: number, outcome: string) {
    db.run("INSERT INTO activity (k,revision,at,outcome) VALUES(?,?,?,?)", [k, revision, Date.now(), outcome]);
  }
  function retire(name: string) {
    // Retry only files explicitly retired by a committed rotation or revocation.
    if (!grantFile(name) || !intact()) return;
    try { unlinkSync(join(dir, name)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") return; }
    try { db.run("DELETE FROM retired WHERE file=?", [name]); } catch { /* retried at next open */ }
  }
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;");
    const version = () => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (!readOnly && !existing) db.transaction(() => {
      if (version() === 0) db.exec(
        "CREATE TABLE slots (k TEXT PRIMARY KEY, revision INTEGER NOT NULL, config TEXT, ref TEXT UNIQUE, file TEXT, retry_at INTEGER NOT NULL DEFAULT 0);" +
        "CREATE TABLE activity (id INTEGER PRIMARY KEY, k TEXT NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL);" +
        "CREATE INDEX by_connection ON activity(k,outcome,at); PRAGMA user_version=1;");
      check(version() === 1);
      db.exec("CREATE TABLE IF NOT EXISTS retired(file TEXT PRIMARY KEY)");
      db.exec("CREATE TABLE IF NOT EXISTS worker_reads(k TEXT PRIMARY KEY, checkout TEXT, revision INTEGER, action TEXT, expires INTEGER, nonce TEXT)");
      for (const { file } of db.query<{file:string}, []>("SELECT file FROM retired").all()) retire(file);
    }).immediate();
    check(version() === 1);
  } catch (e) { db.close(); throw e; }

  function change(scope: Identity, change: { config: Connection; create?: boolean } | { credential: unknown; expected: number } | { revoke: true; expected?: number }) {
    if (readOnly) return refuse("readonly");
    const k = identity(scope);
    let created: string | undefined, retired: string | null | undefined;
    try {
      const result = db.transaction(() => {
        const row = current(k);
        const revision = (row?.revision ?? 0) + 1;
        if ("create" in change && change.create && row?.config) return refuse("existing");
        if ("revoke" in change) {
          if (change.expected !== undefined && change.expected !== row?.revision) return refuse("stale");
          if (!row?.config) return refuse("disabled");
          db.run("UPDATE slots SET config=NULL,ref=NULL,file=NULL,revision=? WHERE k=?", [revision, k]);
          retired = row.file;
          if (retired) db.run("INSERT INTO retired(file) VALUES(?)", [retired]);
          log(k, revision, "revoked");
          return { ok: true as const, revision };
        }
        const c = "config" in change ? change.config : decode(row)?.connection;
        if (!c) return refuse("disabled");
        // The SDK broker has a dedicated, credential-free store. Once a
        // checkout permit exists, even expired, never add HTTPS credentials.
        if (!c.endpoint.startsWith("stdio:") && db.query("SELECT 1 FROM worker_reads LIMIT 1").get()) return refuse("denied");
        if ("credential" in change) {
          if (c.endpoint.startsWith("stdio:")) return refuse("credential");
          const token = grant.safeParse(change.credential).data;
          if (change.expected !== row?.revision) return refuse("stale");
          if (!token || !grantMatches(c, token)) return refuse("credential");
          if (!intact()) return refuse("unsafe");
          const name = "grant-" + randomUUID() + ".json";
          const fd = openSync(join(dir, name), "wx", 0o600);
          created = name;
          try {
            writeFileSync(fd, JSON.stringify({ grant: token, pin: pin(c, revision) }));
            fsyncSync(fd);
          } finally { closeSync(fd); }
        }
        db.run("INSERT INTO slots(k,revision,config,ref,file) VALUES(?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET " +
          "revision=excluded.revision,config=excluded.config,ref=excluded.ref,file=excluded.file",
          [k, revision, JSON.stringify(c), c.credentialRef, created ?? null]);
        retired = row?.file;
        if (retired) db.run("INSERT INTO retired(file) VALUES(?)", [retired]);
        log(k, revision, created ? "rotated" : "configured");
        return { ok: true as const, revision };
      }).immediate();
      if (retired) retire(retired);
      return result;
    } catch { if (created) retire(created); return refuse("storage"); }
  }

  function readToken(row: Row, c: Connection) {
    if (!row.file || !grantFile(row.file) || !intact()) return;
    const fd = openSync(join(dir, row.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!privateFile(stat) || stat.size > 65536) return;
      const entry = savedGrant.parse(JSON.parse(readFileSync(fd, "utf8")));
      if (entry.pin === pin(c, row.revision) && grantMatches(c, entry.grant)) return entry.grant;
    } finally { closeSync(fd); }
  }
  return {
    close: () => db.close(),
    get: (scope: Identity) => decode(current(identity(scope))),
    list: (): Entry[] => db.query<Row, []>("SELECT * FROM slots WHERE config IS NOT NULL ORDER BY k").all().map(row => decode(row)!),
    activity: () => db.query("SELECT k AS connection,revision,at,outcome FROM activity ORDER BY id DESC LIMIT 100").all(),
    create(raw: unknown) {
      const c = live.safeParse(raw).data;
      return c ? change(c, { config: c, create: true }) : refuse("invalid");
    },
    configure(raw: unknown) {
      const c = live.safeParse(raw).data;
      return c ? change(c, { config: c }) : refuse("invalid");
    },
    rotate: (scope: Identity, expected: number, credential: unknown) => change(scope, { credential, expected }),
    revoke: (scope: Identity, expected?: number) => change(scope, { revoke: true, expected }),
    /** Separate, short-lived host grant. No worker can choose the checkout, revision or tool. */
    permit(scope: Identity, expected: number, action: string, folder: string, minutes: number) {
      if (readOnly) return refuse("readonly");
      if (scope.environment !== "dev" || !Number.isInteger(minutes) || minutes < 1 || minutes > 60) return refuse("denied");
      const k = identity(scope);
      try {
        const binding = checkout(folder);
        return db.transaction(() => {
          const row = current(k), c = decode(row)?.connection;
          if (!row || !c || row.revision !== expected) return refuse("stale");
          if (!c.actions.some(a => a.name === action && a.method === "MCP" && a.access === "read")) return refuse("denied");
          if (!c.endpoint.startsWith("stdio:") || db.query("SELECT 1 FROM slots WHERE file IS NOT NULL LIMIT 1").get() ||
              db.query("SELECT 1 FROM retired LIMIT 1").get() ||
              db.query<Row, []>("SELECT * FROM slots WHERE config IS NOT NULL").all().some(r => !decode(r)?.connection.endpoint.startsWith("stdio:"))) return refuse("denied");
          const expiresAt = Date.now() + minutes * 60000;
          db.run("INSERT OR REPLACE INTO worker_reads(k,checkout,revision,action,expires,nonce) VALUES(?,?,?,?,?,?)",
            [k, binding, expected, action, expiresAt, randomUUID()]);
          log(k, expected, "permitted");
          return { ok: true as const, revision: expected, expiresAt };
        }).immediate();
      } catch { return refuse("unsafe"); }
    },
    workerReads(project: string, folder: string) {
      let binding: string;
      try { binding = checkout(folder); } catch { return []; }
      const grants = db.query<{ k: string; action: string; revision: number; nonce: string }, [string, number]>(
        "SELECT k,action,revision,nonce FROM worker_reads WHERE checkout=? AND expires>? ORDER BY k").all(binding, Date.now());
      return grants.flatMap(g => {
        const row = current(g.k), c = decode(row)?.connection;
        if (!c || row?.revision !== g.revision || c.project !== project || c.environment !== "dev" || !c.endpoint.startsWith("stdio:")) return [];
        const a = c.actions.find(x => x.name === g.action && x.method === "MCP" && x.access === "read");
        return a ? [{ nonce: g.nonce, request: { project, environment: "dev" as const, name: c.name, revision: g.revision,
          action: a.name, schemaHash: a.schemaHash } }] : [];
      });
    },
    ready(entry: Entry) {
      if (readOnly) return false;
      const row = current(identity(entry.connection));
      return !!row && row.revision === entry.revision && !!row.config &&
        schemaHash(entry.connection) === schemaHash(decode(row)!.connection) &&
        (entry.connection.endpoint.startsWith("stdio:") || !!readToken(row, entry.connection));
    },
    /** Operator-side capture only. Only the expiry is persisted with the normalized observation. */
    credentialExpiresAt(entry: Entry) {
      if (readOnly) return;
      const row = current(identity(entry.connection));
      if (row?.revision === entry.revision && schemaHash(entry.connection) === schemaHash(decode(row)?.connection ?? null))
        return readToken(row, entry.connection)?.expiresAt;
    },
    /** Host-only. Recheck the entire pinned grant and reserve a call atomically immediately before I/O. */
    reserve(entry: Entry, action: string) {
      if (readOnly) return refuse("readonly");
      const k = identity(entry.connection);
      return db.transaction(() => {
        const row = current(k), c = decode(row)?.connection;
        if (!row || !c || row.revision !== entry.revision || schemaHash(entry.connection) !== schemaHash(c)
          || !c.actions.some(a => a.name === action)) return refuse("stale");
        const now = Date.now();
        if (now < row.retry_at) return refuse("backoff");
        const count = db.query<{ n: number }, [string, number]>(
          "SELECT count(*) AS n FROM activity WHERE k=? AND outcome='reserved' AND at>?").get(k, now - 60_000)!.n;
        if (count >= c.maxCallsPerMinute) return refuse("rate");
        const local = c.endpoint.startsWith("stdio:");
        const value = local ? undefined : readToken(row, c)?.value;
        if (!local && !value) return refuse("credential");
        log(k, row.revision, "reserved");
        return {
          ok: true as const,
          authorize(headers: Record<string, string>) { if (value) headers.Authorization = "Bearer " + value; },
          echoes(body: unknown) { return !!value && JSON.stringify(body).includes(value); },
        };
      }).immediate();
    },
    record(scope: Identity, revision: number, outcome: ReadFailure | "completed") {
      if (readOnly) return;
      const k = identity(scope);
      db.transaction(() => {
        if (outcome === "backoff") db.run("UPDATE slots SET retry_at=? WHERE k=? AND revision=?", [Date.now() + 60_000, k, revision]);
        log(k, revision, outcome);
      }).immediate();
    },
  };
}

// Local, operator-run recovery tool. Never modifies the source ledger, resumes
// a worker, or publishes plaintext before authentication and SQLite checks.
import { Database } from "bun:sqlite";
import { z } from "zod";
import { queueTimingSummary, type QueueTimeline } from "../../src/engine/queue-timing";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants, createReadStream, createWriteStream, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { integrityOf, sha256Of, vacuumCopy, countsOf } from "../../src/engine/backup/run";
import { tmpdir } from "node:os";
import { LATEST_LEDGER_VERSION, migrate } from "../../src/engine/ledger-migrations";
import { MANUAL_PAUSE_REASON } from "../../src/engine/todo-queue";
import { queueReport } from "../../src/engine/queue-health";
import { openLedger } from "../../src/engine/ledger";

const magic = Buffer.from("NEOVLT01");
const ivLength = 12, tagLength = 16, headerSize = magic.length + ivLength;

function requireFile(test: boolean): asserts test {
  if (!test) throw new Error("Invalid scope, permissions or snapshot");
}

function regular(path: string, privateFile = false) {
  const info = lstatSync(path);
  requireFile(isAbsolute(path) && info.isFile() && realpathSync(path) === resolve(path));
  if (privateFile) requireFile(info.uid === process.getuid?.() && info.nlink === 1 && !(info.mode & 0o077));
  return info;
}

function secret(path: string) {
  requireFile(regular(path, true).size === 32);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    requireFile(info.size === 32 && info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.nlink === 1);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function sync(path: string) {
  const fd = openSync(path,"r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function vacant(path: string) {
  const dir = dirname(path), info = lstatSync(dir);
  requireFile(isAbsolute(path) && realpathSync(dir) === dir && info.isDirectory() &&
    info.uid === process.getuid?.() && !(info.mode & 0o077));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) requireFile(!lstatSync(path + suffix, { throwIfNoEntry: false }));
}

async function seal(key: Buffer, scope: string, raw: string, target: string) {
  const iv = randomBytes(ivLength);
  const header = Buffer.concat([magic, iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: tagLength });
  cipher.setAAD(Buffer.concat([header, Buffer.from(scope)]));
  writeFileSync(target, header, { mode: 0o600, flag: "wx" });
  await pipeline(createReadStream(raw), cipher, createWriteStream(target, { flags: "a" }));
  appendFileSync(target, cipher.getAuthTag());
}

async function unseal(key: Buffer, scope: string, archive: string, target: string) {
  const info = regular(archive, true);
  const length = info.size;
  const digest = createHash("sha256");
  requireFile(length > headerSize + tagLength);
  const header = Buffer.alloc(headerSize), tag = Buffer.alloc(tagLength);
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    requireFile(opened.dev === info.dev && opened.ino === info.ino && opened.size === length &&
      opened.nlink === 1 && opened.uid === process.getuid?.() && !(opened.mode & 0o077));
    requireFile(readSync(fd, header, 0, header.length, 0) === header.length && header.subarray(0,magic.length).equals(magic));
    requireFile(readSync(fd, tag, 0, tag.length, length - tag.length) === tag.length);
    const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(magic.length), { authTagLength: tagLength });
    cipher.setAAD(Buffer.concat([header, Buffer.from(scope)]));
    cipher.setAuthTag(tag);
    // Hash the same bytes we authenticate, including the header and trailing tag.
    digest.update(header);
    const observe = new Transform({
      transform(chunk, _encoding, done) { digest.update(chunk); done(null, chunk); },
    });
    // Output is staged in an owner-only directory, then discarded on any error.
    await pipeline(createReadStream(archive, { fd, autoClose: false, start: header.length, end: length - tag.length - 1 }),
      observe, cipher, createWriteStream(target, { flags: "wx", mode: 0o600 }));
  } finally { closeSync(fd); }
  requireFile(integrityOf(target) === "ok");
  return digest.update(tag).digest("hex");
}

// Compare with a fresh in-memory ledger. Never run migrations on the snapshot.
function checkSchema(path: string) {
  const columns = (db: Database) => db.query<{ tbl: string; col: string; type: string; pk: number }, []>(
    `SELECT m.name AS tbl, c.name AS col, c.type AS type, c.pk AS pk
     FROM sqlite_master m JOIN pragma_table_info(m.name) c
     WHERE m.type='table' AND m.name NOT GLOB 'sqlite_*'`).all().map(row => JSON.stringify(row));
  const reference = new Database(":memory:");
  try {
    migrate(reference, { path: ":memory:" });
    const actual = new Database(path, { readonly: true });
    try {
      actual.exec("PRAGMA trusted_schema=OFF");
      const found = new Set(columns(actual));
      requireFile(columns(reference).every(column => found.has(column)));
    } finally { actual.close(); }
  } finally { reference.close(); }
}

export async function vault(argv: string[]) {
  const [action, scope, keyFile, source, dest, pin] = argv;
  if (action === "keygen" && argv.length === 2) {
    vacant(scope!);
    writeFileSync(scope!, randomBytes(32), { mode: 0o600, flag: "wx" });
    sync(scope!);
    sync(dirname(scope!));
    return { ok: true };
  }
  const expected = action === "verify" ? dest : pin;
  if ((action !== "seal" && action !== "restore" && action !== "verify") || !keyFile || !source || !scope || !dest ||
      (argv.length !== 5 && !(action === "restore" && argv.length === 6)) ||
      (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) ||
      !/^[A-Za-z0-9_-]{1,64}\.(dev|staging|prod)$/.test(scope)) throw new Error("Invalid arguments");
  if (action !== "verify") vacant(dest);
  regular(source);
  const key = secret(keyFile);
  const start = performance.now();
  let dir: string | undefined, local: string | undefined;
  try {
    dir = mkdtempSync(join(action === "verify" ? tmpdir() : dirname(dest), ".neo-vault-"));
    // An archive directory can be synced off-host. Write only ciphertext there.
    if (action === "seal") {
      local = mkdtempSync(join(tmpdir(), ".neo-plaintext-"));
      const base = realpathSync(dirname(dest));
      requireFile(!realpathSync(local).startsWith(base + "/"));
    }
    if (action === "verify") requireFile(!realpathSync(dir).startsWith(realpathSync(dirname(source)) + "/"));
    const restored = join(local ?? dir, "restored");
    let archiveSha256: string;
    let output = restored;
    if (action === "seal") {
      const copy = join(local!, "snapshot");
      vacuumCopy(source,copy);
      output = join(dir, "bundle");
      await seal(key, scope, copy, output);
      archiveSha256 = await unseal(key, scope, output, restored);
      requireFile(await sha256Of(copy) === await sha256Of(restored));
    } else archiveSha256 = await unseal(key, scope, source, restored);
    if (expected !== undefined) requireFile(archiveSha256 === expected);
    const { counts, userVersion } = countsOf(restored);
    requireFile(userVersion === LATEST_LEDGER_VERSION);
    checkSchema(restored);
    const size = regular(output, true).size;
    if (action !== "verify") {
      sync(output);
      vacant(dest);
      linkSync(output,dest); // Atomic, exclusive publication on the same filesystem.
      sync(dirname(dest));
    }
    return { ok:true, verified:true, archiveSha256, published:action !== "verify", userVersion, bytes:size, tables:Object.keys(counts).length, ms:Math.ceil(performance.now()-start) };
  } finally {
    key.fill(0);
    if (local) rmSync(local,{recursive:true,force:true});
    if (dir) rmSync(dir,{recursive:true,force:true});
  }
}

export function queueHealth(path: string, limits: { now:number; maxQueued:number; maxAgeMs:number; minFreeMiB?:number }) {
  requireFile(Object.values(limits).every(n => Number.isSafeInteger(n) && n >= 0));
  regular(path);
  const ledger = openLedger(path, { readonly: true });
  const report = queueReport(ledger, limits);
  if (limits.minFreeMiB === undefined) return report;
  const { bavail, bsize } = statfsSync(path, { bigint: true });
  requireFile(bavail >= 0n && bsize > 0n);
  const freeMiB = Number(bavail * bsize / 1_048_576n);
  requireFile(Number.isSafeInteger(freeMiB));
  const alerts = freeMiB < limits.minFreeMiB ? [...report.alerts, "disk" as const] : report.alerts;
  return { ...report, freeMiB, alerts };
}

/** One read-only snapshot of work outside the queue depth metric. A quiet
 * order is a reason to inspect the worker, never authority to stop it. */
export function queueActivity(path: string, now: number) {
  requireFile(Number.isSafeInteger(now) && now >= 0);
  regular(path);
  const db = new Database(path, { readonly: true });
  const age = (time: number | null) => time === null ? null : Math.max(0, now - time);
  try {
    return db.transaction(() => {
      const tasks = db.query<{
        queued: number; running: number; waiting: number; awaitingAcceptance: number;
        oldestStart: number | null; oldestSignal: number | null;
      }, []>(`SELECT
          count(*) FILTER (WHERE status IN ('queued','retry')) AS queued,
          count(*) FILTER (WHERE status='running') AS running,
          count(*) FILTER (WHERE status='waiting') AS waiting,
          count(*) FILTER (WHERE status='awaiting-acceptance') AS awaitingAcceptance,
          min(coalesce(started_at,created_at)) FILTER (WHERE status='running') AS oldestStart,
          min(max(coalesce(started_at,created_at),
            coalesce((SELECT max(e.at) FROM events e WHERE e.order_id=t.order_id),0)))
            FILTER (WHERE status='running') AS oldestSignal
        FROM project_todos t WHERE status IN ('queued','retry','running','waiting','awaiting-acceptance')`).get()!;
      const pauses = db.query<{paused:number; manualPauses:number; pausedWithBacklog:number}, [string]>(
        `SELECT count(*) AS paused, count(*) FILTER (WHERE reason=?) AS manualPauses,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM project_todos t
            WHERE t.folder=p.folder AND t.status IN ('queued','retry'))) AS pausedWithBacklog
         FROM todo_paused p`).get(MANUAL_PAUSE_REASON)!;
      const decisions = db.query<{n:number; oldest:number|null}, []>(
        "SELECT count(*) AS n, min(created_at) AS oldest FROM decisions WHERE status='open'").get()!;
      return {
        queued: tasks.queued, running: tasks.running, waiting: tasks.waiting,
        awaitingAcceptance: tasks.awaitingAcceptance, oldestRunMs: age(tasks.oldestStart),
        longestEventGapMs: age(tasks.oldestSignal), ...pauses,
        openDecisions: decisions.n, oldestDecisionMs: age(decisions.oldest),
      };
    })();
  } finally { db.close(); }
}

const count = z.int().nonnegative();
const checkpoint = z.object({
  todoId: count, queuedAt: count, at: count, attempt: count, starts: count, elapsedMs: count,
  phase: z.enum(["queued", "eligible", "claimed", "started", "held", "resumed", "retry", "verifying", "verified", "closed"]),
  engineMs: count, providerMs: count, operatorMs: count, retryMs: count, verifyMs: count,
});

/** One read snapshot. Never fetch the brief, results, paths or private event bodies. */
export function queueTimings(path: string) {
  regular(path);
  const db = new Database(path, { readonly: true });
  const rows: QueueTimeline[] = [];
  let missing = 0, invalid = 0;
  const totals = { engineMs: 0, providerMs: 0, operatorMs: 0, retryMs: 0, verifyMs: 0 };
  try {
    const query = db.query<{ id: number; status: string; value: string | null }, []>(
      `SELECT t.id, t.status, m.value FROM project_todos t
       LEFT JOIN meta m ON m.key = 'queue-timing:v1:' || t.id`);
    for (const row of query.iterate()) {
      if (row.value === null) { missing++; continue; }
      let raw: unknown;
      try { raw = JSON.parse(row.value); } catch { invalid++; continue; }
      const t = checkpoint.safeParse(raw).data;
      if (!t || t.todoId !== row.id || t.at - t.queuedAt !== t.elapsedMs ||
          t.engineMs + t.providerMs + t.operatorMs + t.retryMs + t.verifyMs !== t.elapsedMs ||
          (t.phase === "verified" && (!t.starts || row.status !== "done"))) {
        invalid++;
        continue;
      }
      rows.push(t);
      if (t.phase === "verified") {
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
          totals[key] += t[key];
          requireFile(Number.isSafeInteger(totals[key]));
        }
      }
    }
  } finally { db.close(); }
  const summary = queueTimingSummary(rows);
  return { ...summary, missing, invalid, verifiedMs: summary.verified ? totals : null };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "activity" && args.length === 2) {
      console.log(JSON.stringify(queueActivity(args[1]!, Date.now())));
    } else if (args[0] === "timing" && args.length === 2) {
      const report = queueTimings(args[1]!);
      console.log(JSON.stringify(report));
      if (report.invalid) process.exitCode = 1;
    } else if (args[0] === "health" && (args.length === 4 || args.length === 5) && args.slice(2).every(n => /^\d+$/.test(n))) {
      const report = queueHealth(args[1]!, { now: Date.now(), maxQueued: Number(args[2]), maxAgeMs: Number(args[3]),
        ...(args.length === 5 ? { minFreeMiB: Number(args[4]) } : {}) });
      console.log(JSON.stringify(report));
      if (report.alerts.length) process.exitCode = 1;
    } else console.log(JSON.stringify(await vault(args)));
  } catch {
    console.error("Operation refused. Check permissions, scope, integrity, free space and destination. See docs/solo-operations.md.");
    process.exitCode = 2;
  }
}

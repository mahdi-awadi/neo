// Local, operator-run recovery tool. Never modifies the source ledger, resumes
// a worker, or publishes plaintext before authentication and SQLite checks.
import { Database } from "bun:sqlite";
import { z } from "zod";
import { queueTimingSummary, type QueueTimeline } from "../../src/engine/queue-timing";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants, createReadStream, createWriteStream, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { integrityOf, sha256Of, vacuumCopy, countsOf } from "../../src/engine/backup/run";
import { tmpdir } from "node:os";
import { LATEST_LEDGER_VERSION } from "../../src/engine/ledger-migrations";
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
  const length = regular(archive, true).size;
  requireFile(length > headerSize + tagLength);
  const header = Buffer.alloc(headerSize), tag = Buffer.alloc(tagLength);
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    requireFile(readSync(fd, header, 0, header.length, 0) === header.length && header.subarray(0,magic.length).equals(magic));
    requireFile(readSync(fd, tag, 0, tag.length, length - tag.length) === tag.length);
    const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(magic.length), { authTagLength: tagLength });
    cipher.setAAD(Buffer.concat([header, Buffer.from(scope)]));
    cipher.setAuthTag(tag);
    // Output is staged in an owner-only directory, then discarded on any error.
    await pipeline(createReadStream(archive, { fd, autoClose: false, start: header.length, end: length - tag.length - 1 }),
      cipher, createWriteStream(target, { flags: "wx", mode: 0o600 }));
  } finally { closeSync(fd); }
  requireFile(integrityOf(target) === "ok");
}

export async function vault(argv: string[]) {
  const [action, scope, keyFile, source, dest] = argv;
  if (action === "keygen" && argv.length === 2) {
    vacant(scope!);
    writeFileSync(scope!, randomBytes(32), { mode: 0o600, flag: "wx" });
    sync(scope!);
    sync(dirname(scope!));
    return { ok: true };
  }
  if ((action !== "seal" && action !== "restore") || !keyFile || !source || !scope || !dest || argv.length !== 5 ||
      !/^[A-Za-z0-9_-]{1,64}\.(dev|staging|prod)$/.test(scope)) throw new Error("Invalid arguments");
  vacant(dest);
  regular(source);
  const key = secret(keyFile);
  const start = performance.now();
  const dir = mkdtempSync(join(dirname(dest), ".neo-vault-"));
  let local: string | undefined;
  try {
    // An archive directory can be synced off-host. Write only ciphertext there.
    if (action === "seal") {
      local = mkdtempSync(join(tmpdir(), ".neo-plaintext-"));
      const base = realpathSync(dirname(dest));
      requireFile(!realpathSync(local).startsWith(base + "/"));
    }
    const restored = join(local ?? dir, "restored");
    let output = restored;
    if (action === "seal") {
      const copy = join(local!, "snapshot");
      vacuumCopy(source,copy);
      output = join(dir, "bundle");
      await seal(key, scope, copy, output);
      await unseal(key, scope, output, restored);
      requireFile(await sha256Of(copy) === await sha256Of(restored));
    } else await unseal(key, scope, source, restored);
    const { counts, userVersion } = countsOf(restored);
    requireFile(userVersion === LATEST_LEDGER_VERSION &&
      ["orders","decisions","events","project_todos"].every(table => Object.hasOwn(counts, table)));
    const size = regular(output, true).size;
    sync(output);
    vacant(dest);
    linkSync(output,dest); // Atomic, exclusive publication on the same filesystem.
    sync(dirname(dest));
    return { ok:true, verified:true, userVersion, bytes:size, tables:Object.keys(counts).length, ms:Math.ceil(performance.now()-start) };
  } finally {
    key.fill(0);
    if (local) rmSync(local,{recursive:true,force:true});
    rmSync(dir,{recursive:true,force:true});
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
    if (args[0] === "timing" && args.length === 2) {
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

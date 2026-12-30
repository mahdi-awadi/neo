// The weekly restore drill (ADR-0067 Decision 8): for each database name, take its newest snapshot, check
// the file against its manifest (SHA-256), restore it to an exclusive scratch directory (gunzip when
// compressed), run `PRAGMA integrity_check`, compare the row counts with the manifest, and delete the temp
// file. Run as a child: `bun src/engine/backup/drill.ts --dir <folder> --names <a,b>` (argv entries, no
// shell). Exit 0 with one JSON line on stdout; on a failure, exit 1 with one line `backup_failed <code>
// <detail>` on stderr.
import { constants, createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { manifestName, parseSnapshotName } from "./rotate";
import { countsOf, failLine, flagsOf, integrityOf, sha256Of } from "./run";
import { snapshotBinding, snapshotManifest, type RestoreBinding } from "./manifest";

export interface DrillOpts {
  dir: string;
  names: string[];
}

export type DrillResult =
  | { ok: true; checked: CheckedSnapshot[] }
  | { ok: false; code: string; reason: string; name?: string };

class DrillError extends Error {
  constructor(readonly code: string, detail: string) {
    super(detail);
  }
}

/** The newest snapshot of `name` in `dir`, or undefined. */
export function newestSnapshot(dir: string, name: string): { file: string; at: number; compressed: boolean } | undefined {
  if (!existsSync(dir)) return undefined;
  let best: { file: string; at: number; compressed: boolean } | undefined;
  for (const f of readdirSync(dir)) {
    const p = parseSnapshotName(f);
    if (p && p.name === name && (!best || p.at > best.at)) best = { file: f, at: p.at, compressed: p.compressed };
  }
  return best;
}

const sameCounts = (a: Record<string, number>, b: Record<string, number>): boolean => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

type CheckedSnapshot = { name: string; file: string; counts: Record<string, number> } & Partial<RestoreBinding>;

function limitBytes(max: number) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      if (total > max) callback(new Error("Restore input exceeds manifest size"));
      else callback(null, chunk);
    },
  });
}

async function drillOne(dir: string, name: string): Promise<CheckedSnapshot> {
  const snap = newestSnapshot(dir, name);
  if (!snap) throw new DrillError("no_snapshot", name);
  const manifestFile = manifestName(name, snap.at);
  let manifest: unknown;
  try {
    const fd = await open(join(dir, manifestFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fd.stat();
      const bytes = Buffer.alloc(st.isFile() && st.size <= 1024 * 1024 ? st.size + 1 : 0);
      if (!bytes.length || (await fd.read(bytes, 0, bytes.length, 0)).bytesRead !== st.size) throw new Error();
      manifest = JSON.parse(bytes.subarray(0, st.size).toString("utf8"));
    } finally { await fd.close(); }
  } catch {
    throw new DrillError("manifest_unreadable", manifestFile);
  }
  const parsed = snapshotManifest.safeParse(manifest);
  const mismatch = () => new DrillError("manifest_mismatch", snap.file);
  if (!parsed.success || parsed.data.name !== name || parsed.data.file !== snap.file) throw mismatch();
  const m = parsed.data;
  const scratch = mkdtempSync(join(tmpdir(), "neo-restore-"));
  const copied = join(scratch, "snapshot");
  const restored = snap.compressed ? join(scratch, "restored.db") : copied;
  try {
    const fd = await open(join(dir, snap.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await fd.stat();
      if (!before.isFile() || before.size !== m.bytes) throw mismatch();
      await pipeline(fd.createReadStream({ autoClose: false }), limitBytes(m.bytes), createWriteStream(copied, { flags: "wx", mode: 0o600 }));
      const after = await fd.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw mismatch();
    } finally { await fd.close(); }
    const sha256 = await sha256Of(copied);
    if (sha256 !== m.sha256) throw new DrillError("checksum_mismatch", snap.file);
    if (snap.compressed) {
      try {
        await pipeline(createReadStream(copied), createGunzip(), limitBytes(m.rawBytes), createWriteStream(restored, { flags: "wx", mode: 0o600 }));
      } catch {
        throw new DrillError("restore_failed", snap.file);
      }
    }
    if (statSync(restored).size !== m.rawBytes) throw mismatch();
    if (integrityOf(restored) !== "ok") throw new DrillError("integrity_failed", snap.file);
    const { counts, userVersion, schema } = countsOf(restored);
    if (userVersion !== m.userVersion || (m.schema && m.schema !== schema)) throw mismatch();
    if (!sameCounts(counts, m.counts)) throw new DrillError("count_mismatch", snap.file);
    const binding = snapshotBinding(m);
    return { name, file: snap.file, counts, ...(binding && {
      ...binding, checkedAt: Date.now(), integrity: "ok", restoredSha256: snap.compressed ? await sha256Of(restored) : sha256,
    }) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runDrill(opts: DrillOpts): Promise<DrillResult> {
  const checked: CheckedSnapshot[] = [];
  for (const name of opts.names) {
    try {
      checked.push(await drillOne(opts.dir, name));
    } catch (e) {
      if (e instanceof DrillError) return { ok: false, code: e.code, reason: e.message, name };
      return { ok: false, code: "error", reason: e instanceof Error ? e.message : String(e), name };
    }
  }
  return { ok: true, checked };
}

/** The child's argv (after `bun drill.ts`): every value its own entry. */
export function drillArgs(o: DrillOpts): string[] {
  return ["--dir", o.dir, "--names", o.names.join(",")];
}

export function parseDrillArgs(argv: string[]): DrillOpts | undefined {
  const f = flagsOf(argv);
  const dir = f?.get("--dir");
  const names = (f?.get("--names") ?? "").split(",").filter(Boolean);
  if (!f || f.size !== 2 || !dir?.startsWith("/") || !names.length || !names.every((n) => /^[a-z0-9][a-z0-9_]*$/.test(n))) return undefined;
  return { dir, names };
}

if (import.meta.main) {
  const o = parseDrillArgs(process.argv.slice(2));
  if (!o) {
    console.error(failLine("bad_args", "usage: drill.ts --dir <abs folder> --names <a,b>"));
    process.exit(1);
  }
  const r = await runDrill(o);
  if (!r.ok) {
    console.error(failLine(r.code, `${r.name ?? ""} ${r.reason}`));
    process.exit(1);
  }
  console.log(JSON.stringify(r));
}

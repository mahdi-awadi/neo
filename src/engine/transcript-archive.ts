// Transcript archive (WCCA W4, spec §3.8, §6.4, §6.5, ADR-0090). Before the CLI compacts (and may trim) a
// transcript, the PreCompact hook copies it to `<archive.dir>/<project>/<sessionId>/<at>-<trigger>.jsonl`
// (file 0600, folders 0700) and records a ledger row. Compression to `.jsonl.gz` runs in the background (streamed,
// sha256 over the gzip bytes, atomic rename), then the plain copy goes. The hook only waits for the copy, so it stays
// inside `engineTimeouts().archiveHookMs`. It never throws: a failure is an event plus one alert line per session and
// local day. Retention and the row→file naming live here; the archive is never searched (ADR-0067).
import { chmodSync, copyFileSync, createReadStream, createWriteStream, mkdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { TranscriptsCfg } from "./efficiency-cfg";
import type { Ledger } from "./ledger";
import type { SpendSource } from "./spend-sink";

const DAY_MS = 86_400_000;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** The sources whose runs archive, and so may let the CLI trim (spec §6.4). */
const ARCHIVED_SOURCES: readonly SpendSource[] = ["dispatch", "project", "loop", "replay"];
/** Bound on the in-memory session→row and alert maps (an engine lives for weeks). */
const MAP_CAP = 2000;

export interface ArchiveCtx { sessionId: string; folder: string; project: string; orderId?: string; todoId?: number; source: SpendSource }
export interface TaskFacts {
  branch?: string; head?: string; dirty: number; dirtySample: string[];
  plan?: { path: string; done: number; total: number }; todoId?: number; openDecisions: number; verifyMode?: string;
}
export type ArchiveLedger = Pick<Ledger, "insertArchive" | "updateArchive" | "archivesBefore" | "recordEvent">;
export interface ArchiveDeps {
  ledger: ArchiveLedger; cfg: () => TranscriptsCfg; now: () => number; facts: (c: ArchiveCtx) => TaskFacts;
  copy?: (src: string, dst: string) => void; compress?: (src: string, dst: string) => Promise<{ bytes: number; sha256: string }>;
  /** One line to the operator; called at most once per session and local day. */
  alert?: (line: string) => void;
}

// ---- module state ---------------------------------------------------------------------------------------------
const pending = new Set<Promise<void>>();
const newestRow = new Map<string, number>();
let alertDay = "";
const alerted = new Set<string>();

/** Resolves when every background compression started so far has finished. */
export async function archiveIdle(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

/** Clears the in-memory maps (tests, and a clean slate after a config reload). */
export function resetArchiveState(): void {
  newestRow.clear();
  alerted.clear();
  alertDay = "";
}

const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};
const seg = (s: string): string => {
  const clean = s.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return clean === "" ? "_" : clean.slice(0, 120);
};
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function remember(sessionId: string, id: number): void {
  newestRow.delete(sessionId);
  newestRow.set(sessionId, id);
  if (newestRow.size > MAP_CAP) newestRow.delete(newestRow.keys().next().value as string);
}

function fail(d: ArchiveDeps, c: ArchiveCtx, rowId: number | undefined, detail: string): void {
  try {
    d.ledger.recordEvent("transcript_archive_failed", { sessionId: c.sessionId, folder: c.folder, ...(c.orderId ? { orderId: c.orderId } : {}), data: { project: c.project, detail } });
  } catch { /* the failure report must not throw */ }
  try { if (rowId !== undefined) d.ledger.updateArchive(rowId, { state: "failed", detail }); } catch { /* ignore */ }
  try {
    const day = localDay(d.now());
    if (day !== alertDay) { alertDay = day; alerted.clear(); }
    if (alerted.has(c.sessionId)) return;
    if (alerted.size >= MAP_CAP) alerted.clear();
    alerted.add(c.sessionId);
    d.alert?.(`Transcript archive failed for ${c.project} session ${c.sessionId}: ${detail}`);
  } catch { /* ignore */ }
}

/** Default copy: the destination exists only as 0600. */
function defaultCopy(src: string, dst: string): void {
  copyFileSync(src, dst);
  chmodSync(dst, FILE_MODE);
}

/** Default compress: streamed gzip, sha256 over the gzip output, written to a temp file and renamed. */
async function defaultCompress(src: string, dst: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const tap = new Transform({ transform(chunk: Buffer, _enc, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); } });
  const tmp = `${dst}.tmp`;
  try {
    await pipeline(createReadStream(src), createGzip(), tap, createWriteStream(tmp, { mode: FILE_MODE }));
    chmodSync(tmp, FILE_MODE);
    renameSync(tmp, dst);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* none */ }
    throw e;
  }
  return { bytes, sha256: hash.digest("hex") };
}

export function preCompact(d: ArchiveDeps, c: ArchiveCtx): (i: { transcriptPath: string; trigger: "auto" | "manual" }) => Promise<void> {
  return async (i) => {
    let rowId: number | undefined;
    try {
      const cfg = d.cfg();
      if (!cfg.archive.enabled) return;
      const at = d.now();
      const dir = join(cfg.archive.dir, seg(c.project), seg(c.sessionId));
      const dst = join(dir, `${at}-${i.trigger}.jsonl`);
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      for (let p = dir; p.length > cfg.archive.dir.length; p = dirname(p)) chmodSync(p, DIR_MODE);
      const sourceBytes = statSync(i.transcriptPath).size;
      const tmp = `${dst}.part`;
      try { (d.copy ?? defaultCopy)(i.transcriptPath, tmp); renameSync(tmp, dst); } catch (e) { try { unlinkSync(tmp); } catch { /* none */ } throw e; }
      let facts: TaskFacts | undefined;
      try { facts = d.facts(c); } catch { /* facts are best effort */ }
      rowId = d.ledger.insertArchive({
        sdkSessionId: c.sessionId, folder: c.folder, project: c.project, ...(c.orderId ? { orderId: c.orderId } : {}),
        ...(c.todoId !== undefined ? { todoId: c.todoId } : {}), source: c.source, trigger: i.trigger, at, path: dst,
        state: "copied", sourceBytes, ...(facts ? { facts } : {}),
      });
      remember(c.sessionId, rowId);
      const id = rowId;
      const job: Promise<void> = (async () => {
        try {
          const out = await (d.compress ?? defaultCompress)(dst, `${dst}.gz`);
          d.ledger.updateArchive(id, { state: "compressed", bytes: out.bytes, sha256: out.sha256 });
          try { unlinkSync(dst); } catch { /* already gone */ }
        } catch (e) {
          fail(d, c, id, `compress: ${msg(e)}`);
        }
      })();
      pending.add(job);
      void job.finally(() => pending.delete(job));
    } catch (e) {
      fail(d, c, rowId, `copy: ${msg(e)}`);
    }
  };
}

/** What `compacted` needs: the ledger only. `ArchiveDeps` fits; so does a bare ledger when the archive is off. */
export interface CompactedDeps { ledger: Pick<Ledger, "recordEvent" | "updateArchive"> }

/** A compact boundary (spec C.6): records one `context_compacted` event whether or not the archive is on, then fills the
 *  pre and post tokens of the session's newest archive row, if it has one. Never throws. */
export function compacted(d: CompactedDeps, c: ArchiveCtx, m: { trigger: string; preTokens: number; postTokens?: number; durationMs?: number }): void {
  const id = newestRow.get(c.sessionId);
  try {
    d.ledger.recordEvent("context_compacted", {
      sessionId: c.sessionId, folder: c.folder, ...(c.orderId ? { orderId: c.orderId } : {}),
      data: {
        project: c.project, source: c.source, trigger: m.trigger, pre: m.preTokens,
        ...(m.postTokens !== undefined ? { post: m.postTokens } : {}),
        ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}), archived: id !== undefined,
      },
    });
  } catch { /* a diagnostic record must not break the run */ }
  try {
    if (id === undefined) return;
    d.ledger.updateArchive(id, { preTokens: m.preTokens, ...(m.postTokens !== undefined ? { postTokens: m.postTokens } : {}) });
  } catch { /* a diagnostic fill must not break the run */ }
}

/** Plain lines for the SessionStart hook; cut at `maxChars` with "…" (0 = no cap). */
export function compactFacts(f: TaskFacts, maxChars: number): string {
  const lines = [`Where this task stands after the compaction:`];
  if (f.branch || f.head) lines.push(`- git: branch ${f.branch ?? "?"}, head ${f.head ?? "?"}`);
  lines.push(`- uncommitted files: ${f.dirty}${f.dirtySample.length ? ` (${f.dirtySample.join(", ")})` : ""}`);
  if (f.plan) lines.push(`- plan: ${f.plan.path}, ${f.plan.done}/${f.plan.total} done`);
  if (f.todoId !== undefined) lines.push(`- todo: #${f.todoId}`);
  lines.push(`- open decisions: ${f.openDecisions}`);
  if (f.verifyMode) lines.push(`- verify mode: ${f.verifyMode}`);
  const out = lines.join("\n");
  return maxChars > 0 && out.length > maxChars ? `${out.slice(0, Math.max(0, maxChars - 1))}…` : out;
}

/** Remove the files and mark the rows older than `keepDays` (0 = keep). Missing files are fine. */
export function pruneArchives(d: ArchiveDeps): { removed: number } {
  const cfg = d.cfg();
  if (cfg.archive.keepDays <= 0) return { removed: 0 };
  let removed = 0;
  for (const r of d.ledger.archivesBefore(d.now() - cfg.archive.keepDays * DAY_MS)) {
    if (r.state === "pruned") continue;
    try {
      for (const f of [r.path, `${r.path}.gz`, `${r.path}.part`, `${r.path}.gz.tmp`]) {
        try { unlinkSync(f); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      }
      d.ledger.updateArchive(r.id, { state: "pruned" });
      removed++;
      try { rmdirSync(dirname(r.path)); } catch { /* not empty or gone */ }
    } catch { /* leave the row; the next pass retries */ }
  }
  return { removed };
}

/** Local trimming is allowed only where the archive is on and the path archives (spec §6.4). */
export function gcAllowed(cfg: TranscriptsCfg, source: SpendSource): boolean {
  return cfg.archive.enabled && cfg.localGc && ARCHIVED_SOURCES.includes(source);
}

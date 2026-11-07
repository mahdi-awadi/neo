/**
 * Provenance at index time (W7 spec §3.3, §6.3): the code references an entry names, anchored to the commit of the
 * entry's own date and re-checked when HEAD moves. `candidateRefs` runs inside `apply()` (pure, no git); the paths
 * step (`createPathChecker`) reads git only through the bounded `GitRead`, never inside a write transaction, and never
 * during a search. A read that fails leaves the row `pending` (retried next pass); a path that exists neither at the
 * anchor nor at HEAD is dropped.
 */
import type { GitRead } from "../git-read";
import type { HistoryCfg, ProvenanceCfg } from "./defaults";
import { findCodeRefs, lineWindowState, type CodeRef } from "./code-refs";
import { hashText } from "./extract";
import type { HeadMove } from "./repo-feed";
import type { HistoryStore, SourceInput, SourcePathResult, SourcePathRow } from "./store";

/** The code references of an entry that is to be anchored: none when provenance is off or the kind is not listed. */
export function candidateRefs(src: Pick<SourceInput, "kind" | "project" | "title"> & { text: string }, cfg: ProvenanceCfg, workRoot: string): CodeRef[] {
  if (!cfg.enabled || !cfg.kinds.includes(src.kind)) return [];
  const refs = findCodeRefs(`${src.title}\n${src.text}`, src.project, workRoot);
  return cfg.maxPathsPerSource > 0 ? refs.slice(0, cfg.maxPathsPerSource) : refs;
}

export interface PathCheckerDeps {
  read: GitRead;
  store: HistoryStore;
  cfg: HistoryCfg;
  /** Called before each repository and each row (the indexer's lock heartbeat; it may throw to stop the step). */
  beforeEach?: () => void;
}

export interface PathCheckReport { checked: number; stale: number; backlog: number }

type FileRead = { kind: "lines"; lines: string[] } | { kind: "absent" } | { kind: "error" };

// git's wording when the path (or the revision) is not there, as opposed to a timeout or a broken repository.
const ABSENT = /does not exist|exists on disk, but not in|not a valid object name|invalid object name|bad revision|unknown revision/i;
const trim = (l: string): string => l.replace(/\s+$/, "");

export function createPathChecker(d: PathCheckerDeps): { step(moves: HeadMove[], now: number): Promise<PathCheckReport> } {
  const { read, store } = d;

  async function readFile(folder: string, rev: string, path: string): Promise<FileRead> {
    const r = await read.git(folder, ["show", `${rev}:${path}`]);
    if (r.ok) return { kind: "lines", lines: r.out.split("\n") };
    return r.err && ABSENT.test(r.err) ? { kind: "absent" } : { kind: "error" };
  }

  async function step(moves: HeadMove[], now: number): Promise<PathCheckReport> {
    const limit = Math.max(1, d.cfg.provenance.checksPerPass);
    // 4. A move of HEAD marks the rows that name a changed file as pending again.
    store.transaction(() => {
      for (const m of moves) if (m.changed.length) store.touchSourcePaths(m.project, m.changed.map((c) => ({ path: c.path, ...(c.newPath ? { newPath: c.newPath } : {}) })));
    });
    const out: PathCheckReport = { checked: 0, stale: 0, backlog: 0 };
    const skip: string[] = [];
    // Per project and pass: HEAD and the first-parent log (kept for the pass).
    const heads = new Map<string, { head: string; log: Array<{ sha: string; at: number }> } | null>();
    const files = new Map<string, FileRead>();

    async function headOf(project: string): Promise<{ head: string; log: Array<{ sha: string; at: number }>; folder: string } | undefined> {
      const folder = store.repoHead(project)?.folder;
      if (!folder) return undefined;
      let h = heads.get(project);
      if (h === undefined) {
        const rev = await read.git(folder, ["rev-parse", "--verify", "HEAD"]);
        const log = rev.ok ? await read.git(folder, ["log", "--first-parent", "--format=%H %ct", "HEAD"]) : undefined;
        h = rev.ok && log?.ok
          ? {
              head: rev.out.trim(),
              log: log.out.split("\n").filter(Boolean).flatMap((l) => {
                const [sha, ct] = l.split(" ");
                const at = Number(ct) * 1000;
                return sha && Number.isFinite(at) ? [{ sha, at }] : [];
              }),
            }
          : null;
        heads.set(project, h);
      }
      return h ? { ...h, folder } : undefined;
    }

    async function cached(folder: string, rev: string, path: string): Promise<FileRead> {
      const key = `${folder}\0${rev}\0${path}`;
      let f = files.get(key);
      if (!f) files.set(key, (f = await readFile(folder, rev, path)));
      return f;
    }

    while (out.checked < limit) {
      const rows = store.pendingSourcePaths(Math.min(50, limit - out.checked), skip);
      if (!rows.length) break;
      for (const row of rows) {
        if (out.checked >= limit) break;
        d.beforeEach?.();
        if (skip.includes(row.project)) continue;
        const h = await headOf(row.project);
        if (!h) {
          skip.push(row.project);
          continue;
        }
        const res = await check(row, h, now);
        if (res === "error") {
          skip.push(row.project); // a failing repository does not starve the others; its rows stay pending
          continue;
        }
        out.checked++;
        if (res === "stale") out.stale++;
      }
    }
    out.backlog = store.countPendingSourcePaths();
    return out;

    async function check(row: SourcePathRow, h: { head: string; log: Array<{ sha: string; at: number }>; folder: string }, now: number): Promise<"ok" | "stale" | "error"> {
      const src = store.getSource(row.ref);
      // 1. Anchor: the newest first-parent commit at or before the entry's date. None (older than the history, or a
      // shallow clone) = unknown, never shown as stale.
      const anchor = row.anchor ?? (src ? h.log.find((c) => c.at <= src.at)?.sha : undefined);
      const atAnchor = anchor ? await cached(h.folder, anchor, row.path) : undefined;
      // 3. The file at HEAD: where a rename took it, else its own path.
      let headPath = row.path;
      let atHead: FileRead = await cached(h.folder, h.head, row.path);
      if (row.nowPath && row.nowPath !== row.path) {
        const moved = await cached(h.folder, h.head, row.nowPath);
        if (moved.kind !== "absent" || atHead.kind === "absent") {
          atHead = moved;
          headPath = row.nowPath;
        }
    }
    if (atHead.kind === "error" || atAnchor?.kind === "error") return "error";
    const anchorLines = atAnchor?.kind === "lines" ? atAnchor.lines : undefined;
    const headLines = atHead.kind === "lines" ? atHead.lines : undefined;
    if (!anchorLines && !headLines) {
      store.dropSourcePath(row); // the path never existed
      return "ok";
    }
    const w = lineWindowState(anchorLines, headLines, row.from, row.to);
    let state: SourcePathResult["state"] = w.state;
    let nowFrom = w.nowFrom;
    let nowTo = w.nowTo;
    const renamed = headPath !== row.path && headLines !== undefined;
    if (renamed && state === "ok") {
      state = "moved"; // same lines in a renamed file
      nowFrom = row.from;
      nowTo = row.to;
    }
    let anchorHash = row.anchorHash;
    if (anchor && anchorLines && !anchorHash) {
      if (row.from === 0) {
        const blob = await read.git(h.folder, ["rev-parse", `${anchor}:${row.path}`]);
        anchorHash = blob.ok ? blob.out.trim() : undefined;
      } else if (row.from <= row.to && row.to <= anchorLines.length) {
        anchorHash = hashText(anchorLines.slice(row.from - 1, row.to).map(trim).join("\n"));
      }
    }
    store.resolveSourcePath(row, {
      state, ...(anchor ? { anchor } : {}), ...(anchorHash ? { anchorHash } : {}),
      ...(renamed ? { nowPath: headPath } : {}),
      ...(state === "moved" && nowFrom !== undefined ? { nowFrom, nowTo: nowTo! } : {}),
      checkedHead: h.head, checkedAt: now,
    });
    return state === "changed" || state === "moved" || state === "gone" ? "stale" : "ok";
    }
  }

  return { step };
}

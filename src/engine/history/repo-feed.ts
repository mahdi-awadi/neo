/**
 * The repo feed (W7 spec §3.2, §5): commits, ADRs, CONTEXT.md terms and auto-memory notes of the tracked
 * repositories become history sources. Git is read only through the bounded `GitRead` (ADR-0084); notes only through
 * `NoteFs`. `next(now, budget)` is one bounded step and never throws: each repository is its own unit, and a read that
 * fails or times out leaves that repository's entries and cursors as they were (`fails` +1, one error record).
 *
 * The feed only READS and DECIDES. It returns ops (`put` / `gone` / `relink`) and a `commit(store)` closure for the
 * cursors; the indexer applies both in the transaction of the batch's last slice, so a crash never loses or repeats
 * work. ADRs and terms are read from the main checkout's HEAD (`git cat-file blob`), never from the working tree, so an
 * uncommitted edit is not indexed (S.14).
 */
import { join } from "node:path";
import type { GitRead } from "../git-read";
import type { Ledger, RunCommitRow } from "../ledger";
import { listMemoryNotes, type NoteFs } from "../memory-dir";
import type { TrailerValues } from "../trailers";
import type { HistoryCfg } from "./defaults";
import { hashText } from "./extract";
import { COMMIT_LOG_FORMAT, parseAdr, parseCommitLog, parseMemoryNote, parseTerms, type ParsedCommit } from "./repo-parse";
import { safeTitle, type SourceExtract } from "./sources";
import type { HistoryStore, RepoHeadRow, SourceMeta } from "./store";

export interface RepoTarget {
  project: string;
  /** The repository's main folder. */
  folder: string;
  /** The auto-memory folder; absent when auto-memory is off for the engine's workers. */
  memoryDir?: string;
}

export interface RepoFeedDeps {
  read: GitRead;
  targets(): Promise<RepoTarget[]>;
  ledger: Pick<Ledger, "runCommitsOf">;
  fs: NoteFs;
  store: HistoryStore;
  cfg: HistoryCfg;
  now(): number;
  /** Customer lane branches (`customerSessions.branchPrefix`, e.g. `customer/`): refs under `refs/heads/<prefix>` are
   *  never read, so a customer lane's commits cannot become history entries (the customer firewall). */
  excludeBranchPrefix?: string;
}

export type RepoOp =
  | { op: "put"; source: SourceExtract }
  /** Archived (ADR-0067 §4.4), never deleted. */
  | { op: "gone"; refs: string[] }
  | { op: "relink"; ref: string; meta: Partial<SourceMeta> };

export interface HeadMove {
  project: string;
  from?: string;
  to: string;
  changed: Array<{ path: string; status: "A" | "M" | "D" | "R"; newPath?: string }>;
}

export interface RepoError { project: string; step: string; code: "git_failed" | "timeout" | "unreadable" }

export interface RepoBatch {
  ops: RepoOp[];
  /** Cursor writes; the indexer runs it inside the transaction of the batch's last slice. */
  commit(store: HistoryStore): void;
  /** For the provenance re-check (§6.3). */
  moves: HeadMove[];
  /** Repo items still waiting (pending shas, changed files, repositories not yet scanned). */
  backlog: number;
  report: { scanned: number; failed: number; items: number };
  errors: RepoError[];
}

export interface RepoFeed {
  /** One bounded step over the due repositories. Never throws. */
  next(now: number, budget: number): Promise<RepoBatch>;
  /** The weekly check of the repository after `after` (project order), spec §5.3. Never throws. */
  check(after: string | undefined, now: number): Promise<{ batch: RepoBatch; project?: string; done: boolean }>;
}

// ---- Commit links (§6.4) ----------------------------------------------------------------------------------------

type Link = NonNullable<SourceMeta["link"]>;
const LINK_KEYS = ["link", "todo", "order", "thread"] as const;

const last = (v: string[]): string | undefined => v.at(-1);
const positiveInt = (s: string | undefined): number | undefined => {
  const n = s !== undefined && /^\d{1,15}$/.test(s) ? Number(s) : undefined;
  return n !== undefined && n > 0 ? n : undefined;
};

/** A `Neo-Trace` value (`m4f2`, `#m4f2`) as a thread id. */
function threadOf(v: string | undefined): number | undefined {
  const m = v === undefined ? null : /^#?m([0-9a-z]{1,12})$/i.exec(v.trim());
  const n = m ? parseInt(m[1]!, 36) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * How a commit ties to an order: a full Neo trailer set, a `run_commits` row, or both. `via: "both"` with
 * `agree: false` is a cherry-pick or a copied trailer. Returns the fields to set in the entry's meta (`link`, and
 * `thread`, `todo`, `order` from it); nothing when there is no link.
 */
export function commitLink(trailers: TrailerValues, rows: RunCommitRow[]): Pick<SourceMeta, "link" | "thread" | "todo" | "order"> {
  const thread = threadOf(last(trailers.trace));
  const todo = positiveInt(last(trailers.todo));
  const order = /^[0-9a-f]{8}$/i.test(last(trailers.order) ?? "") ? last(trailers.order)!.toLowerCase() : undefined;
  const planRaw = last(trailers.plan)?.trim().toLowerCase();
  const plan = planRaw === "none" ? null : positiveInt(planRaw);
  const full = last(trailers.trace) !== undefined && (todo !== undefined || order !== undefined) && plan !== undefined;
  const agrees = (r: RunCommitRow): boolean =>
    todo !== undefined ? r.todoId === todo : order !== undefined ? r.orderId.toLowerCase().startsWith(order) : true;
  const row = (full ? rows.find(agrees) : undefined) ?? rows[0];
  if (!full && !row) return {};
  let link: Link;
  if (full && !row) {
    link = { via: "trailer", agree: true, ...(thread !== undefined ? { thread } : {}), ...(todo !== undefined ? { todo } : {}), ...(order !== undefined && todo === undefined ? { order } : {}), plan: plan! };
  } else {
    const r = row!;
    link = {
      via: full ? "both" : "run", agree: full ? agrees(r) : true,
      ...(r.threadId !== undefined ? { thread: r.threadId } : thread !== undefined && full ? { thread } : {}),
      ...(r.todoId !== undefined ? { todo: r.todoId } : {}), order: r.orderId,
      ...(full ? { plan: plan! } : {}),
    };
  }
  return { link, ...(link.thread !== undefined ? { thread: link.thread } : {}), ...(link.todo !== undefined ? { todo: link.todo } : {}), ...(link.order !== undefined ? { order: link.order } : {}) };
}

/** `meta` with its link fields replaced by the link of `trailers` and `rows` (the commit's other fields stay). */
export function relinkedMeta(meta: SourceMeta, rows: RunCommitRow[]): SourceMeta {
  const out: SourceMeta = { ...meta };
  for (const k of LINK_KEYS) delete out[k];
  return { ...out, ...commitLink(meta.trailers ?? { trace: [], todo: [], order: [], plan: [] }, rows) };
}

// ---- The feed ---------------------------------------------------------------------------------------------------

class StepError extends Error {
  constructor(readonly step: string, readonly code: RepoError["code"]) { super(`${step}: ${code}`); }
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const PAGE = 100;
const WEEKLY_PAGE = 1000;
const SELECTORS: Record<string, string> = { "--branches": "refs/heads", "--remotes": "refs/remotes", "--tags": "refs/tags" };
const STATUS: Record<string, "A" | "M" | "D" | "R"> = { A: "A", M: "M", D: "D", R: "R", C: "A", T: "M" };
const GIT_ARGS = ["-c", "core.quotePath=false"];

const emptyBatch = (): RepoBatch => ({ ops: [], commit: () => {}, moves: [], backlog: 0, report: { scanned: 0, failed: 0, items: 0 }, errors: [] });
const cutBytes = (text: string, max: number): { text: string; cut: boolean } =>
  Buffer.byteLength(text) <= max ? { text, cut: false } : { text: Buffer.from(text).subarray(0, max).toString("utf8"), cut: true };

export function createRepoFeed(d: RepoFeedDeps): RepoFeed {
  const { store, cfg } = d;
  /** Projects whose file step ran out of budget: due again at once (in memory; a restart rescans on its schedule). */
  const pendingFiles = new Set<string>();

  async function git(folder: string, step: string, args: string[]): Promise<string> {
    const r = await d.read.git(folder, [...GIT_ARGS, ...args]);
    if (!r.ok) throw new StepError(step, r.err === "timeout" ? "timeout" : "git_failed");
    return r.out;
  }

  const customerRef = d.excludeBranchPrefix ? `refs/heads/${d.excludeBranchPrefix}` : undefined;

  async function readTips(folder: string): Promise<Record<string, string>> {
    const patterns = cfg.repos.commitRefs.map((s) => SELECTORS[s] ?? (s.startsWith("refs/") ? s : undefined)).filter((p): p is string => p !== undefined);
    if (!patterns.length) return {};
    const out = await git(folder, "tips", ["for-each-ref", "--format=%(objectname) %(refname)", ...patterns]);
    const tips: Record<string, string> = {};
    for (const line of out.split("\n")) {
      const m = /^([0-9a-f]{40}) (.+)$/.exec(line);
      if (m && !(customerRef && m[2]!.startsWith(customerRef))) tips[m[2]!] = m[1]!;
    }
    return tips;
  }

  async function revList(folder: string, step: string, include: string[], exclude: string[]): Promise<string[]> {
    if (!include.length) return [];
    const base = ["rev-list", ...(cfg.repos.merges ? [] : ["--no-merges"]), ...include];
    let r = await d.read.git(folder, [...GIT_ARGS, ...base, ...(exclude.length ? ["--not", ...exclude] : [])]);
    // The old tips may be gone from the object store (gc): list everything the new tips reach instead.
    if (!r.ok && exclude.length && r.err !== "timeout") r = await d.read.git(folder, [...GIT_ARGS, ...base]);
    if (!r.ok) throw new StepError(step, r.err === "timeout" ? "timeout" : "git_failed");
    return r.out.split("\n").filter((s) => FULL_SHA.test(s));
  }

  const commitRef = (project: string, sha: string): string => `commit:${project}/${sha}`;

  // ---- Commits -----------------------------------------------------------------------------------------------

  function commitSource(project: string, folder: string, c: ParsedCommit, rows: RunCommitRow[]): SourceExtract {
    const at = c.at * 1000;
    const ref = commitRef(project, c.sha);
    const text = [
      c.subject, c.body, `commit ${c.sha} · ${c.author} · ${new Date(at).toISOString()}`,
      c.files.length ? `files: ${c.files.join(", ")}` : "",
    ].map((s) => s.trim()).filter(Boolean).join("\n\n");
    const title = safeTitle(c.subject, "commit", c.sha.slice(0, 12));
    const any = Object.values(c.trailers).some((v) => v.length);
    const stable: SourceMeta = { commits: [c.sha] };
    const meta: SourceMeta = { ...stable, ...(any ? { trailers: c.trailers } : {}), ...commitLink(c.trailers, rows) };
    // The link is not in the hash: a `run_commits` row arriving later relinks the entry (indexer), it does not rewrite it.
    return { ref, kind: "commit", project, at, title, hash: hashText(JSON.stringify(["commit", project, at, title, stable, text])), meta, text };
  }

  async function readPage(folder: string, shas: string[]): Promise<ParsedCommit[]> {
    const r = await d.read.git(folder, [...GIT_ARGS, "log", "--no-walk=unsorted", "--name-only", `--format=${COMMIT_LOG_FORMAT}`, ...shas]);
    if (r.ok) return parseCommitLog(r.out);
    if (r.err === "timeout") throw new StepError("commits", "timeout");
    if (shas.length === 1) return []; // an object that cannot be read now is skipped, not retried for ever
    const out: ParsedCommit[] = [];
    for (const sha of shas) out.push(...(await readPage(folder, [sha])));
    return out;
  }

  // ---- Files at HEAD -----------------------------------------------------------------------------------------

  const adrGlobs = cfg.repos.adrGlobs.map((g) => new Bun.Glob(g));
  const termGlobs = cfg.repos.termFiles.map((g) => new Bun.Glob(g));
  const kindOf = (path: string): "adr" | "term" | undefined =>
    adrGlobs.some((g) => g.match(path)) ? "adr" : termGlobs.some((g) => g.match(path)) ? "term" : undefined;

  async function lsTree(folder: string, head: string): Promise<Array<{ path: string; blob: string; kind: "adr" | "term" }>> {
    // `git ls-tree` takes no pathspec magic (`:(glob)`), so the whole tree is listed and the globs match here.
    const out = await git(folder, "files", ["ls-tree", "-r", "-z", head]);
    const files: Array<{ path: string; blob: string; kind: "adr" | "term" }> = [];
    for (const rec of out.split("\0")) {
      const m = /^\d+ blob ([0-9a-f]{40})\t(.+)$/s.exec(rec);
      const kind = m ? kindOf(m[2]!) : undefined;
      if (m && kind) files.push({ path: m[2]!, blob: m[1]!, kind });
    }
    return files;
  }

  async function diffMove(project: string, folder: string, from: string | undefined, to: string): Promise<HeadMove> {
    const move: HeadMove = { project, ...(from ? { from } : {}), to, changed: [] };
    if (!from) return move;
    try {
      const t = (await git(folder, "files", ["diff", "--name-status", "-M", "-z", from, to])).split("\0");
      for (let i = 0; i < t.length;) {
        const status = STATUS[t[i]?.[0] ?? ""];
        if (!status || t[i + 1] === undefined) { i++; continue; }
        if (status === "R") { move.changed.push({ path: t[i + 1]!, status, ...(t[i + 2] !== undefined ? { newPath: t[i + 2]! } : {}) }); i += 3; }
        else { move.changed.push({ path: t[i + 1]!, status }); i += 2; }
      }
    } catch {
      // the old head is not reachable any more: no move is known; the provenance step re-checks on its own schedule
    }
    return move;
  }

  /** The newest commit that changed `path` and the commit time of the one that added it. */
  async function history(folder: string, head: string, path: string): Promise<{ changedIn?: string; changedAt: number; addedAt: number }> {
    const lines = (await git(folder, "files", ["log", "--format=%H %ct", head, "--", path])).split("\n").filter(Boolean);
    const parse = (l: string | undefined) => { const [sha, ct] = (l ?? "").split(" "); return { sha: sha || undefined, at: Number(ct) * 1000 || 0 }; };
    const newest = parse(lines[0]);
    return { ...(newest.sha ? { changedIn: newest.sha } : {}), changedAt: newest.at, addedAt: parse(lines.at(-1)).at || newest.at };
  }

  function repoSource(
    kind: "adr" | "term" | "memory", ref: string, project: string, f: { at: number; title: string; text: string; stable: SourceMeta; volatile?: SourceMeta; hashAt: boolean },
  ): SourceExtract {
    const title = safeTitle(f.title, kind, ref.slice(ref.indexOf("/") + 1));
    const hash = hashText(JSON.stringify([kind, project, f.hashAt ? f.at : null, title, f.stable, f.text]));
    return { ref, kind, project, at: f.at, title, hash, meta: { ...f.stable, ...f.volatile }, text: f.text };
  }

  // ---- One repository ----------------------------------------------------------------------------------------

  interface Part {
    ops: RepoOp[];
    writes: Array<(s: HistoryStore) => void>;
    moves: HeadMove[];
    items: number;
    backlog: number;
  }

  async function scanOne(t: RepoTarget, head: RepoHeadRow | undefined, now: number, budget: number): Promise<Part> {
    const { project, folder } = t;
    const part: Part = { ops: [], writes: [], moves: [], items: 0, backlog: 0 };
    const tips = await readTips(folder);
    const oldTips = head?.tips ?? {};
    const oldSet = new Set(Object.values(oldTips));
    const newSet = new Set(Object.values(tips));
    const same = Object.keys(tips).length === Object.keys(oldTips).length && Object.entries(tips).every(([k, v]) => oldTips[k] === v);

    // 2. Branch tips: new commits, and the ones no branch reaches now.
    let discovered: string[] = [];
    if (!same) {
      const fresh = [...newSet].filter((s) => !oldSet.has(s));
      discovered = await revList(folder, "tips", fresh, [...oldSet]);
      if (oldSet.size && newSet.size) {
        const lost = await revList(folder, "tips", [...oldSet], [...newSet]).catch(() => [] as string[]);
        const refs = lost.map((s) => commitRef(project, s)).filter((r) => { const s = store.getSource(r); return s !== undefined && s.goneAt === undefined; });
        if (refs.length) {
          for (const ref of refs) part.ops.push({ op: "relink", ref, meta: { unreachable: true } });
          part.ops.push({ op: "gone", refs });
        }
      }
    }

    // 3. Commit pages.
    const stored = store.repoWalk(project, budget);
    const queue = [...stored, ...discovered.filter((s) => !stored.includes(s))];
    const take = queue.slice(0, Math.max(0, budget));
    const storedSet = new Set(stored);
    const deferred = queue.slice(take.length).filter((s) => !storedSet.has(s));
    for (let i = 0; i < take.length; i += PAGE) {
      const shas = take.slice(i, i + PAGE);
      const rows = new Map<string, RunCommitRow[]>();
      for (const r of d.ledger.runCommitsOf(folder, shas)) rows.set(r.sha, [...(rows.get(r.sha) ?? []), r]);
      for (const c of await readPage(folder, shas)) part.ops.push({ op: "put", source: commitSource(project, folder, c, rows.get(c.sha) ?? []) });
    }
    part.items += take.length;
    const processedStored = take.filter((s) => storedSet.has(s));
    const storedTotal = store.repoWalkCount(project);
    part.backlog += storedTotal - processedStored.length + deferred.length;

    // 4. ADR and term files at HEAD.
    let filesHead = head?.filesHead;
    let filesDone = true;
    const fileRef = cfg.repos.fileRefs[project] ?? "HEAD";
    if (Object.keys(tips).length > 0 && !fileRef.startsWith("-")) {
      const headSha = (await git(folder, "files", ["rev-parse", "--verify", "--quiet", `${fileRef}^{commit}`])).trim();
      if (FULL_SHA.test(headSha) && (headSha !== head?.filesHead || pendingFiles.has(project))) {
        const known = new Map(store.repoFiles(project).filter((f) => f.kind !== "memory").map((f) => [f.path, f]));
        const files = await lsTree(folder, headSha);
        const present = new Set(files.map((f) => f.path));
        const toRead = files.filter((f) => known.get(f.path)?.sig !== f.blob);
        const room = Math.max(0, budget - part.items);
        const now_ = toRead.slice(0, room);
        filesDone = now_.length === toRead.length;
        for (const f of known.values()) {
          if (present.has(f.path)) continue;
          part.ops.push({ op: "gone", refs: f.refs });
          part.writes.push((s) => s.dropRepoFile(project, f.path));
        }
        for (const f of now_) {
          const text = await git(folder, "files", ["cat-file", "blob", f.blob]);
          const h = await history(folder, headSha, f.path);
          const refs = f.kind === "adr" ? adrOps(part, project, f.path, text, headSha, h) : termOps(part, project, f.path, text, headSha, h);
          for (const old of known.get(f.path)?.refs ?? []) if (!refs.includes(old)) part.ops.push({ op: "gone", refs: [old] });
          part.writes.push((s) => s.putRepoFile({ project, path: f.path, kind: f.kind, sig: f.blob, refs, seenAt: now }));
        }
        part.items += now_.length;
        part.backlog += toRead.length - now_.length;
        if (filesDone) {
          part.moves.push(await diffMove(project, folder, head?.filesHead, headSha));
          filesHead = headSha;
          pendingFiles.delete(project);
        } else {
          pendingFiles.add(project);
        }
      }
    }

    // 5. Auto-memory notes.
    if (cfg.repos.memory && t.memoryDir) part.items += memoryOps(part, project, t.memoryDir, now);

    // 6. Cursors, in the transaction of the batch's last slice.
    part.writes.push((s) => {
      s.dropRepoWalk(project, processedStored);
      s.addRepoWalk(project, deferred);
      s.putRepoHead({ project, folder, tips, ...(filesHead ? { filesHead } : {}), scannedAt: now, okAt: now, fails: 0 });
    });
    return part;
  }

  function adrOps(part: Part, project: string, path: string, raw: string, readAt: string, h: { changedIn?: string; addedAt: number }): string[] {
    const { text, cut } = cutBytes(raw, cfg.sources.planMaxBytes);
    const a = parseAdr(path, text);
    const ref = `adr:${project}/${path}`;
    const stable: SourceMeta = {
      ...(a.number ? { adr: a.number } : {}), status: a.status, supersededBy: a.supersededBy, supersedes: a.supersedes, file: path, readAt,
      ...(h.changedIn ? { changedIn: h.changedIn } : {}), ...(cut ? { cut: true } : {}),
    };
    part.ops.push({ op: "put", source: repoSource("adr", ref, project, { at: h.addedAt, title: a.title, text, stable, hashAt: true }) });
    return [ref];
  }

  function termOps(part: Part, project: string, path: string, raw: string, readAt: string, h: { changedIn?: string; changedAt: number }): string[] {
    const refs: string[] = [];
    for (const t of parseTerms(path, cutBytes(raw, cfg.sources.planMaxBytes).text)) {
      const ref = `term:${project}/${path}#${t.slug}`;
      refs.push(ref);
      const title = t.qualifier ? `${t.term} (${t.qualifier})` : t.term;
      const text = [title, t.section ?? "", t.text].map((s) => s.trim()).filter(Boolean).join("\n\n");
      const x = repoSource("term", ref, project, {
        at: h.changedAt, title, text, stable: { file: path }, volatile: { readAt, ...(h.changedIn ? { changedIn: h.changedIn } : {}) }, hashAt: false,
      });
      const ex = store.getSource(ref);
      // An unchanged term keeps its entry and its `at` when the file changes elsewhere.
      if (ex && ex.hash === x.hash && ex.goneAt === undefined) part.ops.push({ op: "relink", ref, meta: x.meta });
      else part.ops.push({ op: "put", source: x });
    }
    return refs;
  }

  /** Notes of the auto-memory folder; returns the notes read. A missing folder is no error (no notes yet). */
  function memoryOps(part: Part, project: string, dir: string, now: number): number {
    const known = new Map(store.repoFiles(project).filter((f) => f.kind === "memory").map((f) => [f.path, f]));
    const seen = new Set<string>();
    let read = 0;
    const root = d.fs.realpath(dir);
    for (const n of listMemoryNotes(dir, d.fs)) {
      const path = join(dir, n.file);
      const st = d.fs.stat(path);
      const real = d.fs.realpath(path);
      if (!st || !st.file || st.symlink || !root || !real || !real.startsWith(`${root}/`)) continue;
      seen.add(n.file);
      const sig = `${st.size}:${st.mtimeMs}`;
      if (known.get(n.file)?.sig === sig) continue;
      const text = d.fs.read(path, cfg.sources.planMaxBytes);
      if (text === undefined) { seen.delete(n.file); continue; }
      const p = parseMemoryNote(n.file, text);
      const firstLine = p.body.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim();
      const title = p.description ?? p.name ?? firstLine ?? n.file;
      const ref = `memory:${project}/${n.file}`;
      const body = [p.description ?? "", p.body].map((s) => s.trim()).filter(Boolean).join("\n\n");
      part.ops.push({ op: "put", source: repoSource("memory", ref, project, { at: Math.trunc(p.modified ?? st.mtimeMs), title, text: body || title, stable: { file: n.file, noteType: p.type }, hashAt: true }) });
      part.writes.push((s) => s.putRepoFile({ project, path: n.file, kind: "memory", sig, refs: [ref], seenAt: now }));
      read++;
    }
    for (const f of known.values()) {
      if (seen.has(f.path)) continue;
      for (const ref of f.refs) part.ops.push({ op: "relink", ref, meta: { fileMissing: true } });
      part.ops.push({ op: "gone", refs: f.refs });
      part.writes.push((s) => s.dropRepoFile(project, f.path));
    }
    return read;
  }

  // ---- The step ----------------------------------------------------------------------------------------------

  const errorOf = (project: string, e: unknown): RepoError =>
    e instanceof StepError ? { project, step: e.step, code: e.code } : { project, step: "scan", code: "unreadable" };

  function join_(batch: RepoBatch, part: Part): void {
    batch.ops.push(...part.ops);
    batch.moves.push(...part.moves);
    batch.backlog += part.backlog;
    batch.report.items += part.items;
    const prev = batch.commit;
    batch.commit = (s) => { prev(s); for (const w of part.writes) w(s); };
  }

  function failed(batch: RepoBatch, t: RepoTarget, head: RepoHeadRow | undefined, e: unknown, now: number): void {
    batch.report.failed++;
    batch.errors.push(errorOf(t.project, e));
    const prev = batch.commit;
    // Entries and cursors stay as they were; only the failure count and the scan time move.
    batch.commit = (s) => { prev(s); s.putRepoHead({ project: t.project, folder: t.folder, tips: head?.tips ?? {}, ...(head?.filesHead ? { filesHead: head.filesHead } : {}), ...(head?.okAt ? { okAt: head.okAt } : {}), scannedAt: now, fails: (head?.fails ?? 0) + 1 }); };
  }

  async function next(now: number, budget: number): Promise<RepoBatch> {
    const batch = emptyBatch();
    try {
      const targets = await d.targets();
      const heads = new Map(store.repoHeads().map((h) => [h.project, h]));
      const due = targets
        .filter((t) => {
          const h = heads.get(t.project);
          return !h || h.scannedAt === undefined || now - h.scannedAt >= cfg.repos.scanEveryMs || store.repoWalkCount(t.project) > 0 || pendingFiles.has(t.project);
        })
        .sort((a, b) => (heads.get(a.project)?.scannedAt ?? -1) - (heads.get(b.project)?.scannedAt ?? -1) || a.project.localeCompare(b.project));
      let left = Math.max(1, budget);
      for (const [i, t] of due.entries()) {
        if (left <= 0) { batch.backlog += due.length - i; break; }
        const head = heads.get(t.project);
        try {
          const part = await scanOne(t, head, now, left);
          join_(batch, part);
          left -= part.items;
          batch.report.scanned++;
        } catch (e) {
          failed(batch, t, head, e, now);
        }
      }
    } catch {
      // targets could not be listed: nothing to do this pass
    }
    return batch;
  }

  // ---- The weekly check (§5.3) -------------------------------------------------------------------------------

  const KINDS_PREFIX = ["commit", "adr", "term", "memory"] as const;

  function liveRefs(kind: string, project: string): string[] {
    const prefix = `${kind}:${project}/`;
    const out: string[] = [];
    for (let after: string | undefined = prefix; ;) {
      const page = store.listRefs([kind], after, WEEKLY_PAGE);
      for (const ref of page) if (ref.startsWith(prefix)) out.push(ref);
      if (page.length < WEEKLY_PAGE || !page.at(-1)!.startsWith(prefix)) return out;
      after = page.at(-1);
    }
  }

  async function checkOne(project: string, t: RepoTarget | undefined, head: RepoHeadRow | undefined, now: number): Promise<Part> {
    const part: Part = { ops: [], writes: [], moves: [], items: 0, backlog: 0 };
    const folder = t?.folder ?? head?.folder;
    if (!folder || !d.fs.stat(folder)) {
      // The repository is gone: its entries are archived, never deleted.
      const refs = KINDS_PREFIX.flatMap((k) => liveRefs(k, project));
      if (refs.length) part.ops.push({ op: "gone", refs });
      part.items = refs.length;
      return part;
    }
    if (!t) return part; // excluded from the feed, but its folder exists: its entries stay
    const tips = await readTips(folder);
    const listed = await revList(folder, "weekly", [...new Set(Object.values(tips))], []);
    const listedSet = new Set(listed);
    const live = liveRefs("commit", project);
    const prefix = `commit:${project}/`;
    const lost = live.filter((r) => !listedSet.has(r.slice(prefix.length)));
    if (lost.length) {
      for (const ref of lost) part.ops.push({ op: "relink", ref, meta: { unreachable: true } });
      part.ops.push({ op: "gone", refs: lost });
    }
    const refs = listed.map((s) => commitRef(project, s));
    const missing: string[] = [];
    for (let i = 0; i < refs.length; i += 500) {
      const chunk = refs.slice(i, i + 500);
      const stones = store.tombstoned(chunk);
      for (const ref of chunk) {
        const s = store.getSource(ref);
        if (!stones.has(ref) && (!s || s.goneAt !== undefined)) missing.push(ref.slice(prefix.length));
      }
    }
    part.items = lost.length + missing.length;
    part.writes.push((s) => {
      s.addRepoWalk(project, missing);
      // Every file signature is read again at the next scan.
      s.resetRepoFileSigs(project);
      const h = s.repoHead(project);
      if (h?.filesHead) s.putRepoHead({ ...h, filesHead: undefined });
    });
    void now;
    return part;
  }

  async function check(after: string | undefined, now: number) {
    const batch = emptyBatch();
    try {
      const targets = new Map((await d.targets()).map((t) => [t.project, t]));
      const heads = new Map(store.repoHeads().map((h) => [h.project, h]));
      const names = [...new Set([...targets.keys(), ...heads.keys()])].sort();
      const project = names.find((n) => after === undefined || n > after);
      if (project === undefined) return { batch, done: true };
      try {
        join_(batch, await checkOne(project, targets.get(project), heads.get(project), now));
        batch.report.scanned++;
      } catch (e) {
        batch.report.failed++;
        batch.errors.push(errorOf(project, e));
      }
      return { batch, project, done: names.at(-1) === project };
    } catch {
      return { batch, done: true };
    }
  }

  return { next, check };
}

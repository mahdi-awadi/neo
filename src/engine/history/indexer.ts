// The task history's indexer (ADR-0067 Decision 4, spec "The indexer"): one pass reads the ledger's change
// feed from its own cursor, walks the source tables when a reconcile is due (the first start, a feed gap,
// the weekly cron), extracts each row (sources.ts, through the firewall), writes the changed ones to
// `history.db` in slices of at most `sliceRows` rows per transaction, embeds the chunks that have no vector
// (a query in flight goes first; a timed-out batch is halved and sent again, and grows back after
// `indexer.embedGrowAfter` full successes), uploads the points that wait, sends the queued point deletes, re-uploads
// on drift without embedding, and retires an old model tag. A pass is single-flight, stops when another
// process holds the writer lock, catches the error of each step and goes on with the next, and always
// returns an `IndexReport`. A pass may outlast `store.lockStaleMs`, so it renews the lock before each write
// and before each outside call: after a long wait it writes only while it still holds the lock, and stops
// (`locked`) when another process took it over. Events carry ids, counts and codes only.
import { basename } from "node:path";
import type { HistoryFeedRow, HistoryOrderRow, HistoryTable, Ledger } from "../ledger";
import { cronDueBetween } from "../trigger";
import type { HistoryCfg } from "./defaults";
import type { Embedder } from "./embedder";
import type { GitRead } from "../git-read";
import { candidateRefs, createPathChecker, markChangedPaths } from "./provenance";
import { relinkedMeta, type RepoBatch, type RepoFeed, type RepoOp } from "./repo-feed";
import { paragraphHashes } from "./extract";
import { countRule, type FirewallCounts, type FirewallRule } from "./firewall";
import type { MeaningOffReason, QueryGate } from "./services";
import { extractSource, ledgerLookups, ownBrief, prepareChunks, safeCommits, sameWorkRefs, type SourceCtx, type SourceExtract } from "./sources";
import type { ChunkInput, HistoryKind, HistoryStore, SourceMeta, SourceRow } from "./store";
import { pointFits, type Point, type VectorIndex, type VectorProbe } from "./vector-index";

export interface ServiceReport {
  state: "up" | "down" | "off";
  /** When the service entered this state (ms). */
  since: number;
  reason?: MeaningOffReason;
}

export interface IndexReport {
  ms: number;
  feed: { read: number; cursor: number; gap: boolean };
  sources: { indexed: number; unchanged: number; archived: number; skippedFirewall: number; removedFirewall: number };
  chunks: { added: number; changed: number; deleted: number; skippedSecret: number };
  embedded: number;
  uploaded: number;
  pointsDeleted: number;
  /** The repo step (W7 §5): repositories scanned and failed, items put, and what still waits. */
  repos: { scanned: number; failed: number; items: number; backlog: number };
  reconcile?: { reason: ReconcileReason; done: boolean; position: string };
  embedder: ServiceReport;
  vectors: ServiceReport;
  /** Present while writes to the vector store are failing independently of reads. */
  upload?: ServiceReport;
  backlog: { feed: number; toEmbed: number; toUpload: number; pendingDeletes: number };
  coverage: number;
  /** Another process holds the writer lock: this pass did nothing, or stopped where it lost the lock. */
  locked?: boolean;
}

/** `added`: a table the index did not walk yet (W7 §5.5) is walked alone. */
export type ReconcileReason = "first" | "gap" | "weekly" | "added";

/** One `history_repo_error` event per project per this long. */
const REPO_ERROR_EVERY_MS = 3_600_000;

export interface IndexerDeps {
  store: HistoryStore;
  ledger: Pick<Ledger, "historyFeed" | "historyFeedBounds" | "historyRows" | "historyScan" | "historyLineage" | "historyFolderOrders" | "threadById" | "runCommitsForOrder" | "runCommitsOf" | "todosForIncident">;
  /** The repo feed (commits, ADRs, terms, auto-memory notes). Absent, or `history.repos.enabled` off = no repo step. */
  repoFeed?: RepoFeed;
  /** The bounded git reader of the paths step (code references, W7 §6.3). Absent, or `history.provenance.enabled` off = no paths step. */
  gitRead?: GitRead;
  cfg: HistoryCfg;
  /** `observability.prodTelemetry`, read at each pass; absent = `"never"` (a production incident's text is not indexed). */
  prodTelemetry?: () => "never" | "redacted";
  workRoot: string;
  embedder: Embedder;
  vectors: VectorIndex;
  /** The next model during a model change: its own embedder, and its collection's index. */
  next?: { embedder: Embedder; vectors: VectorIndex };
  events: (kind: string, data: Record<string, unknown>) => void;
  gate: QueryGate;
  /** This process (the writer lock's owner). */
  pid: number;
  /** The time of each lock heartbeat during a pass; default the pass's `now` plus the time it has run. */
  clock?: () => number;
}

export interface Indexer {
  /** One pass, single-flight: a call while a pass runs gets that pass's report. Never throws. */
  tick(now: number): Promise<IndexReport>;
  /** The newest report, if a pass ran. */
  latest(): IndexReport | undefined;
  /** The services as the newest pass saw them. */
  services(): { embedder: ServiceReport; vectors: ServiceReport; upload?: ServiceReport };
}

/** The ledger tables in the order a reconcile walks them, the ref prefixes of a row and the kinds it gives. */
const TABLES: HistoryTable[] = ["orders", "outcomes", "project_todos", "plans", "attention_items", "decisions", "messages", "incidents", "causes"];
/** The tables every reconcile walked before W7: a store with no `reconcile.tables` has walked these. */
const LEGACY_TABLES: HistoryTable[] = TABLES.slice(0, 7);
const REF_PREFIXES: Record<HistoryTable, string[]> = {
  orders: ["order"], outcomes: ["result"], project_todos: ["todo"], plans: ["plan"], attention_items: ["note", "att"], decisions: ["dec"], messages: ["msg"],
  incidents: ["inc"], causes: ["cause"], run_commits: [],
};
const KINDS_OF: Record<HistoryTable, HistoryKind[]> = {
  orders: ["order"], outcomes: ["result"], project_todos: ["todo"], plans: ["plan"], attention_items: ["note", "attention"], decisions: ["decision"], messages: ["message", "digest"],
  incidents: ["incident"], causes: ["cause"], run_commits: [], // run_commits: no entry of its own, never walked
};
/** The tables whose briefs count toward boilerplate, and the text each counts. */
const COUNTED: Partial<Record<HistoryTable, (row: unknown) => string>> = {
  orders: (r) => (r as HistoryOrderRow).task,
  project_todos: (r) => (r as { brief: string }).brief,
};

const K = {
  cursor: "feed.cursor",
  reconcile: "reconcile",
  tables: "reconcile.tables",
  firstDone: "reconcile.first",
  checked: "reconcile.checked",
  activeTag: "tag.active",
  retiring: "tag.retiring",
} as const;

const DAY = 86_400_000;

interface ReconcileState {
  reason: ReconcileReason;
  phase: "count" | "walk" | "gone" | "repos" | "orphans" | "missing";
  /** Index into TABLES (count/walk/gone). */
  t: number;
  /** Only these tables are walked (reason `added`). */
  only?: HistoryTable[];
  /** The last key, ref or Qdrant offset done in this phase. */
  after?: string;
  rows: number;
  /** Points the weekly sweep found missing in Qdrant and sent again. */
  resent?: number;
}

/** What one ledger row asks of `history.db`. */
type Op =
  | { op: "put"; source: SourceExtract }
  | { op: "drop"; ref: string; rule?: FirewallRule }
  | { op: "skip"; rule?: FirewallRule }
  | { op: "gone"; refs: string[] }
  /** Rewrite a stored source's meta, keeping its chunks (no new vector). */
  | { op: "relink"; ref: string; make: (ex: SourceRow) => SourceMeta | undefined };

interface Item {
  table: HistoryTable;
  key: string;
  /** The row when it was already read; `null` = read and absent. */
  row?: unknown;
}

interface Lane {
  role: "active" | "next";
  embedder: Embedder;
  vectors: VectorIndex;
  emb: ServiceReport;
  vec: ServiceReport;
  indexesReady: boolean;
  /** Texts per embed request now: `embedder.batch`, halved on each timeout, doubled back on a streak. */
  batch: number;
  /** Consecutive successful requests that filled this `batch`. */
  streak: number;
}

const OFF_REASONS = new Set<MeaningOffReason>(["not_configured", "config_refused", "embedder_refused", "embedder_wrong_model", "vectors_refused", "vectors_key_rejected", "collection_missing"]);
const stateOf = (reason: MeaningOffReason): "down" | "off" => (OFF_REASONS.has(reason) ? "off" : "down");
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Another process took the writer lock during this pass: the pass stops before its next write. */
class LockLost extends Error {}
const keyOf = (ref: string): string => ref.slice(ref.indexOf(":") + 1);

export { cronDueBetween };

/** A report with no work and both services off: the start of each pass, and what a pass that cannot run gives. */
export function emptyIndexReport(): IndexReport {
  return {
    ms: 0,
    feed: { read: 0, cursor: 0, gap: false },
    sources: { indexed: 0, unchanged: 0, archived: 0, skippedFirewall: 0, removedFirewall: 0 },
    chunks: { added: 0, changed: 0, deleted: 0, skippedSecret: 0 },
    embedded: 0,
    uploaded: 0,
    pointsDeleted: 0,
    repos: { scanned: 0, failed: 0, items: 0, backlog: 0 },
    embedder: { state: "off", since: 0 },
    vectors: { state: "off", since: 0 },
    backlog: { feed: 0, toEmbed: 0, toUpload: 0, pendingDeletes: 0 },
    coverage: 0,
  };
}

export function createIndexer(deps: IndexerDeps): Indexer {
  const { store, ledger, cfg, events } = deps;
  const kinds = new Set(cfg.sources.kinds);
  const lane = (role: Lane["role"], embedder: Embedder, vectors: VectorIndex): Lane => ({
    role, embedder, vectors, emb: { state: "off", since: 0 }, vec: { state: "off", since: 0 }, indexesReady: false,
    batch: Math.max(1, cfg.embedder.batch), streak: 0,
  });
  const active = lane("active", deps.embedder, deps.vectors);
  const lanes: Lane[] = [active, ...(deps.next ? [lane("next", deps.next.embedder, deps.next.vectors)] : [])];
  let running: Promise<IndexReport> | undefined;
  let latest: IndexReport | undefined;
  /** Set while uploads fail (a throw, or a point that cannot be built), from the first failing pass. */
  let uploadDown: ServiceReport | undefined;
  const uploadFailed = (now: number): void => {
    uploadDown ??= { state: "down", since: now, reason: "upload_failed" };
  };
  /** The heartbeat clock of the pass that runs. */
  let clock: () => number = Date.now;

  /** Renew the writer lock (a heartbeat), or throw `LockLost` when another process holds it now. Called
   *  before each write and each outside call, never inside a transaction. */
  function hold(): void {
    if (!store.takeLock(deps.pid, clock()).ok) throw new LockLost();
  }

  // ── Service states ──────────────────────────────────────────────────────────────────────────────────

  function setService(l: Lane, which: "emb" | "vec", next: { state: "up" } | { state: "down" | "off"; reason: MeaningOffReason }, now: number): void {
    if (which === "emb" && next.state !== "up") l.streak = 0;
    const prev = l[which];
    const reason = next.state === "up" ? undefined : next.reason;
    if (prev.state === next.state && prev.reason === reason && prev.since !== 0) return;
    l[which] = { state: next.state, since: now, ...(reason ? { reason } : {}) };
    if (next.state !== "up") events(which === "emb" ? "history_embed_error" : "history_vectors_error", { model: l.role, state: next.state, reason });
  }

  // ── Extraction and writes ───────────────────────────────────────────────────────────────────────────

  function sourceCtx(boilerplate: ReadonlySet<string>): SourceCtx & { look: ReturnType<typeof ledgerLookups> } {
    return { look: ledgerLookups(ledger, cfg.sources), workRoot: deps.workRoot, cfg: cfg.sources, boilerplate, prodTelemetry: deps.prodTelemetry?.() ?? "never" };
  }

  function opOf(item: Item, ctx: SourceCtx): Op {
    if (item.row === null || item.row === undefined) return { op: "gone", refs: REF_PREFIXES[item.table].map((p) => `${p}:${item.key}`) };
    const x = extractSource(item.table, item.row, ctx);
    if (x.status === "source") return kinds.has(x.source.kind) ? { op: "put", source: x.source } : { op: "drop", ref: x.source.ref };
    if (x.status === "none") return { op: "drop", ref: x.ref };
    if (x.status === "wait") return { op: "skip" };
    return x.ref !== undefined ? { op: "drop", ref: x.ref, rule: x.rule } : { op: "skip", rule: x.rule };
  }

  /** The code references an entry names go to `source_paths` as pending; the paths step anchors and checks them (no git here). */
  function recordPaths(src: SourceExtract): void {
    if (!provenanceOn) return;
    store.setSourcePaths(src.ref, candidateRefs(src, cfg.provenance, deps.workRoot).map((c) => ({ project: c.project, path: c.path, from: c.from, to: c.to })));
  }

  function apply(o: Op, now: number, r: IndexReport, rules: FirewallCounts): void {
    if (o.op === "relink") {
      const ex = store.getSource(o.ref);
      const meta = ex ? o.make(ex) : undefined;
      if (!ex || !meta || JSON.stringify(meta) === JSON.stringify(ex.meta)) return;
      const chunks = store.chunksOf(o.ref).map((c) => ({ text: c.text, flags: c.flags }));
      const { goneAt, indexedAt: _at, ...input } = ex;
      store.putSource({ ...input, meta }, chunks, now);
      if (goneAt !== undefined) store.markGone([o.ref], goneAt); // a relink never restores an archived entry
      return;
    }
    if (o.op === "gone") {
      r.sources.archived += store.markGone(o.refs, now);
      return;
    }
    if (o.op === "skip" || o.op === "drop") {
      if (o.rule) (r.sources.skippedFirewall++, countRule(rules, o.rule));
      if (o.op === "skip" || !store.getSource(o.ref)) return;
      r.chunks.deleted += store.removeSource(o.ref, now).chunks;
      if (o.rule) r.sources.removedFirewall++;
      return;
    }
    const src = o.source;
    // A forgotten piece of work stays forgotten under each of its refs: the tombstone spreads to the rest.
    const work = sameWorkRefs(src.ref, src.meta);
    const stones = store.tombstoned(work);
    if (stones.size) {
      for (const ref of work) {
        if (stones.has(ref)) continue;
        if (store.getSource(ref)) r.chunks.deleted += store.removeSource(ref, now).chunks;
        store.addTombstone(ref, "same work as a forgotten entry", now);
      }
      return;
    }
    const existing = store.getSource(src.ref);
    if (existing && existing.hash === src.hash && existing.goneAt === undefined) {
      r.sources.unchanged++;
      if (!src.keepText) recordPaths(src); // an entry stored before provenance existed gets its references too
      return;
    }
    let chunks: ChunkInput[];
    let meta = src.meta;
    if (src.keepText && existing) {
      chunks = store.chunksOf(src.ref).map((c) => ({ text: c.text, flags: c.flags }));
    } else {
      const p = prepareChunks(src.ref, src.text, cfg.chunk, events);
      chunks = p.chunks;
      r.chunks.skippedSecret += p.skippedSecret;
      if (p.cut) meta = { ...meta, cut: true };
    }
    if (!chunks.length && !existing) return; // too short (or all secret): not indexed
    // Commits only from the text that is kept: a sha in a chunk dropped for a secret is never shown.
    meta = { ...meta, commits: safeCommits([...chunks.map((c) => c.text), src.title]) };
    const { text: _text, keepText: _keep, firewall, ...input } = src;
    const put = store.putSource({ ...input, meta }, chunks, now);
    if (put.tombstoned) return;
    if (!src.keepText || !existing) recordPaths(src);
    r.sources.indexed++;
    if (firewall) countRule(rules, firewall); // indexed with its text cut down (a production incident)
    r.chunks.added += put.added;
    r.chunks.changed += put.changed;
    r.chunks.deleted += put.deleted;
  }

  /** Read the rows the items do not carry yet (one query per table). */
  function readRows(items: Item[]): void {
    const byTable = new Map<HistoryTable, Item[]>();
    for (const it of items) if (it.row === undefined) byTable.set(it.table, [...(byTable.get(it.table) ?? []), it]);
    for (const [table, list] of byTable) {
      const rows = new Map(ledger.historyRows(table, list.map((i) => i.key)).map((x) => [x.key, x.row as unknown]));
      for (const it of list) it.row = rows.get(it.key) ?? null;
    }
  }

  /** The order ids the firewall needs for these rows, so their lineages are read in one query. */
  function orderIdsOf(items: Item[]): string[] {
    const ids: string[] = [];
    for (const it of items) {
      const row = it.row as { id?: unknown; orderId?: unknown } | null;
      if (!row) continue;
      if (it.table === "orders" && typeof row.id === "string") ids.push(row.id);
      if (typeof row.orderId === "string") ids.push(row.orderId);
    }
    return ids;
  }

  /** Extract and write `items` in slices of at most `sliceRows` rows, one transaction each; `last` runs in
   *  the transaction of the last slice (it commits the position the items came from). */
  async function writeSlices(items: Item[], now: number, r: IndexReport, rules: FirewallCounts, boilerplate: ReadonlySet<string>, last: () => void, extra: Op[] = []): Promise<void> {
    const size = Math.max(1, cfg.indexer.sliceRows);
    if (!items.length) {
      hold();
      store.transaction(() => {
        for (const o of extra) apply(o, now, r, rules);
        last();
      });
      return;
    }
    for (let i = 0; i < items.length; i += size) {
      const slice = items.slice(i, i + size);
      readRows(slice);
      const ctx = sourceCtx(boilerplate);
      ctx.look.prime(orderIdsOf(slice));
      const ops = slice.map((it) => opOf(it, ctx));
      const isLast = i + size >= items.length;
      hold();
      store.transaction(() => {
        for (const o of ops) apply(o, now, r, rules);
        if (isLast) {
          for (const o of extra) apply(o, now, r, rules);
          last();
        }
      });
      await yieldNow();
    }
  }

  /** The feed rows as items, with what each change touches: an order its result and its todo, a todo its
   *  order (and so that order's result). */
  function feedItems(rows: HistoryFeedRow[]): Item[] {
    const items = new Map<string, Item>();
    const add = (table: HistoryTable, key: string): Item | undefined => {
      const id = `${table}\u0000${key}`;
      if (items.has(id)) return undefined;
      const it: Item = { table, key };
      items.set(id, it);
      return it;
    };
    // A run commit is no entry: it makes its order's result read again (the result lists the run's commits).
    const commitKeys = rows.filter((f) => f.tbl === "run_commits" && f.op === "u").map((f) => f.key);
    for (const x of commitKeys.length ? ledger.historyRows("run_commits", commitKeys) : []) add("outcomes", x.row.orderId);
    let pending: Item[] = rows.filter((f) => f.tbl !== "run_commits").flatMap((f) => add(f.tbl, f.key) ?? []);
    while (pending.length) {
      const watch = pending.filter((i) => i.table === "orders" || i.table === "project_todos");
      readRows(watch);
      const next: Item[] = [];
      for (const it of watch) {
        const row = it.row as (HistoryOrderRow & { orderId?: string }) | null;
        if (!row) continue;
        if (it.table === "orders") {
          next.push(...[add("outcomes", it.key), row.todoId !== undefined ? add("project_todos", String(row.todoId)) : undefined].filter((x): x is Item => !!x));
        } else if (row.orderId !== undefined) {
          const o = add("orders", row.orderId);
          if (o) next.push(o);
        }
      }
      pending = next;
    }
    return [...items.values()];
  }

  // ── Steps ───────────────────────────────────────────────────────────────────────────────────────────

  function readReconcile(): ReconcileState | undefined {
    const v = store.getState(K.reconcile);
    if (!v) return undefined;
    try {
      return JSON.parse(v) as ReconcileState;
    } catch {
      return undefined;
    }
  }
  const saveReconcile = (st: ReconcileState): void => store.setState(K.reconcile, JSON.stringify(st));
  /** The first and the weekly reconcile count the paragraphs again (into staged counts) before they walk. */
  function startReconcile(reason: ReconcileReason, only?: HistoryTable[]): ReconcileState {
    const st: ReconcileState = { reason, phase: reason === "gap" || reason === "added" ? "walk" : "count", t: 0, rows: 0, ...(only ? { only } : {}) };
    if (st.phase === "count") store.startParagraphCount();
    saveReconcile(st);
    return st;
  }

  /** The tables the last full walk covered; none stored = the tables before W7. */
  function walked(): HistoryTable[] {
    const v = store.getState(K.tables);
    if (!v) return LEGACY_TABLES;
    try {
      const list = JSON.parse(v) as unknown;
      return Array.isArray(list) ? (list.filter((t) => typeof t === "string") as HistoryTable[]) : LEGACY_TABLES;
    } catch {
      return LEGACY_TABLES;
    }
  }

  async function probe(now: number): Promise<void> {
    for (const l of lanes) {
      hold();
      setService(l, "emb", await l.embedder.probe(), now);
      const v: VectorProbe = await l.vectors.probe(l.embedder.tag);
      setService(l, "vec", v.state === "up" ? { state: "up" } : v, now);
      if (v.state !== "up") {
        l.indexesReady = false;
        continue;
      }
      if (!l.indexesReady) await ensureIndexes(l, now);
      const uploaded = store.countUploaded(l.embedder.tag);
      if (uploaded > 0 && v.count < cfg.vectors.driftRatio * uploaded) {
        // The collection lost points: send the stored vectors again. No embed call.
        hold();
        const cleared = store.clearUploadMarks(l.embedder.tag);
        await ensureIndexes(l, now);
        events("history_reupload", { cleared, remote: v.count });
      }
    }
  }

  async function ensureIndexes(l: Lane, now: number): Promise<void> {
    const res = await l.vectors.ensureIndexes();
    l.indexesReady = res.ok;
    if (!res.ok) setService(l, "vec", { state: stateOf(res.reason), reason: res.reason }, now);
  }

  async function feed(now: number, r: IndexReport, rules: FirewallCounts, boilerplate: ReadonlySet<string>): Promise<void> {
    const bounds = ledger.historyFeedBounds();
    let cursor = Number(store.getState(K.cursor) ?? "0");
    if (!store.getState(K.firstDone) && !readReconcile()) {
      // The first start: the backfill walks every row, so the feed starts from here.
      hold();
      store.transaction(() => {
        store.setState(K.cursor, String(bounds.newest));
        startReconcile("first");
      });
      r.feed.cursor = bounds.newest;
      return;
    }
    const gap = bounds.oldest === undefined ? cursor < bounds.newest : cursor < bounds.oldest - 1;
    if (gap || cursor > bounds.newest) {
      // Rows were pruned before this cursor read them (or the ledger is another one): walk the tables.
      r.feed.gap = true;
      cursor = bounds.newest;
      hold();
      store.transaction(() => {
        store.setState(K.cursor, String(cursor));
        // A gap before the first reconcile ended restarts that one: it walks every row anyway.
        startReconcile(store.getState(K.firstDone) ? "gap" : "first");
      });
    }
    const rows = ledger.historyFeed(cursor, cfg.indexer.feedBatch);
    r.feed.read = rows.length;
    r.feed.cursor = cursor;
    if (!rows.length) return;
    const end = rows.at(-1)!.id;
    // A run commit recorded after its commit entry was indexed relinks that entry (chunks kept, §5.5).
    const relinks: Op[] = rows
      .filter((f) => f.tbl === "run_commits" && f.op === "u")
      .flatMap((f): Op[] => {
        const [folder, sha] = f.key.split("\u001F");
        if (!folder || !sha) return [];
        return [{ op: "relink", ref: `commit:${basename(folder)}/${sha}`, make: (ex) => (ex.kind === "commit" ? relinkedMeta(ex.meta, ledger.runCommitsOf(folder, [sha])) : undefined) }];
      });
    await writeSlices(feedItems(rows), now, r, rules, boilerplate, () => store.setState(K.cursor, String(end)), relinks);
    r.feed.cursor = end;
  }

  async function reconcile(now: number, r: IndexReport, rules: FirewallCounts, boilerplate: ReadonlySet<string>): Promise<void> {
    let st = readReconcile();
    const checked = Number(store.getState(K.checked) ?? String(now));
    hold();
    store.setState(K.checked, String(now));
    if (!st && !store.getState(K.firstDone)) st = startReconcile("first");
    if (!st) {
      // The upgrade: a table added since the last full walk (incidents, causes) is walked alone.
      const missing = TABLES.filter((t) => !walked().includes(t));
      if (missing.length) st = startReconcile("added", missing);
    }
    if (!st && cronDueBetween(cfg.reconcileCron, checked, now)) st = startReconcile("weekly");
    if (!st) return;
    const slice = Math.max(1, cfg.indexer.sliceRows);
    let budget = Math.max(1, cfg.indexer.reconcileRows);
    let bp = boilerplate;
    let done = false;
    while (budget > 0 && !done) {
      hold(); // each round writes its position; the walk's slices renew it again
      const ask = Math.min(slice, budget);
      const table: HistoryTable = TABLES[st.t]!;
      if (st.only && (st.phase === "walk" || st.phase === "gone") && !st.only.includes(table)) {
        // Not a table this reconcile walks: on to the next one.
        st = st.t + 1 >= TABLES.length ? { ...st, phase: tailPhase(st.reason), after: undefined } : { ...st, phase: "walk", t: st.t + 1, after: undefined };
        continue;
      }
      if (st.phase === "count") {
        const counted = (Object.keys(COUNTED) as HistoryTable[]);
        const ct: HistoryTable | undefined = counted.includes(table) ? table : counted.find((t) => TABLES.indexOf(t) > st!.t);
        if (!ct) {
          const walk: ReconcileState = { ...st, phase: "walk", t: 0, after: undefined };
          store.transaction(() => {
            store.publishParagraphCount();
            saveReconcile(walk);
          });
          st = walk;
          bp = store.boilerplate(cfg.sources.boilerplateMinRows); // the counts are complete now
          continue;
        }
        if (ct !== table) {
          st = { ...st, t: TABLES.indexOf(ct), after: undefined };
          continue;
        }
        const rows = ledger.historyScan(ct, st.after, ask);
        const text = COUNTED[ct]!;
        const nextSt: ReconcileState = rows.length < ask
          ? { ...st, t: st.t + 1, after: undefined, rows: st.rows + rows.length }
          : { ...st, after: rows.at(-1)!.key, rows: st.rows + rows.length };
        store.transaction(() => {
          for (const { row } of rows) store.stageParagraphs(paragraphHashes(ownBrief(text(row))));
          saveReconcile(nextSt);
        });
        st = nextSt;
        budget -= Math.max(1, rows.length);
        await yieldNow();
        continue;
      }
      if (st.phase === "walk") {
        const rows = ledger.historyScan(table, st.after, ask);
        const nextSt: ReconcileState = rows.length < ask
          ? { ...st, phase: "gone", after: undefined, rows: st.rows + rows.length }
          : { ...st, after: rows.at(-1)!.key, rows: st.rows + rows.length };
        await writeSlices(rows.map((x) => ({ table, key: x.key, row: x.row as unknown })), now, r, rules, bp, () => saveReconcile(nextSt));
        st = nextSt;
        budget -= Math.max(1, rows.length);
        continue;
      }
      if (st.phase === "gone") {
        // Entries history has and the ledger no longer has: archived, never deleted.
        const refs = store.listRefs(KINDS_OF[table], st.after, ask);
        const present = new Set(ledger.historyRows(table, [...new Set(refs.map(keyOf))]).map((x) => x.key));
        const missing = refs.filter((ref) => !present.has(keyOf(ref)));
        const lastTable = st.t + 1 >= TABLES.length;
        const nextSt: ReconcileState = refs.length < ask
          ? lastTable
            ? { ...st, phase: tailPhase(st.reason), t: st.t, after: undefined }
            : { ...st, phase: "walk", t: st.t + 1, after: undefined }
          : { ...st, after: refs.at(-1)! };
        store.transaction(() => {
          r.sources.archived += store.markGone(missing, now);
          saveReconcile(nextSt);
        });
        st = nextSt;
        budget -= Math.max(1, refs.length);
        await yieldNow();
        continue;
      }
      if (st.phase === "repos") {
        // The weekly repo check (§5.3): one repository per round.
        const res = await repoFeed!.check(st.after, now);
        const nextSt: ReconcileState = res.done ? { ...st, phase: "orphans", after: undefined } : { ...st, after: res.project };
        await writeRepo(res.batch, now, r, rules, () => saveReconcile(nextSt));
        reportRepos(res.batch, now, r);
        st = nextSt;
        budget -= Math.max(1, res.batch.report.items);
        continue;
      }
      // orphans and missing: only the weekly run, and only while the vectors answer.
      if (st.reason !== "weekly" || active.vec.state !== "up") {
        done = true;
        break;
      }
      if (st.phase === "missing") {
        // Uploaded points Qdrant no longer holds: their marks go, so the upload step sends them again.
        const local = store.uploadedPoints(active.embedder.tag, Number(st.after ?? "0"), Math.min(ask, cfg.vectors.uploadBatch));
        if (!local.length) {
          done = true;
          break;
        }
        const have = await active.vectors.existing(local.map((p) => p.pointId));
        if (!have.ok) {
          setService(active, "vec", { state: stateOf(have.reason), reason: have.reason }, now);
          break;
        }
        hold();
        const held = new Set(have.value);
        const lost = local.filter((p) => !held.has(p.pointId)).map((p) => p.pointId);
        if (lost.length) store.unmarkPoints(lost);
        st = { ...st, after: String(local.at(-1)!.chunkId), resent: (st.resent ?? 0) + lost.length };
        saveReconcile(st);
        budget -= local.length;
        continue;
      }
      const page = await active.vectors.scrollIds(active.embedder.tag, st.after, Math.min(ask, cfg.vectors.uploadBatch));
      if (!page.ok) {
        setService(active, "vec", { state: stateOf(page.reason), reason: page.reason }, now);
        break;
      }
      const orphans = store.unknownPointIds(page.value.ids);
      if (orphans.length) {
        const del = await active.vectors.delete(orphans);
        if (!del.ok) {
          setService(active, "vec", { state: stateOf(del.reason), reason: del.reason }, now);
          break;
        }
        r.pointsDeleted += orphans.length;
      }
      hold();
      budget -= Math.max(1, page.value.ids.length);
      st = page.value.next === undefined ? { ...st, phase: "missing", after: undefined } : { ...st, after: page.value.next };
      saveReconcile(st);
    }
    const position = `${st.phase}:${TABLES[st.t] ?? "-"}:${st.after ?? ""}`;
    r.reconcile = { reason: st.reason, done, position };
    if (done) {
      hold();
      store.transaction(() => {
        store.setState(K.reconcile, "");
        store.setState(K.tables, JSON.stringify(TABLES));
        if (st!.reason === "first") store.setState(K.firstDone, String(now));
      });
      events("history_reconcile", { reason: st.reason, rows: st.rows, archived: r.sources.archived, orphans: r.pointsDeleted, resent: st.resent ?? 0 });
    }
  }

  // ── The repo feed (W7 §5) ───────────────────────────────────────────────────────────────────────────

  const repoFeed = cfg.repos.enabled ? deps.repoFeed : undefined;
  const provenanceOn = cfg.provenance.enabled;
  const checker = provenanceOn && deps.gitRead ? createPathChecker({ read: deps.gitRead, store, cfg, beforeEach: hold }) : undefined;
  /** After the ledger tables the weekly reconcile checks the repositories (when there is a repo feed). */
  const tailPhase = (reason: ReconcileReason): ReconcileState["phase"] => (reason === "weekly" && repoFeed ? "repos" : "orphans");
  const repoErrorAt = new Map<string, number>();

  function applyRepoOp(o: RepoOp, now: number, r: IndexReport, rules: FirewallCounts): void {
    if (o.op === "put") {
      if (kinds.has(o.source.kind)) apply({ op: "put", source: o.source }, now, r, rules);
    } else if (o.op === "gone") {
      apply(o, now, r, rules);
    } else {
      apply({ op: "relink", ref: o.ref, make: (ex) => ({ ...ex.meta, ...o.meta }) }, now, r, rules);
    }
  }

  /** Write a repo batch in slices of at most `sliceRows` ops; its cursors (and `last`) go in the last slice's transaction. */
  async function writeRepo(batch: RepoBatch, now: number, r: IndexReport, rules: FirewallCounts, last: () => void): Promise<void> {
    const size = Math.max(1, cfg.indexer.sliceRows);
    const finish = () => {
      batch.commit(store);
      if (provenanceOn) markChangedPaths(store, batch.moves);
      last();
    };
    if (!batch.ops.length) {
      hold();
      store.transaction(finish);
      return;
    }
    for (let i = 0; i < batch.ops.length; i += size) {
      const slice = batch.ops.slice(i, i + size);
      const isLast = i + size >= batch.ops.length;
      hold();
      store.transaction(() => {
        for (const o of slice) applyRepoOp(o, now, r, rules);
        if (isLast) finish();
      });
      await yieldNow();
    }
  }

  /** The batch's numbers into the report, and one `history_repo_error` per project per hour. */
  function reportRepos(batch: RepoBatch, now: number, r: IndexReport): void {
    r.repos.scanned += batch.report.scanned;
    r.repos.failed += batch.report.failed;
    r.repos.items += batch.report.items;
    r.repos.backlog = batch.backlog;
    for (const e of batch.errors) {
      const prev = repoErrorAt.get(e.project);
      if (prev !== undefined && now - prev < REPO_ERROR_EVERY_MS) continue;
      repoErrorAt.set(e.project, now);
      events("history_repo_error", { project: e.project, step: e.step, code: e.code });
    }
  }

  async function repos(now: number, r: IndexReport, rules: FirewallCounts): Promise<void> {
    if (!repoFeed) return;
    hold();
    const batch = await repoFeed.next(now, Math.max(1, cfg.repos.itemsPerPass));
    await writeRepo(batch, now, r, rules, () => {});
    reportRepos(batch, now, r);
  }

  /** The paths step: anchor pending references and re-check those a move of HEAD touched (§6.3). */
  async function paths(now: number): Promise<void> {
    if (!checker) return;
    const rep = await checker.step([], now);
    if (rep.checked > 0) events("history_paths", { ...rep });
  }

  async function embed(now: number, r: IndexReport): Promise<void> {
    // Points stored before ids were derived get their derived id (a saved walk; one query once it is done).
    const walk = Math.max(1, cfg.indexer.sliceRows);
    for (;;) {
      hold();
      if (store.rederivePointIds(walk, now).checked !== walk) break;
      await yieldNow();
    }
    for (const l of lanes) {
      const tag = l.embedder.tag;
      await store.prepareWork(tag, walk, yieldNow);
      hold();
      for (let i = 0; l.emb.state === "up" && i < cfg.indexer.embedBatchesPerPass; i++) {
        if (i > 0 && !deps.gate.canBurst()) break;
        const texts = store.textsWithoutVector(tag, l.batch);
        if (!texts.length) break;
        await deps.gate.idle(); // a query goes first
        hold(); // the request may take up to the embed timeout
        const ended = deps.gate.batch(); // and a query that comes now does not queue behind this request
        // A short final request or a failure tells us nothing about capacity at the full size.
        const previous = l.streak;
        l.streak = 0;
        let res: Awaited<ReturnType<Embedder["embed"]>>;
        try {
          res = await l.embedder.embed(texts.map((t) => t.text));
        } finally {
          ended();
        }
        if (!res.ok && res.timedOut && texts.length > 1) {
          // Too big for the time limit: the first half of the same chunks goes next, never this batch again.
          resize(l, Math.floor(texts.length / 2));
          continue;
        }
        if (!res.ok) {
          setService(l, "emb", { state: stateOf(res.reason), reason: res.reason }, now);
          break;
        }
        if (texts.length === l.batch && l.batch < cfg.embedder.batch) {
          l.streak = previous + 1;
          if (l.streak >= cfg.indexer.embedGrowAfter) resize(l, Math.min(cfg.embedder.batch, l.batch * 2));
        }
        hold(); // still ours after the wait
        store.putVectors(tag, texts.map((t, j) => ({ textHash: t.textHash, vec: res.vectors[j]! })));
        r.embedded += texts.length;
        await yieldNow();
      }
      // Chunks whose text already has a vector (a new one, or one embedded under another ref) get a point.
      const size = Math.max(1, cfg.indexer.sliceRows);
      for (;;) {
        hold();
        if (store.addMissingPoints(tag, size) !== size) break;
        await yieldNow();
      }
    }
  }

  /** A new embed batch size for the lane; the streak starts again. */
  function resize(l: Lane, size: number): void {
    l.streak = 0;
    if (size === l.batch) return;
    l.batch = Math.max(1, size);
    events("history_embed_batch", { model: l.role, size: l.batch });
  }

  const payloadProject = (p: string | undefined): string | undefined => (p && p.length <= 64 ? p : undefined);

  async function upload(now: number, r: IndexReport): Promise<void> {
    let tried = false;
    let skipped = 0;
    try {
      for (const l of lanes) {
        const tag = l.embedder.tag;
        let after = 0;
        for (let i = 0; l.vec.state === "up" && i < cfg.indexer.uploadBatchesPerPass; i++) {
          if (i > 0 && !deps.gate.canBurst()) break;
          await deps.gate.idle();
          tried = true;
          const pts = store.pointsToUpload(tag, Math.max(1, cfg.vectors.uploadBatch), after);
          if (!pts.length) break;
          after = pts[pts.length - 1]!.chunkId;
          const points: Point[] = pts.map((p) => {
            const project = payloadProject(p.project);
            // The index takes whole milliseconds only; a file time can carry a fraction.
            return { id: p.pointId, vector: p.vector, payload: { ...(project ? { project } : {}), kind: p.kind, at: Math.trunc(p.at), m: tag } };
          });
          const good = points.filter((p) => pointFits(p, l.embedder.dims));
          if (good.length < points.length) {
            const n = points.length - good.length;
            skipped += n;
            if (!uploadDown) events("history_point_skip", { model: l.role, points: n });
          }
          if (!good.length) continue;
          hold();
          const res = await l.vectors.upsert(good);
          if (!res.ok) {
            setService(l, "vec", { state: stateOf(res.reason), reason: res.reason }, now);
            break;
          }
          hold();
          store.markUploaded(good.map((p) => p.id), now);
          r.uploaded += good.length;
          await yieldNow();
        }
      }
    } catch (e) {
      if (!(e instanceof LockLost)) uploadFailed(now);
      throw e;
    }
    if (skipped) uploadFailed(now);
    else if (tried) uploadDown = undefined;
    // The queued deletes go to every collection a point may live in.
    const targets = [...new Set(lanes.map((l) => l.vectors))];
    for (let i = 0; active.vec.state === "up" && i < cfg.indexer.uploadBatchesPerPass; i++) {
      const ids = store.pendingDeletes(Math.max(1, cfg.vectors.uploadBatch));
      if (!ids.length) break;
      hold();
      for (const v of targets) {
        const res = await v.delete(ids);
        if (!res.ok) {
          setService(active, "vec", { state: stateOf(res.reason), reason: res.reason }, now);
          return;
        }
      }
      hold();
      store.clearPendingDeletes(ids);
      r.pointsDeleted += ids.length;
    }
  }

  async function retire(now: number): Promise<void> {
    const tag = active.embedder.tag;
    const nextTag = deps.next?.embedder.tag;
    const stored = store.getState(K.activeTag);
    let retiring: Array<{ tag: string; since: number }> = [];
    try {
      retiring = JSON.parse(store.getState(K.retiring) ?? "[]") as typeof retiring;
    } catch {
      retiring = [];
    }
    if (stored && stored !== tag && stored !== nextTag && !retiring.some((x) => x.tag === stored)) retiring.push({ tag: stored, since: now });
    retiring = retiring.filter((x) => x.tag !== tag && x.tag !== nextTag);
    const keep: typeof retiring = [];
    for (const x of retiring) {
      if (now - x.since < cfg.retireAfterDays * DAY || active.vec.state !== "up") {
        keep.push(x);
        continue;
      }
      hold();
      const res = await active.vectors.deleteTag(x.tag);
      if (!res.ok) {
        keep.push(x);
        continue;
      }
      hold();
      const dropped = store.dropTag(x.tag);
      events("history_retire", { points: dropped.points.length, vectors: dropped.vectors });
    }
    hold();
    store.transaction(() => {
      if (stored !== tag) store.setState(K.activeTag, tag);
      store.setState(K.retiring, JSON.stringify(keep));
    });
  }

  function finish(r: IndexReport, started: number): void {
    const tag = active.embedder.tag;
    r.embedder = { ...active.emb };
    r.vectors = { ...active.vec };
    if (uploadDown) r.upload = { ...uploadDown };
    try {
      const bounds = ledger.historyFeedBounds();
      r.backlog.feed = Math.max(0, bounds.newest - Number(store.getState(K.cursor) ?? "0"));
    } catch {
      r.backlog.feed = 0;
    }
    try {
      r.backlog.toEmbed = store.countWithoutVector(tag);
      r.backlog.toUpload = store.countToUpload(tag);
      r.backlog.pendingDeletes = store.countPendingDeletes();
      r.coverage = store.coverage(tag).ratio;
    } catch {
      // the store answered nothing: the report keeps zeros
    }
    r.ms = Date.now() - started;
  }

  async function pass(now: number): Promise<IndexReport> {
    const started = Date.now();
    clock = deps.clock ?? (() => now + Date.now() - started);
    const r = emptyIndexReport();
    let lock: ReturnType<HistoryStore["takeLock"]>;
    try {
      lock = store.takeLock(deps.pid, now);
    } catch {
      events("history_step_error", { step: "lock" });
      finish(r, started);
      return r;
    }
    if (!lock.ok) {
      r.locked = true;
      finish(r, started);
      return r;
    }
    const rules: FirewallCounts = {};
    let boilerplate: ReadonlySet<string> = new Set();
    const stepMs: Record<string, number> = {};
    const step = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
      if (r.locked) return;
      const before = performance.now();
      try {
        await fn();
      } catch (e) {
        if (e instanceof LockLost) {
          r.locked = true;
          events("history_lock_lost", { step: name });
          return;
        }
        events("history_step_error", { step: name });
      } finally {
        stepMs[name] = Math.round(performance.now() - before);
      }
      // A resolved promise alone does not give pending console requests a turn.
      await yieldNow();
    };
    await step("probe", () => probe(now));
    await step("boilerplate", () => void (boilerplate = store.boilerplate(cfg.sources.boilerplateMinRows)));
    await step("feed", () => feed(now, r, rules, boilerplate));
    await step("reconcile", () => reconcile(now, r, rules, boilerplate));
    await step("repos", () => repos(now, r, rules));
    await step("paths", () => paths(now));
    await step("embed", () => embed(now, r));
    await step("upload", () => upload(now, r));
    await step("retire", () => retire(now));
    const beforeFinish = performance.now();
    finish(r, started);
    stepMs.finish = Math.round(performance.now() - beforeFinish);
    if (Object.keys(rules).length) events("history_firewall_skip", { ...rules });
    const changed = r.repos.items + r.sources.indexed + r.sources.archived + r.sources.removedFirewall + r.chunks.deleted + r.embedded + r.uploaded + r.pointsDeleted;
    if (changed > 0 || r.feed.gap) {
      events("history_pass", {
        ms: r.ms, stepMs, feed: r.feed.read, gap: r.feed.gap, ...r.sources, ...r.chunks,
        embedded: r.embedded, uploaded: r.uploaded, pointsDeleted: r.pointsDeleted, coverage: r.coverage,
      });
    }
    return r;
  }

  return {
    tick(now) {
      if (running) return running;
      running = pass(now)
        .catch(() => {
          // pass() catches each step; this is the last net, so tick never rejects.
          const r = emptyIndexReport();
          events("history_step_error", { step: "pass" });
          return r;
        })
        .then((r) => (latest = r))
        .finally(() => {
          running = undefined;
        });
      return running;
    },
    latest: () => latest,
    services: () => ({ embedder: { ...active.emb }, vectors: { ...active.vec }, ...(uploadDown ? { upload: { ...uploadDown } } : {}) }),
  };
}

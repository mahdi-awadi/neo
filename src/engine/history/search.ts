// The task history's search (ADR-0067 Decision 6, spec "Search"): validate the query, then run up to four
// ranked lists — exact (the sources its ids name, then the chunks that hold an id token), meaning (the
// query's vector against the shared Qdrant, the active model tag only), words (FTS5 on the normalized text
// and the Arabic stems) and lines (the ledger's worker lines) — each with the same project, date and kind
// filters, and fuse them (fuse.ts). A list that fails is left out and the others answer; the meaning mode
// says on, partial (with the coverage), off (with the reason) or skipped (an id-only query: no embed
// call). Hits cite their source and carry a snippet of the original text. The `history_search` event has
// sizes, codes and the query length — never the query text. `ok: false` only for a refused query or a
// `history.db` that cannot be read.
import { SNIPPET_CLOSE, SNIPPET_OPEN } from "../format";
import type { Ledger, SearchHit } from "../ledger";
import { safeFtsQuery } from "../fts-query";
import { findSecret } from "../secret-patterns";
import { todoTitle } from "../todo-title";
import { arabicStems } from "./arabic-stem";
import { INDEXER_DEFAULTS, SOURCE_KINDS, type HistoryCfg } from "./defaults";
import type { Embedder } from "./embedder";
import { exactLookup, parseQuery, STOP_WORDS, type ParsedQuery } from "./exact";
import { anchoredVerdict } from "./firewall";
import { fuse, reservePlaces, type ListName, type Ranked } from "./fuse";
import { normalize } from "./normalize";
import type { MeaningOffReason, QueryGate } from "./services";
import { inboundAdrMentions, provenanceOf, type Provenance } from "./provenance";
import { makeSnippet } from "./snippet";
import { defang, ledgerLookups } from "./sources";
import type { HistoryFilter, HistoryKind, HistoryStore, SourcePathRow, SourceRow } from "./store";
import type { VectorIndex } from "./vector-index";

/** `todo:884` `order:<uuid>` `result:<order uuid>` `msg:991` `plan:12` `note:470` `att:31` `dec:<uuid>`
 *  `mem:3` `line:<message id>` */
export type HistoryRef = string;

export interface HistoryQuery {
  /** 1–`search.maxQueryChars` characters after trim. */
  query: string;
  project?: string;
  /** ms, inclusive */
  since?: number;
  until?: number;
  kinds?: HistoryKind[];
  /** Default `search.defaultLimit`, at most `search.maxLimit`. */
  limit?: number;
  /** `false` = keyword lists only: the query is never embedded (an engine caller that must make no model call, plan P2 2.9). */
  meaning?: false;
}

export type MeaningMode =
  | { meaning: "on" }
  | { meaning: "partial"; coverage: number }
  | { meaning: "off"; reason: MeaningOffReason }
  | { meaning: "skipped" };

export interface HistoryHit {
  ref: HistoryRef;
  kind: HistoryKind;
  project?: string;
  at: number;
  title: string;
  /** The original text; the match between SNIPPET_OPEN and SNIPPET_CLOSE. */
  snippet: string;
  todo?: number;
  order?: string;
  thread?: number;
  path?: string;
  commits: string[];
  /** The ledger no longer has the source row. */
  archived: boolean;
  via: ListName[];
  /** Other refs with the same text. */
  alsoIn?: HistoryRef[];
  /** Where the hit comes from and what to weigh about it (W7 §6); always set, read from `history.db` only. */
  provenance: Provenance;
}

export interface HistoryResult {
  ok: boolean;
  error?: string;
  hits: HistoryHit[];
  mode: MeaningMode;
}

export interface SearchDeps {
  store: HistoryStore;
  ledger: Pick<Ledger, "searchWorkerLines" | "historyLineage" | "historyFolderOrders" | "historyRows" | "threadById" | "runCommitsForOrder" | "todosForIncident">;
  embedder: Embedder;
  vectors: VectorIndex;
  cfg: Pick<HistoryCfg, "search" | "vectors" | "sources"> & { indexer?: Pick<HistoryCfg["indexer"], "sliceRows"> };
  gate: QueryGate;
  events: (kind: string, data: Record<string, unknown>) => void;
  /** The shared index as the indexer's newest probe saw it: `off` (the operator must act) means no query embed. */
  vectorsState?: () => { state: "up" | "down" | "off"; reason?: MeaningOffReason };
}

const KNOWN_KINDS = new Set<string>([...SOURCE_KINDS, "line"]);
const LINE = "line:";
const MARKS = new RegExp(`[${SNIPPET_OPEN}${SNIPPET_CLOSE}]`, "g");

const refused = (error: string): HistoryResult => ({ ok: false, error, hits: [], mode: { meaning: "skipped" } });
const isTime = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v));

function passes(s: SourceRow, f: HistoryFilter): boolean {
  if (f.project !== undefined && s.project !== f.project) return false;
  if (f.since !== undefined && s.at < f.since) return false;
  if (f.until !== undefined && s.at > f.until) return false;
  return !f.kinds?.length || f.kinds.includes(s.kind);
}

export async function searchHistory(deps: SearchDeps, q: HistoryQuery): Promise<HistoryResult> {
  const started = Date.now();
  const { store, cfg } = deps;
  const query = typeof q.query === "string" ? q.query.trim() : "";
  if (!query) return refused("query_empty");
  if (query.length > cfg.search.maxQueryChars) return refused("query_too_long");
  if (q.kinds?.some((k) => !KNOWN_KINDS.has(k))) return refused("unknown_kind");
  if (!isTime(q.since) || !isTime(q.until) || (q.since !== undefined && q.until !== undefined && q.since > q.until)) return refused("bad_range");
  const parsed = parseQuery(query, STOP_WORDS);
  if (!parsed.tokens.length && !parsed.terms.length) return refused("query_stopwords");
  try {
    store.getState("feed.cursor");
  } catch {
    return { ok: false, error: "history_unreadable", hits: [], mode: { meaning: "skipped" } };
  }
  const limit = Math.max(1, Math.min(cfg.search.maxLimit, Math.floor(Number.isFinite(q.limit) ? q.limit! : cfg.search.defaultLimit)));
  const storeKinds = q.kinds?.filter((k): k is HistoryKind => k !== "line");
  const storeOn = !q.kinds?.length || !!storeKinds?.length;
  const linesOn = !q.kinds?.length || q.kinds.includes("line");
  const filter: HistoryFilter = {
    ...(q.project !== undefined ? { project: q.project } : {}), ...(q.since !== undefined ? { since: q.since } : {}),
    ...(q.until !== undefined ? { until: q.until } : {}), ...(storeKinds?.length ? { kinds: storeKinds } : {}),
  };
  const listLimit = Math.max(1, cfg.search.listLimit);
  const failed: ListName[] = [];
  const guard = <T>(name: ListName, fn: () => T[]): T[] => {
    try {
      return fn();
    } catch {
      failed.push(name);
      return [];
    }
  };
  const ranked = (hits: Array<{ chunkId: number; ref: string }>): Ranked[] =>
    hits.flatMap((h) => {
      const src = store.getSource(h.ref);
      const c = store.chunkById(h.chunkId);
      return src && c ? [{ ref: h.ref, at: src.at, chunkId: h.chunkId, textHash: c.textHash }] : [];
    });

  // The curated kinds are also searched on their own, so a place can be kept for them. Not when the query
  // names its kinds, and not for an id-only query.
  const groups = q.kinds?.length || parsed.idOnly ? [] : cfg.search.reserved.groups;
  const groupFilters = groups.map((g): HistoryFilter => ({ ...filter, kinds: g.kinds }));

  // Meaning goes first: it awaits the embedder and Qdrant while the local lists run.
  // The query is embedded only when the meaning list is used: not for an id-only query, not for worker
  // lines only, not with a meaning weight of 0.
  const meaning: Promise<MeaningAnswer> = parsed.idOnly || !storeOn || q.meaning === false || !(cfg.search.weights.meaning > 0)
    ? Promise.resolve({ mode: { meaning: "skipped" }, list: [], groups: [] })
    : meaningList(deps, query, filter, groupFilters, ranked);

  const exact = storeOn && parsed.tokens.length ? guard("exact", () => exactList(store, parsed, filter, listLimit, ranked)) : [];
  const words = storeOn && parsed.terms.length ? guard("words", () => wordsList(store, parsed, filter, listLimit, cfg.search.maxTerms, ranked)) : [];
  const lineHits = new Map<string, SearchHit>();
  const lines = linesOn && !parsed.idOnly
    ? guard("lines", () =>
      workerLines(deps, query, q, listLimit).map((h) => {
        lineHits.set(`${LINE}${h.id}`, h);
        return { ref: `${LINE}${h.id}`, at: h.at };
      }))
    : [];
  const groupWords = groupFilters.map((f) => (parsed.terms.length ? guard("words", () => wordsList(store, parsed, f, listLimit, cfg.search.maxTerms, ranked)) : []));
  const m = await meaning;

  const opts = { k: cfg.search.rrfK, weights: cfg.search.weights, exactBoost: cfg.search.exactBoost, limit };
  const fused = reservePlaces(
    fuse({ exact, meaning: m.list, words, lines }, opts),
    groups.map((g, i) => ({ ...g, candidates: fuse({ meaning: m.groups[i] ?? [], words: groupWords[i]! }, { ...opts, limit: cfg.search.reserved.within + g.places }) })),
    { within: cfg.search.reserved.within, limit, kindOf: (ref) => (ref.startsWith(LINE) ? "line" : (store.getSource(ref)?.kind ?? "")) },
  );
  const highlight = [
    ...parsed.terms, ...arabicStems(parsed.terms.join(" ")).split(" "), ...parsed.tokens.map((t) => normalize(t.value.replace(/^[a-z]+:/i, ""))),
  ].filter(Boolean);
  let hits: HistoryHit[];
  try {
    // Provenance reads stored rows only (one query for all the hits' code references): a search never calls git.
    const stored = fused.flatMap((f) => (f.ref.startsWith(LINE) ? [] : [store.getSource(f.ref)])).filter((s): s is SourceRow => !!s);
    const pathRows = new Map<string, SourcePathRow[]>();
    for (const r of store.sourcePathsOf(stored.map((s) => s.ref))) pathRows.set(r.ref, [...(pathRows.get(r.ref) ?? []), r]);
    const inbound = inboundAdrMentions(store, stored);
    hits = fused.flatMap((f): HistoryHit[] => {
      if (f.ref.startsWith(LINE)) {
        const h = lineHits.get(f.ref);
        if (!h) return [];
        return [{
          ref: f.ref, kind: "line", ...(h.project !== undefined ? { project: h.project } : {}), at: h.at,
          title: defang(todoTitle(h.snippet.replace(MARKS, ""))).text, snippet: h.snippet, ...(h.threadId !== undefined ? { thread: h.threadId } : {}),
          ...(h.orderId !== undefined ? { order: h.orderId } : {}), commits: [], archived: false, via: f.via, provenance: { origin: "ledger", indexedAt: h.at, stale: [] },
        }];
      }
      const src = store.getSource(f.ref);
      if (!src) return [];
      const chunk = f.chunkId !== undefined ? store.chunkById(f.chunkId) : store.chunksOf(f.ref)[0];
      const mt = src.meta;
      return [{
        ref: f.ref, kind: src.kind, ...(src.project !== undefined ? { project: src.project } : {}), at: src.at, title: src.title,
        snippet: chunk ? makeSnippet(chunk.text, highlight, cfg.search.snippetChars) : "",
        ...(mt.todo !== undefined ? { todo: mt.todo } : {}), ...(mt.order !== undefined ? { order: mt.order } : {}),
        ...(mt.thread !== undefined ? { thread: mt.thread } : {}), ...(mt.path !== undefined ? { path: mt.path } : {}),
        commits: mt.commits ?? [], archived: src.goneAt !== undefined, via: f.via, ...(f.alsoIn ? { alsoIn: f.alsoIn } : {}),
        provenance: provenanceOf(src, pathRows.get(src.ref) ?? [], inbound),
      }];
    });
  } catch {
    return { ok: false, error: "history_unreadable", hits: [], mode: m.mode };
  }
  deps.events("history_search", {
    ms: Date.now() - started, mode: m.mode.meaning, ...(m.mode.meaning === "off" ? { reason: m.mode.reason } : {}),
    lists: { exact: exact.length, meaning: m.list.length, words: words.length, lines: lines.length }, failed,
    queryChars: query.length, hits: hits.length,
  });
  return { ok: true, hits, mode: m.mode };
}

/** The ledger's worker lines under the same rules as the stored sources: a line whose text has a secret
 *  shape is left out, a line the firewall excludes (its thread, its order's lineage through the parent
 *  orders) is left out, and an injection shape in the snippet is made harmless. */
function workerLines(deps: SearchDeps, query: string, q: HistoryQuery, limit: number): SearchHit[] {
  const look = ledgerLookups(deps.ledger, deps.cfg.sources);
  const hits = deps.ledger.searchWorkerLines(query, {
    ...(q.project !== undefined ? { project: q.project } : {}), ...(q.since !== undefined ? { since: q.since } : {}),
    ...(q.until !== undefined ? { until: q.until } : {}), limit, keep: (content) => !findSecret(content),
  });
  look.prime(hits.flatMap((h) => (h.orderId !== undefined ? [h.orderId] : [])));
  return hits.flatMap((h) => {
    if (findSecret(h.snippet.replace(MARKS, ""))) return [];
    if (anchoredVerdict({ threadId: h.threadId, orderId: h.orderId }, look, "ok").verdict !== "ok") return [];
    // A highlight mark inside a phrase would hide it from the check: a flagged snippet loses its marks.
    const plain = defang(h.snippet.replace(MARKS, ""));
    return [{ ...h, snippet: plain.flagged ? plain.text : h.snippet }];
  });
}

/** The sources the ids name (direct refs, a decision prefix, meta links), then the chunks that hold an id
 *  token (newest first); each through the filters. */
function exactList(store: HistoryStore, parsed: ParsedQuery, filter: HistoryFilter, limit: number, ranked: (h: Array<{ chunkId: number; ref: string }>) => Ranked[]): Ranked[] {
  const direct: string[] = [];
  const fts: Ranked[] = [];
  for (const t of parsed.tokens) {
    const look = exactLookup(t);
    direct.push(...look.refs);
    if (look.prefix) direct.push(...store.refsWithPrefix(look.prefix, limit));
    if (look.meta) direct.push(...store.refsByMeta(look.meta.field, look.meta.value, limit));
    if (look.fts) fts.push(...ranked(store.searchWords({ body: look.fts }, filter, limit)));
  }
  const out: Ranked[] = [];
  for (const ref of new Set(direct)) {
    const src = store.getSource(ref);
    if (src && passes(src, filter)) out.push({ ref, at: src.at });
  }
  return [...out, ...fts.sort((a, b) => b.at - a.at)].slice(0, limit);
}

/** FTS5 on the normalized words (OR mode) and on the Arabic stems, best bm25 first. */
function wordsList(store: HistoryStore, parsed: ParsedQuery, filter: HistoryFilter, limit: number, maxTerms: number, ranked: (h: Array<{ chunkId: number; ref: string }>) => Ranked[]): Ranked[] {
  const body = safeFtsQuery(parsed.terms.join(" "), { mode: "any", maxTerms });
  const stems = arabicStems(parsed.terms.join(" "));
  return ranked(store.searchWords({ body, ...(stems ? { stems: safeFtsQuery(stems, { mode: "any", maxTerms }) } : {}) }, filter, limit));
}

interface MeaningAnswer {
  mode: MeaningMode;
  list: Ranked[];
  /** One list per extra filter, from the same query vector. */
  groups: Ranked[][];
}

/** The query's vector against the active tag's points, mapped back to chunks; the mode from the result and
 *  the coverage. A query in flight holds the gate, so the indexer's next embed batch waits for it. */
async function meaningList(
  deps: SearchDeps, query: string, filter: HistoryFilter, extra: HistoryFilter[], ranked: (h: Array<{ chunkId: number; ref: string }>) => Ranked[],
): Promise<MeaningAnswer> {
  const off = (reason: MeaningOffReason): MeaningAnswer => ({ mode: { meaning: "off", reason }, list: [], groups: [] });
  // No embed call when the vectors cannot answer, and none behind an indexer batch in flight.
  const staticOff = deps.vectors.offReason();
  if (staticOff) return off(staticOff);
  const vs = deps.vectorsState?.();
  if (vs?.state === "off" && vs.reason) return off(vs.reason);
  const leave = deps.gate.enter();
  try {
    let qv: Awaited<ReturnType<Embedder["embedQuery"]>>;
    try {
      if (deps.gate.batchActive()) {
        const vector = deps.embedder.cachedQuery?.(query);
        if (!vector) return off("embedder_busy");
        qv = { ok: true, vector };
      } else {
        qv = await deps.embedder.embedQuery(query);
      }
    } catch {
      return off("embedder_down");
    }
    if (!qv.ok) return off(qv.reason);
    const nearest = async (f: HistoryFilter): Promise<{ ok: true; list: Ranked[] } | { ok: false; reason: MeaningOffReason }> => {
      const res = await deps.vectors.search(qv.vector, {
        tag: deps.embedder.tag, ...(f.project !== undefined ? { project: f.project } : {}), ...(f.kinds ? { kinds: f.kinds } : {}),
        ...(f.since !== undefined ? { since: f.since } : {}), ...(f.until !== undefined ? { until: f.until } : {}),
      }, { limit: deps.cfg.vectors.knn, minScore: deps.cfg.vectors.minScore });
      if (!res.ok) return res;
      // The payload filter ran in Qdrant; the local check catches a payload older than its source.
      const list = ranked(deps.store.chunksByPointIds(res.value.map((h) => h.id))).filter((r) => {
        const src = deps.store.getSource(r.ref);
        return !!src && passes(src, f);
      });
      return { ok: true, list };
    };
    const [main, ...others] = await Promise.all([filter, ...extra].map(nearest));
    if (!main!.ok) return off(main!.reason);
    // A group that fails only loses its meaning matches; its word matches still count.
    const groups = others.map((o) => (o.ok ? o.list : []));
    await deps.store.prepareWork(deps.embedder.tag, deps.cfg.indexer?.sliceRows ?? INDEXER_DEFAULTS.sliceRows);
    const coverage = deps.store.coverage(deps.embedder.tag).ratio;
    return { mode: coverage >= deps.cfg.search.fullCoverage ? { meaning: "on" } : { meaning: "partial", coverage }, list: main!.list, groups };
  } catch {
    return off("vectors_down");
  } finally {
    leave();
  }
}

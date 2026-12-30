// Config `history` (ADR-0067, spec "Config"): `readHistoryCfg(raw)` keeps each value of the right type and
// range and falls back to its default for anything else, key by key, so one bad value never turns a guard
// off. It is pure. Secrets never live here: the embedder and Qdrant keys and the Qdrant URL are named by
// their environment variables (`keyEnv`, `urlEnv`) and read through the engine's env loader. Every
// `allowedCollections` entry must start with `neo_`; `next` is kept only when it names a complete model
// that differs from the active one and whose vectors have an allowed place to go.
import { isValidCron } from "../trigger";
import {
  HISTORY_DEFAULTS, SOURCE_KINDS,
  type ChunkCfg, type EmbedderCfg, type HistoryCfg, type IndexerCfg, type NextModelCfg, type ProvenanceCfg, type RememberCfg,
  type ReposCfg, type RunCommitsCfg, type SearchCfg, type SourcesCfg, type StoreCfg, type TrailersCfg, type VectorsCfg,
} from "./defaults";
import { TRAILER_MODES, type TrailerMode } from "../trailers";
import { isProjectName } from "./defaults";

type Raw = Record<string, unknown>;

const COLLECTION_PREFIX = "neo_";
/** An environment variable name (never a value). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const isObj = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
/** A whole number at least `min`. */
const int = (v: unknown, d: number, min = 1): number => (typeof v === "number" && Number.isInteger(v) && v >= min ? v : d);
/** A finite number in [min, max]. */
const num = (v: unknown, d: number, min: number, max: number): number => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : d);
const text = (v: unknown, d: string): string => (typeof v === "string" && v.trim() ? v.trim() : d);
const envName = (v: unknown, d: string): string => (typeof v === "string" && ENV_NAME.test(v.trim()) ? v.trim() : d);

function readChunk(raw: unknown, d: ChunkCfg): ChunkCfg {
  const r = obj(raw);
  const chars = int(r.chars, d.chars);
  const overlap = int(r.overlap, d.overlap, 0);
  return {
    chars,
    // The overlap must stay below the chunk size, or a chunk never moves on.
    overlap: overlap < chars ? overlap : d.overlap < chars ? d.overlap : 0,
    minChars: int(r.minChars, d.minChars),
    maxPerRef: int(r.maxPerRef, d.maxPerRef),
  };
}

/** A non-empty list of known source kinds, duplicates dropped; anything else is the default. */
function kindList(v: unknown, d: readonly string[]): string[] {
  const known = new Set<string>(SOURCE_KINDS);
  return Array.isArray(v) && v.length && v.every((k) => typeof k === "string" && known.has(k)) ? [...new Set(v as string[])] : [...d];
}

function readSources(raw: unknown, d: SourcesCfg & { kinds: string[] }): SourcesCfg & { kinds: string[] } {
  const r = obj(raw);
  const known = new Set<string>(SOURCE_KINDS);
  return {
    kinds: kindList(r.kinds, d.kinds),
    // An empty list is a valid value here (nothing is keyword-only); an unknown kind makes the whole list the default.
    keywordOnlyKinds: Array.isArray(r.keywordOnlyKinds) && r.keywordOnlyKinds.every((k) => typeof k === "string" && known.has(k))
      ? [...new Set(r.keywordOnlyKinds as string[])]
      : [...d.keywordOnlyKinds],
    prodIncidentText: bool(r.prodIncidentText, d.prodIncidentText),
    planMaxBytes: int(r.planMaxBytes, d.planMaxBytes),
    boilerplateMinRows: int(r.boilerplateMinRows, d.boilerplateMinRows),
    lineageDepth: int(r.lineageDepth, d.lineageDepth),
  };
}

function readEmbedder(raw: unknown, d: EmbedderCfg): EmbedderCfg {
  const r = obj(raw);
  const backoffMs = int(r.backoffMs, d.backoffMs);
  const backoffMaxMs = int(r.backoffMaxMs, d.backoffMaxMs);
  return {
    // The loopback rule is the adapter's (it reports `config_refused`, so the operator sees why).
    url: text(r.url, d.url),
    keyEnv: envName(r.keyEnv, d.keyEnv),
    model: text(r.model, d.model),
    revision: typeof r.revision === "string" ? r.revision.trim() : d.revision,
    dims: int(r.dims, d.dims),
    batch: int(r.batch, d.batch),
    timeoutMs: int(r.timeoutMs, d.timeoutMs),
    queryTimeoutMs: int(r.queryTimeoutMs, d.queryTimeoutMs),
    queryCache: int(r.queryCache, d.queryCache, 0),
    backoffMs,
    backoffMaxMs: backoffMaxMs >= backoffMs ? backoffMaxMs : Math.max(d.backoffMaxMs, backoffMs),
  };
}

function readVectors(raw: unknown, d: VectorsCfg): VectorsCfg {
  const r = obj(raw);
  const listed = Array.isArray(r.allowedCollections)
    ? (r.allowedCollections as unknown[]).flatMap((c) => (typeof c === "string" && c.trim().startsWith(COLLECTION_PREFIX) && c.trim().length > COLLECTION_PREFIX.length ? [c.trim()] : []))
    : [];
  const allowedCollections = listed.length ? [...new Set(listed)] : [...d.allowedCollections];
  const collection = text(r.collection, d.collection);
  return {
    urlEnv: envName(r.urlEnv, d.urlEnv),
    keyEnv: envName(r.keyEnv, d.keyEnv),
    // Kept only when allowed; else the default, which the adapter refuses in its turn if it is not allowed.
    collection: allowedCollections.includes(collection) ? collection : d.collection,
    allowedCollections,
    uploadBatch: int(r.uploadBatch, d.uploadBatch),
    timeoutMs: int(r.timeoutMs, d.timeoutMs),
    queryTimeoutMs: int(r.queryTimeoutMs, d.queryTimeoutMs),
    knn: int(r.knn, d.knn),
    minScore: num(r.minScore, d.minScore, 0, 1),
    driftRatio: num(r.driftRatio, d.driftRatio, Number.MIN_VALUE, 1),
  };
}

function readSearch(raw: unknown, d: SearchCfg): SearchCfg {
  const r = obj(raw);
  const w = obj(r.weights);
  const maxLimit = int(r.maxLimit, d.maxLimit);
  const defaultLimit = int(r.defaultLimit, d.defaultLimit);
  return {
    rrfK: int(r.rrfK, d.rrfK),
    weights: { meaning: num(w.meaning, d.weights.meaning, 0, Infinity), words: num(w.words, d.weights.words, 0, Infinity), lines: num(w.lines, d.weights.lines, 0, Infinity) },
    exactBoost: num(r.exactBoost, d.exactBoost, 0, Infinity),
    defaultLimit: defaultLimit <= maxLimit ? defaultLimit : Math.min(d.defaultLimit, maxLimit),
    maxLimit,
    listLimit: int(r.listLimit, d.listLimit),
    snippetChars: int(r.snippetChars, d.snippetChars),
    maxQueryChars: int(r.maxQueryChars, d.maxQueryChars),
    maxTerms: int(r.maxTerms, d.maxTerms),
    fullCoverage: num(r.fullCoverage, d.fullCoverage, Number.MIN_VALUE, 1),
    perSessionMinute: int(r.perSessionMinute, d.perSessionMinute),
    reserved: readReserved(r.reserved, d.reserved),
  };
}

/** An empty `groups` list turns the places off; a list with no usable group keeps the default. */
function readReserved(raw: unknown, d: SearchCfg["reserved"]): SearchCfg["reserved"] {
  const r = obj(raw);
  const groups = Array.isArray(r.groups)
    ? r.groups.flatMap((g) => {
      const x = obj(g);
      const kinds = Array.isArray(x.kinds) ? x.kinds.filter((k): k is (typeof SOURCE_KINDS)[number] => (SOURCE_KINDS as readonly string[]).includes(k as string)) : [];
      const places = int(x.places, 0);
      return kinds.length && places > 0 ? [{ kinds, places }] : [];
    })
    : undefined;
  const usable = groups !== undefined && (groups.length > 0 || (r.groups as unknown[]).length === 0);
  return { within: int(r.within, d.within), groups: usable ? groups! : d.groups };
}

function readIndexer(raw: unknown, d: IndexerCfg): IndexerCfg {
  const r = obj(raw);
  return {
    feedBatch: int(r.feedBatch, d.feedBatch),
    sliceRows: int(r.sliceRows, d.sliceRows),
    busyPauseMs: int(r.busyPauseMs, d.busyPauseMs, 0),
    reconcileRows: int(r.reconcileRows, d.reconcileRows),
    embedBatchesPerPass: int(r.embedBatchesPerPass, d.embedBatchesPerPass),
    embedGrowAfter: int(r.embedGrowAfter, d.embedGrowAfter),
    uploadBatchesPerPass: int(r.uploadBatchesPerPass, d.uploadBatchesPerPass),
    embedPriority: embedPriority(r.embedPriority, d.embedPriority),
  };
}

/** Kinds in order, unknown ones dropped and duplicates kept once; a list with no known kind is the default. */
function embedPriority(v: unknown, d: readonly string[]): string[] {
  if (!Array.isArray(v)) return [...d];
  const known = new Set<string>(SOURCE_KINDS);
  const list = [...new Set(v.filter((k): k is string => typeof k === "string" && known.has(k)))];
  return list.length ? list : [...d];
}

/** A non-empty list of non-empty strings that pass `ok`; else the default. */
function strList(v: unknown, d: readonly string[], ok: (s: string) => boolean): string[] {
  return Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x.trim() !== "" && ok(x.trim())) ? [...new Set((v as string[]).map((x) => x.trim()))] : [...d];
}

/** A pathspec glob for git: no braces (git pathspecs do not expand them), no NUL, no leading dash. */
const globOk = (g: string): boolean => !/[{}\0]/.test(g) && !g.startsWith("-") && !g.startsWith(":");
/** A git ref name for reading files: no leading dash, no space or control character, no `..`. */
const refOk = (r: string): boolean => /^[\w][\w./@-]*$/.test(r) && !r.includes("..");
const COMMIT_REF_SELECTORS = new Set(["--branches", "--remotes", "--tags"]);

function readRepos(raw: unknown, d: ReposCfg): ReposCfg {
  const r = obj(raw);
  // include/exclude may be empty lists; an entry that is not a project name makes the list the default.
  const names = (v: unknown, dd: string[]): string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string" && isProjectName(x)) ? [...new Set(v as string[])] : [...dd];
  const fr = obj(r.fileRefs);
  const fileRefs = Object.fromEntries(Object.entries(fr).filter(([k, v]) => isProjectName(k) && typeof v === "string" && refOk(v.trim())).map(([k, v]) => [k, (v as string).trim()]));
  const bad = Object.keys(fr).length > 0 && Object.keys(fileRefs).length !== Object.keys(fr).length;
  return {
    enabled: bool(r.enabled, d.enabled),
    include: names(r.include, d.include),
    exclude: names(r.exclude, d.exclude),
    scanEveryMs: int(r.scanEveryMs, d.scanEveryMs),
    itemsPerPass: int(r.itemsPerPass, d.itemsPerPass),
    commitRefs: strList(r.commitRefs, d.commitRefs, (s) => COMMIT_REF_SELECTORS.has(s)),
    merges: bool(r.merges, d.merges),
    adrGlobs: strList(r.adrGlobs, d.adrGlobs, globOk),
    termFiles: strList(r.termFiles, d.termFiles, globOk),
    fileRefs: bad ? { ...d.fileRefs } : fileRefs,
    memory: bool(r.memory, d.memory),
    gitTimeoutMs: int(r.gitTimeoutMs, d.gitTimeoutMs),
  };
}

function readProvenance(raw: unknown, d: ProvenanceCfg): ProvenanceCfg {
  const r = obj(raw);
  return {
    enabled: bool(r.enabled, d.enabled),
    kinds: kindList(r.kinds, d.kinds),
    checksPerPass: int(r.checksPerPass, d.checksPerPass),
    batchBytes: int(r.batchBytes, d.batchBytes, 0),
    maxPathsPerSource: int(r.maxPathsPerSource, d.maxPathsPerSource, 0),
  };
}

function readRunCommits(raw: unknown, d: RunCommitsCfg): RunCommitsCfg {
  const r = obj(raw);
  return { enabled: bool(r.enabled, d.enabled), clockSkewMs: int(r.clockSkewMs, d.clockSkewMs, 0) };
}

const isMode = (v: unknown): v is TrailerMode => typeof v === "string" && (TRAILER_MODES as readonly string[]).includes(v);
function readTrailers(raw: unknown, d: TrailersCfg): TrailersCfg {
  const r = obj(raw);
  const projects = Object.fromEntries(Object.entries(obj(r.projects)).filter(([k, v]) => isProjectName(k) && isMode(v)));
  return { mode: isMode(r.mode) ? r.mode : d.mode, projects: Object.keys(projects).length ? (projects as Record<string, TrailerMode>) : { ...d.projects } };
}

function readRemember(raw: unknown, d: RememberCfg): RememberCfg {
  const r = obj(raw);
  const minChars = int(r.minChars, d.minChars);
  const maxChars = int(r.maxChars, d.maxChars);
  return { minChars, maxChars: maxChars >= minChars ? maxChars : Math.max(d.maxChars, minChars), perSessionHour: int(r.perSessionHour, d.perSessionHour) };
}

/** The store reads the embed order and the keyword-only kinds from `indexer` and `sources` (one source of truth). */
function readStore(raw: unknown, d: StoreCfg, indexer: IndexerCfg, sources: SourcesCfg): StoreCfg {
  return { lockStaleMs: int(obj(raw).lockStaleMs, d.lockStaleMs), embedPriority: [...indexer.embedPriority], keywordOnlyKinds: [...sources.keywordOnlyKinds] };
}

/** The next model during a model change (ADR-0067 Decision 4.6), or null. Kept only with a model id and a
 *  revision, a tag that differs from the active one, and an allowed `neo_` collection when its dimensions
 *  differ (the active collection holds only one size). */
function readNext(raw: unknown, active: EmbedderCfg, vectors: VectorsCfg): NextModelCfg | null {
  if (!isObj(raw)) return null;
  const r = raw;
  if (typeof r.model !== "string" || !r.model.trim() || typeof r.revision !== "string" || !r.revision.trim()) return null;
  const e = readEmbedder(r, HISTORY_DEFAULTS.embedder);
  if (e.model === active.model && e.revision === active.revision && e.dims === active.dims) return null;
  const collection = typeof r.collection === "string" ? r.collection.trim() : undefined;
  if (collection !== undefined && !(collection.startsWith(COLLECTION_PREFIX) && vectors.allowedCollections.includes(collection))) return null;
  if (e.dims !== active.dims && (collection === undefined || collection === vectors.collection)) return null;
  return { ...e, ...(collection ? { collection } : {}) };
}

/** Config `history`: a value of the right type and range is kept, anything else is its default. */
export function readHistoryCfg(raw: unknown): HistoryCfg {
  const r = obj(raw);
  const d = HISTORY_DEFAULTS;
  const embedder = readEmbedder(r.embedder, d.embedder);
  const vectors = readVectors(r.vectors, d.vectors);
  const cron = typeof r.reconcileCron === "string" ? r.reconcileCron.trim() : "";
  const sources = readSources(r.sources, d.sources);
  const indexer = readIndexer(r.indexer, d.indexer);
  return {
    enabled: bool(r.enabled, d.enabled),
    dbPath: text(r.dbPath, d.dbPath),
    chunk: readChunk(r.chunk, d.chunk),
    sources,
    embedder,
    next: readNext(r.next, embedder, vectors),
    retireAfterDays: int(r.retireAfterDays, d.retireAfterDays),
    vectors,
    search: readSearch(r.search, d.search),
    indexer,
    reconcileCron: cron && isValidCron(cron) ? cron : d.reconcileCron,
    feedKeep: int(r.feedKeep, d.feedKeep),
    degradedAlertMinutes: int(r.degradedAlertMinutes, d.degradedAlertMinutes),
    remember: readRemember(r.remember, d.remember),
    telegram: { findLimit: int(obj(r.telegram).findLimit, d.telegram.findLimit) },
    store: readStore(r.store, d.store, indexer, sources),
    repos: readRepos(r.repos, d.repos),
    provenance: readProvenance(r.provenance, d.provenance),
    runCommits: readRunCommits(r.runCommits, d.runCommits),
    trailers: readTrailers(r.trailers, d.trailers),
  };
}

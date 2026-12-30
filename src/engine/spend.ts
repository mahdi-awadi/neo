/**
 * Spend core (W4, ADR-0090): the pure delta rule, the stream tally and the Claude/Codex readings.
 * A leaf module with type-only imports: the session runner imports it, so it must never import the
 * runner's functions. `readingTotal` is pinned equal to the runner's `totalTokens` by a test.
 */
import type { RunTokens } from "./session-runner";

export interface Usage extends RunTokens {
  write1h: number;
  write5m: number;
  costUsd: number;
}
/** One SDK result (Claude: the running total of the query) or one turn (Codex). */
export interface Reading extends Usage {
  byModel: Record<string, Usage>;
}
export type SpendRule = "zeroed" | "turn" | "next" | "reset" | "fresh" | "unknown_base" | "continued" | "restarted" | "partial" | "metered" | "rebased";
/** Whose work a journal row is: the main agent, a helper (subagent) or a fork. */
export type AgentKind = "main" | "helper" | "fork";
export interface Delta {
  rule: SpendRule;
  spent: Reading;
  /** The session's booked total after this entry. */
  booked: Reading;
}
export interface DeltaInput {
  provider: "claude" | "codex";
  reading: Reading;
  /** The tally of this span (§4.2). */
  streamed: Reading;
  /** The first reading of this query(). */
  first: boolean;
  /** The query started with `resume` (with or without forkSession). */
  resumed: boolean;
  /** Not first: this query's previous reading. First: the resume source's booked total. */
  previous?: Reading;
}

/**
 * Whether Codex's `input_tokens` already includes `cached_input_tokens` (spec §4.3).
 * set by probe K.5 (docs/sdk-notes.md, W4 probes). Spec default: true.
 */
export const CODEX_INPUT_INCLUDES_CACHED = true;

const USAGE_KEYS = ["input", "output", "cacheRead", "cacheCreation", "write1h", "write5m", "costUsd"] as const;
/** The counts the "no count below previous" test compares (§4.1). */
const COMPARED_KEYS = ["input", "output", "cacheRead", "cacheCreation", "costUsd"] as const;

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}
function zeroUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0 };
}
function plus(a: Usage, b: Usage): Usage {
  const o = zeroUsage();
  for (const k of USAGE_KEYS) o[k] = a[k] + b[k];
  return o;
}
/** a − b, each count clamped at 0. */
function minus(a: Usage, b: Usage): Usage {
  const o = zeroUsage();
  for (const k of USAGE_KEYS) o[k] = Math.max(0, a[k] - b[k]);
  return o;
}
function pickUsage(x: Usage): Usage {
  const o = zeroUsage();
  for (const k of USAGE_KEYS) o[k] = x[k];
  return o;
}
function tokensOf(x: Usage | undefined): number {
  return x ? x.input + x.output + x.cacheRead + x.cacheCreation : 0;
}
function allZero(x: Usage): boolean {
  return USAGE_KEYS.every((k) => x[k] === 0);
}
/** True when one compared count of `reading` is below `previous` (a shrink, not growth). */
export function anyBelow(reading: Usage, previous: Usage): boolean {
  return COMPARED_KEYS.some((k) => reading[k] < previous[k]);
}

function sumByModel(a: Record<string, Usage>, b: Record<string, Usage>): Record<string, Usage> {
  const out: Record<string, Usage> = {};
  for (const [m, x] of Object.entries(a)) out[m] = x;
  for (const [m, x] of Object.entries(b)) out[m] = out[m] ? plus(out[m], x) : x;
  return out;
}

export function sumReadings(a: Reading | undefined, b: Reading | undefined): Reading | undefined {
  if (!a) return b;
  if (!b) return a;
  return { ...plus(a, b), byModel: sumByModel(a.byModel, b.byModel) };
}

/** One input + output + cache read + cache write (W1 §6.9 rule); same sum as `totalTokens`. */
export function readingTotal(r: Reading | undefined): number {
  return tokensOf(r);
}

/** reading − previous, for the total and for each model key (a model missing from previous counts 0). */
export function diffReading(reading: Reading, previous: Reading): Reading {
  const byModel: Record<string, Usage> = {};
  for (const [m, x] of Object.entries(reading.byModel)) byModel[m] = minus(x, previous.byModel[m] ?? zeroUsage());
  return { ...minus(reading, previous), byModel };
}

export const emptyReading = (): Reading => ({ ...zeroUsage(), byModel: {} });

/** The reading's cost share for a streamed tally of an unknown base: the tally carries no cost, so the meter would miss
 *  the first resumed result. The share is by tokens, capped at 1; the reading's history is not booked. */
function proratedCost(reading: Reading, streamed: Reading): number {
  const all = tokensOf(reading);
  if (all <= 0 || reading.costUsd <= 0) return 0;
  return reading.costUsd * Math.min(1, tokensOf(streamed) / all);
}

/** §4.1, first match. */
export function spendDelta(i: DeltaInput): Delta {
  const { reading, streamed, previous } = i;
  if (allZero(reading)) return { rule: "zeroed", spent: emptyReading(), booked: previous ?? emptyReading() };
  if (i.provider === "codex") return { rule: "turn", spent: reading, booked: reading };
  if (!i.first) {
    const base = previous ?? emptyReading();
    if (!anyBelow(reading, base)) return { rule: "next", spent: diffReading(reading, base), booked: reading };
    return { rule: "reset", spent: reading, booked: reading };
  }
  if (!i.resumed) return { rule: "fresh", spent: reading, booked: reading };
  if (!previous) return { rule: "unknown_base", spent: { ...streamed, costUsd: proratedCost(reading, streamed) }, booked: reading };
  if (!anyBelow(reading, previous) && tokensOf(reading) - tokensOf(previous) >= tokensOf(streamed)) {
    return { rule: "continued", spent: diffReading(reading, previous), booked: reading };
  }
  return { rule: "restarted", spent: reading, booked: reading };
}

/** A span with streamed usage and no readable reading: books the tally.
 *  - An aborted turn (an interrupt or a crash): the session's booked total stays at the last result's reading. The CLI's
 *    saved total leaves the aborted turn out, so adding the tally would send the next resume to "restarted" and book
 *    the history again (AC A.6). With no earlier result the booked total is empty.
 *  - A `completed` turn (a result whose usage the SDK did not report): the CLI's saved total includes it, so the booked
 *    total grows by the tally and the next reading is not booked twice. */
export function partialDelta(booked: Reading | undefined, streamed: Reading, completed: boolean = false): Delta {
  return { rule: "partial", spent: streamed, booked: completed ? (sumReadings(booked, streamed) ?? streamed) : (booked ?? emptyReading()) };
}

/** The SDK result's `modelUsage` summed into one reading; the cost is `total_cost_usd`. Undefined when no entry is usable. */
export function modelUsageReading(modelUsage: unknown, totalCostUsd: unknown): Reading | undefined {
  if (!modelUsage || typeof modelUsage !== "object") return undefined;
  let total: Usage | undefined;
  const byModel: Record<string, Usage> = {};
  for (const [key, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    const bare = key.replace(/\[1m\]$/i, "");
    const model = typeof e.canonicalModel === "string" && e.canonicalModel ? e.canonicalModel : bare;
    const entry: Usage = {
      input: num(e.inputTokens),
      output: num(e.outputTokens),
      cacheRead: num(e.cacheReadInputTokens),
      cacheCreation: num(e.cacheCreationInputTokens),
      write1h: num(e.cacheCreationEphemeral1hInputTokens),
      write5m: num(e.cacheCreationEphemeral5mInputTokens),
      costUsd: num(e.costUSD),
    };
    byModel[model] = byModel[model] ? plus(byModel[model], entry) : entry;
    total = total ? plus(total, entry) : entry;
  }
  if (!total) return undefined;
  return { ...total, costUsd: num(totalCostUsd), byModel };
}

/** A Codex `turn.completed` usage block (§4.3). Cost is 0 and `byModel` is empty. */
export function codexReading(usage: unknown, inputIncludesCached: boolean = CODEX_INPUT_INCLUDES_CACHED): Reading | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const cached = num(u.cached_input_tokens);
  const input = num(u.input_tokens);
  return {
    ...zeroUsage(),
    input: inputIncludesCached ? Math.max(0, input - cached) : input,
    output: num(u.output_tokens),
    cacheRead: cached,
    cacheCreation: num(u.cache_write_input_tokens),
    byModel: {},
  };
}

export interface TallyMessage {
  id?: string;
  model?: string;
  mainThread: boolean;
  usage: Record<string, number>;
}
export interface TallySpan {
  streamed: Reading;
  apiCalls: number;
  subagentCalls: number;
  /** The last main-thread call's input side. */
  context?: { tokens: number; model?: string };
  /** Once per query. */
  firstCall?: { input: number; cacheRead: number; cacheWrite: number; model?: string };
}
export interface StreamTally {
  add(m: TallyMessage): void;
  take(): TallySpan;
  pending(): boolean;
}

interface TallyEntry {
  usage: Usage;
  model?: string;
  mainThread: boolean;
}

/** SDK usage field names the tally reads (flat; the 1h/5m split is optional). */
const USAGE_FIELDS: ReadonlyArray<readonly [keyof Usage, string]> = [
  ["input", "input_tokens"],
  ["output", "output_tokens"],
  ["cacheRead", "cache_read_input_tokens"],
  ["cacheCreation", "cache_creation_input_tokens"],
  ["write1h", "ephemeral_1h_input_tokens"],
  ["write5m", "ephemeral_5m_input_tokens"],
];

export function createStreamTally(): StreamTally {
  let byId = new Map<string, TallyEntry>();
  let anon: TallyEntry[] = [];
  let lastMain: TallyEntry | undefined;
  let first: TallyEntry | undefined;
  let firstTaken = false;

  const entries = (): TallyEntry[] => [...byId.values(), ...anon];

  return {
    add(m) {
      const usage = zeroUsage();
      for (const [k, name] of USAGE_FIELDS) usage[k] = num(m.usage?.[name]);
      let entry = m.id !== undefined ? byId.get(m.id) : undefined;
      if (entry) {
        for (const k of USAGE_KEYS) entry.usage[k] = Math.max(entry.usage[k], usage[k]);
        if (m.model) entry.model = m.model;
      } else {
        entry = { usage, mainThread: m.mainThread, ...(m.model ? { model: m.model } : {}) };
        if (m.id !== undefined) byId.set(m.id, entry);
        else anon.push(entry);
      }
      if (entry.mainThread) {
        lastMain = entry;
        if (!first) first = entry;
      }
    },
    take() {
      const all = entries();
      let total = zeroUsage();
      const byModel: Record<string, Usage> = {};
      let apiCalls = 0;
      let subagentCalls = 0;
      for (const e of all) {
        total = plus(total, e.usage);
        if (e.model) byModel[e.model] = byModel[e.model] ? plus(byModel[e.model], e.usage) : pickUsage(e.usage);
        if (e.mainThread) apiCalls++;
        else subagentCalls++;
      }
      const span: TallySpan = { streamed: { ...total, byModel }, apiCalls, subagentCalls };
      if (lastMain) {
        const c = lastMain.usage;
        span.context = { tokens: c.input + c.cacheRead + c.cacheCreation, ...(lastMain.model ? { model: lastMain.model } : {}) };
      }
      if (first && !firstTaken && all.includes(first)) {
        const c = first.usage;
        span.firstCall = { input: c.input, cacheRead: c.cacheRead, cacheWrite: c.cacheCreation, ...(first.model ? { model: first.model } : {}) };
        firstTaken = true;
      }
      byId = new Map();
      anon = [];
      lastMain = undefined;
      return span;
    },
    pending() {
      return byId.size > 0 || anon.length > 0;
    },
  };
}

/** Completeness for reports. The meter's historical normalization of missing data still applies to
 * its deltas. A normalized zero is not evidence that the SDK measured zero. */
function countPresent(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function optionalCount(v: unknown): boolean {
  return v === undefined || countPresent(v);
}
export function claudeUsageKnown(usage: unknown): boolean {
  if (!usage || typeof usage !== "object") return false;
  const rows = Object.values(usage as Record<string, unknown>);
  return rows.length > 0 && rows.every((row) => {
    if (!row || typeof row !== "object") return false;
    const r = row as Record<string, unknown>;
    return countPresent(r.inputTokens) && countPresent(r.outputTokens) &&
      optionalCount(r.cacheReadInputTokens) && optionalCount(r.cacheCreationInputTokens);
  });
}
export function codexUsageKnown(usage: unknown): boolean {
  if (!usage || typeof usage !== "object") return false;
  const r = usage as Record<string, unknown>;
  return countPresent(r.input_tokens) && countPresent(r.output_tokens) && countPresent(r.cached_input_tokens) &&
    (!CODEX_INPUT_INCLUDES_CACHED || r.cached_input_tokens <= r.input_tokens) && optionalCount(r.cache_write_input_tokens);
}
export function usdProxyKnown(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

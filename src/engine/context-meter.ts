// One context reader (WCCA W4, spec §3.6 and §6.1): journal first, transcript second, none last, and
// the live SDK reading (getContextUsage) on top of them at a settle. Deterministic; the live reader
// is bounded by a timer, so a stuck control call never holds the daemon, and a late answer is never
// reported as a live reading.
import { sessionContext, windowTokensFor, knownWindowFor, contextWindows, journalFacts, type ContextSignals } from "./context-policy";
import type { Ledger } from "./ledger";

/** Status surfaces use the same journal-first measurement and session window as the worker.
 *  Keep the injected reader for fixtures and for callers that supply a measured signal. */
export interface StatusContextDeps {
  ledger: Pick<Ledger, "getMeta" | "modelWindows" | "sessionFacts">;
  signals?: (folder: string, sdkSessionId: string, opts?: { windowTokensByModel?: Record<string, number> }) => ContextSignals;
  windowTokensByModel?: Record<string, number>;
}

export function statusContext(d: StatusContextDeps, folder: string, sid: string, now: number): ContextSignals | undefined {
  const windowTokensByModel = contextWindows(d.ledger, d.windowTokensByModel, sid);
  if (d.signals) return d.signals(folder, sid, { windowTokensByModel });
  const measured = measureContext(folder, sid, { facts: journalFacts(d.ledger), windowTokensByModel, now: () => now });
  // The policy's neutral fallback is not a measurement of free capacity.
  return measured.source === "none" ? undefined : measured;
}

export interface ContextFacts {
  contextTokens?: number;
  model?: string;
  responses: number;
  firstAt: number;
  lastAt: number;
}
export interface LiveContext {
  totalTokens: number;
  maxTokens: number;
  percentage: number;
  model: string;
  categories: Partial<Record<string, number>>;
}
export type MeasuredContext = ContextSignals & {
  source: "live" | "journal" | "transcript" | "none";
  categories?: LiveContext["categories"];
};

export interface MeasureDeps {
  /** The journal reader (ledger.sessionFacts, mapped to ContextFacts). */
  facts?: (sid: string) => ContextFacts | undefined;
  transcript?: typeof sessionContext;
  windowTokensByModel?: Record<string, number>;
  now?: () => number;
}

/** Synchronous: journal, then transcript (each response once), then none. Never throws. */
export function measureContext(folder: string, sessionId: string, d: MeasureDeps = {}): MeasuredContext {
  const now = d.now ?? (() => Date.now());
  let f: ContextFacts | undefined;
  try {
    f = d.facts?.(sessionId);
  } catch {
    f = undefined; // an unreadable journal changes nothing: the transcript answers
  }
  if (f && f.contextTokens !== undefined && Number.isFinite(f.contextTokens) && f.contextTokens >= 0) {
    const windowTokens = windowTokensFor(f.model, d.windowTokensByModel);
    return {
      occupancy: f.contextTokens / windowTokens,
      contextTokens: f.contextTokens,
      turns: f.responses,
      ageMs: Math.max(0, now() - f.firstAt),
      idleMs: Math.max(0, now() - f.lastAt),
      ...(knownWindowFor(f.model, d.windowTokensByModel) === undefined ? { windowKnown: false } : {}),
      windowTokens,
      ...(f.model ? { model: f.model } : {}),
      source: "journal",
    };
  }
  const read = d.transcript ?? sessionContext;
  const sig = read(folder, sessionId, { now, ...(d.windowTokensByModel ? { windowTokensByModel: d.windowTokensByModel } : {}) });
  return { ...sig, source: sig.turns > 0 ? "transcript" : "none" };
}

/** Live first. A missing reader, a timeout, an error or an unusable answer gives the fallback, and
 *  `onUnavailable` hears of it once. Never throws. `timeoutMs` 0 = no timer. */
export async function measureLive(
  live: (() => Promise<LiveContext | undefined>) | undefined,
  fallback: () => MeasuredContext,
  timeoutMs: number,
  onUnavailable?: (reason: "timeout" | "error" | "empty") => void,
): Promise<MeasuredContext> {
  if (!live) return fallback();
  const TIMEOUT = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = timeoutMs > 0 ? new Promise<typeof TIMEOUT>((res) => (timer = setTimeout(() => res(TIMEOUT), timeoutMs))) : undefined;
  const fail = (reason: "timeout" | "error" | "empty"): MeasuredContext => {
    try {
      onUnavailable?.(reason);
    } catch {
      /* a reporter must not break a reading */
    }
    return fallback();
  };
  try {
    const call = (async () => live())();
    const r = await (bound ? Promise.race([call, bound]) : call);
    if (r === TIMEOUT) {
      call.catch(() => undefined); // a late failure is nobody's news
      return fail("timeout");
    }
    if (!r || !Number.isFinite(r.totalTokens) || !Number.isFinite(r.maxTokens) || r.maxTokens <= 0 || r.totalTokens < 0) return fail("empty");
    const { windowKnown: _guess, ...base } = fallback(); // turns, age and idle come from the journal or the transcript; the live window is a fact
    return {
      ...base,
      occupancy: r.totalTokens / r.maxTokens,
      contextTokens: r.totalTokens,
      windowTokens: r.maxTokens,
      model: r.model,
      source: "live",
      categories: r.categories,
    };
  } catch {
    return fail("error");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

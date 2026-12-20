// Deterministic Claude-subscription usage accounting — NO AI. Sums per-turn token usage
// from Claude Code's own transcript JSONL into rolling 1h / 24h / 7d windows, reads the
// weekly reset from claude.json, and applies optional operator caps to derive "remaining".
// Every number is measured, not modelled. Ported (trimmed, functional) from operant's
// session-usage.ts — this is what replaces the meaningless dollar "budget" on a subscription.
//
// Source of truth: ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl, where each assistant
// turn carries message.usage = {input_tokens, cache_creation_input_tokens,
// cache_read_input_tokens, output_tokens}.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { transcriptBoundary } from "./resume-cache";

export type UsageTurn = {
  ts: number; // epoch ms (from the line's ISO timestamp)
  input: number;
  cacheCreation: number;
  cacheRead: number;
  output: number;
};

export type WindowUsage = {
  consumedTokens: number;
  consumedInput: number;
  consumedOutput: number;
  capTokens: number | null;
  remaining: number | null;
};

/** Live subscription rate-limit info from the SDK's rate_limit_event (claude.ai plans).
 * `utilization` (a fraction near the limit; absent when well within) and `resetsAt` (epoch
 * SECONDS) are what Claude itself reports — far better than a guessed cap. */
export type RateLimitInfo = {
  status?: string; // allowed | allowed_warning | rejected
  isUsingOverage?: boolean;
  overageInUse?: boolean;
  overageEnabled?: boolean;
  overageStatus?: string;
  rateLimitType?: string; // five_hour | seven_day | seven_day_opus | seven_day_sonnet | overage
  resetsAt?: number; // epoch seconds
  utilization?: number; // present as you approach the limit
  /** Epoch ms when the number was read (the plan reading sets it); kept with the number when a later sample has none. */
  sampledAt?: number;
};

/** The newer info for one window type (ADR-0113 §5): for the same reset, a sample without a number keeps the held
 *  number (and its age); a new reset replaces everything. */
export function mergeRateLimit(held: RateLimitInfo | undefined, next: RateLimitInfo, solo = false): RateLimitInfo {
  // Plan readings supply numbers without the SDK's extra-billing flags. A read of the
  // same window cannot silently erase evidence that the provider allows overages.
  if (solo && held && held.resetsAt === next.resetsAt) {
    for (const key of ["isUsingOverage", "overageInUse", "overageEnabled", "overageStatus"] as const) {
      if (held[key] !== undefined && next[key] === undefined) next = { ...next, [key]: held[key] };
    }
  }
  if (!held || typeof next.utilization === "number" || typeof held.utilization !== "number" || held.resetsAt !== next.resetsAt) return next;
  return { ...next, utilization: held.utilization, ...(held.sampledAt !== undefined ? { sampledAt: held.sampledAt } : {}) };
}

/** The SDK can send an account-level signal without naming a limit window. */
export function reportsOverage(info: RateLimitInfo): boolean {
  return !!(info.isUsingOverage || info.overageInUse || info.overageEnabled
    || info.overageStatus === "allowed" || info.overageStatus === "allowed_warning"
    || info.rateLimitType === "overage"
    || (info.rateLimitType === "extra_usage" && typeof info.utilization === "number" && info.utilization > 0));
}

/** A reported utilization as a fraction: a value over 1 is a percent (spec 4.7). The one normaliser for the guard and `/usage`. */
export function utilizationShare(u: number): number {
  return u > 1 ? u / 100 : u;
}

/** The latest reset (epoch seconds) of a window type that is still in the future at `nowMs`; undefined when none is. */
export function futureReset(limits: readonly RateLimitInfo[], type: "five_hour" | "seven_day", nowMs: number): number | undefined {
  let found: number | undefined;
  for (const l of limits) if (l.rateLimitType === type && typeof l.resetsAt === "number" && l.resetsAt > nowMs / 1000) found = l.resetsAt;
  return found;
}

export type UsageSnapshot = {
  perWindow: { hourly: WindowUsage; daily: WindowUsage; weekly: WindowUsage };
  contextOccupancy: number; // last turn's live context fill (health signal)
  weeklyResetAt: number | null; // authoritative weekly reset from claude.json
  rateLimits: RateLimitInfo[]; // latest per window type, from rate_limit_event
  turnCount: number;
  computedAt: number;
};

export type UsageCaps = { hourly?: number; daily?: number; weekly?: number };

export const WINDOW_MS = { hourly: 3600_000, daily: 86400_000, weekly: 604800_000 } as const;

// --- pure functions (the unit-test surface) -------------------------------

export function parseTranscriptUsage(jsonl: string): UsageTurn[] {
  const rows: UsageRows = new Map();
  addUsage(rows, jsonl);
  return [...rows.values()];
}

type UsageRows = Map<string | symbol, UsageTurn>;

function addUsage(rows: UsageRows, jsonl: string): void {
  // One API response is written as several lines that share message.id, each repeating the
  // usage. Count the response once: keep the largest value of each field, and the timestamp
  // of its first line. Lines without an id each stand alone. Order follows first occurrence.
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: { type?: string; timestamp?: string; message?: { id?: string; usage?: Record<string, number> } };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // tolerate partial/corrupt lines
    }
    if (obj?.type !== "assistant") continue;
    const u = obj?.message?.usage;
    if (!u) continue;
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (Number.isNaN(ts)) continue;
    const turn: UsageTurn = {
      ts,
      input: u.input_tokens ?? 0,
      cacheCreation: u.cache_creation_input_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      output: u.output_tokens ?? 0,
    };
    const id = typeof obj.message?.id === "string" && obj.message.id ? obj.message.id : Symbol();
    const seen = rows.get(id);
    // Keep the previous snapshot immutable while reading an append that could still fail.
    rows.set(id, seen ? {
      ts: seen.ts,
      input: Math.max(seen.input, turn.input),
      cacheCreation: Math.max(seen.cacheCreation, turn.cacheCreation),
      cacheRead: Math.max(seen.cacheRead, turn.cacheRead),
      output: Math.max(seen.output, turn.output),
    } : turn);
  }
}

export function turnTotalTokens(t: UsageTurn): number {
  return t.input + t.cacheCreation + t.cacheRead + t.output;
}

export function tokensInWindow(
  turns: UsageTurn[],
  windowStart: number,
  windowEnd: number,
): { tokens: number; input: number; output: number } {
  let tokens = 0;
  let input = 0;
  let output = 0;
  for (const t of turns) {
    if (t.ts < windowStart || t.ts > windowEnd) continue;
    tokens += turnTotalTokens(t);
    input += t.input;
    output += t.output;
  }
  return { tokens, input, output };
}

// Live context-window occupancy = the most recent turn's input + both cache fields.
export function contextOccupancy(turns: UsageTurn[]): number {
  if (!turns.length) return 0;
  let last = turns[0];
  for (const t of turns) if (t.ts >= last.ts) last = t;
  return last.input + last.cacheCreation + last.cacheRead;
}

// Isolate the (version-fragile) claude.json read behind one adapter: any missing/renamed
// key degrades to null, never throws.
export function readPlanLimitsEndDate(claudeJson: unknown): number | null {
  const raw = (claudeJson as any)?.cachedGrowthBookFeatures?.tengu_saffron_lattice?.planLimitsEndDate;
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function windowUsage(turns: UsageTurn[], now: number, span: number, cap?: number): WindowUsage {
  const { tokens, input, output } = tokensInWindow(turns, now - span, now);
  const capTokens = cap ?? null;
  return {
    consumedTokens: tokens,
    consumedInput: input,
    consumedOutput: output,
    capTokens,
    remaining: capTokens != null ? Math.max(0, capTokens - tokens) : null,
  };
}

export function computeUsageSnapshot(
  turns: UsageTurn[],
  now: number,
  opts?: { caps?: UsageCaps; weeklyResetAt?: number | null; rateLimits?: RateLimitInfo[] },
): UsageSnapshot {
  const caps = opts?.caps ?? {};
  return {
    perWindow: {
      hourly: windowUsage(turns, now, WINDOW_MS.hourly, caps.hourly),
      daily: windowUsage(turns, now, WINDOW_MS.daily, caps.daily),
      weekly: windowUsage(turns, now, WINDOW_MS.weekly, caps.weekly),
    },
    contextOccupancy: contextOccupancy(turns),
    weeklyResetAt: opts?.weeklyResetAt ?? null,
    rateLimits: opts?.rateLimits ?? [],
    turnCount: turns.length,
    computedAt: now,
  };
}

// --- meter: aggregates transcripts across all projects --------------------

export interface UsageMeter {
  /** Daemon reads use the background reader. Standalone callers can read synchronously. */
  reader?: {
    read(now: number): Promise<UsageSnapshot | undefined>;
    peek(now: number): UsageSnapshot | undefined;
    close(): void;
  };
  snapshot(now?: number): UsageSnapshot;
  /** The live rate-limit windows alone, straight from memory — NO transcript walk. `snapshot()`
   *  re-reads every file under ~/.claude/projects, which is fine for `/usage` but far too heavy for
   *  a path every operator message takes. */
  rateLimits(): RateLimitInfo[];
  /** Record a rate_limit_event from a worker run (latest per window type is retained). */
  noteRateLimit(info: RateLimitInfo): void;
  /** Load saved limit samples at boot. A type already noted live is kept (it is newer). */
  seed(samples: RateLimitInfo[]): void;
}

interface TranscriptUsage {
  dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number;
  stamp: ReturnType<typeof Bun.hash>;
  /** The next read begins immediately after the last complete newline. */
  offset: number;
  complete: UsageRows;
  /** Includes a valid last record without a newline, replaced on the next append. */
  current: UsageRows;
}

function readTranscript(file: string, previous?: TranscriptUsage): TranscriptUsage | undefined {
  const stat = lstatSync(file);
  if (!stat.isFile()) return undefined;
  if (previous && stat.dev === previous.dev && stat.ino === previous.ino && stat.size === previous.size &&
    stat.mtimeMs === previous.mtimeMs && stat.ctimeMs === previous.ctimeMs) return previous;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return undefined;
    const { dev, ino, size, mtimeMs, ctimeMs } = opened;
    const mark = transcriptBoundary(fd, size);
    if (!mark) return undefined;
    const append = previous && previous.dev === dev && previous.ino === ino && size > previous.size &&
      transcriptBoundary(fd, previous.size)?.stamp === previous.stamp;
    const complete: UsageRows = new Map(append ? previous.complete : undefined);
    let offset = append ? previous.offset : 0;
    let pos = offset;
    const buffer = Buffer.alloc(Math.min(256 * 1024, size - pos));
    const pending: Buffer[] = [];
    while (pos < size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (!n) return undefined;
      const chunk = buffer.subarray(0, n);
      const boundary = chunk.lastIndexOf(10) + 1;
      if (boundary) {
        const lines = chunk.subarray(0, boundary);
        addUsage(complete, (pending.length ? Buffer.concat([...pending, lines]) : lines).toString("utf8"));
        pending.length = 0;
        offset = pos + boundary;
      }
      if (boundary < n) pending.push(Buffer.from(chunk.subarray(boundary)));
      pos += n;
    }
    const current = pending.length ? new Map(complete) : complete;
    if (pending.length) addUsage(current, Buffer.concat(pending).toString("utf8"));
    return { dev, ino, size, mtimeMs, ctimeMs, stamp: mark.stamp, offset, complete, current };
  } finally { closeSync(fd); }
}

/** Walks ~/.claude/projects, tails each transcript incrementally (cached byte offset),
 * prunes turns older than a week, and produces the snapshot /usage renders. */
export function createUsageMeter(opts: {
  projectsDir: string;
  solo?: boolean;
  claudeJsonPath?: string;
  caps?: UsageCaps;
}): UsageMeter {
  const files = new Map<string, TranscriptUsage>();
  const rateLimits = new Map<string, RateLimitInfo>(); // latest per rateLimitType
  let accountRisk: RateLimitInfo | undefined;

  function listTranscripts(): string[] {
    const out: string[] = [];
    let dirs: string[];
    try {
      dirs = readdirSync(opts.projectsDir);
    } catch {
      return out;
    }
    for (const d of dirs) {
      const sub = join(opts.projectsDir, d);
      try {
        if (!lstatSync(sub).isDirectory()) continue;
        for (const e of readdirSync(sub)) if (e.endsWith(".jsonl")) out.push(join(sub, e));
      } catch {
        continue;
      }
    }
    return out;
  }

  function refresh(now: number): UsageTurn[] {
    const cutoff = now - WINDOW_MS.weekly;
    const all: UsageTurn[] = [];
    const paths = new Set(listTranscripts());
    for (const file of files.keys()) if (!paths.has(file)) files.delete(file);
    for (const file of paths) {
      try {
        const state = readTranscript(file, files.get(file));
        if (!state) continue;
        for (const [id, turn] of state.current) {
          if (turn.ts >= cutoff) all.push(turn);
          else {
            state.complete.delete(id);
            state.current.delete(id);
          }
        }
        files.set(file, state);
      } catch {
        // A disappearing or incomplete read never advances this file's cursor.
      }
    }
    return all;
  }

  function weeklyResetAt(): number | null {
    if (!opts.claudeJsonPath || !existsSync(opts.claudeJsonPath)) return null;
    try {
      return readPlanLimitsEndDate(JSON.parse(readFileSync(opts.claudeJsonPath, "utf8")));
    } catch {
      return null;
    }
  }

  return {
    snapshot(now = Date.now()) {
      return computeUsageSnapshot(refresh(now), now, {
        caps: opts.caps,
        weeklyResetAt: weeklyResetAt(),
        rateLimits: [...rateLimits.values()],
      });
    },
    rateLimits: () => accountRisk ? [...rateLimits.values(), accountRisk] : [...rateLimits.values()],
    noteRateLimit(info) {
      if (opts.solo) {
        // Never invent a window, quota or reset for an account-level warning.
        if (!info.rateLimitType && reportsOverage(info)) accountRisk = info;
        else if (info.overageEnabled === false) accountRisk = undefined;
      }
      if (info.rateLimitType) rateLimits.set(info.rateLimitType, mergeRateLimit(rateLimits.get(info.rateLimitType), info, opts.solo));
    },
    seed(samples) {
      for (const info of samples) {
        if (!info.rateLimitType) continue;
        const held = rateLimits.get(info.rateLimitType);
        if (!held) rateLimits.set(info.rateLimitType, info);
        // A held type is kept (it is newer); a saved share of the same reset fills its missing number.
        else if (typeof held.utilization !== "number" && typeof info.utilization === "number" && held.resetsAt === info.resetsAt) {
          rateLimits.set(info.rateLimitType, { ...held, utilization: info.utilization, ...(info.sampledAt !== undefined ? { sampledAt: info.sampledAt } : {}) });
        }
      }
    },
  };
}

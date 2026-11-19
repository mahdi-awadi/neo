/**
 * The direct-session meter (ADR-0113 §1–§2, spec §3.2, §4). Pure: it turns the parsed usage lines of one session
 * group (a main transcript and its helpers' transcripts) into cumulative readings per clock hour, the bookings that
 * grow a transcript's booked total, and the findings the usage alerts raise. It reads counters and metadata only; the
 * caller (`tools/usage/meter.ts`) reads the files and writes the ledger.
 *
 * Rules: one response per message id (the largest value of each counter, `mergeMax`); the owner of an id copied
 * between files is the file whose line came first (earliest time; ties: the main thread, then the key); an id that any
 * line of the group carries with an entry point outside `entrypoints` (or none) is not booked, so a Neo worker
 * (`sdk-ts`) is never counted twice.
 */
import { mergeMax, type UsageLine } from "../../tools/claude-token-audit";
import { anyBelow, diffReading, emptyReading, readingTotal, type AgentKind, type Reading, type Usage } from "./spend";

export type { AgentKind };
export interface TranscriptRef {
  /** main = the session id; a helper = `<sessionId>/<agentId>`. */
  key: string;
  sessionId: string;
  kind: AgentKind;
  /** The helper's `agentType` from its meta file. */
  agentType?: string;
  path: string;
}
export interface HourReading {
  /** `floor(epoch ms / 1 h)`. */
  hour: number;
  /** The last response of the hour. */
  at: number;
  /** The transcript's cumulative reading at the end of the hour (from `since`). */
  reading: Reading;
  responses: number;
  /** Input side of the hour's last response. */
  contextTokens?: number;
  model?: string;
}
export interface MeterFinding {
  kind: "usage_fork_context" | "usage_session_burn";
  key: string;
  runKey: string;
  project: string;
  value: number;
  at: number;
}
export interface GroupFile { ref: TranscriptRef; lines: readonly UsageLine[] }
export interface MeterBooking { rule: "metered" | "rebased"; hour: HourReading; spent: Reading }

export const METER_KEYS = { since: "usage.meter.since", passAt: "usage.meter.passAt", findings: "usage.meter.findings", statusLineAt: "usage.meter.statusLineAt" } as const;
export const HOUR_MS = 3_600_000;

/** The run key a session and its helpers share. */
/** The ledger key of a transcript's booked total. Neo rows key by the bare session id, so a direct row never shares it. */
export const directBookKey = (transcriptKey: string): string => `direct:${transcriptKey}`;
export const directRunKey = (sessionId: string): string => `direct:${sessionId}`;
/** Input side of one response: input + cache read + cache write (the context it carried). */
export const inputSide = (l: UsageLine): number => l.input + l.cacheRead + l.cacheWrite;
const lineTokens = (l: UsageLine): number => inputSide(l) + l.output;

/** The merged responses of a group, per owner transcript, sorted by time; all times (no `since` cut). */
export interface MergedTranscript { ref: TranscriptRef; responses: UsageLine[]; cwd?: string }
export function mergeGroup(files: readonly GroupFile[], o: { entrypoints: readonly string[] }): { transcripts: Map<string, MergedTranscript>; unattributed: number } {
  const allowed = new Set(o.entrypoints);
  const dropped = new Set<string>();
  const noEntry = new Set<string>();
  for (const f of files) for (const l of f.lines) {
    if (!l.entrypoint || !allowed.has(l.entrypoint)) dropped.add(l.id);
    if (!l.entrypoint) noEntry.add(l.id);
  }
  const rank = (r: TranscriptRef): [number, string] => [r.kind === "main" ? 0 : 1, r.key];
  const before = (a: TranscriptRef, b: TranscriptRef): boolean => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
  };
  const byId = new Map<string, { line: UsageLine; owner: TranscriptRef }>();
  const cwdOf = new Map<string, string>();
  for (const f of files) {
    for (const l of f.lines) {
      if (l.cwd && !cwdOf.has(f.ref.key)) cwdOf.set(f.ref.key, l.cwd);
      if (dropped.has(l.id)) continue;
      const seen = byId.get(l.id);
      if (!seen) { byId.set(l.id, { line: { ...l }, owner: f.ref }); continue; }
      mergeMax(seen.line, l);
      if (l.at < seen.line.at || (l.at === seen.line.at && before(f.ref, seen.owner))) {
        seen.owner = f.ref;
        seen.line.at = l.at;
        seen.line.model = l.model;
      }
    }
  }
  const transcripts = new Map<string, MergedTranscript>();
  for (const { line, owner } of byId.values()) {
    let t = transcripts.get(owner.key);
    if (!t) {
      const cwd = cwdOf.get(owner.key);
      t = { ref: owner, responses: [], ...(cwd ? { cwd } : {}) };
      transcripts.set(owner.key, t);
    }
    t.responses.push(line);
  }
  for (const t of transcripts.values()) t.responses.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  return { transcripts, unattributed: [...noEntry].length };
}

function usageOf(l: UsageLine): Usage {
  return { input: l.input, output: l.output, cacheRead: l.cacheRead, cacheCreation: l.cacheWrite, write1h: l.write1h, write5m: l.write5m, costUsd: 0 };
}
function addTo(r: Reading, l: UsageLine): void {
  const x = usageOf(l);
  const m = (r.byModel[l.model] ??= { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0 });
  for (const k of ["input", "output", "cacheRead", "cacheCreation", "write1h", "write5m"] as const) { r[k] += x[k]; m[k] += x[k]; }
}
const cloneReading = (r: Reading): Reading => ({ ...r, byModel: Object.fromEntries(Object.entries(r.byModel).map(([k, v]) => [k, { ...v }])) });

/** Cumulative readings per clock hour of sorted responses at or after `since`. */
export function hoursOf(responses: readonly UsageLine[], since: number): HourReading[] {
  const out: HourReading[] = [];
  const acc = emptyReading();
  for (const l of responses) {
    if (l.at < since) continue;
    addTo(acc, l);
    const hour = Math.floor(l.at / HOUR_MS);
    const last = out.at(-1);
    const h: HourReading = { hour, at: l.at, reading: cloneReading(acc), responses: 1, contextTokens: inputSide(l), model: l.model };
    if (last && last.hour === hour) { h.responses = last.responses + 1; out[out.length - 1] = h; } else out.push(h);
  }
  return out;
}

/** Each transcript's cumulative readings per clock hour, keyed by transcript key (one session group). */
export function transcriptHours(files: readonly GroupFile[], o: { since: number; entrypoints: readonly string[] }): Map<string, HourReading[]> {
  const out = new Map<string, HourReading[]>();
  for (const [key, t] of mergeGroup(files, o).transcripts) {
    const hours = hoursOf(t.responses, o.since);
    if (hours.length > 0) out.set(key, hours);
  }
  return out;
}

/** The rows that grow a transcript's booked total (spec §3.2 step 6). Growth books `C_h − B` (`metered`); a final
 *  reading with a count below the booked total books one `rebased` row with zero tokens. */
export function meterBookings(hours: readonly HourReading[], booked: Reading | undefined): MeterBooking[] {
  const out: MeterBooking[] = [];
  let b = booked ?? emptyReading();
  for (const h of hours) {
    if (anyBelow(h.reading, b) || readingTotal(h.reading) <= readingTotal(b)) continue;
    out.push({ rule: "metered", hour: h, spent: diffReading(h.reading, b) });
    b = h.reading;
  }
  const last = hours.at(-1);
  if (last && anyBelow(last.reading, b)) out.push({ rule: "rebased", hour: last, spent: emptyReading() });
  return out;
}

const projectOf = (cwd: string | undefined): string => (cwd ? cwd.split("/").filter(Boolean).at(-1) ?? cwd : "");

/** The findings of one session group at or after `since` (spec §5 0.3): a helper whose first response carried
 *  `helperStartTokens` or more, and a clock hour in which the session spent `sessionTokensPerHour` or more. */
export function meterFindings(files: readonly GroupFile[], o: { since: number; entrypoints: readonly string[]; helperStartTokens: number; sessionTokensPerHour: number }): MeterFinding[] {
  const out: MeterFinding[] = [];
  const { transcripts } = mergeGroup(files, o);
  const perHour = new Map<number, { tokens: number; at: number }>();
  let runKey = "";
  let project = "";
  for (const t of transcripts.values()) {
    runKey = directRunKey(t.ref.sessionId);
    if (!project || t.ref.kind === "main") project = projectOf(t.cwd) || project;
    const first = t.responses[0];
    if (t.ref.kind !== "main" && first && first.at >= o.since && inputSide(first) >= o.helperStartTokens) {
      out.push({ kind: "usage_fork_context", key: t.ref.key, runKey, project: projectOf(t.cwd), value: inputSide(first), at: first.at });
    }
    for (const l of t.responses) {
      if (l.at < o.since) continue;
      const h = Math.floor(l.at / HOUR_MS);
      const cur = perHour.get(h) ?? { tokens: 0, at: 0 };
      perHour.set(h, { tokens: cur.tokens + lineTokens(l), at: Math.max(cur.at, l.at) });
    }
  }
  for (const [h, x] of [...perHour].sort((a, b) => a[0] - b[0])) {
    if (x.tokens >= o.sessionTokensPerHour) out.push({ kind: "usage_session_burn", key: `${runKey}:${h}`, runKey, project, value: x.tokens, at: x.at });
  }
  return out;
}

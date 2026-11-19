// The daily brief (plan v2 T.3; 12 Nov plan 3.2 "decisions that do not pile" and 3.3 "notes triage"). It is NOT a
// new message: the attention digest (`runDigest`) carries these sections when `brief.enabled`, so the operator gets
// one message a day. Script only, no model call:
//   - decisions open longer than `decisionAgeHours` are listed here; the secretary leaves them alone (no reminders);
//   - FYI notes open longer than `fyiCloseDays` are closed through the notes path (`not_needed`, with a reason);
//   - requests open longer than `requestAgeDays` are listed once a week (`weeklyDay`, 0 = Sunday);
//   - what ended since the last brief (todos, loop runs), the pace line (a seam: P0's pace may not be wired yet)
//     and the golden race line when a report exists.
// A tainted decision (customer text) is counted but its question never shown. Every number is an LTR isolate.
import { ltrIsolate } from "./bidi";
import type { AttentionRow, DecisionRow, Ledger } from "./ledger";

export interface BriefCfg {
  /** Off by default: the digest is exactly today's. */
  enabled: boolean;
  decisionAgeHours: number;
  /** 0 = never close FYI notes. */
  fyiCloseDays: number;
  requestAgeDays: number;
  /** Day of the week (server time) the old requests are listed: 0 = Sunday … 6 = Saturday. */
  weeklyDay: number;
  /** Most lines per list; the rest are counted. */
  maxItems: number;
}

export const DEFAULT_BRIEF_CFG: BriefCfg = { enabled: false, decisionAgeHours: 48, fyiCloseDays: 7, requestAgeDays: 7, weeklyDay: 1, maxItems: 5 };

export function readBriefCfg(raw: unknown): BriefCfg {
  const D = DEFAULT_BRIEF_CFG;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const whole = (v: unknown, min: number, max: number, d: number): number => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : d);
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : D.enabled,
    decisionAgeHours: whole(r.decisionAgeHours, 1, 24 * 365, D.decisionAgeHours),
    fyiCloseDays: whole(r.fyiCloseDays, 0, 3650, D.fyiCloseDays),
    requestAgeDays: whole(r.requestAgeDays, 1, 3650, D.requestAgeDays),
    weeklyDay: whole(r.weeklyDay, 0, 6, D.weeklyDay),
    maxItems: whole(r.maxItems, 1, 100, D.maxItems),
  };
}

const H = 3_600_000;
const DAY = 24 * H;

/** The brief owns this decision (it is older than the age): the secretary does not list or remind it. */
export function briefKeepsDecision(cfg: BriefCfg | undefined, d: Pick<DecisionRow, "createdAt">, now: number): boolean {
  return !!cfg?.enabled && now - d.createdAt >= cfg.decisionAgeHours * H;
}

export interface BriefInput {
  oldDecisions: Array<{ id: string; project?: string; question: string; ageHours: number }>;
  fyiClosed: number;
  oldRequests: Array<{ id: number; from?: string; to: string; title: string; ageDays: number }>;
  overnight: { loops: Record<string, number>; todosDone: number; todosFailed: number };
  pace?: string;
  race?: string;
}

const oneLine = (s: string, max = 120): string => {
  const line = (s.split("\n")[0] ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The sections, in order; [] when there is nothing to add. */
export function briefSections(b: BriefInput, cfg: BriefCfg): string[] {
  const n = ltrIsolate;
  const out: string[] = [];
  const capped = <T>(rows: T[], line: (r: T) => string, more: string): void => {
    for (const r of rows.slice(0, cfg.maxItems)) out.push(line(r));
    if (rows.length > cfg.maxItems) out.push(`  … +${n(rows.length - cfg.maxItems)} more — ${more}`);
  };
  if (b.oldDecisions.length) {
    out.push(`⏳ decisions waiting over ${n(cfg.decisionAgeHours)} h: ${n(b.oldDecisions.length)}`);
    capped(b.oldDecisions, (d) => `  ${d.project ? `[${d.project}] ` : ""}${oneLine(d.question)} — ${n(d.ageHours)} h (dec:${d.id.slice(0, 8)})`, "/decisions");
  }
  if (b.fyiClosed) out.push(`🗂 FYI notes closed after ${n(cfg.fyiCloseDays)} days: ${n(b.fyiClosed)}`);
  if (b.oldRequests.length) {
    out.push(`📬 requests open over ${n(cfg.requestAgeDays)} days: ${n(b.oldRequests.length)}`);
    capped(b.oldRequests, (r) => `  #${n(r.id)} ${r.from ?? "?"} → ${r.to}: ${oneLine(r.title)} — ${n(r.ageDays)} d`, "/attention");
  }
  const loops = Object.entries(b.overnight.loops).filter(([, c]) => c > 0).sort(([a], [z]) => a.localeCompare(z));
  if (b.overnight.todosDone || b.overnight.todosFailed || loops.length) {
    const parts = [`todos ${n(b.overnight.todosDone)} done, ${n(b.overnight.todosFailed)} failed`];
    if (loops.length) parts.push(`loops ${loops.map(([k, c]) => `${k} ${n(c)}`).join(", ")}`);
    out.push(`🌒 since the last brief: ${parts.join(" · ")}`);
  }
  if (b.pace) out.push(b.pace);
  if (b.race) out.push(b.race);
  return out;
}

export interface BriefDeps {
  ledger: Pick<Ledger, "listOpenDecisions" | "allOpenAttention"> & Partial<Pick<Ledger, "endedSince">>;
  /** The notes path that closes a FYI note (project-notes `resolve`); absent = no closing. */
  notes?: { resolve(project: string, id: number, r: { how: "not_needed"; reason: string }, now: number): Promise<{ ok: boolean; text: string }> };
  /** The pace line (P0, ADR-0113); absent until it is wired. */
  pace?: () => string | undefined;
  /** The race line (golden report); absent = none. */
  race?: () => string | undefined;
}

/** Read the facts and close the old FYI notes. `since`: the last brief (or a day ago). Never throws for a seam. */
export async function gatherBrief(d: BriefDeps, cfg: BriefCfg, now: number, since: number): Promise<BriefInput> {
  const oldDecisions = d.ledger.listOpenDecisions()
    .filter((x) => briefKeepsDecision(cfg, x, now))
    .map((x) => ({ id: x.id, ...(x.project ? { project: x.project } : {}), question: x.tainted ? "(customer text — see /decisions)" : x.question, ageHours: Math.floor((now - x.createdAt) / H) }));
  const notes = d.ledger.allOpenAttention(now).filter((r) => r.source === "note");
  let fyiClosed = 0;
  if (cfg.fyiCloseDays > 0 && d.notes) {
    for (const r of notes.filter((x) => x.kind === "note_fyi" && now - x.firstSeen >= cfg.fyiCloseDays * DAY)) {
      const res = await d.notes.resolve(r.project, r.id, { how: "not_needed", reason: `FYI open over ${cfg.fyiCloseDays} days: closed by the daily brief` }, now).catch(() => ({ ok: false, text: "" }));
      if (res.ok) fyiClosed++;
    }
  }
  const weekly = new Date(now).getDay() === cfg.weeklyDay;
  const oldRequests = weekly
    ? notes.filter((x: AttentionRow) => x.kind === "note_request" && now - x.firstSeen >= cfg.requestAgeDays * DAY)
        .sort((a, b) => a.firstSeen - b.firstSeen)
        .map((x) => ({ id: x.id, ...(x.fromProject ? { from: x.fromProject } : {}), to: x.project, title: x.title, ageDays: Math.floor((now - x.firstSeen) / DAY) }))
    : [];
  const ended = d.ledger.endedSince ? d.ledger.endedSince(since) : { loops: {}, todos: {} };
  const safe = (f?: () => string | undefined): string | undefined => {
    try {
      return f?.() || undefined;
    } catch {
      return undefined;
    }
  };
  const pace = safe(d.pace), race = safe(d.race);
  return {
    oldDecisions, fyiClosed, oldRequests,
    overnight: { loops: ended.loops, todosDone: ended.todos.done ?? 0, todosFailed: ended.todos.failed ?? 0 },
    ...(pace ? { pace } : {}), ...(race ? { race } : {}),
  };
}

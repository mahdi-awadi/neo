// Quiet hours (plan v2 T.2). Inside the operator's quiet window only `alert` lines go out at once; a line
// whose priority is in `hold` is kept in the ledger (meta, durable across a restart) and delivered in the
// next daily digest, which releases it only after its send succeeded. Deterministic and AI-free.
//
// Fail-safe direction: holding is the risky act (a line could wait too long), sending is the safe one. So an
// unknown time zone, an empty window or a switched-off config never holds; `alert` can never be listed.
// The operator's own conversation (progress/done) is not in the default list: a 3 am turn still gets answers.
import { createHash } from "node:crypto";
import type { Ledger } from "./ledger";
import type { Priority } from "./priority";

export interface QuietHoursCfg {
  /** Off by default: nothing is held (today's behaviour). */
  enabled: boolean;
  /** IANA zone the window is read in (e.g. "Asia/Baghdad"). An unknown zone = never quiet. */
  timeZone: string;
  /** "HH:MM" local start (inclusive) and end (exclusive). start > end wraps midnight; start = end = no window. */
  start: string;
  end: string;
  /** The priorities held inside the window. `alert` is never held. */
  hold: Priority[];
  /** Most held lines kept; the oldest go first and are counted as dropped. */
  maxHeld: number;
  /** The secretary's open-decisions gate fires only when the open set changed since its last fire. Independent of `enabled`. */
  onChangeOnly: boolean;
  /** Most held lines the digest shows; the rest are counted (the web console has every line). */
  digestLines: number;
}

export const DEFAULT_QUIET_HOURS_CFG: QuietHoursCfg = {
  enabled: false, timeZone: "UTC", start: "22:00", end: "07:00", hold: ["decision", "result"], maxHeld: 200, onChangeOnly: false, digestLines: 20,
};

const HOLDABLE: readonly Priority[] = ["decision", "result", "progress", "done"];
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const META_KEY = "quietHours:held";

export function readQuietHoursCfg(raw: unknown): QuietHoursCfg {
  const D = DEFAULT_QUIET_HOURS_CFG;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const hhmm = (v: unknown, d: string): string => (typeof v === "string" && HHMM.test(v) ? v : d);
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : D.enabled,
    timeZone: typeof r.timeZone === "string" && r.timeZone.trim() ? r.timeZone.trim() : D.timeZone,
    start: hhmm(r.start, D.start),
    end: hhmm(r.end, D.end),
    hold: Array.isArray(r.hold) ? r.hold.filter((p): p is Priority => HOLDABLE.includes(p as Priority)) : D.hold,
    maxHeld: Number.isInteger(r.maxHeld) && (r.maxHeld as number) > 0 ? (r.maxHeld as number) : D.maxHeld,
    onChangeOnly: typeof r.onChangeOnly === "boolean" ? r.onChangeOnly : D.onChangeOnly,
    digestLines: Number.isInteger(r.digestLines) && (r.digestLines as number) > 0 ? (r.digestLines as number) : D.digestLines,
  };
}

const minutes = (hhmm: string): number => {
  const m = HHMM.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/** The local minute of the day in `timeZone`, or undefined for an unknown zone. */
function localMinute(timeZone: string, now: number): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    const m = Number(parts.find((p) => p.type === "minute")?.value);
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : undefined;
  } catch {
    return undefined;
  }
}

/** True inside the configured quiet window. Off, an unknown zone or start = end: false. */
export function inQuietWindow(cfg: QuietHoursCfg, now: number): boolean {
  if (!cfg.enabled) return false;
  const s = minutes(cfg.start), e = minutes(cfg.end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false;
  const m = localMinute(cfg.timeZone, now);
  if (m === undefined) return false;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** Hold this line now? Never an alert, never an untagged line, only a listed priority inside the window. */
export function shouldHold(cfg: QuietHoursCfg, priority: Priority | undefined, now: number): boolean {
  if (!priority || priority === "alert" || !cfg.hold.includes(priority)) return false;
  return inQuietWindow(cfg, now);
}

export interface HeldLine { id: number; at: number; text: string; project?: string; priority: Priority }
interface HeldState { next: number; lines: HeldLine[]; dropped: number }
type MetaStore = Pick<Ledger, "getMeta" | "setMeta">;

function readState(store: MetaStore): HeldState {
  const v = store.getMeta(META_KEY)?.value as Partial<HeldState> | undefined;
  return { next: typeof v?.next === "number" ? v.next : 1, lines: Array.isArray(v?.lines) ? v.lines : [], dropped: typeof v?.dropped === "number" ? v.dropped : 0 };
}

/** Keep a line for the next digest. Over `maxHeld`, the oldest line goes and is counted. */
export function holdLine(store: MetaStore, cfg: QuietHoursCfg, line: { text: string; project?: string; priority: Priority }, now: number): void {
  const s = readState(store);
  s.lines.push({ id: s.next, at: now, text: line.text, ...(line.project ? { project: line.project } : {}), priority: line.priority });
  s.next++;
  while (s.lines.length > cfg.maxHeld) {
    s.lines.shift();
    s.dropped++;
  }
  store.setMeta(META_KEY, s, now);
}

export function heldLines(store: Pick<Ledger, "getMeta">): { lines: HeldLine[]; dropped: number } {
  const s = readState(store as MetaStore);
  return { lines: s.lines, dropped: s.dropped };
}

/** The digest delivered the lines up to `uptoId`: they go, with the dropped count. Later lines stay. */
export function releaseHeld(store: MetaStore, uptoId: number, now: number = Date.now()): void {
  const s = readState(store);
  store.setMeta(META_KEY, { next: s.next, lines: s.lines.filter((l) => l.id > uptoId), dropped: 0 }, now);
}

/** The digest section: a header, one line each (first line of the text), and the dropped count. */
export function renderHeld(h: { lines: HeldLine[]; dropped: number }, shown: number = DEFAULT_QUIET_HOURS_CFG.digestLines): string[] {
  if (!h.lines.length && !h.dropped) return [];
  const out = [`🌙 held overnight (${h.lines.length + h.dropped}):`];
  const recent = h.lines.slice(-shown);
  for (const l of recent) out.push(`  ${(l.text.split("\n")[0] ?? "").slice(0, 200)}`);
  const more = h.lines.length - recent.length;
  if (more) out.push(`  … +${more} more held line(s) — the web console has them all`);
  if (h.dropped) out.push(`  … +${h.dropped} older line(s) dropped`);
  return out;
}

/** The send-side seam: `true` = the line was held (do not send it now). Reads the config live. Never throws. */
export function quietHolder(d: { cfg: () => QuietHoursCfg | undefined; store: MetaStore; now?: () => number }): (text: string, project: string | undefined, priority: Priority | undefined) => boolean {
  return (text, project, priority) => {
    try {
      const cfg = d.cfg() ?? DEFAULT_QUIET_HOURS_CFG;
      const now = (d.now ?? Date.now)();
      if (!priority || !shouldHold(cfg, priority, now)) return false;
      holdLine(d.store, cfg, { text, ...(project ? { project } : {}), priority }, now);
      return true;
    } catch {
      return false; // a ledger fault never costs the line
    }
  };
}

/** A stable print of an open set (order-free), for "speak only on change". */
export function decisionsFingerprint(ids: readonly string[]): string {
  return createHash("sha256").update([...ids].sort().join("\n")).digest("hex");
}

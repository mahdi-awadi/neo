import { nonNegMs } from "./limits";
// Config reader for loops (W2 spec §11): `loops`. Total: a bad value keeps that field's default, never throws.

export interface LoopsCfg {
  /** ms; 0 = no limit. A gate command without its own `timeoutMs`. */
  gateTimeoutMs: number;
  /** ms; 0 = no limit (default). The goal command / judge of a BUILT-IN loop (a custom loop sets its own). */
  goalTimeoutMs: number;
  gateMaxOutputChars: number;
  /** "" = off; else a word the worker may answer with to mean "nothing to say". */
  silentToken: string;
  /** Quiet fires in a row before one alert; 0 = never. */
  quietAlertAfter: number;
  reportDenials: boolean;
  /** The one default that changes behaviour: a new loop starts read-only (observe). */
  observeNewLoops: boolean;
  askOperator: boolean;
  runsKeepDays: number;
  /** Plan P2 2.14: a daily token cap per loop name, for scheduled fires. The lower of this and the definition's
   *  `bounds.dailyTokens` applies. Default `{}` = no cap from config. */
  dailyTokenCaps: Record<string, number>;
}

export const DEFAULT_LOOPS_CFG: LoopsCfg = {
  gateTimeoutMs: 60_000,
  goalTimeoutMs: 0,
  gateMaxOutputChars: 4000,
  silentToken: "",
  quietAlertAfter: 0,
  reportDenials: false,
  observeNewLoops: true,
  askOperator: false,
  runsKeepDays: 90,
  dailyTokenCaps: {},
};

const SILENT_TOKEN = /^[A-Z][A-Z0-9_]{2,39}$/;
const posNum = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
const nonNegInt = (v: unknown, d: number): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : d);
const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);

/** Loop name → a whole number of tokens >= 1; any other entry is dropped (it never sets a cap of 0). */
function tokenCaps(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, number> = {};
  for (const [name, n] of Object.entries(v as Record<string, unknown>)) {
    if (typeof n === "number" && Number.isInteger(n) && n >= 1) out[name] = n;
  }
  return out;
}

export function readLoopsCfg(raw: unknown): LoopsCfg {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_LOOPS_CFG;
  return {
    gateTimeoutMs: nonNegMs(r.gateTimeoutMs, d.gateTimeoutMs),
    goalTimeoutMs: nonNegMs(r.goalTimeoutMs, d.goalTimeoutMs),
    gateMaxOutputChars: posNum(r.gateMaxOutputChars, d.gateMaxOutputChars),
    silentToken: r.silentToken === "" || (typeof r.silentToken === "string" && SILENT_TOKEN.test(r.silentToken)) ? (r.silentToken as string) : d.silentToken,
    quietAlertAfter: nonNegInt(r.quietAlertAfter, d.quietAlertAfter),
    reportDenials: bool(r.reportDenials, d.reportDenials),
    observeNewLoops: bool(r.observeNewLoops, d.observeNewLoops),
    askOperator: bool(r.askOperator, d.askOperator),
    runsKeepDays: posNum(r.runsKeepDays, d.runsKeepDays),
    dailyTokenCaps: tokenCaps(r.dailyTokenCaps),
  };
}

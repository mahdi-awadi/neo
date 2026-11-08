// The structured-only filter of production telemetry (ADR-0087, operator decision 5, 2026-11-06).
// Customer input must never reach Claude, so a production reply is an ALLOW-LIST of structured fields: level, error type,
// route, status, count, service, stack frames (file, function, line only), span ids and timing. Message bodies, free-text
// attributes, exception messages and span events are DROPPED, never redacted. A value that does not have the strict shape of
// its field is dropped too, and so is a value that looks like an email or a phone number. Pure: no I/O.

export interface SafeFrame { file: string; function?: string; line: number }
export interface SafeLog { level?: string; service?: string; errorType?: string; route?: string; status?: number; count?: number; frames?: SafeFrame[] }
export interface RawSpan {
  spanId: string; parentSpanId?: string; name: string; startMs: number; durationMs: number; statusCode?: string; service?: string;
  attributes: Record<string, string | number | boolean>;
  events: Array<{ name: string; attributes: Record<string, string | number | boolean> }>;
}
export interface SafeSpan {
  spanId: string; parentSpanId?: string; name?: string; startMs: number; durationMs: number; outcome?: "ok" | "error";
  service?: string; route?: string; status?: number; errorType?: string; frames?: SafeFrame[];
}

/** An email or a phone number anywhere in a value. Fixed facts of the filter, not tunables. */
const EMAIL = /[^\s@/]+@[^\s@/]+\.[A-Za-z]{2,}/;
const PHONE = /\+?\d[\d\s().-]{6,}\d/;
const LONG_DIGITS = /\d{7,}/;
const looksPersonal = (v: string): boolean => EMAIL.test(v) || PHONE.test(v) || LONG_DIGITS.test(v);

const LEVEL = /^(trace|debug|info|notice|warn|warning|error|fatal|critical)$/i;
const IDENT = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,5}$/;
const ROUTE = /^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) )?\/?[\w$.\-/:{}[\]*~]{1,200}$/;
const SERVICE = /^[\w.-]{1,100}$/;
const SPAN_ID = /^[0-9a-fA-F]{1,32}$/;
const FILE = /^[\w@$./\\+~-]{1,200}$/;
const FUNC = /^[\w$.<>*()]{1,120}$/;

export const safeLevel = (v: unknown): string | undefined => (typeof v === "string" && LEVEL.test(v) ? v.toLowerCase() : undefined);
export const safeErrorType = (v: unknown): string | undefined => (typeof v === "string" && v.length <= 120 && IDENT.test(v) && !looksPersonal(v) ? v : undefined);
export const safeRoute = (v: unknown): string | undefined => (typeof v === "string" && ROUTE.test(v) && !looksPersonal(v) ? v : undefined);
export const safeService = (v: unknown): string | undefined => (typeof v === "string" && SERVICE.test(v) && !looksPersonal(v) ? v : undefined);
const safeInt = (v: unknown, lo: number, hi: number): number | undefined => {
  const n = typeof v === "string" && /^\d{1,10}$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
};
export const safeStatus = (v: unknown): number | undefined => safeInt(v, 100, 599);

function cleanFrame(file: string, fn: string | undefined, line: number): SafeFrame | undefined {
  if (!FILE.test(file) || looksPersonal(file)) return undefined;
  const f = fn?.replace(/^(?:async|new) /, "");
  return { file, ...(f && FUNC.test(f) && !looksPersonal(f) ? { function: f } : {}), line };
}

/** One stack line as a frame (JS, Python or Go style), or undefined. Only file, function and line are read. */
export function frameOf(raw: string): SafeFrame | undefined {
  if (raw.length > 600) return undefined;
  let m = /^\s*at (?:(.+?) \()?([^\s()]+?):(\d+)(?::\d+)?\)?$/.exec(raw);
  if (m) return cleanFrame(m[2]!, m[1], Number(m[3]));
  m = /^\s*File "([^"]+)", line (\d+)(?:, in (\S+))?\s*$/.exec(raw);
  if (m) return cleanFrame(m[1]!, m[3], Number(m[2]));
  m = /^\s*(\/?[^\s:]+):(\d+)(?: \+0x[0-9a-f]+)?\s*$/.exec(raw);
  if (m) return cleanFrame(m[1]!, undefined, Number(m[2]));
  return undefined;
}

/** The frames of a stack text (a string or an array of lines): at most `max`; every non-frame line (the message) is dropped. */
export function framesOf(stack: unknown, max: number): SafeFrame[] {
  const lines = Array.isArray(stack) ? stack.filter((x): x is string => typeof x === "string") : typeof stack === "string" ? stack.split("\n") : [];
  const out: SafeFrame[] = [];
  for (const l of lines) {
    const f = frameOf(l);
    if (f) out.push(f);
    if (out.length >= max) break;
  }
  return out;
}

/** A value by flat key ("error.type") or by nested path. */
function pick(o: Record<string, unknown>, ...paths: string[]): unknown {
  for (const p of paths) {
    if (Object.hasOwn(o, p)) return o[p];
    let cur: unknown = o;
    for (const k of p.split(".")) {
      if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, k)) { cur = undefined; break; }
      cur = (cur as Record<string, unknown>)[k];
    }
    if (cur !== undefined) return cur;
  }
  return undefined;
}

/** A log entry (its stream labels and its line) as allow-listed fields. A line that is not a JSON object, or has no allowed
 *  field, is dropped whole (undefined). */
export function structuredLog(labels: Record<string, string>, line: string, maxFrames: number): SafeLog | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const o = { ...labels, ...(parsed as Record<string, unknown>) };
  const out: SafeLog = {};
  const level = safeLevel(pick(o, "level", "severity")); if (level) out.level = level;
  const service = safeService(pick(o, "service", "service.name")); if (service) out.service = service;
  const errorType = safeErrorType(pick(o, "error_type", "errorType", "error.type", "exception.type", "err.type")); if (errorType) out.errorType = errorType;
  const route = safeRoute(pick(o, "route", "http.route")); if (route) out.route = route;
  const status = safeStatus(pick(o, "status", "http.status_code", "status_code")); if (status) out.status = status;
  const count = safeInt(pick(o, "count"), 0, 1_000_000_000); if (count !== undefined) out.count = count;
  const frames = framesOf(pick(o, "stack", "stacktrace", "stack_trace", "exception.stacktrace", "error.stack"), maxFrames);
  if (frames.length) out.frames = frames;
  return Object.keys(out).length ? out : undefined;
}

/** A span as allow-listed fields. Attributes are read by name from a fixed list; the span name stays only when it has the shape
 *  of a route; event messages and every other attribute are dropped. Undefined when the span id is not hex. */
export function structuredSpan(s: RawSpan, maxFrames: number): SafeSpan | undefined {
  if (!SPAN_ID.test(s.spanId)) return undefined;
  const out: SafeSpan = { spanId: s.spanId, startMs: s.startMs, durationMs: s.durationMs };
  if (s.parentSpanId && SPAN_ID.test(s.parentSpanId)) out.parentSpanId = s.parentSpanId;
  const name = safeRoute(s.name); if (name) out.name = name;
  if (s.statusCode === "error" || s.statusCode === "ok") out.outcome = s.statusCode;
  const service = safeService(s.service); if (service) out.service = service;
  const route = safeRoute(pick(s.attributes, "http.route")); if (route) out.route = route;
  const status = safeStatus(pick(s.attributes, "http.status_code", "http.response.status_code")); if (status) out.status = status;
  const attrs = [s.attributes, ...s.events.map((e) => e.attributes)];
  for (const a of attrs) {
    const t = safeErrorType(pick(a, "exception.type", "error.type"));
    if (t && !out.errorType) out.errorType = t;
  }
  const frames: SafeFrame[] = [];
  for (const a of attrs) frames.push(...framesOf(pick(a, "exception.stacktrace"), maxFrames));
  if (frames.length) out.frames = frames.slice(0, maxFrames);
  return out;
}

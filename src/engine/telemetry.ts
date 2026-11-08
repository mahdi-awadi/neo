// Read-only telemetry tools (WCCA W2 §6.2, ADR-0087, operator decision 5): `telemetry_count`, `telemetry_logs`,
// `telemetry_trace`. Stack-agnostic: the query model, the selector the ENGINE composes (fixed matchers from
// `observability.projects.<name>`, only `allowLabels` names from the arguments, values as literals, never a raw query),
// the count-first state of a session, the caps, the filters and the `telemetry_query` event. A backend adapter
// (`telemetry-grafana.ts`) turns a composed query into HTTP calls.
// Data policy: a `prod` project needs `prodTelemetry: "redacted"`, and then a reply is the allow-list of structured fields
// only (`telemetry-structured.ts`); free text is dropped, not redacted. A `dev` log line passes `findSecret` and the PII patterns.
// Nothing here puts the backend token, a raw line of a prod project or a customer string into a reply or an event.
import { createHash } from "node:crypto";
import { z, type ZodRawShape } from "zod";
import type { ObservabilityCfg } from "./diagnose-cfg";
import { findSecret } from "./secret-patterns";
import { redactUrls } from "./producers/probe";
import { structuredLog, structuredSpan, type RawSpan } from "./telemetry-structured";

export interface LogQuery { matchers: Array<[string, string]>; contains?: string; sinceMs: number; untilMs: number; tenant?: string }
export interface RawLog { atMs: number; labels: Record<string, string>; line: string }
export type AdapterResult<T> = { ok: true; value: T } | { ok: false; error: string };
export interface TelemetryAdapter {
  count(q: LogQuery): Promise<AdapterResult<number>>;
  logs(q: LogQuery, limit: number): Promise<AdapterResult<RawLog[]>>;
  trace(traceId: string, tenant?: string): Promise<AdapterResult<RawSpan[]>>;
}
export interface TelemetryDeps {
  cfg: () => ObservabilityCfg;
  /** undefined = no backend configured. */
  adapter: () => TelemetryAdapter | undefined;
  now: () => number;
  /** The `telemetry_query` event data. It never holds a reply, a line or a token. */
  record: (data: Record<string, unknown>) => void;
}
export interface ToolReply { text: string; isError?: true }

export const TELEMETRY_COUNT_TOOL = "telemetry_count";
export const TELEMETRY_LOGS_TOOL = "telemetry_logs";
export const TELEMETRY_TRACE_TOOL = "telemetry_trace";

const HOW =
  " Count first: run telemetry_count, then telemetry_logs with the same arguments. Test ONE hypothesis per query and name it. " +
  "Read-only. Production replies hold structured fields only (error type, route, status, counts, stack frames); message text is never returned.";
const QUERY_ARGS: ZodRawShape = {
  since: z.string().describe("Window start, an ISO date-time."),
  until: z.string().describe("Window end, an ISO date-time."),
  labels: z.record(z.string(), z.string()).optional().describe("Extra label matchers, only names the engine allows. Exact values."),
  level: z.enum(["debug", "info", "warn", "error", "fatal"]).optional(),
  contains: z.string().optional().describe("A plain text the line must contain (dev projects only)."),
};
export const TELEMETRY_COUNT_DESCRIPTION = "Count the log lines of this project in a time window." + HOW;
export const TELEMETRY_COUNT_ARGS: ZodRawShape = QUERY_ARGS;
export const TELEMETRY_LOGS_DESCRIPTION = "Read log lines of this project in a time window. Refused unless an identical telemetry_count ran lately and returned few enough lines." + HOW;
export const TELEMETRY_LOGS_ARGS: ZodRawShape = QUERY_ARGS;
export const TELEMETRY_TRACE_DESCRIPTION = "Read one trace by id: its spans with timing, route, status, error type and stack frames." + HOW;
export const TELEMETRY_TRACE_ARGS: ZodRawShape = { traceId: z.string().describe("The trace id, 16 to 32 hex characters.") };

const LABEL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LABEL_VALUE = /^[\w.\-/:{}]{1,100}$/;
const TRACE_ID = /^[0-9a-fA-F]{16,32}$/;
const MAX_CONTAINS = 200;
const MAX_STATES = 100;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const refuse = (why: string): ToolReply => ({ text: `telemetry refused: ${why}`, isError: true });
const unavailable = (why: string): ToolReply => ({ text: `observability unavailable: ${redactUrls(why)}`, isError: true });
const iso = (ms: number): string => new Date(ms).toISOString();

interface Composed { q: LogQuery; hash: string; env: "dev" | "prod" }
type Profile = { env: "dev" | "prod"; matchers: Record<string, string>; tenant?: string };

export interface TelemetrySession {
  count(args: Record<string, unknown>): Promise<ToolReply>;
  logs(args: Record<string, unknown>): Promise<ToolReply>;
  trace(args: Record<string, unknown>): Promise<ToolReply>;
}

const isReply = (x: unknown): x is ToolReply => !!x && typeof x === "object" && "text" in x;

/** The tools of one session on one project. The count-first state lives here, so a new session starts without one. */
export function createTelemetrySession(d: TelemetryDeps, project: string): TelemetrySession {
  const counted = new Map<string, { at: number; count: number }>();

  function profile(): Profile | ToolReply {
    const cfg = d.cfg();
    const p = cfg.projects[project];
    if (!cfg.enabled || !p) return refuse(`project "${project}" has no telemetry profile`);
    if (p.env === "prod" && cfg.prodTelemetry !== "redacted") return refuse("production telemetry is off (observability.prodTelemetry is \"never\")");
    return p;
  }

  function compose(args: Record<string, unknown>, p: Profile): Composed | ToolReply {
    const cfg = d.cfg();
    const since = typeof args.since === "string" ? Date.parse(args.since) : NaN;
    const until = typeof args.until === "string" ? Date.parse(args.until) : NaN;
    if (!Number.isFinite(since) || !Number.isFinite(until)) return refuse("`since` and `until` must be ISO date-times");
    if (until <= since) return refuse("`until` must be after `since`");
    if (until - since > cfg.maxRangeMs) return refuse(`the window is longer than ${cfg.maxRangeMs} ms; narrow it`);
    const matchers = new Map<string, string>(Object.entries(p.matchers));
    const given: Record<string, unknown> = args.labels && typeof args.labels === "object" && !Array.isArray(args.labels) ? { ...(args.labels as Record<string, unknown>) } : {};
    if (typeof args.level === "string") given.level = args.level;
    for (const [k, v] of Object.entries(given)) {
      if (!LABEL_NAME.test(k) || !cfg.allowLabels.includes(k)) return refuse(`label "${k.slice(0, 40)}" is not allowed (allowed: ${cfg.allowLabels.join(", ")})`);
      if (Object.hasOwn(p.matchers, k)) return refuse(`label "${k}" is fixed by the engine for this project`);
      if (typeof v !== "string" || !LABEL_VALUE.test(v)) return refuse(`the value of label "${k}" is not a plain token`);
      matchers.set(k, v);
    }
    let contains: string | undefined;
    if (args.contains !== undefined && args.contains !== "") {
      if (p.env === "prod") return refuse("`contains` is not available on a production project");
      if (typeof args.contains !== "string" || args.contains.length > MAX_CONTAINS || CONTROL.test(args.contains)) return refuse(`\`contains\` must be plain text of at most ${MAX_CONTAINS} characters`);
      contains = args.contains;
    }
    const sorted = [...matchers.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    const hash = createHash("sha256").update(JSON.stringify([project, sorted, contains ?? null, since, until])).digest("hex").slice(0, 16);
    return { q: { matchers: sorted, ...(contains ? { contains } : {}), sinceMs: since, untilMs: until, ...(p.tenant ? { tenant: p.tenant } : {}) }, hash, env: p.env };
  }

  const pii = (): RegExp[] => d.cfg().piiPatterns.flatMap((s) => { try { return [new RegExp(s)]; } catch { return []; } });

  /** Record the call (no text, no line, no token) and hand the reply back. */
  function done(tool: string, env: string | undefined, reply: ToolReply, extra: Record<string, unknown>): ToolReply {
    const outcome = !reply.isError ? "ok" : reply.text.startsWith("observability unavailable") ? "unavailable" : "refused";
    d.record({ tool, project, ...(env ? { env } : {}), ...extra, outcome });
    return reply;
  }

  async function count(args: Record<string, unknown>): Promise<ToolReply> {
    const p = profile();
    if (isReply(p)) return done("count", undefined, p, {});
    const c = compose(args, p);
    if (isReply(c)) return done("count", p.env, c, {});
    const a = d.adapter();
    if (!a) return done("count", p.env, unavailable("no backend is configured"), { hash: c.hash });
    const r = await a.count(c.q);
    if (!r.ok) return done("count", p.env, unavailable(r.error), { hash: c.hash });
    if (counted.size >= MAX_STATES) counted.delete(counted.keys().next().value as string);
    counted.set(c.hash, { at: d.now(), count: r.value });
    const max = d.cfg().maxLines;
    const text = `count: ${r.value} line(s) for ${project} (${p.env}) from ${iso(c.q.sinceMs)} to ${iso(c.q.untilMs)}. ` +
      (r.value <= max ? `telemetry_logs may read them (limit ${max}).` : `More than ${max}: narrow the window or add a label before telemetry_logs.`);
    return done("count", p.env, { text }, { hash: c.hash, count: r.value });
  }

  async function logs(args: Record<string, unknown>): Promise<ToolReply> {
    const p = profile();
    if (isReply(p)) return done("logs", undefined, p, {});
    const c = compose(args, p);
    if (isReply(c)) return done("logs", p.env, c, {});
    const cfg = d.cfg();
    const seen = counted.get(c.hash);
    if (!seen || d.now() - seen.at > cfg.countFreshMs) return done("logs", p.env, refuse("run telemetry_count with the same arguments first (its count is missing or too old)"), { hash: c.hash });
    if (seen.count > cfg.maxLines) return done("logs", p.env, refuse(`the count was ${seen.count}, above ${cfg.maxLines}: narrow the query and count again`), { hash: c.hash });
    const a = d.adapter();
    if (!a) return done("logs", p.env, unavailable("no backend is configured"), { hash: c.hash });
    const r = await a.logs(c.q, cfg.maxLines);
    if (!r.ok) return done("logs", p.env, unavailable(r.error), { hash: c.hash });
    const out: string[] = [];
    let withheld = 0;
    let dropped = 0;
    const res = pii();
    for (const e of r.value.slice(0, cfg.maxLines)) {
      if (c.env === "prod") {
        const s = structuredLog(e.labels, e.line, cfg.maxFrames);
        if (!s) { dropped++; continue; }
        out.push(`${iso(e.atMs)} ${JSON.stringify(s)}`);
      } else {
        if (findSecret(e.line) || res.some((re) => re.test(e.line))) { withheld++; continue; }
        out.push(`${iso(e.atMs)} ${e.line.slice(0, cfg.maxLineChars)}`);
      }
    }
    const head = `${out.length} line(s) for ${project} (${c.env})` +
      (withheld ? `, ${withheld} withheld (secret or personal data)` : "") +
      (dropped ? `, ${dropped} dropped (not structured)` : "") + ":";
    return done("logs", c.env, { text: [head, ...out].join("\n") }, { hash: c.hash, returned: out.length, withheld, dropped });
  }

  async function trace(args: Record<string, unknown>): Promise<ToolReply> {
    const p = profile();
    if (isReply(p)) return done("trace", undefined, p, {});
    const id = typeof args.traceId === "string" ? args.traceId.trim() : "";
    if (!TRACE_ID.test(id)) return done("trace", p.env, refuse("`traceId` must be 16 to 32 hex characters"), {});
    const a = d.adapter();
    if (!a) return done("trace", p.env, unavailable("no backend is configured"), {});
    const r = await a.trace(id.toLowerCase(), p.tenant);
    if (!r.ok) return done("trace", p.env, unavailable(r.error), {});
    const cfg = d.cfg();
    const spans = r.value.map((s) => structuredSpan(s, cfg.maxFrames)).filter((s): s is NonNullable<typeof s> => !!s).sort((x, y) => x.startMs - y.startMs);
    const shown = spans.slice(0, cfg.maxSpans);
    const text = `trace ${id.toLowerCase()}: ${shown.length} span(s)` + (spans.length > shown.length ? ` of ${spans.length}` : "") + ` (structured fields only):\n` +
      shown.map((s) => JSON.stringify(s)).join("\n");
    return done("trace", p.env, { text }, { returned: shown.length });
  }

  return { count, logs, trace };
}

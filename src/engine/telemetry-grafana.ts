// The Grafana stack's adapter (ADR-0087): Loki for logs, Tempo for traces. A composed `LogQuery` becomes LogQL here, with every
// label name checked and every value escaped as a string literal; a worker never supplies query text. The read-only token is held
// by the engine (named by `observability.adapter.tokenEnv`) and goes only into the Authorization header. Each call is bounded in
// time, redirects are refused, an answer past `maxBodyBytes` is refused. An error names a status or a reason, never a body, a
// token or a URL's query (the body of a backend error can hold customer data).
import { DEFAULT_OBSERVABILITY_CFG, type ObservabilityCfg } from "./diagnose-cfg";
import { boundedText, redactUrls } from "./producers/probe";
import type { RawSpan } from "./telemetry-structured";
import type { AdapterResult, RawLog, TelemetryAdapter, LogQuery } from "./telemetry";

export type GrafanaFetch = (url: string, init: { signal: AbortSignal; redirect: "manual"; headers: Record<string, string> }) => Promise<Response>;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A string as a LogQL double-quoted literal. */
export function logqlLiteral(v: string): string {
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `"${out}"`;
}

/** The LogQL selector of a composed query. Throws on a label name that is not a plain name (a bug, not an input). */
export function renderSelector(q: LogQuery): string {
  const m = q.matchers.map(([k, v]) => {
    if (!NAME.test(k)) throw new Error("bad label name");
    return `${k}=${logqlLiteral(v)}`;
  });
  return `{${m.join(",")}}${q.contains ? ` |= ${logqlLiteral(q.contains)}` : ""}`;
}

export function createGrafanaAdapter(d: { cfg: () => ObservabilityCfg; env: Record<string, string | undefined>; fetch?: GrafanaFetch }): TelemetryAdapter {
  const doFetch: GrafanaFetch = d.fetch ?? ((url, init) => fetch(url, init));

  async function getJson(base: string, path: string, params: Record<string, string>, tenant: string | undefined): Promise<AdapterResult<unknown>> {
    const a = d.cfg().adapter;
    if (!base) return { ok: false, error: "the backend URL is not configured" };
    const credential = a.tokenEnv ? d.env[a.tokenEnv] : undefined;
    if (!credential) return { ok: false, error: "the backend credential is not set in the engine environment" };
    const url = `${base}${path}${Object.keys(params).length ? `?${new URLSearchParams(params).toString()}` : ""}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${credential}`, Accept: "application/json", ...(tenant ? { "X-Scope-OrgID": tenant } : {}) };
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(a.timeoutMs), redirect: "manual", headers });
      if (res.status >= 300 && res.status <= 399) { await res.body?.cancel().catch(() => undefined); return { ok: false, error: "the backend redirected (refused)" }; }
      if (res.status < 200 || res.status > 299) { await res.body?.cancel().catch(() => undefined); return { ok: false, error: `HTTP ${res.status}` }; }
      const body = await boundedText(res, a.maxBodyBytes);
      if (body === undefined) return { ok: false, error: `the answer is larger than ${a.maxBodyBytes} bytes` };
      try { return { ok: true, value: JSON.parse(body) }; } catch { return { ok: false, error: "the answer is not JSON" }; }
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: `timeout after ${a.timeoutMs}ms` };
      return { ok: false, error: redactUrls(e instanceof Error ? e.message.split(credential).join("[credential]") : "request failed") };
    }
  }

  const ns = (ms: number): string => `${Math.floor(ms)}000000`;
  const loki = () => d.cfg().adapter.lokiUrl;

  return {
    async count(q) {
      const secs = Math.max(1, Math.ceil((q.untilMs - q.sinceMs) / 1000));
      const query = `sum(count_over_time(${renderSelector(q)} [${secs}s]))`;
      const r = await getJson(loki(), "/loki/api/v1/query", { query, time: ns(q.untilMs) }, q.tenant);
      if (!r.ok) return r;
      const result = (r.value as { data?: { result?: Array<{ value?: [unknown, unknown] }> } })?.data?.result;
      if (!Array.isArray(result)) return { ok: false, error: "the answer has no result" };
      if (result.length === 0) return { ok: true, value: 0 };
      const n = Number(result[0]?.value?.[1]);
      return Number.isFinite(n) && n >= 0 ? { ok: true, value: Math.floor(n) } : { ok: false, error: "the answer has no count" };
    },

    async logs(q, limit) {
      const r = await getJson(loki(), "/loki/api/v1/query_range", { query: renderSelector(q), start: ns(q.sinceMs), end: ns(q.untilMs), limit: String(limit), direction: "backward" }, q.tenant);
      if (!r.ok) return r;
      const result = (r.value as { data?: { result?: Array<{ stream?: Record<string, unknown>; values?: Array<[unknown, unknown]> }> } })?.data?.result;
      if (!Array.isArray(result)) return { ok: false, error: "the answer has no result" };
      const out: RawLog[] = [];
      for (const s of result) {
        const labels: Record<string, string> = {};
        for (const [k, v] of Object.entries(s.stream ?? {})) if (typeof v === "string") labels[k] = v;
        for (const v of s.values ?? []) {
          if (typeof v?.[0] !== "string" || typeof v?.[1] !== "string" || !/^\d+$/.test(v[0])) continue;
          out.push({ atMs: Number(BigInt(v[0]) / 1_000_000n), labels, line: v[1] });
        }
      }
      out.sort((a, b) => b.atMs - a.atMs);
      return { ok: true, value: out.slice(0, limit) };
    },

    async trace(traceId, tenant) {
      const r = await getJson(d.cfg().adapter.tempoUrl, `/api/traces/${encodeURIComponent(traceId)}`, {}, tenant);
      if (!r.ok) return r;
      const spans = parseTempo(r.value);
      return spans ? { ok: true, value: spans } : { ok: false, error: "the answer is not a trace" };
    },
  };
}

type OtlpAttr = { key?: unknown; value?: Record<string, unknown> };
function attrs(list: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!Array.isArray(list)) return out;
  for (const a of list as OtlpAttr[]) {
    if (typeof a?.["key"] !== "string" || !a.value) continue;
    const v = a.value.stringValue ?? a.value.intValue ?? a.value.boolValue ?? a.value.doubleValue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[a["key"]] = a.value.intValue !== undefined && typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
    }
  }
  return out;
}
function hexId(v: unknown): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  if (/^[0-9a-fA-F]+$/.test(v) && (v.length === 16 || v.length === 32)) return v.toLowerCase();
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return Buffer.from(v, "base64").toString("hex") || undefined;
  return undefined;
}
const nanoMs = (v: unknown): number | undefined => (typeof v === "string" || typeof v === "number") && /^\d+$/.test(String(v)) ? Number(BigInt(String(v)) / 1_000_000n) : undefined;

/** Tempo's OTLP-JSON trace as raw spans, or undefined when it has no batches. Free text is carried here; the filter drops it. */
export function parseTempo(body: unknown): RawSpan[] | undefined {
  const b0 = body as { batches?: unknown; resourceSpans?: unknown } | null;
  const batches = b0?.batches ?? b0?.resourceSpans;
  if (!Array.isArray(batches)) return undefined;
  const out: RawSpan[] = [];
  for (const b of batches as Array<Record<string, unknown>>) {
    const service = attrs((b.resource as { attributes?: unknown } | undefined)?.attributes)["service.name"];
    const scopes = (b.scopeSpans ?? b.instrumentationLibrarySpans ?? []) as Array<{ spans?: Array<Record<string, unknown>> }>;
    for (const sc of scopes) {
      for (const s of sc.spans ?? []) {
        const id = hexId(s.spanId);
        const start = nanoMs(s.startTimeUnixNano);
        const end = nanoMs(s.endTimeUnixNano);
        if (!id || start === undefined) continue;
        const code = (s.status as { code?: unknown } | undefined)?.code;
        const parent = hexId(s.parentSpanId);
        out.push({
          spanId: id, ...(parent ? { parentSpanId: parent } : {}), name: typeof s.name === "string" ? s.name : "",
          startMs: start, durationMs: end !== undefined ? Math.max(0, end - start) : 0,
          ...(code === 2 || code === "STATUS_CODE_ERROR" ? { statusCode: "error" } : code === 1 || code === "STATUS_CODE_OK" ? { statusCode: "ok" } : {}),
          ...(typeof service === "string" ? { service } : {}),
          attributes: attrs(s.attributes),
          events: Array.isArray(s.events) ? (s.events as Array<Record<string, unknown>>).map((e) => ({ name: typeof e.name === "string" ? e.name : "", attributes: attrs(e.attributes) })) : [],
        });
      }
    }
  }
  return out;
}

/** The `DispatchDeps.telemetry` wiring: the live config and the Grafana adapter reading the engine's own environment. */
export function grafanaTelemetry(config: { observability?: ObservabilityCfg }, env: Record<string, string | undefined> = process.env): { cfg: () => ObservabilityCfg; adapter: () => TelemetryAdapter } {
  const cfg = (): ObservabilityCfg => config.observability ?? DEFAULT_OBSERVABILITY_CFG;
  const adapter = createGrafanaAdapter({ cfg, env });
  return { cfg, adapter: () => adapter };
}

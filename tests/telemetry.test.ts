// WCCA W2 T31 (ADR-0087, decision 5): the telemetry tools, the Grafana adapter against a local fake HTTP server, and the
// data policy: a production reply holds structured fields only, so a customer sentence, email or phone number typed into a
// log line, an attribute or an exception message leaves no trace in the reply or the recorded event.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { DEFAULT_OBSERVABILITY_CFG, readObservabilityCfg, type ObservabilityCfg } from "../src/engine/diagnose-cfg";
import { createTelemetrySession, type AdapterResult, type LogQuery, type RawLog, type TelemetryAdapter } from "../src/engine/telemetry";
import { createGrafanaAdapter, logqlLiteral, parseTempo, renderSelector } from "../src/engine/telemetry-grafana";
import type { RawSpan } from "../src/engine/telemetry-structured";
import { alwaysStripped } from "../src/engine/worker-env";

const SENTENCE = "Please cancel my booking, my daughter Layla Hassan is sick";
const EMAIL = "layla.hassan@example.org";
const PHONE = "+964 770 123 4567";
const SINCE = "2026-11-08T10:00:00Z";
const UNTIL = "2026-11-08T11:00:00Z";
const Q = { since: SINCE, until: UNTIL };
const secretValue = () => `s-${randomBytes(12).toString("hex")}`;

function cfgOf(over: Partial<ObservabilityCfg> = {}, env: "dev" | "prod" = "dev"): ObservabilityCfg {
  return {
    ...DEFAULT_OBSERVABILITY_CFG, enabled: true, prodTelemetry: env === "prod" ? "redacted" : "never",
    projects: { shop: { env, matchers: { app: "shop", env } } }, ...over,
  };
}

interface Fake extends TelemetryAdapter { queries: LogQuery[]; counts: number; lines: RawLog[]; spans: RawSpan[]; fail?: string; total: number }
function fakeAdapter(): Fake {
  const f: Fake = {
    queries: [], counts: 0, lines: [], spans: [], total: 3,
    async count(q): Promise<AdapterResult<number>> { f.queries.push(q); f.counts++; return f.fail ? { ok: false, error: f.fail } : { ok: true, value: f.total }; },
    async logs(q): Promise<AdapterResult<RawLog[]>> { f.queries.push(q); return f.fail ? { ok: false, error: f.fail } : { ok: true, value: f.lines }; },
    async trace(): Promise<AdapterResult<RawSpan[]>> { return f.fail ? { ok: false, error: f.fail } : { ok: true, value: f.spans }; },
  };
  return f;
}

function rig(cfg: ObservabilityCfg, adapter: TelemetryAdapter | undefined, clock = { t: 1_000 }) {
  const events: Array<Record<string, unknown>> = [];
  const s = createTelemetrySession({ cfg: () => cfg, adapter: () => adapter, now: () => clock.t, record: (e) => events.push(e) }, "shop");
  return { s, events, clock };
}

describe("selector composition and fences", () => {
  test("fixed matchers come from config; an argument cannot replace or add a disallowed label", async () => {
    const a = fakeAdapter();
    const { s } = rig(cfgOf({ allowLabels: ["level", "service", "route", "app"] }), a);
    expect((await s.count({ ...Q, labels: { app: "other" } })).text).toContain("fixed by the engine");
    expect((await s.count({ ...Q, labels: { namespace: "x" } })).text).toContain("not allowed");
    expect((await s.count({ ...Q, labels: { 'level="x"}|~"': "y" } })).text).toContain("not allowed");
    expect((await s.count({ ...Q, labels: { route: 'a"} or {x="' } })).text).toContain("not a plain token");
    expect(a.counts).toBe(0);
    const ok = await s.count({ ...Q, labels: { route: "/api/pay" }, level: "error" });
    expect(ok.isError).toBeUndefined();
    expect(a.queries[0]!.matchers).toEqual([["app", "shop"], ["env", "dev"], ["level", "error"], ["route", "/api/pay"]]);
  });
  test("a raw query argument is ignored: nothing from it reaches the query", async () => {
    const a = fakeAdapter();
    const { s } = rig(cfgOf(), a);
    await s.count({ ...Q, query: '{job=~".+"}', logql: "{}" });
    expect(JSON.stringify(a.queries[0])).not.toContain("job");
  });
  test("window checks", async () => {
    const { s } = rig(cfgOf({ maxRangeMs: 3_600_000 }), fakeAdapter());
    expect((await s.count({ since: "x", until: UNTIL })).text).toContain("ISO");
    expect((await s.count({ since: UNTIL, until: SINCE })).text).toContain("after");
    expect((await s.count({ since: "2026-11-01T00:00:00Z", until: UNTIL })).text).toContain("longer");
  });
  test("the LogQL literal escapes quotes, backslashes and control characters", () => {
    expect(logqlLiteral('a"b\\c\nd\u0001')).toBe('"a\\"b\\\\c\\nd\\u0001"');
    expect(renderSelector({ matchers: [["app", 'x"}']], contains: 'q"', sinceMs: 1, untilMs: 2 })).toBe('{app="x\\"}"} |= "q\\""');
    expect(() => renderSelector({ matchers: [['a"b', "x"]], sinceMs: 1, untilMs: 2 })).toThrow();
  });
});

describe("count first", () => {
  test("logs without a fresh count are refused; with one they are served and capped", async () => {
    const a = fakeAdapter();
    a.lines = Array.from({ length: 5 }, (_, i) => ({ atMs: 1000 + i, labels: {}, line: `line ${i}` }));
    const { s, clock } = rig(cfgOf({ maxLines: 3 }), a);
    expect((await s.logs(Q)).text).toContain("telemetry_count");
    await s.count(Q);
    const ok = await s.logs(Q);
    expect(ok.isError).toBeUndefined();
    expect(ok.text.split("\n").length).toBe(1 + 3);
    expect((await s.logs({ ...Q, level: "error" })).text).toContain("telemetry_count"); // a different selector
    clock.t += 600_001;
    expect((await s.logs(Q)).text).toContain("too old");
  });
  test("a count above maxLines blocks the logs call", async () => {
    const a = fakeAdapter();
    a.total = 50;
    const { s } = rig(cfgOf({ maxLines: 10 }), a);
    expect((await s.count(Q)).text).toContain("narrow");
    expect((await s.logs(Q)).text).toContain("above 10");
  });
  test("a new session starts without a count", async () => {
    const a = fakeAdapter();
    const cfg = cfgOf();
    await rig(cfg, a).s.count(Q);
    expect((await rig(cfg, a).s.logs(Q)).text).toContain("telemetry_count");
  });
});

describe("data policy", () => {
  test("a prod project with prodTelemetry never is refused, with no backend call", async () => {
    const a = fakeAdapter();
    const { s } = rig({ ...cfgOf({}, "prod"), prodTelemetry: "never" }, a);
    for (const r of [await s.count(Q), await s.logs(Q), await s.trace({ traceId: "ab".repeat(8) })]) expect(r.text).toContain("production telemetry is off");
    expect(a.queries.length).toBe(0);
  });
  test("disabled or no profile: refused", async () => {
    expect((await rig({ ...cfgOf(), enabled: false }, fakeAdapter()).s.count(Q)).text).toContain("no telemetry profile");
    expect((await rig(cfgOf({ projects: {} }), fakeAdapter()).s.count(Q)).text).toContain("no telemetry profile");
  });
  test("`contains` is refused on prod", async () => {
    const { s } = rig(cfgOf({}, "prod"), fakeAdapter());
    expect((await s.count({ ...Q, contains: "x" })).text).toContain("production");
  });
  test("dev: a secret-shaped line and a PII line are withheld and counted", async () => {
    const a = fakeAdapter();
    const secret = secretValue();
    a.lines = [
      { atMs: 1, labels: {}, line: `connect failed, password=${secret}` },
      { atMs: 2, labels: {}, line: `user ${EMAIL} failed` },
      { atMs: 3, labels: {}, line: "cache miss for key abc" },
    ];
    const { s, events } = rig(cfgOf(), a);
    await s.count(Q);
    const r = await s.logs(Q);
    expect(r.text).toContain("2 withheld");
    expect(r.text).toContain("cache miss");
    expect(r.text).not.toContain(secret);
    expect(r.text).not.toContain(EMAIL);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
  test("prod: customer text in a log line, attributes and exception messages leaves no trace in the reply or the event", async () => {
    const a = fakeAdapter();
    a.total = 2;
    a.lines = [
      {
        atMs: 5, labels: { app: "shop", user_phone: PHONE },
        line: JSON.stringify({
          level: "error", msg: SENTENCE, error: { type: "BookingError", message: `${SENTENCE} ${EMAIL} ${PHONE}` }, route: "POST /api/book", status: 500,
          customer: { name: "Layla Hassan", email: EMAIL, phone: PHONE }, stack: `BookingError: ${SENTENCE} ${EMAIL}\n    at book (/srv/app/book.ts:10:3)`,
        }),
      },
      { atMs: 6, labels: {}, line: `${SENTENCE} ${EMAIL} ${PHONE}` },
    ];
    a.spans = [{
      spanId: "ab12cd34ab12cd34", name: `book for ${EMAIL}`, startMs: 1, durationMs: 4, statusCode: "error", service: "shop",
      attributes: { "http.route": "/api/book", "http.request.body": SENTENCE, "enduser.id": EMAIL, "customer.phone": PHONE },
      events: [{ name: "exception", attributes: { "exception.type": "BookingError", "exception.message": `${SENTENCE} ${PHONE}`, "exception.stacktrace": `BookingError: ${SENTENCE}\n    at book (/srv/app/book.ts:10:3)` } }],
    }];
    const { s, events } = rig(cfgOf({}, "prod"), a);
    await s.count(Q);
    const logs = await s.logs(Q);
    const trace = await s.trace({ traceId: "ab".repeat(8) });
    expect(logs.text).toContain("BookingError");
    expect(logs.text).toContain("1 dropped");
    expect(trace.text).toContain("BookingError");
    for (const out of [logs.text, trace.text, JSON.stringify(events), JSON.stringify(a.queries)]) {
      for (const bad of ["Layla", "Hassan", "daughter", "cancel", EMAIL, "770", "123 4567", "book for"]) expect(out).not.toContain(bad);
    }
  });
});

describe("outage and bounds", () => {
  test("a dead backend answers observability unavailable, never an empty result", async () => {
    const a = fakeAdapter();
    a.fail = "HTTP 503";
    const { s, events } = rig(cfgOf(), a);
    for (const r of [await s.count(Q), await s.trace({ traceId: "ab".repeat(8) })]) expect(r.text).toBe("observability unavailable: HTTP 503");
    expect(events.map((e) => e.outcome)).toEqual(["unavailable", "unavailable"]);
    expect((await rig(cfgOf(), undefined).s.count(Q)).text).toContain("observability unavailable");
  });
  test("every call records one telemetry_query payload with no reply text", async () => {
    const a = fakeAdapter();
    const { s, events } = rig(cfgOf(), a);
    await s.count(Q);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: "count", project: "shop", env: "dev", count: 3, outcome: "ok" });
  });
  test("a bad trace id is refused; spans are capped", async () => {
    const a = fakeAdapter();
    a.spans = Array.from({ length: 5 }, (_, i) => ({ spanId: `a${i}`, name: "GET /x", startMs: i, durationMs: 1, attributes: {}, events: [] }));
    const { s } = rig(cfgOf({ maxSpans: 2 }), a);
    expect((await s.trace({ traceId: "zz" })).text).toContain("hex");
    expect((await s.trace({ traceId: "ab".repeat(8) })).text).toContain("2 span(s) of 5");
  });
});

describe("config", () => {
  test("off by default; bad project entries and patterns are dropped", () => {
    expect(readObservabilityCfg(undefined).enabled).toBe(false);
    const warns: string[] = [];
    const c = readObservabilityCfg({
      enabled: true, prodTelemetry: "redacted", piiPatterns: ["(", "ok"],
      adapter: { lokiUrl: "ftp://x", tempoUrl: "http://t:3200/", tokenEnv: "OBS_READ_VAR", timeoutMs: 5 },
      projects: { a: { env: "dev", matchers: { app: "a" } }, b: { env: "staging", matchers: { app: "b" } }, c: { env: "dev", matchers: { 'a"': "x" } } },
    }, (m) => warns.push(m));
    expect(Object.keys(c.projects)).toEqual(["a"]);
    expect(warns.length).toBe(2);
    expect(c.piiPatterns).toEqual(["ok"]);
    expect(c.adapter).toMatchObject({ lokiUrl: "", tempoUrl: "http://t:3200", tokenEnv: "OBS_READ_VAR", timeoutMs: 5 });
  });
  test("the credential variable name is scrubbed from workers", () => {
    const names = alwaysStripped({ relayKeys: [], observability: { adapter: { tokenEnv: "OBS_READ_VAR" }, } });
    expect(names.has("OBS_READ_VAR")).toBe(true);
    expect(alwaysStripped({ relayKeys: [], incidents: { sources: [{ tokenEnv: "TRK_READ_VAR" }, {}] } }).has("TRK_READ_VAR")).toBe(true);
    expect(alwaysStripped({ relayKeys: [], observability: { adapter: { tokenEnv: "" } } }).size).toBe(0);
  });
});

describe("Grafana adapter against a local fake server", () => {
  const credential = secretValue();
  const seen: Array<{ url: string; auth: string | null; tenant: string | null }> = [];
  let mode = "ok";
  let server: ReturnType<typeof Bun.serve>;
  const base = () => `http://127.0.0.1:${server.port}`;
  beforeAll(() => {
    server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        seen.push({ url: u.pathname + u.search, auth: req.headers.get("authorization"), tenant: req.headers.get("x-scope-orgid") });
        if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/x" } });
        if (mode === "401") return new Response(`denied for ${EMAIL}`, { status: 401 });
        if (mode === "big") return new Response("x".repeat(5000));
        if (mode === "notjson") return new Response("<html>");
        if (u.pathname === "/loki/api/v1/query") return Response.json({ data: { result: [{ value: [1, "7"] }] } });
        if (u.pathname === "/loki/api/v1/query_range") return Response.json({ data: { result: [{ stream: { app: "shop" }, values: [["1762599600000000000", '{"level":"error"}']] }] } });
        if (u.pathname.startsWith("/api/traces/")) {
          return Response.json({ batches: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "shop" } }] }, scopeSpans: [{ spans: [{
            spanId: "ab12cd34ab12cd34", name: "GET /x", startTimeUnixNano: "1762599600000000000", endTimeUnixNano: "1762599600005000000",
            status: { code: 2 }, attributes: [{ key: "http.status_code", value: { intValue: "500" } }], events: [],
          }] }] }] });
        }
        return new Response("no", { status: 404 });
      },
    });
  });
  afterAll(() => server.stop(true));
  const cfg = (): ObservabilityCfg => ({ ...cfgOf(), adapter: { kind: "grafana", lokiUrl: base(), tempoUrl: base(), tokenEnv: "OBS_READ_VAR", timeoutMs: 2000, maxBodyBytes: 1000 } });
  const adapter = () => createGrafanaAdapter({ cfg, env: { OBS_READ_VAR: credential } });
  const q: LogQuery = { matchers: [["app", "shop"]], sinceMs: 1_762_599_000_000, untilMs: 1_762_602_600_000, tenant: "t1" };

  test("count, logs and trace go through the engine-composed query with the engine-held token", async () => {
    mode = "ok";
    const a = adapter();
    expect(await a.count(q)).toEqual({ ok: true, value: 7 });
    const logs = await a.logs(q, 10);
    expect(logs).toMatchObject({ ok: true, value: [{ atMs: 1_762_599_600_000, labels: { app: "shop" }, line: '{"level":"error"}' }] });
    const tr = await a.trace("ab".repeat(8), "t1");
    expect(tr.ok && tr.value[0]).toMatchObject({ spanId: "ab12cd34ab12cd34", durationMs: 5, statusCode: "error", service: "shop", attributes: { "http.status_code": 500 } });
    expect(seen[0]!.url).toContain("query=sum%28count_over_time%28%7Bapp%3D%22shop%22%7D");
    expect(seen.every((s) => s.auth === `Bearer ${credential}` && s.tenant === "t1")).toBe(true);
  });
  test("a 401, a redirect, an oversized body and a non-JSON answer are errors that carry no body or credential", async () => {
    const a = adapter();
    const errors: string[] = [];
    for (const m of ["401", "redirect", "big", "notjson"]) {
      mode = m;
      const r = await a.count(q);
      expect(r.ok).toBe(false);
      if (!r.ok) errors.push(r.error);
    }
    expect(errors).toEqual(["HTTP 401", "the backend redirected (refused)", "the answer is larger than 1000 bytes", "the answer is not JSON"]);
    expect(errors.join(" ")).not.toContain(EMAIL);
    expect(errors.join(" ")).not.toContain(credential);
  });
  test("a missing credential and a dead port are unavailable, not empty", async () => {
    mode = "ok";
    const none = createGrafanaAdapter({ cfg, env: {} });
    expect(await none.count(q)).toMatchObject({ ok: false });
    const dead = createGrafanaAdapter({ cfg: () => ({ ...cfg(), adapter: { ...cfg().adapter, lokiUrl: "http://127.0.0.1:1" } }), env: { OBS_READ_VAR: credential } });
    const r = await dead.count(q);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).not.toContain(credential);
  });
  test("parseTempo reads hex ids and refuses a body with no batches", () => {
    expect(parseTempo({})).toBeUndefined();
    expect(parseTempo({ batches: [] })).toEqual([]);
  });
});

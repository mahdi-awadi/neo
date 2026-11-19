// ADR-0115 P1b T8: the tester — prompt, escalation allow-list, app_request, gradeTester, runTester on fakes.
// No real browser and no real model: the run is a fake that calls the tools' handlers.
import { describe, expect, test } from "bun:test";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import {
  appRequest, gradeTester, runTester, testerEscalation, testerPlaywrightServer, testerPrompt,
  type AppRequestRecord, type TesterInput, type TesterResult,
} from "../src/engine/tester";
import type { AcceptanceItem } from "../src/engine/acceptance";
import { DEFAULT_VERIFY_CFG, TESTER_TOOLS } from "../src/engine/verify-cfg";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const ORIGIN = "http://127.0.0.1:43210";
const items: AcceptanceItem[] = [
  { id: "a1", text: "The EN page title reads Items", kind: "required-tester", surface: "ui", visible: true },
  { id: "a2", text: "The AR phone number reads left to right", kind: "required-tester", surface: "ui", visible: true },
  { id: "a3", text: "GET /api/item returns 200", kind: "required-tester", surface: "api" },
  { id: "a4", text: "bun test passes", kind: "required-auto", check: ["bun", "test"] },
];
const input = (over: Partial<TesterInput> = {}): TesterInput => ({
  orderId: "o-1", project: "demo", worktree: "/tmp/wt", brief: "Add the items page", workKind: "ui",
  items, url: ORIGIN, locales: ["en", "ar"], rtlLocales: ["ar"], localeUrl: "/{locale}/",
  diffStat: " src/page.ts | 4 ++--", captureDir: "/tmp/caps", ...over,
});
const cfg = { workers: {}, workerEnv: {}, verify: DEFAULT_VERIFY_CFG } as never;

describe("testerPrompt", () => {
  test("prompt: items, URL, locales, ar is rtl and numbers stay LTR, unknown when not seen, no code fixes", () => {
    const p = testerPrompt(input(), DEFAULT_VERIFY_CFG);
    for (const s of ["a1", "a2", "a3", "The AR phone number reads left to right", ORIGIN, `${ORIGIN}/ar/`, `${ORIGIN}/en/`, "src/page.ts", "Add the items page"]) expect(p).toContain(s);
    expect(p).not.toContain("a4"); // only tester items
    expect(p).toMatch(/ar[^\n]*right-to-left/);
    expect(p).toMatch(/numbers?[^\n]*left-to-right/i);
    expect(p).toMatch(/unknown/);
    expect(p).toMatch(/never (fix|change|edit)/i);
    expect(p).toContain("mcp__neo__tester_report");
    expect(p).toContain("mcp__neo__app_request");
  });
});

describe("testerEscalation (S8.3)", () => {
  const allow = testerEscalation(ORIGIN, DEFAULT_VERIFY_CFG.tester.tools);
  test("S8.3 escalation allows the list on the origin, denies run_code_unsafe, file_upload, evaluate, off-origin navigate, Bash, Write", () => {
    for (const t of TESTER_TOOLS) expect(allow(`mcp__playwright__${t}`, {})).toBe(true);
    expect(allow("mcp__playwright__browser_navigate", { url: `${ORIGIN}/ar/` })).toBe(true);
    expect(allow("mcp__playwright__browser_navigate", { url: "/ar/" })).toBe(true);
    for (const t of ["browser_run_code_unsafe", "browser_file_upload", "browser_evaluate", "browser_install", "browser_pdf_save"]) {
      expect(allow(`mcp__playwright__${t}`, {})).toBe(false);
    }
    for (const url of ["https://example.com", "http://127.0.0.1:1/", "//evil.com/x", "javascript:alert(1)", "file:///etc/passwd", "http://localhost:43210/"]) {
      expect(allow("mcp__playwright__browser_navigate", { url })).toBe(false);
    }
    expect(allow("mcp__playwright__browser_tabs", { action: "new", url: "https://example.com" })).toBe(false);
    for (const t of ["Bash", "Write", "Edit", "WebFetch", "mcp__other__browser_navigate", "mcp__playwrightx__browser_snapshot"]) expect(allow(t, {})).toBe(false);
  });
  test("deny wins over a configured list", () => {
    const a = testerEscalation(ORIGIN, ["browser_snapshot", "browser_evaluate"]);
    expect(a("mcp__playwright__browser_snapshot", {})).toBe(true);
    expect(a("mcp__playwright__browser_evaluate", {})).toBe(false);
  });
});

describe("testerPlaywrightServer", () => {
  test("own headless browser limited to the origin, captures in the capture dir; or the shared CDP browser", () => {
    const base = { command: "playwright-mcp", args: ["--headless", "--isolated"] };
    expect(testerPlaywrightServer(base, ORIGIN, "/tmp/caps", "")).toEqual({
      type: "stdio", command: "playwright-mcp", env: {},
      args: ["--headless", "--isolated", "--allowed-origins", ORIGIN, "--output-dir", "/tmp/caps"],
    });
    expect(testerPlaywrightServer(base, ORIGIN, "/tmp/caps", "http://127.0.0.1:9222")).toEqual({
      type: "stdio", command: "playwright-mcp", env: {},
      args: ["--cdp-endpoint", "http://127.0.0.1:9222", "--allowed-origins", ORIGIN, "--output-dir", "/tmp/caps"],
    });
  });
});

describe("appRequest", () => {
  const fakeFetch = (status = 200, body = '{"id":1}') => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(body, { status }); }) as unknown as typeof fetch;
    return { f, calls };
  };
  test("app_request refuses another origin, caps body and response, records ids", async () => {
    const rec: AppRequestRecord[] = [];
    const { f, calls } = fakeFetch(200, "x".repeat(20_000));
    const ok = await appRequest(ORIGIN, { method: "GET", path: "/api/item" }, rec, f);
    expect(ok.isError).toBeFalsy();
    expect(calls[0].url).toBe(`${ORIGIN}/api/item`);
    expect(calls[0].init.redirect).toBe("manual");
    expect(rec[0]).toMatchObject({ id: 1, method: "GET", path: "/api/item", status: 200, truncated: true });
    expect(rec[0].body.length).toBeLessThanOrEqual(8 * 1024);
    for (const path of ["http://evil.com/x", "//evil.com/x", "api/item", "/\\evil.com", `${ORIGIN}/api/item`]) {
      const r = await appRequest(ORIGIN, { method: "GET", path }, rec, f);
      expect(r.isError).toBe(true);
    }
    const big = await appRequest(ORIGIN, { method: "POST", path: "/api/item", body: { a: "y".repeat(17_000) } }, rec, f);
    expect(big.isError).toBe(true);
    expect(calls.length).toBe(1);
    const post = await appRequest(ORIGIN, { method: "POST", path: "/api/item", body: { a: 1 } }, rec, f);
    expect(post.isError).toBeFalsy();
    expect(calls[1].init.body).toBe('{"a":1}');
    expect(rec.map((r) => r.id)).toEqual([1, 2]);
  });
  test("a fetch error is recorded with status 0", async () => {
    const rec: AppRequestRecord[] = [];
    const f = (async () => { throw new Error("refused"); }) as unknown as typeof fetch;
    const r = await appRequest(ORIGIN, { method: "GET", path: "/x" }, rec, f);
    expect(r.isError).toBe(true);
    expect(rec[0]).toMatchObject({ id: 1, status: 0 });
  });
});

describe("gradeTester (S8.1)", () => {
  const caps = new Map<string, { ok: boolean; ref?: string }>([
    ["a1-en.png", { ok: true, ref: "store/a1-en.png" }], ["a1-ar.png", { ok: true, ref: "store/a1-ar.png" }],
    ["a2-en.png", { ok: true, ref: "store/a2-en.png" }], ["a2-ar.png", { ok: true, ref: "store/a2-ar.png" }],
    ["bad.png", { ok: false }], ["a3.png", { ok: true, ref: "store/a3.png" }],
  ]);
  const L = (locale: string, result: "pass" | "fail" | "unknown", captures: string[]) => ({ locale, result, captures });
  const res = (its: TesterResult["items"], requests: AppRequestRecord[] = []): TesterResult => ({ called: true, items: its, requests, costUsd: 0 });
  test("S8.1 gradeTester fail / unknown (missing item, missing AR capture on a visible item, invalid capture) / pass", () => {
    const g = gradeTester(items, res([
      { id: "a1", result: "pass", note: "title ok", locales: [L("en", "pass", ["a1-en.png"]), L("ar", "pass", ["a1-ar.png"])] },
      { id: "a2", result: "fail", note: "phone mirrored", locales: [L("en", "pass", ["a2-en.png"]), L("ar", "fail", ["a2-ar.png"])] },
      { id: "a3", result: "pass", note: "200", requests: [1] },
    ], [{ id: 1, method: "GET", path: "/api/item", status: 200, body: "{}", truncated: false, ms: 1 }]), caps, ["en", "ar"]);
    expect(g.passes).toEqual(["a1", "a3"]);
    expect(g.failed).toEqual(["a2"]);
    expect(g.unknown).toEqual([]);
    const t = g.evidence.filter((e) => e.kind === "tester");
    expect(t.map((e) => [e.name, e.ok])).toEqual([["a1", true], ["a2", false], ["a3", true]]);
    expect(t[1].note).toStartWith("fail — ");
    expect(g.evidence.filter((e) => e.kind === "capture").map((e) => [e.name, e.ref, e.source])).toContainEqual(["a1:ar", "store/a1-ar.png", "engine"]);

    const u = gradeTester(items, res([
      { id: "a1", result: "pass", note: "", locales: [L("en", "pass", ["a1-en.png"])] }, // missing ar
      { id: "a2", result: "pass", note: "", locales: [L("en", "pass", ["a2-en.png"]), L("ar", "pass", ["bad.png"])] }, // invalid capture
      // a3 missing
    ]), caps, ["en", "ar"]);
    expect(u.passes).toEqual([]);
    expect(u.failed).toEqual([]);
    expect(u.unknown).toEqual(["a1", "a2", "a3"]);
    for (const e of u.evidence.filter((x) => x.kind === "tester")) expect(e.note).toStartWith("unknown — ");
  });
  test("a non-visible pass needs a capture or a request record; an unknown answer stays unknown", () => {
    const g = gradeTester(items.filter((i) => i.id === "a3"), res([{ id: "a3", result: "pass", note: "", requests: [9] }]), caps, ["en"]);
    expect(g.unknown).toEqual(["a3"]);
    const g2 = gradeTester(items.filter((i) => i.id === "a3"), res([{ id: "a3", result: "pass", note: "", locales: [L("en", "pass", ["a3.png"])] }]), caps, ["en"]);
    expect(g2.passes).toEqual(["a3"]);
    const g3 = gradeTester(items.filter((i) => i.id === "a1"), res([{ id: "a1", result: "unknown", note: "page blank" }]), caps, ["en"]);
    expect(g3.unknown).toEqual(["a1"]);
  });
  test("no answer: every item unknown", () => {
    const g = gradeTester(items, { called: false, items: [], requests: [], costUsd: 0 }, caps, ["en"]);
    expect(g.unknown).toEqual(["a1", "a2", "a3"]);
  });
});

describe("runTester", () => {
  type Tools = SdkMcpToolDefinition<any>[];
  function harness(script: (tools: Tools) => Promise<void> | void) {
    const seen: Array<{ order: Order; deps: RunDeps; handlers: RunHandlers }> = [];
    let tools: Tools = [];
    const run = (async (order: Order, handlers: RunHandlers, deps: RunDeps = {}) => {
      seen.push({ order, deps, handlers });
      await script(tools);
      return { ok: true, sessionId: "s", summary: "", costUsd: 0.25, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } } as RunResult;
    }) as never;
    const neoServer = (t: Tools) => { tools = t; return { fake: "neo" }; };
    return { seen, run, neoServer };
  }
  const call = (tools: Tools, name: string, args: unknown) => tools.find((t) => t.name === name)!.handler(args as never, {});
  const base = { command: "playwright-mcp", args: ["--headless", "--isolated"] };

  test("no tester_report → called false", async () => {
    const h = harness(() => {});
    const r = await runTester(input(), { run: h.run, cfg, workClass: "background", playwright: base, neoServer: h.neoServer });
    expect(r.called).toBe(false);
    expect(r.items).toEqual([]);
  });

  test("a report is read; the run is fresh, read-only, on path tester with playwright and neo servers", async () => {
    const f = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const h = harness(async (tools) => {
      await call(tools, "app_request", { method: "GET", path: "/api/item" });
      await call(tools, "tester_report", { items: [{ id: "a3", result: "pass", note: "200", requests: [1] }] });
    });
    const r = await runTester(input(), { run: h.run, cfg, workClass: "background", playwright: base, neoServer: h.neoServer, fetch: f });
    expect(r.called).toBe(true);
    expect(r.items).toEqual([{ id: "a3", result: "pass", note: "200", requests: [1] }]);
    expect(r.requests.map((q) => q.id)).toEqual([1]);
    expect(r.costUsd).toBe(0.25);
    const { deps, handlers } = h.seen[0];
    expect(deps.workerPath).toBe("tester");
    expect(deps.settingSources).toEqual([]);
    expect(deps.resume).toBeUndefined();
    expect(Object.keys(deps.mcpServers ?? {}).sort()).toEqual(["neo", "playwright"]);
    for (const t of ["Bash", "Write", "Edit", "WebFetch", "mcp__playwright__browser_evaluate", "mcp__playwright__browser_run_code_unsafe", "mcp__playwright__browser_file_upload"]) {
      expect(deps.disallowedTools).toContain(t);
    }
    expect(deps.maxTurns).toBe(DEFAULT_VERIFY_CFG.tester.maxTurns);
    expect(await handlers.onEscalation("x", undefined, { tool: "mcp__playwright__browser_snapshot", input: {} })).toBe("allow");
    expect(await handlers.onEscalation("x", undefined, { tool: "mcp__playwright__browser_navigate", input: { url: "https://evil.com" } })).toBe("deny");
  });
});

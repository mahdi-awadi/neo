/**
 * The tester (ADR-0115 decisions 7-8, spec §6 1.8): a fresh, read-only helper on worker path `tester` that checks a
 * todo's `required-tester` items in the RUNNING app (the app under test, started by the engine on loopback). It
 * uses a fixed allow-list of Playwright MCP browser tools limited to the app's origin, an engine `app_request` tool
 * for API items (same origin only) and answers through ONE `tester_report` call. It never reads the worker's
 * transcript and never edits code. The engine grades the answer (`gradeTester`): unknown is never a pass.
 */
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AcceptanceItem } from "./acceptance";
import { REVIEW_SECRET_DENY, runFreshHelper, type FreshHelperDeps } from "./review";
import type { RunTokens } from "./session-runner";
import { DEFAULT_VERIFY_CFG, TESTER_DENY, testerFor, type TesterCfg, type VerifyCfg } from "./verify-cfg";
import type { Evidence, WorkKind } from "./verdict";
import { CONSULT_DISALLOWED_TOOLS } from "./worker-profile";

export interface TesterInput {
  orderId: string; project: string; worktree: string; brief: string; workKind: WorkKind;
  items: AcceptanceItem[];
  /** The app's loopback base URL (`startApp`). */
  url: string;
  locales: string[]; rtlLocales: string[];
  /** The policy's `app.localeUrl` (`/{locale}/`). */
  localeUrl?: string;
  diffStat: string;
  /** Playwright's `--output-dir`: the only place a capture may come from. */
  captureDir: string;
  signal?: AbortSignal;
}
export interface TesterLocaleResult { locale: string; result: "pass" | "fail" | "unknown"; captures: string[]; dir?: "rtl" | "ltr" }
export interface TesterItemResult {
  id: string; result: "pass" | "fail" | "unknown"; note: string; requests?: number[]; locales?: TesterLocaleResult[];
}
export interface AppRequestRecord { id: number; method: string; path: string; status: number; body: string; truncated: boolean; ms: number; error?: string }
export interface TesterResult {
  called: boolean; items: TesterItemResult[]; requests: AppRequestRecord[]; tokens?: RunTokens; costUsd: number; error?: string;
}

const PW_PREFIX = "mcp__playwright__";
const NOTE_MAX = 300;
const MAX_CAPTURE_NAME = 200;
export const APP_REQUEST_BODY_MAX = 16 * 1024;
export const APP_REQUEST_RESPONSE_MAX = 8 * 1024;
export const APP_REQUEST_TIMEOUT_MS = 30_000;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;
const URL_KEYS = ["url", "href", "urls"];

const testerItems = (items: AcceptanceItem[]): AcceptanceItem[] => items.filter((i) => i.kind === "required-tester");
const localeHref = (url: string, localeUrl: string | undefined, locale: string): string =>
  localeUrl ? `${url}${localeUrl.split("{locale}").join(locale)}` : url;

/** The tester's whole brief. Pure; the data is quoted facts, the rules are fixed text. */
export function testerPrompt(i: TesterInput, cfg: VerifyCfg): string {
  const tc = testerFor(cfg, i.project);
  const out: string[] = [
    "You are a fresh, independent, READ-ONLY tester. You have not seen how this change was made. You check the listed items in the RUNNING app and report what you saw.",
    `Project: ${i.project}. Work kind: ${i.workKind}. The app runs at ${i.url} (this origin only; other sites are blocked).`,
    "",
    "Rules:",
    "- Use the browser tools (mcp__playwright__*) for UI items and mcp__neo__app_request for API items. Read, Grep and Glob may read the checkout.",
    "- You never fix, change or edit code, data or files. You only look and report.",
    `- For each item that is visible text, open it in every locale (${i.locales.join(", ") || "the default page"}) and take a screenshot with browser_take_screenshot, filename "<item id>-<locale>.png". At most ${tc.maxCaptures} screenshots.`,
    ...i.rtlLocales.filter((l) => i.locales.includes(l)).map((l) =>
      `- ${l} is right-to-left: check the page reads dir="rtl", and that every number (phone, price, date, code) stays left-to-right, never mirrored.`),
    "- An item passes only when you saw it work. When you could not see it (page error, element missing, no time), answer unknown, never pass. A defect you saw is fail.",
    "",
    "Answer ONLY by calling mcp__neo__tester_report once: for each item its id, result (pass, fail or unknown), a short note, the app_request ids you used, and per locale the result, the screenshot file names and the page direction. Prose is ignored.",
    "",
    "## Items",
    ...testerItems(i.items).map((a) => `- ${a.id} [${a.surface ?? "ui"}${a.visible ? ", visible text" : ""}]: ${a.text}`),
    "",
    "## Pages",
    ...(i.locales.length ? i.locales.map((l) => `- ${l}: ${localeHref(i.url, i.localeUrl, l)}`) : [`- ${i.url}`]),
    "",
    "## Brief",
    i.brief,
    "",
    "## Changed files",
    i.diffStat || "(none)",
  ];
  return out.join("\n");
}

/** Does `raw` resolve (against `origin`) to exactly that origin over http(s)? A parse failure is false. */
function sameOrigin(origin: string, raw: string): boolean {
  if (raw.startsWith("//") || raw.includes("\\")) return false;
  try {
    const u = new URL(raw, origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === origin;
  } catch { return false; }
}

/** The tester run's escalation rule: only allow-listed Playwright tools (deny wins over the list), and every URL in
 *  the call on the app's origin. Everything else (Bash, Write, other servers, other tools) is denied. */
export function testerEscalation(origin: string, tools: readonly string[]): (tool: string, input: Record<string, unknown>) => boolean {
  const allowed = new Set(tools.filter((t) => !TESTER_DENY.has(t)));
  return (name, input) => {
    if (!name.startsWith(PW_PREFIX)) return false;
    if (!allowed.has(name.slice(PW_PREFIX.length))) return false;
    for (const k of URL_KEYS) {
      const v = input?.[k];
      if (v === undefined) continue;
      const list = Array.isArray(v) ? v : [v];
      if (list.some((x) => typeof x !== "string" || !sameOrigin(origin, x))) return false;
    }
    return true;
  };
}

/** The Playwright MCP launch for a tester: the base launch (`PLAYWRIGHT_MCP`) or the shared browser over CDP,
 *  limited to the app's origin, with captures written to the capture dir. */
export function testerPlaywrightServer(
  base: { command: string; args: string[] }, origin: string, captureDir: string, cdpEndpoint: string,
): { type: "stdio"; command: string; args: string[]; env: Record<string, string> } {
  const head = cdpEndpoint ? ["--cdp-endpoint", cdpEndpoint] : [...base.args];
  return { type: "stdio", command: base.command, args: [...head, "--allowed-origins", origin, "--output-dir", captureDir], env: {} };
}

type ToolReply = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const reply = (text: string, isError = false): ToolReply => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) });

/** One same-origin request to the app under test, recorded with an id. Never throws. */
export async function appRequest(
  origin: string, args: { method: string; path: string; body?: unknown }, rec: AppRequestRecord[], f: typeof fetch = fetch,
): Promise<ToolReply> {
  const method = String(args.method).toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) return reply(`method must be one of ${METHODS.join(", ")}`, true);
  if (typeof args.path !== "string" || !args.path.startsWith("/") || !sameOrigin(origin, args.path)) {
    return reply(`path must be a path on ${origin} that starts with /`, true);
  }
  let body: string | undefined;
  if (args.body !== undefined) {
    body = JSON.stringify(args.body);
    if (Buffer.byteLength(body, "utf8") > APP_REQUEST_BODY_MAX) return reply(`the JSON body is over ${APP_REQUEST_BODY_MAX} bytes`, true);
  }
  const id = rec.length + 1;
  const t0 = Date.now();
  try {
    const res = await f(new URL(args.path, origin).href, {
      method, redirect: "manual", signal: AbortSignal.timeout(APP_REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body, headers: { "content-type": "application/json" } } : {}),
    });
    const text = await res.text();
    const truncated = text.length > APP_REQUEST_RESPONSE_MAX;
    const kept = truncated ? text.slice(0, APP_REQUEST_RESPONSE_MAX) : text;
    rec.push({ id, method, path: args.path, status: res.status, body: kept, truncated, ms: Date.now() - t0 });
    return reply(`request ${id}: ${method} ${args.path} → ${res.status}${truncated ? ` (body cut at ${APP_REQUEST_RESPONSE_MAX} chars)` : ""}\n${kept}`);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    rec.push({ id, method, path: args.path, status: 0, body: "", truncated: false, ms: Date.now() - t0, error });
    return reply(`request ${id}: ${method} ${args.path} failed: ${error}`, true);
  }
}

const reportShape = {
  items: z.array(z.object({
    id: z.string().min(1).max(20),
    result: z.enum(["pass", "fail", "unknown"]),
    note: z.string().max(NOTE_MAX),
    requests: z.array(z.number().int().positive()).max(50).optional(),
    locales: z.array(z.object({
      locale: z.string().min(1).max(20),
      result: z.enum(["pass", "fail", "unknown"]),
      captures: z.array(z.string().min(1).max(MAX_CAPTURE_NAME)).max(10),
      dir: z.enum(["rtl", "ltr"]).optional(),
    })).max(20).optional(),
  })).max(20).describe("one entry per item you were asked to check"),
};
const appRequestShape = {
  method: z.enum(METHODS),
  path: z.string().min(1).max(2_000).describe("a path on the app's origin, starting with /"),
  body: z.unknown().optional().describe("a JSON body (at most 16 KB)"),
};

/** The tester's two engine tools: `tester_report` (the answer) and `app_request` (API items). */
export function testerTools(origin: string, onReport: (items: TesterItemResult[]) => void, rec: AppRequestRecord[], f?: typeof fetch): SdkMcpToolDefinition<any>[] {
  return [
    tool("tester_report", "Report your test result. Call this exactly once, after you checked every item.", reportShape, async (args) => {
      onReport(args.items as TesterItemResult[]);
      return reply(`tester report recorded: ${args.items.length} items`);
    }),
    tool("app_request", `Send one HTTP request to the app under test (${origin} only). JSON body up to 16 KB; the reply keeps 8 KB. Each request gets an id to cite in tester_report.`, appRequestShape, async (args) =>
      appRequest(origin, args as { method: string; path: string; body?: unknown }, rec, f)),
  ];
}

export interface TesterDeps extends FreshHelperDeps {
  /** The base Playwright MCP launch (`PLAYWRIGHT_MCP` in dispatch). */
  playwright: { command: string; args: string[] };
  fetch?: typeof fetch;
  /** Test seam: builds the `neo` server around the tester's tools. */
  neoServer?: (tools: SdkMcpToolDefinition<any>[]) => unknown;
}

/** Run the tester (`tester.attempts` fresh runs until `tester_report` is called). Never throws. */
export async function runTester(i: TesterInput, d: TesterDeps): Promise<TesterResult> {
  const vcfg = d.cfg.verify ?? DEFAULT_VERIFY_CFG;
  const tc = testerFor(vcfg, i.project);
  const origin = new URL(i.url).origin;
  let got: TesterItemResult[] | undefined;
  const requests: AppRequestRecord[] = [];
  const tools = testerTools(origin, (list) => { got ??= list; }, requests, d.fetch);
  const run = await runFreshHelper<TesterItemResult[]>({
    path: "tester", prompt: testerPrompt(i, vcfg), folder: i.worktree, project: i.project, orderId: i.orderId,
    tools,
    extraServers: { playwright: testerPlaywrightServer(d.playwright, origin, i.captureDir, tc.cdpEndpoint) },
    allowEscalation: testerEscalation(origin, tc.tools),
    disallowed: [...CONSULT_DISALLOWED_TOOLS, "WebFetch", "WebSearch", ...REVIEW_SECRET_DENY, ...[...TESTER_DENY].map((t) => `${PW_PREFIX}${t}`)],
    attempts: tc.attempts, timeoutMs: tc.timeoutMs, maxTurns: tc.maxTurns,
    ...(d.neoServer ? { neoServer: () => d.neoServer!(tools) } : {}),
    accept: () => got,
  }, { run: d.run, cfg: d.cfg, workClass: d.workClass, ...(i.signal ?? d.signal ? { signal: (i.signal ?? d.signal)! } : {}), ...(d.ledger ? { ledger: d.ledger } : {}) });
  const out: TesterResult = { called: run.value !== undefined, items: run.value ?? [], requests, costUsd: run.costUsd };
  if (run.tokens) out.tokens = run.tokens;
  if (run.error) out.error = run.error;
  return out;
}

/** Grade the tester's answer (ADR-0115 decision 8). Pure. Per `required-tester` item: a fail anywhere → failed; a
 *  pass counts only with a validated capture for each locale when `visible` (else one validated capture or one
 *  recorded request); a missing item, a missing locale or a capture that failed validation → unknown. */
export function gradeTester(
  items: AcceptanceItem[], r: TesterResult, captures: Map<string, { ok: boolean; ref?: string; sha256?: string }>, locales: string[],
): { evidence: Evidence[]; passes: string[]; failed: string[]; unknown: string[] } {
  const evidence: Evidence[] = [];
  const passes: string[] = [];
  const failed: string[] = [];
  const unknown: string[] = [];
  const reqIds = new Set(r.requests.filter((q) => q.status > 0).map((q) => q.id));
  for (const item of testerItems(items)) {
    const rep = r.called ? r.items.find((x) => x.id === item.id) : undefined;
    const kept: Evidence[] = [];
    let verdict: "pass" | "fail" | "unknown";
    let why: string;
    if (!rep) { verdict = "unknown"; why = r.called ? "not reported" : "no tester answer"; }
    else if (rep.result === "fail" || (rep.locales ?? []).some((l) => l.result === "fail")) {
      verdict = "fail";
      const loc = (rep.locales ?? []).filter((l) => l.result === "fail").map((l) => l.locale);
      why = `${loc.length ? `${loc.join(", ")}: ` : ""}${rep.note}`.trim();
    } else if (rep.result === "unknown") { verdict = "unknown"; why = rep.note || "tester could not check"; }
    else {
      const named = (rep.locales ?? []).flatMap((l) => l.captures);
      const bad = named.find((c) => captures.get(c)?.ok !== true);
      const valid = (l: TesterLocaleResult): string[] => l.captures.filter((c) => captures.get(c)?.ok === true);
      if (bad !== undefined) { verdict = "unknown"; why = `capture ${bad} failed validation`; }
      else if (item.visible && locales.length > 0) {
        const missing = locales.find((loc) => {
          const l = rep.locales?.find((x) => x.locale === loc);
          return !l || l.result !== "pass" || valid(l).length === 0;
        });
        if (missing !== undefined) { verdict = "unknown"; why = `no validated ${missing} capture`; }
        else { verdict = "pass"; why = rep.note; }
      } else if (named.length > 0 || (rep.requests ?? []).some((id) => reqIds.has(id))) { verdict = "pass"; why = rep.note; }
      else { verdict = "unknown"; why = "no capture or request record"; }
    }
    // Every validated capture is kept as engine evidence (the reviewer reads them), whatever the item's verdict.
    for (const l of rep?.locales ?? []) {
      for (const c of l.captures) {
        const v = captures.get(c);
        if (v?.ok === true) kept.push({ kind: "capture", name: `${item.id}:${l.locale}`, source: "engine", ok: true, ...(v.ref ? { ref: v.ref } : {}),
          ...(v.sha256 ? { sha256: v.sha256 } : {}) });
      }
    }
    evidence.push({ kind: "tester", name: item.id, source: "engine", ok: verdict === "pass", note: `${verdict} — ${why || "no note"}`.slice(0, NOTE_MAX) });
    evidence.push(...kept);
    (verdict === "pass" ? passes : verdict === "fail" ? failed : unknown).push(item.id);
  }
  return { evidence, passes, failed, unknown };
}

/** Why the tester cannot run here (ADR-0115 decision 10, spec §8), or undefined. It needs the Claude SDK
 *  (Playwright MCP and `canUseTool`): on Codex own work it is unavailable unless `tester.provider` pins Claude. A
 *  sealed workspace gets no tester in this phase. The authentication mode is never switched. */
export function testerGate(f: { ownWork?: string; tester: Pick<TesterCfg, "provider">; sealed: boolean }): string | undefined {
  if (f.sealed) return "tester unavailable: not in a sealed workspace";
  if (f.ownWork === "codex" && f.tester.provider !== "claude") return "tester unavailable: the worker provider is codex (set verify.tester.provider to claude)";
  return undefined;
}

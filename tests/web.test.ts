import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import { test, expect } from "bun:test";
import { reconcile } from "../src/engine/attention";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { withAttachments } from "../src/engine/files";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, createHmac } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { consoleAppJs, consoleAppJsVersion, createWebApp, type WebAppDeps } from "../src/frontends/web";
import { openLedger } from "../src/engine/ledger";
import { openInbox } from "../src/engine/inbox";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { createSessionStore } from "../src/engine/web-session";
import { consoleHeaders, csrfOf } from "./helpers/console-headers";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { exactPlanHash, recordPlanReview, reviewHash } from "../src/engine/plans";
import type { NeoConfig } from "../src/config";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";
import { fakeStart } from "./helpers/fake-start";

const TOKEN = "123456:TESTTOKEN";

function signLogin(data: Record<string, string>): string {
  const dcs = Object.keys(data).filter((k) => k !== "hash").sort().map((k) => `${k}=${data[k]}`).join("\n");
  return createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update(dcs).digest("hex");
}
function loginUrl(id: number, authDate = 1000): string {
  const data: Record<string, string> = { id: String(id), auth_date: String(authDate) };
  data.hash = signLogin(data);
  const qs = new URLSearchParams(data).toString();
  return `http://neo.test/auth/telegram?${qs}`;
}
function cookieFrom(res: Response): string {
  const sc = res.headers.get("set-cookie") ?? "";
  return sc.split(";")[0]; // neo_session=...
}

function cfg(): NeoConfig {
  return {
    telegramToken: TOKEN, telegramAllowFrom: [], geminiApiKey: "",
    botUsername: "", webHost: "127.0.0.1", webPort: 3003, webBindRetryMs: 15_000, publicUrl: "", companyFolder: "/tmp/agent", gatewaySendUrl: "",
    providers: { ownWork: "subscription", customerWork: "gemini" },
    subscriptionInteractiveReservePct: 0.2, workRoot: "/home",
    budgetWindowUsd: 100, budgetWindowMs: 3_600_000,
    agentIngressSecret: "",
    idleCloseMs: 24 * 60 * 60 * 1000,
    stitchApiKey: "",
    codebaseMemoryBin: "",
    codebaseMemoryIndexTimeoutMs: 300_000,
    meetingLink: "",
    businessName: "",
    loopSchedulerEnabled: true,
    dispatchStallMs: 0,
    workerShell: DEFAULT_WORKER_SHELL,
    dispatchGraceMs: 75_000,
    dispatchProgressMs: 600_000,
    dispatchRecoverWindowMs: 86_400_000,
    todoOnFailure: "continue",
    todoRetryBackoffMs: [],
    todoWaitAlertMs: 0,
    handoffNotesDir: "data/handoffs",
    apiRetryLadderMs: [30_000, 120_000, 480_000],
    apiRetryJitterFrac: 0.2,
    apiCooldownMs: 60_000,
    routeKeep: 20_000,
    eventsKeep: 50_000,
    decisionsKeep: 5_000,
    toolActionsKeep: 100_000,
    secretaryCron: "0 8-22/2 * * *",
    secretaryStaleHours: 24,
    codebaseMemoryListTimeoutMs: 15_000,
    inboxListDefault: 100,
    webFeedWindow: 500,
    messageRoutesCacheCap: 2_000,
    stuckAfterMs: 600_000,
    longTurnAlertMs: 1_200_000,
    alertRepeatMs: 900_000,
    drainWindowMs: 90_000,
    trustNewProjects: false,
    contextPolicy: { sweetSpotPct: 0.65, checkpointPct: 0.8, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70, emergencyPct: 0.85, maxTurns: 200, maxAgeMs: 604_800_000, handoffTimeoutMs: 180_000, staleResumePct: 0.35, cacheTtlFallbackMs: 3_600_000, cacheTtlMinObservations: 5 },
    models: DEFAULT_MODELS,
    updates: DEFAULT_UPDATES,
    faults: DEFAULT_FAULTS,
    health: DEFAULT_HEALTH,
    sqliteBusyTimeoutMs: 5_000,
    workers: { company: { effort: "low" }, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: { effort: "low" }, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 },
    workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
    workerEnv: {},
    telegramToolSteps: false,
    telegramFloodMaxWaitMs: 30_000,
  };
}
const scratch = () => mkdtempSync(join(tmpdir(), "neo-webapp-"));

/** The card action an old-style decision body ({ id, answer | acknowledge | picks }) means. */
const decisionBody = (b: { id?: unknown; answer?: unknown; acknowledge?: boolean; picks?: unknown }) => ({
  kind: "decision", id: b.id,
  answer: b.picks !== undefined ? { picks: b.picks } : b.acknowledge ? { acknowledge: true } : b.answer !== undefined ? { text: b.answer } : undefined,
});

function app(over: { admin?: ReturnType<typeof openAdminStore>; start?: ReturnType<typeof fakeStart>; traced?: boolean; inbox?: ReturnType<typeof openInbox>; readSpend?: WebAppDeps["readSpend"] } = {}) {
  const registry = createRegistry();
  const admin = over.admin ?? openAdminStore(":memory:");
  const config = cfg();
  const ledger = openLedger(":memory:");
  const trace = over.traced ? createTrace({ ledger, registry }) : undefined;
  const sessions = createSessionStore({ secret: "websecret", ttlSec: 100000 });
  return {
    /** Headers for a console state change on this app's session store: cookie, CSRF token, JSON. */
    h: (cookie: string, extra: Record<string, string> = {}) => consoleHeaders(cookie, csrfOf(sessions, cookie), extra),
    sessions,
    registry,
    admin,
    ledger,
    trace,
    cfg: config,
    instance: createWebApp({
      readSpend: over.readSpend,
      engine: { cfg: config, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"), start: over.start, ...(trace ? { trace } : {}) },
      ...(over.inbox ? { inbox: over.inbox } : {}),
      botToken: TOKEN,
      botUsername: "neo_bot",
      sessions,
      admin,
      now: () => 1000,
    }),
  };
}

test("only authenticated state waits for the journal, and a message can be accepted while it is reading", async () => {
  const pending = Promise.withResolvers<{ windows: []; since: number }>();
  let reads = 0;
  const a = app({ readSpend: async () => { reads++; return pending.promise; } });
  const url = "http://neo.test/api/state";
  expect((await a.instance.fetch(new Request(url))).status).toBe(401);
  expect(reads).toBe(0);
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const state = a.instance.fetch(new Request(url, { headers: { cookie } }));
  try {
    const sent = await a.instance.fetch(new Request("http://neo.test/msg", {
      method: "POST", headers: a.h(cookie), body: JSON.stringify({ text: "/help" }),
    }));
    expect(await sent.json()).toEqual({ ok: true });
    expect(reads).toBe(1);
  } finally { pending.resolve({ windows: [], since: 345 }); }
  const response = await state;
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toMatchObject({ spend: { since: 345 } });
});

test("a failed journal never blanks state or invents a spending balance", async () => {
  let calls = 0;
  const a = app({ readSpend: async () => { calls++; throw new Error("private journal error"); } });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const state = await a.instance.fetch(new Request("http://neo.test/api/state", { headers: { cookie } }));
  expect(calls).toBe(1);
  expect(state.status).toBe(200);
  const body = await state.json();
  expect(body).toHaveProperty("projects");
  expect(body).not.toHaveProperty("spend");
  expect(JSON.stringify(body)).not.toContain("private journal error");
});

test("a valid Telegram login enrolls the admin, sets a cookie, and redirects", async () => {
  const a = app();
  const res = await a.instance.fetch(new Request(loginUrl(555)));
  expect(res.status).toBe(302);
  expect(res.headers.get("set-cookie") ?? "").toContain("neo_session=");
  expect(a.admin.adminId()).toBe(555);
});

test("a tampered Telegram login is rejected (403)", async () => {
  const a = app();
  const res = await a.instance.fetch(new Request(loginUrl(555) + "0")); // corrupt the hash
  expect(res.status).toBe(403);
  expect(a.admin.adminId()).toBeUndefined();
});

test("a non-admin valid login is rejected once an admin is enrolled (403)", async () => {
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(555); // someone already enrolled
  const a = app({ admin });
  const res = await a.instance.fetch(new Request(loginUrl(999)));
  expect(res.status).toBe(403);
  expect(a.admin.adminId()).toBe(555);
});

test("POST /msg without a session cookie is unauthorized (401)", async () => {
  const a = app();
  const res = await a.instance.fetch(new Request("http://neo.test/msg", { method: "POST", body: JSON.stringify({ text: "hi" }) }));
  expect(res.status).toBe(401);
});

test("POST /msg with a valid session drives the pipeline", async () => {
  const dir = scratch();
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const res = await a.instance.fetch(
    new Request("http://neo.test/msg", { method: "POST", headers: a.h(cookie), body: JSON.stringify({ text: `/open ${dir} do it` }) }),
  );
  expect(res.status).toBe(200);
  expect(a.registry.list().length).toBe(1); // a live session was started
});

test("POST /api/loop/create without a session is unauthorized (401)", async () => {
  const a = app();
  const res = await a.instance.fetch(new Request("http://neo.test/api/loop/create", { method: "POST", body: "{}" }));
  expect(res.status).toBe(401);
});

test("POST /api/loop/create with a session creates a custom loop", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const res = await a.instance.fetch(
    new Request("http://neo.test/api/loop/create", {
      method: "POST",
      headers: a.h(cookie),
      body: JSON.stringify({
        name: "tidy",
        summary: "tidy up",
        folder: "/home/neo",
        prompt: "tidy",
        goalKind: "command",
        goalCommand: "true",
        triggerKind: "manual",
        maxIterations: 1,
      }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true });
});

test("POST /api/loop/create rejects invalid input with ok:false", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const res = await a.instance.fetch(
    new Request("http://neo.test/api/loop/create", {
      method: "POST",
      headers: a.h(cookie),
      body: JSON.stringify({ name: "", folder: "/nope", goalKind: "command", triggerKind: "manual", maxIterations: 1 }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: false });
});

test("POST /api/sdk with a session switches the worker SDK", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));

  const res = await a.instance.fetch(
    new Request("http://neo.test/api/sdk", {
      method: "POST",
      headers: a.h(cookie),
      body: JSON.stringify({ provider: "codex" }),
    }),
  );

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, sdk: { provider: "codex" } });
  expect(a.cfg.providers.ownWork).toBe("codex");

  const state = await a.instance.fetch(new Request("http://neo.test/api/state", { headers: { cookie } }));
  expect(await state.json()).toMatchObject({ sdk: { provider: "codex" } });
});

test("GET / serves the login page when unauthenticated and the console when authenticated", async () => {
  const a = app();
  const anon = await a.instance.fetch(new Request("http://neo.test/"));
  expect(await anon.text()).toContain("telegram-widget");
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const authed = await a.instance.fetch(new Request("http://neo.test/", { headers: { cookie } }));
  const page = await authed.text();
  expect(page).toContain('<svg class="logo"'); // the Core logo (ADR-0056)
  expect(page).toContain(`<script type="module" src="/app.js?v=${await consoleAppJsVersion()}"></script>`);
});

test("the optional syntax module is behind the same login and versioned by its own bytes", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const get = (path: string, encoding = "identity") => a.instance.fetch(new Request(`http://neo.test${path}`, {
    headers: { cookie, "accept-encoding": encoding },
  }));
  const start = await (await get("/app.js")).text();
  const path = start.match(/import\(["'](\/console-code\.js\?v=[0-9a-f]{16})["']\)/)?.[1];
  expect(path).toBeTruthy();
  expect((await a.instance.fetch(new Request(`http://neo.test${path}`))).status).toBe(401);
  const asset = await get(path!);
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toContain("text/javascript");
  expect(asset.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  const source = await asset.text();
  expect(source.includes("registerLanguage")).toBe(true);
  expect(path).toBe(`/console-code.js?v=${createHash("sha256").update(source).digest("hex").slice(0, 16)}`);
  expect((await get(path!, "gzip")).headers.get("content-encoding")).toBe("gzip");
  expect((await get("/console-code.js?v=stale")).headers.get("cache-control")).toBe("private, no-cache");
  expect((await (await get("/")).text()).includes("/console-code.js")).toBe(false);
});

test("the signed-in script uses Brotli when available and preserves cache, session and encoding preferences", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const path = `/app.js?v=${await consoleAppJsVersion()}`;
  const get = (encoding: string, url = path, session = cookie) => a.instance.fetch(new Request(`http://neo.test${url}`, {
    headers: { cookie: session, "accept-encoding": encoding },
  }));
  const original = Buffer.from(await (await get("identity")).bytes());
  const gzip = await get("gzip");
  const [first, second] = await Promise.all([get("br"), get("BR, gzip;q=0")]);
  expect(first.headers.get("content-encoding")).toBe("br");
  const bytes = await first.bytes();
  expect(bytes.length).toBeLessThan((await gzip.bytes()).length);
  expect(brotliDecompressSync(bytes).equals(original)).toBe(true);
  expect(Buffer.from(await second.bytes()).equals(bytes)).toBe(true);
  const warm = await get("gzip, deflate, br");
  expect(warm.headers.get("content-encoding")).toBe("br");
  expect(warm.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(warm.headers.get("vary")).toContain("Accept-Encoding");
  expect((await get("gzip;q=1.0, br;q=0.1")).headers.get("content-encoding")).toBe("gzip");
  expect((await get("br;q=0, gzip")).headers.get("content-encoding")).toBe("gzip");
  for (const header of ["br;q=0.000", "br;q=2", "br;q=unknown", "broken", "identity"]) {
    expect((await get(header)).headers.has("content-encoding")).toBe(false);
  }
  expect((await get("br", "/app.js?v=stale")).headers.get("cache-control")).toBe("private, no-cache");
  expect((await get("br", path, "")).status).toBe(401);
  expect((await get("br", "/")).headers.has("content-encoding")).toBe(false);
  expect((await get("br", "/api/state")).headers.has("content-encoding")).toBe(false);
});

test("the console stylesheet is versioned, authenticated and compressed separately from the token-bearing shell", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const get = (path: string, encoding = "gzip") => a.instance.fetch(new Request(`http://neo.test${path}`, {
    headers: { cookie, "accept-encoding": encoding },
  }));
  const shell = await get("/");
  expect(shell.headers.get("cache-control")).toContain("no-store");
  expect(shell.headers.get("content-encoding")).toBeNull();
  const html = await shell.text();
  const token = html.match(/name="neo-csrf" content="([^"]+)"/)?.[1];
  const path = html.match(/<link rel="stylesheet" href="(\/console\.css\?v=[0-9a-f]{16})"/)?.[1];
  expect(token).toBeTruthy();
  expect(path).toBeTruthy();
  expect(html.indexOf(path!)).toBeLessThan(html.indexOf('rel="modulepreload"'));
  expect(html).not.toContain("<style>");
  expect(html).toContain("<style data-input>");
  expect(html).toContain(".compose textarea");
  expect(html).not.toContain(".ctx.healthy");
  const firstPaint = html.match(/<style data-input>([\s\S]*?)<\/style>/)?.[1];
  expect(firstPaint).toContain(".compose button");
  expect(firstPaint).toContain("min-height:44px");
  expect(firstPaint).toContain(".anote");
  expect(firstPaint).not.toContain("#vthreads");
  expect(firstPaint).not.toContain(".att .abar");
  expect(firstPaint).not.toContain(".ver-latest");
  // The browser can start the full script while it is parsing the smaller frame.
  const preview = html.indexOf('rel="modulepreload"');
  expect(preview).toBeLessThan(html.indexOf("</head>"));
  expect((await a.instance.fetch(new Request(`http://neo.test${path}`))).status).toBe(401);
  const response = await get(path!, "br, gzip");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(response.headers.get("content-type")).toContain("text/css");
  expect(response.headers.get("vary")).toContain("Accept-Encoding");
  expect(response.headers.get("content-encoding")).toBe("gzip");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const css = new TextDecoder().decode(Bun.gunzipSync(bytes));
  expect(css).toContain("--splash-ms");
  for (const rule of ["#vthreads", ".att .abar", ".ver-latest"]) expect(css).toContain(rule);
  for (const band of ["healthy", "above", "heavy", "emergency"]) expect(css).toContain(`.ctx.${band}`);
  expect(css).not.toContain(token!);
  expect(path).toBe("/console.css?v=" + createHash("sha256").update(css).digest("hex").slice(0, 16));
  const plain = await get(path!, "br, gzip;q=0");
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(await plain.text()).toBe(css);
  for (const other of ["/console.css", "/console.css?v=stale"]) {
    expect((await get(other)).headers.get("cache-control")).toBe("private, no-cache");
  }
});

// ADR-0023: a CDN in front of the console (Cloudflare) rewrote `no-cache` on /app.js to max-age=14400,
// so a phone ran a four-hour-old bundle under a new page shell (raw "pwa.install", a dead menu). The
// page now loads the bundle by its content version; only that URL is cacheable, and only privately.
test("GET /app.js: the versioned URL is private + immutable; any other URL is private + no-cache", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const get = (q: string) => a.instance.fetch(new Request(`http://neo.test/app.js${q}`, { headers: { cookie } }));
  const v = await consoleAppJsVersion();
  expect(v).toMatch(/^[0-9a-f]{16}$/);
  const current = await get(`?v=${v}`);
  expect(current.status).toBe(200);
  expect(current.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await current.text()).toBe(await consoleAppJs());
  for (const q of ["", "?v=0000000000000000"]) {
    const other = await get(q);
    expect(other.status, q).toBe(200);
    expect(other.headers.get("cache-control"), q).toBe("private, no-cache");
  }
  expect((await a.instance.fetch(new Request(`http://neo.test/app.js?v=${v}`))).status).toBe(401);
});

// ADR-0014: /stream tags each feed event with an SSE id and resumes from Last-Event-ID.
async function readStream(res: Response, want: number): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  for (let i = 0; i < 20 && (text.match(/^data: /gm) ?? []).length < want; i++) {
    const r = await Promise.race([reader.read(), Bun.sleep(100).then(() => ({ done: true, value: undefined }))]);
    if (r.done) break;
    text += dec.decode(r.value);
  }
  return text;
}

test("a fresh stream can show the latest replies while older rows load separately, and resumes normally", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const help = async () => Number((await a.instance.fetch(new Request("http://neo.test/msg", {
    method: "POST", headers: a.h(cookie), body: JSON.stringify({ text: "/help" }),
  }))).headers.get("x-neo-feed-id"));
  const commands = [];
  for (let i = 0; i < 5; i++) commands.push(await help());
  const ac = new AbortController();
  const url = "http://neo.test/stream?recent=2";
  const stream = await a.instance.fetch(new Request(url, { headers: { cookie }, signal: ac.signal }));
  const initial = await readStream(stream, 1);
  ac.abort();
  expect(initial).toContain("event: recent\n");
  const payload = JSON.parse(initial.match(/^data: (.*)$/m)![1]!);
  const last = Number(initial.match(/^id: (\d+)/m)![1]);
  expect(payload.rows).toHaveLength(2);
  expect(payload.rows[0].id).toBe(payload.before);
  expect(payload.rows[1].id).toBe(last);
  expect(last).toBeGreaterThan(commands[4]!);
  const history = "http://neo.test/api/feed?before=" + payload.before;
  expect((await a.instance.fetch(new Request(history))).status).toBe(401);
  expect((await a.instance.fetch(new Request(history + ".5", { headers: { cookie } }))).status).toBe(400);
  const earlier = await a.instance.fetch(new Request(history, { headers: { cookie } }));
  expect(earlier.headers.get("cache-control")).toContain("no-store");
  expect(earlier.headers.get("content-type")).toContain("text/event-stream");
  const historyBody = await earlier.text();
  expect(historyBody.endsWith("event: end\ndata: {}\n\n")).toBe(true);
  const old = [...historyBody.matchAll(/^id: (\d+)\ndata: (.+)$/gm)].map(m => ({ id: Number(m[1]), e: JSON.parse(m[2]!) }));
  expect(old).toHaveLength(3);
  expect(old.every(r => r.e.type === "message" && r.id < payload.before)).toBe(true);
  expect(new Set([...old, ...payload.rows].map(r => r.id)).size).toBe(5);
  await help();
  const resumed = new AbortController();
  const next = await readStream(await a.instance.fetch(new Request(url, {
    headers: { cookie, "last-event-id": String(last) }, signal: resumed.signal,
  })), 1);
  resumed.abort();
  expect(next).not.toContain("event: recent");
  expect(Number(next.match(/^id: (\d+)/m)![1])).toBeGreaterThan(last);
});

test("GET /stream sends an SSE id per event and resumes after Last-Event-ID", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const msg = (text: string) =>
    a.instance.fetch(new Request("http://neo.test/msg", { method: "POST", headers: a.h(cookie), body: JSON.stringify({ text }) }));
  const first = Number((await msg("/help")).headers.get("x-neo-feed-id"));
  const second = Number((await msg("/help")).headers.get("x-neo-feed-id"));

  const ac = new AbortController();
  const full = await readStream(await a.instance.fetch(new Request("http://neo.test/stream", { headers: { cookie }, signal: ac.signal })), 2);
  ac.abort();
  const ids = [...full.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  expect(ids.length).toBe(2);
  // Each command has a place before its reply, but its private text is never replayed as a new event.
  expect(Number.isSafeInteger(first) && first > 0).toBe(true);
  expect(first).toBeLessThan(ids[0]!);
  expect(ids[0]!).toBeLessThan(second);
  expect(second).toBeLessThan(ids[1]!);

  const ac2 = new AbortController();
  const resumed = await readStream(
    await a.instance.fetch(new Request("http://neo.test/stream", { headers: { cookie, "last-event-id": String(ids[0]) }, signal: ac2.signal })),
    1,
  );
  ac2.abort();
  expect([...resumed.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([ids[1]]);
});

// ADR-0019: the plan card's actions on the web console go through the same engine rules as a tap.
test("POST /api/card-action applies a plan action through the one path; a bad body is a 400", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const folder = scratch();
  const path = "plans/a.md";
  const content = "# A\n";
  mkdirSync(join(folder, "plans"));
  writeFileSync(join(folder, path), content);
  const plan = a.ledger.upsertPlan({ project: "gold", folder, path, title: "A",
    sha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "adopted",
    status: "sent", stepsTotal: 0, stepsDone: 0, version: 1 });
  recordPlanReview(a.ledger, plan, content);
  const post = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  const stale = await (await post({ kind: "plan", id: plan.id, action: "approve", version: 2 })).json();
  expect(stale).toMatchObject({ ok: false, detail: "this card is v2 — the newest is v1; use that card" });
  // Approve & build with no held worker is an Execute (ADR-0036): it needs the todo queue.
  expect(await (await post({ kind: "plan", id: plan.id, action: "approve", version: 1 })).json()).toMatchObject({ ok: false, detail: "the todo queue is unavailable — Execute needs it" });
  const ok = await post({ kind: "plan", id: plan.id, action: "drop", version: 1 });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, outcome: "applied", detail: "Plan cancelled. The file remains in place." });
  expect(a.ledger.planById(plan.id)!.status).toBe("abandoned");
  expect(readFileSync(join(folder, path), "utf8")).toBe(content);
  expect((await post({ kind: "plan", id: plan.id, action: "explode", version: 1 })).status).toBe(400);
  expect((await post({ kind: "plan", action: "drop", version: 1 })).status).toBe(400);
  // "Changes" needs the operator's text (ADR-0102): without it, refused, not guessed.
  expect(await (await post({ kind: "plan", id: plan.id, action: "changes", version: 1 })).json()).toMatchObject({ ok: false, detail: "Changes needs your text" });
});

test("POST /api/card-action dismisses a candidate at the reviewed version and retains its file", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const folder = scratch();
  const path = "plans/candidate.md";
  const content = "# Candidate\n";
  mkdirSync(join(folder, "plans"));
  writeFileSync(join(folder, path), content);
  const plan = a.ledger.upsertPlan({ project: "gold", folder, path, title: "Candidate",
    sha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "external",
    status: "sent", gate: "approval", stepsTotal: 0, stepsDone: 0, version: 2 });
  const post = async (action: "drop" | "dismiss", version: number) => {
    const body = JSON.stringify({ kind: "plan", id: plan.id, action, version, stamp: "candidate" });
    const response = await a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body }));
    return response.json();
  };
  expect(await post("dismiss", 1)).toMatchObject({ ok: false, code: "changed" });
  expect(await post("drop", 2)).toMatchObject({ ok: false, code: "refused" });
  expect(a.ledger.planById(plan.id)).toMatchObject({ source: "external", status: "sent", version: 2 });
  expect(await post("dismiss", 2)).toMatchObject({ ok: true, outcome: "applied", detail: "Candidate dismissed. The file remains in place." });
  expect(a.ledger.planById(plan.id)).toMatchObject({ source: "external", status: "abandoned", version: 2 });
  expect(readFileSync(join(folder, path), "utf8")).toBe(content);
});

// ADR-0018: an attention item's one-tap actions on the web console use the same engine rules as a tap.
test("POST /api/card-action applies an attention action; a bad body is a 400", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const [id] = reconcile(a.ledger, "engine", "gold", [{ project: "gold", folder: "/home/gold", source: "engine", kind: "queue_paused", key: "/home/gold", title: "paused", severity: "normal" }], 100).opened;
  const post = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  expect(await (await post({ kind: "attention", id, action: "snooze" })).json()).toMatchObject({ ok: true });
  expect((await post({ kind: "attention", id, action: "explode" })).status).toBe(400);
  expect((await post({ kind: "attention", action: "dismiss" })).status).toBe(400);
});

// P6 Task 6.2: the project dashboard on the web — the list and one project's view.
test("GET /api/projects lists the known projects (bounded); GET /api/projects/:name is the view, 404 when unknown", async () => {
  const a = app();
  const root = mkdtempSync(join(tmpdir(), "neo-webpj-"));
  const { mkdirSync } = await import("node:fs");
  for (let i = 0; i < 105; i++) {
    const f = join(root, `p${String(i).padStart(3, "0")}`);
    mkdirSync(f);
    a.ledger.recordOrder({ id: crypto.randomUUID(), source: "neo", folder: f, task: "t", chatId: 0, createdAt: 1 });
  }
  reconcile(a.ledger, "engine", "p050", [{ project: "p050", folder: join(root, "p050"), source: "engine", kind: "thread_failed", key: "k", title: "run failed", severity: "high" }], Date.now());
  const get = (path: string, cookie?: string) => a.instance.fetch(new Request(`http://neo.test${path}`, cookie ? { headers: { cookie } } : {}));
  expect((await get("/api/projects")).status).toBe(401);
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const list = await get("/api/projects", cookie);
  expect(list.status).toBe(200);
  expect(list.headers.get("cache-control")).toContain("no-store");
  const body = (await list.json()) as { rows: Array<{ name: string; health: string; queue: number; attention: Record<string, number> }>; total: number };
  expect(body.rows.length).toBe(100);
  expect(body.total).toBeGreaterThan(100);
  expect(body.rows[0]).toMatchObject({ name: "p050", health: "attention", queue: 0, attention: { high: 1, normal: 0, low: 0 } });
  const one = await get("/api/projects/p050", cookie);
  expect(one.status).toBe(200);
  expect(one.headers.get("cache-control")).toContain("no-store");
  const v = (await one.json()) as Record<string, unknown>;
  expect(v).toMatchObject({ name: "p050", health: "attention", now: null, queue: [], decisions: [], plans: [], threads: [] });
  expect((v.attention as unknown[]).length).toBe(1);
  expect(typeof v.snoozeHours).toBe("number"); // the console's snooze button names its hours
  expect((v.git as { error?: string }).error).toBeDefined(); // not a repo: named, never a 500
  expect((await get("/api/projects/ghost", cookie)).status).toBe(404);
  expect((await get("/api/projects/%2Fetc", cookie)).status).toBe(404);
});

/** /msg answers before the pipeline finishes: wait until the /open made its session, then pin it as
 *  the console's project (WEB_CHAT_ID = 0), so attachments have an inbox. */
async function opened(a: { registry: ReturnType<typeof createRegistry> }): Promise<void> {
  for (let i = 0; i < 100 && !a.registry.list().length; i++) await Bun.sleep(5);
  a.registry.setFocus(0, a.registry.list()[0]!.id, "pinned");
}

// ── staged attachments (ADR-0026): /upload stages, /msg sends the text and the files together ──
test("POST /upload stages the file and sends nothing; /msg with its token is ONE message with the path", async () => {
  const dir = scratch();
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (path: string, body: unknown) =>
    a.instance.fetch(new Request(`http://neo.test${path}`, { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  await post("/msg", { text: `/open ${dir} do it` });
  await opened(a);
  const rowsBefore = a.ledger.conversation(0, 50).length;
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array([1, 2, 3, 4])], "shot.png", { type: "image/png" }));
  const up = await a.instance.fetch(new Request("http://neo.test/upload", { method: "POST", headers: { cookie, "x-neo-csrf": csrfOf(a.sessions, cookie) }, body: fd }));
  expect(up.status).toBe(200);
  const staged = (await up.json()) as { ok: boolean; token: string; name: string; size: number };
  expect(staged).toMatchObject({ ok: true, name: "shot.png", size: 4 });
  expect(typeof staged.token).toBe("string");
  expect(JSON.stringify(staged)).not.toContain(dir); // the browser never sees a server path
  expect(existsSync(join(dir, "inbox", "shot.png"))).toBe(true);
  expect(a.ledger.conversation(0, 50).length).toBe(rowsBefore); // staging sent nothing

  await post("/msg", { text: "look at this", attachments: [staged.token] });
  const users = a.ledger.conversation(0, 50).filter((m) => m.role === "user").map((m) => m.content);
  expect(users.at(-1)).toBe(withAttachments("look at this", [{ name: "shot.png", path: join(dir, "inbox", "shot.png") }]));
});

test("POST /msg with files and no text still sends; /upload/discard deletes a staged file", async () => {
  const dir = scratch();
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (path: string, body: unknown) =>
    a.instance.fetch(new Request(`http://neo.test${path}`, { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  await post("/msg", { text: `/open ${dir} do it` });
  await opened(a);
  const stage = async (name: string) => {
    const fd = new FormData();
    fd.append("file", new File([new Uint8Array([1])], name));
    return ((await (await a.instance.fetch(new Request("http://neo.test/upload", { method: "POST", headers: { cookie, "x-neo-csrf": csrfOf(a.sessions, cookie) }, body: fd }))).json()) as { token: string }).token;
  };
  const keep = await stage("keep.txt");
  const drop = await stage("drop.txt");
  expect(await (await post("/upload/discard", { token: drop })).json()).toEqual({ ok: true });
  expect(existsSync(join(dir, "inbox", "drop.txt"))).toBe(false);
  expect(await (await post("/upload/discard", { token: drop })).json()).toEqual({ ok: false });
  // A send naming a gone file is refused whole (409), so the composer keeps its text and chips.
  const rows = a.ledger.conversation(0, 50).length;
  const refused = await post("/msg", { text: "   ", attachments: [keep, drop] });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ ok: false, error: "expired" });
  expect(a.ledger.conversation(0, 50).length).toBe(rows);
  const command = await post("/msg", { text: "/list", attachments: [keep] });
  expect(await command.json()).toEqual({ ok: false, error: "command" });
  expect((await post("/msg", { text: "   ", attachments: [keep, 7] })).status).toBe(200);
  const users = a.ledger.conversation(0, 50).filter((m) => m.role === "user").map((m) => m.content);
  expect(users.at(-1)).toBe(withAttachments("", [{ name: "keep.txt", path: join(dir, "inbox", "keep.txt") }]));
});

test("POST /upload with no active project is refused (409)", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array([1])], "a.txt"));
  const res = await a.instance.fetch(new Request("http://neo.test/upload", { method: "POST", headers: { cookie, "x-neo-csrf": csrfOf(a.sessions, cookie) }, body: fd }));
  expect(res.status).toBe(409);
});

// ADR-0027: the Queue tab's Retry re-runs a failed todo through the shared /todo command.
test("POST /api/todo accepts retry; an unknown action is a 400", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/todo", { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  const r = await post({ action: "retry", id: 999 });
  expect(r.status).toBe(200);
  expect(((await r.json()) as { text: string }).text).not.toContain("required");
  expect((await post({ action: "explode", id: 1 })).status).toBe(400);
  // The Queue tab's "Clear waiting" sends clear + project to the same /todo command.
  expect((await post({ action: "clear", project: "nowhere" })).status).toBe(200); // not the 400 an unknown action gets
  expect((await post({ action: "clear" })).status).toBe(400); // a project is required
});

// ADR-0038: the operator closes a thread from the console — behind the admin session.
test("POST /api/thread/close closes the thread; no session 401, a bad id 400, an unknown thread 404", async () => {
  const a = app({ traced: true });
  const root = a.trace!.inbound({ chatId: 7, text: "build it", surface: "web" });
  const d = a.ledger.openDecision({ kind: "decision", question: "Which bank?", cause: root }, 500);
  a.trace!.refreshThread(root.threadId);
  const req = (body: unknown, cookie?: string) =>
    a.instance.fetch(new Request("http://neo.test/api/thread/close", { method: "POST", headers: cookie ? a.h(cookie) : { "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await req({ id: root.threadId })).status).toBe(401);
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  expect((await req({ id: "x" }, cookie)).status).toBe(400);
  expect((await req({ id: 987654 }, cookie)).status).toBe(404);
  const ok = await req({ id: root.threadId }, cookie);
  expect(await ok.json()).toEqual({ ok: true, closed: true, decisions: 1, todosCancelled: [], stillActive: [] });
  expect(a.ledger.threadById(root.threadId)).toMatchObject({ state: "done", closedByOperator: true });
  expect(a.ledger.decisionById(d)).toMatchObject({ status: "dismissed", answer: "thread closed by the operator" });
});

// ── Markdown file links (ADR-0046) ──────────────────────────────────────────────────────────────
function mdApp() {
  const a = app();
  const base = realpathSync(scratch());
  const root = join(base, "work");
  mkdirSync(join(root, "learning", "notes"), { recursive: true });
  writeFileSync(join(root, "learning", "notes", "how-neo-works.md"), "# How Neo works\n");
  writeFileSync(join(root, "learning", "notes", "big.md"), "x".repeat(64));
  writeFileSync(join(root, "learning", ".env"), "dotenv fixture\n");
  writeFileSync(join(base, "outside.md"), "outside\n");
  symlinkSync(join(base, "outside.md"), join(root, "learning", "escape.md"));
  a.cfg.mdFiles = { roots: [root], maxBytes: 32, viewMaxBytes: 32 };
  const get = (path: string, cookie?: string) =>
    a.instance.fetch(new Request(`http://neo.test/md-file?path=${encodeURIComponent(path)}`, cookie ? { headers: { cookie } } : {}));
  return { a, root, base, get };
}

test("GET /md-file serves an allowed .md file as an attachment with safe headers, and logs it", async () => {
  const { a, root, get } = mdApp();
  a.cfg.mdFiles!.maxBytes = 1024;
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const p = join(root, "learning", "notes", "how-neo-works.md");
  const res = await get(p, cookie);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("# How Neo works\n");
  expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  expect(res.headers.get("content-disposition")).toBe(`attachment; filename="how-neo-works.md"; filename*=UTF-8''how-neo-works.md`);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const [ev] = a.ledger.listEvents({ kind: "md_file" });
  expect(ev?.data).toMatchObject({ path: p, real: p, status: 200, uid: 555 });
  expect(typeof ev?.data?.session).toBe("string");
  expect(JSON.stringify(ev?.data)).not.toContain(decodeURIComponent(cookie.split("=")[1]!));
});

test("GET /md-file without a session is 401, reads nothing and logs nothing", async () => {
  const { a, root, get } = mdApp();
  const res = await get(join(root, "learning", "notes", "how-neo-works.md"));
  expect(res.status).toBe(401);
  expect(a.ledger.listEvents({ kind: "md_file" })).toHaveLength(0);
});

test("GET /md-file refuses outside a root, a symlink escape, .env, non-.md, a missing file and a too-large file", async () => {
  const { a, root, base, get } = mdApp();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const status = async (p: string) => (await get(p, cookie)).status;
  expect(await status(join(base, "outside.md"))).toBe(403);
  expect(await status(join(root, "learning", "escape.md"))).toBe(403);
  expect(await status(join(root, "learning", ".env"))).toBe(403);
  expect(await status(join(root, "learning", "notes", "x.txt"))).toBe(403);
  expect(await status(join(root, "learning", "notes", "missing.md"))).toBe(404);
  expect(await status(join(root, "learning", "notes", "big.md"))).toBe(413);
  expect(await status(`${root}/learning/notes/../notes/how-neo-works.md`)).toBe(400);
  const bare = await a.instance.fetch(new Request("http://neo.test/md-file", { headers: { cookie } }));
  expect(bare.status).toBe(400);
  // A refusal never carries the file and is logged with its status.
  const evs = a.ledger.listEvents({ kind: "md_file", limit: 20 });
  expect(evs.map((e) => e.data?.status).sort()).toEqual([400, 400, 403, 403, 403, 403, 404, 413]);
});

test("a non-ASCII .md name gets an ASCII filename and an RFC 5987 filename*", async () => {
  const { a, root, get } = mdApp();
  const p = join(root, "learning", "notes", "ملاحظات \"x\".md");
  writeFileSync(p, "ar\n");
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const res = await get(p, cookie);
  expect(res.status).toBe(200);
  const cd = res.headers.get("content-disposition") ?? "";
  expect(cd).toStartWith('attachment; filename="');
  expect(cd).toContain(`filename*=UTF-8''${encodeURIComponent("ملاحظات \"x\".md")}`);
  expect(cd.split(";")[1]).not.toMatch(/[^\x20-\x7e]/);
  expect(cd.split(";")[1]).toBe(` filename="${"_".repeat(9)}x_.md"`);
});

// ADR-0058: the console's "Running now" strip — the state carries the running calls, and the admin
// session can stop or background one.
test("the state carries running tool calls; a tool card action acts through the seam (admin only)", async () => {
  const a = app();
  const s = a.registry.add({ id: "w", source: "neo", folder: "/home/eticket-v3", task: "t", chatId: 1, createdAt: 0 }, 0);
  const calls: string[] = [];
  a.registry.attachControl(s.id, {
    followUp: () => {},
    interrupt: async () => {},
    tools: { provider: "claude", running: () => [{ toolUseId: "toolu_A", tool: "Bash", summary: "git push origin dev", since: 500 }], background: async (id: string) => (calls.push(`bg ${id}`), { ok: true }), stop: async () => ({ ok: true }) },
  } as never);
  const post = (path: string, body: unknown, cookie?: string) =>
    a.instance.fetch(new Request(`http://neo.test${path}`, { method: "POST", headers: cookie ? a.h(cookie) : { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const bg = { kind: "tool", sessionId: s.id, toolUseId: "toolu_A", action: "background" };
  expect((await post("/api/card-action", bg)).status).toBe(401); // no session
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const state = await (await a.instance.fetch(new Request("http://neo.test/api/state", { headers: { cookie } }))).json();
  expect(state.running).toEqual([{ session: s.id, name: "eticket-v3", project: "eticket-v3", toolUseId: "toolu_A", tool: "Bash", summary: "git push origin dev", since: 500, provider: "claude" }]);
  expect((await post("/api/card-action", { kind: "tool", sessionId: s.id, action: "background" }, cookie)).status).toBe(400); // toolUseId required
  expect((await post("/api/card-action", { ...bg, action: "explode" }, cookie)).status).toBe(400);
  const r = await (await post("/api/card-action", bg, cookie)).json();
  expect(r).toMatchObject({ ok: true, outcome: "applied" });
  expect(calls).toEqual(["bg toolu_A"]);
  expect(a.ledger.listEvents({ kind: "tool_control" })[0]!.data).toMatchObject({ by: "operator:web" });
});

// ADR-0065: the "Pinned — needs you" strip, pins and the todo detail on the web console.
test("GET /api/needs-you lists what needs the operator; POST /api/pin pins and refuses a closed item; bad bodies are 400", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const get = (path: string) => a.instance.fetch(new Request(`http://neo.test${path}`, { headers: { cookie } }));
  const pin = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/pin", { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  expect((await a.instance.fetch(new Request("http://neo.test/api/needs-you"))).status).toBe(401);
  const [failed] = reconcile(a.ledger, "engine", "gold", [{ project: "gold", folder: "/home/gold", source: "engine", kind: "thread_failed", key: "t1", title: "run failed", severity: "normal" }], 100).opened;
  const [pr] = reconcile(a.ledger, "github", "gold", [{ project: "gold", folder: "/home/gold", source: "github", kind: "pr_open", key: "31", title: "PR #31: refunds", severity: "normal" }], 100).opened;
  const list = await get("/api/needs-you");
  expect(list.headers.get("cache-control")).toContain("no-store");
  expect(((await list.json()) as { items: Array<{ ref: string }> }).items.map((i) => i.ref)).toEqual([`att:${failed}`]);
  expect(await (await pin({ ref: `att:${pr}`, state: "pinned" })).json()).toMatchObject({ ok: true });
  expect(((await (await get("/api/needs-you")).json()) as { items: Array<{ ref: string; pinned: boolean }> }).items.map((i) => [i.ref, i.pinned])).toEqual([
    [`att:${failed}`, false],
    [`att:${pr}`, true],
  ]);
  a.ledger.updateAttention(failed!, { resolvedAt: 200 });
  expect(await (await pin({ ref: `att:${failed}`, state: "pinned" })).json()).toMatchObject({ ok: false });
  expect(await (await pin({ ref: `att:${pr}`, state: null })).json()).toMatchObject({ ok: true });
  expect((await pin({ ref: `att:${pr}`, state: "maybe" })).status).toBe(400);
  expect((await pin({ state: "pinned" })).status).toBe(400);
});

test("GET /api/todo/:id is the todo's detail; an unknown or malformed id is a 404", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const get = (path: string) => a.instance.fetch(new Request(`http://neo.test${path}`, { headers: { cookie } }));
  const t = a.ledger.addTodo({ project: "gold", folder: "/home/gold", brief: "Fix the wallet refund", workClass: "interactive", createdBy: "operator" }, 100);
  const r = await get(`/api/todo/${t.id}`);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(await r.json()).toMatchObject({ id: t.id, project: "gold", brief: "Fix the wallet refund", status: "queued", actions: ["cancel"] });
  expect((await get("/api/todo/99999")).status).toBe(404);
  expect((await get("/api/todo/abc")).status).toBe(404);
  expect((await a.instance.fetch(new Request(`http://neo.test/api/todo/${t.id}`))).status).toBe(401);
});

// ── A pin's Open lands on the item; a plan can be read before it is approved (ADR-0071) ─────────
test("GET /md-file?view=html renders the plan with the console's safe renderer, under the same checks and audit", async () => {
  const { a, root, base, get } = mdApp();
  a.cfg.mdFiles!.maxBytes = 1024;
  a.cfg.mdFiles!.viewMaxBytes = 1024;
  const p = join(root, "learning", "notes", "plan.md");
  writeFileSync(p, "# Plan\n\n- step one\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n");
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const view = (path: string, c?: string) => a.instance.fetch(new Request(`http://neo.test/md-file?view=html&path=${encodeURIComponent(path)}`, c ? { headers: { cookie: c } } : {}));
  const res = await view(p, cookie);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = (await res.json()) as { name: string; html: string };
  expect(body.name).toBe("plan.md");
  expect(body.html).toContain(`class="mh"`); // the feed renderer's heading
  expect(body.html).toContain("step one");
  expect(body.html).not.toContain("<script>"); // raw HTML is text
  expect(body.html).toContain("&lt;script&gt;");
  expect(body.html).not.toContain("javascript:");
  // The same refusals, with the same status, as the download.
  for (const [path, status] of [[join(base, "outside.md"), 403], [join(root, "learning", "escape.md"), 403], [join(root, "learning", ".env"), 403], [`${root}/learning/notes/../notes/plan.md`, 400], [join(root, "learning", "notes", "missing.md"), 404]] as const) {
    expect((await view(path, cookie)).status).toBe(status);
  }
  expect((await view(p)).status).toBe(401);
  const evs = a.ledger.listEvents({ kind: "md_file", limit: 20 });
  expect(evs.some((e) => e.data?.view === true && e.data?.status === 200)).toBe(true);
});

test("a plan card preview and download serve only the current version's exact document", async () => {
  const { a, root, get } = mdApp();
  const folder = join(root, "learning");
  const path = "notes/plan.md";
  const file = join(folder, path);
  const content = "# Wire review\n\n- [ ] Verify.\n";
  writeFileSync(file, content);
  a.cfg.mdFiles!.maxBytes = 1024;
  a.cfg.mdFiles!.viewMaxBytes = 1024;
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const decisionId = a.ledger.openDecision({ kind: "decision", project: "learning", folder, question: "Review plan" });
  const plan = a.ledger.upsertPlan({ project: "learning", folder, path, title: "Wire review",
    sha256: reviewHash(content), exactSha256: exactPlanHash(content), source: "neo",
    status: "sent", gate: "approval", stepsTotal: 1, stepsDone: 0, version: 2, decisionId });
  recordPlanReview(a.ledger, plan, content);
  const attached = (version: number, view = false, filePath = file) => {
    const url = `http://neo.test/md-file?path=${encodeURIComponent(filePath)}&plan=${plan.id}&version=${version}${view ? "&view=html" : ""}`;
    return a.instance.fetch(new Request(url, { headers: { cookie } }));
  };
  expect(await (await attached(2)).text()).toBe(content);
  expect(await (await attached(2, true)).json()).toMatchObject({ html: expect.stringContaining("Wire review") });
  expect((await attached(1, true)).status).toBe(409);
  const detail = await a.instance.fetch(new Request(`http://neo.test/api/item?ref=dec:${decisionId}`, { headers: { cookie } }));
  expect(await detail.json()).toMatchObject({ type: "plan", plan: { id: plan.id, version: 2, exactPreview: true } });
  const other = join(folder, "notes/copy.md");
  writeFileSync(other, content);
  expect((await attached(2, false, other)).status).toBe(409);
  // Progress ticks leave the review hash unchanged. The card still names its previous exact bytes.
  const changed = content.replace("[ ]", "[x]");
  writeFileSync(file, changed);
  expect((await attached(2, true)).status).toBe(409);
  expect((await attached(2)).status).toBe(409);
  expect(await (await get(file, cookie)).text()).toBe(changed);
});

test("GET /api/item returns the item a pin names; a bad ref is 400 and a gone one 404; no session is 401", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const dec = a.ledger.openDecision({ kind: "decision", question: "Which bank?", options: ["Qi", "Zain"], folder: "/home/q", project: "q" }, 1);
  const get = (ref: string, c: string | undefined = cookie) => a.instance.fetch(new Request(`http://neo.test/api/item?ref=${encodeURIComponent(ref)}`, c ? { headers: { cookie: c } } : {}));
  const res = await get(`dec:${dec}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ type: "decision", decision: { id: dec, question: "Which bank?", options: ["Qi", "Zain"], answerable: true } });
  expect((await get("x:../../etc")).status).toBe(400);
  expect((await get("att:999")).status).toBe(404);
  expect((await get(`dec:${dec}`, "")).status).toBe(401);
});

test("POST /api/card-action answers an open decision through the shared path; refusals are explained", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (body: unknown, c: string | undefined = cookie) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: c ? a.h(c) : { "content-type": "application/json" }, body: JSON.stringify(decisionBody(body as never)) }));
  const dec = a.ledger.openDecision({ kind: "decision", question: "Should I write a plan?", folder: scratch(), project: "neo", orderId: "o1" }, 1);
  expect((await post({ id: dec, answer: "yes" }, "")).status).toBe(401);
  expect((await post({ id: dec })).status).toBe(400);
  expect(await (await post({ id: dec, answer: "   " })).json()).toMatchObject({ ok: false });
  expect(await (await post({ id: dec, answer: "x".repeat(5000) })).json()).toMatchObject({ ok: false });
  expect(a.ledger.decisionById(dec)!.status).toBe("open");
  const ok = await post({ id: dec, answer: "  yes, write it  " });
  expect(await ok.json()).toMatchObject({ ok: true });
  expect(a.ledger.decisionById(dec)).toMatchObject({ status: "answered", answer: "yes, write it" });
  expect(await (await post({ id: dec, answer: "again" })).json()).toMatchObject({ ok: false, outcome: "already", answer: { text: "yes, write it", via: "web" } });
  expect(await (await post({ id: "nope", answer: "x" })).json()).toMatchObject({ ok: false });
  // A plan card follows its plan (ADR-0102): a typed text is the plan's change request.
  const card = a.ledger.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p" }, 2);
  a.ledger.upsertPlan({ project: "p", folder: "/home/p", path: "docs/p.md", title: "P", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: card } as never);
  expect(await (await post({ id: card, answer: "ok" })).json()).toMatchObject({ ok: true });
  expect(a.ledger.decisionById(card)).toMatchObject({ status: "answered", answer: "ok", answeredVia: "web" });
  // An alert is acknowledged: dismissed, no worker resumed; it is never answered with text.
  const alert = a.ledger.openDecision({ kind: "alert", question: "Disk 95% full", orderId: "o2" }, 3);
  expect(await (await post({ id: alert, answer: "ok" })).json()).toMatchObject({ ok: false });
  expect(await (await post({ id: alert, acknowledge: true })).json()).toMatchObject({ ok: true });
  expect(a.ledger.decisionById(alert)!.status).toBe("dismissed");
  // A governor approval (no order) is released only by its card's Allow/Deny: refused here, left open.
  const approval = a.ledger.openDecision({ kind: "decision", question: "risky shell command: git push" }, 4);
  expect(await (await post({ id: approval, answer: "allow" })).json()).toMatchObject({ ok: false });
  expect(a.ledger.decisionById(approval)!.status).toBe("open");
});

test("POST /api/card-action takes picks for a structured card: complete picks become the answer text", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body: JSON.stringify(decisionBody(body as never)) }));
  const spec = { questions: [{ question: "Which providers?", header: "Providers", options: ["Qi", "Zain", "Asia"], multiSelect: true }, { question: "When?", header: "When", options: ["Now", "Later"] }] };
  const dec = a.ledger.openDecision({ kind: "decision", question: "Refunds", spec, folder: scratch(), project: "eticket-v3", orderId: "o1" } as never, 1);
  expect(await (await post({ id: dec, picks: [[0, 2]] })).json()).toMatchObject({ ok: false }); // the second question is unanswered
  expect(await (await post({ id: dec, picks: [[0, 9], [1]] })).json()).toMatchObject({ ok: false }); // out of range
  expect((await post({ id: dec, picks: "x" })).status).toBe(400);
  expect(await (await post({ id: dec, picks: [[0, 2], [1]] })).json()).toMatchObject({ ok: true });
  expect(a.ledger.decisionById(dec)).toMatchObject({ status: "answered", answer: "Providers: Qi, Asia | When: Later" });
});

// Design review (2026-10-30): a state-changing request from another site — including a sibling subdomain on
// this host — is refused, whatever the cookie; the console's own fetches are same-origin.
test("a non-GET request whose Sec-Fetch-Site is not same-origin is refused (403) before any route runs", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const dec = a.ledger.openDecision({ kind: "decision", question: "Q?", folder: scratch(), project: "neo", orderId: "o1" }, 1);
  const post = (site?: string) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie, site ? { "sec-fetch-site": site } : {}), body: JSON.stringify(decisionBody({ id: dec, answer: "yes" })) }));
  expect((await post("cross-site")).status).toBe(403);
  expect((await post("same-site")).status).toBe(403);
  expect(a.ledger.decisionById(dec)!.status).toBe("open");
  expect((await post("same-origin")).status).toBe(200);
  expect(a.ledger.decisionById(dec)!.status).toBe("answered");
  // A GET (the md download link, a page load) is not affected.
  expect((await a.instance.fetch(new Request("http://neo.test/api/needs-you", { headers: { cookie, "sec-fetch-site": "cross-site" } }))).status).toBe(200);
});


// Final review (2026-10-30): rendering runs on the engine's one thread, so it has its own, smaller cap, and only
// the console itself may ask for it.
test("GET /md-file?view=html: a file over the render cap is 413 (download it instead); a cross-site request is 403", async () => {
  const { a, root, get } = mdApp();
  a.cfg.mdFiles!.maxBytes = 4096;
  a.cfg.mdFiles!.viewMaxBytes = 100;
  const p = join(root, "learning", "notes", "long.md");
  writeFileSync(p, "word ".repeat(100));
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const view = (site?: string) => a.instance.fetch(new Request(`http://neo.test/md-file?view=html&path=${encodeURIComponent(p)}`, { headers: { cookie, ...(site ? { "sec-fetch-site": site } : {}) } }));
  const limited = await view();
  expect(limited.status).toBe(413);
  expect(limited.headers.get("x-neo-md-download")).toBe("available");
  a.cfg.mdFiles!.maxBytes = 200;
  const oversized = await view();
  expect(oversized.status).toBe(413);
  expect(oversized.headers.has("x-neo-md-download")).toBe(false);
  a.cfg.mdFiles!.maxBytes = 4096;
  expect((await get(p, cookie)).status).toBe(200); // the download still works
  a.cfg.mdFiles!.viewMaxBytes = 4096;
  expect((await view("cross-site")).status).toBe(403);
  expect((await view("same-site")).status).toBe(403);
  expect((await view("same-origin")).status).toBe(200);
  expect((await view()).status).toBe(200);
  const hidden = await a.instance.fetch(new Request(`http://neo.test/md-file?view=html&path=${encodeURIComponent(join(root, "learning", ".env"))}`, { headers: { cookie } }));
  expect(hidden.status).toBe(403);
});

test("POST /api/card-action: picks are validated (single-select one pick, no duplicates, integers, bounded) and an answer resumes the project", async () => {
  const a = app({ start: fakeStart() });
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (body: unknown) =>
    a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body: JSON.stringify(decisionBody(body as never)) }));
  const spec = { questions: [{ question: "Which providers?", header: "Providers", options: ["Qi", "Zain", "Asia"], multiSelect: true }, { question: "When?", header: "When", options: ["Now", "Later"] }] };
  const folder = scratch();
  const dec = a.ledger.openDecision({ kind: "decision", question: "Refunds", spec, folder, project: "eticket-v3", orderId: "o1" } as never, 1);
  expect(await (await post({ id: dec, picks: [[0], [0, 1]] })).json()).toMatchObject({ ok: false }); // single-select, two picks
  expect(await (await post({ id: dec, picks: [[0, 0], [1]] })).json()).toMatchObject({ ok: false }); // a duplicate pick
  expect(await (await post({ id: dec, picks: [[0.5], [1]] })).json()).toMatchObject({ ok: false }); // not an integer
  expect((await post({ id: dec, picks: Array.from({ length: 30 }, () => [0]) })).status).toBe(400); // over the bound
  expect(a.ledger.decisionById(dec)!.status).toBe("open");
  expect(await (await post({ id: dec, picks: [[2, 0], [0]] })).json()).toMatchObject({ ok: true, outcome: "applied", code: "resuming" });
  expect(a.ledger.decisionById(dec)!.answer).toBe("Providers: Asia, Qi | When: Now");
  // The resumed project runs: a session was started in its folder.
  await Bun.sleep(20);
  expect(a.registry.list().some((s) => s.order.folder === folder)).toBe(true);
});


test("the inbox explains that customer drafting is unavailable on Codex", async () => {
  const inbox = openInbox(":memory:");
  const item = inbox.record({ from: "a@x.com", subject: "Question", text: "Hello" });
  const a = app({ inbox }); a.cfg.providers.ownWork = "codex";
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const response = await a.instance.fetch(new Request("http://neo.test/api/card-action", { method: "POST", headers: a.h(cookie), body: JSON.stringify({ kind: "inbox", id: item.id, action: "draft" }) }));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, detail: expect.stringContaining("zero-tool") });
  expect(inbox.get(item.id)?.status).toBe("new");
});

// --- WCCA W2 T28: POST /api/loop/observe ---
test("T28: POST /api/loop/observe is admin-gated and flips the observe override", async () => {
  const a = app({ start: fakeStart() });
  const denied = await a.instance.fetch(new Request("http://neo.test/api/loop/observe", { method: "POST", body: JSON.stringify({ name: "tidy", on: false }) }));
  expect(denied.status).toBe(401);
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const post = (path: string, body: unknown) =>
    a.instance.fetch(new Request(`http://neo.test${path}`, { method: "POST", headers: a.h(cookie), body: JSON.stringify(body) }));
  await post("/api/loop/create", { name: "tidy", summary: "t", folder: "/home/neo", prompt: "p", goalKind: "command", goalCommand: "true", triggerKind: "manual", maxIterations: 1 });
  expect(await (await post("/api/loop/observe", { name: "tidy", on: false })).json()).toMatchObject({ ok: true });
  expect(a.ledger.getObserve("tidy")).toBe(false);
  expect(await (await post("/api/loop/observe", { name: "nope", on: false })).json()).toMatchObject({ ok: false });
  expect((await post("/api/loop/observe", { on: false })).status).toBe(400);
});

test("Usage reserve is authenticated, bounded, live and durable", async () => {
  const a = app();
  const cookie = cookieFrom(await a.instance.fetch(new Request(loginUrl(555))));
  const save = (percent: unknown, headers: HeadersInit = a.h(cookie)) =>
    a.instance.fetch(new Request("http://neo.test/api/usage/reserve", {
      method: "POST", headers, body: JSON.stringify({ percent }),
    }));
  const state = async () => (await a.instance.fetch(new Request("http://neo.test/api/state", { headers: { cookie } }))).json() as Promise<{ reservePercent: number }>;
  expect((await state()).reservePercent).toBe(20);
  expect((await save(35, {})).status).toBe(401);
  expect((await save(35, { cookie, "content-type": "application/json" })).status).toBe(403);
  for (const bad of [0, 100, -1, 1.5, "25", null, undefined]) expect((await save(bad)).status).toBe(400);
  expect(a.cfg.subscriptionInteractiveReservePct).toBe(0.2);
  for (const percent of [1, 99, 35]) {
    expect((await save(percent)).status).toBe(200);
    expect(a.cfg.subscriptionInteractiveReservePct).toBe(percent / 100);
    expect((await state()).reservePercent).toBe(percent);
  }
  const fresh = cfg();
  const { restoreInteractiveReserve } = await import("../src/engine/interactive-reserve");
  restoreInteractiveReserve(fresh, a.ledger);
  expect(fresh.subscriptionInteractiveReservePct).toBe(0.35);
  a.ledger.setMeta = () => { throw new Error("storage unavailable"); };
  expect((await save(10)).status).toBe(503);
  expect(a.cfg.subscriptionInteractiveReservePct).toBe(0.35);
});

// The console speaks Arabic and English from standard catalogues (engineering baseline, AC3.5):
// src/frontends/web/locales/{en,ar}/console.json through i18next, no literal user-facing strings in
// the client or the page shell, RTL for Arabic with refs and numbers as attached LTR runs.
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { createHash, createHmac } from "node:crypto";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { consolePage, createWebApp, loginPage } from "../src/frontends/web";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { createSessionStore } from "../src/engine/web-session";
import { openTrustStore } from "../src/engine/trust";
import { DEFAULT_SIZES_CFG, ORDER_SIZES } from "../src/engine/order-size";
import { SIZE_UP_KINDS } from "../src/frontends/web/todo-size";
import { stopLabel } from "../src/frontends/web/stop-label";

const WEB = join(import.meta.dir, "../src/frontends/web");
const APP = readFileSync(join(WEB, "app.ts"), "utf8");
const SHELL = readFileSync(join(WEB, "index.html"), "utf8");
const LOGIN = readFileSync(join(WEB, "login.html"), "utf8");
const OFFLINE = readFileSync(join(WEB, "offline.html"), "utf8");

/** Every leaf key of a catalogue as a dotted path, with its text. */
function leaves(o: Record<string, unknown>, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") for (const [kk, vv] of leaves(v as Record<string, unknown>, key)) out.set(kk, vv);
    else out.set(key, String(v));
  }
  return out;
}
const EN = leaves(en);
const AR = leaves(ar);
const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

test("deploy approval without a start deadline has English and Arabic catalogue wording", () => {
  const english = createConsoleI18n("en");
  const arabic = createConsoleI18n("ar");
  expect(english.t("deploy.card.noStartDeadline")).toBe("Approval has no automatic start deadline.");
  expect(arabic.t("deploy.card.noStartDeadline")).toBe("ليس للموافقة مهلة تلقائية لبدء النشر.");
  expect(english.t("deploy.card.approved", { id: 42 })).toBe("Deploy #42 is approved.");
  expect(arabic.t("deploy.card.approved", { id: 42 })).toBe("تمت الموافقة على النشر #42.");
  expect(english.t("deploy.card.approvedStartBy", { minutes: 30 })).toBe("It starts within 30 min or it expires.");
  expect(arabic.t("deploy.card.approvedStartBy", { minutes: 30 })).toBe("يبدأ خلال 30 دقيقة وإلا تنتهي مهلته.");
});

test("catalogue parity: every key in en is in ar and the reverse, none empty, same placeholders", () => {
  expect([...AR.keys()].sort()).toEqual([...EN.keys()].sort());
  for (const [k, v] of EN) {
    expect(v.trim().length, k).toBeGreaterThan(0);
    expect(AR.get(k)!.trim().length, k).toBeGreaterThan(0);
    expect(placeholders(AR.get(k)!), k).toEqual(placeholders(v));
  }
});

test("every key the module and the page shell use exists in the catalogue", () => {
  const used = new Set<string>();
  for (const m of APP.matchAll(/\btx?\("([a-zA-Z0-9.-]+)"/g)) used.add(m[1]!);
  for (const m of SHELL.matchAll(/data-i18n(?:-placeholder|-title|-aria)?="([a-zA-Z0-9.-]+)"/g)) used.add(m[1]!);
  expect(used.size).toBeGreaterThan(60);
  for (const k of used) expect(EN.has(k), k).toBe(true);
  // Keys built from data (`threads.state.${...}`) are covered by their families existing in full.
  for (const s of ["open", "waiting", "done", "failed"]) expect(EN.has(`threads.state.${s}`)).toBe(true);
  for (const s of ["new", "with-agent", "drafted", "replied"]) expect(EN.has(`inbox.status.${s}`)).toBe(true);
  for (const s of ["handoff", "clear", "deferred", "resumed", "fresh"]) expect(EN.has(`recent.verdict.${s}`)).toBe(true);
  for (const s of ["draft", "sent", "approved", "executing", "done", "abandoned"]) expect(EN.has(`threads.planStatus.${s}`)).toBe(true);
  // ADR-0072: the size families, keyed by the engine's own sizes, setters, move kinds and default rules.
  for (const s of ORDER_SIZES) expect(EN.has(`queue.size.${s}`), s).toBe(true);
  for (const s of ["operator", "company", "engine"]) expect(EN.has(`todoDetail.sizeBy.${s}`), s).toBe(true);
  for (const s of SIZE_UP_KINDS) expect(EN.has(`todoDetail.sizeUp.${s}`), s).toBe(true);
  expect(EN.has("todoDetail.sizeUp.late")).toBe(true);
  for (const r of DEFAULT_SIZES_CFG.guard.rules) expect(EN.has(`todoDetail.area.${r.name}`), r.name).toBe(true);
});

/** Text that a person reads: a letter (Latin or Arabic) outside markup. */
const LETTER = /[A-Za-z؀-ۿ]{2,}/;

/** Every string and template literal in app.ts (the TypeScript parser, so comments and regexes never
 *  read as strings), with the code around it. Template slots `${…}` are not part of the text. */
function literals(src: string): Array<{ text: string; node: ts.Node }> {
  const sf = ts.createSourceFile("app.ts", src, ts.ScriptTarget.Latest, true);
  const out: Array<{ text: string; node: ts.Node }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push({ text: n.text, node: n });
    else if (ts.isTemplateExpression(n)) out.push({ text: [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join("\u0000"), node: n });
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The literal user-facing strings in a client source. */
function literalText(src: string): string[] {
  const offenders: string[] = [];
  for (const { text, node } of literals(src)) {
    // A text node inside markup: `>Some words<`.
    for (const m of text.matchAll(/>([^<>\u0000]*)</g)) if (LETTER.test(m[1]!)) offenders.push(text);
    // A plain-text sink fed a literal: el.textContent / title / placeholder = "…", alert("…"), confirm("…").
    const p = node.parent;
    const sink =
      (ts.isBinaryExpression(p) && p.right === node && ts.isPropertyAccessExpression(p.left) && ["textContent", "title", "placeholder"].includes(p.left.name.text)) ||
      (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && ["alert", "confirm"].includes(p.expression.text));
    if (sink && LETTER.test(text)) offenders.push(text);
  }
  return offenders;
}

test("no literal user-facing strings in the client modules: text nodes and dialog/label text come from t()", () => {
  expect(literalText(APP)).toEqual([]);
  expect(literalText(readFileSync(join(WEB, "history.ts"), "utf8"))).toEqual([]); // the History tab (ADR-0067)
  expect(literalText(readFileSync(join(WEB, "card-ui.ts"), "utf8"))).toEqual([]); // the card buttons (ADR-0102)
  // The check itself catches each kind (and ignores comments, regexes and code-only strings).
  const bad = `// it's fine\nconst r = /[&<>"]/g;\nel.textContent = "Hello there";\nalert("Send failed.");\nh += '<div class="x">Nothing yet</div>';\nh += \`<b>\${t("k")}</b>\`;\nb.className = "chip ok";`;
  expect(literalText(bad)).toEqual(["Hello there", "Send failed.", '<div class="x">Nothing yet</div>']);
});

test("no literal user-facing text in the page shells, apart from the brand", () => {
  for (const html of [SHELL, LOGIN, OFFLINE]) {
    const body = html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, "");
    const text = [...body.matchAll(/>([^<>]+)</g)].map((m) => m[1]!.trim()).filter((s) => LETTER.test(s) && !/^%[A-Z_]+%$/.test(s));
    expect(text).toEqual(["neo"]); // the Core wordmark's accessible name (ADR-0056)
    expect(/\splaceholder="[^"%]/.test(body)).toBe(false);
  }
});

test("Arabic pages are right-to-left; English pages left-to-right", () => {
  expect(consolePage({ lang: "ar" })).toContain('<html lang="ar" dir="rtl"');
  expect(consolePage({ lang: "en" })).toContain('<html lang="en" dir="ltr"');
  expect(loginPage("neo_bot", "ar")).toContain('<html lang="ar" dir="rtl">');
  expect(loginPage("neo_bot", "ar")).toContain(createConsoleI18n("ar").t("login.sub"));
});

test("refs, paths, ids and times render as isolated LTR runs (<bdi dir=\"ltr\">)", () => {
  expect(APP).toMatch(/function ltr\(s: unknown\): string \{\n\s+return `<bdi dir="ltr" class="ref">\$\{esc\(s\)\}<\/bdi>`;/);
  for (const use of ["ltr(r.ref)", "ltr(th.ref)", "ltr(p.folder)", "ltr(stamp(m.at))", 'ltr("#" + x.id)', "ltr(resumeAt(x.limitResumesAt))"]) expect(APP).toContain(use);
  // Dates and times keep Latin digits, like every other number on the page.
  expect(APP).toContain("-u-nu-latn");
});

async function signedInConsole() {
  const TOKEN = "123456:TESTTOKEN";
  const login = (): string => {
    const data: Record<string, string> = { id: "555", auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update(dcs).digest("hex");
    return `http://neo.test/auth/telegram?${new URLSearchParams(data).toString()}`;
  };
  const app = (consoleLang: "en" | "ar") =>
    createWebApp({
      engine: { cfg: { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-i18n-"))), telegramToken: TOKEN, consoleLang }, ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
      botToken: TOKEN,
      botUsername: "neo_bot",
      sessions: createSessionStore({ secret: "s", ttlSec: 100000 }),
      admin: openAdminStore(":memory:"),
      now: () => 1000,
    });
  const a = app("ar");
  const cookie = (await a.fetch(new Request(login()))).headers.get("set-cookie")!.split(";")[0]!;
  const page = (c: string) => a.fetch(new Request("http://neo.test/", { headers: { cookie: c } })).then((r) => r.text());
  return { a, cookie, page };
}

test("the language: the operator's cookie wins, else config consoleLang; /app.js is served behind the session", async () => {
  const { a, cookie, page } = await signedInConsole();
  expect(await page(cookie)).toContain('dir="rtl"');
  expect(await page(`${cookie}; neo_lang=en`)).toContain('dir="ltr"');
  expect(await page(`${cookie}; neo_lang=xx`)).toContain('dir="rtl"');
  expect(await (await a.fetch(new Request("http://neo.test/"))).text()).toContain('lang="ar"'); // the login page too
  expect((await a.fetch(new Request("http://neo.test/app.js"))).status).toBe(401);
  const js = await a.fetch(new Request("http://neo.test/app.js", { headers: { cookie } }));
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toContain("javascript");
  expect(loadConfig(mkdtempSync(join(tmpdir(), "neo-i18n-"))).consoleLang).toBe("en");
});

test("the console downloads just its own language, even if another tab changes the cookie", async () => {
  const { a, cookie, page } = await signedInConsole();
  const paths = await Promise.all(["en", "ar"].map(async lang => {
    const html = await page(`${cookie}; neo_lang=${lang}`);
    const path = html.match(/<script type="module" src="(\/app\.js\?v=[0-9a-f]{16})"/)?.[1];
    expect(path).toBeTruthy();
    expect(html).toContain(`rel="modulepreload" href="${path}"`);
    return path!;
  }));
  expect(paths[0]).not.toBe(paths[1]);
  // The URL and bytes belong to one another, regardless of the current cookie.
  const get = (path: string, lang: string) => a.fetch(new Request("http://neo.test" + path, {
    headers: { cookie: `${cookie}; neo_lang=${lang}`, "accept-encoding": "identity" },
  }));
  for (const [i, path] of paths.entries()) {
    const [active, other] = i === 0 ? [en, ar] : [ar, en];
    const res = await get(path, i === 0 ? "ar" : "en");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const js = await res.text();
    expect(path).toBe("/app.js?v=" + createHash("sha256").update(js).digest("hex").slice(0, 16));
    expect(js.includes(active.login.sub)).toBe(true);
    expect(js.includes(other.login.sub)).toBe(false);
    // Check the served module's syntax without evaluating it.
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(js)).not.toThrow();
    expect((await a.fetch(new Request("http://neo.test" + path))).status).toBe(401);
  }
  // An old page's script URL can outlive a restart. The browser cookie may
  // already reflect a second tab's language.
  for (const path of ["/app.js", "/app.js?v=stale"]) {
    const res = await get(path, "en");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    const js = await res.text();
    expect(js.includes(ar.login.sub) && js.includes(en.login.sub)).toBe(true);
  }
});

test("a missing key (an enum value the catalogue lacks) comes back HTML-escaped, never as raw markup", () => {
  const i = createConsoleI18n("en");
  expect(i.t("threads.state.<img src=x onerror=alert(1)>")).toBe("threads.state.&lt;img src=x onerror=alert(1)&gt;");
  expect(i.t("threads.state.open")).toBe("open");
});

test("decision cards render context, numbered options and the recommendation in both views, numbers LTR (ADR-0049)", () => {
  expect(APP).toContain("function decisionCardHtml(spec: Any): string");
  expect(APP).toContain('${d.status === "open" ? decisionCardHtml(d.spec) : ""}'); // thread view
  expect(APP).toContain('${d.ref ? ltr(d.ref) : ""}${decisionCardHtml(d.spec)}'); // project view
  expect(APP).toContain('ltr(i + 1 + ".")');
  expect(APP).toContain('t("decision.recommended")');
});

test("notes: kind `question` and state `answered` are catalogue keys in EN and AR, and the project pane renders them (ADR-0050)", () => {
  for (const key of ["notes.kind.question", "notes.state.answered"]) {
    expect(EN.get(key)).toBeTruthy();
    expect(AR.get(key)).toBeTruthy();
  }
  // Every note kind and state the pane can show has a label in both languages.
  for (const kind of ["finding", "fyi", "request", "question"]) expect(AR.get(`notes.kind.${kind}`)).toBeTruthy();
  for (const state of ["acknowledged", "answered"]) expect(AR.get(`notes.state.${state}`)).toBeTruthy();
  expect(APP).toContain('tx(`notes.kind.${it.noteKind}`)');
  expect(APP).toContain('tx(`notes.state.${it.noteState}`)');
  // The note id stays an LTR run inside the Arabic row.
  expect(APP).toContain('ltr("#" + it.id)');
});

// ADR-0057: the Queue tab's side-lane strings exist in both languages, one per kind.
test("side-lane queue strings are in the AR and EN catalogues, for every kind", async () => {
  const { LANE_KINDS } = await import("../src/engine/lanes");
  for (const lang of ["en", "ar"] as const) {
    const i18n = createConsoleI18n(lang);
    for (const key of ["queue.sideLanes", "queue.sideRunning", "queue.sideWaiting"]) expect(i18n.exists(key), `${lang}:${key}`).toBe(true);
    for (const k of LANE_KINDS) expect(i18n.exists(`queue.kind.${k}`), `${lang}:${k}`).toBe(true);
  }
});

// ADR-0058: the "Running now" strip's strings in both languages.
test("tool-control strip strings are in the AR and EN catalogues", () => {
  for (const lang of ["en", "ar"] as const) {
    const i18n = createConsoleI18n(lang);
    for (const k of ["tools.running", "tools.stop", "tools.background", "tools.confirmStop", "tools.stopTitle", "tools.backgroundTitle"]) expect(i18n.exists(k), `${lang}:${k}`).toBe(true);
  }
});

test("ADR-0061: a chief-of-staff message in a thread is labelled from the catalogues, EN and AR", () => {
  expect(APP).toContain('m.kind === "agent_message" ? tx("threads.agentTo", { project: iso(');
  for (const lang of ["en", "ar"]) {
    const cat = JSON.parse(readFileSync(join(WEB, "locales", lang, "console.json"), "utf8")) as { threads: Record<string, string> };
    expect(cat.threads.agentTo).toContain("{{project}}");
  }
});

test("ADR-0059: an attention item renders from att.* keys, every badge named in EN and AR", () => {
  for (const k of ['tx(`att.kind.${badge}`)', 'tx(`att.why.${badge}`, vars)', 'tx(`att.next.${badge}`)', 'tx("att.showBrief")', "ATT_REFS.has(k) ? ltr(`#${v}`)"]) expect(APP).toContain(k);
  const cat = (l: string) => JSON.parse(readFileSync(join(WEB, "locales", l, "console.json"), "utf8")) as { att: { kind: Record<string, string>; why: Record<string, string>; next: Record<string, string> } };
  const [en, ar] = [cat("en"), cat("ar")];
  for (const part of ["kind", "why", "next"] as const) {
    expect(Object.keys(ar.att[part]).sort()).toEqual(Object.keys(en.att[part]).sort());
    expect(Object.keys(en.att[part]).sort()).toEqual(Object.keys(en.att.kind).sort()); // a name, a reason and a next step per badge
  }
});

test("review: reason templates hold no bare # or %: the value carries them, isolated LTR (#31, not 31#)", () => {
  for (const l of ["en", "ar"]) {
    const why = (JSON.parse(readFileSync(join(WEB, "locales", l, "console.json"), "utf8")) as { att: { why: Record<string, string> } }).att.why;
    for (const v of Object.values(why)) {
      expect(v).not.toContain("#{{");
      expect(v).not.toContain("}}%");
    }
  }
  expect(APP).toContain('ATT_REFS.has(k) ? ltr(`#${v}`) : k === "pct" ? ltr(`${v}%`)');
  expect(APP).toContain('it.reasonOk === false ? esc(it.title)');
});

// ── WCCA W1 T23 (ADR-0085): the verification strings, EN and AR, numbers and shas left-to-right ─────────
import { ORDER_VERDICTS, WORK_KINDS } from "../src/engine/verdict";

test("verification families are complete in EN and AR: verdicts, work kinds, results, acceptance kinds, status labels, taps", () => {
  for (const v of ORDER_VERDICTS) for (const m of [EN, AR]) expect(m.has(`todoDetail.verdictName.${v}`), v).toBe(true);
  for (const k of WORK_KINDS) for (const m of [EN, AR]) expect(m.has(`todoDetail.workKindName.${k}`), k).toBe(true);
  for (const r of ["pass", "fail", "blocked", "unavailable"]) for (const m of [EN, AR]) expect(m.has(`todoDetail.resultName.${r}`), r).toBe(true);
  for (const k of ["required-auto", "required-human", "info"]) for (const m of [EN, AR]) expect(m.has(`todoDetail.acceptKind.${k}`), k).toBe(true);
  for (const key of ["queue.awaitingAcceptance", "threads.todoStatus.awaiting-acceptance", "todoDetail.status.awaiting-acceptance", "attention.accept", "attention.reject", "attention.reverify"]) {
    for (const m of [EN, AR]) expect(m.has(key), key).toBe(true);
  }
});

test("the todo sheet and the attention items put shas, counts and durations in isolated LTR runs", () => {
  const start = APP.indexOf("function verificationHtml");
  const body = APP.slice(start, APP.indexOf("function renderTodoSheet"));
  for (const use of ["ltr(String(v.headSha).slice(0, HASH_SHOWN))", "ltr(String(v.policyHash).slice(0, HASH_SHOWN))", "ltr(v.envId)", "ltr(e.exit)", "ltr(e.durationMs)", '<pre dir="ltr">']) expect(body).toContain(use);
  expect(APP).toContain('k === "hash" ? ltr(String(v).slice(0, HASH_SHOWN))');
  expect(APP).toContain('t("queue.awaitingAcceptance")');
});

// ── WCCA W2 T27: the todo sheet's cause and incident rows ─────────────────────────────────────────
test("T27 the todo sheet renders the cause and incident rows through ltr( and esc/iso", () => {
  const start = APP.indexOf("function renderTodoSheet");
  const body = APP.slice(start, APP.indexOf("const acts = $(\"tdacts\")", start));
  for (const use of ['"todoDetail.cause"', '"todoDetail.incident"', "ltr(`${c.file}:${c.line}`)", 'ltr("#" + d.incident.id)', "iso(c.condition)"]) expect(body).toContain(use);
});

test("T27 every todoDetail cause/incident key exists in both catalogues", () => {
  const keys = ["todoDetail.cause", "todoDetail.incident", "todoDetail.causeRevision", "todoDetail.causeProject", ...["suspected", "supported", "no_defect"].map((s) => `todoDetail.causeStatus.${s}`), ...["open", "fix_verified", "deployed", "observed", "resolved"].map((s) => `todoDetail.incidentState.${s}`)];
  for (const key of keys) for (const m of [EN, AR]) expect(m.has(key), key).toBe(true);
});

// ── WCCA W2 T28: the loop form and rows ──────────────────────────────────────────────────────────────
test("T28: the loop form has LTR gate, at-time and number inputs; rows isolate the last fire; keys in EN and AR", () => {
  for (const id of ["lc-gate", "lc-at", "lc-df", "lc-dt", "lc-mt"]) expect(APP).toMatch(new RegExp(`id="${id}"[^>]*dir="ltr"`));
  expect(APP).toMatch(/id="lc-at" type="datetime-local"/);
  expect(APP).toContain("loops.triggerAt");
  expect(APP).toContain("ltr(stamp(l.lastFire.at))");
  expect(APP).toContain("ltr(l.lastFire.tokens)");
  expect(APP).toContain('"/api/loop/observe"');
  expect(APP).toContain("loopsObserveDefault");
  expect(APP).toContain('new Set(["pr", "issue", "alert", "decision", "todo", "incident"])');
  const keys = ["gate", "triggerAt", "atTime", "observe", "dailyFires", "dailyTokens", "maxTokens", "preamble", "chipObserve", "chipScriptOnly", "goLive", "lastFire", "fire.error"];
  for (const l of ["en", "ar"]) {
    const loops = (JSON.parse(readFileSync(join(WEB, "locales", l, "console.json"), "utf8")) as { loops: Record<string, unknown> }).loops;
    for (const k of keys) expect(typeof (k.includes(".") ? (loops[k.split(".")[0]!] as Record<string, unknown>)?.[k.split(".")[1]!] : loops[k])).toBe("string");
  }
});

// ── WCCA W2 review 2: every attention kind's reason renders with no raw placeholder left ───────────────
import { CODED_FACTS } from "../src/engine/attention-facts";

/** Run the console's own `attentionItemHtml` (sliced out of app.ts) against the real catalogue, with plain stand-ins for the DOM helpers. */
function attentionRenderer(lang: "en" | "ar", distinct = false): (it: Record<string, unknown>) => string {
  const from = APP.indexOf("const VERIFY_BADGES");
  const src = APP.slice(from, APP.indexOf("/** A console link `#project=", from));
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const i18n = createConsoleI18n(lang);
  const tx = (key: string, vars?: Record<string, unknown>) => i18n.t(key, { ...vars, interpolation: { escapeValue: false } }) as string;
  const wrap = (s: unknown) => `<bdi>${String(s)}</bdi>`;
  const ltrWrap = distinct ? (s: unknown) => `<ltr>${String(s)}</ltr>` : wrap;
  const body = `${js}\nreturn attentionItemHtml;`;
  const make = new Function("i18n", "tx", "esc", "ltr", "iso", "age", "SEV_ICON", "CODED_FACTS", body);
  const fn = make(i18n, tx, String, ltrWrap, wrap, () => "1h", {}, CODED_FACTS) as (it: Record<string, unknown>, chip: string, from: string) => string;
  return (it) => fn(it, "", "");
}

test("review 2: each attention badge's reason renders in EN and AR with no {{placeholder}} left, even with no facts", () => {
  const badges = Object.keys((en as { att: { why: Record<string, string> } }).att.why);
  expect(badges).toContain("incident_stuck");
  expect(badges).toContain("loop_observing");
  for (const lang of ["en", "ar"] as const) {
    const render = attentionRenderer(lang);
    for (const badge of badges) {
      const html = render({ id: 1, badge, title: "t", project: "p", severity: "normal", ageMs: 1, facts: {} });
      expect(html, `${lang} ${badge}`).not.toContain("{{");
    }
  }
});

test("review 2: the incident and loop reasons name the project, count, state and loop from the facts", () => {
  const render = attentionRenderer("en");
  const inc = render({ id: 2, badge: "incident_no_todo", title: "t", project: "acme", ageMs: 1, facts: { incident: 12, project: "acme", events: 7, state: "fix_verified" } });
  expect(inc).toContain("Incident <bdi>#12</bdi> in <bdi>acme</bdi> (<bdi>7</bdi> events) is fix verified and no todo works on it.");
  expect(render({ id: 3, badge: "loop_observing", title: "t", project: "acme", ageMs: 1, facts: { loop: "docs-sweep" } })).toContain("Loop <bdi>docs-sweep</bdi> ran");
  expect(render({ id: 4, badge: "incident_source_refused", title: "t", project: "acme", ageMs: 1, facts: { project: "acme", key: "engine-faults" } })).toContain("source <bdi>engine-faults</bdi> for");
  const ar = attentionRenderer("ar")({ id: 2, badge: "incident_stuck", title: "t", project: "acme", ageMs: 1, facts: { incident: 12, project: "acme", state: "open" } });
  expect(ar).not.toContain("{{");
  expect(ar).not.toContain("open"); // the state reads in Arabic
});

test("review 2: loops.fire outcome keys exist in both catalogues", () => {
  for (const o of ["goal-met", "max-iterations", "over-budget", "stopped", "running", "gated", "gate-error", "capped", "done", "error"]) for (const m of [EN, AR]) expect(m.has(`loops.fire.${o}`), o).toBe(true);
});

test("review 8: the console project page shows the incident line from the catalogue with LTR numbers", () => {
  const body = APP.slice(APP.indexOf("function renderProjectPane"));
  expect(body).toContain('"pj.sect.incidents"');
  expect(body).toContain('tx("pj.incidents", { open: ltr(inc.open), reopened: ltr(inc.reopened) })');
  for (const key of ["pj.sect.incidents", "pj.incidents"]) for (const m of [EN, AR]) expect(m.has(key), key).toBe(true);
  expect(EN.get("pj.incidents")).toBe("{{open}} open · {{reopened}} reopened");
});

test("CF.27 the customer-branch acceptance item stores a catalogue key + params (English fallback text), never joined languages", async () => {
  for (const key of ["acceptance.customerBranch", "todoDetail.laneCustomer", "queue.customerKind"]) for (const m of [EN, AR]) expect(m.has(key), key).toBe(true);
  const { customerBranchItem } = await import("../src/engine/todo-queue");
  const item = customerBranchItem("customer/k1", 12);
  expect(item.i18n).toEqual({ key: "acceptance.customerBranch", params: { branch: "customer/k1", todo: "#12" } });
  expect(item.text).toContain("customer/k1");
  expect(item.text).toContain("#12");
  expect(item.text).not.toMatch(/[\u0600-\u06FF]/); // Telegram and the fallback read English
  expect(item.text).not.toContain("{{");
  // The console renders the key per locale with the branch and the number as LTR isolates.
  const body = APP.slice(APP.indexOf("function renderTodoSheet"));
  expect(body).toContain("a.i18n");
  expect(body).toContain("ltr(a.i18n.params");
});

test("CF.27 the console labels a customer todo through the catalogue (todo sheet lane and queue row)", () => {
  expect(APP).toContain('"todoDetail.laneCustomer"');
  expect(APP).toContain('tx("queue.customerKind"');
});


// ADR-0094 (IF.21): the instruction_changed item in both catalogues; the Arabic item keeps the path left-to-right.
test("IF.21 instruction_changed has a name, a reason and a next step in EN and AR; Arabic is translated", () => {
  for (const part of ["kind", "why", "next"] as const) {
    for (const m of [EN, AR]) expect(m.has(`att.${part}.instruction_changed`), `${part}`).toBe(true);
    expect(AR.get(`att.${part}.instruction_changed`)).not.toBe(EN.get(`att.${part}.instruction_changed`));
  }
});

test("IF.21 the rendered Arabic item shows the path as a left-to-right run, in the reason", () => {
  const item = { id: 9, badge: "instruction_changed", title: "t", project: "gold", severity: "high", ageMs: 1, facts: { paths: "/home/gold/CLAUDE.md", launch: "loop", count: 1, since: 1 } };
  for (const lang of ["ar", "en"] as const) {
    const html = attentionRenderer(lang)(item);
    expect(html, lang).toContain("<bdi>/home/gold/CLAUDE.md</bdi>");
    expect(html, lang).not.toContain("{{");
  }
});

// ADR-0094 final review item 14: launch values and "and N more" read from the catalogue; paths are left-to-right runs.
test("item 14: every launch value has an Arabic and an English name; the Arabic one is not the English word", () => {
  for (const l of ["customer", "dispatch", "loop", "judge", "ingress", "handoff", "secretary", "consult", "review", "unattended"]) {
    expect(EN.has(`att.launch.${l}`), `en ${l}`).toBe(true);
    expect(AR.has(`att.launch.${l}`), `ar ${l}`).toBe(true);
    expect(AR.get(`att.launch.${l}`)).not.toBe(EN.get(`att.launch.${l}`));
  }
  expect(EN.has("att.andMore") && AR.has("att.andMore")).toBe(true);
  expect(CODED_FACTS.instruction_changed?.launch).toBe("att.launch");
});

test("item 14: the Arabic item names the launch and the extra count in Arabic and keeps the paths as one left-to-right run", () => {
  const item = { id: 9, badge: "instruction_changed", title: "t", project: "gold", severity: "high", ageMs: 1, facts: { paths: "/home/gold/a.md, /home/gold/b.md, /home/gold/c.md", launch: "loop", more: 2, count: 5, since: 1 } };
  const ar = attentionRenderer("ar", true)(item);
  expect(ar).toContain("<ltr>/home/gold/a.md, /home/gold/b.md, /home/gold/c.md</ltr>");
  expect(ar).toContain(AR.get("att.launch.loop")!);
  expect(ar).not.toContain(" and 2 more");
  expect(ar).not.toMatch(/\bloop\b/);
  expect(ar).toContain("<ltr>2</ltr>");
  expect(ar).not.toContain("{{");
  const en = attentionRenderer("en", true)(item);
  expect(en).toContain("and <ltr>2</ltr> more");
  const none = attentionRenderer("ar", true)({ ...item, facts: { ...item.facts, more: 0 } });
  expect(none).not.toContain("<ltr>0</ltr>");
});

test("ADR-0102: the card families exist in EN and AR; the removed keys are gone; the card words use the shared bidi rules", () => {
  for (const key of ["card.allow", "card.deny", "card.allowHint", "card.approval", "card.notWaiting", "card.session.changed", "card.session.signIn", "card.session.reload", "card.plan.changesLabel", "card.plan.changesSend", "card.plan.confirmStop", "pins.kind.escalation", "waiting.next.allow"]) {
    for (const m of [EN, AR]) expect(m.has(key), key).toBe(true);
  }
  for (const key of ["item.approvalHint", "inbox.confirmSend", "threads.changesHint"]) for (const m of [EN, AR]) expect(m.has(key), key).toBe(false);
  // Every key the card module uses is in the catalogue.
  const CARD = readFileSync(join(WEB, "card-ui.ts"), "utf8");
  for (const m of CARD.matchAll(/\bt\("([a-zA-Z0-9.-]+)"/g)) expect(EN.has(m[1]!), m[1]).toBe(true);
  // The who line isolates the age and the answer; the command block of an approval stays LTR.
  expect(CARD).toContain('<bdi dir="ltr" class="ref">');
  expect(SHELL).toContain(".sheet .escr pre{direction:ltr");
});

test("every feed row ends with a stamp: feedMsg appends stampOf(at), the stream passes the event's own time", () => {
  expect(APP).toContain("d.replaceChildren(consoleFragment(html + stampOf(at)));");
  expect(APP).toContain('"me", filterProject, undefined, e.at, id)');
  expect(APP).toContain('tx("time.at", { when })');
});

test("the stop control names what it stops, with #N as an LTR isolate in Arabic (ADR-0167)", () => {
  const label = (lang: "en" | "ar", stop: { kind: "task" | "session"; todoId?: number }, state: string) => {
    const i18n = createConsoleI18n(lang);
    const [key, vars] = stopLabel({ target: "s:o", ...stop }, state);
    return String(i18n.t(key, vars ?? {}));
  };
  expect(label("en", { kind: "task", todoId: 2260 }, "working")).toBe("Stop task #2260");
  expect(label("en", { kind: "session" }, "working")).toBe("Stop this run");
  expect(label("en", { kind: "session" }, "idle")).toBe("Close idle project");
  expect(label("ar", { kind: "task", todoId: 2260 }, "working")).toContain("\u2066#2260\u2069");
  expect(label("ar", { kind: "session" }, "idle")).not.toBe(label("en", { kind: "session" }, "idle"));
  expect(en.projects.killConfirm).toContain("{{label}}");
  expect(ar.projects.killConfirm).toContain("{{label}}");
});

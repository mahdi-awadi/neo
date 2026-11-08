// W7 T29 (spec §9, §11.3, §14): the console's Memory panel and its two endpoints. The panel is part of the
// project view (`memory`), built from the same `memoryHealth` as `/memory`; Tidy (`POST /api/memory/tidy`) and
// Remove (`POST /api/memory/forget`) are session-gated and CSRF-fenced, and every field is checked on the
// server before any read: the project must be a tracked repository, the note a plain listed file of that
// repository's auto-memory folder (no `..`, no `/`, no link, no index), the content hash the one the panel
// showed. RTL: numbers, paths and dates are LTR isolates in the Arabic layout.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { createWebApp } from "../src/frontends/web";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { numericDate } from "../src/frontends/web/history";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { createSessionStore } from "../src/engine/web-session";
import { openTrustStore } from "../src/engine/trust";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import { MEMORY_TIDY_REQUEST_KEY } from "../src/engine/producers/engine";
import { memoryHealth, nodeNoteFs } from "../src/engine/memory-dir";
import { memoryPanelView, memoryViewDepsOf, MEMORY_PANEL_NEWEST } from "../src/engine/project-view";
import { csrfOf } from "./helpers/console-headers";

const TOKEN = "123456:TESTTOKEN";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const note = (name: string, type: string, body = "body"): string => `---\nname: ${name}\ndescription: about ${name}\nmetadata:\n  type: ${type}\n---\n${body}\n`;

const put = (dir: string, name: string, text: string): void => writeFileSync(`${dir}/${name}`, text);

/** An auto-memory folder with notes and an index that links them. */
function folder(notes: Array<{ file: string; type?: string; body?: string; linked?: boolean }>, extraIndex: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "neo-memory-panel-"));
  const lines = ["# Memory", ...extraIndex];
  for (const n of notes) {
    put(dir, n.file, note(n.file, n.type ?? "project", n.body));
    if (n.linked !== false) lines.push(`- [${n.file}](${n.file}) — about ${n.file}`);
  }
  writeFileSync(join(dir, "MEMORY.md"), lines.join("\n") + "\n");
  return dir;
}

interface Rig { fetch: (path: string, init?: RequestInit & { cookie?: boolean }) => Promise<Response>; fires: number; ledger: ReturnType<typeof openLedger>; trash: string; project: string }
function rig(repos: Array<{ project: string; dir: string | undefined }>, o: { memory?: boolean; fire?: boolean | "running"; project?: string } = {}): Rig {
  const root = mkdtempSync(join(tmpdir(), "neo-web-memory-"));
  const neoFolder = join(root, o.project ?? "alpha");
  mkdirSync(neoFolder, { recursive: true });
  const trash = join(root, "trash");
  const ledger = openLedger(":memory:");
  const state = { fires: 0 };
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-cfg-"))), telegramToken: TOKEN, autoMemory: { ...AUTO_MEMORY_DEFAULTS, trashDir: trash } };
  const sessions = createSessionStore({ secret: "s", ttlSec: 100000 });
  const app = createWebApp({
    engine: { cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: TOKEN,
    botUsername: "neo_bot",
    sessions,
    admin: openAdminStore(":memory:"),
    now: () => 1000,
    neoFolder,
    ...(o.memory === false ? {} : { memory: { repos: () => repos } }),
    ...(o.fire === false ? {} : { pr: { memoryTidy: { fire: async (): Promise<void | "running"> => { if (o.fire === "running") return "running"; state.fires++; } } } }),
  });
  let cookie: string | undefined;
  const login = async (): Promise<string> => {
    const data: Record<string, string> = { id: "555", auth_date: "1000" };
    const dcs = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("\n");
    data.hash = createHmac("sha256", createHash("sha256").update(TOKEN).digest()).update(dcs).digest("hex");
    const r = await app.fetch(new Request(`http://neo.test/auth/telegram?${new URLSearchParams(data)}`));
    return r.headers.get("set-cookie")!.split(";")[0]!;
  };
  return {
    get fires() { return state.fires; },
    ledger, trash, project: basename(neoFolder),
    async fetch(path, init = {}) {
      cookie ??= await login();
      const { cookie: withCookie = true, ...rest } = init;
      const headers = new Headers(rest.headers);
      if (withCookie) {
        headers.set("cookie", cookie);
        if (!headers.has("x-neo-csrf")) headers.set("x-neo-csrf", csrfOf(sessions, cookie));
      }
      return app.fetch(new Request(`http://neo.test${path}`, { ...rest, headers }));
    },
  };
}
const post = (r: Rig, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  r.fetch(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });

// ------------------------------------------------------------------------------------------ the view model

test("memoryPanelView: the same numbers as memoryHealth, notes by type, the newest first with their hashes", () => {
  const dir = folder([{ file: "a.md", type: "feedback" }, { file: "b.md", type: "project" }, { file: "c.md", type: "project", linked: false }], ["- [gone](gone.md) — dangling"]);
  const v = memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir }], indexed: () => 3 }, AUTO_MEMORY_DEFAULTS)!;
  const h = memoryHealth(dir, nodeNoteFs, { maxLines: AUTO_MEMORY_DEFAULTS.indexMaxLines, maxBytes: AUTO_MEMORY_DEFAULTS.indexMaxBytes, nearRatio: AUTO_MEMORY_DEFAULTS.nearRatio });
  expect(v.state).toBe(h.index.state);
  expect(v.index).toEqual({ lines: h.index.lines, bytes: h.index.bytes, maxLines: 200, maxBytes: 25_000, notLoadedLines: 0 });
  expect(v.notes).toBe(3);
  expect(v.byType).toEqual([{ type: "feedback", n: 1 }, { type: "project", n: 2 }]);
  expect(v.dangling).toEqual({ n: 1, files: ["gone.md"] });
  expect(v.unlinked).toEqual({ n: 1, files: ["c.md"] });
  expect(v.indexed).toBe(3);
  expect(v.dir).toBe(dir);
  const a = v.newest.find((n) => n.file === "a.md")!;
  expect(a.sha256).toBe(sha(readFileSync(join(dir, "a.md"), "utf8")));
  expect(a.type).toBe("feedback");
});

test("memoryPanelView: only the 10 newest notes, 'over' names the lines past the limit, off and empty are states", () => {
  const dir = folder(Array.from({ length: 14 }, (_, i) => ({ file: `n${String(i).padStart(2, "0")}.md` })));
  const many = memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir }] }, AUTO_MEMORY_DEFAULTS)!;
  expect(many.notes).toBe(14);
  expect(many.newest.length).toBe(MEMORY_PANEL_NEWEST);
  const over = memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir }] }, { ...AUTO_MEMORY_DEFAULTS, indexMaxLines: 5 })!;
  expect(over.state).toBe("over");
  expect(over.index.notLoadedLines).toBe(10);
  const near = memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir }] }, { ...AUTO_MEMORY_DEFAULTS, indexMaxLines: 16 })!;
  expect(near.state).toBe("near");
  expect(memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir: undefined }] }, AUTO_MEMORY_DEFAULTS)!.state).toBe("off");
  expect(memoryPanelView("alpha", { repos: () => [{ project: "alpha", dir: mkdtempSync(join(tmpdir(), "neo-empty-")) }] }, AUTO_MEMORY_DEFAULTS)!.state).toBe("empty");
  expect(memoryPanelView("beta", { repos: () => [{ project: "alpha", dir }] }, AUTO_MEMORY_DEFAULTS)).toBeUndefined();
});

// ------------------------------------------------------------------------------------------ the project view

test("GET /api/projects/:name carries the project's own panel, and none when the engine has no memory views", async () => {
  const mine = folder([{ file: "a.md" }]);
  const other = folder([{ file: "secret.md" }]);
  const r = rig([{ project: "alpha", dir: mine }, { project: "beta", dir: other }]);
  const v = (await (await r.fetch("/api/projects/alpha")).json()) as { memory?: { notes: number; newest: Array<{ file: string }> } };
  expect(v.memory?.notes).toBe(1);
  expect(v.memory?.newest.map((n) => n.file)).toEqual(["a.md"]);
  expect(JSON.stringify(v)).not.toContain("secret.md"); // another project's notes never ride along
  const bare = rig([{ project: "alpha", dir: mine }], { memory: false });
  expect(((await (await bare.fetch("/api/projects/alpha")).json()) as { memory?: unknown }).memory).toBeUndefined();
  expect((await r.fetch("/api/projects/alpha", { cookie: false })).status).toBe(401);
});

// ------------------------------------------------------------------------------------------ Remove

test("Remove: needs the session, a same-origin request and a well-formed body (nothing is read before)", async () => {
  const dir = folder([{ file: "a.md" }]);
  const r = rig([{ project: "alpha", dir }]);
  const body = { project: "alpha", file: "a.md", sha256: sha(readFileSync(join(dir, "a.md"), "utf8")) };
  expect((await r.fetch("/api/memory/forget", { method: "POST", body: JSON.stringify(body), cookie: false })).status).toBe(401);
  expect((await post(r, "/api/memory/forget", body, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await r.fetch("/api/memory/forget")).status).toBe(404); // GET is not an endpoint
  for (const bad of [{}, { project: "alpha" }, { ...body, sha256: "xyz" }, { ...body, project: 5 }, { ...body, file: ["a.md"] }, { ...body, project: "x".repeat(500) }]) {
    expect((await post(r, "/api/memory/forget", bad)).status).toBe(400);
  }
  expect(existsSync(join(dir, "a.md"))).toBe(true);
});

test("Remove: path traversal, the index, links and non-notes are refused; another project's folder is unreachable", async () => {
  const dir = folder([{ file: "a.md" }]);
  const other = folder([{ file: "theirs.md" }]);
  put(dir, "../outside.md", note("outside", "project"));
  symlinkSync(join(other, "theirs.md"), join(dir, "link.md"));
  const r = rig([{ project: "alpha", dir }, { project: "beta", dir: other }]);
  const h64 = "0".repeat(64);
  for (const file of ["../outside.md", "..", ".", "sub/a.md", "a\\b.md", "MEMORY.md", ".hidden.md", "a.txt", "link.md", "theirs.md", "nope.md", "a.md\0"]) {
    const res = await post(r, "/api/memory/forget", { project: "alpha", file, sha256: h64 });
    expect([400, 404], file).toContain(res.status);
  }
  expect(existsSync(join(other, "theirs.md"))).toBe(true);
  expect(existsSync(join(dir, "..", "outside.md"))).toBe(true);
  expect((await post(r, "/api/memory/forget", { project: "gamma", file: "a.md", sha256: h64 })).status).toBe(404); // not tracked
  expect(existsSync(r.trash)).toBe(false);
});

test("Remove: a changed note is refused (nothing moves); the right hash moves the note to the trash and drops its index line", async () => {
  const dir = folder([{ file: "a.md" }, { file: "b.md" }]);
  const r = rig([{ project: "alpha", dir }]);
  const hash = sha(readFileSync(join(dir, "a.md"), "utf8"));
  const stale = await post(r, "/api/memory/forget", { project: "alpha", file: "a.md", sha256: sha("something else") });
  expect(stale.status).toBe(409);
  expect(existsSync(join(dir, "a.md"))).toBe(true);

  const ok = await post(r, "/api/memory/forget", { project: "alpha", file: "a.md", sha256: hash });
  expect(ok.status).toBe(200);
  expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);
  expect(existsSync(join(dir, "a.md"))).toBe(false);
  expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).not.toContain("a.md");
  expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toContain("b.md");
  expect(readdirSync(join(r.trash, "alpha")).some((f) => f.endsWith("-a.md"))).toBe(true);
  // A second tap does nothing and says why.
  const again = await post(r, "/api/memory/forget", { project: "alpha", file: "a.md", sha256: hash });
  expect(again.status).toBe(404);
});

test("Remove: auto-memory off for the project is a refusal, not a read", async () => {
  const r = rig([{ project: "alpha", dir: undefined }]);
  expect((await post(r, "/api/memory/forget", { project: "alpha", file: "a.md", sha256: "0".repeat(64) })).status).toBe(404);
});

// ------------------------------------------------------------------------------------------ Tidy

test("Tidy: session + same-origin, a tracked project with a folder; it writes the request the gate reads and fires the loop", async () => {
  const dir = folder([{ file: "a.md" }]);
  const r = rig([{ project: "alpha", dir }, { project: "off", dir: undefined }]);
  expect((await r.fetch("/api/memory/tidy", { method: "POST", body: "{}", cookie: false })).status).toBe(401);
  expect((await post(r, "/api/memory/tidy", { project: "alpha" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await post(r, "/api/memory/tidy", {})).status).toBe(400);
  expect((await post(r, "/api/memory/tidy", { project: 7 })).status).toBe(400);
  expect((await post(r, "/api/memory/tidy", { project: "nope" })).status).toBe(404);
  expect((await post(r, "/api/memory/tidy", { project: "off" })).status).toBe(404);
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
  expect(r.fires).toBe(0);

  const ok = await post(r, "/api/memory/tidy", { project: "alpha" });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true, queued: false });
  expect((r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value as { project: string }).project).toBe("alpha");
  expect(r.fires).toBe(1);
});

test("Tidy: while a tidy fire runs the answer says running and the request stays written", async () => {
  const r = rig([{ project: "alpha", dir: folder([{ file: "a.md" }]) }], { fire: "running" });
  const res = await post(r, "/api/memory/tidy", { project: "alpha" });
  expect(await res.json()).toEqual({ ok: true, queued: false, running: true });
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeDefined();
});

test("Tidy: without the loop's fire hook the request still waits for the next fire, and says so", async () => {
  const r = rig([{ project: "alpha", dir: folder([{ file: "a.md" }]) }], { fire: false });
  const res = await post(r, "/api/memory/tidy", { project: "alpha" });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, queued: true });
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeDefined();
});

test("both endpoints answer 503 when the engine has no auto-memory views", async () => {
  const r = rig([], { memory: false });
  expect((await post(r, "/api/memory/tidy", { project: "alpha" })).status).toBe(503);
  expect((await post(r, "/api/memory/forget", { project: "alpha", file: "a.md", sha256: "0".repeat(64) })).status).toBe(503);
});

// ------------------------------------------------------------------------------------------ the console half

const APP = readFileSync(join(import.meta.dir, "../src/frontends/web/app.ts"), "utf8");
const SHELL = readFileSync(join(import.meta.dir, "../src/frontends/web/index.html"), "utf8");
const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** `memoryPanelHtml` from app.ts, run with the page's own helpers on the real catalogue of a language. */
function panelHtml(lang: "en" | "ar"): (m: unknown) => string {
  const m = APP.match(/function memoryPanelHtml\([^)]*\)[^{]*\{[\s\S]*?\n\}\n/);
  if (!m) throw new Error("no memoryPanelHtml in app.ts");
  const js = ts.transpileModule(m[0], { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const i = createConsoleI18n(lang);
  const t = (k: string, v?: Record<string, string | number>): string => i.t(k, v ?? {});
  const tx = (k: string, v?: Record<string, string | number>): string => i.t(k, { ...v, interpolation: { escapeValue: false } });
  const ltr = (s: unknown): string => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`;
  const iso = (s: unknown): string => `<bdi>${esc(s)}</bdi>`;
  return new Function("t", "tx", "ltr", "iso", "esc", "numericDate", `${js}\nreturn memoryPanelHtml;`)(t, tx, ltr, iso, esc, numericDate) as (m: unknown) => string;
}
const AT = Date.UTC(2026, 10, 6, 12);
const view = (state: string, extra: Record<string, unknown> = {}) => ({
  state, dir: "/home/u/.claude/projects/-home-alpha/memory", notes: 12, byType: [{ type: "feedback", n: 3 }, { type: "project", n: 9 }],
  index: { lines: 190, bytes: 22_400, maxLines: 200, maxBytes: 25_000, notLoadedLines: state === "over" ? 7 : 0 },
  dangling: { n: 2, files: ["gone.md"] }, unlinked: { n: 1, files: ["lost.md"] },
  newest: [{ file: "feedback_x.md", type: "feedback", modified: AT, bytes: 1200, sha256: "a".repeat(64), description: "d" }], indexed: 12, ...extra,
});
const ltrOf = (v: string): string => `<bdi dir="ltr" class="ref">${v}</bdi>`;

test("RTL: in Arabic every number, path, file name and date of the panel is an LTR isolate (ok, near, over)", () => {
  const html = panelHtml("ar");
  for (const state of ["ok", "near", "over"]) {
    const out = html(view(state));
    expect(out, state).toContain(ltrOf("190 / 200"));
    expect(out, state).toContain(ltrOf("22.4 / 25 KB"));
    expect(out, state).toContain(ltrOf("/home/u/.claude/projects/-home-alpha/memory"));
    expect(out, state).toContain(ltrOf("feedback_x.md"));
    expect(out, state).toContain(ltrOf("gone.md"));
    expect(out, state).toContain(ltrOf("2026-11-06"));
    expect(out, state).toContain(ltrOf("12")); // notes
    expect(out, state).toContain(`data-state="${state}"`);
    // No bare digit run outside an isolate: strip the isolates, what is left of the text has no ASCII digits.
    const bare = out.replace(/<bdi[^>]*>[\s\S]*?<\/bdi>/g, "").replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, "");
    expect(bare, state).not.toMatch(/[0-9]/);
  }
  expect(html(view("over"))).toContain(ltrOf("7")); // lines not loaded
});

test("the panel: a Tidy button, a Remove per note carrying its hash, in both languages; off and empty say so", () => {
  for (const lang of ["en", "ar"] as const) {
    const html = panelHtml(lang);
    const out = html(view("near"));
    expect(out).toContain('data-act="memory-tidy"');
    expect(out).toContain('data-act="memory-forget"');
    expect(out).toContain(`data-file="feedback_x.md"`);
    expect(out).toContain(`data-sha="${"a".repeat(64)}"`);
    expect(out).toContain('role="meter"');
    expect(html(view("off"))).toContain(lang === "en" ? en.mem.off : ar.mem.off);
    expect(html(view("empty"))).toContain(lang === "en" ? en.mem.empty : ar.mem.empty);
    expect(html(view("off"))).not.toContain("memory-forget");
  }
});

test("a file name or description with markup is escaped, never HTML", () => {
  const out = panelHtml("en")(view("ok", { newest: [{ file: '"><img src=x onerror=1>.md', type: "x", description: "<b>d</b>", bytes: 1, sha256: "b".repeat(64), modified: AT }] }));
  expect(out).not.toContain("<img");
  expect(out).not.toContain("<b>d</b>");
});

test("the client wires the panel: it renders in the project pane, Tidy and Remove post to the endpoints (Remove asks first)", () => {
  expect(APP).toContain("memoryPanelHtml(");
  expect(APP).toContain('"/api/memory/tidy"');
  expect(APP).toContain('"/api/memory/forget"');
  const forget = APP.match(/function memoryForget\([^)]*\)[^{]*\{[\s\S]*?\n\}\n/)?.[0] ?? "";
  expect(forget).toContain("confirm(");
  expect(forget).toContain("sha256");
});

test("the catalogue has the panel in both languages and the shell styles the panel and the History hooks", () => {
  expect(Object.keys(en.mem).sort()).toEqual(Object.keys(ar.mem).sort());
  for (const cls of [".mem", ".hprov", ".hpl", ".hwarn", ".hpb", ".hfnote"]) expect(SHELL, cls).toContain(cls);
});

test("memoryViewDepsOf: the daemon's one seam maps the newest repo-feed targets to /memory and the console panel", () => {
  let targets = [{ project: "alpha", memoryDir: "/m/alpha" }] as never[];
  const deps = memoryViewDepsOf(() => targets, "neo");
  expect(deps.company).toBe("neo");
  expect(deps.repos()).toEqual([{ project: "alpha", dir: "/m/alpha" }]);
  targets = [];
  expect(deps.repos()).toEqual([]);
  const panel = memoryPanelView("alpha", memoryViewDepsOf(() => [{ project: "alpha", memoryDir: undefined }] as never[], "neo"), AUTO_MEMORY_DEFAULTS);
  expect(panel?.state).toBe("off");
});

test("memoryViewDepsOf carries the history's indexed count when given one (W7 review #15)", async () => {
  const { memoryViewDepsOf } = await import("../src/engine/project-view");
  const none = memoryViewDepsOf(() => [], "neo");
  expect(none.indexed).toBeUndefined();
  const withCount = memoryViewDepsOf(() => [], "neo", (p) => (p === "a" ? 3 : undefined));
  expect(withCount.indexed?.("a")).toBe(3);
  expect(withCount.indexed?.("b")).toBeUndefined();
});

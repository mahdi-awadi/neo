// P0 T5 (ADR-0113, spec §3.2, §8 A2-A4, A6, A14): the meter CLI on a temp ledger and a temp projects folder.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { METER_KEYS } from "../src/engine/direct-meter";
import { runMeter } from "../tools/usage/meter";
import { createSpendBook } from "../src/engine/spend-book";
import { spendView } from "../src/engine/dashboard";

// Each test migrates a fresh ledger file (about 2 s): room for a loaded host.
setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures", "direct-meter");
const NOW = Date.parse("2026-11-12T12:00:00Z");
const temps: string[] = [];
afterEach(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true }); });

function setup(): { dir: string; projects: string; ledgerPath: string; config: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-meter-"));
  temps.push(dir);
  const projects = join(dir, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  const ledgerPath = join(dir, "ledger.db");
  openLedger(ledgerPath); // migrate to the newest version, as the engine does at boot
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ usage: { meter: { projectsDir: projects } } }));
  return { dir, projects, ledgerPath, config };
}
const book = (s: ReturnType<typeof setup>, now = NOW) => runMeter(["book", "--ledger", s.ledgerPath, "--config", s.config], { now: () => now });
const direct = (l: Ledger) => l.spendIn({ since: 0, until: Number.MAX_SAFE_INTEGER }).filter((r) => r.source === "direct");

test("two book passes book once (A2)", async () => {
  const s = setup();
  expect((await book(s)).code).toBe(0);
  const l = openLedger(s.ledgerPath, { noMigrate: true });
  const first = direct(l);
  expect(first.map((r) => [r.sdkSessionId, r.total])).toEqual([["direct:s1", 3075], ["direct:s1", 3015], ["direct:s1/a1", 300015]].sort((a, b) => (a[0] as string).localeCompare(b[0] as string)) as never);
  expect(first.every((r) => r.workClass === "interactive" && r.project === "proj" && r.folder === "/home/proj")).toBe(true);
  expect(first.map((r) => [r.agentKind, r.agentType ?? null])).toEqual([["main", null], ["main", null], ["fork", "fork"]]);
  expect((await book(s, NOW + 3_600_000)).code).toBe(0);
  expect(direct(l)).toHaveLength(first.length);
});

test("a grown transcript books only new responses in their hour (A3)", async () => {
  const s = setup();
  await book(s);
  const grown = { type: "assistant", timestamp: "2026-11-12T12:10:00Z", entrypoint: "cli", sessionId: "s1", cwd: "/home/proj", message: { id: "m4", model: "claude-test", usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 400 } } };
  appendFileSync(join(s.projects, "-home-proj", "s1.jsonl"), `${JSON.stringify(grown)}\n`);
  expect((await book(s, NOW + 3_600_000)).code).toBe(0);
  const rows = direct(openLedger(s.ledgerPath, { noMigrate: true })).filter((r) => r.sdkSessionId === "direct:s1");
  const last = rows.at(-1)!;
  expect(rows).toHaveLength(3);
  expect(last.total).toBe(403);
  expect(last.at).toBe(Date.parse("2026-11-12T12:10:00Z"));
  const db = new Database(s.ledgerPath, { readonly: true });
  const calls = db.query("SELECT api_calls AS n FROM spend WHERE sdk_session_id = 'direct:s1' ORDER BY id").all() as Array<{ n: number }>;
  db.close();
  expect(calls.map((c) => c.n)).toEqual([2, 1, 1]); // the new row counts only the new response
});

test("Neo journal sums unchanged (A4, A6 part)", async () => {
  const s = setup();
  const l = openLedger(s.ledgerPath, { noMigrate: true });
  const r = { input: 1, output: 1, cacheRead: 5, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0.5, byModel: {} };
  l.bookSpend({ at: NOW - 1000, provider: "claude", sdkSessionId: "n1", runKey: "o1", seq: 1, rule: "fresh", source: "dispatch", workClass: "background", spent: r, booked: r, streamed: false, apiCalls: 1, subagentCalls: 0 });
  const f = { since: 0, until: Number.MAX_SAFE_INTEGER };
  const before = l.spendSums(f);
  const cost = l.costUsdIn(0, Number.MAX_SAFE_INTEGER);
  await book(s);
  expect(l.spendSums(f, { excludeSources: ["direct"] })).toEqual(before);
  expect(l.costUsdIn(0, Number.MAX_SAFE_INTEGER)).toBe(cost);
  // The sdk-ts line (n1, 99,999 cache read) is never booked as direct.
  expect(direct(l).some((x) => x.cacheRead >= 99_999 && x.sdkSessionId === "direct:s1")).toBe(false);
});

test("repeat CLI and SDK lines count once in the provider view across two meter passes", async () => {
  const s = setup();
  const l = openLedger(s.ledgerPath, { noMigrate: true });
  const reading = { input: 100, output: 0, cacheRead: 0, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0, byModel: {} };
  l.bookSpend({ at: NOW, provider: "claude", sdkSessionId: "s1", runKey: "sdk", seq: 1, rule: "fresh", source: "dispatch", workClass: "background", spent: reading, booked: reading, streamed: false, apiCalls: 1, subagentCalls: 0 });
  const event = { type: "assistant", timestamp: "2026-11-12T11:30:00Z", sessionId: "s1", message: { id: "sdk", model: "claude-test", usage: { input_tokens: 100 } } };
  for (const entrypoint of ["cli", "sdk-ts", "sdk-ts"]) {
    appendFileSync(join(s.projects, "-home-proj", "s1.jsonl"), JSON.stringify({ ...event, entrypoint }) + "\n");
  }
  for (let pass = 0; pass < 2; pass++) expect((await book(s)).code).toBe(0);
  const journal = createSpendBook({ ledger: l, limits: () => [], now: () => NOW });
  const rows = spendView({ book: journal, now: NOW, limits: [], days: 7 })!.observed!.rows;
  expect(Object.fromEntries(rows.filter(r => r.provider === "claude").map(r => [r.source, r.tokens]))).toEqual({
    neo: 100, direct: 6090, helper: 300015,
  });
});

test("refuses a ledger at another version with exit 2", async () => {
  const s = setup();
  const old = join(s.dir, "old.db");
  const db = new Database(old);
  db.run("PRAGMA user_version = 5");
  db.close();
  const r = await runMeter(["book", "--ledger", old, "--config", s.config], { now: () => NOW });
  expect(r.code).toBe(2);
  expect(r.stdout).toContain("version");
});

test("report writes nothing", async () => {
  const s = setup();
  const snap = () => readdirSync(s.projects, { recursive: true }).map((p) => [p, statSync(join(s.projects, String(p))).mtimeMs]);
  const before = snap();
  const ledgerBefore = readFileSync(s.ledgerPath);
  const r = await runMeter(["report", "--since", "2026-11-12T00:00:00Z", "--until", "2026-11-13T00:00:00Z", "--config", s.config], { now: () => NOW });
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("proj");
  expect(r.stdout).toContain("fork");
  expect(snap()).toEqual(before);
  expect(readFileSync(s.ledgerPath).equals(ledgerBefore)).toBe(true);
  const j = await runMeter(["report", "--since", "2026-11-12T00:00:00Z", "--until", "2026-11-13T00:00:00Z", "--json", "--config", s.config], { now: () => NOW });
  const parsed = JSON.parse(j.stdout);
  expect(parsed.byKind.fork.inputSide).toBe(300_010);
  expect(parsed.total.responses).toBe(4);
});

test("no message text in rows, meta or output (A14)", async () => {
  const s = setup();
  const secret = ["sk", "test", "FAKE", "0000"].join("-"); // built at run time: a fake, secret-looking string
  const line = { type: "assistant", timestamp: "2026-11-12T11:30:00Z", entrypoint: "cli", sessionId: "s1", cwd: "/home/proj",
    message: { id: "m9", model: "claude-test", content: [{ type: "text", text: secret }, { type: "tool_use", input: { description: secret } }], usage: { input_tokens: 1, output_tokens: 1 } } };
  appendFileSync(join(s.projects, "-home-proj", "s1.jsonl"), `${JSON.stringify(line)}\n`);
  writeFileSync(join(s.projects, "-home-proj", "s1", "subagents", "agent-a1.meta.json"), JSON.stringify({ agentType: "fork", description: secret }));
  await book(s);
  const db = new Database(s.ledgerPath, { readonly: true });
  const dump = JSON.stringify([db.query("SELECT * FROM spend").all(), db.query("SELECT * FROM meta").all(), db.query("SELECT * FROM events").all()]);
  db.close();
  expect(dump).not.toContain(secret);
  const r = await runMeter(["report", "--since", "2026-11-12T00:00:00Z", "--json", "--config", s.config], { now: () => NOW });
  expect(r.stdout).not.toContain(secret);
});

test("unreadable file: others book, exit 2", async () => {
  const s = setup();
  mkdirSync(join(s.projects, "-home-proj", "s2.jsonl")); // a folder where a transcript should be: reading it fails
  const r = await book(s);
  expect(r.code).toBe(2);
  const l = openLedger(s.ledgerPath, { noMigrate: true });
  expect(direct(l).length).toBe(3);
  expect(l.getMeta(METER_KEYS.passAt)).toBeDefined();
});

test("a Neo row with the same bare session id never shares the direct booked total (P0 fix 2)", async () => {
  const s = setup();
  const l = openLedger(s.ledgerPath, { noMigrate: true });
  const big = { input: 900_000, output: 900_000, cacheRead: 900_000_000, cacheCreation: 0, write1h: 0, write5m: 0, costUsd: 0.5, byModel: {} };
  l.bookSpend({ at: NOW - 1000, provider: "claude", sdkSessionId: "s1", runKey: "o1", seq: 1, rule: "fresh", source: "dispatch", workClass: "background", spent: big, booked: big, streamed: false, apiCalls: 1, subagentCalls: 0 });
  expect((await book(s)).code).toBe(0);
  const rows = direct(l).filter((r) => r.sdkSessionId === "direct:s1");
  expect(rows.map((r) => r.total)).toEqual([3075, 3015]); // not a rebased row, not skipped
  expect(l.bookedTotal("s1")?.cacheRead).toBe(900_000_000); // the Neo key is untouched
});

// W4 T24 (ADR-0090, spec §10.1, §11.3): tools/replay.ts against a temp ledger, and the /replay command. AC R.2, U.3.
import { test, expect, describe, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { handleCommand, replayReportOf, type CommandDeps } from "../src/engine/commands";
import { entryToRow, type ReplayEntry } from "../src/engine/replay";
import { parseArgs, runReplayTool, openToolLedger, writesLedger, runGoldenTool, goldenLedgerProblem, type GoldenToolDeps } from "../tools/replay";
import { realProofDeps } from "../src/engine/golden";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { readGoldenCfg } from "../src/engine/efficiency-cfg";
import type { ResolvedPolicy } from "../src/engine/verify-policy";
import { fixtureRepo, type FixtureKind } from "./fixtures/golden/repos";
import { Database } from "bun:sqlite";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function entry(todoId: number, label: ReplayEntry["label"] = "bug", verdict = "failed", tokens = 100): ReplayEntry {
  return {
    cohort: "c", todoId, label, project: "p", folder: "/f", workKind: "bug", size: "standard", brief: `b${todoId}`, baseSha: "abc", policyHash: "h",
    acceptance: [], verifyMode: "observe",
    recorded: { verdict: verdict as never, tokens, tokensSource: "journal", interventions: 2, minutes: 10, orderIds: [`o${todoId}`] },
  };
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "replay-tool-"));
  dirs.push(dir);
  const path = join(dir, "l.db");
  return { path, ledger: openLedger(path) };
}

/** Two entries and one finished batch: todo 1 failed -> ready (better, tokens 100 -> 50); todo 2 stays ready (same). */
function seedBatch(ledger: ReturnType<typeof openLedger>) {
  ledger.putReplayEntry(entryToRow(entry(1, "bug", "failed", 100), 1));
  ledger.putReplayEntry(entryToRow(entry(2, "feature", "ready", 200), 1));
  for (const [todoId, label, verdict, tokens] of [[1, "bug", "ready", 50], [2, "feature", "ready", 220]] as const) {
    const id = ledger.startReplayRun({ batch: "b1", cohort: "c", todoId, label, harnessSha: "deadbeef", harnessCfg: "cfg1", startedAt: 5 });
    ledger.endReplayRun(id, { state: "done", verdict, tokens, interventions: 1, minutes: 4, endedAt: 9 });
  }
}

describe("parseArgs", () => {
  test("words, flags and the ledger path", () => {
    expect(parseArgs(["report", "c", "--ledger", "/x.db", "--json", "--batch", "b1"])).toEqual({ words: ["report", "c"], ledgerPath: "/x.db", json: true, batch: "b1" });
    expect(parseArgs(["cohort", "list"])).toMatchObject({ words: ["cohort", "list"], json: false });
  });
  test("a flag with no value or an unknown flag is an error", () => {
    expect("error" in parseArgs(["--ledger"])).toBe(true);
    expect("error" in parseArgs(["report", "c", "--batch"])).toBe(true);
    expect("error" in parseArgs(["cohort", "--nope"])).toBe(true);
  });
});

describe("the tool never migrates (review 17)", () => {
  const args = (path: string, ...words: string[]) => ({ words, ledgerPath: path, json: false });

  test("which commands write", () => {
    expect(writesLedger(["cohort", "add", "c", "1"])).toBe(true);
    expect(writesLedger(["cohort", "remove", "c", "1"])).toBe(true);
    expect(writesLedger(["cohort", "list"])).toBe(false);
    expect(writesLedger(["report", "c"])).toBe(false);
  });

  test("list and report open read-only on a current ledger: reads work and a write throws", () => {
    const { path, ledger } = rig();
    seedBatch(ledger);
    const ro = openToolLedger(args(path, "report", "c"));
    expect(runReplayTool(["cohort", "list"], { ledger: ro }).out).toContain("c: 2 entries");
    expect(() => ro.putReplayEntry(entryToRow(entry(9), 1))).toThrow();
  });

  test("cohort add opens writable, without migrating, on a current ledger", () => {
    const { path } = rig();
    const rw = openToolLedger(args(path, "cohort", "add", "c", "1"));
    rw.putReplayEntry(entryToRow(entry(1), 1));
    expect(rw.replayEntries("c")).toHaveLength(1);
  });

  test("a ledger that is not at the newest version is refused for every command, and left as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-old-"));
    dirs.push(dir);
    const path = join(dir, "old.db");
    const old = new Database(path);
    old.run("CREATE TABLE events (kind TEXT)");
    old.run("PRAGMA user_version = 3");
    old.close();
    for (const words of [["report", "c"], ["cohort", "list"], ["cohort", "add", "c", "1"], ["cohort", "remove", "c", "1"]]) {
      expect(() => openToolLedger(args(path, ...words))).toThrow(/version 3.*start the engine/);
    }
    const check = new Database(path, { readonly: true });
    expect((check.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3);
    expect((check.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n).toBe(1);
  });
});

describe("tools/replay.ts (R.2)", () => {
  const build = (_l: unknown, cohort: string, todoId: number, label: string) =>
    todoId === 99 ? { skip: "no recorded verdict" } : { ...entry(todoId, label as never), cohort };

  test("cohort add stores each entry, skips with the reason, defaults the label", () => {
    const { ledger } = rig();
    const r = runReplayTool(["cohort", "add", "c", "1:bug", "2", "99"], { ledger, build: build as never, now: () => 7 });
    expect(r.code).toBe(1); // one skipped
    expect(r.out).toContain("added #1 (bug)");
    expect(r.out).toContain("added #2 (other)");
    expect(r.out).toContain("skipped #99: no recorded verdict");
    expect(ledger.replayEntries("c").map((e) => [e.todoId, e.label, e.addedAt])).toEqual([[1, "bug", 7], [2, "other", 7]]);
  });

  test("cohort add refuses a bad id and a missing name", () => {
    const { ledger } = rig();
    expect(runReplayTool(["cohort", "add", "c", "x"], { ledger, build: build as never }).code).toBe(1);
    expect(runReplayTool(["cohort", "add"], { ledger, build: build as never }).code).toBe(1);
    expect(ledger.replayEntries("c")).toEqual([]);
  });

  test("cohort list and remove", () => {
    const { ledger } = rig();
    seedBatch(ledger);
    expect(runReplayTool(["cohort", "list"], { ledger }).out).toContain("c: 2 entries");
    const r = runReplayTool(["cohort", "remove", "c", "1"], { ledger });
    expect(r.code).toBe(0);
    expect(ledger.replayEntries("c").map((e) => e.todoId)).toEqual([2]);
    expect(runReplayTool(["cohort", "list"], { ledger }).out).toContain("c: 1 entry");
    expect(runReplayTool(["cohort", "list", "--json"], { ledger }).out).toBe(JSON.stringify([{ cohort: "c", entries: 1 }], null, 2));
  });

  test("an empty cohort list says so", () => {
    expect(runReplayTool(["cohort", "list"], { ledger: rig().ledger }).out).toBe("No cohorts.");
  });

  test("report: text, --json and --batch show the same data", () => {
    const { ledger } = rig();
    seedBatch(ledger);
    const text = runReplayTool(["report", "c"], { ledger });
    const json = runReplayTool(["report", "c", "--json"], { ledger });
    expect(text.code).toBe(0);
    const rep = JSON.parse(json.out);
    expect(rep.batches).toHaveLength(1);
    const b = rep.batches[0];
    expect(b.harnessSha).toBe("deadbeef");
    expect(b.totals).toMatchObject({ better: 1, same: 1, worse: 0, recordedTokens: 300, runTokens: 270 });
    const plain = text.out.replace(/[⁦⁩]/g, "");
    expect(plain).toContain("total: better 1 · same 1 · worse 0");
    expect(plain).toContain("tokens 300 -> 270");
    expect(JSON.parse(runReplayTool(["report", "c", "--batch", "b1", "--json"], { ledger }).out)).toEqual(rep);
    expect(JSON.parse(runReplayTool(["report", "c", "--batch", "nope", "--json"], { ledger }).out)).toEqual({ batches: [] });
  });

  test("report is read-only: it writes nothing", () => {
    const { ledger, path } = rig();
    seedBatch(ledger);
    runReplayTool(["report", "c"], { ledger });
    expect(openLedger(path).replayRuns("c")).toHaveLength(2);
  });

  test("unknown command and missing cohort give usage", () => {
    const { ledger } = rig();
    expect(runReplayTool([], { ledger }).code).toBe(1);
    expect(runReplayTool(["run", "c"], { ledger }).out).toContain("usage");
    expect(runReplayTool(["report"], { ledger }).code).toBe(1);
  });
});

describe("/replay (U.3)", () => {
  function cmd(over: Partial<CommandDeps> = {}) {
    const ledger = openLedger(":memory:");
    seedBatch(ledger);
    const calls: Array<[string, string | undefined]> = [];
    let stops = 0;
    const d = {
      registry: createRegistry(), ledger, isAdmin: (c: number) => c === 1,
      replay: {
        enabled: () => true,
        run: (c: string, l?: string) => { calls.push([c, l]); return { batch: "c-1" }; },
        stop: () => { stops++; return true; },
      },
      ...over,
    } as unknown as CommandDeps;
    return { d, calls, stops: () => stops };
  }
  const say = (t: string, d: CommandDeps, chat = 1) => handleCommand(t, chat, d)!.text;

  test("every subcommand is admin-only and the refusal says so", () => {
    const { d, calls } = cmd();
    for (const t of ["/replay list", "/replay run c", "/replay stop", "/replay report c"]) expect(say(t, d, 7)).toContain("Admin only");
    expect(calls).toEqual([]);
  });

  test("list shows each cohort with its entry count", () => {
    expect(say("/replay list", cmd().d)).toContain("c: \u20662\u2069 entries"); // the count is an LTR isolate
  });

  test("run starts a batch through the injected runner", () => {
    const { d, calls } = cmd();
    const t = say("/replay run c bug", d);
    expect(calls).toEqual([["c", "bug"]]);
    expect(t).toContain("c-1");
  });

  test("run refusals name their reason and start nothing", () => {
    const { d, calls } = cmd({ replay: { enabled: () => false, run: () => ({ batch: "x" }), stop: () => false } } as never);
    expect(say("/replay run c", d)).toContain("replay.enabled");
    const on = cmd();
    expect(say("/replay run", on.d)).toContain("Usage");
    expect(say("/replay run nope", on.d)).toContain('No entries in cohort "nope"');
    expect(say("/replay run c nonsense", on.d)).toContain("label");
    expect(say("/replay run c other", on.d)).toContain("No entries");
    const busy = cmd({ replay: { enabled: () => true, run: () => ({ refused: "another batch is running" }), stop: () => false } } as never);
    expect(say("/replay run c", busy.d)).toContain("another batch is running");
    const none = cmd({ replay: undefined } as never);
    expect(say("/replay run c", none.d)).toContain("unavailable");
    expect(calls).toEqual([]);
    expect(on.calls).toEqual([]);
  });

  test("stop asks the runner to stop after the current entry", () => {
    const r = cmd();
    expect(say("/replay stop", r.d)).toContain("after the current entry");
    expect(r.stops()).toBe(1);
    const idle = cmd({ replay: { enabled: () => true, run: () => ({ batch: "x" }), stop: () => false } } as never);
    expect(say("/replay stop", idle.d)).toContain("No replay batch is running");
  });

  test("report is the same text the tool prints", () => {
    const r = cmd();
    const fromTool = runReplayTool(["report", "c"], { ledger: r.d.ledger });
    expect(say("/replay report c", r.d)).toBe(fromTool.out);
    expect(say("/replay report c b1", r.d)).toBe(fromTool.out);
    expect(say("/replay report", r.d)).toContain("Usage");
    expect(replayReportOf(r.d.ledger, "c").batches).toHaveLength(1);
  });

  test("with no isAdmin every caller the surface lets in is the admin", () => {
    const { d } = cmd({ isAdmin: undefined });
    expect(say("/replay list", d, 7)).toContain("c: \u20662\u2069 entries");
  });

  test("an unknown subcommand gives usage", () => {
    expect(say("/replay", cmd().d)).toContain("Usage: /replay");
  });
});

// ADR-0114 T6: `golden add|list|remove` against temp ledgers and the fixture repos of tests/fixtures/golden/repos.ts.
describe("golden commands", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  const POLICY: ResolvedPolicy = {
    version: 1, setup: [], checks: [], groups: { migration: [], contract: [] },
    paths: { tests: ["tests/**"], docs: [], ui: [], migration: [], contract: [] },
    locales: [], heldOut: false, files: [], envProbe: [], reproduce: { run: ["bun", "test", "{files}"], timeoutMs: 60_000 }, programs: ["bun"],
  };

  function grig(kind: FixtureKind, brief = "SECRET ORDER TEXT fix it") {
    const r = fixtureRepo(kind);
    const root = mkdtempSync(join(tmpdir(), "neo-golden-root-"));
    const wtRoot = mkdtempSync(join(tmpdir(), "neo-golden-wt-"));
    const dir = mkdtempSync(join(tmpdir(), "neo-golden-led-"));
    cleanups.push(r.cleanup, () => rmSync(root, { recursive: true, force: true }), () => rmSync(wtRoot, { recursive: true, force: true }), () => rmSync(dir, { recursive: true, force: true }));
    const real = openLedger(join(dir, "l.db"));
    const todo = { project: "fx", folder: r.dir, brief, size: "standard", workKind: "bug", createdBy: "operator" };
    const ledger = {
      ...real,
      todoById: () => todo,
      todoOrderSpans: () => [],
      runCommitsForOrder: () => [],
      acceptedPolicy: () => ({ folder: r.dir, hash: "ph", body: POLICY, createdAt: 1 }),
    } as unknown as GoldenToolDeps["ledger"];
    const cfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: wtRoot };
    const golden = readGoldenCfg({ proofRuns: 2 });
    const deps: GoldenToolDeps = { root, ledger, proof: (folder, policy) => realProofDeps(folder, policy, cfg, golden), now: () => 7 };
    return { r, root, real, deps, range: `${r.base}..${r.head}` };
  }

  test("golden add writes row and store on a proven fixture", async () => {
    const g = grig("assertion");
    const res = await runGoldenTool(["golden", "add", "golden-v1", "5", "--range", g.range, "--size", "quick"], g.deps);
    expect(res.code).toBe(0);
    const [row] = g.real.goldenEntries("golden-v1");
    expect(row).toMatchObject({ todoId: 5, size: "quick", kind: "golden", headSha: g.r.head, policyHash: "ph" });
    const key = `5-${g.r.head.slice(0, 12)}`;
    expect(existsSync(join(g.root, ".golden", key, "manifest.json"))).toBe(true);
    expect(res.out).toContain(key);
  });

  test("golden add prints the reject reason and exits 1", async () => {
    const g = grig("base-pass");
    const res = await runGoldenTool(["golden", "add", "golden-v1", "5", "--range", g.range], g.deps);
    expect(res.code).toBe(1);
    expect(res.out).toContain("passes on base");
    expect(g.real.goldenEntries("golden-v1")).toHaveLength(0);
  });

  test("golden list prints no order text", async () => {
    const g = grig("symbol", "SECRET ORDER TEXT add slugify");
    expect((await runGoldenTool(["golden", "add", "golden-v1", "5", "--range", g.range], g.deps)).code).toBe(0);
    const res = await runGoldenTool(["golden", "list", "golden-v1"], g.deps);
    expect(res.code).toBe(0);
    expect(res.out).toContain("missing_symbol");
    expect(res.out).toContain("slugify");
    expect(res.out).toContain("tests/");
    expect(res.out).not.toContain("SECRET");
    expect(JSON.stringify(JSON.parse((await runGoldenTool(["golden", "list", "golden-v1", "--json"], g.deps)).out))).not.toContain("SECRET");
  });

  test("golden remove deletes the store folder", async () => {
    const g = grig("assertion");
    await runGoldenTool(["golden", "add", "golden-v1", "5", "--range", g.range], g.deps);
    const store = join(g.root, ".golden", `5-${g.r.head.slice(0, 12)}`);
    expect(existsSync(store)).toBe(true);
    const res = await runGoldenTool(["golden", "remove", "golden-v1", "5"], g.deps);
    expect(res.code).toBe(0);
    expect(existsSync(store)).toBe(false);
    expect(g.real.goldenEntries("golden-v1")).toHaveLength(0);
  });

  test("golden add refuses a ledger below v31 (no migration)", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-golden-old-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "old.db");
    const db = new Database(path);
    db.run("PRAGMA user_version = 30");
    db.close();
    expect(goldenLedgerProblem(path)).toContain("v31");
    const after = new Database(path, { readonly: true });
    expect((after.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(30);
    after.close();
    const ok = openLedger(join(dir, "new.db"));
    void ok; // the Ledger has no close(); the file is written on open
    expect(goldenLedgerProblem(join(dir, "new.db"))).toBeUndefined();
  });
});

describe("golden report and compare (ADR-0114 T11)", () => {
  test("golden compare prints an id that parses; report works and a partial harness is refused", async () => {
    const { ledger } = rig();
    const { entryToGoldenRow, parseComparisonId, harnessKey: hk } = await import("../src/engine/golden");
    const e = { cohort: "g", todoId: 1, label: "bug", project: "p", folder: "/f", workKind: "bug", size: "standard", brief: "b", baseSha: "abc", headSha: "def", policyHash: "h", verifyMode: "observe", orderIds: ["o1"], how: "named",
      overlay: { key: "1-aaaaaaaaaaaa", files: [{ path: "t.test.ts", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", bytes: 1 }], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } } } as never;
    ledger.putGoldenEntry(entryToGoldenRow(e, 1));
    for (const sha of ["aaaaaaaaaaaa1111", "bbbbbbbbbbbb2222"]) {
      const id = ledger.startReplayRun({ batch: "b", cohort: "g", todoId: 1, harnessSha: sha, harnessCfg: "cfgcfgcfg000", startedAt: 1 });
      ledger.endReplayRun(id, { state: "done", tokens: 5, interventions: 0, minutes: 1, endedAt: 2 });
      ledger.gradeReplayRun(id, "pass", JSON.stringify({ grade: "pass", checks: [] }));
    }
    const a = hk("aaaaaaaaaaaa1111", "cfgcfgcfg000"), b = hk("bbbbbbbbbbbb2222", "cfgcfgcfg000");
    const deps = { ledger } as unknown as GoldenToolDeps;
    const res = await runGoldenTool(["golden", "compare", "g", a, b, "--json"], deps);
    expect(res.code).toBe(0);
    expect(parseComparisonId(JSON.parse(res.out).id)).toEqual({ cohort: "g", a, b });
    expect((await runGoldenTool(["golden", "report", "g"], deps)).out).toContain("Golden");
    expect((await runGoldenTool(["golden", "compare", "g", a, "nope.nope"], deps)).code).toBe(1);
  });
});

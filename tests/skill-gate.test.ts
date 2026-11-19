// Plan v2 L.2 (ADR-0119, D10): a skill draft goes live only through the golden set. Its project's golden entries run
// with the draft placed in the sealed clone (a candidate harness) and without it (the live harness); the existing
// golden report compares them. Won = passes at least as often AND fewer tokens per verified order. Lost = deleted,
// with the result recorded. No result (no entries, partial coverage, a hold) keeps the draft. One-project skills
// go live with a housekeeping line; a shared skill raises one card. No real model call.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entryToGoldenRow, harnessKey, type GoldenEntry } from "../src/engine/golden";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import type { GoldenGateDeps } from "../src/engine/golden-loop";
import { goldenRunnerWiring } from "../src/engine/golden-wiring";
import { LEARN_DEFAULTS, readLearnCfg, type LearnSkillsCfg } from "../src/engine/learn-cfg";
import { openLedger, type ReplayRun } from "../src/engine/ledger";
import { attentionClass } from "../src/engine/needs-you";
import {
  parseSkillTrial, placeTrialSkill, skillGateTick, skillTrialName, skillVerdict, SKILL_GATE_EVENT,
} from "../src/engine/skill-gate";
import { SKILL_PROPOSED_EVENT } from "../src/engine/skill-proposals";

const SHA = "a".repeat(40);
const LIVE_CFG = "b".repeat(64);
const TRIAL_CFG = "c".repeat(64);
const LIVE = harnessKey(SHA, LIVE_CFG);
const TRIAL = harnessKey(SHA, TRIAL_CFG);
const DRAFT = "---\nname: Flaky tests\ndescription: d\n---\n## When to use\nx\n## Steps\ny\n## Traps\nz\n";

const entry = (todoId: number, project = "app", folder = "/p/app"): GoldenEntry => ({
  cohort: "golden-v1", todoId, label: "bug", project, folder, workKind: "bug", size: "standard", brief: "b", baseSha: "abc", headSha: "def",
  policyHash: "h", verifyMode: "observe", orderIds: ["o1"], how: "named",
  overlay: { key: `${todoId}-aaaaaaaaaaaa`, files: [{ path: "t.test.ts", sha256: "a".repeat(64), bytes: 1 }], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
});
let runId = 0;
const run = (todoId: number, cfg: string, grade: string, tokens: number): ReplayRun =>
  ({ id: ++runId, batch: "b", cohort: "golden-v1", todoId, harnessSha: SHA, harnessCfg: cfg, state: "done", startedAt: runId, grade, tokens }) as ReplayRun;

describe("the verdict (the existing golden compare)", () => {
  const es = [entry(1), entry(2)];
  test("won: the same pass rate and fewer tokens per verified order", () => {
    const runs = [run(1, LIVE_CFG, "pass", 100), run(2, LIVE_CFG, "pass", 100), run(1, TRIAL_CFG, "pass", 60), run(2, TRIAL_CFG, "pass", 60)];
    expect(skillVerdict(es, runs, LIVE, TRIAL)).toMatchObject({ result: "won" });
  });
  test("lost: a lower pass rate, or not fewer tokens", () => {
    expect(skillVerdict(es, [run(1, LIVE_CFG, "pass", 100), run(2, LIVE_CFG, "pass", 100), run(1, TRIAL_CFG, "pass", 10), run(2, TRIAL_CFG, "fail", 10)], LIVE, TRIAL).result).toBe("lost");
    expect(skillVerdict(es, [run(1, LIVE_CFG, "pass", 100), run(2, LIVE_CFG, "pass", 100), run(1, TRIAL_CFG, "pass", 100), run(2, TRIAL_CFG, "pass", 100)], LIVE, TRIAL).result).toBe("lost");
  });
  test("no result: a harness that does not cover every entry, no entries, or no verified run on either side", () => {
    expect(skillVerdict(es, [run(1, LIVE_CFG, "pass", 1), run(2, LIVE_CFG, "pass", 1), run(1, TRIAL_CFG, "pass", 1)], LIVE, TRIAL).result).toBe("none");
    expect(skillVerdict([], [], LIVE, TRIAL).result).toBe("none");
    expect(skillVerdict(es, [run(1, LIVE_CFG, "fail", 1), run(2, LIVE_CFG, "fail", 1), run(1, TRIAL_CFG, "fail", 1), run(2, TRIAL_CFG, "fail", 1)], LIVE, TRIAL).result).toBe("none");
  });
});

describe("the trial candidate", () => {
  test("a trial name round-trips; anything else is not a trial", () => {
    expect(parseSkillTrial(skillTrialName("app", "flaky-tests"))).toEqual({ project: "app", slug: "flaky-tests" });
    expect(parseSkillTrial("lean")).toBeUndefined();
    expect(parseSkillTrial("skill:app:../x")).toBeUndefined();
  });

  test("the draft is placed in the clone's own skills and kept out of its git", () => {
    const clone = mkdtempSync(join(tmpdir(), "trial-"));
    mkdirSync(join(clone, ".git"), { recursive: true }); // a fresh `git init` may have no info folder
    expect(placeTrialSkill(clone, "flaky-tests", DRAFT)).toBeUndefined();
    expect(readFileSync(join(clone, ".claude/skills/flaky-tests/SKILL.md"), "utf8")).toBe(DRAFT);
    expect(readFileSync(join(clone, ".git/info/exclude"), "utf8")).toContain("/.claude/skills/flaky-tests/");
  });

  test("golden wiring: a skill trial is the live config with the draft's hash in its key, and places the draft", () => {
    const folder = mkdtempSync(join(tmpdir(), "proj-"));
    mkdirSync(join(folder, ".neo/skills/proposed/flaky-tests"), { recursive: true });
    writeFileSync(join(folder, ".neo/skills/proposed/flaky-tests/SKILL.md"), DRAFT);
    const built: unknown[] = [];
    const w = goldenRunnerWiring({
      cfg: () => ({ models: { worker: "y" } }) as never,
      replay: () => readReplayCfg({}),
      ledger: openLedger(":memory:"),
      verify: { cfg: () => ({ heldOut: { root: "/tmp/ho" } }) as never, modeFor: () => "off" },
      memoryDir: () => undefined,
      dispatchDepsFor: (cfg) => (built.push(cfg), {}) as never,
      harnessSha: () => SHA, home: "/h",
      skillTrial: { folderOf: (p) => (p === "app" ? folder : undefined), dir: () => ".neo/skills/proposed" },
    });
    const c = w.forCandidate(skillTrialName("app", "flaky-tests"));
    if ("error" in c) throw new Error(c.error);
    const plain = w.forCandidate(skillTrialName("app", "gone"));
    expect("error" in plain && plain.error).toContain("no draft");
    expect(c.harness().cfgHash).toHaveLength(64);
    const clone = mkdtempSync(join(tmpdir(), "clone-"));
    mkdirSync(join(clone, ".git", "info"), { recursive: true });
    expect(c.prepareClone?.(clone)).toBeUndefined();
    expect(existsSync(join(clone, ".claude/skills/flaky-tests/SKILL.md"))).toBe(true);
    // A changed draft is a different harness.
    writeFileSync(join(folder, ".neo/skills/proposed/flaky-tests/SKILL.md"), `${DRAFT}more\n`);
    const c2 = w.forCandidate(skillTrialName("app", "flaky-tests"));
    if ("error" in c2) throw new Error(c2.error);
    expect(c2.harness().cfgHash).not.toBe(c.harness().cfgHash);
  });
});

describe("the gate tick", () => {
  function world(o: { scope?: "project" | "shared"; runs?: ReplayRun[]; gate?: LearnSkillsCfg["gate"]; paceOk?: boolean; entries?: GoldenEntry[]; now?: () => number; replayOn?: boolean } = {}) {
    const folder = mkdtempSync(join(tmpdir(), "gate-"));
    Bun.spawnSync(["git", "init", "-q", folder]);
    const draftDir = join(folder, ".neo/skills/proposed/flaky-tests");
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, "SKILL.md"), DRAFT);
    const ledger = openLedger(":memory:");
    ledger.recordEvent(SKILL_PROPOSED_EVENT, { folder, data: { todo: 7, project: "app", slug: "flaky-tests", scope: o.scope ?? "project", path: ".neo/skills/proposed/flaky-tests/SKILL.md" } });
    const batches: Array<{ only: number[]; candidate?: string }> = [];
    const entries = o.entries ?? [entry(1, "app", folder), entry(2, "app", folder), entry(3, "other", "/p/other")];
    const golden: GoldenGateDeps = {
      replay: () => readReplayCfg({ enabled: o.replayOn !== false, golden: { enabled: true, nightTokens: 1000, weekTokens: 5000, paceSource: "guard", runsPerEntry: 1 } }),
      ledger: { goldenEntries: () => entries.map((e) => entryToGoldenRow(e, 1)), replayRunsByHarness: () => o.runs ?? [], replaySpendSince: () => 0 },
      runner: () => ({ run: (_c, _l, opts) => (batches.push({ only: opts.only, ...(opts.candidate ? { candidate: opts.candidate } : {}) }), { batch: "x" }) }),
      harness: (candidate) => ({ sha: SHA, cfgHash: candidate ? TRIAL_CFG : LIVE_CFG }),
      guardHeld: () => o.paceOk === false,
      now: () => 1_000,
    };
    const cfg = (): LearnSkillsCfg => ({ ...LEARN_DEFAULTS.skills, gate: o.gate ?? "on" });
    const tick = () => skillGateTick({ cfg, golden, ledger, folderOf: () => folder, now: o.now ?? (() => 1_000) });
    return { folder, draftDir, ledger, batches, tick };
  }
  const won = [run(1, LIVE_CFG, "pass", 100), run(2, LIVE_CFG, "pass", 100), run(1, TRIAL_CFG, "pass", 50), run(2, TRIAL_CFG, "pass", 50)];
  const gateEvents = (l: ReturnType<typeof openLedger>) => l.listEvents({ kind: SKILL_GATE_EVENT }).map((e) => e.data);

  test("off by default: nothing runs", () => {
    expect(readLearnCfg(undefined).skills.gate).toBe("off");
    const w = world({ gate: "off" });
    w.tick();
    expect(w.batches).toEqual([]);
  });

  test("missing live runs first, then the trial runs, of the draft's project only; a hold starts nothing", () => {
    const w = world();
    w.tick();
    expect(w.batches).toEqual([{ only: [1, 2] }]);
    const t = world({ runs: [run(1, LIVE_CFG, "pass", 1), run(2, LIVE_CFG, "pass", 1)] });
    t.tick();
    expect(t.batches).toEqual([{ only: [1, 2], candidate: "skill:app:flaky-tests" }]);
    const held = world({ paceOk: false });
    held.tick();
    expect(held.batches).toEqual([]);
    const none = world({ entries: [entry(3, "other", "/p/other")] });
    none.tick();
    expect(none.batches).toEqual([]);
    expect(existsSync(none.draftDir)).toBe(true);
  });

  test("a batch that never grades is not restarted inside batchRetryHours, and after maxBatches the draft ends unproven", () => {
    let now = 1_000;
    const w = world({ now: () => now });
    w.tick();
    w.tick();
    expect(w.batches).toHaveLength(1);
    const cfgMax = LEARN_DEFAULTS.skills.maxBatches;
    for (let i = 1; i < cfgMax; i++) {
      now += LEARN_DEFAULTS.skills.batchRetryHours * 3_600_000 + 1;
      w.tick();
    }
    expect(w.batches).toHaveLength(cfgMax);
    now += LEARN_DEFAULTS.skills.batchRetryHours * 3_600_000 + 1;
    w.tick();
    expect(w.batches).toHaveLength(cfgMax);
    expect(gateEvents(w.ledger)).toEqual([expect.objectContaining({ result: "unproven" })]);
    expect(existsSync(w.draftDir)).toBe(true);
  });

  test("replay or golden runs off: nothing starts", () => {
    const w = world({ replayOn: false });
    expect(w.tick()).toContain("off");
    expect(w.batches).toEqual([]);
  });

  test("a won one-project skill goes live in the project, out of git, with a housekeeping line", () => {
    const w = world({ runs: won });
    w.tick();
    expect(readFileSync(join(w.folder, ".claude/skills/flaky-tests/SKILL.md"), "utf8")).toBe(DRAFT);
    expect(existsSync(w.draftDir)).toBe(false);
    expect(readFileSync(join(w.folder, ".git/info/exclude"), "utf8")).toContain("/.claude/skills/flaky-tests/");
    expect(gateEvents(w.ledger)).toEqual([expect.objectContaining({ result: "promoted", slug: "flaky-tests", project: "app" })]);
    const item = w.ledger.attentionRows("app", "learn")[0]!;
    expect(item.kind).toBe("skill_promoted");
    expect(attentionClass(item.kind)).toBe("housekeeping");
    w.tick();
    expect(gateEvents(w.ledger)).toHaveLength(1);
  });

  test("a won shared skill raises one card and is never installed by the engine", () => {
    const w = world({ scope: "shared", runs: won });
    w.tick();
    w.tick();
    expect(existsSync(join(w.folder, ".claude/skills/flaky-tests"))).toBe(false);
    expect(existsSync(w.draftDir)).toBe(true);
    const items = w.ledger.attentionRows("app", "learn");
    expect(items.map((i) => i.kind)).toEqual(["skill_shared"]);
    expect(attentionClass("skill_shared")).toBe("needs_you");
    expect(gateEvents(w.ledger)).toEqual([expect.objectContaining({ result: "card" })]);
  });

  test("a lost draft is deleted with its numbers recorded; observe records what it would do and changes nothing", () => {
    const lost = [run(1, LIVE_CFG, "pass", 100), run(2, LIVE_CFG, "pass", 100), run(1, TRIAL_CFG, "fail", 10), run(2, TRIAL_CFG, "pass", 10)];
    const w = world({ runs: lost });
    w.tick();
    expect(existsSync(w.draftDir)).toBe(false);
    expect(gateEvents(w.ledger)).toEqual([expect.objectContaining({ result: "lost", liveRate: 1, trialRate: 0.5 })]);

    const o = world({ runs: lost, gate: "observe" });
    o.tick();
    o.tick();
    expect(existsSync(o.draftDir)).toBe(true);
    expect(o.ledger.listEvents({ kind: "skill_gate_observed" }).map((e) => e.data)).toEqual([expect.objectContaining({ would: "lost" })]);
    const ob = world({ gate: "observe" });
    ob.tick();
    expect(ob.batches).toEqual([]);
  });
});

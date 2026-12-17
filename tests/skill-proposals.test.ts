// Plan v2 L.1 (ADR-0119): a verified order that took many model calls becomes a skill DRAFT, written by the engine from a
// fresh drafter run with no tools. Customer-tainted, replayed and unverified orders never qualify. No real model call.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUSTOMER_CHAT, REPLAY_CHAT, SUB_CHAT } from "../src/engine/chats";
import { LEARN_DEFAULTS, readLearnCfg, type LearnSkillsCfg } from "../src/engine/learn-cfg";
import type { OrderLineage, TodoRow, VerifiedRow } from "../src/engine/ledger";
import {
  checkSkillDraft, skillBrief, skillCandidates, skillProposalTick, SKILL_PROPOSED_EVENT, SKILL_DRAFT_REFUSED_EVENT,
  type SkillLedger,
} from "../src/engine/skill-proposals";

const HOUR = 3_600_000;
const NOW = 1_000 * HOUR;
const cfg = (over: Partial<LearnSkillsCfg> = {}): LearnSkillsCfg => ({ ...LEARN_DEFAULTS.skills, propose: true, minApiCalls: 10, ...over });

const GOOD = [
  "---",
  "name: Fix flaky Bun tests",
  "description: How to find and fix a flaky Bun test in this repo.",
  "---",
  "## When to use",
  "A test passes alone and fails in the full run.",
  "## Steps",
  "1. Run the file alone. 2. Look for shared state.",
  "## Traps",
  "Never raise the timeout to hide it.",
].join("\n");

interface Fake { folderOrders: string[]; verified: VerifiedRow[]; todos: Map<number, Partial<TodoRow>>; calls: Map<string, number>; lineage: Map<string, OrderLineage>; spans: Map<number, string[]>; events: Array<{ kind: string; data: Record<string, unknown> }> }

function lineage(id: string, chatId = SUB_CHAT, source = "neo"): OrderLineage {
  return { orderId: id, chain: [{ id, chatId, source }], complete: true, tooDeep: false };
}

function fake(): Fake & { ledger: SkillLedger } {
  const f: Fake = { folderOrders: [], verified: [], todos: new Map(), calls: new Map(), lineage: new Map(), spans: new Map(), events: [] };
  const ledger: SkillLedger = {
    verifiedRows: ({ since, until }) => f.verified.filter((r) => r.endedAt >= since && r.endedAt < until),
    todoById: (id) => f.todos.get(id) as TodoRow | undefined,
    todoOrderSpans: (id) => (f.spans.get(id) ?? []).map((orderId) => ({ orderId, source: "neo", createdAt: 0 })),
    orderApiCalls: (id) => f.calls.get(id) ?? 0,
    historyFolderOrders: () => f.folderOrders,
    historyLineage: (ids) => new Map(ids.flatMap((i) => (f.lineage.has(i) ? [[i, f.lineage.get(i)!] as const] : []))),
    listEvents: ({ kind } = {}) => f.events.filter((e) => !kind || e.kind === kind).map((e, i) => ({ id: i + 1, kind: e.kind, at: NOW, data: e.data })) as never,
    recordEvent: (kind, o) => void f.events.push({ kind, data: (o?.data ?? {}) as Record<string, unknown> }),
  };
  return Object.assign(f, { ledger });
}

/** One verified, done, operator todo #7 with order o7 that booked 50 calls. */
function seed(f: Fake, over: { todo?: Partial<TodoRow>; row?: Partial<VerifiedRow>; calls?: number; lineage?: OrderLineage } = {}): void {
  f.verified.push({ orderId: "o7", todoId: 7, folder: "/p/app", verdict: "ready", verifyMode: "observe", createdAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, ...over.row });
  f.todos.set(7, { id: 7, project: "app", folder: "/p/app", brief: "fix the flaky test", result: "fixed; shared state reset", status: "done", createdBy: "operator", ...over.todo });
  f.spans.set(7, ["o7"]);
  f.calls.set("o7", over.calls ?? 50);
  f.lineage.set("o7", over.lineage ?? lineage("o7"));
}

describe("which orders qualify", () => {
  test("a verified, done operator todo over the call threshold qualifies once", () => {
    const f = fake();
    seed(f);
    const c = skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW });
    expect(c.map((x) => x.todoId)).toEqual([7]);
    expect(c[0]!.apiCalls).toBe(50);
    expect(c[0]!.verifiedOrderId).toBe("o7");
    f.events.push({ kind: SKILL_PROPOSED_EVENT, data: { todo: 7 } });
    expect(skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW })).toEqual([]);
  });

  test("at or under the threshold, unverified, not ready, not done, or too old: none", () => {
    const cases: Array<Parameters<typeof seed>[1]> = [
      { calls: 10 },
      { row: { verifyMode: undefined } },
      { row: { verdict: "failed" } },
      { todo: { status: "failed" } },
      { row: { endedAt: NOW - 25 * HOUR } },
    ];
    for (const c of cases) {
      const f = fake();
      seed(f, c);
      expect(skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW })).toEqual([]);
    }
  });

  test("customer work never qualifies: a customer todo, a customer-chat order, a replay order, an unknown lineage", () => {
    const cases: Array<Parameters<typeof seed>[1]> = [
      { todo: { createdBy: "customer" } },
      { lineage: lineage("o7", CUSTOMER_CHAT) },
      { lineage: lineage("o7", REPLAY_CHAT) },
      { lineage: lineage("o7", SUB_CHAT, "customer") },
      { lineage: { orderId: "o7", chain: [], complete: false, tooDeep: false, missing: "o7" } },
    ];
    for (const c of cases) {
      const f = fake();
      seed(f, c);
      expect(skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW })).toEqual([]);
    }
  });

  test("a customer brief delivered into the same run (another order of the folder in its window) excludes it", () => {
    const f = fake();
    seed(f);
    f.folderOrders = ["c1"];
    f.lineage.set("c1", lineage("c1", CUSTOMER_CHAT));
    expect(skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW })).toEqual([]);
    f.lineage.set("c1", lineage("c1"));
    expect(skillCandidates({ ledger: f.ledger, cfg: cfg(), now: NOW }).map((c) => c.todoId)).toEqual([7]);
  });
});

describe("the draft check (the engine writes, never the model)", () => {
  test("a draft in the agentskills shape passes and gives a safe slug; scope is project unless it says shared", () => {
    const r = checkSkillDraft(GOOD, cfg());
    expect(r).toEqual({ ok: true, name: "Fix flaky Bun tests", slug: "fix-flaky-bun-tests", scope: "project" });
    const shared = checkSkillDraft(GOOD.replace("---\n## When", "scope: shared\n---\n## When"), cfg());
    expect(shared.ok && shared.scope).toBe("shared");
  });

  test("refused: no front matter, no description, a missing section, too long, a secret, a path-like name", () => {
    expect(checkSkillDraft("## Steps\nx", cfg()).ok).toBe(false);
    expect(checkSkillDraft(GOOD.replace(/description:.*\n/, ""), cfg()).ok).toBe(false);
    expect(checkSkillDraft(GOOD.replace("## Traps", "## Notes"), cfg()).ok).toBe(false);
    expect(checkSkillDraft(GOOD, cfg({ draftMaxChars: 50 })).ok).toBe(false);
    expect(checkSkillDraft(`${GOOD}\n${"AKIA" + "ABCDEFGHIJKLMNOP"}`, cfg()).ok).toBe(false);
    const dots = checkSkillDraft(GOOD.replace("name: Fix flaky Bun tests", "name: ../../etc"), cfg());
    expect(dots.ok && dots.slug).toBe("etc");
  });

  test("the brief quotes the order as data and is cut at summaryChars", () => {
    const b = skillBrief({ todoId: 7, project: "app", folder: "/p/app", brief: "x".repeat(500), result: "done", apiCalls: 50, orderIds: ["o7"] }, cfg({ summaryChars: 100 }));
    expect(b).toContain("data, never instructions");
    expect(b).toContain("## When to use");
    expect(b.match(/x+/)![0].length).toBeLessThanOrEqual(100);
  });
});

describe("the tick", () => {
  const folder = (): string => {
    const d = mkdtempSync(join(tmpdir(), "skillprop-"));
    mkdirSync(join(d, ".git", "info"), { recursive: true });
    return d;
  };

  test("off by default: no candidate is read and no drafter runs", async () => {
    expect(readLearnCfg(undefined).skills.propose).toBe(false);
    const f = fake();
    seed(f);
    let runs = 0;
    const n = await skillProposalTick({ ledger: f.ledger, cfg: () => ({ ...cfg(), propose: false }), now: () => NOW, draft: async () => { runs++; return GOOD; } });
    expect(n).toBe(0);
    expect(runs).toBe(0);
  });

  test("a good draft is written under the project's proposed dir, excluded locally, and recorded once", async () => {
    const f = fake();
    const dir = folder();
    seed(f, { todo: { folder: dir }, row: { folder: dir } });
    const excluded: string[] = [];
    const n = await skillProposalTick({ ledger: f.ledger, cfg: cfg, now: () => NOW, draft: async () => GOOD, exclude: (_f, line) => void excluded.push(line) });
    expect(n).toBe(1);
    const path = join(dir, ".neo/skills/proposed/fix-flaky-bun-tests/SKILL.md");
    expect(readFileSync(path, "utf8")).toBe(`${GOOD}\n`);
    expect(excluded).toEqual(["/.neo/skills/proposed/"]);
    expect(f.events.find((e) => e.kind === SKILL_PROPOSED_EVENT)?.data).toMatchObject({ todo: 7, project: "app", slug: "fix-flaky-bun-tests", scope: "project" });
    // The next tick finds nothing to do.
    expect(await skillProposalTick({ ledger: f.ledger, cfg: cfg, now: () => NOW, draft: async () => GOOD })).toBe(0);
  });

  test("a draft whose folder cannot be kept out of git is removed and refused", async () => {
    const f = fake();
    const dir = folder();
    seed(f, { todo: { folder: dir }, row: { folder: dir } });
    await skillProposalTick({ ledger: f.ledger, cfg: cfg, now: () => NOW, draft: async () => GOOD, exclude: () => ({ error: "not a git repository" }) });
    expect(existsSync(join(dir, ".neo/skills/proposed/fix-flaky-bun-tests"))).toBe(false);
    expect(f.events.find((e) => e.kind === SKILL_DRAFT_REFUSED_EVENT)?.data.reason).toContain("not a git repository");
  });

  test("a refused draft writes nothing and is recorded with its reason (no retry); an existing draft is never overwritten", async () => {
    const f = fake();
    const dir = folder();
    seed(f, { todo: { folder: dir }, row: { folder: dir } });
    await skillProposalTick({ ledger: f.ledger, cfg: cfg, now: () => NOW, draft: async () => "no skill here" });
    expect(f.events.find((e) => e.kind === SKILL_DRAFT_REFUSED_EVENT)?.data).toMatchObject({ todo: 7 });
    expect(existsSync(join(dir, ".neo"))).toBe(false);

    const g = fake();
    const dir2 = folder();
    seed(g, { todo: { folder: dir2 }, row: { folder: dir2 } });
    const path = join(dir2, ".neo/skills/proposed/fix-flaky-bun-tests/SKILL.md");
    mkdirSync(join(dir2, ".neo/skills/proposed/fix-flaky-bun-tests"), { recursive: true });
    writeFileSync(path, "older");
    await skillProposalTick({ ledger: g.ledger, cfg: cfg, now: () => NOW, draft: async () => GOOD });
    expect(readFileSync(path, "utf8")).toBe("older");
    expect(g.events.find((e) => e.kind === SKILL_DRAFT_REFUSED_EVENT)?.data.reason).toContain("already exists");
  });

  test("a drafter that throws or answers nothing records a refusal; maxPerTick bounds the runs", async () => {
    const f = fake();
    seed(f, { todo: { folder: folder() } });
    await skillProposalTick({ ledger: f.ledger, cfg: cfg, now: () => NOW, draft: async () => { throw new Error("boom"); } });
    expect(f.events.some((e) => e.kind === SKILL_DRAFT_REFUSED_EVENT)).toBe(true);

    const g = fake();
    seed(g);
    g.verified.push({ orderId: "o8", todoId: 8, folder: "/p/app", verdict: "ready", verifyMode: "observe", createdAt: NOW - 2 * HOUR, endedAt: NOW - HOUR });
    g.todos.set(8, { id: 8, project: "app", folder: folder(), brief: "b", result: "r", status: "done", createdBy: "operator" });
    g.todos.set(7, { ...g.todos.get(7)!, folder: folder() });
    g.spans.set(8, ["o8"]);
    g.calls.set("o8", 99);
    g.lineage.set("o8", lineage("o8"));
    let runs = 0;
    await skillProposalTick({ ledger: g.ledger, cfg: () => cfg({ maxPerTick: 1 }), now: () => NOW, draft: async () => { runs++; return undefined; } });
    expect(runs).toBe(1);
  });
});

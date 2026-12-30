// Plan v2 T.3: one daily brief. The attention digest grows the sections of 12 Nov plan 3.2 + 3.3 (decisions
// older than 48 h, FYI notes closed after 7 days, old requests weekly), the pace seam, overnight runs and the
// race line. Script only: no model call. Off by default = the digest is exactly today's.
import { test, expect } from "bun:test";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { raise, type AttentionDraft } from "../src/engine/attention";
import { runDigest } from "../src/engine/attention-actions";
import { DEFAULT_BRIEF_CFG, readBriefCfg, briefSections, gatherBrief, briefKeepsDecision, type BriefCfg } from "../src/engine/daily-brief";
import { raceSummary, type GoldenReport } from "../src/engine/golden-report";
import { resolveSecretaryLoop, SECRETARY } from "../src/engine/loops";
import { openDecisionsRule } from "../src/engine/loop-gate";

const H = 3_600_000, DAY = 24 * H;
const on = (over: Partial<BriefCfg> = {}): BriefCfg => ({ ...DEFAULT_BRIEF_CFG, enabled: true, ...over });
const note = (over: Partial<AttentionDraft>): AttentionDraft => ({ project: "gold", folder: "/home/gold", source: "note", kind: "note_fyi", key: "k", title: "t", severity: "normal", ...over });

test("defaults: off; readBriefCfg keeps valid fields only", () => {
  expect(DEFAULT_BRIEF_CFG.enabled).toBe(false);
  expect(readBriefCfg(undefined)).toEqual(DEFAULT_BRIEF_CFG);
  expect(readBriefCfg({ enabled: true, decisionAgeHours: 24, fyiCloseDays: 0, requestAgeDays: 3, weeklyDay: 5, maxItems: 2 }))
    .toEqual({ enabled: true, decisionAgeHours: 24, fyiCloseDays: 0, requestAgeDays: 3, weeklyDay: 5, maxItems: 2 });
  expect(readBriefCfg({ decisionAgeHours: -1, weeklyDay: 9, maxItems: 0 })).toEqual(DEFAULT_BRIEF_CFG);
});

test("briefSections: old decisions, closed FYI notes, weekly requests, pace, overnight, race — numbers LTR-isolated", () => {
  const lines = briefSections({
    oldDecisions: [{ id: "abcdef12", project: "gold", question: "Ship the release?", ageHours: 72 }],
    fyiClosed: 3,
    oldRequests: [{ id: 41, from: "acme", to: "gold", title: "add the export", ageDays: 9 }],
    overnight: { loops: { done: 2, gated: 5 }, todosDone: 4, todosFailed: 1 },
    pace: "pace: 41% of the week used, on pace",
    race: "race gold: Neo one-run 80%",
  }, on({ maxItems: 5 }));
  expect(lines).toEqual([
    "⏳ decisions waiting over ⁦48⁩ h: ⁦1⁩",
    "  [gold] Ship the release? — ⁦72⁩ h (dec:abcdef12)",
    "🗂 FYI notes closed after ⁦7⁩ days: ⁦3⁩",
    "📬 requests open over ⁦7⁩ days: ⁦1⁩",
    "  #⁦41⁩ acme → gold: add the export — ⁦9⁩ d",
    "🌒 since the last brief: todos ⁦4⁩ done, ⁦1⁩ failed · loops done ⁦2⁩, gated ⁦5⁩",
    "pace: 41% of the week used, on pace",
    "race gold: Neo one-run 80%",
  ]);
  // Empty input: nothing to add.
  expect(briefSections({ oldDecisions: [], fyiClosed: 0, oldRequests: [], overnight: { loops: {}, todosDone: 0, todosFailed: 0 } }, on())).toEqual([]);
});

test("briefSections caps each list at maxItems with a count of the rest", () => {
  const many = Array.from({ length: 4 }, (_, i) => ({ id: `d${i}xxxxxx`, question: `q${i}`, ageHours: 50 }));
  const lines = briefSections({ oldDecisions: many, fyiClosed: 0, oldRequests: [], overnight: { loops: {}, todosDone: 0, todosFailed: 0 } }, on({ maxItems: 2 }));
  expect(lines.length).toBe(4);
  expect(lines[3]).toBe("  … +⁦2⁩ more — /decisions");
});

function seed(l: Ledger, now: number): void {
  l.openDecision({ kind: "decision", question: "old one?", project: "gold", folder: "/home/gold", options: [] } as never, now - 72 * H);
  l.openDecision({ kind: "decision", question: "new one?", project: "gold", folder: "/home/gold", options: [] } as never, now - 2 * H);
  raise(l, note({ key: "f-old", title: "old fyi" }), now - 9 * DAY);
  raise(l, note({ key: "f-new", title: "new fyi" }), now - 1 * DAY);
  raise(l, note({ key: "r-old", kind: "note_request", title: "old request", fromProject: "acme" }), now - 10 * DAY);
}

test("gatherBrief: picks decisions over the age, closes old FYI notes through the notes path, lists old requests only on the weekly day", async () => {
  const l = openLedger(":memory:");
  const thursday = new Date(2026, 10, 19, 8, 0).getTime(); // 19 Nov 2026 is a Thursday
  seed(l, thursday);
  const closed: number[] = [];
  const notes = { resolve: async (_p: string, id: number) => { closed.push(id); return { ok: true, text: "" }; } };
  const b = await gatherBrief({ ledger: l, notes }, on({ weeklyDay: 1 }), thursday, thursday - DAY);
  expect(b.oldDecisions.map((d) => d.question)).toEqual(["old one?"]);
  expect(b.fyiClosed).toBe(1);
  expect(closed.length).toBe(1);
  expect(b.oldRequests).toEqual([]); // not Monday
  const b2 = await gatherBrief({ ledger: l, notes }, on({ weeklyDay: 4 }), thursday, thursday - DAY);
  expect(b2.oldRequests.map((r) => r.title)).toEqual(["old request"]);
  // fyiCloseDays 0 = never close.
  closed.length = 0;
  expect((await gatherBrief({ ledger: l, notes }, on({ fyiCloseDays: 0 }), thursday, thursday - DAY)).fyiClosed).toBe(0);
  expect(closed).toEqual([]);
});

test("runDigest with the brief on: ONE message carries the sections; off: today's text exactly", async () => {
  const eight = new Date(2026, 10, 19, 8, 0, 10).getTime();
  const sends = async (cfg: BriefCfg | undefined): Promise<string> => {
    const l = openLedger(":memory:");
    seed(l, eight);
    const sent: string[] = [];
    await runDigest({ ledger: l, digestAt: "0 8 * * *", maxLines: 30, send: async (t: string) => void sent.push(t), ...(cfg ? { brief: { cfg, notes: { resolve: async () => ({ ok: true, text: "" }) }, pace: () => "pace: on pace" } } : {}) }, eight);
    expect(sent.length).toBe(1);
    return sent[0]!;
  };
  const off = await sends(undefined);
  expect(off).not.toContain("decisions waiting");
  expect(await sends(DEFAULT_BRIEF_CFG)).toBe(off);
  const text = await sends(on());
  expect(text.startsWith(off.split("\n")[0]!)).toBe(true);
  expect(text).toContain("old one?");
  expect(text).toContain("pace: on pace");
});

test("brief on: the secretary leaves decisions older than the age to the brief (no separate reminders)", () => {
  const l = openLedger(":memory:");
  const now = Date.now();
  seed(l, now);
  const cfg = { brief: on(), companyFolder: "/c", secretaryCron: "0 * * * *", secretaryStaleHours: 24 } as never;
  const loop = resolveSecretaryLoop(SECRETARY, cfg);
  const r = resolveSecretaryLoop(loop, cfg, l, now);
  expect(r.prompt).toContain("new one?");
  expect(r.prompt).not.toContain("old one?");
  const reminded = l.listOpenDecisions().map((d) => [d.question, d.reminderCount]);
  expect(reminded).toEqual([["old one?", 0], ["new one?", 1]]);
  expect(briefKeepsDecision(on(), { createdAt: now - 72 * H }, now)).toBe(true);
  expect(briefKeepsDecision(DEFAULT_BRIEF_CFG, { createdAt: now - 72 * H }, now)).toBe(false);
  const onlyOld = openLedger(":memory:");
  onlyOld.openDecision({ kind: "decision", project: "gold", folder: "/fixture/gold", question: "old one?" }, now - 72 * H);
  onlyOld.openDecision({
    kind: "decision", project: "gold", folder: "/fixture/gold", question: "tainted", tainted: true,
  }, now - H);
  const scheduled = { now, scheduled: true };
  expect(openDecisionsRule(loop, onlyOld, { ...scheduled, brief: on() }).fire).toBe(false);
  const fire = openDecisionsRule(loop, onlyOld, scheduled);
  expect(fire.fire).toBe(true);
  expect(fire).toMatchObject({ decisions: [{ question: "old one?" }] });
  const unrelated = { ...loop, secretary: false, folder: "/fixture/another-project" };
  expect(openDecisionsRule(unrelated, onlyOld, scheduled).fire).toBe(false);
});

test("raceSummary: one line per harness from the report totals", () => {
  const s = (rate: number | null, tpv: number | null) => ({ oneRunRate: rate, tokensPerVerified: tpv }) as never;
  const r = { cohort: "neo", entries: 2, harnesses: [
    { key: "a", harnessSha: "abc", total: s(0.8, 1200) },
    { key: "b", harnessSha: "cc-2.1", total: s(0.5, null) },
  ] } as unknown as GoldenReport;
  expect(raceSummary(r)).toBe("🏁 race neo: Neo one-run ⁦80%⁩, tokens per verified order ⁦1200⁩ · plain Claude Code one-run ⁦50%⁩, tokens per verified order n/a");
  expect(raceSummary({ cohort: "neo", entries: 0, harnesses: [] })).toBeUndefined();
});

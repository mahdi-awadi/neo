// Plan v2 L.4 (ADR-0119): one small file of the operator's stated preferences, each line with its source and date. The
// engine builds it from facts (the operator's typed corrections, the dated operator lines of the CLAUDE.md files), loads
// it into the company session and the dispatch preamble (never customer or replay work), and a monthly check against the
// same facts drops the lines whose source is gone. No file configured = today's prompt, byte for byte.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleBrief } from "../src/engine/brief-sections";
import { LEARN_DEFAULTS, readLearnCfg, type OperatorModelCfg } from "../src/engine/learn-cfg";
import type { CorrectionRow } from "../src/engine/ledger";
import {
  buildProfileLines, checkProfileLines, configureOperatorProfile, operatorProfileBlock, operatorProfileTick, parseProfile, profileFor,
  renderProfile, type ProfileFacts, type ProfileLine,
} from "../src/engine/operator-profile";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 19);
const cfg = (over: Partial<OperatorModelCfg> = {}): OperatorModelCfg => ({ ...LEARN_DEFAULTS.operatorModel, file: "data/operator-profile.md", ...over });

afterEach(() => configureOperatorProfile(undefined));

describe("the file", () => {
  test("each line needs a source and a date; other lines are dropped", () => {
    const text = [
      "# Operator preferences",
      "- Numbers stay left to right in Arabic UI. (source: file:/root/.claude/CLAUDE.md, 2026-09-18)",
      "- Never push without asking. (source: correction:12, 2026-11-03)",
      "- A line with no source.",
      "- Bad date. (source: correction:13, yesterday)",
      "- Unknown kind. (source: rumour:1, 2026-11-03)",
    ].join("\n");
    expect(parseProfile(text)).toEqual([
      { text: "Numbers stay left to right in Arabic UI.", source: "file:/root/.claude/CLAUDE.md", date: "2026-09-18" },
      { text: "Never push without asking.", source: "correction:12", date: "2026-11-03" },
    ]);
    const lines = parseProfile(text);
    expect(parseProfile(renderProfile(lines))).toEqual(lines);
  });

  test("the block: off (no file) gives nothing; on it is cut at maxLines and maxBytes", () => {
    const lines: ProfileLine[] = Array.from({ length: 50 }, (_, i) => ({ text: `Preference ${i}.`, source: `correction:${i}`, date: "2026-11-01" }));
    expect(operatorProfileBlock(cfg({ file: "" }), () => renderProfile(lines))).toBeUndefined();
    const b = operatorProfileBlock(cfg({ maxLines: 3 }), () => renderProfile(lines))!;
    expect(b.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(3);
    expect(Buffer.byteLength(operatorProfileBlock(cfg({ maxLines: 50, maxBytes: 300 }), () => renderProfile(lines))!)).toBeLessThanOrEqual(300);
    expect(operatorProfileBlock(cfg(), () => undefined)).toBeUndefined();
    expect(operatorProfileBlock(cfg(), () => "no valid line")).toBeUndefined();
  });
});

describe("where it is loaded", () => {
  test("own work on a fresh start only: never customer work, a replay or a resumed session", () => {
    configureOperatorProfile(() => "## Operator preferences\n- x (source: correction:1, 2026-11-01)");
    expect(profileFor({ customer: false, replay: false, resumed: false })).toContain("Operator preferences");
    expect(profileFor({ customer: true, replay: false, resumed: false })).toBeUndefined();
    expect(profileFor({ customer: false, replay: true, resumed: false })).toBeUndefined();
    expect(profileFor({ customer: false, replay: false, resumed: true })).toBeUndefined();
    configureOperatorProfile(undefined);
    expect(profileFor({ customer: false, replay: false, resumed: false })).toBeUndefined();
  });

  test("assembleBrief: no profile = today's bytes; a profile goes in front of the brief, and in the system body", () => {
    const parts = { size: "quick" as const, task: "do it" };
    const plain = assembleBrief(parts, "brief", "claude").prompt;
    expect(assembleBrief({ ...parts, profile: undefined }, "brief", "claude").prompt).toBe(plain);
    expect(assembleBrief({ ...parts, profile: "PROFILE" }, "brief", "claude").prompt).toBe(`PROFILE\n\n${plain}`);
    const sys = assembleBrief({ ...parts, profile: "PROFILE" }, "system", "claude");
    expect(sys.prompt).toContain("PROFILE");
    expect(assembleBrief(parts, "system", "claude").prompt).not.toContain("PROFILE");
  });
});

describe("built from facts and checked against them", () => {
  const corr = (o: Partial<CorrectionRow>): CorrectionRow => ({ id: 1, kind: "typed", project: "neo", groupKey: "text|neo", at: NOW - DAY, ...o });
  const facts = (o: Partial<ProfileFacts> = {}): ProfileFacts => ({
    corrections: [corr({ id: 3, note: "Commit locally, never push." }), corr({ id: 4, kind: "deny", note: "not typed" }), corr({ id: 5, note: "Commit locally, never push.", outcome: "rejected" })],
    files: [{ path: "/root/.claude/CLAUDE.md", text: "- In RTL UI every number stays left-to-right (operator, 2026-09-18).\n- Some rule with no stamp.\n" }],
    decisions: new Map([["d1", "answered"]]),
    ...o,
  });

  test("the builder keeps typed corrections (not rejected) and the dated operator lines of the instruction files", () => {
    expect(buildProfileLines(facts(), NOW)).toEqual([
      { text: "In RTL UI every number stays left-to-right (operator, 2026-09-18).", source: "file:/root/.claude/CLAUDE.md", date: "2026-09-18" },
      { text: "Commit locally, never push.", source: "correction:3", date: "2026-11-18" },
    ]);
  });

  test("the check drops a line whose source is gone, rejected, dismissed or out of date; the rest stay", () => {
    const lines: ProfileLine[] = [
      { text: "Commit locally, never push.", source: "correction:3", date: "2026-11-18" },
      { text: "gone", source: "correction:99", date: "2026-11-18" },
      { text: "rejected", source: "correction:5", date: "2026-11-18" },
      { text: "In RTL UI every number stays left-to-right (operator, 2026-09-18).", source: "file:/root/.claude/CLAUDE.md", date: "2026-09-18" },
      { text: "A rule that was removed from the file.", source: "file:/root/.claude/CLAUDE.md", date: "2026-09-18" },
      { text: "decided", source: "decision:d1", date: "2026-11-01" },
      { text: "dismissed", source: "decision:d2", date: "2026-11-01" },
      { text: "too old", source: "correction:3", date: "2025-01-01" },
    ];
    const r = checkProfileLines(lines, facts(), NOW, cfg({ staleDays: 365 }));
    expect(r.kept.map((l) => l.text)).toEqual(["Commit locally, never push.", "In RTL UI every number stays left-to-right (operator, 2026-09-18).", "decided"]);
    expect(r.dropped.map((d) => d.line.text)).toEqual(["gone", "rejected", "A rule that was removed from the file.", "dismissed", "too old"]);
  });

  test("the tick: off by default; on it writes the file once per checkEveryDays and records what it dropped", () => {
    expect(readLearnCfg(undefined).operatorModel.file).toBe("");
    const root = mkdtempSync(join(tmpdir(), "opm-"));
    const events: Array<{ kind: string; data: unknown }> = [];
    const meta = new Map<string, unknown>();
    const deps = (c: OperatorModelCfg, now = NOW) => ({
      cfg: () => c, root, now: () => now, facts: () => facts(),
      ledger: { recordEvent: (kind: string, o?: { data?: unknown }) => void events.push({ kind, data: o?.data }), getMeta: (k: string) => (meta.has(k) ? { value: meta.get(k), updatedAt: 0 } : undefined), setMeta: (k: string, v: unknown) => void meta.set(k, v) },
    });
    expect(operatorProfileTick(deps(cfg({ file: "" })) as never)).toBe(false);
    writeFileSync(join(root, "seed.md"), "");
    const c = cfg({ file: "seed.md" });
    writeFileSync(join(root, "seed.md"), renderProfile([{ text: "gone", source: "correction:99", date: "2026-11-18" }]));
    expect(operatorProfileTick(deps(c) as never)).toBe(true);
    const text = readFileSync(join(root, "seed.md"), "utf8");
    expect(text).toContain("Commit locally, never push.");
    expect(text).not.toContain("gone");
    expect(events.at(-1)).toMatchObject({ kind: "operator_profile_checked", data: { kept: 0, dropped: 1, added: 2 } });
    expect(operatorProfileTick(deps(c, NOW + DAY) as never)).toBe(false);
    expect(operatorProfileTick(deps(c, NOW + 31 * DAY) as never)).toBe(true);
  });
});

describe("wrapped rules and the file name", () => {
  test("a bullet wrapped over lines is one whole rule, and the check finds it again", () => {
    const text = "# Rules\n\n- Never push without a fresh approval for the action\n  and its downstream effects (operator, 2026-11-03).\n- Next rule with no stamp.\n";
    const facts: ProfileFacts = { corrections: [], files: [{ path: "/x/CLAUDE.md", text }], decisions: new Map() };
    const lines = buildProfileLines(facts, NOW);
    expect(lines.map((l) => l.text)).toEqual(["Never push without a fresh approval for the action and its downstream effects (operator, 2026-11-03)."]);
    expect(checkProfileLines(lines, facts, NOW, { staleDays: 0 }).kept).toHaveLength(1);
  });
  test("the profile file can never be an instruction file", () => {
    for (const file of ["CLAUDE.md", "x/CLAUDE.local.md", "AGENTS.md", ".claude/x.md", "data/.claude/p.md"]) {
      expect(readLearnCfg({ operatorModel: { file } }).operatorModel.file).toBe("");
    }
  });
});

// W7 (ADR-0100, spec §15): config `autoMemory` and `corrections` — a value of the right type and range is
// kept, anything else is its default, key by key; 0 means "no limit" where §15 says so. `memory.*` is retired.
import { describe, expect, test } from "bun:test";
import {
  AUTO_MEMORY_DEFAULTS, CORRECTIONS_DEFAULTS, readAutoMemoryCfg, readCorrectionsCfg, retiredMemoryKeys,
} from "../src/engine/learn-cfg";

describe("readAutoMemoryCfg", () => {
  test("defaults are §15's; no section or a non-object gives them", () => {
    expect(AUTO_MEMORY_DEFAULTS).toEqual({
      indexMaxLines: 200, indexMaxBytes: 25_000, nearRatio: 0.9, health: true, showChars: 2000,
      trashDir: "data/memory-trash", correctionsHeading: "Operator corrections",
      tidy: { cron: "", keepTypes: ["feedback", "user"], maxNoteChanges: 0, maxTokens: 300_000, proposalDir: "data/proposals", keepDays: 90 },
    });
    for (const raw of [undefined, null, "x", [], 5]) expect(readAutoMemoryCfg(raw)).toEqual(AUTO_MEMORY_DEFAULTS);
  });
  test("good values are kept, the rest stays default", () => {
    const c = readAutoMemoryCfg({ indexMaxLines: 150, nearRatio: 0.5, health: false, tidy: { cron: "0 3 * * 0", maxNoteChanges: 5, keepTypes: ["feedback"] } });
    expect(c.indexMaxLines).toBe(150);
    expect(c.nearRatio).toBe(0.5);
    expect(c.health).toBe(false);
    expect(c.indexMaxBytes).toBe(25_000);
    expect(c.tidy).toEqual({ ...AUTO_MEMORY_DEFAULTS.tidy, cron: "0 3 * * 0", maxNoteChanges: 5, keepTypes: ["feedback"] });
  });
  test("each bad value keeps its default (wrong type, negative, zero where a limit is needed, bad cron, unknown type)", () => {
    const c = readAutoMemoryCfg({
      indexMaxLines: -1, indexMaxBytes: "big", nearRatio: 1.5, health: "yes", showChars: 0, trashDir: "", correctionsHeading: 3,
      tidy: { cron: "not a cron", keepTypes: ["feedback", "nonsense"], maxNoteChanges: -2, maxTokens: 1.5, proposalDir: [], keepDays: -1 },
    });
    expect(c).toEqual(AUTO_MEMORY_DEFAULTS);
  });
  test("0 is kept where it means no limit; a path escaping data/ is not a folder name", () => {
    expect(readAutoMemoryCfg({ tidy: { maxNoteChanges: 0 } }).tidy.maxNoteChanges).toBe(0);
    expect(readAutoMemoryCfg({ trashDir: "../outside", tidy: { proposalDir: "/etc" } })).toEqual(AUTO_MEMORY_DEFAULTS);
  });
});

describe("readCorrectionsCfg", () => {
  test("defaults are §15's; no section gives them", () => {
    expect(CORRECTIONS_DEFAULTS).toEqual({
      record: true, followUpWindowMs: 0, minRepeats: 2, lookbackDays: 30, rejectCooldownDays: 30, maxProposalsPerRun: 0,
      textMaxChars: 600, ruleMaxChars: 600, kinds: ["rule_line", "check", "policy_rule"], verifyChecks: true,
      review: { cron: "0 9 * * 1", maxTokens: 200_000 }, minOrders: 1, goldenCheck: false, probationDays: 14,
    });
    for (const raw of [undefined, null, "x", []]) expect(readCorrectionsCfg(raw)).toEqual(CORRECTIONS_DEFAULTS);
  });
  test("good values are kept", () => {
    const c = readCorrectionsCfg({ record: false, followUpWindowMs: 60_000, minRepeats: 3, kinds: ["check"], review: { cron: "0 8 * * 2" } });
    expect(c).toEqual({ ...CORRECTIONS_DEFAULTS, record: false, followUpWindowMs: 60_000, minRepeats: 3, kinds: ["check"], review: { ...CORRECTIONS_DEFAULTS.review, cron: "0 8 * * 2" } });
  });
  test("each bad value keeps its default (minRepeats must be at least 1, unknown kind, bad cron)", () => {
    const c = readCorrectionsCfg({
      record: 1, followUpWindowMs: -5, minRepeats: 0, lookbackDays: "30", rejectCooldownDays: -1, maxProposalsPerRun: -1,
      textMaxChars: 0, ruleMaxChars: 1.2, kinds: ["rule_line", "allow_all"], verifyChecks: null, review: { cron: "x y", maxTokens: -1 },
    });
    expect(c).toEqual(CORRECTIONS_DEFAULTS);
  });
});

describe("retiredMemoryKeys", () => {
  test("lists the memory.* keys a config.json still sets; none when there is no section", () => {
    expect(retiredMemoryKeys(undefined)).toEqual([]);
    expect(retiredMemoryKeys({})).toEqual([]);
    expect(retiredMemoryKeys({ scopes: ["/a"], snapshotRatio: 0.1 })).toEqual(["memory.scopes", "memory.snapshotRatio"]);
  });
  test("a memory value that is not an object is itself a retired key", () => {
    expect(retiredMemoryKeys(true)).toEqual(["memory"]);
    expect(retiredMemoryKeys([])).toEqual(["memory"]);
    expect(retiredMemoryKeys(null)).toEqual([]);
  });
});

// F.6 — the new kinds and actions exist in the type-level lists the engine checks at runtime.
import { QUERY_KINDS, SOURCE_KINDS } from "../src/engine/history/defaults";
import { isAttentionAction } from "../src/engine/attention-actions";
import { isEvidenceKind, isRequiredKind } from "../src/engine/verdict";

describe("F.6 new kinds and actions", () => {
  test("QUERY_KINDS and SOURCE_KINDS hold the six new kinds", () => {
    for (const k of ["incident", "cause", "commit", "adr", "term", "memory"]) {
      expect(SOURCE_KINDS as readonly string[]).toContain(k);
      expect(QUERY_KINDS as readonly string[]).toContain(k);
    }
  });
  test("AttentionAction holds apply and tidy", () => {
    expect(isAttentionAction("apply")).toBe(true);
    expect(isAttentionAction("tidy")).toBe(true);
    expect(isAttentionAction("bogus")).toBe(false);
  });
  test("RequiredKind and EvidenceKind hold trailers", () => {
    expect(isRequiredKind("trailers")).toBe(true);
    expect(isEvidenceKind("trailers")).toBe(true);
    expect(isRequiredKind("bogus")).toBe(false);
  });
});

describe("readLearnCfg (plan v2 L, ADR-0119)", () => {
  test("defaults keep today's behaviour: no drafts; a bad value keeps its default, key by key", async () => {
    const { LEARN_DEFAULTS, readLearnCfg } = await import("../src/engine/learn-cfg");
    for (const raw of [undefined, null, "x", [], 5]) expect(readLearnCfg(raw)).toEqual(LEARN_DEFAULTS as never);
    expect(LEARN_DEFAULTS.skills.propose).toBe(false);
    const c = readLearnCfg({ skills: { propose: true, minApiCalls: 0, dir: "../x", model: " ", maxPerTick: 0 } });
    expect(c.skills.propose).toBe(true);
    expect(c.skills.minApiCalls).toBe(0);
    expect(c.skills.maxPerTick).toBe(0);
    expect(c.skills.dir).toBe(LEARN_DEFAULTS.skills.dir);
    expect(c.skills.model).toBe(LEARN_DEFAULTS.skills.model);
  });
});

describe("readLearnCfg operatorModel (plan v2 L.4)", () => {
  test("off by default; a path with .. or an absolute path keeps the default; good values are kept", async () => {
    const { readLearnCfg } = await import("../src/engine/learn-cfg");
    expect(readLearnCfg(undefined).operatorModel.file).toBe("");
    expect(readLearnCfg({ operatorModel: { file: "../x" } }).operatorModel.file).toBe("");
    expect(readLearnCfg({ operatorModel: { file: "/etc/x" } }).operatorModel.file).toBe("");
    const c = readLearnCfg({ operatorModel: { file: "data/operator-profile.md", maxLines: 10, staleDays: 0, instructionFiles: ["a.md"] } }).operatorModel;
    expect([c.file, c.maxLines, c.staleDays, c.instructionFiles]).toEqual(["data/operator-profile.md", 10, 0, ["a.md"]]);
  });
});

describe("readLearnCfg traceReview (plan v2 L.6)", () => {
  test("off by default; good values kept, bad ones default", async () => {
    const { LEARN_DEFAULTS, readLearnCfg } = await import("../src/engine/learn-cfg");
    expect(LEARN_DEFAULTS.traceReview.enabled).toBe(false);
    const c = readLearnCfg({ traceReview: { enabled: true, maxPatterns: 2, slowMinutes: 0, model: "" } }).traceReview;
    expect([c.enabled, c.maxPatterns, c.slowMinutes, c.model]).toEqual([true, 2, LEARN_DEFAULTS.traceReview.slowMinutes, "opus"]);
  });
});

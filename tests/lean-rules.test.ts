// ADR-0126 step 3a: the two brief knobs `briefs.rules` ("full" | "lean") and `briefs.finalReview` (boolean), their
// plumbing and their scope. The lean TEXT is step 3b; here only the plumbing is proved: defaults, fail-closed reads,
// the rules hash, the final-review clause, the scope (Claude own-work dispatch and loop briefs only) and the replay patch.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchToProject, rulesHash, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createLedgerMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { readBriefsCfg, readSubagentsCfg, type BriefsCfg } from "../src/engine/efficiency-cfg";
import { applyCandidate } from "../src/engine/efficiency-boot";
import { bigHead, LOOP_PUSH_RULE, PUSH_RULE, plannerPrompt, implementerPrompt, searcherPrompt, type RuleOpts } from "../src/engine/standing-rules";
import { sizedBrief } from "../src/engine/brief-sections";
import { loopBriefBuilder, loopRuleOpts } from "../src/engine/loops";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";

const FINAL_REVIEW = "one final `planner` review before claiming done";

test("config: rules defaults to full, finalReview to true; a bad value fails closed to the default", () => {
  expect(readBriefsCfg(undefined)).toMatchObject({ rules: "full", finalReview: true });
  expect(readBriefsCfg({ rules: "lean", finalReview: false })).toMatchObject({ rules: "lean", finalReview: false });
  expect(readBriefsCfg({ rules: "short", finalReview: "no" })).toMatchObject({ rules: "full", finalReview: true });
  expect(readBriefsCfg({ rules: 1, finalReview: 0 })).toMatchObject({ rules: "full", finalReview: true });
});

test("hash: absent options keep today's hash; each knob changes it", () => {
  // Captured before the change (ADR-0126 step 3a).
  expect(rulesHash()).toBe("5e6350dea878");
  expect(rulesHash({})).toBe("5e6350dea878");
  expect(rulesHash({ wait: "claude" })).toBe("b965d231f8b7");
  expect(rulesHash({ rules: "lean" })).not.toBe(rulesHash());
  expect(rulesHash({ finalReview: false })).not.toBe(rulesHash());
  expect(rulesHash({ finalReview: false })).not.toBe(rulesHash({ rules: "lean" }));
  expect(rulesHash({ wait: "claude", rules: "lean" })).not.toBe(rulesHash({ wait: "claude" }));
});

test("finalReview false removes only the final-review clause from the big head", () => {
  const on = bigHead();
  expect(bigHead({})).toBe(on);
  expect(on).toContain(FINAL_REVIEW);
  const off = bigHead({ finalReview: false });
  expect(off).not.toContain("final `planner`");
  expect(off).toContain("`superpowers:verification-before-completion` once.");
  expect(on.replace(`, ${FINAL_REVIEW}`, "")).toBe(off);
  expect(on.length - off.length).toBe(`, ${FINAL_REVIEW}`.length);
  expect(sizedBrief("big", "T", { finalReview: false })).toContain(off);
  expect(sizedBrief("big", "T", { finalReview: false })).not.toContain("final `planner`");
});

test("candidate: a replay.candidates patch with the new keys is accepted and merged into briefs", () => {
  const cfg = { briefs: { carrier: "brief", waitRule: "poll" }, replay: { candidates: { "lean-text": { briefs: { rules: "lean" } }, "no-review": { briefs: { finalReview: false } } } } };
  const a = applyCandidate(cfg, "lean-text") as { briefs: Record<string, unknown> };
  expect(a.briefs).toEqual({ carrier: "brief", waitRule: "poll", rules: "lean" });
  expect(readBriefsCfg(a.briefs)).toMatchObject({ rules: "lean", finalReview: true, waitRule: "poll" });
  const b = applyCandidate(cfg, "no-review") as { briefs: Record<string, unknown> };
  expect(readBriefsCfg(b.briefs)).toMatchObject({ rules: "full", finalReview: false });
});

// ---- scope: end to end through dispatchToProject ----
const TASK = "Fix the login redirect.";
const ON: BriefsCfg = { carrier: "brief", excludeDynamicSections: true, rules: "lean", finalReview: false };
const OFF: BriefsCfg = { carrier: "brief", excludeDynamicSections: true };

function makeDeps(extra: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    ledger: openLedger(":memory:"), registry: createRegistry(), trust: openTrustStore(":memory:"),
    meter: createLedgerMeter({ costUsdIn: () => 0, windowBudgetUsd: 100, reservePct: 0.2, windowMs: 3_600_000, guard: () => "off", limits: () => [], now: () => 0 }),
    reply: () => {}, askApproval: async () => "deny", notes: { block: () => "[PROJECT NOTES]\n\n" } as never,
    subagents: readSubagentsCfg({ searcher: { enabled: true } }), ...extra,
  };
}

async function dispatch(d: DispatchDeps, customer = false): Promise<{ task: string; deps?: RunDeps; start?: Record<string, unknown> }> {
  const root = mkdtempSync(join(tmpdir(), "neo-lean-"));
  mkdirSync(join(root, "p1"));
  const seen: { task: string; deps?: RunDeps }[] = [];
  const start = (order: Order, _h: RunHandlers, dd?: RunDeps) => {
    seen.push({ task: order.task, deps: dd });
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, done: new Promise<RunResult>(() => {}) };
  };
  if (customer) {
    const { spawnSync } = await import("node:child_process");
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: join(root, "p1") });
    d.customerSandboxCheck = () => undefined;
    const said = await dispatchToProject("p1", TASK, d, -3, { start: start as never, now: () => 1, root, lane: { kind: "read-only" } });
    if (!seen.length) throw new Error(said);
  } else {
    await dispatchToProject("p1", TASK, d, 1, { start: start as never, now: () => 1, root });
  }
  await new Promise((r) => setTimeout(r, 0));
  return { ...seen[0]!, start: d.ledger.listEvents({ kind: "dispatch_start", limit: 5 })[0]?.data as Record<string, unknown> };
}

test("scope: a Claude own-work dispatch gets the knobs (hash and big head); knobs off is today's bytes", async () => {
  const off = await dispatch(makeDeps({ briefs: OFF }));
  const on = await dispatch(makeDeps({ briefs: ON }));
  expect(off.start?.rulesHash).toBe(rulesHash());
  expect(on.start?.rulesHash).toBe(rulesHash({ rules: "lean", finalReview: false }));
  expect(on.task).not.toContain("final `planner`");
  expect(off.task).toContain("final `planner`");
});

test("scope: a Codex own-work brief is byte for byte the same with the knobs on", async () => {
  const mk = (briefs: BriefsCfg) => makeDeps({ briefs, providers: { ownWork: "codex" } as never });
  const off = await dispatch(mk(OFF));
  const on = await dispatch(mk(ON));
  expect(on.task).toBe(off.task);
  expect(on.start?.rulesHash).toBe(off.start?.rulesHash);
});

test("scope: a customer brief is byte for byte the same with the knobs on", async () => {
  const off = await dispatch(makeDeps({ briefs: OFF }), true);
  const on = await dispatch(makeDeps({ briefs: ON }), true);
  expect(on.task).toBe(off.task);
  expect(on.start?.rulesHash).toBe(off.start?.rulesHash);
});

test("scope: the planner, implementer and searcher prompts are the same with the knobs on", async () => {
  const off = await dispatch(makeDeps({ briefs: OFF }));
  const on = await dispatch(makeDeps({ briefs: ON }));
  expect(JSON.stringify(on.deps?.agents)).toBe(JSON.stringify(off.deps?.agents));
  expect(on.deps?.agents?.searcher).toBeDefined();
  expect(plannerPrompt()).toBe(plannerPrompt());
  expect(typeof implementerPrompt()).toBe("string");
  expect(typeof searcherPrompt()).toBe("string");
});

// ---- loops ----
const loop = (extra: object = {}) => ({ id: "l1", preamble: true, ...extra }) as never;

test("loop: the knobs reach a Claude loop's rule options; Codex and absent config get none", () => {
  const cfg = (briefs: Partial<BriefsCfg>, ownWork = "claude") => ({ providers: { ownWork }, briefs: { ...OFF, ...briefs } }) as never;
  expect(loopRuleOpts(loop(), cfg({ rules: "lean", finalReview: false }))).toMatchObject({ rules: "lean", finalReview: false });
  expect(loopRuleOpts(loop(), cfg({}))).toBeUndefined();
  expect(loopRuleOpts(loop(), cfg({ rules: "lean", finalReview: false }, "codex"))).toBeUndefined();
  expect(loopRuleOpts(loop(), undefined)).toBeUndefined();
});

test("loop: with the knobs on a loop brief keeps LOOP_PUSH_RULE and never the dispatch push rule", () => {
  const o: RuleOpts = { rules: "lean", finalReview: false };
  for (const preamble of [true, false]) {
    for (const opts of [undefined, o]) {
      const brief = loopBriefBuilder({ id: "l1", preamble } as never, false, undefined, opts)("do it");
      if (preamble) {
        expect(brief).toContain(LOOP_PUSH_RULE);
        expect(brief).not.toContain(PUSH_RULE);
      } else {
        expect(brief).not.toContain(PUSH_RULE);
      }
    }
  }
  const sys = loopBriefBuilder({ id: "l1", preamble: true } as never, true, undefined, o)("do it");
  expect(sys).toContain(LOOP_PUSH_RULE);
  expect(sys).not.toContain(PUSH_RULE);
});

// ---- ADR-0126 step 3b: the lean TEXT (AC 4, 5 via brief-ceilings, 6, 9) ----
import { orderBody } from "../src/engine/brief-sections";
import { loopRulesBlock, standingRulesBlock } from "../src/engine/standing-rules";
import { stripEngineBlocks } from "../src/engine/history/extract";
import { codebaseMemoryLine } from "../src/engine/dispatch";


const LEAN: RuleOpts = { rules: "lean" };
const SIZES = ["quick", "standard", "big"] as const;

test("lean AC4: each size states a Goal and a Done-when line, and the full text does not", () => {
  for (const size of SIZES) {
    const lean = sizedBrief(size, "", LEAN);
    expect(lean).toMatch(/^Goal: /m);
    expect(lean).toMatch(/^Done when: /m);
    expect(lean).toContain("typecheck");
    expect(lean).toMatch(/commit/);
    expect(sizedBrief(size, "")).not.toMatch(/^Done when: /m);
  }
});

test("lean AC4: no numbered or lettered step markers, and no verification-before-completion step", () => {
  for (const size of SIZES) {
    for (const t of [sizedBrief(size, "", LEAN), `${standingRulesBlock(LEAN)}\n\n${orderBody(size, "", LEAN)}`]) {
      expect(t).not.toMatch(/^\s*\(?\d+[.)]/m);
      expect(t).not.toMatch(/^\s*[A-Z]+ —/m);
      expect(t).not.toContain("verification-before-completion");
      // Lean drops the parameter clause (the governor denies it); the wrap-a-test clause stays.
      expect(t).not.toContain("pass `timeout`");
    }
    // The full text has the step labels this test would catch.
    expect(sizedBrief(size, "")).toMatch(/^\s*[A-Z]+ —/m);
  }
});

/** All-caps words a lean text may hold: acronyms and names, and the history anchors. Emphasis words are not here. */
const ALLOWED_CAPS = new Set(["ADR", "AR", "EN", "LTR", "RTL", "UI", "UX", "CI", "CD", "DB", "AGENTS", "CLAUDE", "DESIGN", "CONTEXT", "STOP", "QUICK", "STANDARD", "REQUIRED", "WIP"]);

test("lean AC4: no all-caps emphasis words outside the acronyms, the history anchors and the publication rule", () => {
  for (const size of SIZES) {
    const text = sizedBrief(size, "", LEAN).replace(/`[^`]*`/g, "");
    const caps = (text.match(/\b[A-Z]{2,}\b/g) ?? []).filter((w) => !ALLOWED_CAPS.has(w));
    expect(caps).toEqual([]);
    for (const w of ["REQUIRED", "NEVER", "ONLY", "MUST", "Do NOT"]) expect(text.replace(/codebase-memory/g, "")).not.toContain(w);
  }
});

test("lean AC4: each file or doc reference says why it is read", () => {
  expect(sizedBrief("big", "", LEAN)).toContain("they hold its rules");
  expect(sizedBrief("standard", "", LEAN)).toContain("they hold its rules");
  expect(sizedBrief("quick", "", LEAN)).toContain("they hold its rules");
  expect(sizedBrief("standard", "", LEAN)).toContain("(the project's glossary)");
});

test("lean: the size-move rules are one sentence each and the roles stay", () => {
  expect(sizedBrief("quick", "", LEAN)).toMatch(/up a size and tells you/);
  expect(sizedBrief("standard", "", LEAN)).toMatch(/up to big and tells you/);
  expect(sizedBrief("big", "", LEAN)).toContain("`planner` subagent");
  expect(sizedBrief("standard", "", LEAN)).toContain("no plan file, spec or planner subagent");
  expect(sizedBrief("quick", "", LEAN)).toContain("no planner, spec, ADR or plan file");
});

test("lean: finalReview false drops only the review clause from the lean big head", () => {
  const withReview = sizedBrief("big", "", LEAN);
  const without = sizedBrief("big", "", { ...LEAN, finalReview: false });
  expect(withReview).toContain(FINAL_REVIEW);
  expect(without).not.toContain("final `planner`");
  expect(without.length).toBe(withReview.length - " after one final `planner` review before claiming done".length);
});

test("lean AC9: history extract strips an old, a full and a lean brief of each size, with and without the codebase line", () => {
  const T = "Fix the seat release.";
  for (const size of SIZES) {
    for (const o of [undefined, LEAN]) {
      const brief = sizedBrief(size, T, o);
      expect(stripEngineBlocks(brief)).toBe(T);
      expect(stripEngineBlocks(`${codebaseMemoryLine({ project: "p" })}\n\n${brief}`)).toBe(T);
      expect(stripEngineBlocks(orderBody(size, T, o))).toBe(T);
    }
  }
});

test("lean AC6: a non-preamble loop's rules block ignores the lean option; a preamble loop on Claude is lean", () => {
  expect(loopRulesBlock(LEAN)).toBe(loopRulesBlock());
  const lean = loopBriefBuilder({ id: "l1", preamble: true } as never, false, undefined, LEAN)("go");
  expect(lean).toMatch(/^Done when: /m);
  expect(lean).toContain(LOOP_PUSH_RULE);
  expect(lean).not.toContain(PUSH_RULE);
  const full = loopBriefBuilder({ id: "l1", preamble: true } as never, false, undefined, undefined)("go");
  expect(full).not.toMatch(/^Done when: /m);
});

test("lean AC6: a Claude own-work dispatch is lean; Codex and customer briefs equal the knobs-off output", async () => {
  const LEAN_ONLY: BriefsCfg = { carrier: "brief", excludeDynamicSections: true, rules: "lean" };
  const claude = await dispatch(makeDeps({ briefs: LEAN_ONLY }));
  expect(claude.task).toMatch(/^Done when: /m);
  expect(claude.task).toContain(FINAL_REVIEW);
  const mk = (briefs: BriefsCfg) => makeDeps({ briefs, providers: { ownWork: "codex" } as never });
  expect((await dispatch(mk(LEAN_ONLY))).task).toBe((await dispatch(mk(OFF))).task);
  expect((await dispatch(makeDeps({ briefs: LEAN_ONLY }), true)).task).toBe((await dispatch(makeDeps({ briefs: OFF }), true)).task);
});

test("lean keeps two instructions the shorter text once dropped: leave untouched files as they are (quick), near tests only and no extra golden work (big)", () => {
  expect(sizedBrief("quick", "", LEAN)).toContain("change the lines the fix needs and leave untouched files as they are");
  expect(sizedBrief("big", "", LEAN)).toContain("run only the tests near the change; add golden, performance or evidence work only when the order asks");
});

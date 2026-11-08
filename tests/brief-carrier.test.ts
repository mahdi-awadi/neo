// WCCA W4 T12 (ADR-0091): the rules block, the order bodies and the one brief assembly (AC P.1, P.2, P.3).
import { expect, test } from "bun:test";
import { assembleBrief, orderBody, recoverySection, RECOVERY_START, type BriefParts } from "../src/engine/brief-sections";
import { briefForSize, codebaseMemoryLine } from "../src/engine/dispatch";
import { ORDER_SIZES } from "../src/engine/order-size";
import {
  ALIVE_PARAGRAPH, BASELINE_PARAGRAPH, COMPLETE_THEN_ACT_RULE, PUSH_RULE, RETURN_CONTRACT, loopBrief, loopRulesBlock, standingRulesBlock,
} from "../src/engine/standing-rules";

const TASK = "Fix the login redirect.";

test("recovery notice stays once in per-order context for both carriers and providers", () => {
  const recovery = recoverySection({ ok: false })!;
  for (const carrier of ["brief", "system"] as const) {
    for (const provider of ["claude", "codex"] as const) {
      for (const resumedCodexThread of [false, true]) {
        const parts: BriefParts = { size: "big", task: TASK, verbatim: "VERBATIM", recovery, handoff: "HANDOFF", verification: "VERIFY", resumedCodexThread };
        const out = assembleBrief(parts, carrier, provider);
        const without = assembleBrief({ ...parts, recovery: undefined }, carrier, provider);
        expect(out.systemAppend).toBe(without.systemAppend);
        expect(out.systemAppend ?? "").not.toContain(RECOVERY_START);
        expect(out.prompt.split(RECOVERY_START)).toHaveLength(2);
        expect(out.prompt.indexOf("VERBATIM")).toBeLessThan(out.prompt.indexOf(RECOVERY_START));
        expect(out.prompt.indexOf(RECOVERY_START)).toBeLessThan(out.prompt.indexOf(carrier === "brief" ? "VERIFY" : "HANDOFF"));
        expect(assembleBrief(parts, carrier, provider)).toEqual(out);
      }
    }
  }
});

/** Today's big brief, cut from the baseline paragraph to the end of the stay-alive paragraph. */
function sliceOfBig(): string {
  const big = briefForSize("big", TASK);
  const from = big.indexOf(BASELINE_PARAGRAPH);
  const end = big.indexOf(ALIVE_PARAGRAPH) + ALIVE_PARAGRAPH.length;
  return big.slice(from, end).trimEnd();
}

test("P.1 the rules block is one text, equal to the slice of today's big brief", () => {
  const block = standingRulesBlock();
  expect(block).toBe(standingRulesBlock());
  expect(block).toBe(sliceOfBig());
  expect(briefForSize("standard", TASK)).toContain(block);
  expect(block.startsWith("REQUIRED — engineering baseline")).toBe(true);
  expect(block.endsWith("unread.")).toBe(true);
});

test("P.1 the rules block holds no date, folder, id or size word", () => {
  const block = standingRulesBlock();
  expect(block).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  expect(block).not.toMatch(/\/home\/[a-z]/);
  expect(block).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}\b/);
  expect(block).not.toMatch(/\b(QUICK|STANDARD|BIG)\b/); // the size tags of the workflow bodies; "standard fix" is prose
});

test("P.2 for big and standard, every paragraph of today's brief is in the block or the body", () => {
  for (const size of ["standard", "big"] as const) {
    const paragraphs = briefForSize(size, TASK).split("\n\n").filter(Boolean);
    const where = standingRulesBlock() + "\n\n" + orderBody(size, TASK);
    for (const p of paragraphs) expect(where).toContain(p);
  }
});

test("P.2 the body keeps the task last, and the block's paragraphs are not repeated in it", () => {
  for (const size of ORDER_SIZES) {
    const body = orderBody(size, TASK);
    expect(body.endsWith(TASK)).toBe(true);
    expect(body).not.toContain("REQUIRED — security");
    expect(body).not.toContain("REQUIRED — publication permission");
    expect(body).not.toContain("REQUIRED — stay in this project");
  }
});

test("P.2 quick: the workflow text is in the body, the push and finish rules exactly once", () => {
  const body = orderBody("quick", TASK);
  for (const key of ["QUICK order", "FIND —", "CHECK —", "COMMIT —", "SIZE —", "RESULT —", "The order:"]) expect(body.split(key).length).toBe(2);
  expect(body.split(PUSH_RULE).length).toBe(2);
  expect(body.split(COMPLETE_THEN_ACT_RULE).length).toBe(2);
  const block = standingRulesBlock();
  for (const key of ["REQUIRED — security", "REQUIRED — delivery policy", "REQUIRED — publication permission", "REQUIRED — stay in this project"]) {
    expect(block).toContain(key);
  }
});

test("the loop rules block is the loop brief without its prompt; the silence sentence only when configured", () => {
  expect(loopBrief("PROMPT")).toBe(`${loopRulesBlock()}\n\nPROMPT`);
  expect(loopRulesBlock()).not.toContain("NEO_SILENT");
  expect(loopRulesBlock({ silentToken: "NEO_SILENT" })).toContain("reply with exactly NEO_SILENT");
  expect(loopBrief("PROMPT", { silentToken: "NEO_SILENT" })).toBe(`${loopRulesBlock({ silentToken: "NEO_SILENT" })}\n\nPROMPT`);
});

test("the return contract is the one sentence of spec 7.3", () => {
  expect(RETURN_CONTRACT).toBe(
    "End with a short report: what you found or changed as `path:line` items, the commands you ran and their result, and what is still open. Never paste whole files.",
  );
});

// ---- P.3: brief mode equals today's assembly, built here the old way (never by calling assembleBrief) -------------

const PRESENT = {
  codebaseLine: codebaseMemoryLine({ project: "home-x" }),
  handoff: "HANDOFF NOTE",
  tools: "Tools for this brief:\n- a\n\n",
  notes: "[PROJECT NOTES]\n- n1\n\n",
  memory: "MEMORY SNAPSHOT",
  verbatim: "## Operator's order (verbatim)\nwords\n(end of the operator's order)",
  verification: "## Verification (Neo)\nrules\n(end of Neo's verification rules)",
} as const;
const KEYS = Object.keys(PRESENT) as (keyof typeof PRESENT)[];

/** The old dispatch assembly: prefixes stacked in the order they were added, then the sections appended. */
function oldAssembly(size: (typeof ORDER_SIZES)[number], p: Partial<Record<keyof typeof PRESENT, string>>): string {
  let task = briefForSize(size, TASK);
  if (p.memory) task = `${p.memory}\n\n${task}`;
  if (p.notes) task = p.notes + task;
  if (p.tools) task = p.tools + task;
  if (p.handoff) task = `${p.handoff}\n\n${task}`;
  if (p.codebaseLine) task = `${p.codebaseLine}\n\n${task}`;
  const sections = [p.verbatim, p.verification].filter((x): x is string => !!x);
  return sections.length > 0 ? `${task}\n\n${sections.join("\n\n")}` : task;
}

test("P.3 brief mode equals the old assembly for every combination of present parts, every size", () => {
  for (const size of ORDER_SIZES) {
    for (let mask = 0; mask < 1 << KEYS.length; mask++) {
      const present: Partial<Record<keyof typeof PRESENT, string>> = {};
      KEYS.forEach((k, i) => {
        if (mask & (1 << i)) present[k] = PRESENT[k];
      });
      const parts: BriefParts = { size, task: TASK, ...present };
      const out = assembleBrief(parts, "brief", "claude");
      expect(out.prompt).toBe(oldAssembly(size, present));
      expect(out.systemAppend).toBeUndefined();
      expect(assembleBrief(parts, "brief", "codex").prompt).toBe(out.prompt);
    }
  }
});

// ---- system mode (spec 5.2 and 5.3) ---------------------------------------------------------------------------------

test("system mode, Claude: the block is the append, the prompt holds the parts in the §5.2 order, each once", () => {
  const out = assembleBrief({ size: "big", task: TASK, ...PRESENT }, "system", "claude");
  expect(out.systemAppend).toBe(standingRulesBlock());
  const at = [
    out.prompt.indexOf("First read this project's rule"),
    out.prompt.indexOf("REQUIRED — use the `codebase-memory`"),
    out.prompt.indexOf("## Operator's order (verbatim)"),
    out.prompt.indexOf("HANDOFF NOTE"),
    out.prompt.indexOf("[PROJECT NOTES]"),
    out.prompt.indexOf("Tools for this brief:"),
    out.prompt.indexOf("MEMORY SNAPSHOT"),
    out.prompt.indexOf("## Verification (Neo)"),
  ];
  expect(at.every((n) => n >= 0)).toBe(true);
  // The task sits inside the workflow body, before the other parts.
  expect(out.prompt.indexOf(TASK)).toBeLessThan(at[1]!);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  expect(out.prompt).not.toContain("REQUIRED — security");
  expect(out.prompt.split(TASK).length).toBe(2);
  expect(out.prompt.endsWith("\n")).toBe(false);
});

test("system mode: a missing part leaves no header or blank run", () => {
  const out = assembleBrief({ size: "quick", task: TASK }, "system", "claude");
  expect(out.prompt).toBe(orderBody("quick", TASK));
  const some = assembleBrief({ size: "standard", task: TASK, notes: "[PROJECT NOTES]\n- n1\n\n", verification: "VERIFY" }, "system", "claude");
  expect(some.prompt).toBe(`${orderBody("standard", TASK)}\n\n[PROJECT NOTES]\n- n1\n\nVERIFY`);
  expect(some.prompt).not.toContain("\n\n\n");
});

test("system mode, Codex: a new thread starts with the block; a resumed thread gets the body only", () => {
  const parts: BriefParts = { size: "standard", task: TASK, handoff: "H" };
  const fresh = assembleBrief(parts, "system", "codex");
  expect(fresh.systemAppend).toBeUndefined();
  expect(fresh.prompt).toBe(`${standingRulesBlock()}\n\n${assembleBrief(parts, "system", "claude").prompt}`);
  const resumed = assembleBrief({ ...parts, resumedCodexThread: true }, "system", "codex");
  expect(resumed.prompt).toBe(assembleBrief(parts, "system", "claude").prompt);
  expect(resumed.prompt).not.toContain("REQUIRED — engineering baseline");
});

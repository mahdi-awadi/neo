// WCCA W4 T12 (ADR-0091, AC P.7): every brief-length ceiling in one place. The `brief` bounds moved here from
// dispatch, standing-rules, size-briefs and tools-for tests (the stricter one where two bounded one quantity); the
// `system` bounds are spec §5.4's. A new rule must be phrased tightly: every worker pays for these on every run.
import { expect, test } from "bun:test";
import { assembleBrief, orderBody } from "../src/engine/brief-sections";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import type { OrderSize } from "../src/engine/order-size";
import { standingRulesBlock } from "../src/engine/standing-rules";

/** The codebase-memory line the engine adds once the index is known (a long project name). */
const LONG_LINE = codebaseMemoryLine({ project: "home-" + "x".repeat(80) });
const withLine = (text: string): string => `${LONG_LINE}\n\n${text}`;

// `brief` mode: today's values. Big plus the long line was 6,750 in two tests and 6,500 in a third: 6,500 stays.
const BRIEF: Record<OrderSize, { plain: number; line: number }> = {
  quick: { plain: 4_100, line: 4_750 },
  standard: { plain: 5_750, line: 6_400 },
  big: { plain: 6_100, line: 6_500 },
};

// `system` mode (spec §5.4).
const RULES_BLOCK_MAX = 8_000;
const BODY: Record<OrderSize, { plain: number; line: number }> = {
  quick: { plain: 1_900, line: 2_600 },
  standard: { plain: 2_400, line: 3_100 },
  big: { plain: 2_800, line: 3_500 },
};

test("brief mode: each size's preamble stays under its ceiling, also with the long codebase-memory line", () => {
  for (const size of ["quick", "standard", "big"] as const) {
    const brief = briefForSize(size, "");
    expect(brief.length).toBeLessThan(BRIEF[size].plain);
    expect(withLine(brief).length).toBeLessThan(BRIEF[size].line);
  }
  expect(briefWithProjectDocs("").length).toBeLessThan(BRIEF.big.plain);
  expect(withLine(briefWithProjectDocs("")).length).toBeLessThan(BRIEF.big.line);
});

test("brief mode: the sizes stay in order, smallest first", () => {
  const q = briefForSize("quick", "").length, s = briefForSize("standard", "").length, b = briefForSize("big", "").length;
  expect(q).toBeLessThan(s);
  expect(s).toBeLessThan(b);
});

test("brief mode: the assembly adds nothing of its own beyond the parts", () => {
  for (const size of ["quick", "standard", "big"] as const) {
    expect(assembleBrief({ size, task: "", codebaseLine: LONG_LINE }, "brief", "claude").prompt.length).toBe(withLine(briefForSize(size, "")).length);
  }
});

test("system mode: the rules block stays under its ceiling", () => {
  expect(standingRulesBlock().length).toBeLessThan(RULES_BLOCK_MAX);
});

test("system mode: each size's body stays under its ceiling, also with the long codebase-memory line", () => {
  for (const size of ["quick", "standard", "big"] as const) {
    expect(orderBody(size, "").length).toBeLessThan(BODY[size].plain);
    const assembled = assembleBrief({ size, task: "", codebaseLine: LONG_LINE }, "system", "claude").prompt;
    expect(assembled.length).toBeLessThan(BODY[size].line);
  }
});

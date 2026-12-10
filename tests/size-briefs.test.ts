// ADR-0072 (spec §7, AC 6): a dispatch preamble for each order size. Big is today's preamble, byte for byte;
// quick and standard are shorter, and keep the security, fence and push rules, AR+EN and LTR numbers.
import { expect, test } from "bun:test";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { stripEngineBlocks, unwrapContinuation } from "../src/engine/history/extract";
import { continuationBrief } from "../src/engine/context-policy";
import { FINISH_RULE, PLAN_RULE, PUSH_RULE, QUALITY_RULE, SCAN_SCOPE_RULE, STOP_RULE, TECH_RULE } from "../src/engine/standing-rules";
import { ORDER_SIZES } from "../src/engine/order-size";

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const BIG_SHA = "133a350df0ff19d7f23a792fcef9c3ab151c8b8c5deb7e9db22ed2df128a2b35"; // 2026-12-10 review fixes (ADR-0101 sentence restored, quick non-stop, wording trims); was 2026-12-10: 2026-12-10: lean default text (one publication rule, merged security, no REQUIRED labels); was 2026-11-26: scan-scope step
const TASK = "Fix the seat release: when a booking is cancelled the bus seats are not freed.\n\nSee todo #884.";
const LONG_MEMORY_LINE = codebaseMemoryLine({ project: "home-" + "x".repeat(80) });

// The paragraphs every size keeps, cut from the big preamble by their headings.
const paragraph = (head: string) => {
  const big = briefWithProjectDocs("");
  const at = big.indexOf(head);
  return big.slice(at, big.indexOf("\n\n", at) + 2);
};
const SECURITY = paragraph("Security:");
const FENCE = paragraph("Stay in this project:");

test("big is today's preamble, byte for byte", () => {
  expect(briefForSize("big", "T")).toBe(briefWithProjectDocs("T"));
  expect(briefForSize("big", TASK)).toBe(briefWithProjectDocs(TASK));
  expect(sha256(briefForSize("big", "TASK"))).toBe(BIG_SHA);
});

test("quick: a small fix with the security, fence and push rules, and no plan machinery", () => {
  const q = briefForSize("quick", TASK);
  expect(q.startsWith("QUICK order — ")).toBe(true);
  for (const s of [PUSH_RULE, SECURITY, FENCE, "numbers stay LTR", "AR+EN", "just fix", "2–3 lines", "`history_search`"]) {
    expect(q).toContain(s);
  }
  for (const s of [PLAN_RULE, "`planner` subagent (", "writing-plans", "BIG plan"]) expect(q).not.toContain(s);
  expect(q.endsWith(`\n\nThe order:\n${TASK}`)).toBe(true);
});

test("standard: plan briefly, test-first, with the standing rules and no plan file", () => {
  const s = briefForSize("standard", TASK);
  expect(s.startsWith("STANDARD order — ")).toBe(true);
  for (const x of [FINISH_RULE, PUSH_RULE, QUALITY_RULE, TECH_RULE, STOP_RULE, "test-driven-development", SECURITY, FENCE,
    "numbers stay LTR", "AR+EN"]) {
    expect(s).toContain(x);
  }
  for (const x of [PLAN_RULE, "`planner` subagent ("]) expect(s).not.toContain(x);
  expect(s.endsWith(`\n\nThe order:\n${TASK}`)).toBe(true);
});

test("each rule sentence appears once in each size", () => {
  for (const size of ["quick", "standard"] as const) {
    const b = briefForSize(size, "");
    expect(b.split(PUSH_RULE).length).toBe(2);
    expect(b.split(SECURITY).length).toBe(2);
    expect(b.split(FENCE).length).toBe(2);
  }
});

test("the task history strips each size's preamble to the operator's brief", () => {
  for (const size of ORDER_SIZES) {
    expect(stripEngineBlocks(briefForSize(size, TASK))).toBe(TASK);
    expect(stripEngineBlocks(briefForSize(size, ""))).toBe("");
    expect(stripEngineBlocks(`${LONG_MEMORY_LINE}\n\n${briefForSize(size, TASK)}`)).toBe(TASK);
    // Inside a continuation, as history/sources.ts reads a brief: strip, unwrap, strip.
    const read = (b: string) => stripEngineBlocks(unwrapContinuation(stripEngineBlocks(b)));
    expect(read(briefForSize(size, continuationBrief(TASK)))).toBe(TASK);
    expect(read(continuationBrief(briefForSize(size, TASK)))).toBe(TASK);
  }
});

test("security paragraph scales the scan to the change (scope, quick skips /security-scan, deep runs it)", () => {
  for (const size of ORDER_SIZES) {
    const b = briefForSize(size, TASK);
    expect(b).toContain(SCAN_SCOPE_RULE);
    expect(b).toContain("Scan scope:");
    expect(b).toContain('bash ~/.claude/security/scan.sh scope "$(git rev-parse --show-toplevel)"');
    expect(b).toContain("commit first, then run");
    expect(b).toContain("On quick, `/security-scan` is needed only for that work or secrets;");
    expect(b).toContain("on deep, or if the command fails, run `/security-scan`.");
  }
});

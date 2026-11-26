// ADR-0072 (spec §7, AC 6): a dispatch preamble for each order size. Big is today's preamble, byte for byte;
// quick and standard are shorter, and keep the security, fence and push rules, AR+EN and LTR numbers.
import { expect, test } from "bun:test";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { stripEngineBlocks, unwrapContinuation } from "../src/engine/history/extract";
import { continuationBrief } from "../src/engine/context-policy";
import { COMPLETE_THEN_ACT_RULE, FINISH_RULE, GITHUB_PROTECTION_RULE, LEAD_RULE, PLAN_RULE, PUBLICATION_REVOCATION_RULE, PUSH_RULE, QUALITY_RULE, SCAN_SCOPE_RULE, STOP_RULE, TECH_RULE } from "../src/engine/standing-rules";
import { ORDER_SIZES } from "../src/engine/order-size";

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
// ADR-0079 adds only the delivery policy; retain the earlier characterization as well.
const PRE_POLICY_BIG_SHA = "fcd776b8cc27032b2e5cb4257a0fed28fb4775015f44eedb7366932abfab6df2";
const BIG_SHA = "0317ccf88603e02ab2f93069adf394d33eddcde5abd501cf6a2911321549193d"; // 2026-11-26: security paragraph adds the scan-scope step (ADR-0024 amendment); was 2026-11-07: complete-then-act rule (ADR-0101), preamble tightened; was 2026-11-06: no-timeout + run_in_background rule, tightened (#1194 review)
const PRE_REVOCATION_PUSH_RULE = "Commit locally in checkpoints. Do NOT `git push` during the task. Push once, only when the whole task is complete, and only after asking the operator (ask_operator).";
const TASK = "Fix the seat release: when a booking is cancelled the bus seats are not freed.\n\nSee todo #884.";
const LONG_MEMORY_LINE = codebaseMemoryLine({ project: "home-" + "x".repeat(80) });

// The paragraphs every size keeps, cut from the big preamble by their headings.
const paragraph = (head: string) => {
  const big = briefWithProjectDocs("");
  const at = big.indexOf(head);
  return big.slice(at, big.indexOf("\n\n", at) + 2);
};
const SECURITY = paragraph("REQUIRED — security:");
const FENCE = paragraph("REQUIRED — stay in this project:");

test("characterization: the big preamble adds only the shared delivery policy", () => {
  expect(sha256(briefWithProjectDocs("TASK"))).toBe(BIG_SHA);
  const earlier = briefWithProjectDocs("TASK")
    .replace(`${LEAD_RULE} `, "")
    .replace(`${COMPLETE_THEN_ACT_RULE} `, "")
    .replace(`REQUIRED — delivery policy: ${GITHUB_PROTECTION_RULE}\n\n`, "")
    .replace(`REQUIRED — publication permission: ${PUBLICATION_REVOCATION_RULE}\n\n`, "")
    .replace(PUSH_RULE, PRE_REVOCATION_PUSH_RULE)
    .replace(` ${SCAN_SCOPE_RULE}`, "") // 2026-11-26: scan-scope step (ADR-0024 amendment)
    // 2026-11-20 (operator: fewer tokens) reworded these three; put the earlier text back to compare.
    .replace(PLAN_RULE, "Plans are complete and ambitious, never the minimum: the whole goal, every feature the domain needs, edge cases, UX, tests and ops.")
    .replaceAll(QUALITY_RULE, "Code is production-grade and well tested.")
    .replace(
      "per changed behaviour), then `superpowers:verification-before-completion` once, and one final `planner` review before claiming done. Run only the tests near the change, never the full suite, and add no golden, performance or evidence work unless the order asks. ",
      "per acceptance criterion), then `superpowers:verification-before-completion`, a final `planner` review and `requesting-code-review` before claiming done. ");
  expect(sha256(earlier)).toBe(PRE_POLICY_BIG_SHA);
});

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
    expect(b).toContain("Scale the scan to the change");
    expect(b).toContain('bash ~/.claude/security/scan.sh scope "$(git rev-parse --show-toplevel)"');
    expect(b).toContain("commit your work first, then run");
    expect(b).toContain("On quick, `/security-scan` is not required, except for auth, payment, upload, secrets or input-handling work.");
    expect(b).toContain("On deep, or if the command fails, run `/security-scan`.");
  }
});

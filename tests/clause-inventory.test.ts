// Spec 2026-12-10 (lean instructions), AC 1/2/9: the default brief text got shorter; this proves no rule clause was
// lost. Each key phrase is asserted in every size (brief carrier) and in the system carrier's rules block + body.
import { expect, test } from "bun:test";
import { orderBody } from "../src/engine/brief-sections";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { stripEngineBlocks } from "../src/engine/history/extract";
import { consultPrompt } from "../src/engine/consult";
import { LOOP_PUSH_RULE, PUSH_RULE, loopRulesBlock, plannerPrompt, standingRulesBlock, type RuleOpts } from "../src/engine/standing-rules";
import { sizedBrief } from "../src/engine/brief-sections";
import { loopPreambleBrief } from "../src/engine/loops";

const SIZES = ["quick", "standard", "big"] as const;
const LEAN: RuleOpts = { rules: "lean" };
/** What a worker reads per size: the brief carrier text, and the system carrier's rules block plus body. Lean (ADR-0126 C) is
 *  the same two carriers with `rules: "lean"`. */
const texts = (size: (typeof SIZES)[number], o?: RuleOpts): string[] => [sizedBrief(size, "", o), `${standingRulesBlock(o)}\n\n${orderBody(size, "", o)}`];
/** The one phrase the lean text drops on purpose: the governor denies the Bash `timeout` PARAMETER on Claude (ADR-0126 A).
 *  It does not see the shell command `timeout 600 bun test`, so the rule against wrapping a test in `timeout` stays in lean. */
const LEAN_DROPPED = ["Never pass `timeout` to a shell call"];
/** Full text: exact match. Lean text: the same words, case-insensitive (lean writes "reuse it", not "REUSE it"). */
const holds = (t: string, p: string, lean: boolean): boolean => (lean ? t.toLowerCase().includes(p.toLowerCase()) : t.includes(p));
const rulesHold = (phrases: readonly string[], sizes: readonly (typeof SIZES)[number][] = SIZES): void => {
  for (const lean of [false, true]) {
    for (const size of sizes) {
      for (const t of texts(size, lean ? LEAN : undefined)) {
        for (const p of phrases) {
          if (lean && LEAN_DROPPED.includes(p)) continue;
          expect(`${size}${lean ? " lean" : ""}: ${holds(t, p, lean) ? p : "MISSING " + p}`).toBe(`${size}${lean ? " lean" : ""}: ${p}`);
        }
      }
    }
  }
};

// ADR-0079 (protection optional), ADR-0080 (Actions cost), ADR-0081 (fresh approval): every size, one text.
const PUBLICATION_PHRASES = [
  "optional hardening", "private repos", "paid upgrades", "native protection", "preserve configured protection",
  "CI/tests/security gates", "least-privilege secrets", "verified source/image identity", "backups/migrations",
  "release concurrency", "health checks", "rollback", "grants no deployment authority",
  "verify locally before the final push", "inspect runs", "reuse passing checks", "rerun only failed jobs",
  "operator approval", "loops must not launch them",
  "fresh explicit operator approval", "Git push/merge (including pull)", "workflow launch/retry", "image/artifact publication",
  "deployment/CI-CD", "eticket-v3", "supersedes ALL prior standing", "#1113", "automatic main-release automation is NOT permission",
  "Local edits/tests/commits are allowed", "remote CI config changes need approval", "Safely stop pending publication",
  "never abruptly interrupt DB migrations", "report running workflows and ask what next",
];

test("ADR-0079/0080/0081: every publication clause is in every size, once", () => {
  rulesHold(PUBLICATION_PHRASES);
  for (const size of SIZES) for (const o of [undefined, LEAN]) for (const t of texts(size, o)) expect(t.split("fresh explicit operator approval").length).toBe(2);
});

test("ADR-0081 reaches the planner prompt, the consult prompt and the loop rules (one text)", () => {
  const consult = consultPrompt({ asker: "a", need: "fact" as never, question: "q", matches: [], answerMaxChars: 100 });
  for (const t of [plannerPrompt(), consult, loopRulesBlock()]) for (const p of PUBLICATION_PHRASES) expect(t).toContain(p);
});

test("the push rule points at the publication rule, and a loop brief swaps it for the loop push rule", () => {
  expect(PUSH_RULE).toBe("Commit locally in checkpoints; publish only under the publication rule.");
  for (const size of SIZES) expect(briefForSize(size, "").split(PUSH_RULE).length).toBe(2);
  expect(briefWithProjectDocs("T").split(PUSH_RULE).length).toBe(2);
  for (const o of [undefined, LEAN]) {
    for (const size of SIZES) expect(sizedBrief(size, "", o).split(PUSH_RULE).length).toBe(2);
    const loop = loopPreambleBrief("go", o);
    expect(loop).toContain(LOOP_PUSH_RULE);
    expect(loop).not.toContain(PUSH_RULE);
    expect(loop.endsWith("go")).toBe(true);
  }
});

// ADR-0024 (security kit) and its scan-scope amendment.
test("ADR-0024: the security clauses are in every size", () => {
  rulesHold([
    "NEW high or critical", "blocks", "fix the code", "`--no-verify`", "`.security/baseline.json`", "disable a hook", "false positive",
    "Never read or print secret files", "operator-supplied dev secret into `.env` (chmod 600)", "`/security-review`",
    "auth, payment, upload or input-handling work", "that work or secrets", "scan.sh scope", "quick or deep", "commit first", "`/security-scan`",
    "if the command fails",
  ]);
});

// ADR-0030 (project fence, notes, tools, history).
test("ADR-0030: the fence clauses are in every size", () => {
  rulesHold([
    "never write, branch or commit in another project under /home", "helper agents", "`project_notes`", "`project_notes ask`", "`tools_for`",
    "`tool_api`", "never wait silently", "never paste keys", "`history_search`",
  ]);
});

test("the engineering baseline: all six items (big and standard in full, quick in short form)", () => {
  rulesHold(["AR+EN complete", "numbers stay LTR", "`.env`", "dev by default", "Docker", "hardcoding", "Code is production-grade; tests cover the behaviour you change."]);
  rulesHold(["react-i18next", "failing closed to dev-safe", "REUSE it", "second implementation", "record it and the rejected alternatives in an ADR", "A change that misses one is not done"], ["standard", "big"]);
});

test("rules the governor does not see stay in the text: no timeout on shell calls, background long commands", () => {
  rulesHold(["Never pass `timeout` to a shell call", "wrap a real test in `timeout`", "`run_in_background`"]);
  // Lean drops only the parameter clause (the governor denies it, ADR-0126 A); the wrap-a-test clause is NOT dropped.
  for (const size of SIZES) {
    expect(sizedBrief(size, "", LEAN)).not.toContain("Never pass `timeout` to a shell call");
    for (const wait of [undefined, "claude", "codex"] as const) {
      for (const t of texts(size, { rules: "lean", wait })) expect(t).toContain("never wrap a real test in `timeout`");
    }
  }
});

// The phrase inventory cannot see a reversed meaning: pin the exact lean wording of the three that were reversed.
test("lean keeps the meaning of three clauses that a shorter wording once reversed", () => {
  for (const size of ["standard", "big"] as const) for (const t of texts(size, LEAN)) {
    expect(t).toContain("Check each diff and its reported tests; do not rerun them.");
    expect(t).not.toContain("Trust each diff");
  }
  for (const size of SIZES) for (const t of texts(size, LEAN)) {
    expect(t).toContain("fix the code, or report a false positive instead");
    expect(t).not.toContain("fix the code and report a false positive");
    expect(t).toContain("never wrap a real test in `timeout`");
  }
});

test("ADR-0101: open work is never a reason to stop and report, in every size, full and lean", () => {
  for (const size of SIZES) for (const o of [undefined, LEAN]) {
    const brief = sizedBrief(size, "", o);
    expect(brief).toContain("Open work is never a reason to stop and report.");
    expect(brief).toContain("non-stop");
  }
});

test("the planner keeps both halves of the plan rule: no extra test layers, and tests cover the behaviour you change", () => {
  expect(plannerPrompt()).toContain("no extra test layers");
  expect(plannerPrompt()).toContain("Code is production-grade; tests cover the behaviour you change.");
  for (const size of SIZES) for (const o of [undefined, LEAN]) expect(sizedBrief(size, "", o)).toContain("tests cover the behaviour you change");
  for (const o of [undefined, LEAN]) expect(sizedBrief("big", "", o)).toContain("no extra test layers");
});

test("the finish, complete-then-act and plan-gate clauses are in every size (lean too)", () => {
  for (const size of SIZES) for (const o of [undefined, LEAN]) {
    expect(sizedBrief(size, "", o)).toContain("finish the open work first, then do X (its approval rule applies)");
  }
  for (const o of [undefined, LEAN]) expect(sizedBrief("big", "", o)).toContain("Approve & build resumes you.");
});

test("challenge-yourself and ask-card rules are kept (big and standard; quick has its own ask paragraph)", () => {
  rulesHold(["root cause", "standard fix", "operator's", "non-technical reader", "decision per card"], ["standard", "big"]);
  rulesHold(["ask_operator", "decision per card", "non-technical reader", "operator's language"], ["quick"]);
});

// history/extract.ts strips a brief by its anchor lines. Old forms keep "REQUIRED —" labels and the old wording.
test("history extract strips an OLD-form brief and the new one to the operator's words", () => {
  const TASK = "Fix the seat release.";
  const oldBig =
    "First read this project's rule and doc .md files (AGENTS.md, DESIGN.md, other root .md files, docs this task touches); follow them with CLAUDE.md.\n\n" +
    "REQUIRED — work in two phases: DESIGN, then BUILD.\n  DESIGN — think.\n\nREQUIRED — delivery policy: x\n\nREQUIRED — publication permission: y\n\n" +
    "REQUIRED — stay alive. No Monitor.\n\nWrite any plan or spec under `docs/superpowers/plans/`; Neo sends it to the operator. STOP, end your turn — Approve & build resumes you.\n\n";
  const oldQuick = "QUICK order — Neo's rules for a small fix: read, fix.\n\nREQUIRED — fix it:\n  FIND — x\n\nThe order:\n";
  const oldStandard = "STANDARD order — Neo's rules for a change of a few files: plan.\n\nREQUIRED — plan briefly, then build:\n\nThe order:\n";
  const oldLine = "REQUIRED — use the `codebase-memory` MCP FIRST. The engine has indexed this project as `p`. Do NOT call `list_projects`.";
  for (const old of [oldBig + TASK, oldQuick + TASK, oldStandard + TASK, `${oldLine}\n\n${oldBig}${TASK}`]) expect(stripEngineBlocks(old)).toBe(TASK);
  for (const size of SIZES) {
    for (const o of [undefined, LEAN]) {
      const brief = sizedBrief(size, TASK, o);
      expect(stripEngineBlocks(brief)).toBe(TASK);
      expect(stripEngineBlocks(`${codebaseMemoryLine({ project: "p" })}\n\n${brief}`)).toBe(TASK);
      expect(stripEngineBlocks(`${codebaseMemoryLine({})}\n\n${brief}`)).toBe(TASK);
      // The system carrier's body (no rules block): quick and standard end at "The order:", big at the plan-gate sentence.
      expect(stripEngineBlocks(orderBody(size, TASK, o))).toBe(TASK);
    }
    expect(stripEngineBlocks(briefForSize(size, TASK))).toBe(TASK);
  }
});

test("big keeps the plan hold anchor the history extract and the plan gate rely on", () => {
  expect(briefWithProjectDocs("")).toContain("Approve & build resumes you.");
  expect(sizedBrief("big", "", LEAN)).toContain("Approve & build resumes you.");
  expect(codebaseMemoryLine({ project: "p" }).startsWith("REQUIRED — use the `codebase-memory` MCP FIRST.")).toBe(true);
});

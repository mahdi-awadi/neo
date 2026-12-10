// Spec 2026-12-10 (lean instructions), AC 1/2/9: the default brief text got shorter; this proves no rule clause was
// lost. Each key phrase is asserted in every size (brief carrier) and in the system carrier's rules block + body.
import { expect, test } from "bun:test";
import { orderBody } from "../src/engine/brief-sections";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { stripEngineBlocks } from "../src/engine/history/extract";
import { consultPrompt } from "../src/engine/consult";
import { LOOP_PUSH_RULE, PUSH_RULE, loopRulesBlock, plannerPrompt, standingRulesBlock } from "../src/engine/standing-rules";
import { loopPreambleBrief } from "../src/engine/loops";

const SIZES = ["quick", "standard", "big"] as const;
/** What a worker reads per size: the brief carrier text, and the system carrier's rules block plus body. */
const texts = (size: (typeof SIZES)[number]): string[] => [briefForSize(size, ""), `${standingRulesBlock()}\n\n${orderBody(size, "")}`];
const rulesHold = (phrases: readonly string[], sizes: readonly (typeof SIZES)[number][] = SIZES): void => {
  for (const size of sizes) for (const t of texts(size)) for (const p of phrases) expect(`${size}: ${t.includes(p) ? p : "MISSING " + p}`).toBe(`${size}: ${p}`);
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
  for (const size of SIZES) for (const t of texts(size)) expect(t.split("fresh explicit operator approval").length).toBe(2);
});

test("ADR-0081 reaches the planner prompt, the consult prompt and the loop rules (one text)", () => {
  const consult = consultPrompt({ asker: "a", need: "fact" as never, question: "q", matches: [], answerMaxChars: 100 });
  for (const t of [plannerPrompt(), consult, loopRulesBlock()]) for (const p of PUBLICATION_PHRASES) expect(t).toContain(p);
});

test("the push rule points at the publication rule, and a loop brief swaps it for the loop push rule", () => {
  expect(PUSH_RULE).toBe("Commit locally in checkpoints; publish only under the publication rule.");
  for (const size of SIZES) expect(briefForSize(size, "").split(PUSH_RULE).length).toBe(2);
  expect(briefWithProjectDocs("T").split(PUSH_RULE).length).toBe(2);
  const loop = loopPreambleBrief("go");
  expect(loop).toContain(LOOP_PUSH_RULE);
  expect(loop).not.toContain(PUSH_RULE);
  expect(loop.endsWith("go")).toBe(true);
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
});

test("challenge-yourself and ask-card rules are kept (big and standard; quick has its own ask paragraph)", () => {
  rulesHold(["root cause", "standard fix", "operator's", "non-technical reader", "decision per card"], ["standard", "big"]);
  rulesHold(["ask_operator", "decision per card", "non-technical reader"], ["quick"]);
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
    expect(stripEngineBlocks(briefForSize(size, TASK))).toBe(TASK);
    expect(stripEngineBlocks(`${codebaseMemoryLine({ project: "p" })}\n\n${briefForSize(size, TASK)}`)).toBe(TASK);
    expect(stripEngineBlocks(`${codebaseMemoryLine({})}\n\n${briefForSize(size, TASK)}`)).toBe(TASK);
  }
});

test("big keeps the plan hold anchor the history extract and the plan gate rely on", () => {
  expect(briefWithProjectDocs("")).toContain("Approve & build resumes you.");
  expect(codebaseMemoryLine({ project: "p" }).startsWith("REQUIRED — use the `codebase-memory` MCP FIRST.")).toBe(true);
});

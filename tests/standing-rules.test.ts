// The standing rules every worker gets (operator, 2026-10-29, ADR-0063): plan fully then finish non-stop,
// rich plans made with the `planner` subagent (the strongest model at the highest effort), production-grade
// code, the best technology with an ADR. One text, used by every brief the engine builds.
import { expect, test } from "bun:test";
import { briefForSize, briefWithProjectDocs, codebaseMemoryLine } from "../src/engine/dispatch";
import { consultPrompt } from "../src/engine/consult";
import { COMPLETE_THEN_ACT_RULE, FINISH_RULE, GITHUB_PROTECTION_RULE, LEAD_RULE, LOOP_PUSH_RULE, PLAN_RULE, PUBLICATION_REVOCATION_RULE, PUSH_RULE, QUALITY_RULE, TECH_RULE, implementerPrompt, loopBrief, plannerPrompt } from "../src/engine/standing-rules";
import { profileDeps } from "../src/engine/worker-profile";
import { DEFAULT_IMPLEMENTER, DEFAULT_MODELS, DEFAULT_PLANNER } from "../src/config";

const cfg = (over: Record<string, unknown> = {}) => ({ workers: {} as never, workerEnv: {}, models: DEFAULT_MODELS, ...over });

test("all briefs require fresh publication approval despite old permissions and main automation", () => {
  const briefs = [
    ...(["quick", "standard", "big"] as const).map((size) => briefForSize(size, "TASK")),
    loopBrief("TASK"), plannerPrompt(),
    consultPrompt({ asker: "eticket-v3", need: "info", question: "Can I reuse launch permission?", matches: [], answerMaxChars: 2000 }),
  ];
  for (const brief of briefs) {
    expect(brief.split(PUBLICATION_REVOCATION_RULE)).toHaveLength(2);
    expect(brief.split("Fresh explicit operator approval is required")).toHaveLength(2);
    for (const requirement of ["Git push/merge", "workflow launch/retry", "image/artifact publication", "deployment/CI-CD", "supersedes ALL prior standing", "including eticket-v3", "Automatic main-release", "Local edits/tests/commits are allowed"]) {
      expect(brief).toContain(requirement);
    }
  }
});

test("all worker and advisory briefs treat native GitHub protection as optional while retaining delivery safeguards", () => {
  const briefs = [
    ...(["quick", "standard", "big"] as const).map((size) => briefForSize(size, "TASK")),
    loopBrief("TASK"), plannerPrompt(),
    consultPrompt({ asker: "gold", need: "info", question: "May a private repo publish?", matches: [], answerMaxChars: 2000 }),
  ];
  for (const brief of briefs) {
    expect(brief.split(GITHUB_PROTECTION_RULE)).toHaveLength(2);
    const policy = "GitHub branch protection/rulesets are optional hardening";
    expect(brief.split(policy)).toHaveLength(2);
    expect(brief).toContain("including private repos");
    expect(brief).toContain("never require paid upgrades or native protection for publication/deployment");
    expect(brief).toContain("Preserve configured protection");
    for (const check of ["CI/tests/security gates", "least-privilege secrets", "source/image identity", "backups/migrations", "release concurrency", "health checks", "rollback"]) expect(brief).toContain(check);
    expect(brief).toContain("grants no deployment authority");
  }
});

test("the dispatch preamble carries all five standing rules once, merged into its sections", () => {
  const pre = briefWithProjectDocs("TASK");
  for (const rule of [FINISH_RULE, PLAN_RULE, QUALITY_RULE, TECH_RULE]) {
    expect(pre).toContain(rule);
    expect(pre.split(rule).length).toBe(2); // exactly once
  }
  expect(pre).toContain("`planner` subagent");
  expect(pre).toContain("ADR");
  // The plan rule sits in DESIGN, before BUILD; the finish rule in BUILD.
  expect(pre.indexOf(PLAN_RULE)).toBeLessThan(pre.indexOf("  BUILD —"));
  expect(pre.indexOf(FINISH_RULE)).toBeGreaterThan(pre.indexOf("  BUILD —"));
  // The stop clause is merged into "challenge yourself", not a second list of what the operator decides.
  expect(pre.match(/product\/UX policy/g)?.length).toBe(1);
  expect(pre.endsWith("TASK")).toBe(true);
});

// ADR-0069 (operator, 2026-10-30): every push starts paid CI/CD runs.
test("the dispatch preamble carries the push rule once, in BUILD, beside the checkpoint rule", () => {
  const pre = briefWithProjectDocs("TASK");
  expect(PUSH_RULE).toBe(
    "Commit locally in checkpoints. Do NOT publish or execute CI/CD without fresh explicit operator approval (ask_operator) for the specific action and its downstream effects.",
  );
  expect(pre.split(PUSH_RULE).length).toBe(2);
  expect(pre.indexOf(PUSH_RULE)).toBeGreaterThan(pre.indexOf("  BUILD —"));
  expect(pre.indexOf(PUSH_RULE)).toBeLessThan(pre.indexOf("REQUIRED — engineering baseline"));
});

// ADR-0101 (operator, 2026-11-07): "if complete, release" means complete first; open work is no reason to stop.
test("every dispatch preamble size carries the complete-then-act rule once; a loop does not", () => {
  expect(COMPLETE_THEN_ACT_RULE.length).toBeLessThanOrEqual(200);
  for (const size of ["quick", "standard", "big"] as const) {
    expect(briefForSize(size, "TASK").split(COMPLETE_THEN_ACT_RULE).length).toBe(2);
  }
  expect(loopBrief("TASK")).not.toContain(COMPLETE_THEN_ACT_RULE);
});

test("a loop iteration is told it never pushes (a loop cannot ask the operator)", () => {
  expect(loopBrief("x")).toContain(LOOP_PUSH_RULE);
  expect(LOOP_PUSH_RULE).toContain("never `git push`");
});

test("the preamble stays under the ceiling with a long codebase-memory line", () => {
  const pre = briefWithProjectDocs("");
  // ADR-0081 budgets explicit revocation without removing independent safeguards.
  expect((codebaseMemoryLine({ project: "home-" + "x".repeat(80) }) + "\n\n" + pre).length).toBeLessThan(6750);
});

test("a loop iteration's brief starts with the standing rules, then the loop's own prompt", () => {
  const b = loopBrief("Run the nightly sweep.");
  for (const rule of [FINISH_RULE, QUALITY_RULE, TECH_RULE]) expect(b).toContain(rule);
  expect(b.endsWith("Run the nightly sweep.")).toBe(true);
});

test("a consult answer follows the quality and technology rules (it never acts, so no plan rule)", () => {
  const p = consultPrompt({ asker: "gold", need: "know", question: "which queue?", matches: [], answerMaxChars: 2000 } as never);
  expect(p).toContain(QUALITY_RULE);
  expect(p).toContain(TECH_RULE);
  expect(p).not.toContain(FINISH_RULE);
});

test("dispatch, project and loop runs get the planner subagent: the planning model, pinned, at the planning effort", () => {
  for (const path of ["dispatch", "project", "loop"] as const) {
    const d = profileDeps(cfg(), path);
    const planner = (d.agents as Record<string, { model?: string; effort?: string; description: string; prompt: string }>).planner!;
    expect(planner.model).toBe(DEFAULT_MODELS.aliases[DEFAULT_PLANNER.model]); // a pinned id, never a bare alias (ADR-0005)
    expect(planner.effort).toBe(DEFAULT_PLANNER.effort);
    expect(planner.description.length).toBeGreaterThan(20);
    expect(planner.prompt).toContain(PLAN_RULE);
  }
  expect(DEFAULT_PLANNER).toEqual({ model: "opus", effort: "max" });
});

test("config picks the planner's model and effort; other agents stay; never on company, consult, judge or Codex", () => {
  const d = profileDeps(cfg({ planner: { model: "fable", effort: "xhigh" } }), "dispatch", { agents: { lead: { description: "d", prompt: "p" } } as never });
  const agents = d.agents as Record<string, { model?: string; effort?: string }>;
  expect(agents.lead).toBeDefined();
  expect(agents.planner).toMatchObject({ model: DEFAULT_MODELS.aliases.fable, effort: "xhigh" });
  for (const path of ["company", "consult", "judge", "ingress"] as const) expect((profileDeps(cfg(), path).agents as Record<string, unknown> | undefined)?.planner).toBeUndefined();
  expect(profileDeps(cfg({ providers: { ownWork: "codex", customerWork: "gemini" } }), "dispatch").agents).toBeUndefined();
});


test("all brief builders carry the Actions cost policy", () => {
  for (const brief of [briefWithProjectDocs("x"), loopBrief("x"), plannerPrompt()]) {
    expect(brief).toContain("inspect runs for the same commit");
    expect(brief).toContain("rerun only failed jobs");
    expect(brief).toContain("loops must not launch them");
  }
});

// ADR-0083: the Opus lead plans and verifies; the small build steps run on a cheaper `implementer` subagent.
test("dispatch, project and loop runs get the implementer subagent: Sonnet, pinned, at medium effort", () => {
  for (const path of ["dispatch", "project", "loop"] as const) {
    const d = profileDeps(cfg(), path);
    const impl = (d.agents as Record<string, { model?: string; effort?: string; description: string; prompt: string }>).implementer!;
    expect(impl.model).toBe(DEFAULT_MODELS.aliases.sonnet);
    expect(impl.effort).toBe("medium");
    expect(impl.description.length).toBeGreaterThan(20);
    expect(impl.prompt).toBe(implementerPrompt());
    expect(impl.prompt).toContain(QUALITY_RULE);
    expect(impl.prompt).toContain("Do not commit");
  }
  expect(DEFAULT_IMPLEMENTER).toEqual({ model: "sonnet", effort: "medium" });
});

test("config picks the implementer's model and effort; never on company, consult, judge, ingress or Codex", () => {
  const d = profileDeps(cfg({ implementer: { model: "haiku", effort: "low" } }), "dispatch");
  expect((d.agents as Record<string, unknown>).implementer).toMatchObject({ model: DEFAULT_MODELS.aliases.haiku, effort: "low" });
  for (const path of ["company", "consult", "judge", "ingress"] as const) expect((profileDeps(cfg(), path).agents as Record<string, unknown> | undefined)?.implementer).toBeUndefined();
  expect(profileDeps(cfg({ providers: { ownWork: "codex", customerWork: "gemini" } }), "dispatch").agents).toBeUndefined();
});

test("standard and big briefs and loop briefs carry the lead rule once; a quick order does not", () => {
  for (const b of [briefForSize("standard", "T"), briefForSize("big", "T"), loopBrief("T")]) {
    expect(b.split(LEAD_RULE)).toHaveLength(2);
  }
  expect(briefForSize("quick", "T")).not.toContain(LEAD_RULE);
  expect(LEAD_RULE).toContain("`implementer`");
});

test("T20: loopBrief names the silence token once when given one; without it the text is unchanged", () => {
  const plain = loopBrief("P");
  expect(loopBrief("P", {})).toBe(plain);
  expect(loopBrief("P", { silentToken: "" })).toBe(plain);
  const b = loopBrief("P", { silentToken: "NEO_SILENT" });
  expect(b.split("NEO_SILENT").length - 1).toBe(1);
  expect(b).toContain("If there is nothing to report, reply with exactly NEO_SILENT and nothing else.");
  expect(b.endsWith("\n\nP")).toBe(true);
});

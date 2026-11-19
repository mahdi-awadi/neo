// Plan P2 2.4: helpers without the long skill list. `subagents.implementer.noSkills` and
// `subagents.searcher.noSkills` remove the Skill tool from that helper and put its few rules in its own prompt.
// The planner keeps its skills. Both off by default (today's behaviour). No model call.
import { test, expect } from "bun:test";
import { readSubagentsCfg, SEARCHER_DEFAULTS } from "../src/engine/efficiency-cfg";
import { profileDeps } from "../src/engine/worker-profile";
import { agentCaps } from "../src/engine/agent-teams";
import { implementerPrompt, searcherPrompt, NO_SKILLS_IMPLEMENTER_RULES, RETURN_CONTRACT } from "../src/engine/standing-rules";

const base = {
  providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
  workers: { company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
  workerEnv: {},
};
const withSubagents = (raw: unknown) => ({ ...base, subagents: readSubagentsCfg(raw) });

test("config: noSkills is set only when exactly true, and never on the planner", () => {
  expect("noSkills" in readSubagentsCfg(undefined).implementer).toBe(false);
  expect(readSubagentsCfg({ implementer: { noSkills: true } }).implementer).toEqual({ maxTurns: 0, autoCompactWindow: 0, noSkills: true });
  for (const bad of [false, "yes", 1, null]) expect("noSkills" in readSubagentsCfg({ implementer: { noSkills: bad } }).implementer).toBe(false);
  expect("noSkills" in readSubagentsCfg({ planner: { noSkills: true } }).planner).toBe(false);
  expect(readSubagentsCfg(undefined).searcher).toEqual(SEARCHER_DEFAULTS);
  expect(readSubagentsCfg({ searcher: { noSkills: true } }).searcher!.noSkills).toBe(true);
  expect("noSkills" in readSubagentsCfg({ searcher: { noSkills: "yes" } }).searcher!).toBe(false);
});

test("agentCaps: noSkills denies Skill and keeps the denyAgent denies", () => {
  expect(agentCaps({ maxTurns: 0, autoCompactWindow: 0, noSkills: true })).toEqual({ disallowedTools: ["Skill"] });
  expect(agentCaps({ maxTurns: 0, autoCompactWindow: 0, denyAgent: true, noSkills: true })).toEqual({ disallowedTools: ["Agent", "Task", "Skill"] });
});

test("off (default): the implementer and the searcher are unchanged", () => {
  const d = profileDeps(withSubagents({ searcher: { enabled: true } }), "dispatch");
  expect(d.agents!.implementer.prompt).toBe(implementerPrompt());
  expect(d.agents!.implementer.disallowedTools).toBeUndefined();
  expect(d.agents!.searcher!.prompt).toBe(searcherPrompt());
  expect(d.agents!.searcher!.disallowedTools).toBeUndefined();
});

test("implementer noSkills: no Skill tool, its rules in its prompt; the planner keeps its skills", () => {
  const d = profileDeps(withSubagents({ implementer: { noSkills: true }, planner: { noSkills: true } }), "dispatch");
  const impl = d.agents!.implementer;
  expect(impl.disallowedTools).toEqual(["Skill"]);
  expect(impl.prompt).toBe(implementerPrompt({ noSkills: true }));
  for (const rule of NO_SKILLS_IMPLEMENTER_RULES) expect(impl.prompt).toContain(rule);
  expect(impl.prompt.endsWith(RETURN_CONTRACT)).toBe(true);
  expect(d.agents!.planner.disallowedTools).toBeUndefined();
});

test("implementer noSkills with a turn cap: both texts, one prompt", () => {
  const p = implementerPrompt({ maxTurns: 30, noSkills: true });
  expect(p).toContain("at most 30 turns");
  expect(p).toContain(NO_SKILLS_IMPLEMENTER_RULES[0]!);
  expect(implementerPrompt({ noSkills: false })).toBe(implementerPrompt());
});

test("searcher noSkills: Skill is denied and dropped from its tools; its prompt says so", () => {
  const d = profileDeps(withSubagents({ searcher: { enabled: true, noSkills: true, tools: ["Read", "Skill", "Grep"] } }), "dispatch");
  const s = d.agents!.searcher!;
  expect(s.tools).toEqual(["Read", "Grep"]);
  expect(s.disallowedTools).toEqual(["Skill"]);
  expect(s.prompt).toBe(searcherPrompt({ noSkills: true }));
  expect(s.prompt).not.toBe(searcherPrompt());
  expect(s.prompt.endsWith(RETURN_CONTRACT)).toBe(true);
});

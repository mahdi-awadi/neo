// Plan P2 2.3 / v2 M.2: the cheap `searcher` helper and the fork refusal. Both behind knobs in `subagents`
// (a replay harness section), both off by default. No model call.
import { test, expect } from "bun:test";
import { readSubagentsCfg, SEARCHER_DEFAULTS } from "../src/engine/efficiency-cfg";
import { profileDeps, searcherOn, CONSULT_DISALLOWED_TOOLS } from "../src/engine/worker-profile";
import { decide } from "../src/engine/governor";
import { buildCanUseTool, buildGovernorHook, type RunHandlers } from "../src/engine/session-runner";
import { BIG_HEAD, EXPLORE_SENTENCE, SEARCHER_SENTENCE, STANDARD_HEAD, bigHead, loopRulesBlock, searcherPrompt, standardHead, RETURN_CONTRACT } from "../src/engine/standing-rules";
import { assembleBrief, sizedBrief } from "../src/engine/brief-sections";
import { isForkCall } from "../src/engine/fork-call";

const base = {
  providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
  workers: { company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
  workerEnv: {},
};
const on = (over: Record<string, unknown> = {}) => ({ ...base, subagents: readSubagentsCfg({ searcher: { enabled: true, ...over } }) });

test("config: searcher and denyForks default off; the searcher defaults to Haiku 5.5, low effort, a 100k window", () => {
  const s = readSubagentsCfg(undefined);
  expect(s.searcher).toEqual(SEARCHER_DEFAULTS);
  expect(SEARCHER_DEFAULTS).toMatchObject({ enabled: false, model: "claude-haiku-5-5", effort: "low", autoCompactWindow: 100000 });
  expect(SEARCHER_DEFAULTS.tools).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "mcp__codebase-memory__search_graph"]));
  expect(s.denyForks).toBe(false);
  const bad = readSubagentsCfg({ searcher: { enabled: "yes", effort: "huge", autoCompactWindow: -1, tools: "Read", model: "" }, denyForks: 1 });
  expect(bad.searcher).toEqual(SEARCHER_DEFAULTS);
  expect(bad.denyForks).toBe(false);
  expect(readSubagentsCfg({ denyForks: true }).denyForks).toBe(true);
});

test("searcher off: no searcher agent and no fork flag (today's behaviour)", () => {
  const d = profileDeps({ ...base, subagents: readSubagentsCfg(undefined) }, "dispatch");
  expect(d.agents!.searcher).toBeUndefined();
  expect(d.denyForks).toBeUndefined();
});

test("searcher on: a read-only Haiku helper with no CLAUDE.md, low effort and a 100k window survives the agent normalisation", () => {
  const d = profileDeps(on(), "dispatch");
  const s = d.agents!.searcher!;
  expect(s.model).toBe("claude-haiku-5-5");
  expect(s.effort).toBe("low");
  expect(s.autoCompactWindow).toBe(100000);
  expect(s.omitClaudeMd).toBe(true);
  expect(s.prompt).toBe(searcherPrompt());
  expect(s.prompt.endsWith(RETURN_CONTRACT)).toBe(true);
  expect(s.tools).toEqual(SEARCHER_DEFAULTS.tools);
  // Only the paths that design and build get it; never a path without a planner.
  expect(profileDeps(on(), "company").agents?.searcher).toBeUndefined();
});

test("searcher tools: a write, shell, helper or index-changing tool in config is dropped", () => {
  const d = profileDeps(on({ tools: ["Read", "Bash", "Write", "Agent", "mcp__codebase-memory__index_repository", "Grep"] }), "loop");
  expect(d.agents!.searcher!.tools).toEqual(["Read", "Grep"]);
  for (const t of d.agents!.searcher!.tools!) expect(CONSULT_DISALLOWED_TOOLS).not.toContain(t);
});

test("searcher on a Codex run: no agent (Codex has no agents)", () => {
  const d = profileDeps({ ...on(), providers: { ownWork: "codex" as const, customerWork: "gemini" as const } }, "dispatch");
  if (d.provider === "codex") expect(d.agents).toBeUndefined();
});

test("lead rule: unchanged without the searcher; names the searcher, not Explore, with it", () => {
  expect(bigHead()).toBe(BIG_HEAD);
  expect(standardHead()).toBe(STANDARD_HEAD);
  expect(BIG_HEAD).toContain(EXPLORE_SENTENCE);
  expect(bigHead({ searcher: true })).toContain(SEARCHER_SENTENCE);
  expect(bigHead({ searcher: true })).not.toContain(EXPLORE_SENTENCE);
  expect(standardHead({ searcher: true })).toContain(SEARCHER_SENTENCE);
  expect(loopRulesBlock()).toContain(EXPLORE_SENTENCE);
  expect(loopRulesBlock({ searcher: true })).toContain(SEARCHER_SENTENCE);
  expect(sizedBrief("big", "T")).toBe(sizedBrief("big", "T", {}));
  expect(sizedBrief("standard", "T", { searcher: true })).toContain(SEARCHER_SENTENCE);
  const sys = assembleBrief({ size: "big", task: "T" }, "system", "claude", { searcher: true });
  expect(sys.prompt).toContain(SEARCHER_SENTENCE);
  expect(sys.prompt).not.toContain(EXPLORE_SENTENCE);
});

test("isForkCall: Agent or Task with subagent_type fork; a malformed type is malformed; other helpers are not forks", () => {
  expect(isForkCall("Agent", { subagent_type: "fork" })).toBe("fork");
  expect(isForkCall("Task", { subagent_type: "fork" })).toBe("fork");
  expect(isForkCall("Agent", { subagent_type: 7 })).toBe("malformed");
  expect(isForkCall("Agent", { subagent_type: "searcher" })).toBeUndefined();
  expect(isForkCall("Agent", {})).toBeUndefined();
  expect(isForkCall("Bash", { subagent_type: "fork" })).toBeUndefined();
});

test("governor: with denyForks a fork is denied (also a malformed helper type); without, it is allowed", () => {
  const ctx = { folder: "/home/p", outOfFolderWrites: "allow" as const };
  expect(decide("Agent", { subagent_type: "fork", prompt: "x" }, ctx)).toEqual({ allow: true });
  const v = decide("Agent", { subagent_type: "fork", prompt: "x" }, { ...ctx, denyForks: true });
  expect("deny" in v && v.deny).toContain("fork");
  expect("deny" in decide("Task", { subagent_type: "fork" }, { ...ctx, denyForks: true })).toBe(true);
  expect("deny" in decide("Agent", { subagent_type: ["fork"] }, { ...ctx, denyForks: true })).toBe(true);
  expect(decide("Agent", { subagent_type: "implementer" }, { ...ctx, denyForks: true })).toEqual({ allow: true });
});

test("profileDeps: subagents.denyForks sets the run flag on Claude runs", () => {
  expect(profileDeps({ ...base, subagents: readSubagentsCfg({ denyForks: true }) }, "dispatch").denyForks).toBe(true);
  expect(profileDeps({ ...base, subagents: readSubagentsCfg({ denyForks: true }) }, "consult").denyForks).toBe(true);
});

const handlers = (): RunHandlers => ({ onMessage: () => {}, onEscalation: async () => "allow" });

test("both governor call sites see the flag: canUseTool denies a fork, the hook forces it to canUseTool", async () => {
  const canUse = buildCanUseTool(handlers(), "/home/p", "neo", "allow", undefined, undefined, undefined, { denyForks: true });
  const r = await canUse("Agent", { subagent_type: "fork", prompt: "x" });
  expect(r.behavior).toBe("deny");
  const open = buildCanUseTool(handlers(), "/home/p", "neo", "allow");
  expect((await open("Agent", { subagent_type: "fork", prompt: "x" })).behavior).toBe("allow");
  const hook = buildGovernorHook("/home/p", "allow", undefined, undefined, undefined, undefined, { denyForks: true });
  const pre = { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "fork" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "/home/p" };
  const out = (await hook(pre as never, "t", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
  expect(out.hookSpecificOutput?.permissionDecision).toBe("ask");
  const openHook = buildGovernorHook("/home/p", "allow");
  expect(await openHook(pre as never, "t", { signal: new AbortController().signal })).toEqual({});
});

test("searcherOn: Claude, a path that designs and builds, and the switch on; else false", () => {
  const c = on();
  expect(searcherOn(c, "dispatch", "claude")).toBe(true);
  expect(searcherOn(c, "loop", "claude")).toBe(true);
  expect(searcherOn(c, "secretary", "claude")).toBe(false);
  expect(searcherOn(c, "dispatch", "codex")).toBe(false);
  expect(searcherOn({ subagents: readSubagentsCfg(undefined) }, "dispatch", "claude")).toBe(false);
});

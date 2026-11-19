// Plan P2 2.2, 2.5, 2.13 and plan v2 M.1 (ADR-0122): the `leads` knobs. Every default keeps today's launch.
import { expect, test } from "bun:test";
import { asksLongContext, LEADS_DEFAULTS, readLeadsCfg } from "../src/engine/leads-cfg";
import { profileDeps } from "../src/engine/worker-profile";
import { runConfig } from "../src/engine/session-runner";

const base = {
  providers: { ownWork: "subscription" as const, customerWork: "gemini" as const },
  workers: { company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
  workerEnv: {},
  models: { default: "claude-opus-5-5", aliases: { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" } },
};
const withLeads = (leads: unknown, more: Record<string, unknown> = {}) => ({ ...base, ...more, leads: readLeadsCfg(leads) });

test("defaults: everything off, today's values", () => {
  for (const raw of [undefined, null, 1, "x", [], {}]) expect(readLeadsCfg(raw)).toEqual(LEADS_DEFAULTS as typeof LEADS_DEFAULTS & object);
  expect(LEADS_DEFAULTS.longContext.enabled).toBe(false);
  expect(LEADS_DEFAULTS.contextPack.enabled).toBe(false);
  expect(LEADS_DEFAULTS.planner.effortUnlessRisk).toBeUndefined();
  expect(LEADS_DEFAULTS.advisor).toEqual({ enabled: false, model: "opus", maxCalls: 3 });
  expect(LEADS_DEFAULTS.ladder.bigLead).toBe("opus");
  const bad = readLeadsCfg({ advisor: { enabled: "yes", maxCalls: 0, model: " " }, planner: { effortUnlessRisk: "huge" }, ladder: { bigLead: "haiku" } });
  expect(bad.advisor).toEqual(LEADS_DEFAULTS.advisor);
  expect(bad.planner.effortUnlessRisk).toBeUndefined();
  expect(bad.ladder.bigLead).toBe("opus");
});

test("asksLongContext: a whole word only", () => {
  expect(asksLongContext("/1m build the importer", ["/1m"])).toBe(true);
  expect(asksLongContext("please, /1M: build it", ["/1m"])).toBe(true);
  expect(asksLongContext("import 1m rows /1mx", ["/1m"])).toBe(false);
  expect(asksLongContext("anything", [])).toBe(false);
});

test("2.2: the 1M flag upgrades a big order only when the knob is on", () => {
  const small = { workerContext: { bigTokens: 200000 } };
  // Knob off: the flag changes nothing.
  expect(profileDeps(withLeads({}, small), "dispatch", { orderSize: "big", longContext: true }).contextTokens).toBe(200000);
  // Knob on: a flagged big order gets 1M, an unflagged one keeps bigTokens.
  const on = withLeads({ longContext: { enabled: true } }, small);
  expect(profileDeps(on, "dispatch", { orderSize: "big", longContext: true }).contextTokens).toBe(1000000);
  expect(profileDeps(on, "dispatch", { orderSize: "big" }).contextTokens).toBe(200000);
  // Never for a standard order, and never past the untrusted-size veto.
  expect(profileDeps(on, "dispatch", { orderSize: "standard", longContext: true }).contextTokens).toBe(200000);
  expect(profileDeps(on, "dispatch", { orderSize: "big", longContext: true, contextTokens: 200000 }).contextTokens).toBe(200000);
});

test("2.5: the planner effort drops only when no risk rule fired and the knob is set", () => {
  const planner = (cfg: ReturnType<typeof withLeads>, b: Record<string, unknown>) => profileDeps(cfg, "dispatch", { orderSize: "big", ...b }).agents?.planner?.effort;
  expect(planner(withLeads({}), { plannerRisk: false })).toBe("max");
  const on = withLeads({ planner: { effortUnlessRisk: "high" } });
  expect(planner(on, { plannerRisk: false })).toBe("high");
  expect(planner(on, { plannerRisk: true })).toBe("max");
  // Unknown risk (a loop, a project session) keeps today's effort.
  expect(planner(on, {})).toBe("max");
});

test("2.13: the ladder makes the big dispatch lead Sonnet; a configured model still wins", () => {
  expect(profileDeps(withLeads({}), "dispatch", { orderSize: "big" }).model).toBe("claude-opus-5-5");
  const on = withLeads({ ladder: { bigLead: "sonnet" } });
  const d = profileDeps(on, "dispatch", { orderSize: "big" });
  expect(d.model).toBe("claude-sonnet-5-5");
  expect(d.agents?.planner?.model).toBe("claude-opus-5-5");
  const pinned = withLeads({ ladder: { bigLead: "sonnet" } }, { workers: { ...base.workers, dispatch: { bySize: { big: { model: "opus" } } } } });
  expect(profileDeps(pinned, "dispatch", { orderSize: "big" }).model).toBe("claude-opus-5-5");
  // Only the dispatch path: a big loop keeps its lead.
  expect(profileDeps(on, "loop", { orderSize: "big" }).model).toBe("claude-opus-5-5");
});

test("M.1: the advisor is set for Sonnet leads only, and reaches the SDK settings", () => {
  // Off: nothing is passed, so the user settings apply as today.
  const off = profileDeps(withLeads({}), "dispatch", { orderSize: "standard" });
  expect(off.advisorModel).toBeUndefined();
  expect((runConfig(off).settings as Record<string, unknown> | undefined)?.advisorModel).toBeUndefined();
  const on = withLeads({ advisor: { enabled: true, maxCalls: 2 } });
  const sonnet = profileDeps(on, "dispatch", { orderSize: "standard" });
  expect(sonnet.model).toBe("claude-sonnet-5-5");
  expect(sonnet.advisorModel).toBe("claude-opus-5-5");
  expect(sonnet.advisorMaxCalls).toBe(2);
  expect((runConfig(sonnet).settings as Record<string, unknown>).advisorModel).toBe("claude-opus-5-5");
  // An Opus lead and a non-lead path get none.
  expect(profileDeps(on, "dispatch", { orderSize: "big" }).advisorModel).toBeUndefined();
  expect(profileDeps(on, "judge").advisorModel).toBeUndefined();
});

test("2.9: the planner is told about the pack only on dispatch with the knob on", () => {
  const prompt = (cfg: ReturnType<typeof withLeads>, path: "dispatch" | "loop") => profileDeps(cfg, path, { orderSize: "big" }).agents?.planner?.prompt ?? "";
  expect(prompt(withLeads({}), "dispatch")).not.toContain("context-pack.md");
  expect(prompt(withLeads({ contextPack: { enabled: true } }), "dispatch")).toContain(".neo/scratch/context-pack.md");
  expect(prompt(withLeads({ contextPack: { enabled: true } }), "loop")).not.toContain("context-pack.md");
});

import { longCheckpointCfg, plannerRiskAtLaunch, advisorLine } from "../src/engine/leads-cfg";
test("2.2: the absolute checkpoint is off only for a flagged 1M run", () => {
  const p = { checkpointTokens: 150000, sweetSpotPct: 0.4 };
  expect(longCheckpointCfg(p, { longContext: true, contextTokens: 1000000 }).checkpointTokens).toBe(0);
  expect(longCheckpointCfg(p, { longContext: true, contextTokens: 200000 })).toBe(p);
  expect(longCheckpointCfg(p, { contextTokens: 1000000 })).toBe(p);
});

test("2.5: the risk at launch is the size-up rule or a migration work kind; no todo is unknown", () => {
  const cfg = readLeadsCfg({});
  const led = (sizeUp?: { rule: string }) => ({ todoById: (id: number) => (id === 1 ? { ...(sizeUp ? { sizeUp } : {}) } : undefined) });
  expect(plannerRiskAtLaunch(led({ rule: "auth" }), { todoId: 1 }, cfg)).toBe(true);
  expect(plannerRiskAtLaunch(led({ rule: "files" }), { todoId: 1 }, cfg)).toBe(false);
  expect(plannerRiskAtLaunch(led(), { todoId: 1, workKind: "migration" }, cfg)).toBe(true);
  expect(plannerRiskAtLaunch(led(), { todoId: 1, workKind: "feature" }, cfg)).toBe(false);
  expect(plannerRiskAtLaunch(led(), { todoId: 2 }, cfg)).toBeUndefined();
  expect(plannerRiskAtLaunch(led(), {}, cfg)).toBeUndefined();
});

test("M.1: the advisor line names the count and the three moments", () => {
  expect(advisorLine(3)).toContain("at most 3 times");
  expect(advisorLine(3)).toContain("before the final commit");
});

import { runOrder } from "../src/engine/session-runner";
test("M.1: each advisor call is an advisor_call event; the ones over the count are marked; settings carry the model", async () => {
  let settings: Record<string, unknown> = {};
  const call = (n: number) => ({ type: "assistant", message: { id: `m${n}`, content: [{ type: "server_tool_use", id: `srv${n}`, name: "advisor", input: {} }] } });
  const q = (args: { options: { settings?: Record<string, unknown> } }) => {
    settings = args.options.settings ?? {};
    return (async function* () {
      yield call(1); yield call(2); yield call(3);
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  const events: Array<Record<string, unknown> | undefined> = [];
  await runOrder(
    { id: "o1", source: "neo", folder: "/tmp", task: "t", chatId: 1, createdAt: 1 },
    { onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k, d) => { if (k === "advisor_call") events.push(d); } },
    { query: q as never, advisorModel: "claude-opus-5-5", advisorMaxCalls: 2 },
  );
  expect(settings.advisorModel).toBe("claude-opus-5-5");
  expect(events).toEqual([{ count: 1, max: 2 }, { count: 2, max: 2 }, { count: 3, max: 2, overCap: true }]);
});

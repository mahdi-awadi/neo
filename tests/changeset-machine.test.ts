import { describe, expect, test } from "bun:test";
import {
  CHANGESET_TRANSITIONS, LEG_TRANSITIONS, cancelActions, canMoveChangeset, canMoveLeg, nextActions,
  type LegFacts, type MachineChangeset, type MachineLeg,
} from "../src/engine/changeset-machine";
import { CHANGESET_STATES, LEG_STATES, type LiveFact } from "../src/engine/changeset-types";

const cfg = { proposalTtlMs: 0, notLiveNoticeHours: 0, proposeDeploys: true };
const cs = (o: Partial<MachineChangeset> = {}): MachineChangeset =>
  ({ id: 1, state: "running", kind: "breaking", envs: ["staging", "prod"], createdAt: 0, ...o });
const leg = (key: string, seq: number, role: MachineLeg["role"], after: string[], state: MachineLeg["state"], o: Partial<MachineLeg> = {}): MachineLeg =>
  ({ id: seq * 10, key, seq, role, after, state, ...o });
const fx = (o: Record<string, Partial<LegFacts>>): Map<string, LegFacts> =>
  new Map(Object.entries(o).map(([k, v]) => [k, { live: [], ...v }]));
const live = (env: "staging" | "prod", state: LiveFact["state"], source: LiveFact["source"] = "probe"): LiveFact => ({ env, state, source });
const todo = (status: string, verdict?: string) => ({ id: 5, status, ...(verdict ? { verdict } : {}) }) as LegFacts["todo"];
const chain = (s1: MachineLeg["state"], s2: MachineLeg["state"] = "held", s3: MachineLeg["state"] = "held") => [
  leg("expand", 1, "expand", [], s1), leg("consumer:web", 2, "consumer", ["expand"], s2), leg("contract", 3, "contract", ["consumer:web"], s3),
];

describe("tables", () => {
  test("every state has a row and final states have no way out", () => {
    for (const s of CHANGESET_STATES) expect(CHANGESET_TRANSITIONS[s]).toBeDefined();
    for (const s of LEG_STATES) expect(LEG_TRANSITIONS[s]).toBeDefined();
    for (const s of ["done", "cancelled", "rejected", "expired", "superseded"] as const) expect(CHANGESET_TRANSITIONS[s]).toEqual([]);
    expect(LEG_TRANSITIONS.skipped).toEqual([]);
    expect(LEG_TRANSITIONS.cancelled).toEqual([]);
    expect(LEG_TRANSITIONS.live).toEqual(["ready"]);
  });
  test("every pair not in the table is refused", () => {
    expect(canMoveLeg("held", "running")).toBe(false);
    expect(canMoveLeg("queued", "checking")).toBe(false);
    expect(canMoveLeg("ready", "failed")).toBe(false);
    expect(canMoveLeg("failed", "running")).toBe(false);
    expect(canMoveLeg("held", "queued")).toBe(true);
    expect(canMoveChangeset("proposed", "done")).toBe(false);
    expect(canMoveChangeset("done", "running")).toBe(false);
    expect(canMoveChangeset("needs_operator", "running")).toBe(true);
  });
});

describe("6.2.5 the leg hold", () => {
  test("at approval only the seq 1 leg is queued", () => {
    expect(nextActions(cs(), chain("held"), fx({}), cfg, 1)).toEqual([{ do: "queue", leg: "expand" }]);
  });
  test("a consumer stays held until the expand leg is live, then is queued once", () => {
    expect(nextActions(cs(), chain("ready"), fx({}), cfg, 1)).toEqual([]);
    expect(nextActions(cs(), chain("live"), fx({}), cfg, 1)).toEqual([{ do: "queue", leg: "consumer:web" }]);
  });
  test("a leg before it that is not in `after` still holds it", () => {
    const legs = [leg("a", 1, "provider", [], "ready"), leg("b", 2, "consumer", [], "held")];
    expect(nextActions(cs(), legs, fx({}), cfg, 1)).toEqual([]);
  });
  test("a skipped leg counts as satisfied", () => {
    expect(nextActions(cs(), chain("live", "skipped"), fx({}), cfg, 1)).toContainEqual({ do: "queue", leg: "contract" });
  });
  test("a proposed or final change-set queues nothing", () => {
    expect(nextActions(cs({ state: "proposed" }), chain("held"), fx({}), cfg, 1)).toEqual([]);
    expect(nextActions(cs({ state: "cancelled" }), chain("held"), fx({}), cfg, 1)).toEqual([]);
  });
});

describe("6.2.6 leg states from todo facts", () => {
  const one = (state: MachineLeg["state"], role: MachineLeg["role"], t: LegFacts["todo"]) =>
    nextActions(cs(), [leg("x", 1, role, [], state)], fx({ x: { todo: t } }), cfg, 1).filter((a) => a.do !== "set");
  test("queued, retry, waiting keep a queued leg queued; running starts it", () => {
    for (const s of ["queued", "retry", "waiting"]) expect(one("queued", "expand", todo(s))).toEqual([]);
    expect(one("queued", "expand", todo("running"))).toMatchObject([{ do: "leg", to: "running" }]);
  });
  test("a todo that ended under a queued leg first moves it to running (no table skip)", () => {
    expect(one("queued", "expand", todo("done", "ready"))).toMatchObject([{ do: "leg", to: "running" }]);
    expect(one("queued", "expand", todo("failed"))).toMatchObject([{ do: "leg", to: "failed" }]);
  });
  test("done ready: provider side checks, consumer is ready", () => {
    for (const role of ["provider", "expand", "contract"] as const) expect(one("running", role, todo("done", "ready"))).toMatchObject([{ to: "checking" }]);
    expect(one("running", "consumer", todo("done", "ready"))).toMatchObject([{ to: "ready" }]);
  });
  test("done no_change_needed is live with no_change", () => {
    expect(one("running", "consumer", todo("done", "no_change_needed"))).toMatchObject([{ to: "live", patch: { noChange: true } }]);
  });
  test("awaiting-acceptance stays running", () => {
    expect(one("running", "consumer", todo("awaiting-acceptance"))).toEqual([]);
  });
  test("failed, cancelled and any other verdict fail the leg", () => {
    expect(one("running", "consumer", todo("failed"))).toMatchObject([{ to: "failed" }]);
    expect(one("running", "consumer", todo("cancelled"))).toMatchObject([{ to: "failed" }]);
    for (const v of ["blocked", "failed", "dropped", "handback", "unreported", "stale"]) {
      expect(one("running", "consumer", todo("done", v))).toMatchObject([{ to: "failed" }]);
    }
    expect(one("running", "consumer", todo("done"))).toMatchObject([{ to: "failed" }]);
  });
  test("no todo fact moves nothing", () => {
    expect(one("running", "consumer", undefined)).toEqual([]);
    expect(one("queued", "consumer", undefined)).toEqual([]);
  });
  test("the todo's order, head and verification ride on the move", () => {
    const t = { id: 5, status: "done", verdict: "ready", orderId: "o1", headSha: "abc", verificationId: 7 } as LegFacts["todo"];
    expect(one("running", "consumer", t)).toEqual([{ do: "leg", leg: "x", to: "ready", reason: "ready", patch: { orderId: "o1", headSha: "abc", verificationId: 7 } }]);
  });
});

describe("the leg gate", () => {
  const run = (g?: LegFacts["gate"], decision?: LegFacts["decision"]) =>
    nextActions(cs(), [leg("p", 1, "contract", [], "checking")], fx({ p: { gate: g, decision } }), cfg, 1).filter((a) => a.do !== "set");
  test("no gate record asks for the gate; pending waits", () => {
    expect(run()).toEqual([{ do: "gate", leg: "p" }]);
    expect(run({ state: "pending" })).toEqual([]);
  });
  test("pass is ready; fail is failed", () => {
    expect(run({ state: "pass" })).toMatchObject([{ to: "ready" }]);
    expect(run({ state: "fail", reason: "web fails" })).toMatchObject([{ to: "failed", reason: "web fails" }]);
  });
  test("coverage raises one coverage decision and keeps the leg checking", () => {
    expect(run({ state: "coverage" })).toMatchObject([{ do: "decide", why: "coverage" }]);
    expect(run({ state: "coverage" }, "coverage")).toEqual([]);
  });
});

describe("6.2.8 live and done", () => {
  test("ready becomes live only when live or not applicable in every target environment", () => {
    const legs = [leg("a", 1, "consumer", [], "ready")];
    const go = (l: LiveFact[]) => nextActions(cs(), legs, fx({ a: { live: l } }), { ...cfg, proposeDeploys: false }, 1).filter((a) => a.do === "leg");
    expect(go([live("staging", "live"), live("prod", "live")])).toMatchObject([{ to: "live" }]);
    expect(go([live("staging", "live"), live("prod", "not_applicable", "none")])).toMatchObject([{ to: "live" }]);
    expect(go([live("staging", "live"), live("prod", "unknown")])).toEqual([]);
    expect(go([live("staging", "live")])).toEqual([]);
    expect(go([])).toEqual([]);
  });
  test("done only when every leg is live or skipped", () => {
    expect(nextActions(cs(), chain("live", "live", "skipped"), fx({}), cfg, 1)).toEqual([{ do: "set", to: "done", reason: "every leg is live or skipped" }]);
    expect(nextActions(cs(), chain("live", "live", "ready"), fx({ contract: { live: [] } }), { ...cfg, proposeDeploys: false }, 1).some((a) => a.do === "set")).toBe(false);
    expect(nextActions(cs(), chain("live", "live", "cancelled"), fx({}), cfg, 1)).toEqual([]);
  });
  test("done from needs_operator is allowed (Keep both forms)", () => {
    expect(nextActions(cs({ state: "needs_operator" }), chain("live", "live", "skipped"), fx({}), cfg, 1)).toEqual([{ do: "set", to: "done", reason: "every leg is live or skipped" }]);
  });
  test("a change-set with no legs is never done", () => {
    expect(nextActions(cs(), [], fx({}), cfg, 1)).toEqual([]);
  });
});

describe("6.2.9 a failed leg", () => {
  const legs = [
    leg("expand", 1, "expand", [], "live"),
    leg("consumer:web", 2, "consumer", ["expand"], "failed"),
    leg("consumer:app", 2, "consumer", ["expand"], "running"),
    leg("contract", 3, "contract", ["consumer:web", "consumer:app"], "held"),
  ];
  test("pauses only its dependents, raises one decision, leaves the others running", () => {
    const a = nextActions(cs(), legs, fx({ "consumer:app": { todo: todo("running") } }), cfg, 1);
    expect(a.filter((x) => x.do === "leg")).toEqual([{ do: "leg", leg: "contract", to: "paused", reason: "a leg it depends on failed" }]);
    expect(a.filter((x) => x.do === "decide")).toEqual([{ do: "decide", leg: "consumer:web", why: "failed", detail: "the leg failed" }]);
  });
  test("the change-set is needs_operator once the decision is open, and back to running when none is", () => {
    expect(nextActions(cs(), legs, fx({ "consumer:web": { decision: "failed" } }), cfg, 1)).toContainEqual({ do: "set", to: "needs_operator", reason: "a leg decision is open" });
    expect(nextActions(cs({ state: "needs_operator" }), legs, fx({}), cfg, 1).filter((a) => a.do === "set")).toEqual([{ do: "set", to: "running", reason: "no leg decision is open" }]);
    expect(nextActions(cs({ state: "needs_operator" }), legs, fx({ "consumer:web": { decision: "failed" } }), cfg, 1).some((a) => a.do === "set")).toBe(false);
  });
  test("an open decision does not raise a second one", () => {
    expect(nextActions(cs(), legs, fx({ "consumer:web": { decision: "failed" } }), cfg, 1).some((a) => a.do === "decide")).toBe(false);
  });
  test("after a retry the paused legs return to held; a skip does the same", () => {
    const retried = [legs[0]!, { ...legs[1]!, state: "queued" as const }, legs[2]!, leg("contract", 3, "contract", ["consumer:web", "consumer:app"], "paused")];
    expect(nextActions(cs(), retried, fx({}), cfg, 1)).toContainEqual({ do: "leg", leg: "contract", to: "held", reason: "the failure it waited on is gone" });
    const skipped = [legs[0]!, { ...legs[1]!, state: "skipped" as const }, legs[2]!, leg("contract", 3, "contract", ["consumer:web", "consumer:app"], "paused")];
    expect(nextActions(cs(), skipped, fx({}), cfg, 1)).toContainEqual({ do: "leg", leg: "contract", to: "held", reason: "the failure it waited on is gone" });
  });
  test("a paused leg stays paused while its failure stands, transitively", () => {
    const l = [leg("a", 1, "expand", [], "failed"), leg("b", 2, "consumer", ["a"], "paused"), leg("c", 3, "contract", ["b"], "paused")];
    expect(nextActions(cs(), l, fx({ a: { decision: "failed" } }), cfg, 1).filter((x) => x.do === "leg")).toEqual([]);
  });
  test("a held leg two steps downstream is paused in the same tick", () => {
    const l = [leg("a", 1, "expand", [], "failed"), leg("b", 2, "consumer", ["a"], "held"), leg("c", 3, "contract", ["b"], "held")];
    expect(nextActions(cs(), l, fx({}), cfg, 1).filter((x) => x.do === "leg").map((x) => (x as { leg: string }).leg)).toEqual(["b", "c"]);
  });
});

describe("6.2.10 confirm and proposals", () => {
  const legs = [leg("a", 1, "consumer", [], "ready", { readyAt: 0 })];
  test("a confirm source raises one confirm decision per environment", () => {
    const a = nextActions(cs(), legs, fx({ a: { live: [live("staging", "unknown", "confirm"), live("prod", "unknown", "confirm")] } }), cfg, 1);
    expect(a.filter((x) => x.do === "decide")).toEqual([
      { do: "decide", leg: "a", why: "confirm", env: "staging", detail: "Neo cannot see staging; confirm it is live" },
      { do: "decide", leg: "a", why: "confirm", env: "prod", detail: "Neo cannot see prod; confirm it is live" },
    ]);
  });
  test("a confirmation (live fact) makes that environment count", () => {
    const a = nextActions(cs(), legs, fx({ a: { live: [live("staging", "live", "confirm"), live("prod", "unknown", "confirm")] } }), cfg, 1);
    expect(a.filter((x) => x.do === "decide")).toMatchObject([{ env: "prod" }]);
  });
  test("a deploy is proposed per environment in order: production only after staging is live", () => {
    const f = (s: LiveFact["state"]) => fx({ a: { live: [live("staging", s, "belief"), live("prod", "not_live", "belief")] } });
    expect(nextActions(cs(), legs, f("not_live"), cfg, 1).filter((x) => x.do === "propose")).toEqual([{ do: "propose", leg: "a", env: "staging" }]);
    expect(nextActions(cs(), legs, f("live"), cfg, 1).filter((x) => x.do === "propose")).toEqual([{ do: "propose", leg: "a", env: "prod" }]);
    expect(nextActions(cs(), legs, f("not_live"), { ...cfg, proposeDeploys: false }, 1).some((x) => x.do === "propose")).toBe(false);
  });
  test("the not-live notice appears after the configured hours", () => {
    const f = fx({ a: { live: [live("staging", "live"), live("prod", "unknown")] } });
    const c = { ...cfg, notLiveNoticeHours: 2 };
    expect(nextActions(cs(), legs, f, c, 2 * 3_600_000 - 1).some((x) => x.do === "notice")).toBe(false);
    expect(nextActions(cs(), legs, f, c, 2 * 3_600_000).filter((x) => x.do === "notice")).toEqual([{ do: "notice", leg: "a", env: "prod" }]);
  });
});

describe("6.2.11 regression", () => {
  const legs = chain("live", "held");
  test("a live leg whose environment lost its commit goes back to ready with one regressed decision; dependents stay held", () => {
    const a = nextActions(cs(), legs, fx({ expand: { live: [live("staging", "live"), live("prod", "not_live")] } }), cfg, 1);
    expect(a).toContainEqual({ do: "leg", leg: "expand", to: "ready", reason: "a regression in prod" });
    expect(a).toContainEqual({ do: "decide", leg: "expand", why: "regressed", env: "prod", detail: "prod shows a commit without this leg" });
    // the dependent is queued by the pre-regression state; the runner re-derives next tick, never before
  });
  test("unknown is not a regression; a no_change leg and a confirm source never regress", () => {
    expect(nextActions(cs(), legs, fx({ expand: { live: [live("prod", "unknown")] } }), cfg, 1).some((x) => x.do === "decide")).toBe(false);
    const nc = [leg("a", 1, "consumer", [], "live", { noChange: true })];
    expect(nextActions(cs(), nc, fx({ a: { live: [live("prod", "not_live")] } }), cfg, 1).some((x) => x.do === "decide")).toBe(false);
    expect(nextActions(cs(), legs, fx({ expand: { live: [live("prod", "not_live", "confirm")] } }), cfg, 1).some((x) => x.do === "decide")).toBe(false);
  });
  test("a regression stops the change-set from being done in that tick", () => {
    const all = [leg("a", 1, "consumer", [], "live")];
    const a = nextActions(cs(), all, fx({ a: { live: [live("prod", "not_live")] } }), cfg, 1);
    expect(a.some((x) => x.do === "set" && x.to === "done")).toBe(false);
  });
});

describe("6.2.12 cancel and expiry", () => {
  test("cancel moves held, paused, queued and failed legs and leaves running, ready and live", () => {
    const legs = ["held", "paused", "queued", "failed", "running", "checking", "ready", "live"].map((s, i) => leg(`k${i}`, 1, "consumer", [], s as MachineLeg["state"]));
    expect(cancelActions(legs).map((a) => (a as { leg: string }).leg)).toEqual(["k0", "k1", "k2", "k3"]);
    expect(cancelActions(legs).every((a) => a.do === "leg" && a.to === "cancelled")).toBe(true);
  });
  test("a proposed change-set expires after the TTL; 0 never expires", () => {
    const p = cs({ state: "proposed", createdAt: 100 });
    expect(nextActions(p, [], fx({}), { ...cfg, proposalTtlMs: 50 }, 149)).toEqual([]);
    expect(nextActions(p, [], fx({}), { ...cfg, proposalTtlMs: 50 }, 150)).toEqual([{ do: "set", to: "expired", reason: "no answer in time" }]);
    expect(nextActions(p, [], fx({}), cfg, 1e15)).toEqual([]);
  });
});

describe("the guard turns a refused move into a wait", () => {
  test("no nominal path ever yields a wait", () => {
    const a = nextActions(cs(), chain("running"), fx({ expand: { todo: todo("done", "ready") } }), cfg, 1);
    expect(a.some((x) => x.do === "wait")).toBe(false);
  });
  test("a leg state outside the tables yields no leg move", () => {
    const a = nextActions(cs(), [leg("x", 1, "consumer", [], "bogus" as MachineLeg["state"])], fx({}), cfg, 1);
    expect(a).toEqual([]);
  });
});

describe("review: a regression holds its dependents the same tick", () => {
  test("a live leg that regresses does not let a held dependent be queued in the same action list", () => {
    const legs = [leg("expand", 1, "expand", [], "live"), leg("consumer:web", 2, "consumer", ["expand"], "held")];
    const acts = nextActions(cs({ envs: ["prod"] }), legs, fx({ expand: { live: [live("prod", "not_live")] } }), cfg, 1);
    expect(acts.some((a) => a.do === "queue")).toBe(false);
    expect(acts).toContainEqual(expect.objectContaining({ do: "leg", leg: "expand", to: "ready" }));
  });
});

// W3 T17 (spec §6.3-§6.5; D.5, D.7, D.9): the dep-updates gate, the card's handler and the combined update.
import { describe, expect, test } from "bun:test";
import EN from "../src/frontends/web/locales/en/console.json";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { answerEngineDecision, registerEngineHandler, type Catalogue, type EngineDecisionDeps } from "../src/engine/engine-decisions";
import { applyDepChoice, depUpdatesGate, depsHandler, type DepsHandlerDeps } from "../src/engine/deps-loop";
import { depGroups, setIdentities } from "../src/engine/deps";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import { runGate, configureLoopBuiltins, type BuiltinGateArgs } from "../src/engine/loop-gate";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { LOOPS } from "../src/engine/loops";
import { dayKey } from "../src/engine/local-day";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 2, 9);
const LOOP = LOOPS.find((l) => l.name === "dep-updates")!;
const ctx = (observe = false) => ({ observe, how: "scheduled" as const });
const cfgWith = (deps: Partial<PrCfg["deps"]> = {}): PrCfg => ({ ...DEFAULT_PR_CFG, deps: { ...DEFAULT_PR_CFG.deps, enabled: true, ...deps } });
const tick = () => new Promise((r) => setTimeout(r, 0));

interface Sub { project: string; brief: string; workClass: string; workKind?: string; engineSize?: string; cause?: unknown }
function rig(o: { pr?: PrCfg; refuse?: boolean } = {}) {
  const led: Ledger = openLedger(":memory:");
  let clock = T0;
  const said: string[] = [];
  const subs: Sub[] = [];
  const todo = {
    launcher: () => ({ deps: {} as never, replyChat: 1 }),
    submit: async (p: Sub) => {
      subs.push(p);
      if (o.refuse) return "Held: the reserve is low";
      const t = led.addTodo({ project: p.project.split("/").pop()!, folder: p.project, brief: p.brief, workClass: "background", createdBy: "operator" }, clock);
      return `Queued todo #${t.id}`;
    },
  };
  const engine: EngineDecisionDeps = {
    ledger: led, chatId: 5, now: () => clock, raise: (p) => raiseOperatorDecision({ ledger: led }, p), say: (_c, t) => void said.push(t),
  };
  const hd: DepsHandlerDeps = { ledger: led, cfg: () => o.pr ?? cfgWith(), todo: () => todo as never, now: () => clock };
  registerEngineHandler("deps", depsHandler(hd));
  const args = (over: Partial<BuiltinGateArgs> = {}): BuiltinGateArgs => ({ ledger: led as never, now: () => clock, pr: o.pr ?? cfgWith(), prExtras: { engine }, ...over });
  const fire = (observe = false, over: Partial<BuiltinGateArgs> = {}) => depUpdatesGate(LOOP, ctx(observe), args(over));
  const pr = (project: string, n: number, f: Record<string, string | number> = {}) =>
    led.insertAttention({
      project, folder: `/home/${project}`, source: "github", kind: "pr_open", key: String(n), title: `PR #${n}`, severity: "low", url: `u${n}`,
      facts: { pr: n, bot: 1, base: "main", ci: "success", grouped: 1, dep: `pkg${n}`, from: "1.0.0", to: "1.1.0", jump: "minor", ...f },
    }, clock);
  const group = (project: string) => led.insertAttention({ project, folder: `/home/${project}`, source: "github", kind: "dep_updates", key: "main", title: "deps", severity: "low" }, clock);
  const alert = (project: string, n: number, pkg: string, severity: string) =>
    led.insertAttention({ project, folder: `/home/${project}`, source: "github", kind: "dependabot", key: String(n), title: "a", severity: "high", facts: { alert: n, severity, package: pkg } }, clock);
  const cards = () => led.listOpenDecisions().filter((d) => d.orderId?.startsWith("engine:deps:"));
  const label = (text: string) => text;
  return { led, hd, engine, subs, said, fire, pr, group, alert, cards, label, advance: (ms: number) => { clock += ms; }, args };
}
const ctxOf = (r: Awaited<ReturnType<ReturnType<typeof rig>["fire"]>>): string => ("context" in r && r.context ? r.context : "detail" in r ? r.detail : "");

describe("the gate and its definition", () => {
  test("the loop is script-only, cron-triggered, observed and off by default", () => {
    expect(LOOP.prompt).toBe("");
    expect(LOOP.gate).toEqual({ kind: "builtin", name: "dep-updates" });
    expect(LOOP.trigger).toEqual({ kind: "cron", expr: DEFAULT_PR_CFG.deps.cron });
    expect(LOOP.observe).toBe(true);
    expect(LOOP.enabledByDefault).toBe(false);
  });
  test("runGate reaches the built-in; deps off is a skip", async () => {
    const r = rig({ pr: { ...DEFAULT_PR_CFG } });
    expect(await runGate(LOOP, ctx(), { loops: DEFAULT_LOOPS_CFG })).toMatchObject({ fire: false, error: true });
    configureLoopBuiltins({ cfg: () => ({}) as never, ledger: r.led, now: () => T0, pr: () => DEFAULT_PR_CFG, prExtras: { engine: r.engine } });
    try {
      expect(await runGate(LOOP, ctx(), { loops: DEFAULT_LOOPS_CFG })).toEqual({ fire: false, detail: "dependency updates are off" });
    } finally { configureLoopBuiltins(undefined); }
  });
});

describe("D.5 the dep-updates fire", () => {
  test("raises one card for the open groups; a second fire raises none", async () => {
    const r = rig();
    r.pr("shop", 1); r.pr("shop", 2, { jump: "major" }); r.pr("blog", 3);
    const res = await r.fire();
    expect(res.fire).toBe(true);
    const open = r.cards();
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe("Dependency updates: 3 waiting in 2 projects");
    await r.fire();
    expect(r.cards()).toHaveLength(1);
  });
  test("a PR that closes does not change what was asked: no new card", async () => {
    const r = rig();
    const a = r.pr("shop", 1); r.pr("shop", 2);
    await r.fire();
    r.led.updateAttention(a, { resolvedAt: T0 + 1 });
    await r.fire();
    expect(r.cards()).toHaveLength(1);
  });
  test("a new PR closes the open card as moot and raises the new one", async () => {
    const r = rig();
    r.pr("shop", 1);
    await r.fire();
    const first = r.cards()[0]!.id;
    r.pr("shop", 2);
    await r.fire();
    const open = r.cards();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first);
    expect(r.led.decisionById(first)!.status).not.toBe("open");
  });
  test("a target version that changes is a new PR for the card", async () => {
    const r = rig();
    const a = r.pr("shop", 1, { to: "1.1.0" });
    await r.fire();
    r.led.updateAttention(a, { facts: JSON.stringify({ pr: 1, bot: 1, base: "main", ci: "success", grouped: 1, dep: "pkg1", from: "1.0.0", to: "1.2.0", jump: "minor" }) });
    await r.fire();
    expect(r.cards()).toHaveLength(1);
    expect(r.led.listOpenDecisions().length).toBe(1);
  });
  test("an answered card (test_minor / test_all / security / handled) covers its set; a new PR asks again", async () => {
    for (const answer of ["Test minor and patch here", "Test all here", "I'll handle them on GitHub"]) {
      const r = rig();
      r.pr("shop", 1); r.group("shop");
      await r.fire();
      const dec = r.cards()[0]!;
      r.led.resolveDecision?.(dec.id, answer);
      answerEngineDecision(r.engine, r.led.decisionById(dec.id)!, answer);
      await tick();
      r.advance(30 * DAY);
      await r.fire();
      expect(r.led.listOpenDecisions().filter((d) => d.orderId?.startsWith("engine:deps:"))).toHaveLength(0);
      r.pr("shop", 9);
      await r.fire();
      expect(r.cards()).toHaveLength(1);
    }
  });
  test("a 'later' answer asks again only after snoozeDays, or at once for a new PR", async () => {
    const r = rig();
    r.pr("shop", 1);
    await r.fire();
    const dec = r.cards()[0]!;
    r.led.resolveDecision?.(dec.id, "Not now");
    answerEngineDecision(r.engine, r.led.decisionById(dec.id)!, "Not now");
    await tick();
    r.advance(6 * DAY);
    await r.fire();
    expect(r.cards()).toHaveLength(0);
    r.advance(2 * DAY);
    await r.fire();
    expect(r.cards()).toHaveLength(1);
  });
  test("no dependency PR: an open card is closed as moot and nothing is raised", async () => {
    const r = rig();
    const a = r.pr("shop", 1);
    await r.fire();
    const id = r.cards()[0]!.id;
    r.led.updateAttention(a, { resolvedAt: T0 + 1 });
    const res = await r.fire();
    expect(res.fire).toBe(false);
    expect(r.cards()).toHaveLength(0);
    expect(r.led.decisionById(id)!.status).not.toBe("open");
  });
  test("observe reports the card's text and raises nothing", async () => {
    const r = rig();
    r.pr("shop", 1); r.pr("blog", 2);
    const res = await r.fire(true);
    expect(res.fire).toBe(true);
    expect(ctxOf(res)).toContain("Dependency updates: 2 waiting in 2 projects");
    expect(ctxOf(res)).toContain("shop 1 (0 major, 0 failing checks)");
    expect(r.cards()).toHaveLength(0);
  });
  test("deps off: skipped; no engine seam: a gate error", async () => {
    const off = rig({ pr: { ...DEFAULT_PR_CFG } });
    off.pr("shop", 1);
    expect(await off.fire()).toEqual({ fire: false, detail: "dependency updates are off" });
    const none = rig();
    none.pr("shop", 1);
    expect(await none.fire(false, { prExtras: {} })).toMatchObject({ fire: false, error: true });
  });
});

describe("D.7 test_minor, test_all and security queue one update per group", () => {
  const prep = () => {
    const r = rig();
    r.pr("shop", 1, { dep: "lodash", from: "1.0.0", to: "1.1.0", jump: "minor" });
    r.pr("shop", 2, { dep: "react", from: "18.0.0", to: "19.0.0", jump: "major" });
    r.pr("blog", 3, { dep: "left-pad", from: "1.0.0", to: "2.0.0", jump: "major" });
    r.alert("shop", 77, "lodash", "high");
    const itemShop = r.group("shop"); const itemBlog = r.group("blog");
    const groups = () => depGroups(r.led.attentionRows("shop", "github").concat(r.led.attentionRows("blog", "github")), r.led.attentionRows("shop", "github"), T0);
    return { r, itemShop, itemBlog, groups };
  };
  test("test_minor: a chore, standard todo for the group with a minor PR; the brief names the branch, the PRs and the rules; the item's todo is set", async () => {
    const { r, itemShop, itemBlog, groups } = prep();
    const reply = await applyDepChoice(r.hd, groups(), "test_minor", undefined, "ab12cd34");
    expect(r.subs).toHaveLength(1); // blog has only a major: nothing selected
    const s = r.subs[0]!;
    expect(s.project).toBe("/home/shop");
    expect(s).toMatchObject({ workClass: "background", workKind: "chore", engineSize: "standard" });
    expect(s.brief).toContain("Dependency updates for shop (card #ab12cd34).");
    expect(s.brief).toContain(`\`deps/${dayKey(T0)}\``);
    expect(s.brief).toContain("lodash 1.0.0 → 1.1.0 (minor)");
    expect(s.brief).not.toContain("react");
    expect(s.brief).toContain("Do not merge or pull the bot branches");
    const todoId = r.led.attentionRows("shop", "github").find((x) => x.id === itemShop)!.todoId;
    expect(todoId).toBeDefined();
    expect(r.led.todoById(todoId!)!.folder).toBe("/home/shop");
    expect(r.led.attentionRows("blog", "github").find((x) => x.id === itemBlog)!.todoId).toBeUndefined();
    expect(reply).toContain("shop");
    expect(reply).toContain(`#${todoId}`);
  });
  test("test_all takes every PR; security only the PRs that fix an alert", async () => {
    const a = prep();
    await applyDepChoice(a.r.hd, a.groups(), "test_all");
    expect(a.r.subs.map((s) => s.project).sort()).toEqual(["/home/blog", "/home/shop"]);
    expect(a.r.subs.find((s) => s.project === "/home/shop")!.brief).toContain("react");
    const b = prep();
    await applyDepChoice(b.r.hd, b.groups(), "security");
    expect(b.r.subs).toHaveLength(1);
    expect(b.r.subs[0]!.brief).toContain("lodash");
    expect(b.r.subs[0]!.brief).not.toContain("react");
  });
  test("a second answer or tap shows the existing todo and queues nothing", async () => {
    const { r, groups } = prep();
    await applyDepChoice(r.hd, groups(), "test_all");
    const before = r.subs.length;
    const again = await applyDepChoice(r.hd, groups(), "test_all");
    expect(r.subs).toHaveLength(before);
    expect(again).toMatch(/already/);
  });
  test("a finished todo no longer blocks a new update", async () => {
    const { r, itemShop, groups } = prep();
    await applyDepChoice(r.hd, groups(), "test_minor");
    const t = r.led.attentionRows("shop", "github").find((x) => x.id === itemShop)!.todoId!;
    r.led.updateTodo(t, { status: "done", endedAt: T0 + 5 });
    await applyDepChoice(r.hd, groups(), "test_minor");
    expect(r.subs).toHaveLength(2);
  });
  test("the project's depsBranch wins over the config branch", async () => {
    const { r, groups } = prep();
    await applyDepChoice({ ...r.hd, depsBranch: (p) => (p === "shop" ? "chore/bumps" : undefined) }, groups(), "test_minor");
    expect(r.subs[0]!.brief).toContain("`chore/bumps`");
  });
  test("a refused submit sets no todo and says so; a throwing submit does not stop the other groups", async () => {
    const a = rig({ refuse: true });
    a.pr("shop", 1); const item = a.group("shop");
    const reply = await applyDepChoice(a.hd, depGroups(a.led.attentionRows("shop", "github"), [], T0), "test_all");
    expect(a.led.attentionRows("shop", "github").find((x) => x.id === item)!.todoId).toBeUndefined();
    expect(reply).toContain("not queued");
    const { r, groups } = prep();
    let n = 0;
    const real = r.hd.todo()!;
    const flaky = { ...real, launcher: real.launcher, submit: (...x: Parameters<typeof real.submit>) => { if (n++ === 0) throw new Error("boom"); return real.submit(...x); } };
    const out = await applyDepChoice({ ...r.hd, todo: () => flaky as never }, groups(), "test_all");
    expect(out).toContain("boom");
    expect(r.subs.length).toBe(1);
  });
  test("the answer path: a card answered with a label reaches the handler, queues the update and posts one reply", async () => {
    const { r } = prep();
    await r.fire();
    const dec = r.cards()[0]!;
    const label = r.led.decisionById(dec.id)!.spec!.questions[0]!.options.find((o) => o.startsWith("Test minor"))!;
    answerEngineDecision(r.engine, r.led.decisionById(dec.id)!, label);
    await tick();
    expect(r.subs).toHaveLength(1);
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toContain("shop");
    expect(r.led.listEvents({ kind: "engine_decision_error" })).toHaveLength(0);
  });
});

describe("final review 15: a card answer acts on the card's own set", () => {
  test("a PR opened after the card is not queued and is asked about on the next card", async () => {
    const r = rig();
    r.pr("shop", 1); r.group("shop");
    await r.fire();
    const dec = r.cards()[0]!;
    r.pr("shop", 2); // opened after the card
    const label = r.led.decisionById(dec.id)!.spec!.questions[0]!.options.find((o) => o.startsWith("Test all"))!;
    answerEngineDecision(r.engine, r.led.decisionById(dec.id)!, label);
    await tick();
    expect(r.subs).toHaveLength(1);
    expect(r.subs[0]!.brief).toContain("#1 ");
    expect(r.subs[0]!.brief).not.toContain("#2 ");
    // the new PR is not covered by the answered card: a later fire raises a new card
    r.advance(1000);
    const again = await r.fire();
    expect("fire" in again && again.fire).toBe(true);
  });
});

describe("D.9 handled, later and a typed answer", () => {
  test("handled and later queue nothing and post their reply", async () => {
    const r = rig();
    r.pr("shop", 1);
    await r.fire();
    const dec = r.cards()[0]!;
    const h = depsHandler(r.hd);
    expect(await h(dec.orderId!.replace("engine:deps:", ""), { optionId: "handled" }, { decisionId: dec.id, at: T0 })).toContain("stops asking");
    expect(await h(dec.orderId!.replace("engine:deps:", ""), { optionId: "later" }, { decisionId: dec.id, at: T0 })).toContain("7 days");
    expect(r.subs).toEqual([]);
  });
  test("a typed answer queues nothing and writes one inbox line with the set's facts", async () => {
    const r = rig();
    r.pr("shop", 1, { jump: "major" }); r.pr("blog", 2);
    await r.fire();
    const dec = r.cards()[0]!;
    const reply = await depsHandler(r.hd)(dec.orderId!.replace("engine:deps:", ""), { typed: "only blog please" }, { decisionId: dec.id, at: T0 });
    expect(r.subs).toEqual([]);
    const inbox = r.led.pendingDispatcherReports();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.text).toContain("only blog please");
    expect(inbox[0]!.text).toContain("2 updates in 2 projects");
    expect(inbox[0]!.text).toContain("shop#1");
    expect(reply).toContain("chief of staff");
  });
  test("an unknown option id queues nothing and throws (the answer path records one engine_decision_error)", async () => {
    const r = rig();
    r.pr("shop", 1);
    await expect(depsHandler(r.hd)("ref", { optionId: "nope" }, { decisionId: "x", at: T0 })).rejects.toThrow();
    expect(r.subs).toEqual([]);
  });
});

test("setIdentities is what the card stores (a sorted list of the PRs' identities)", () => {
  const r = rig();
  r.pr("shop", 2); r.pr("shop", 1);
  const ids = setIdentities(depGroups(r.led.attentionRows("shop", "github"), [], T0));
  expect(ids).toEqual([...ids].sort());
  expect(ids).toHaveLength(2);
  void (EN as Catalogue);
});

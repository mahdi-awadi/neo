import { beforeEach, expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { checkDecision, normalizeAsk } from "../src/engine/structured-question";
import EN from "../src/frontends/web/locales/en/console.json";
import { depCard } from "../src/engine/deps";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import type { DepPr } from "../src/engine/pr-types";
import {
  answerEngineDecision, closeEngineDecision, engineMarker, openEngineDecision, parseEngineMarker,
  raiseEngineDecision, registerEngineHandler, renderEngineCard, type EngineCard, type EngineDecisionDeps,
} from "../src/engine/engine-decisions";

const CAT = {
  demo: {
    card: { title: "{count} things waiting", context: "Look at the {count} things in {where}." },
    opt: {
      yes: { label: "Do it", explain: "Does the work now. It costs a little time." },
      no: { label: "Not now", explain: "Nothing changes. Neo asks again later." },
    },
    reason: { yes: "Most of the {count} things are safe." },
  },
};
const card = (over: Partial<EngineCard> = {}): EngineCard => ({
  kind: "demo", ref: "abc", titleKey: "demo.card.title", contextKey: "demo.card.context",
  facts: { count: 3, where: "shop" },
  options: [
    { id: "yes", labelKey: "demo.opt.yes.label", explanationKey: "demo.opt.yes.explain" },
    { id: "no", labelKey: "demo.opt.no.label", explanationKey: "demo.opt.no.explain" },
  ],
  recommended: { id: "yes", reasonKey: "demo.reason.yes" },
  ...over,
});

let ledger: ReturnType<typeof openLedger>;
let deps: EngineDecisionDeps;
let said: Array<[number, string]>;
beforeEach(() => {
  ledger = openLedger(":memory:");
  said = [];
  deps = {
    ledger, chatId: 7, now: () => 5000, catalogue: CAT,
    raise: (p) => raiseOperatorDecision({ ledger }, p),
    say: (c, t) => { said.push([c, t]); },
  };
});
const tick = () => new Promise((r) => setTimeout(r, 0));

test("marker round-trips; foreign order ids do not parse", () => {
  expect(engineMarker("deps", "abc:1")).toBe("engine:deps:abc:1");
  expect(parseEngineMarker("engine:deps:abc:1")).toEqual({ kind: "deps", ref: "abc:1" });
  expect(parseEngineMarker("loop:x")).toBeUndefined();
  expect(parseEngineMarker(undefined)).toBeUndefined();
  expect(parseEngineMarker("engine:deps")).toBeUndefined();
});

test("renderEngineCard fills {fact} placeholders from the EN catalogue and passes checkDecision", () => {
  const input = renderEngineCard(card(), CAT);
  expect(input.title).toBe("3 things waiting");
  expect(input.context).toBe("Look at the 3 things in shop.");
  expect(input.options.map((o) => o.label)).toEqual(["Do it", "Not now"]);
  expect(input.recommended).toEqual({ option: "Do it", reason: "Most of the 3 things are safe." });
  expect(checkDecision(input).ok).toBe(true);
});

test("renderEngineCard throws on a missing key (fail closed)", () => {
  expect(() => renderEngineCard(card({ titleKey: "demo.nope" }), CAT)).toThrow();
});

// E.1
test("E.1 raiseEngineDecision writes one decision with marker, EN text, optionIds and i18n; a second raise returns the open id", async () => {
  const id = await raiseEngineDecision(deps, card());
  const row = ledger.decisionById(id)!;
  expect(row.orderId).toBe("engine:demo:abc");
  expect(row.status).toBe("open");
  expect(row.question).toBe("3 things waiting");
  const q = row.spec!.questions[0]!;
  expect(q.options).toEqual(["Do it", "Not now"]);
  expect(q.optionIds).toEqual(["yes", "no"]);
  expect(row.spec!.i18n).toEqual({
    titleKey: "demo.card.title", contextKey: "demo.card.context",
    optionKeys: ["demo.opt.yes.label", "demo.opt.no.label"],
    explanationKeys: ["demo.opt.yes.explain", "demo.opt.no.explain"],
    reasonKey: "demo.reason.yes", facts: { count: 3, where: "shop" },
  });
  expect(openEngineDecision(ledger, "demo", "abc")?.id).toBe(id);
  expect(await raiseEngineDecision(deps, card())).toBe(id);
  expect(ledger.listOpenDecisions().length).toBe(1);
});

test("E.1 another ref opens another card; closeEngineDecision closes with the reason", async () => {
  const a = await raiseEngineDecision(deps, card());
  const b = await raiseEngineDecision(deps, card({ ref: "zzz" }));
  expect(b).not.toBe(a);
  closeEngineDecision(ledger, a, "replaced by a newer list");
  expect(ledger.decisionById(a)).toMatchObject({ status: "superseded", answer: "replaced by a newer list" });
  expect(openEngineDecision(ledger, "demo", "abc")).toBeUndefined();
  expect(openEngineDecision(ledger, "demo", "zzz")?.id).toBe(b);
});

test("raiseEngineDecision refuses a card that fails checkDecision", async () => {
  const bad = { demo: { ...CAT.demo, opt: { yes: CAT.demo.opt.yes } } };
  await expect(raiseEngineDecision({ ...deps, catalogue: bad }, card())).rejects.toThrow();
  expect(ledger.listOpenDecisions().length).toBe(0);
});

// E.2 (engine half)
test("E.2 an answer reaches the handler by option id", async () => {
  const got: unknown[] = [];
  registerEngineHandler("demo", async (ref, answer, ctx) => { got.push([ref, answer, ctx.decisionId]); return "done: queued"; });
  const id = await raiseEngineDecision(deps, card());
  ledger.resolveDecision(id, "Not now");
  expect(answerEngineDecision(deps, ledger.decisionById(id)!, "Not now")).toBe(true);
  await tick();
  expect(got).toEqual([["abc", { optionId: "no" }, id]]);
  expect(said).toEqual([[7, "done: queued"]]);
});

test("E.2 a typed answer reaches the handler as { typed }", async () => {
  const got: unknown[] = [];
  registerEngineHandler("demo", async (_r, answer) => { got.push(answer); return "ok"; });
  const id = await raiseEngineDecision(deps, card());
  expect(answerEngineDecision(deps, ledger.decisionById(id)!, "wait until Friday")).toBe(true);
  await tick();
  expect(got).toEqual([{ typed: "wait until Friday" }]);
});

test("E.2 an unknown kind records one engine_decision_error and nothing else", async () => {
  const id = await raiseEngineDecision(deps, card({ kind: "ghost" }));
  expect(answerEngineDecision(deps, ledger.decisionById(id)!, "Do it")).toBe(true);
  await tick();
  expect(ledger.listEvents({ kind: "engine_decision_error" }).length).toBe(1);
  expect(said).toEqual([]);
});

test("E.2 a throwing handler records one engine_decision_error and the call does not throw", async () => {
  registerEngineHandler("demo", async () => { throw new Error("boom"); });
  const id = await raiseEngineDecision(deps, card());
  expect(answerEngineDecision(deps, ledger.decisionById(id)!, "Do it")).toBe(true);
  await tick();
  const ev = ledger.listEvents({ kind: "engine_decision_error" });
  expect(ev.length).toBe(1);
  expect(JSON.stringify(ev[0]!.data)).toContain("boom");
  expect(said).toEqual([]);
});

test("E.2 a non-engine decision is not taken", async () => {
  const id = await raiseOperatorDecision({ ledger }, { chatId: 7, question: "q?", options: ["a", "b"] });
  expect(answerEngineDecision(deps, ledger.decisionById(id)!, "a")).toBe(false);
});

// E.4: every engine card the code can build passes checkDecision (T17 adds depCard).
const depPr = (project: string, n: number, jump: "major" | "minor", extra: Partial<DepPr> = {}): DepPr => ({
  project, folder: `/home/${project}`, number: n, url: "u", title: { kind: "single", name: `pkg${n}`, from: "1.0.0", to: "2.0.0" },
  jump, base: "main", ci: "success", ageDays: 1, ...extra,
});
const DEP_CARDS: Array<[string, EngineCard]> = [
  ["deps (minor and major, one alert)", depCard([{ project: "shop", folder: "/home/shop", base: "main", prs: [depPr("shop", 1, "major"), depPr("shop", 2, "minor", { fixesAlert: { number: 3, severity: "high" } })] }], DEFAULT_PR_CFG.deps)],
  ["deps (major only)", depCard([{ project: "shop", folder: "/home/shop", base: "main", prs: [depPr("shop", 1, "major")] }], DEFAULT_PR_CFG.deps)],
];
const CARDS: Array<[string, EngineCard, Record<string, unknown>]> = [["fixture", card(), CAT], ...DEP_CARDS.map(([n, c]): [string, EngineCard, Record<string, unknown>] => [n, c, EN])];
for (const [name, c, cat] of CARDS) {
  test(`E.4 card ${name} passes checkDecision`, () => {
    expect(checkDecision(renderEngineCard(c, cat)).ok).toBe(true);
  });
}

test("normalizeAsk keeps valid optionIds and i18n, drops invalid ones", () => {
  const ask = normalizeAsk({
    questions: [{ question: "q", options: ["a", "b"], optionIds: ["x", "y"] }],
    i18n: { titleKey: "t", contextKey: "c", optionKeys: ["o1", "o2"], explanationKeys: ["e1", "e2"], reasonKey: "r", facts: { n: 1 } },
  })!;
  expect(ask.questions[0]!.optionIds).toEqual(["x", "y"]);
  expect(ask.i18n?.facts).toEqual({ n: 1 });
  const bad = normalizeAsk({ questions: [{ question: "q", options: ["a", "b"], optionIds: ["x"] }], i18n: { titleKey: 1 } })!;
  expect(bad.questions[0]!.optionIds).toBeUndefined();
  expect(bad.i18n).toBeUndefined();
  const plain = normalizeAsk({ questions: [{ question: "q", options: ["a", "b"] }] })!;
  expect("optionIds" in plain.questions[0]!).toBe(false);
  expect("i18n" in plain).toBe(false);
});

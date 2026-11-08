// WCCA W3 T20 (ADR-0097, spec 8 and 10.3; E.3, S.3, S.4, D.2): the console renders the PR block, the dependency
// sheet, the todo's PR link and the engine card from the catalogues, in EN and AR, numbers as LTR runs.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { RESOURCES } from "../src/frontends/web/i18n";
import type { Fmt } from "../src/frontends/web/history";
import { lineHtml as csLineHtml } from "../src/frontends/web/changeset-render";
import { depSheetHtml, engineCardHtml, engineTitleHtml, prBlockHtml, todoPrHtml } from "../src/frontends/web/pr-render";
import { depCard } from "../src/engine/deps";
import { raiseEngineDecision } from "../src/engine/engine-decisions";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import { noticeText } from "../src/engine/pr-notice";
import { openLedger } from "../src/engine/ledger";
import type { DepGroup, PrLink } from "../src/engine/pr-types";
import type { StructuredAsk } from "../src/engine/structured-question";

const esc = (s: unknown): string => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
function fmt(lang: "en" | "ar"): Fmt {
  const i = createConsoleI18n(lang);
  return {
    esc,
    ltr: (s) => `<bdi dir="ltr" class="ref">${esc(s)}</bdi>`,
    iso: (s) => `<bdi>${esc(s)}</bdi>`,
    t: (k, v) => i.t(k, v ?? {}),
    tx: (k, v) => i.t(k, { ...v, interpolation: { escapeValue: false } }),
    date: (at) => String(at),
  };
}
const L = (s: string | number) => `<bdi dir="ltr" class="ref">${s}</bdi>`;

const group = {
  base: "main", count: 3, major: 1, minor: 1, patch: 0, unknown: 1, failing: 1,
  prs: [
    { number: 31, url: "https://x/31", dep: "expo-localization", from: "57.0.1", to: "58.0.5", jump: "major" as const, ci: "failure" as const },
    { number: 32, dep: "lodash", from: "4.17.20", to: "4.17.21", jump: "minor" as const, ci: "success" as const },
    { number: 33, group: "npm", jump: "unknown" as const, ci: "none" as const },
  ],
};

describe("S.4 RTL: the dependency sheet", () => {
  test("AR: PR numbers, versions and counts are LTR runs; the words are Arabic", () => {
    const h = depSheetHtml(group, fmt("ar"));
    for (const ltrRun of [L("#31"), L("57.0.1 → 58.0.5"), L("4.17.20 → 4.17.21"), L(3), L(1)]) expect(h).toContain(ltrRun);
    expect(h).toContain("رئيسي");
    expect(h).not.toContain("major");
    expect(h).toContain("expo-localization");
    expect(h).toContain('href="https://x/31"');
  });
  test("EN: the same markup in English; a group PR names its group; a missing url has no link", () => {
    const h = depSheetHtml(group, fmt("en"));
    expect(h).toContain("the <bdi>npm</bdi> group");
    expect(h).toContain("checks fail");
    expect(h).not.toContain('href="undefined"');
  });
  test("a hostile project or package name is escaped", () => {
    const h = depSheetHtml({ ...group, prs: [{ number: 1, dep: "<img src=x onerror=1>", from: "1", to: "2", jump: "patch", ci: "none" }], count: 1 }, fmt("en"));
    expect(h).not.toContain("<img");
    expect(h).toContain("&lt;img");
  });
});

describe("S.3 the Pull requests block and the todo's link", () => {
  const link = { id: 1, repo: "o/mirshad", number: 12, title: "Fix cart", url: "https://github.com/o/mirshad/pull/12", state: "open" as const, origin: "agent" as const, rounds: 2, last: { kind: "ci" as const, count: 2, sha: "abc1234" } };
  test("AR: number, rounds and sha are LTR runs", () => {
    const rows = prBlockHtml([link, { ...link, id: 2, number: 13, state: "paused", rounds: 1, last: undefined }], fmt("ar"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(L("#12"));
    expect(rows[0]).toContain(L(2));
    expect(rows[0]).toContain(L("abc1234"));
    expect(rows[0]).toContain("Fix cart");
    expect(rows[1]).toContain("متوقف");
    expect(rows[1]).toContain("لا أحداث بعد");
  });
  test("EN: plural rounds and the event phrase", () => {
    const [a, b] = prBlockHtml([link, { ...link, id: 2, number: 13, rounds: 1, last: { kind: "review", count: 1 } }], fmt("en"));
    expect(a).toContain("2 rounds".replace("2", L(2)));
    expect(a).toContain(`${L(2)} failed checks`);
    expect(b).toContain(`${L(1)} round`);
    expect(b).toContain(`${L(1)} review`);
  });
  test("the todo detail's PR row: the link, its state and the round", () => {
    const pr = { id: 1, repo: "o/mirshad", number: 12, project: "mirshad", url: link.url, state: "open", round: 2 };
    const ar = todoPrHtml(pr, fmt("ar"));
    expect(ar).toContain(L("mirshad#12"));
    expect(ar).toContain(L(2));
    expect(ar).toContain("الجولة");
    expect(todoPrHtml({ ...pr, round: undefined }, fmt("en"))).not.toContain("round");
    expect(todoPrHtml(pr, fmt("en"))).toContain(`href="${link.url}"`);
  });
});

describe("E.3 an engine card renders from its i18n keys", () => {
  const dep = (project: string, n: number, jump: "major" | "minor", ci: "success" | "failure") => ({
    project, folder: `/home/${project}`, number: n, url: "", title: { kind: "single" as const, name: "x", from: "1.0.0", to: "2.0.0" }, jump, ci, base: "main", ageDays: 1,
  });
  const groups: DepGroup[] = [
    { project: "mirshad", folder: "/home/mirshad", base: "main", prs: [dep("mirshad", 1, "major", "failure"), dep("mirshad", 2, "minor", "success")] },
    { project: "shop", folder: "/home/shop", base: "main", prs: [dep("shop", 3, "minor", "success")] },
  ];
  async function spec(): Promise<StructuredAsk> {
    let captured: StructuredAsk | undefined;
    const led = openLedger(":memory:");
    await raiseEngineDecision({ ledger: led, chatId: 1, raise: async (p) => ((captured = p.spec), "dec1") }, depCard(groups, DEFAULT_PR_CFG.deps));
    return captured!;
  }
  test("AR: the title, lines, options and reason are Arabic; every number and project is isolated", async () => {
    const h = engineCardHtml(await spec(), RESOURCES.ar.console, fmt("ar"));
    expect(h).toContain("اختبار"); // an Arabic option label
    const title = engineTitleHtml(await spec(), RESOURCES.ar.console, fmt("ar"))!;
    expect(title).toContain(L(3)); // the total in the title
    expect(title).toContain(L(2)); // the projects
    expect(title).not.toContain("Dependency updates");
    expect(h).toContain(`<bdi>mirshad</bdi> ${L(2)}`); // the card line: project, count
    expect(h).not.toContain("Test minor");
    expect(h).toContain("⭐");
    expect(h).not.toContain("{{");
    expect(h).not.toContain("\n");
  });
  test("EN: the same card in English", async () => {
    const h = engineCardHtml(await spec(), RESOURCES.en.console, fmt("en"));
    expect(h).toContain("Test minor and patch here");
    expect(h).toContain("Merging each one on GitHub starts its own CI run");
    expect(h).toContain(`<bdi>shop</bdi> ${L(1)}`);
  });
  test("a card without i18n renders as today (empty here, the caller falls back)", () => {
    expect(engineCardHtml({ questions: [{ question: "q", options: ["a", "b"] }] } as never, RESOURCES.en.console, fmt("en"))).toBe("");
  });
  test("a missing catalogue key fails closed to empty, never a throw", async () => {
    const s = await spec();
    expect(engineCardHtml({ ...s, i18n: { ...s.i18n!, titleKey: "nope.key" } } as never, { deps: {} }, fmt("en"))).toBe("");
  });
});

describe("S.4 RTL: the merge notice line", () => {
  const link = { id: 1, repo: "o/mirshad", number: 12, project: "mirshad", folder: "/f", origin: "agent", title: "Fix cart", url: "u", headBranch: "b", baseBranch: "main", state: "merged", rounds: 2, todoId: 456, createdAt: 1, updatedAt: 1, mergedAt: 5 * 3_600_000 } as PrLink;
  test("AR: ref, todo, rounds and hours are isolated runs", () => {
    const t = noticeText(link, { rounds: 2, readyAt: 0 }, RESOURCES.ar.console, { isolate: true });
    for (const n of ["mirshad#12", "456", "2", "5"]) expect(t).toContain(`⁦${n}⁩`);
  });
});

describe("the console wires them in", () => {
  const APP = readFileSync(join(import.meta.dir, "../src/frontends/web/app.ts"), "utf8");
  test("the decision card, the project pane and the todo sheet use the render module", () => {
    expect(APP).toContain('from "./pr-render"');
    expect(APP).toMatch(/function decisionCardHtml\(spec: Any\): string \{[\s\S]*engineCardHtml\(spec,/);
    expect(APP).toContain("prBlockHtml(");
    expect(APP).toContain("depSheetHtml(");
    expect(APP).toContain("todoPrHtml(");
    expect(APP).toContain('"pj.sect.prs"');
    expect(APP).toContain('"pj.sect.deps"');
  });
});

describe("review 20: the change-set cards render in the operator's language", () => {
  test("a leg card: the change, the detail and the waiting projects come from the facts", () => {
    const spec = {
      questions: [{ question: "q", options: ["a", "b"], recommended: 0 }],
      i18n: {
        titleKey: "cs.leg.title.failed", contextKey: "cs.leg.context", optionKeys: ["cs.card.button.retry", "cs.card.button.cancel"],
        explanationKeys: ["cs.card.explain.retry", "cs.card.explain.cancel"], reasonKey: "cs.card.reason.failed",
        facts: { id: 7, seq: 2, project: "shop-web", role: "consumer", title: "Rename price", detail: "tests failed", waiting: "shop-api" },
      },
    };
    const h = engineCardHtml(spec as never, RESOURCES.ar.console, fmt("ar"));
    expect(h).not.toBe("");
    expect(h).toContain("Rename price");
    expect(h).toContain("shop-api");
    expect(h).not.toContain("{{");
  });
  test("AR step lines carry no bare digit: the earlier step is an LTR run", () => {
    const f = fmt("ar");
    const h = csLineHtml({ key: "cs.card.step.consumer", params: { seq: 2, prev: 1, projects: ["shop-web"], envs: ["staging"] } }, f);
    expect(h).toContain(L(1));
    expect(h.replace(/<bdi[^>]*>[^<]*<\/bdi>/g, "")).not.toMatch(/\d/);
    const c = csLineHtml({ key: "cs.card.step.contract", params: { seq: 3, prev: 2, projects: ["shop"], envs: ["staging"] } }, f);
    expect(c.replace(/<bdi[^>]*>[^<]*<\/bdi>/g, "")).not.toMatch(/\d/);
    expect(f.tx("cs.card.explain.approve")).not.toMatch(/\d/);
  });
});

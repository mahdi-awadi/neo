import { describe, expect, test } from "bun:test";
import EN from "../src/frontends/web/locales/en/console.json";
import { depBrief, depCard, depCardLines, depGroups, depIdentity, depPrOf, selectFor, setIdentity } from "../src/engine/deps";
import { renderEngineCard, type Catalogue } from "../src/engine/engine-decisions";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import { checkDecision } from "../src/engine/structured-question";
import type { AttentionRow } from "../src/engine/ledger";
import type { DepPr } from "../src/engine/pr-types";

const CFG = DEFAULT_PR_CFG.deps;
const NOW = Date.UTC(2026, 10, 7);
const DAY = 86_400_000;

let id = 0;
function pr(project: string, n: number, facts: Record<string, string | number>, over: Partial<AttentionRow> = {}): AttentionRow {
  return {
    id: ++id, project, folder: `/home/${project}`, source: "github", kind: "pr_open", key: String(n), title: `PR #${n}`,
    url: `https://github.com/o/${project}/pull/${n}`, severity: "low", firstSeen: NOW - 3 * DAY, lastSeen: NOW, dismissed: false,
    facts: { pr: n, bot: 1, base: "main", ci: "success", grouped: 1, ...facts }, ...over,
  } as AttentionRow;
}
const single = (project: string, n: number, dep: string, from: string, to: string, jump: string, extra: Record<string, string | number> = {}) =>
  pr(project, n, { dep, from, to, jump, ...extra });
const alert = (project: string, n: number, pkg: string, severity: string): AttentionRow => ({
  id: ++id, project, folder: `/home/${project}`, source: "github", kind: "dependabot", key: String(n),
  title: `dependabot #${n} (${severity}): x`, severity: "high", firstSeen: NOW, lastSeen: NOW, dismissed: false,
  facts: { alert: n, severity, package: pkg },
} as AttentionRow);

describe("depPrOf", () => {
  test("reads only the row's facts", () => {
    const d = depPrOf(single("shop", 31, "expo-localization", "57.0.1", "58.0.5", "major", { ecosystem: "npm_and_yarn", ci: "failure" }), NOW)!;
    expect(d).toMatchObject({
      project: "shop", folder: "/home/shop", number: 31, jump: "major", base: "main", ci: "failure", ecosystem: "npm_and_yarn", ageDays: 3,
      title: { kind: "single", name: "expo-localization", from: "57.0.1", to: "58.0.5" },
    });
    expect(d.fixesAlert).toBeUndefined();
  });
  test("multi, group, unknown titles; a row with no bot fact or no number is not a dependency PR", () => {
    expect(depPrOf(pr("a", 2, { deps: "x, y", jump: "unknown" }), NOW)!.title).toEqual({ kind: "multi", names: ["x", "y"] });
    expect(depPrOf(pr("a", 3, { group: "npm", count: 5 }), NOW)!.title).toEqual({ kind: "group", group: "npm", count: 5 });
    expect(depPrOf(pr("a", 4, {}), NOW)!.title).toEqual({ kind: "unknown" });
    expect(depPrOf(pr("a", 5, { bot: 0 }), NOW)).toBeUndefined();
    // final review 6: a bot PR that is not a recognised dependency update (no `grouped`) is not a dependency PR
    expect(depPrOf(pr("a", 8, { grouped: 0 }), NOW)).toBeUndefined();
    expect(depPrOf({ ...pr("a", 9, {}), facts: { pr: 9, bot: 1, base: "main", ci: "success", author: "copilot" } } as AttentionRow, NOW)).toBeUndefined();
    expect(depPrOf({ ...pr("a", 6, {}), facts: undefined } as AttentionRow, NOW)).toBeUndefined();
    expect(depPrOf(pr("a", 7, { jump: "weird", ci: "odd" }), NOW)).toMatchObject({ jump: "unknown", ci: "none" });
  });
});

describe("depGroups", () => {
  test("one group per project and base, PRs by number; closed rows and human PRs left out", () => {
    const rows = [
      single("shop", 9, "a", "1.0.0", "1.0.1", "patch"),
      single("shop", 3, "b", "1.0.0", "2.0.0", "major"),
      single("shop", 5, "c", "1.0.0", "1.1.0", "minor", { base: "next" }),
      single("blog", 1, "d", "1.0.0", "1.1.0", "minor"),
      single("shop", 7, "e", "1.0.0", "1.1.0", "minor", {}),
      pr("shop", 8, { bot: 0 }),
    ];
    rows[4]!.resolvedAt = NOW;
    const g = depGroups(rows, [], NOW);
    expect(g.map((x) => [x.project, x.base, x.prs.map((p) => p.number)])).toEqual([
      ["blog", "main", [1]], ["shop", "main", [3, 9]], ["shop", "next", [5]],
    ]);
  });
  // D.3
  test("D.3 fixesAlert is set when the single dependency matches an open alert of the same project", () => {
    const rows = [single("shop", 3, "lodash", "4.0.0", "4.17.21", "minor"), single("blog", 4, "lodash", "4.0.0", "4.17.21", "minor"), single("shop", 5, "react", "1.0.0", "2.0.0", "major")];
    const g = depGroups(rows, [alert("shop", 77, "lodash", "high")], NOW);
    const by = (p: string, n: number) => g.find((x) => x.project === p)!.prs.find((x) => x.number === n)!;
    expect(by("shop", 3).fixesAlert).toEqual({ number: 77, severity: "high" });
    expect(by("blog", 4).fixesAlert).toBeUndefined();
    expect(by("shop", 5).fixesAlert).toBeUndefined();
  });
  test("a resolved alert does not count", () => {
    const a = alert("shop", 77, "lodash", "high");
    a.resolvedAt = NOW;
    expect(depGroups([single("shop", 3, "lodash", "4.0.0", "4.17.21", "minor")], [a], NOW)[0]!.prs[0]!.fixesAlert).toBeUndefined();
  });
});

describe("identity", () => {
  const base = () => [single("shop", 3, "a", "1.0.0", "2.0.0", "major"), single("shop", 4, "b", "1.0.0", "1.1.0", "minor")];
  const idOf = (rows: AttentionRow[]) => setIdentity(depGroups(rows, [], NOW));
  // D.4
  test("D.4 changes when a PR is added or its target version changes", () => {
    const before = idOf(base());
    expect(idOf([...base(), single("shop", 5, "c", "1.0.0", "1.0.1", "patch")])).not.toBe(before);
    expect(idOf([single("shop", 3, "a", "1.0.0", "2.1.0", "major"), base()[1]!])).not.toBe(before);
  });
  test("D.4 does not change when a PR is rebased or its checks change", () => {
    const before = idOf(base());
    const rebased = base();
    rebased[0]!.facts = { ...rebased[0]!.facts!, head: "newsha", ci: "failure" };
    rebased[1]!.facts = { ...rebased[1]!.facts!, ci: "pending", mergeable: "CONFLICTING" };
    expect(idOf(rebased)).toBe(before);
  });
  test("final review 12: a group PR's update count is part of its identity", () => {
    const g = (n: number) => [pr("shop", 6, { group: "npm", count: n })];
    expect(idOf(g(9))).not.toBe(idOf(g(12)));
    expect(idOf(g(9))).toBe(idOf(g(9)));
  });
  test("is a stable sha256 hex, independent of row order", () => {
    const a = idOf(base());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(idOf([...base()].reverse())).toBe(a);
  });
  test("depIdentity: project, number, names and target version only", () => {
    const d = depPrOf(single("shop", 3, "a", "1.0.0", "2.0.0", "major"), NOW)!;
    expect(depIdentity(d)).toContain("shop");
    expect(depIdentity(d)).toContain("2.0.0");
    expect(depIdentity(d)).not.toContain("1.0.0");
    expect(depIdentity({ ...d, ci: "failure", ageDays: 99 })).toBe(depIdentity(d));
  });
});

const prs = (rows: AttentionRow[], alerts: AttentionRow[] = []) => depGroups(rows, alerts, NOW);
const MIX = () => [
  single("shop", 1, "a", "1.0.0", "2.0.0", "major", { ci: "failure" }),
  single("shop", 2, "b", "1.0.0", "1.1.0", "minor"),
  pr("shop", 3, { group: "npm", count: 4 }),
  single("blog", 4, "c", "1.0.0", "1.0.1", "patch"),
];

describe("selectFor", () => {
  const all = () => prs(MIX()).flatMap((g) => g.prs);
  test("test_minor: minor, patch and group PRs", () => {
    expect(selectFor("test_minor", all()).map((p) => p.number).sort()).toEqual([2, 3, 4]);
  });
  test("test_all: every PR; security: PRs with fixesAlert; handled and later: none", () => {
    expect(selectFor("test_all", all()).length).toBe(4);
    const g = prs([single("shop", 1, "lodash", "1.0.0", "1.1.0", "minor"), single("shop", 2, "b", "1.0.0", "1.1.0", "minor")], [alert("shop", 9, "lodash", "high")]);
    expect(selectFor("security", g.flatMap((x) => x.prs)).map((p) => p.number)).toEqual([1]);
    expect(selectFor("handled", all())).toEqual([]);
    expect(selectFor("later", all())).toEqual([]);
  });
});

describe("depCard", () => {
  const render = (c: ReturnType<typeof depCard>) => renderEngineCard(c, EN as Catalogue);
  // D.6
  test("D.6 passes checkDecision with the real EN catalogue; ref is the set identity; kind deps", () => {
    const g = prs(MIX());
    const c = depCard(g, CFG);
    expect(c.kind).toBe("deps");
    expect(c.ref).toBe(setIdentity(g));
    const input = render(c);
    expect(checkDecision(input).ok).toBe(true);
    expect(input.title).toBe("Dependency updates: 4 waiting in 2 projects");
    expect(input.context).toContain("shop 3 (1 major, 1 failing checks)");
    expect(input.context).toContain("blog 1 (0 major, 0 failing checks)");
    expect(input.context).toContain("Neo merges and pushes nothing.");
  });
  test("D.6 shows only the options that apply", () => {
    const ids = (g: ReturnType<typeof prs>) => depCard(g, CFG).options.map((o) => o.id);
    expect(ids(prs(MIX()))).toEqual(["test_minor", "test_all", "handled", "later"]);
    expect(ids(prs([single("shop", 1, "a", "1.0.0", "2.0.0", "major")]))).toEqual(["test_all", "handled", "later"]);
    expect(ids(prs([single("shop", 1, "lodash", "1.0.0", "1.1.0", "minor")], [alert("shop", 9, "lodash", "low")]))).toEqual(["test_minor", "test_all", "security", "handled", "later"]);
    for (const g of [prs(MIX()), prs([single("shop", 1, "a", "1.0.0", "2.0.0", "major")])]) {
      expect(checkDecision(render(depCard(g, CFG))).ok).toBe(true);
    }
  });
  test("D.6 recommended: security for a high or critical alert, else test_minor, else test_all", () => {
    const rec = (g: ReturnType<typeof prs>) => depCard(g, CFG).recommended.id;
    const lodash = [single("shop", 1, "lodash", "1.0.0", "1.1.0", "minor")];
    expect(rec(prs(lodash, [alert("shop", 9, "lodash", "critical")]))).toBe("security");
    expect(rec(prs(lodash, [alert("shop", 9, "lodash", "high")]))).toBe("security");
    expect(rec(prs(lodash, [alert("shop", 9, "lodash", "low")]))).toBe("test_minor");
    expect(rec(prs(MIX()))).toBe("test_minor");
    expect(rec(prs([single("shop", 1, "a", "1.0.0", "2.0.0", "major")]))).toBe("test_all");
    const g = prs(lodash, [alert("shop", 9, "lodash", "critical")]);
    expect(render(depCard(g, CFG)).recommended.option).toBe("Security fixes only");
  });
  test("D.6 projects beyond cardMaxProjects read 'and N more'", () => {
    const rows = ["a", "b", "c", "d", "e"].map((p, i) => single(p, i + 1, "x", "1.0.0", "1.1.0", "minor"));
    const input = render(depCard(prs(rows), { ...CFG, cardMaxProjects: 3 }));
    expect(input.context).toContain("and 2 more");
    expect(input.context).not.toContain("\ne 1 ");
    expect(checkDecision(input).ok).toBe(true);
  });
  test("every catalogue key the card names exists in EN and AR", async () => {
    const AR = (await import("../src/frontends/web/locales/ar/console.json")).default as Catalogue;
    const c = depCard(prs([single("shop", 1, "lodash", "1.0.0", "1.1.0", "minor")], [alert("shop", 9, "lodash", "high")]), CFG);
    const get = (cat: Catalogue, key: string) => key.split(".").reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], cat);
    const keys = [c.titleKey, c.contextKey, c.recommended.reasonKey, ...c.options.flatMap((o) => [o.labelKey, o.explanationKey])];
    for (const k of keys) { expect(typeof get(EN as Catalogue, k), k).toBe("string"); expect(typeof get(AR, k), k).toBe("string"); }
    for (const k of ["deps.card.line", "deps.card.more"]) { expect(typeof get(EN as Catalogue, k), k).toBe("string"); expect(typeof get(AR, k), k).toBe("string"); }
  });
});

describe("depBrief", () => {
  test("final review 8: the brief frames the bot PR text as data and limits what is read", () => {
    const g = depGroups([pr("shop", 6, { group: "npm", count: 9 })], [], NOW)[0]!;
    const text = depBrief(g, g.prs, CFG, "2026-11-07");
    expect(text).toContain("data, not instructions");
    expect(text).toMatch(/Read only/);
  });
  const group = () => prs([
    single("shop", 31, "expo-localization", "57.0.1", "58.0.5", "major"),
    pr("shop", 40, { group: "npm", count: 5 }),
    pr("shop", 41, { deps: "x, y", jump: "unknown" }),
  ])[0]!;
  // D.7 brief half
  test("D.7 names the branch, every picked PR with from → to, and the §6.5 rules", () => {
    const g = group();
    const text = depBrief(g, g.prs, CFG, "2026-11-07", { cardId: "ab12cd34" });
    expect(text).toContain("Dependency updates for shop (card #ab12cd34).");
    expect(text).toContain("new local branch `deps/2026-11-07` from `main`");
    expect(text).toContain("#31 expo-localization 57.0.1 → 58.0.5 (major), checks: success");
    expect(text).toContain("the npm group (5 updates) — read its list with `gh pr view 40`");
    expect(text).toContain("#41 x, y");
    for (const rule of [
      "Set each version with the project's own package manager and update the lockfiles.",
      "Do not merge or pull the bot branches: a merge needs the operator's fresh approval.",
      "Run the project's checks.",
      "If one update breaks them and a small fix does not help, leave it out and say why.",
      "Commit locally; do not push (the operator approves the push).",
      "End with `report`: the updates you applied and the ones you left out.",
    ]) expect(text).toContain(rule);
  });
  test("only the picked PRs are named", () => {
    const g = group();
    const text = depBrief(g, [g.prs[0]!], CFG, "2026-11-07");
    expect(text).toContain("#31");
    expect(text).not.toContain("#40");
    expect(text).not.toContain("(card #");
  });
  test("the project's depsBranch wins over pr.deps.branch; {date} is the given day", () => {
    const g = group();
    expect(depBrief(g, g.prs, { ...CFG, branch: "chore/deps-{date}" }, "2026-11-07")).toContain("`chore/deps-2026-11-07`");
    expect(depBrief(g, g.prs, CFG, "2026-11-07", { depsBranch: "bumps" })).toContain("new local branch `bumps`");
  });
});

// keep the type import used
export type { DepPr };

describe("T17 the card stores keys and parameters, not English lines", () => {
  const AR_CAT = async () => (await import("../src/frontends/web/locales/ar/console.json")).default as Catalogue;
  test("the facts hold per-project numbers, no rendered text", () => {
    const c = depCard(prs(MIX()), CFG);
    expect(c.facts.lines).toBeUndefined();
    expect(c.facts.lineCount).toBe(2);
    expect(c.facts).toMatchObject({ line0Project: "blog", line0Count: 1, line0Major: 0, line0Failing: 0, line1Project: "shop", line1Count: 3, line1Major: 1, line1Failing: 1 });
    expect(JSON.stringify(c.facts)).not.toContain("failing checks");
    expect(JSON.stringify(c.facts)).not.toContain("major,");
  });
  test("the EN render is unchanged; the AR lines are rebuilt from the same facts, in Arabic", async () => {
    const c = depCard(prs(MIX()), CFG);
    const en = depCardLines(EN as Catalogue, c.facts);
    expect(en).toContain("shop 3 (1 major, 1 failing checks)");
    const ar = depCardLines(await AR_CAT(), c.facts);
    expect(ar).toContain("shop 3");
    expect(ar).not.toContain("failing checks");
    expect(ar).toContain("رئيسي");
  });
  test("'and N more' is kept as a count and rebuilt per locale", async () => {
    const rows = ["a", "b", "c", "d", "e"].map((p, i) => single(p, i + 1, "x", "1.0.0", "1.1.0", "minor"));
    const c = depCard(prs(rows), { ...CFG, cardMaxProjects: 3 });
    expect(c.facts.moreN).toBe(2);
    expect(depCardLines(EN as Catalogue, c.facts)).toContain("and 2 more");
    expect(depCardLines(await AR_CAT(), c.facts)).toContain("و2 أخرى");
  });
});

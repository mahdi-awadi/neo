// P5 Task 5.2 (spec §7): the GitHub producer — `gh … --json` fixtures through a fake GitRead.
import { test, expect } from "bun:test";
import type { GitRead, GitResult } from "../src/engine/git-read";
import { githubDrafts, GITHUB_KINDS } from "../src/engine/producers/github";

type Fx = Record<string, GitResult>;
const ok = (v: unknown): GitResult => ({ ok: true, out: JSON.stringify(v) });
const fakeGh = (fx: Fx): GitRead & { calls: string[][] } => {
  const calls: string[][] = [];
  return {
    calls,
    git: async () => ({ ok: false, out: "", err: "unused" }),
    gh: async (_f, args) => {
      calls.push(args);
      const key = Object.keys(fx).find((k) => args.join(" ").includes(k));
      return key ? fx[key]! : ok([]);
    },
  };
};
const base: Fx = {
  "repo view": ok({ nameWithOwner: "acme/gold", url: "https://github.com/acme/gold" }),
  "review-requested:@me": ok([{ number: 9, title: "Review me", url: "https://github.com/acme/gold/pull/9" }]),
  "pr list": ok([{ number: 12, title: "Fees", url: "https://github.com/acme/gold/pull/12", isDraft: false }]),
  "run list --branch dev": ok([
    { databaseId: 3, headBranch: "dev", conclusion: "failure", status: "completed", workflowName: "CI", url: "https://github.com/acme/gold/actions/runs/3" },
    { databaseId: 2, headBranch: "dev", conclusion: "success", status: "completed", workflowName: "CI", url: "u2" },
  ]),
  "run list --branch main": ok([{ databaseId: 1, headBranch: "main", conclusion: "success", status: "completed", workflowName: "CI", url: "u1" }]),
  "--assignee @me": ok([{ number: 31, title: "Bug", url: "https://github.com/acme/gold/issues/31" }]),
  "--label neo": ok([{ number: 31, title: "Bug", url: "https://github.com/acme/gold/issues/31" }, { number: 32, title: "Idea", url: "u32" }]),
  "dependabot/alerts": ok([{ number: 5, html_url: "d5", security_advisory: { severity: "high", summary: "lodash prototype pollution" } }]),
  "code-scanning/alerts": ok([{ number: 7, html_url: "c7", rule: { description: "SQL injection", security_severity_level: "medium" } }]),
  "secret-scanning/alerts": ok([{ number: 2, html_url: "s2", secret_type_display_name: "AWS key" }]),
};
const input = { folder: "/home/gold", project: "gold", cfg: {}, tracked: ["main", "dev"] };

test("each gh read becomes its drafts with the right severities", async () => {
  const r = await githubDrafts(fakeGh(base), input);
  expect(r.failed.size).toBe(0);
  expect(r.drafts.map((d) => [d.kind, d.key, d.severity]).sort()).toEqual([
    ["ci_failed", "dev:CI", "high"],
    ["code_scanning", "7", "normal"],
    ["dependabot", "5", "high"],
    ["issue_open", "31", "normal"],
    ["issue_open", "32", "normal"],
    ["pr_open", "12", "normal"],
    ["pr_review_requested", "9", "normal"],
    ["secret_scanning", "2", "high"],
  ]);
  expect(r.drafts.find((d) => d.kind === "ci_failed")).toMatchObject({ title: "CI failed on dev", url: "https://github.com/acme/gold/actions/runs/3" });
  expect(r.drafts.every((d) => d.source === "github" && d.project === "gold")).toBe(true);
  // ADR-0059: every draft carries structured facts the console turns into a description.
  expect(r.drafts.find((d) => d.kind === "ci_failed")!.facts).toEqual({ workflow: "CI", branch: "dev" });
  expect(r.drafts.find((d) => d.kind === "pr_open")!.facts).toMatchObject({ pr: 12, draft: 0 });
  expect(typeof r.drafts.find((d) => d.kind === "pr_open")!.facts!.prTitle).toBe("string");
  expect(r.drafts.find((d) => d.kind === "dependabot")!.facts).toMatchObject({ alert: 5 });
  expect(r.drafts.every((d) => d.facts && Object.keys(d.facts).length > 0)).toBe(true);
});

test("gh failing for the repo marks every kind failed (nothing resolves); a rate limit says so once", async () => {
  const down = await githubDrafts(fakeGh({ "repo view": { ok: false, out: "", err: "error connecting to api.github.com" } }), input);
  expect([...down.failed].sort()).toEqual([...GITHUB_KINDS].sort());
  expect(down.drafts).toEqual([]);
  const limited = await githubDrafts(fakeGh({ ...base, "pr list": { ok: false, out: "", err: "HTTP 403: API rate limit exceeded for user" } }), input);
  expect(limited.rateLimited).toBe(true);
  expect(limited.failed.has("pr_open")).toBe(true);
});

test("a repo with no GitHub remote has no GitHub items and no error", async () => {
  const r = await githubDrafts(fakeGh({ "repo view": { ok: false, out: "", err: "none of the git remotes configured for this repository point to a known GitHub host" } }), input);
  expect(r).toMatchObject({ drafts: [], github: false });
  expect(r.failed.size).toBe(0);
});

test("an alert feature that is off (404/403) is no items, not a failure; ignoreKinds and issueLabel come from config", async () => {
  const fx = { ...base, "dependabot/alerts": { ok: false, out: "", err: "HTTP 403: Dependabot alerts are disabled for this repository." }, "code-scanning/alerts": { ok: false, out: "", err: "HTTP 404: no analysis found" } };
  const g = fakeGh(fx);
  const r = await githubDrafts(g, { ...input, cfg: { ignoreKinds: ["secret_scanning"], issueLabel: "ops" } });
  expect(r.failed.size).toBe(0);
  expect(r.drafts.map((d) => d.kind)).not.toContain("dependabot");
  expect(r.drafts.map((d) => d.kind)).not.toContain("secret_scanning");
  expect(g.calls.some((c) => c.join(" ").includes("--label ops"))).toBe(true);
});

test("a renamed or lost repo is a failure (items kept), not \"no GitHub\"", async () => {
  const r = await githubDrafts(fakeGh({ "repo view": { ok: false, out: "", err: "GraphQL: Could not resolve to a Repository with the name 'acme/gold'." } }), input);
  expect(r.github).toBe(true);
  expect(r.failed.size).toBe(GITHUB_KINDS.length);
});

test("a list at its limit is partial; a JSON value that is not a list is a failure; no tracked branch → ci_failed failed", async () => {
  const many = Array.from({ length: 50 }, (_, n) => ({ number: n + 1, title: "t", url: "u" }));
  const r = await githubDrafts(fakeGh({ ...base, "pr list": ok(many), "dependabot/alerts": ok(null) }), { ...input, tracked: [] });
  expect(r.partial.has("pr_open")).toBe(true);
  expect(r.failed.has("dependabot")).toBe(true);
  expect(r.failed.has("ci_failed")).toBe(true);
});

test("CI: each workflow's newest completed run on a tracked branch; timed_out counts as a failure", async () => {
  const runs = [
    { headBranch: "main", conclusion: "success", status: "completed", workflowName: "Deploy", url: "d" },
    { headBranch: "main", conclusion: "timed_out", status: "completed", workflowName: "CI", url: "c" },
  ];
  const r = await githubDrafts(fakeGh({ ...base, "run list --branch main": ok(runs), "run list --branch dev": ok([]) }), input);
  expect(r.drafts.filter((d) => d.kind === "ci_failed").map((d) => [d.key, d.title])).toEqual([["main:CI", "CI failed on main"]]);
});

test("an alert endpoint that is unavailable (403/404) keeps that kind's items: unavailable, not failed", async () => {
  const r = await githubDrafts(fakeGh({ ...base, "dependabot/alerts": { ok: false, out: "", err: "HTTP 403: Resource not accessible by integration" } }), input);
  expect(r.unavailable.has("dependabot")).toBe(true);
  expect(r.failed.has("dependabot")).toBe(false);
});

// ---- W3 T13 (ADR-0097, spec §6): the wider list read, dependency facts and groups --------------------------
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import { PR_LIST_FIELDS } from "../src/engine/pr-facts";

const depsOn = { ...DEFAULT_PR_CFG, deps: { ...DEFAULT_PR_CFG.deps, enabled: true } };
const pull = (n: number, o: Record<string, unknown> = {}) => ({
  number: n, title: `t${n}`, url: `https://github.com/acme/gold/pull/${n}`, isDraft: false, isCrossRepository: false,
  author: { login: "mahdi", is_bot: false }, headRefName: `feat/${n}`, headRefOid: `sha${n}`, baseRefName: "main", labels: [],
  statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
  createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", ...o,
});
const dependabot = (n: number, title: string, o: Record<string, unknown> = {}) =>
  pull(n, { title, author: { login: "app/dependabot", is_bot: true }, headRefName: `dependabot/npm_and_yarn/x-${n}`, ...o });

test("P.1 producer half: the PR list asks for PR_LIST_FIELDS, the scan returns typed prs, pr_open facts gain author, bot, head, base, ci", async () => {
  const gh = fakeGh({ ...base, "pr list": ok([pull(12, { author: { login: "dependabot[bot]", is_bot: true } }), pull(13)]) });
  const r = await githubDrafts(gh, input);
  expect(gh.calls.find((c) => c.includes("--limit") && !c.includes("--search") && c[0] === "pr")).toContain(PR_LIST_FIELDS);
  expect(r.prs.map((p) => [p.repo, p.number, p.headSha, p.author.login])).toEqual([["acme/gold", 12, "sha12", "dependabot[bot]"], ["acme/gold", 13, "sha13", "mahdi"]]);
  expect(r.drafts.find((d) => d.kind === "pr_open" && d.key === "13")!.facts).toMatchObject({ pr: 13, draft: 0, author: "mahdi", head: "feat/13", base: "main", ci: "success" });
  expect(r.drafts.find((d) => d.kind === "pr_open" && d.key === "12")!.facts).toMatchObject({ bot: 1 });
  expect("bot" in r.drafts.find((d) => d.kind === "pr_open" && d.key === "13")!.facts!).toBe(false);
  // Deps off (the default): no dependency facts, no group.
  expect(r.drafts.some((d) => d.kind === "dep_updates" || d.facts?.grouped !== undefined)).toBe(false);
  expect(GITHUB_KINDS).toContain("dep_updates");
});

test("a failed PR list gives no prs and marks pr_open failed", async () => {
  const r = await githubDrafts(fakeGh({ ...base, "pr list": { ok: false, out: "", err: "boom" } }), input);
  expect(r.prs).toEqual([]);
  expect(r.failed.has("pr_open")).toBe(true);
});

test("D.1: with deps on, a dependency PR's row carries the dep facts and grouped:1, and one dep_updates item per base counts them", async () => {
  const gh = fakeGh({
    ...base,
    "pr list": ok([
      dependabot(20, "chore(deps): bump react-native from 0.86.0 to 0.88.0"),
      dependabot(21, "chore(deps): bump pg from 8.18.0 to 8.23.1 in /api", { statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "FAILURE" }] }),
      dependabot(22, "chore(deps): bump the npm_and_yarn group with 3 updates", { baseRefName: "dev" }),
      pull(23, { title: "human", headRefName: "chore/x", labels: [{ name: "dependencies" }] }),
      pull(24),
    ]),
  });
  const r = await githubDrafts(gh, { ...input, pr: { ...depsOn, deps: { ...depsOn.deps, labels: ["dependencies"] } } });
  const row = (n: number) => r.drafts.find((d) => d.kind === "pr_open" && d.key === String(n))!;
  expect(row(20).facts).toMatchObject({ bot: 1, grouped: 1, dep: "react-native", from: "0.86.0", to: "0.88.0", jump: "major", ecosystem: "npm_and_yarn", base: "main", ci: "success" });
  expect(row(21).facts).toMatchObject({ dep: "pg", jump: "minor", dir: "/api", ci: "failure", grouped: 1 });
  expect(row(22).facts).toMatchObject({ group: "npm_and_yarn", jump: "unknown", count: 3, base: "dev", grouped: 1 });
  expect(row(23).facts).toMatchObject({ grouped: 1, bot: 1 });
  expect("grouped" in row(24).facts!).toBe(false);
  const groups = r.drafts.filter((d) => d.kind === "dep_updates").sort((a, b) => a.key.localeCompare(b.key));
  expect(groups.map((g) => g.key)).toEqual(["dev", "main"]);
  const main = groups[1]!;
  expect(main).toMatchObject({ source: "github", title: "3 dependency updates (1 major, 1 failing checks)", severity: "normal" });
  expect(main.facts).toMatchObject({ count: 3, major: 1, minor: 1, patch: 0, unknown: 1, failing: 1, base: "main", prs: "20,21,23" });
  expect(groups[0]!.title).toBe("1 dependency updates (0 major, 0 failing checks)");
});

test("D.3 producer half: a single-dependency PR gets fixesAlert from an open dependabot alert on the same package", async () => {
  const gh = fakeGh({
    ...base,
    "pr list": ok([dependabot(30, "bump lodash from 4.17.20 to 4.17.21"), dependabot(31, "bump left-pad from 1.0.0 to 1.1.0")]),
    "dependabot/alerts": ok([
      { number: 5, html_url: "d5", dependency: { package: { name: "lodash" } }, security_advisory: { severity: "high", summary: "pp" } },
      { number: 6, html_url: "d6", dependency: { package: { name: "lodash" } }, security_advisory: { severity: "critical", summary: "pp2" } },
    ]),
  });
  const r = await githubDrafts(gh, { ...input, pr: depsOn });
  expect(r.drafts.find((d) => d.kind === "pr_open" && d.key === "30")!.facts).toMatchObject({ fixesAlert: 6, fixesSeverity: "critical" });
  expect("fixesAlert" in r.drafts.find((d) => d.kind === "pr_open" && d.key === "31")!.facts!).toBe(false);
  expect(r.drafts.find((d) => d.kind === "dependabot" && d.key === "5")!.facts).toMatchObject({ package: "lodash" });
});

test("with deps on and no dependency PR left, no dep_updates draft (the group resolves with its last PR)", async () => {
  const r = await githubDrafts(fakeGh(base), { ...input, pr: depsOn });
  expect(r.drafts.some((d) => d.kind === "dep_updates")).toBe(false);
});

test("T21: the dep_updates item carries an alerts count — the PRs that fix a security alert — so the Security button shows", async () => {
  const gh = fakeGh({
    ...base,
    "pr list": ok([dependabot(30, "bump lodash from 4.17.20 to 4.17.21"), dependabot(31, "bump left-pad from 1.0.0 to 1.1.0"), dependabot(32, "bump minimist from 1.0.0 to 1.2.6")]),
    "dependabot/alerts": ok([
      { number: 5, html_url: "d5", dependency: { package: { name: "lodash" } }, security_advisory: { severity: "high", summary: "pp" } },
      { number: 7, html_url: "d7", dependency: { package: { name: "minimist" } }, security_advisory: { severity: "high", summary: "pp" } },
    ]),
  });
  const r = await githubDrafts(gh, { ...input, pr: depsOn });
  expect(r.drafts.find((d) => d.kind === "dep_updates" && d.key === "main")!.facts).toMatchObject({ alerts: 2, count: 3 });
  const none = await githubDrafts(fakeGh({ ...base, "pr list": ok([dependabot(31, "bump left-pad from 1.0.0 to 1.1.0")]) }), { ...input, pr: depsOn });
  expect(none.drafts.find((d) => d.kind === "dep_updates")!.facts).toMatchObject({ alerts: 0 });
});

test("final review 6: a bot PR that is not a dependency update has bot but no grouped fact", async () => {
  const gh = fakeGh({ ...base, "pr list": ok([pull(30, { title: "Fix the thing", author: { login: "app/copilot-swe-agent", is_bot: true } }), dependabot(31, "chore(deps): bump pg from 8.18.0 to 8.23.1")]) });
  const r = await githubDrafts(gh, { ...input, pr: depsOn });
  const facts = (k: string) => r.drafts.find((d) => d.kind === "pr_open" && d.key === k)!.facts!;
  expect(facts("30")).toMatchObject({ bot: 1 });
  expect("grouped" in facts("30")).toBe(false);
  expect(facts("31")).toMatchObject({ bot: 1, grouped: 1 });
});

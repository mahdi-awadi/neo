import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import {
  PR_LIST_FIELDS, parsePrList, checksOf, rollupState, checksSettled, parseDepTitle, jumpOf,
  isDependencyPr, ecosystemOf, jobOf, parsePrEnd,
} from "../src/engine/pr-facts";
import type { CheckFact } from "../src/engine/pr-types";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/gh/pr-list.json", import.meta.url), "utf8"));
const FAIL = ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"];
const DEPS = { botLogins: ["app/dependabot", "dependabot[bot]"], branchPrefixes: ["dependabot/", "renovate/"], labels: ["deps"] };

describe("P.1 parsePrList", () => {
  test("maps the live-shaped rows and drops the bad ones", () => {
    const prs = parsePrList(fixture, "o/waselni");
    expect(prs.map((p) => p.number)).toEqual([31, 12, 8, 5]);
    const dep = prs[0]!;
    expect(dep).toMatchObject({
      repo: "o/waselni", number: 31, isDraft: false, isFork: false,
      author: { login: "app/dependabot", isBot: true }, headBranch: expect.stringContaining("dependabot/npm_and_yarn"),
      headSha: "aaa1111", baseBranch: "main", labels: ["dependencies"], mergeable: "MERGEABLE",
    });
    expect(dep.reviewDecision).toBeUndefined();
    expect(dep.checks.map((c) => c.state)).toEqual(["success", "success"]);
    expect(prs[1]!.checks[0]).toMatchObject({ state: "failure", conclusion: "FAILURE", workflow: "CI", runId: "101", jobId: "201" });
    expect(prs[2]).toMatchObject({ author: { login: "mahdi", isBot: false }, reviewDecision: "CHANGES_REQUESTED" });
    expect(prs[3]).toMatchObject({ isDraft: true, isFork: true });
    expect(prs[3]!.checks[0]!.state).toBe("pending");
  });
  test("a non-array gives an empty list; the field list names what the parser reads", () => {
    expect(parsePrList({ nope: 1 }, "o/r")).toEqual([]);
    expect(parsePrList(null, "o/r")).toEqual([]);
    for (const f of ["number", "title", "url", "isDraft", "isCrossRepository", "author", "headRefName", "headRefOid",
      "baseRefName", "labels", "statusCheckRollup", "mergeable", "reviewDecision", "createdAt", "updatedAt"]) {
      expect(PR_LIST_FIELDS.split(",")).toContain(f);
    }
  });
  test("checksOf reads CheckRun and StatusContext entries and ignores junk", () => {
    const out = checksOf([
      { __typename: "CheckRun", name: "a", status: "QUEUED" },
      { __typename: "CheckRun", name: "b", status: "WAITING" },
      { __typename: "CheckRun", name: "c", status: "COMPLETED", conclusion: "CANCELLED" },
      { __typename: "CheckRun", name: "d", status: "COMPLETED", conclusion: "NEUTRAL" },
      { __typename: "CheckRun", name: "e", status: "COMPLETED", conclusion: "SKIPPED" },
      { __typename: "CheckRun", name: "f", status: "COMPLETED", conclusion: "ACTION_REQUIRED" },
      { __typename: "CheckRun", name: "g", status: "COMPLETED", conclusion: "STALE" },
      { __typename: "CheckRun", name: "h", status: "COMPLETED", conclusion: "TIMED_OUT" },
      { __typename: "CheckRun", name: "i", status: "COMPLETED", conclusion: "STARTUP_FAILURE" },
      { __typename: "StatusContext", context: "x", state: "PENDING" },
      { __typename: "StatusContext", context: "y", state: "ERROR" },
      42, null, { __typename: "CheckRun" },
    ]);
    expect(out.map((c) => c.state)).toEqual(
      ["pending", "other", "cancelled", "neutral", "skipped", "action_required", "other", "failure", "failure", "pending", "failure"]);
    expect(out[10]).toMatchObject({ name: "y", conclusion: "ERROR" });
    expect(checksOf("nope")).toEqual([]);
  });
});

describe("P.2 parseDepTitle and jumpOf", () => {
  test("the six live shapes", () => {
    expect(parseDepTitle("bump react-native from 0.86.0 to 0.88.0")).toEqual(
      { kind: "single", name: "react-native", from: "0.86.0", to: "0.88.0" });
    expect(parseDepTitle("Bump typescript from 5.9.3 to 7.0.2 in /ui/expo-app")).toEqual(
      { kind: "single", name: "typescript", from: "5.9.3", to: "7.0.2", dir: "/ui/expo-app" });
    expect(parseDepTitle("bump the npm_and_yarn group across 1 directory with 9 updates")).toEqual(
      { kind: "group", group: "npm_and_yarn", count: 9 });
    expect(parseDepTitle("Bump the npm_and_yarn group in /ui with 12 updates")).toEqual(
      { kind: "group", group: "npm_and_yarn", count: 12, dir: "/ui" });
    expect(parseDepTitle("Bump jest and @types/jest in /ui/expo-app")).toEqual(
      { kind: "multi", names: ["jest", "@types/jest"], dir: "/ui/expo-app" });
    expect(parseDepTitle("Bump docker/login-action from 4.6.0 to 4.7.0 in the actions group")).toEqual(
      { kind: "single", name: "docker/login-action", from: "4.6.0", to: "4.7.0" });
  });
  test("a conventional prefix and a repeated scope are dropped first", () => {
    expect(parseDepTitle("chore(deps)(deps): bump pg from 8.18.0 to 8.23.1")).toEqual(
      { kind: "single", name: "pg", from: "8.18.0", to: "8.23.1" });
    expect(parseDepTitle("build(deps): Bump the x group across 2 directories with 4 updates")).toEqual(
      { kind: "group", group: "x", count: 4 });
  });
  test("anything else is unknown", () => {
    expect(parseDepTitle("feat: add a thing")).toEqual({ kind: "unknown" });
    expect(parseDepTitle("")).toEqual({ kind: "unknown" });
    expect(parseDepTitle("bump foo")).toEqual({ kind: "unknown" });
  });
  test("jumpOf: the first differing numeric part decides; 0.x minor is major", () => {
    expect(jumpOf("0.86.0", "0.88.0")).toBe("major");
    expect(jumpOf("5.9.3", "7.0.2")).toBe("major");
    expect(jumpOf("1.26.10-alpine", "1.27.3-alpine")).toBe("minor");
    expect(jumpOf("8.18.0", "8.23.1")).toBe("minor");
    expect(jumpOf("3.22", "3.24")).toBe("minor");
    expect(jumpOf("4.6.0", "4.6.1")).toBe("patch");
    expect(jumpOf("0.0.4", "0.0.5")).toBe("patch");
    expect(jumpOf("10-alpine", "11-alpine")).toBe("major");
    expect(jumpOf("v1.2.3", "v1.3.0")).toBe("minor");
    expect(jumpOf("latest", "1.0.0")).toBe("unknown");
    expect(jumpOf("1.0.0", "1.0.0")).toBe("unknown");
    expect(jumpOf("", "")).toBe("unknown");
  });
});

describe("P.3 isDependencyPr", () => {
  const base = { author: { login: "mahdi", isBot: false }, headBranch: "feat/x", labels: [] as string[] };
  test("by login, by branch prefix, by label", () => {
    expect(isDependencyPr({ ...base, author: { login: "app/dependabot", isBot: true } }, DEPS)).toBe(true);
    expect(isDependencyPr({ ...base, headBranch: "renovate/foo" }, DEPS)).toBe(true);
    expect(isDependencyPr({ ...base, labels: ["deps"] }, DEPS)).toBe(true);
  });
  test("a human PR titled bump X is not one (the title is never the test)", () => {
    expect(isDependencyPr(base, DEPS)).toBe(false);
    expect(isDependencyPr({ ...base, labels: ["enhancement"] }, DEPS)).toBe(false);
  });
  test("ecosystemOf and jobOf", () => {
    expect(ecosystemOf("dependabot/npm_and_yarn/ui/foo-1.2")).toBe("npm_and_yarn");
    expect(ecosystemOf("dependabot/docker/golang-1.27")).toBe("docker");
    expect(ecosystemOf("renovate/foo")).toBeUndefined();
    expect(ecosystemOf("feat/x")).toBeUndefined();
    expect(jobOf("https://github.com/o/r/actions/runs/123/job/456")).toEqual({ runId: "123", jobId: "456" });
    expect(jobOf("https://github.com/o/r/actions/runs/123")).toEqual({ runId: "123" });
    expect(jobOf("https://ci.example.test/1")).toEqual({});
    expect(jobOf(undefined)).toEqual({});
  });
  test("parsePrEnd", () => {
    expect(parsePrEnd({ state: "MERGED", mergedAt: "2026-11-01T10:00:00Z", closedAt: "2026-11-01T10:00:00Z", mergeCommit: { oid: "abc" } }))
      .toEqual({ state: "MERGED", mergedAt: "2026-11-01T10:00:00Z", closedAt: "2026-11-01T10:00:00Z", mergeSha: "abc" });
    expect(parsePrEnd({ state: "CLOSED", closedAt: "2026-11-01T10:00:00Z", mergedAt: null, mergeCommit: null }))
      .toEqual({ state: "CLOSED", closedAt: "2026-11-01T10:00:00Z" });
    expect(parsePrEnd({ state: "OPEN" })).toEqual({ state: "OPEN" });
    expect(parsePrEnd({ state: "WEIRD" })).toBeUndefined();
    expect(parsePrEnd(null)).toBeUndefined();
  });
});

describe("P.4 rollupState and checksSettled", () => {
  const c = (state: CheckFact["state"], conclusion?: string): CheckFact => ({ name: "n", state, ...(conclusion ? { conclusion } : {}) });
  test("pending while a check is queued or in progress", () => {
    expect(rollupState([c("pending"), c("failure", "FAILURE")], FAIL)).toBe("pending");
    expect(checksSettled([c("pending"), c("success", "SUCCESS")])).toBe(false);
  });
  test("WAITING does not hold it", () => {
    const waiting = checksOf([{ __typename: "CheckRun", name: "w", status: "WAITING" }]);
    expect(waiting[0]!.state).toBe("other");
    expect(checksSettled(waiting)).toBe(true);
    expect(rollupState([...waiting, c("success", "SUCCESS")], FAIL)).toBe("success");
  });
  test("failure comes from the configured conclusions; CANCELLED never fails", () => {
    expect(rollupState([c("failure", "FAILURE"), c("success", "SUCCESS")], FAIL)).toBe("failure");
    expect(rollupState([c("failure", "TIMED_OUT")], FAIL)).toBe("failure");
    expect(rollupState([c("failure", "TIMED_OUT")], ["FAILURE"])).toBe("none");
    expect(rollupState([c("cancelled", "CANCELLED"), c("success", "SUCCESS")], FAIL)).toBe("success");
    expect(rollupState([c("cancelled", "CANCELLED")], FAIL)).toBe("none");
  });
  test("none without checks", () => {
    expect(rollupState([], FAIL)).toBe("none");
    expect(checksSettled([])).toBe(true);
  });
});

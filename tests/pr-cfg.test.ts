import { test, expect } from "bun:test";
import { readPrCfg, type PrCfg } from "../src/engine/pr-cfg";

const DEFAULTS: PrCfg = {
  links: { enabled: false },
  reactions: {
    everyMs: 600000, allowAssociations: ["OWNER", "MEMBER", "COLLABORATOR"], allowLogins: [], allowBots: [], denyLogins: [],
    failConclusions: ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"], waitForChecks: true, maxRounds: 0, size: "standard",
    forkOwner: false, callTimeoutMs: 60000, logTailLines: 200, logMaxChars: 12000, commitsShown: 30,
    maxCommentsShown: 50, briefMaxChars: 40000,
  },
  deps: {
    enabled: false, botLogins: ["app/dependabot", "dependabot[bot]", "app/renovate", "renovate[bot]"],
    branchPrefixes: ["dependabot/", "renovate/"], labels: [], cron: "0 9 * * 1", snoozeDays: 7, branch: "deps/{date}",
    size: "standard", workKind: "chore", cardMaxProjects: 8,
  },
  notice: { priority: "result" },
};

test("F.6 undefined and non-objects give the defaults", () => {
  expect(readPrCfg(undefined)).toEqual(DEFAULTS);
  expect(readPrCfg(null)).toEqual(DEFAULTS);
  expect(readPrCfg("x")).toEqual(DEFAULTS);
  expect(readPrCfg({ links: 5, reactions: [], deps: "no", notice: null })).toEqual(DEFAULTS);
});

test("F.6 good values are read", () => {
  const c = readPrCfg({
    links: { enabled: true },
    reactions: { everyMs: 5000, allowAssociations: ["OWNER"], allowLogins: ["bob"], maxRounds: 3, size: "big", forkOwner: true, waitForChecks: false },
    deps: { enabled: true, cron: "30 8 * * 2", branch: "up/{date}", workKind: "bug", labels: ["deps"], snoozeDays: 0 },
    notice: { priority: "alert" },
  });
  expect(c.links.enabled).toBe(true);
  expect(c.reactions).toMatchObject({ everyMs: 5000, allowAssociations: ["OWNER"], allowLogins: ["bob"], maxRounds: 3, size: "big", forkOwner: true, waitForChecks: false });
  expect(c.deps).toMatchObject({ enabled: true, cron: "30 8 * * 2", branch: "up/{date}", workKind: "bug", labels: ["deps"], snoozeDays: 0 });
  expect(c.notice.priority).toBe("alert");
});

test("F.6 each bad value keeps its default and warns once", () => {
  const warns: string[] = [];
  const c = readPrCfg({
    links: { enabled: "yes" },
    reactions: {
      everyMs: 10, allowAssociations: ["OWNER", "KING"], allowLogins: [1, "x"], failConclusions: "FAILURE",
      maxRounds: -1, size: "huge", callTimeoutMs: 999, logTailLines: 0, forkOwner: "true", waitForChecks: 1,
    },
    deps: { cron: "not a cron", branch: "deps/{day}", workKind: "nonsense", snoozeDays: -2, botLogins: "x", cardMaxProjects: 1.5 },
    notice: { priority: "loud" },
  }, (m) => warns.push(m));
  expect(c).toEqual(DEFAULTS);
  expect(warns.length).toBeGreaterThanOrEqual(15);
});

test("F.6 zero is valid where zero means none; ms values below 1000 are refused", () => {
  const c = readPrCfg({ reactions: { maxRounds: 0, everyMs: 1000, callTimeoutMs: 1000 }, deps: { snoozeDays: 0 } });
  expect(c.reactions).toMatchObject({ maxRounds: 0, everyMs: 1000, callTimeoutMs: 1000 });
  expect(c.deps.snoozeDays).toBe(0);
});

test("F.6 {date} is the only placeholder in the branch", () => {
  expect(readPrCfg({ deps: { branch: "deps/{date}-{x}" } }).deps.branch).toBe("deps/{date}");
  expect(readPrCfg({ deps: { branch: "deps/nodate" } }).deps.branch).toBe("deps/nodate");
});

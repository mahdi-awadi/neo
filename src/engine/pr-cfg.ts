/**
 * The `pr` config (ADR-0097, spec §14): PR links, rounds, dependency updates and the merge notice.
 * One reader; a bad field keeps its default and is reported once through `warn` (as `readIncidentsCfg`).
 * Every switch is off by default. No limit stops work by default (`maxRounds` 0 = none); the only time
 * bound is the call guard, and the rest are display caps.
 */
import { isValidCron } from "./trigger";
import { isOrderSize, type OrderSize } from "./order-size";
import { WORK_KINDS } from "./verdict";
import type { Priority } from "./priority";

export interface ReactionsCfg {
  everyMs: number;
  allowAssociations: string[];
  allowLogins: string[];
  allowBots: string[];
  denyLogins: string[];
  failConclusions: string[];
  waitForChecks: boolean;
  /** 0 = no limit. */
  maxRounds: number;
  size: OrderSize;
  forkOwner: boolean;
  /** An engine guard on one `gh` call, not a work limit. */
  callTimeoutMs: number;
  logTailLines: number;
  logMaxChars: number;
  commitsShown: number;
  maxCommentsShown: number;
  briefMaxChars: number;
}
export interface DepsCfg {
  enabled: boolean;
  botLogins: string[];
  branchPrefixes: string[];
  labels: string[];
  cron: string;
  snoozeDays: number;
  /** `{date}` is the only placeholder. */
  branch: string;
  size: OrderSize;
  workKind: string;
  cardMaxProjects: number;
}
export interface PrCfg {
  links: { enabled: boolean };
  reactions: ReactionsCfg;
  deps: DepsCfg;
  notice: { priority: Priority };
}

/** GitHub's `authorAssociation` values. */
export const GITHUB_ASSOCIATIONS = [
  "OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", "NONE",
] as const;
const PRIORITIES: readonly Priority[] = ["decision", "alert", "result", "progress", "done"];

export const DEFAULT_PR_CFG: PrCfg = {
  links: { enabled: false },
  reactions: {
    everyMs: 600_000,
    allowAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
    allowLogins: [], allowBots: [], denyLogins: [],
    failConclusions: ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"],
    waitForChecks: true, maxRounds: 0, size: "standard", forkOwner: false, callTimeoutMs: 60_000,
    logTailLines: 200, logMaxChars: 12_000, commitsShown: 30, maxCommentsShown: 50, briefMaxChars: 40_000,
  },
  deps: {
    enabled: false,
    botLogins: ["app/dependabot", "dependabot[bot]", "app/renovate", "renovate[bot]"],
    branchPrefixes: ["dependabot/", "renovate/"], labels: [],
    cron: "0 9 * * 1", snoozeDays: 7, branch: "deps/{date}", size: "standard", workKind: "chore", cardMaxProjects: 8,
  },
  notice: { priority: "result" },
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function readPrCfg(raw: unknown, warn: (m: string) => void = () => {}): PrCfg {
  const root = obj(raw);
  const D = DEFAULT_PR_CFG;
  /** Read one field: `ok(v)` accepts it; otherwise the default and one warning (nothing when it is absent). */
  const field = <T>(section: string, src: Record<string, unknown>, key: string, ok: (v: unknown) => v is T, dflt: T, why: string): T => {
    const v = src[key];
    if (v === undefined) return dflt;
    if (ok(v)) return v;
    warn(`pr.${section}.${key}: ${why}; keeping the default`);
    return dflt;
  };
  const bool = (v: unknown): v is boolean => typeof v === "boolean";
  const int = (min: number) => (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;
  const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");
  const size = (v: unknown): v is OrderSize => isOrderSize(v);

  const l = obj(root.links);
  const r = obj(root.reactions);
  const d = obj(root.deps);
  const n = obj(root.notice);
  const dr = D.reactions;
  const dd = D.deps;
  return {
    links: { enabled: field("links", l, "enabled", bool, D.links.enabled, "must be true or false") },
    reactions: {
      everyMs: field("reactions", r, "everyMs", int(1000), dr.everyMs, "must be a whole number of at least 1000"),
      allowAssociations: field("reactions", r, "allowAssociations",
        (v): v is string[] => strs(v) && v.every((a) => (GITHUB_ASSOCIATIONS as readonly string[]).includes(a)),
        dr.allowAssociations, "must be a list of known GitHub associations"),
      allowLogins: field("reactions", r, "allowLogins", strs, dr.allowLogins, "must be a list of strings"),
      allowBots: field("reactions", r, "allowBots", strs, dr.allowBots, "must be a list of strings"),
      denyLogins: field("reactions", r, "denyLogins", strs, dr.denyLogins, "must be a list of strings"),
      failConclusions: field("reactions", r, "failConclusions", strs, dr.failConclusions, "must be a list of strings"),
      waitForChecks: field("reactions", r, "waitForChecks", bool, dr.waitForChecks, "must be true or false"),
      maxRounds: field("reactions", r, "maxRounds", int(0), dr.maxRounds, "must be a whole number of at least 0"),
      size: field("reactions", r, "size", size, dr.size, "must be quick, standard or big"),
      forkOwner: field("reactions", r, "forkOwner", bool, dr.forkOwner, "must be true or false"),
      callTimeoutMs: field("reactions", r, "callTimeoutMs", int(1000), dr.callTimeoutMs, "must be a whole number of at least 1000"),
      logTailLines: field("reactions", r, "logTailLines", int(1), dr.logTailLines, "must be a whole number of at least 1"),
      logMaxChars: field("reactions", r, "logMaxChars", int(1), dr.logMaxChars, "must be a whole number of at least 1"),
      commitsShown: field("reactions", r, "commitsShown", int(1), dr.commitsShown, "must be a whole number of at least 1"),
      maxCommentsShown: field("reactions", r, "maxCommentsShown", int(1), dr.maxCommentsShown, "must be a whole number of at least 1"),
      briefMaxChars: field("reactions", r, "briefMaxChars", int(1), dr.briefMaxChars, "must be a whole number of at least 1"),
    },
    deps: {
      enabled: field("deps", d, "enabled", bool, dd.enabled, "must be true or false"),
      botLogins: field("deps", d, "botLogins", strs, dd.botLogins, "must be a list of strings"),
      branchPrefixes: field("deps", d, "branchPrefixes", strs, dd.branchPrefixes, "must be a list of strings"),
      labels: field("deps", d, "labels", strs, dd.labels, "must be a list of strings"),
      cron: field("deps", d, "cron", (v): v is string => typeof v === "string" && isValidCron(v), dd.cron, "must be a valid 5-field cron"),
      snoozeDays: field("deps", d, "snoozeDays", int(0), dd.snoozeDays, "must be a whole number of at least 0"),
      branch: field("deps", d, "branch",
        (v): v is string => typeof v === "string" && v !== "" && (v.match(/\{[^}]*\}/g) ?? []).every((p) => p === "{date}"),
        dd.branch, "must be a non-empty name whose only placeholder is {date}"),
      size: field("deps", d, "size", size, dd.size, "must be quick, standard or big"),
      workKind: field("deps", d, "workKind", (v): v is string => typeof v === "string" && (WORK_KINDS as readonly string[]).includes(v),
        dd.workKind, "must be a known work kind"),
      cardMaxProjects: field("deps", d, "cardMaxProjects", int(1), dd.cardMaxProjects, "must be a whole number of at least 1"),
    },
    notice: {
      priority: field("notice", n, "priority", (v): v is Priority => PRIORITIES.includes(v as Priority), D.notice.priority,
        "must be a known priority"),
    },
  };
}

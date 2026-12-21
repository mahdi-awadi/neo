// W6 T8 (spec 5.7; AC 6.2.7): the sources of "live", containment, and the shared live-version reader.
import { test, expect, describe } from "bun:test";
import { createLiveGit, deployedVersion, liveBelief, liveSourceFor, legLive, type LiveDeps } from "../src/engine/live-facts";
import type { DeployTarget, Environment } from "../src/engine/deploy-types";

const meta = (m: Record<string, unknown>) => (k: string) => (k in m ? ({ value: m[k], at: 1 } as never) : undefined);
const ledger = (m: Record<string, unknown>) => ({ getMeta: meta(m) }) as never;
const tgt = (env: Environment, o: Partial<DeployTarget> = {}): DeployTarget => ({
  project: "shop", folder: "/x", env, host: "h", owner: "neo", primary: true, domains: [], imageTag: "{sha}", identity: "label",
  prodConfigGlobs: [], ...o,
});
const reg = (ts: DeployTarget[]) => ({ targets: () => ts, target: (_p: string, e: Environment) => ts.find((t) => t.env === e) }) as never;
const base = { hasRemote: false, legacyProbe: false };

describe("deployedVersion", () => {
  test("own env row wins; legacy only when no env rows; errors and missing sha are not facts", () => {
    expect(deployedVersion(ledger({ "deploy:shop:prod": { sha: "a1", at: 5 } }), "shop", "prod")).toEqual({ sha: "a1", at: 5 });
    expect(deployedVersion(ledger({ "deploy:shop:dev": { sha: "a1", at: 5 }, "deploy:shop": { sha: "b", at: 1 } }), "shop", "prod")).toBeUndefined();
    expect(deployedVersion(ledger({ "deploy:shop": { sha: "b", at: 1 } }), "shop", "prod")).toEqual({ sha: "b", at: 1 });
    expect(deployedVersion(ledger({ "deploy:shop:prod": { sha: "a1", at: 5, error: "x" } }), "shop", "prod")).toBeUndefined();
    expect(deployedVersion(ledger({ "deploy:shop:prod": { at: 5 } }), "shop", "prod")).toBeUndefined();
  });
  test("liveBelief ignores an adopted version with no commit", () => {
    expect(liveBelief(ledger({ "deploy-live:shop:prod": { sha: "", digests: {}, at: 3 } }), "shop", "prod")).toBeUndefined();
    expect(liveBelief(ledger({ "deploy-live:shop:prod": { sha: "c3", digests: {}, at: 3 } }), "shop", "prod")).toEqual({ sha: "c3", at: 3 });
  });
});

describe("liveSourceFor (6.2.7)", () => {
  test("library -> release, app -> confirm", () => {
    expect(liveSourceFor("shop", "prod", { registry: reg([tgt("prod")]), type: "library", ...base })).toBe("release");
    expect(liveSourceFor("shop", "prod", { registry: reg([tgt("prod")]), type: "app", ...base })).toBe("confirm");
  });
  test("targets", () => {
    expect(liveSourceFor("shop", "prod", { registry: reg([tgt("prod")]), ...base })).toBe("belief");
    expect(liveSourceFor("shop", "prod", { registry: reg([tgt("prod", { owner: "external", deployedVersionUrl: "https://x/v" })]), ...base })).toBe("probe");
    expect(liveSourceFor("shop", "prod", { registry: reg([tgt("prod", { owner: "external" })]), ...base })).toBe("confirm");
    expect(liveSourceFor("shop", "staging", { registry: reg([tgt("prod")]), ...base })).toBe("none");
  });
  test("no targets", () => {
    expect(liveSourceFor("shop", "prod", { registry: reg([]), hasRemote: true, legacyProbe: true })).toBe("probe");
    expect(liveSourceFor("shop", "prod", { registry: reg([]), hasRemote: true, legacyProbe: false })).toBe("remote");
    expect(liveSourceFor("shop", "prod", { registry: reg([]), ...base })).toBe("confirm");
  });
});

function deps(o: Partial<LiveDeps> & { meta?: Record<string, unknown>; anc?: Record<string, boolean | undefined>; objs?: string[] } = {}) {
  const calls = { fetch: 0 };
  const objs = new Set(o.objs ?? ["H", "S", "M"]);
  const d: LiveDeps = {
    ledger: ledger(o.meta ?? {}),
    git: {
      isAncestor: (_f, a, b) => (`${a}>${b}` in (o.anc ?? {}) ? o.anc![`${a}>${b}`] : false),
      hasObject: (_f, s) => objs.has(s),
      fetch: async () => { calls.fetch++; return true; },
      remoteTip: () => "S",
      releaseTags: async () => [{ tag: "v1", sha: "S" }],
      ...o.git,
    },
    mergeShaOf: () => undefined,
    confirmation: () => undefined,
    ...(o.mergeShaOf ? { mergeShaOf: o.mergeShaOf } : {}),
    ...(o.confirmation ? { confirmation: o.confirmation } : {}),
  };
  return { d, calls, objs };
}
const leg = (source: Parameters<typeof legLive>[0]["source"], env: Environment = "prod") =>
  ({ legId: 1, project: "shop", folder: "/x", head: "H", orderId: "o1", env, source });

test("the live Git reader checks both revisions once and keeps a failed read unknown", () => {
  for (const [status, expected] of [[0, true], [1, false], [128, undefined], [null, undefined]] as const) {
    const calls: string[][] = [];
    const git = createLiveGit({ timeoutMs: 1 }, (_folder, args) => {
      calls.push(args);
      return { status, stdout: "", stderr: "" };
    });
    expect(git.isAncestor("/missing", "a".repeat(40), "b".repeat(40))).toBe(expected);
    expect(calls).toEqual([["merge-base", "--is-ancestor", "--", "a".repeat(40), "b".repeat(40)]]);
  }
});

describe("legLive", () => {
  test("a full matching revision needs one local commit check on every observation", async () => {
    for (const size of [40, 64]) {
      const head = "a".repeat(size);
      const x = deps({ meta: { "deploy:shop:prod": { sha: head } }, objs: [head] });
      let objects = 0, ancestry = 0;
      x.d.git.hasObject = (_folder, sha) => { objects++; return x.objs.has(sha); };
      x.d.git.isAncestor = () => { ancestry++; return true; };
      const i = { ...leg("probe"), head };
      expect((await legLive(i, x.d)).state).toBe("live");
      expect({ objects, ancestry }).toEqual({ objects: 1, ancestry: 0 });
      x.objs.clear();
      expect((await legLive(i, x.d)).state).toBe("unknown");
      expect(x.calls.fetch).toBe(1);
      expect(objects).toBe(3);
    }
  });
  test("an identical abbreviated version still requires an ancestry result", async () => {
    const head = "a".repeat(12);
    const x = deps({ meta: { "deploy:shop:prod": { sha: head } }, objs: [head] });
    x.d.git.isAncestor = () => undefined;
    expect((await legLive({ ...leg("probe"), head }, x.d)).state).toBe("unknown");
  });
  test("none is not applicable", async () => {
    expect((await legLive(leg("none"), deps().d)).state).toBe("not_applicable");
  });
  test("belief and probe: contained is live, else not_live, missing is unknown", async () => {
    const m = { "deploy-live:shop:prod": { sha: "S", digests: {}, at: 9 } };
    expect(await legLive(leg("belief"), deps({ meta: m, anc: { "H>S": true } }).d)).toMatchObject({ state: "live", sha: "S", at: 9, source: "belief" });
    expect((await legLive(leg("belief"), deps({ meta: m }).d)).state).toBe("not_live");
    expect((await legLive(leg("belief"), deps().d)).state).toBe("unknown");
    const p = { "deploy:shop:prod": { sha: "S", at: 4 } };
    expect((await legLive(leg("probe"), deps({ meta: p, anc: { "H>S": true } }).d)).state).toBe("live");
  });
  test("belief falls back to the version probe", async () => {
    const p = { "deploy:shop:prod": { sha: "S", at: 4 } };
    expect((await legLive(leg("belief"), deps({ meta: p, anc: { "H>S": true } }).d)).state).toBe("live");
  });
  test("a squash merge counts through the merge commit", async () => {
    const m = { "deploy:shop:prod": { sha: "S", at: 4 } };
    const r = await legLive(leg("probe"), deps({ meta: m, anc: { "M>S": true }, mergeShaOf: () => "M" }).d);
    expect(r.state).toBe("live");
  });
  test("unknown object fetches once, asks again", async () => {
    const x = deps({ meta: { "deploy:shop:prod": { sha: "S", at: 4 } }, objs: ["H"], anc: { "H>S": true } });
    x.d.git.fetch = async () => { x.calls.fetch++; x.objs.add("S"); return true; };
    expect((await legLive(leg("probe"), x.d)).state).toBe("live");
    expect(x.calls.fetch).toBe(1);
    const y = deps({ meta: { "deploy:shop:prod": { sha: "S", at: 4 } }, objs: ["H"] });
    expect((await legLive(leg("probe"), y.d)).state).toBe("unknown");
    expect(y.calls.fetch).toBe(1);
  });
  test("git cannot say: unknown, never live; a throw is unknown", async () => {
    const m = { "deploy:shop:prod": { sha: "S", at: 4 } };
    expect((await legLive(leg("probe"), deps({ meta: m, anc: { "H>S": undefined } }).d)).state).toBe("unknown");
    const boom = deps({ meta: m });
    boom.d.git.isAncestor = () => { throw new Error("x"); };
    expect((await legLive(leg("probe"), boom.d)).state).toBe("unknown");
  });
  test("release: a tag containing the commit; none, or a failed read", async () => {
    expect(await legLive(leg("release"), deps({ anc: { "H>S": true } }).d)).toMatchObject({ state: "live", sha: "S" });
    expect((await legLive(leg("release"), deps().d)).state).toBe("not_live");
    expect((await legLive(leg("release"), deps({ git: { releaseTags: async () => undefined } as never }).d)).state).toBe("unknown");
  });
  test("remote: the base branch tip", async () => {
    expect((await legLive({ ...leg("remote"), base: "main" }, deps({ anc: { "H>S": true } }).d)).state).toBe("live");
    expect((await legLive(leg("remote"), deps({ anc: { "H>S": true } }).d)).state).toBe("unknown");
  });
  test("confirm: only a stored confirmation, for this leg and env", async () => {
    expect((await legLive(leg("confirm"), deps().d)).state).toBe("not_live");
    const r = await legLive(leg("confirm"), deps({ confirmation: (id, e) => (id === 1 && e === "prod" ? { by: "op", ref: "tap1", at: 7 } : undefined) }).d);
    expect(r).toMatchObject({ state: "live", by: "op", ref: "tap1", at: 7 });
  });
});

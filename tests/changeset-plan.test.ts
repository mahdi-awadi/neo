import { describe, expect, test } from "bun:test";
import { DEFAULT_CHANGESETS_CFG } from "../src/engine/changeset-cfg";
import { legOrder, planChangeset, unordered, type CreateRequest, type PlanCtx } from "../src/engine/changeset-plan";

const TASK = "x".repeat(50);
const API = { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } as const;
const checks = [{ side: "provider" as const }, { side: "consumer" as const }];

function ctx(over: Partial<PlanCtx> & { repos?: Record<string, string>; real?: Record<string, string> } = {}): PlanCtx {
  const repos = over.repos ?? {};
  const real = over.real ?? {};
  return {
    graph: {
      entry: (p) => ({ hash: `h-${p}`, entry: { provides: p === "shop" ? [API] : [] } }),
      projects: () => ["shop", "shop-web", "shop-app"],
      providerOf: (a) => (a === "shop-api" ? { project: "shop", api: API } : undefined),
      consumersOf: (a) => (a === "shop-api" ? ["shop-app", "shop-web"] : []),
    },
    registry: { targets: () => [{ env: "prod" }, { env: "dev" }] },
    cfg: { ...DEFAULT_CHANGESETS_CFG, enabled: true },
    resolve: (p) => ({ folder: `/w/${p}`, repo: repos[p] ?? `/w/${p}/.git` }),
    policy: (f) => ({ hash: `p-${f}`, contract: checks }),
    realPath: (f, rel) => real[`${f}/${rel}`],
    openOn: () => [],
    acceptance: () => ({ ok: true, items: [] }),
    ...over,
  };
}
const leg = (project: string, role: "provider" | "expand" | "consumer" | "contract", extra = {}) => ({ project, role, task: TASK, ...extra });
const breaking = (extra: Partial<CreateRequest> = {}): CreateRequest => ({
  title: "rename price", kind: "breaking", apis: ["shop-api"],
  legs: [leg("shop", "contract"), leg("shop-web", "consumer"), leg("shop", "expand"), leg("shop-app", "consumer")], ...extra,
});
const additive = (extra: Partial<CreateRequest> = {}): CreateRequest => ({
  title: "add field", kind: "additive", apis: ["shop-api"],
  legs: [leg("shop-web", "consumer"), leg("shop", "provider")], ...extra,
});
const problems = (r: ReturnType<typeof planChangeset>): string => (r.ok ? "" : r.problems.join(" | "));

describe("6.2.2 the order comes from the roles", () => {
  test("breaking: expand, consumers, contract in any request order", () => {
    const r = planChangeset(breaking(), ctx());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.legs.map((l) => [l.key, l.seq, l.after])).toEqual([
      ["expand", 1, []], ["consumer:shop-app", 2, ["expand"]], ["consumer:shop-web", 2, ["expand"]],
      ["contract", 3, ["consumer:shop-app", "consumer:shop-web"]],
    ]);
    expect(r.plan.envs).toEqual(["dev", "prod"]);
    expect(r.plan.catalog).toEqual({ shop: "h-shop", "shop-app": "h-shop-app", "shop-web": "h-shop-web" });
    expect(r.plan.policies["shop-web"]).toBe("p-/w/shop-web");
  });
  test("additive: provider then consumers; leg input order does not change the hash", () => {
    const a = planChangeset(additive(), ctx());
    const b = planChangeset(additive({ legs: [...additive().legs].reverse() }), ctx());
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.plan.legs.map((l) => [l.key, l.seq])).toEqual([["provider", 1], ["consumer:shop-web", 2]]);
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  test("a changed catalogue hash changes the plan hash", () => {
    const a = planChangeset(additive(), ctx());
    const c2 = ctx(); const g = c2.graph;
    c2.graph = { ...g, entry: (p) => ({ hash: p === "shop-web" ? "other" : `h-${p}`, entry: { provides: p === "shop" ? [API] : [] } }) };
    const b = planChangeset(additive(), c2);
    expect(a.ok && b.ok && a.hash !== b.hash).toBe(true);
  });
  test("legOrder and unordered", () => {
    const o = legOrder([{ key: "expand", role: "expand" }, { key: "consumer:a", role: "consumer" }, { key: "consumer:b", role: "consumer" }, { key: "contract", role: "contract" }]);
    expect(o.get("contract")).toEqual({ seq: 3, after: ["consumer:a", "consumer:b"] });
    const legs = [...o].map(([key, v]) => ({ key, ...v }));
    expect(unordered("consumer:a", "consumer:b", { legs })).toBe(true);
    expect(unordered("expand", "contract", { legs })).toBe(false);
    expect(unordered("expand", "expand", { legs })).toBe(false);
  });
});

describe("6.2.1 each refusal is a plain reason", () => {
  test("tool off", () => expect(problems(planChangeset(additive(), ctx({ cfg: DEFAULT_CHANGESETS_CFG })))).toContain("switched off"));
  test("breaking without expand, and provider-first, are refused", () => {
    const noExpand = breaking({ legs: [leg("shop", "contract"), leg("shop-web", "consumer"), leg("shop-app", "consumer")] });
    expect(problems(planChangeset(noExpand, ctx()))).toContain("needs an expand leg first");
    const pf = breaking({ legs: [leg("shop", "provider"), leg("shop", "contract"), leg("shop-web", "consumer"), leg("shop-app", "consumer")] });
    expect(problems(planChangeset(pf, ctx()))).toContain("needs an expand leg first");
  });
  test("additive with expand or contract", () => {
    const r = additive({ legs: [...additive().legs, leg("shop", "contract")] });
    expect(problems(planChangeset(r, ctx()))).toContain("no expand or contract leg");
  });
  test("breaking must cover every consumer, named", () => {
    const r = breaking({ legs: [leg("shop", "expand"), leg("shop", "contract"), leg("shop-web", "consumer")] });
    expect(problems(planChangeset(r, ctx()))).toContain("add a consumer leg for shop-app: it consumes shop-api");
  });
  test("unknown API lists the known ones", () => {
    const p = problems(planChangeset(additive({ apis: ["nope"] }), ctx()));
    expect(p).toContain("unknown or ambiguous API nope");
    expect(p).toContain("shop-api");
  });
  test("a consumer that does not consume, and a duplicate consumer", () => {
    const r = additive({ legs: [leg("shop", "provider"), leg("other", "consumer"), leg("shop-web", "consumer"), leg("shop-web", "consumer")] });
    const p = problems(planChangeset(r, ctx()));
    expect(p).toContain("other does not consume shop-api");
    expect(p).toContain("shop-web has more than one consumer leg");
  });
  test("no repository, no policy", () => {
    expect(problems(planChangeset(additive(), ctx({ resolve: (p) => (p === "shop" ? undefined : { folder: `/w/${p}`, repo: p }) })))).toContain("shop is not a git repository");
    expect(problems(planChangeset(additive(), ctx({ policy: () => undefined })))).toContain("no accepted verification policy");
  });
  test("missing provider-side and consumer-side contract checks; an apis filter that misses", () => {
    const noProv = ctx({ policy: (f) => ({ hash: "p", contract: f.endsWith("/shop") ? [{ side: "consumer" }] : checks }) });
    expect(problems(planChangeset(additive(), noProv))).toContain("no provider-side contract check for shop-api");
    const noCons = ctx({ policy: (f) => ({ hash: "p", contract: f.endsWith("/shop-web") ? [{ side: "consumer", apis: ["other"] }] : checks }) });
    expect(problems(planChangeset(additive(), noCons))).toContain("shop-web has no consumer-side contract check for shop-api");
  });
  test("investigate and docs work kinds", () => {
    for (const k of ["investigate", "docs"] as const) {
      const r = additive({ legs: [leg("shop", "provider", { workKind: k }), leg("shop-web", "consumer")] });
      expect(problems(planChangeset(r, ctx()))).toContain("must be able to change code");
    }
  });
  test("too many legs, short legs, long task", () => {
    expect(problems(planChangeset(additive({ legs: [leg("shop", "provider")] }), ctx()))).toContain("at least 2 legs");
    const many = additive({ legs: Array.from({ length: 13 }, (_, i) => leg(`p${i}`, "consumer")) });
    expect(problems(planChangeset(many, ctx()))).toContain("at most 12 legs");
    const long = additive({ legs: [leg("shop", "provider", { task: "y".repeat(9000) }), leg("shop-web", "consumer")] });
    expect(problems(planChangeset(long, ctx()))).toContain("must be 1 to 8000 characters");
  });
  test("a bad acceptance item", () => {
    const c = ctx({ acceptance: () => ({ ok: false, problems: ["unknown program"] }) });
    const r = additive({ legs: [leg("shop", "provider", { acceptance: [{}] }), leg("shop-web", "consumer")] });
    expect(problems(planChangeset(r, c))).toContain("acceptance for shop: unknown program");
  });
  test("a second open change-set when either is breaking; two additive run side by side", () => {
    const open = (kind: "additive" | "breaking", state: "running" | "proposed") => ctx({ openOn: () => [{ id: 7, kind, state, planHash: "z", provider: "shop" }] });
    expect(problems(planChangeset(additive(), open("breaking", "running")))).toContain("cs-7 is already open");
    expect(problems(planChangeset(breaking(), open("additive", "running")))).toContain("cs-7 is already open");
    expect(planChangeset(additive(), open("additive", "running")).ok).toBe(true);
  });
  test("a customer-style hostile touches path is refused; envs rules", () => {
    const r = additive({ legs: [leg("shop", "provider", { touches: ["../../etc/passwd"] }), leg("shop-web", "consumer")] });
    expect(problems(planChangeset(r, ctx()))).toContain("must be relative");
    expect(problems(planChangeset(additive({ envs: ["prod", "prod"] }), ctx()))).toContain("unique");
    const ok = planChangeset(additive({ envs: ["prod", "dev"] }), ctx());
    expect(ok.ok && ok.plan.envs).toEqual(["dev", "prod"]);
    const none = planChangeset(additive(), ctx({ registry: { targets: () => [] } }));
    expect(none.ok && none.plan.envs).toEqual(["prod"]);
  });
  test("all problems are listed in one reply", () => {
    const r = planChangeset(additive({ apis: ["shop-api"], legs: [leg("shop", "provider", { workKind: "docs" }), leg("other", "consumer")] }), ctx());
    expect(!r.ok && r.problems.length).toBeGreaterThan(1);
  });
});

describe("open proposals (step 12)", () => {
  test("the same plan returns the open one; a different one supersedes the proposed", () => {
    const first = planChangeset(additive(), ctx());
    if (!first.ok) throw new Error("setup");
    const same = planChangeset(additive(), ctx({ openOn: () => [{ id: 3, kind: "additive", state: "proposed", planHash: first.hash, provider: "shop" }] }));
    expect(same.ok && same.existing).toBe(3);
    const diff = planChangeset(additive(), ctx({ openOn: () => [{ id: 4, kind: "additive", state: "proposed", planHash: "old", provider: "shop" }] }));
    expect(diff.ok && diff.supersedes).toEqual([4]);
    expect(diff.ok && diff.existing).toBeUndefined();
  });
});

describe("6.5 impossible splits", () => {
  test("6.5.1 two consumers in one repository are refused, naming both; expand and contract in one repo are fine", () => {
    const c = ctx({ repos: { "shop-web": "/w/mono/.git", "shop-app": "/w/mono/.git" } });
    const p = problems(planChangeset(breaking(), c));
    expect(p).toContain("shop-app and shop-web are in one repository");
    expect(planChangeset(breaking(), ctx()).ok).toBe(true);
    const sameAsProvider = ctx({ repos: { shop: "/w/mono/.git", "shop-web": "/w/mono/.git" } });
    expect(problems(planChangeset(additive(), sameAsProvider))).toBe("");
  });
  test("6.5.2 touches that resolve to one real file are refused, naming the file", () => {
    const c = ctx({ real: { "/w/shop-web/lib/a.ts": "/real/shared.ts", "/w/shop-app/link.ts": "/real/shared.ts" } });
    const r = breaking({ legs: [leg("shop", "expand"), leg("shop", "contract"), leg("shop-web", "consumer", { touches: ["lib/a.ts"] }),
      leg("shop-app", "consumer", { touches: ["link.ts"] })] });
    expect(problems(planChangeset(r, c))).toContain("both change /real/shared.ts");
  });
  test("6.5.2 a glob that matches the other leg's literal path is refused; ordered legs may share", () => {
    const g = breaking({ legs: [leg("shop", "expand"), leg("shop", "contract"), leg("shop-web", "consumer", { touches: ["src/**/*.ts"] }),
      leg("shop-app", "consumer", { touches: ["src/api/client.ts"] })] });
    expect(problems(planChangeset(g, ctx()))).toContain("both change src/api/client.ts");
    const c = ctx({ real: { "/w/shop/api.ts": "/real/api.ts" } });
    const ordered = breaking({ legs: [leg("shop", "expand", { touches: ["api.ts"] }), leg("shop", "contract", { touches: ["api.ts"] }),
      leg("shop-web", "consumer"), leg("shop-app", "consumer")] });
    expect(planChangeset(ordered, c).ok).toBe(true);
  });
});

import { describe, expect, test } from "bun:test";
import type { CatalogEntry } from "../src/engine/catalog";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import { createProjectRegistry } from "../src/engine/project-registry";

const api = (name: string) => ({ name, type: "openapi" as const, lifecycle: "production" as const, contract: `${name}.yaml` });
function cat(name: string, o: { provides?: string[]; consumes?: string[]; dep?: string[]; res?: string[]; entryName?: string } = {}): AcceptedCatalog {
  const entry: CatalogEntry = {
    v: 1, name: o.entryName ?? name, type: "service", lifecycle: "production",
    provides: (o.provides ?? []).map(api), consumes: o.consumes ?? [],
    dependsOn: [...(o.dep ?? []).map((n) => ({ kind: "component" as const, name: n })), ...(o.res ?? []).map((n) => ({ kind: "resource" as const, name: n }))],
  };
  return { project: name, folder: `/w/${name}`, hash: `h-${name}`, entry, acceptedAt: 1 };
}
const exists = (names: string[]) => ({ projectExists: (n: string) => names.includes(n) });

// shop-api provides shop-api; web and app consume it; web also uses cdn; app depends on auth; auth provides auth-api; admin consumes auth-api
const six = [
  cat("shop-api", { provides: ["shop"], dep: ["db-lib"] }), cat("shop-web", { consumes: ["shop"], dep: ["cdn"] }),
  cat("shop-app", { consumes: ["shop"], dep: ["auth"] }), cat("auth", { provides: ["auth-api"] }),
  cat("admin", { consumes: ["auth-api"], res: ["queue:x"] }), cat("cdn"),
];

describe("buildGraph (AC 6.1.6)", () => {
  const g = buildGraph(six, exists(["db-lib"]));
  test("providers, consumers, projects sorted", () => {
    expect(g.providerOf("shop")?.project).toBe("shop-api");
    expect(g.consumersOf("shop")).toEqual(["shop-app", "shop-web"]);
    expect(g.projects()).toEqual(["admin", "auth", "cdn", "shop-api", "shop-app", "shop-web"]);
    expect(g.entry("auth")?.hash).toBe("h-auth");
  });
  test("dependencies by depth", () => {
    expect(g.dependencies("shop-app", 1)).toEqual(["auth", "shop-api"]);
    expect(g.dependencies("admin", 1)).toEqual(["auth"]);
    expect(g.dependencies("shop-web", 0)).toEqual([]);
    expect(g.dependencies("shop-web", 5)).toEqual(["cdn", "shop-api"]);
  });
  test("blast radius", () => {
    expect(g.blastRadius("shop-api")).toEqual({ project: "shop-api", direct: ["shop-app", "shop-web"], transitive: [], viaApi: { shop: ["shop-app", "shop-web"] } });
    const b = buildGraph(six, exists([])).blastRadius("auth");
    expect(b.direct).toEqual(["admin", "shop-app"]);
    expect(buildGraph(six, exists([])).blastRadius("cdn").direct).toEqual(["shop-web"]);
  });
  test("transitive", () => {
    const t = buildGraph([cat("a", { provides: ["x"] }), cat("b", { consumes: ["x"], provides: ["y"] }), cat("c", { consumes: ["y"] })], exists([]));
    expect(t.blastRadius("a")).toMatchObject({ direct: ["b"], transitive: ["c"] });
  });
  test("resource refs make no edge; an existing folder without entry is not dangling", () => {
    expect(g.problems()).toEqual([]);
    expect(g.dependencies("admin", 3)).toEqual(["auth"]);
  });
  test("dangling component and api", () => {
    const d = buildGraph([cat("p", { dep: ["ghost"], consumes: ["nope"] })], exists([]));
    expect(d.problems()).toEqual([{ kind: "dangling", project: "p", ref: "component:ghost" }, { kind: "dangling", project: "p", ref: "api:nope" }]);
  });
  test("two providers: no provider and one conflict", () => {
    const d = buildGraph([cat("a", { provides: ["x"] }), cat("b", { provides: ["x"] }), cat("c", { consumes: ["x"] })], exists([]));
    expect(d.providerOf("x")).toBeUndefined();
    expect(d.problems().filter((p) => p.kind === "conflict")).toEqual([{ kind: "conflict", what: "api", name: "x", projects: ["a", "b"] }]);
  });
  test("two entries with one name: conflict, neither counts", () => {
    const d = buildGraph([cat("a", { entryName: "same", provides: ["x"] }), cat("b", { entryName: "same" })], exists([]));
    expect(d.problems()).toEqual([{ kind: "conflict", what: "name", name: "same", projects: ["a", "b"] }]);
    expect(d.projects()).toEqual([]);
    expect(d.providerOf("x")).toBeUndefined();
  });
  test("a three-project cycle: one cycle, reads terminate", () => {
    const d = buildGraph([cat("c", { dep: ["a"] }), cat("a", { dep: ["b"] }), cat("b", { dep: ["c"] })], exists([]));
    expect(d.problems()).toEqual([{ kind: "cycle", path: ["a", "b", "c", "a"] }]);
    expect(d.dependencies("a", 99)).toEqual(["b", "c"]);
    expect(d.blastRadius("a")).toMatchObject({ direct: ["c"], transitive: ["b"] });
  });
  test("stamp changes with the accepted set; results are frozen", () => {
    expect(buildGraph(six, exists([])).stamp()).toBe(buildGraph([...six].reverse(), exists([])).stamp());
    expect(buildGraph(six.slice(1), exists([])).stamp()).not.toBe(g.stamp());
    expect(Object.isFrozen(g.projects())).toBe(true);
    expect(Object.isFrozen(g.blastRadius("shop-api"))).toBe(true);
  });
});

describe("registry.graph()", () => {
  const base = { hosts: {}, projects: {} } as never;
  test("without catalogs: empty graph", () => {
    const r = createProjectRegistry(base, { workRoot: "/nonexistent", isSecretPath: () => false });
    expect(r.graph().projects()).toEqual([]);
  });
  test("rebuilds only when the accepted set changes", () => {
    let set = six.slice(0, 2); let reads = 0;
    const r = createProjectRegistry(base, { workRoot: "/nonexistent", isSecretPath: () => false, catalogs: () => { reads++; return set; }, projectExists: () => true });
    const a = r.graph();
    expect(r.graph()).toBe(a);
    set = six;
    const b = r.graph();
    expect(b).not.toBe(a);
    expect(b.projects().length).toBe(6);
    expect(reads).toBe(3);
    expect(Object.isFrozen(r)).toBe(true);
  });
  test("a throwing reader gives the empty graph", () => {
    const r = createProjectRegistry(base, { workRoot: "/nonexistent", isSecretPath: () => false, catalogs: () => { throw new Error("db"); } });
    expect(r.graph().projects()).toEqual([]);
  });
});

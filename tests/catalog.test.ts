import { describe, expect, test } from "bun:test";
import { catalogDiff, catalogHash, parseCatalog, type CatalogEntry, type CatalogLimits } from "../src/engine/catalog";

const LIM: CatalogLimits = { maxBytes: 65_536, maxNodes: 5000, maxDepth: 20, maxApis: 20, maxRefs: 100 };
const COMP = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop
  description: Shop backend
spec:
  type: service
  lifecycle: production
  owner: neo
  system: shop
  providesApis: [shop-api]
  consumesApis: [api:authkit-api, "api:default/pay-api"]
  dependsOn: [component:authkit, "resource:default/shared-postgres", component:authkit]
`;
const API = `---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: shop-api
spec:
  type: openapi
  lifecycle: production
  owner: neo
  definition:
    $text: ./api/openapi.yaml
`;
const ok = (t: string, p = "shop", l = LIM) => parseCatalog(t, p, l);
const err = (t: string, p = "shop", l = LIM) => {
  const r = ok(t, p, l);
  if (r.ok) throw new Error("expected refusal");
  return r.error;
};
const comp = (spec: string) => `kind: Component\nmetadata:\n  name: shop\nspec:\n  type: service\n  lifecycle: production\n${spec}`;

describe("parseCatalog", () => {
  test("a Component alone parses, normalised", () => {
    const r = ok(COMP.replace("  providesApis: [shop-api]\n", ""));
    expect(r.ok && r.entry).toEqual({
      v: 1, name: "shop", type: "service", lifecycle: "production", owner: "neo", system: "shop", description: "Shop backend",
      provides: [], consumes: ["authkit-api", "pay-api"],
      dependsOn: [{ kind: "component", name: "authkit" }, { kind: "resource", name: "shared-postgres" }],
    });
  });
  test("a Component with an API document", () => {
    const r = ok(COMP + API);
    expect(r.ok && r.entry.provides).toEqual([{ name: "shop-api", type: "openapi", lifecycle: "production", owner: "neo", contract: "api/openapi.yaml" }]);
    expect(r.ok && r.hash).toMatch(/^[0-9a-f]{64}$/);
  });
  test("each rule refuses with one reason", () => {
    expect(err(COMP + API, "other")).toContain("must equal the project folder name");
    expect(err(COMP + "---\n" + COMP)).toContain("more than one Component");
    expect(err(COMP + API.replace("name: shop-api", "name: x-api"))).toContain("not listed in providesApis");
    expect(err(COMP)).toContain("no API document");
    for (const bad of ["/etc/passwd", "../../etc/passwd", "a/../../b", "https://example.com/x", "a\\b"]) {
      expect(err(COMP + API.replace("./api/openapi.yaml", JSON.stringify(bad)))).toContain("definition.$text");
    }
    expect(err(COMP + API.replace("$text: ./api/openapi.yaml", "$text: \"a\\u0000b\""))).toContain("control");
    expect(err(COMP + API.replace(/definition:\n    \$text: .*/, "definition: \"openapi: 3.0.0\""))).toContain("definition must be");
    expect(err(comp("  dependsOn: [authkit]\n"))).toContain("no kind");
    expect(err(comp("  dependsOn: [\"api:x\"]\n"))).toContain("use consumesApis");
    expect(err(comp("  consumesApis: [\"api:other/x\"]\n"))).toContain("another namespace");
    expect(err(comp("  consumesApis: [\"component:x\"]\n"))).toContain("another namespace");
    expect(err(COMP.replace("consumesApis: [api:authkit-api,", "consumesApis: [shop-api,") + API)).toContain("provides");
  });
  test("type, lifecycle, name, apiVersion and text fields are checked", () => {
    expect(err(comp("").replace("service", "robot"))).toContain("spec.type");
    expect(err(comp("").replace("production", "live"))).toContain("spec.lifecycle");
    expect(err(comp("").replace("name: shop", "name: Shop"))).toContain("not a valid name");
    expect(err(comp("").replace("name: shop", "name: \"sh\\nop\""))).toContain("not a valid name");
    expect(err("apiVersion: v1\n" + comp(""))).toContain("backstage.io/");
    expect(err(comp("  owner: " + "x".repeat(201) + "\n"))).toContain("longer than");
    expect(err("kind: API\n")).toContain("no Component");
    expect(err("")).toContain("no Component");
    expect(err("a: [")).toContain("not valid YAML");
    expect(err("- 1\n- 2\n")).toContain("mapping");
  });
  test("limits: bytes, nodes (alias bomb), depth, apis, refs", () => {
    expect(err(COMP + "#" + "x".repeat(70_000))).toContain("larger than");
    const bomb = ["a: &a [x, x, x, x, x, x, x, x, x, x]", ...Array.from({ length: 6 }, (_, i) =>
      `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(10).fill("*" + String.fromCharCode(97 + i)).join(", ")}]`)].join("\n");
    expect(err(bomb + "\n" + COMP)).toContain("nodes");
    expect(err("[".repeat(1000) + "]".repeat(1000))).toBeTruthy();
    expect(err(comp("  x: " + "[".repeat(30) + "]".repeat(30) + "\n"))).toContain("nested deeper");
    const many = Array.from({ length: 3 }, (_, i) => `a${i}`).join(", ");
    expect(err(comp(`  consumesApis: [${many}]\n`), "shop", { ...LIM, maxRefs: 2 })).toContain("refs");
    expect(err(COMP + API, "shop", { ...LIM, maxApis: 0 })).toContain("APIs");
    expect(ok(COMP + API).ok).toBe(true);
  });
  test("unknown fields pass silently; ignored fields warn once each", () => {
    const r = ok(comp("  weird: 1\n") + "");
    expect(r.ok && r.warnings).toEqual([]);
    const t = `kind: Component\nenvironments: [prod]\nmetadata:\n  name: shop\n  hosts: x\nspec:\n  type: service\n  lifecycle: production\n  deploy: {a: 1}\n  deployOwner: me\n  migrations: m\n`;
    const w = ok(t);
    expect(w.ok && w.warnings.length).toBe(5);
    const plain = ok(comp(""));
    expect(w.ok && plain.ok && w.hash === plain.hash).toBe(true);
  });
  test("never throws on non-text", () => {
    expect(parseCatalog(undefined as unknown as string, "shop", LIM).ok).toBe(false);
  });
});

describe("catalogHash and catalogDiff", () => {
  const a = (ok(COMP + API) as { ok: true; entry: CatalogEntry }).entry;
  test("hash ignores key order and changes with every field", () => {
    const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(a).reverse()))) as CatalogEntry;
    expect(catalogHash(shuffled)).toBe(catalogHash(a));
    const variants: CatalogEntry[] = [
      { ...a, name: "x" }, { ...a, type: "app" }, { ...a, lifecycle: "deprecated" }, { ...a, owner: "o" }, { ...a, system: "s" },
      { ...a, description: "d" }, { ...a, consumes: [...a.consumes, "z"] }, { ...a, dependsOn: [] },
      { ...a, provides: [{ ...a.provides[0]!, contract: "other.yaml" }] },
    ];
    const hashes = new Set([catalogHash(a), ...variants.map(catalogHash)]);
    expect(hashes.size).toBe(variants.length + 1);
  });
  test("diff lists additions and removals in a stable order", () => {
    const b: CatalogEntry = { ...a, lifecycle: "deprecated", consumes: ["authkit-api", "new-api"], dependsOn: [{ kind: "resource", name: "shared-postgres" }], provides: [] };
    expect(catalogDiff(a, a)).toEqual([]);
    const lines = catalogDiff(a, b);
    expect(lines[0]).toBe("~ lifecycle: production -> deprecated");
    expect(lines).toContain("- consumes pay-api");
    expect(lines).toContain("+ consumes new-api");
    expect(lines).toContain("- depends on component:authkit");
    expect(catalogDiff(a, b)).toEqual(lines);
    expect(catalogDiff(undefined, a)[0]).toBe("+ component shop (service, production)");
  });
});

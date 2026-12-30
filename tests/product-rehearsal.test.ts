// N24. Offline planning only, using the registry's accepted catalogue and synthetic targets.
import { expect, test } from "bun:test";
import { ENVIRONMENTS } from "../src/engine/deploy-types";
import { productImpact, productReview, productTarget } from "../tools/rehearsal/product";
import { shopFixture, writeProof } from "./helpers/shop-rehearsal";

test("shop contract impact uses the named API only and shows the versions each client reads", () => {
  const { registry, product } = shopFixture();
  const diff = productImpact(registry, product, "shop-api", "2");
  expect(diff).toEqual({
    provider: "shop", api: "shop-api", version: "2",
    consumers: [
      { project: "shop-android", from: "1" }, { project: "shop-ios", from: "1" }, { project: "shop-web", from: "1" },
    ],
  });
  expect(productImpact(registry, product, "receipts", "2")?.consumers.map(x => x.project)).toEqual(["shop-web"]);
  expect(productImpact(registry, product, "unknown", "2")).toBeUndefined();
  const permissions = ENVIRONMENTS.flatMap(env => ENVIRONMENTS.map(actor => ({
    env, actor, allowed: !!productTarget(registry, product, "shop", `shop-${actor}`, env, productReview(registry, product)),
  })));
  for (const row of permissions) expect(row.allowed).toBe(row.actor === row.env);
  writeProof("product", { product, diff, permissions });
});

test("default is dev even when the primary target is production. Sensitive mappings require exact review", () => {
  const { registry, product } = shopFixture();
  expect(registry.primaryEnv("shop")).toBe("prod");
  expect(productTarget(registry, product, "shop", "shop-dev")).toMatchObject({ env: "dev", data: "shop-dev-db" });
  expect(productTarget(registry, product, "shop", "shop-prod", "prod")).toBeUndefined();
  expect(productTarget(registry, product, "shop", "shop-web-dev")).toBeUndefined();
  expect(productTarget(registry, product, "unknown", "shop-dev")).toBeUndefined();
  const review = productReview(registry, product);
  product.repositories[0]!.targets.prod!.data = "other";
  expect(productTarget(registry, product, "shop", "shop-prod", "prod", review)).toBeUndefined();
});

test("do not broaden impact when an operator mapping adds an unknown API or loses its version", () => {
  const { registry, product } = shopFixture();
  const web = product.repositories.find(r => r.project === "shop-web")!;
  web.dependencies.surprise = "1";
  expect(productImpact(registry, product, "shop-api", "2")).toBeUndefined();
  delete web.dependencies.surprise;
  delete web.dependencies.receipts;
  expect(productImpact(registry, product, "receipts", "2")).toBeUndefined();
});

for (const problem of ["cycle", "ambiguous", "missing", "sharedIdentity", "sharedData", "unmapped"] as const) {
  test(`rejects ${problem} even with a matching review`, () => {
    const { registry, product } = shopFixture(problem);
    expect(productImpact(registry, product, "shop-api", "2")).toBeUndefined();
    expect(productTarget(registry, product, "shop", "shop-prod", "prod", productReview(registry, product))).toBeUndefined();
  });
}

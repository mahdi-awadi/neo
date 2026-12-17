import test from "node:test";
import { strict as assert } from "node:assert";
import en from "../src/locales/en/mobile.json" with { type: "json" };
import ar from "../src/locales/ar/mobile.json" with { type: "json" };
import config from "../app.json" with { type: "json" };

function structure(value: unknown): unknown {
  if (typeof value === "string") {
    assert(value.trim());
    return value.match(/{{\w+}}/g)?.sort() ?? [];
  }
  return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, structure(v)]));
}

test("both locales have matching keys and interpolation variables", () => {
  assert.deepEqual(structure(ar), structure(en));
});

test("no push or background task entitlements, and no release application identifiers", () => {
  assert.equal(config.expo.scheme, "neo-companion");
  assert(!JSON.stringify(config).match(/notifications|remote-notification|push-notifications/i));
  assert.equal(config.expo.ios.bundleIdentifier, "dev.neo.companion");
  assert.equal(config.expo.android.package, "dev.neo.companion");
  assert.equal(config.expo.updates.enabled, false);
  assert.equal(config.expo.android.allowBackup, false);
});

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import test from "node:test";
import en from "../src/locales/en/native.json" with { type: "json" };
import ar from "../src/locales/ar/native.json" with { type: "json" };

// Run the pinned Expo config plugins together. A valid app.json can still
// generate unsafe native settings when one plugin overwrites another.
const generated = JSON.parse(execFileSync(process.execPath, [
  "node_modules/expo/bin/cli", "config", "--type", "introspect", "--json",
], {
  cwd: dirname(import.meta.dirname), timeout: 45_000, encoding: "utf8",
  env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: process.env.HOME, CI: "1", EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1", EXPO_NO_DOTENV: "1" },
}));
const { ios, android } = generated._internal.modResults;

test("native iOS settings retain the Face ID purpose and transport protection", () => {
  assert.equal(ios.infoPlist.NSFaceIDUsageDescription, en.NSFaceIDUsageDescription);
  assert(ar.NSFaceIDUsageDescription.trim());
  assert.deepEqual(ios.infoPlist.CFBundleLocalizations.slice().sort(), ["ar", "en"]);
  assert.equal(ios.infoPlist.NSAppTransportSecurity.NSAllowsArbitraryLoads, false);
  assert.equal(ios.expoPlist.EXUpdatesEnabled, false);
});

test("main Android manifest disables backups and retains secure store exclusions and RTL", () => {
  const settings = android.manifest.manifest.application[0].$;
  assert.equal(settings["android:allowBackup"], "false");
  assert.equal(settings["android:fullBackupContent"], "@xml/secure_store_backup_rules");
  assert.equal(settings["android:dataExtractionRules"], "@xml/secure_store_data_extraction_rules");
  assert.equal(settings["android:supportsRtl"], "true");
  assert.notEqual(settings["android:usesCleartextTraffic"], "true");
});

test("native system UI support is linked for the dark theme on both platforms", () => {
  assert.equal(ios.infoPlist.UIUserInterfaceStyle, "Dark");
  assert.equal(ios.infoPlist.RCTRootViewBackgroundColor, Number("0xff" + generated.backgroundColor.slice(1)));
  const strings: { $: { name: string }; _: string }[] = android.strings.resources.string;
  assert.equal(strings.find(s => s.$.name === "expo_system_ui_user_interface_style")?._, "dark");
});

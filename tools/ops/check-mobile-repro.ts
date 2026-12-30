// Offline integration regression. Compare exact artifacts, including Hermes debug data.
import { deepStrictEqual, notEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { developmentInventory } from "./build-evidence";

const root = mkdtempSync(join(tmpdir(), "neo-exports-"));
try {
  async function build(first: string, second: string) {
    const out = join(root, first);
    execFileSync("sh", ["checks/export.sh", "--platform", first, "--platform", second, "--output-dir", out], {
      cwd: join(import.meta.dir, "../../apps/mobile"), stdio: "inherit",
    });
    const inventory = await developmentInventory(out);
    notEqual(inventory.ios.bundleSha256, inventory.android.bundleSha256);
    return inventory;
  }
  const forward = await build("ios", "android");
  const reverse = await build("android", "ios");
  deepStrictEqual(reverse, forward);
  deepStrictEqual(readFileSync(join(root, "ios/metadata.json")), readFileSync(join(root, "android/metadata.json")));
  console.log(JSON.stringify(forward, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}

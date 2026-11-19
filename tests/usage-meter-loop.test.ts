// P0 T14 (ADR-0113): the usage-meter loop definition validates as a script-only loop, off by default, and its gate
// is the meter's `book` command; the operator page names the knobs and the optional hook.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateLoopInput } from "../src/engine/loop-validate";
import { isScriptOnly, createLoop, matchLoop } from "../src/engine/loops";
import { openLedger } from "../src/engine/ledger";

const root = join(import.meta.dir, "..");
const input = JSON.parse(readFileSync(join(root, "docs/loops/usage-meter.json"), "utf8"));

test("usage-meter.json validates with validateLoopInput as a script-only loop, off by default", () => {
  const r = validateLoopInput(input, { existingNames: [], folderOk: () => true });
  expect("def" in r).toBe(true);
  if (!("def" in r)) return;
  expect(r.def.prompt).toBe("");
  expect(r.def.enabledByDefault).toBe(false);
  expect(r.def.observe).toBe(false);
  expect(input).toMatchObject({ name: "usage-meter", folder: "/home/neo", triggerKind: "interval", intervalMinutes: 60, gateTimeoutMs: 600000 });
  expect(input.gateCommand).toBe("bun --no-env-file tools/usage/meter.ts book");
  const store = openLedger(":memory:");
  const { observe: _o, ...stored } = input; // the CRUD path refuses an explicit observe:false; omission keeps the stored setting
  expect(createLoop(stored, store, undefined, { observeDefault: false }).ok).toBe(true);
  expect(isScriptOnly(matchLoop("usage-meter", store)!)).toBe(true);
});

test("the gate command names a script that exists", () => {
  expect(existsSync(join(root, "tools/usage/meter.ts"))).toBe(true);
});

test("the operator page names the knobs, the hook snippet and its warning, and the fan-out promotion", () => {
  const doc = readFileSync(join(root, "docs/usage-meter.md"), "utf8");
  for (const word of ["usage.plan.read", "usage.alerts.enabled", "spend.paceGuard", "usage.directGuard.enabled", "PreToolUse", "operator's own file", "fanout", "tools/catalogue/install.ts", "meter.ts report"]) expect(doc).toContain(word);
  expect(readFileSync(join(root, "docs/loops.md"), "utf8")).toContain("usage-meter");
});

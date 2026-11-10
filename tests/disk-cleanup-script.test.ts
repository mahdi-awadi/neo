import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import input from "../docs/loops/disk-cleanup-script.example.json";
import { validateLoopInput } from "../src/engine/loop-validate";
import { createLoop, updateLoop, matchLoop, isScriptOnly, listLoops, type LoopDefStore } from "../src/engine/loops";

test("supported update replaces an enabled AI cleanup definition with the script-only gate", () => {
  const definitions = new Map<string, string>();
  const store = {
    listLoopDefs: () => [...definitions].map(([name, json]) => ({ name, json })),
    saveLoopDef: (name: string, json: string) => void definitions.set(name, json),
    deleteLoopDef: (name: string) => void definitions.delete(name),
    isEnabled: () => undefined,
  } as LoopDefStore;
  const old = createLoop({
    name: input.name, summary: "Old AI cleanup", folder: input.folder,
    prompt: "Execute the cleanup tool and report its result", goalKind: "command", goalCommand: "true",
    triggerKind: "interval", intervalMinutes: 60, enabledByDefault: true, maxIterations: 1,
  }, store, undefined, { observeDefault: false });
  expect(old.ok).toBe(true);
  expect(isScriptOnly(matchLoop(input.name, store)!)).toBe(false);
  // CRUD forbids observe:false input; omission preserves the stored setting.
  // The disabled source template is made enabled only in this isolated host-copy fixture.
  const { observe: _observe, ...replacement } = input;
  const updated = updateLoop(input.name, { ...replacement, enabledByDefault: true }, store);
  expect(updated.ok).toBe(true);
  const stored = matchLoop(input.name, store)!;
  expect(stored.prompt).toBe("");
  expect(isScriptOnly(stored)).toBe(true);
  expect(stored.observe).toBe(false);
  expect(stored.trigger).toEqual({ kind: "interval", everyMs: 60 * 60_000 });
  expect(stored.gate).toEqual({ kind: "command", command: ["sh", "-c", input.gateCommand], timeoutMs: 0 });
  const row = listLoops(store).find(loop => loop.name === input.name)!;
  expect(row.enabled).toBe(true);
  expect(row.observe).toBe(false);
  expect(row.scriptOnly).toBe(true);
});

test("cleanup example is disabled and validates as script-only", () => {
  const r = validateLoopInput(input as Parameters<typeof validateLoopInput>[0], { existingNames: [], folderOk: () => true });
  expect("def" in r).toBe(true);
  if (!("def" in r)) return;
  expect(r.def.prompt).toBe("");
  expect(r.def.enabledByDefault).toBe(false);
  // A command gate runs even in observe mode, so do not present observe as a dry-run switch.
  expect(r.def.observe).toBe(false);
});

test("cleanup gate stays quiet when done, runs the tool when needed, and propagates check faults", () => {
  const dir = mkdtempSync(join(tmpdir(), "cleanup-gate-"));
  try {
    const kit = join(dir, ".local/share/neo/disk");
    mkdirSync(kit, { recursive: true });
    for (const code of [0, 1, 2, 127]) {
      writeFileSync(join(kit, "cleanup.ts"), `if (process.argv[2] === "check") process.exit(${code}); console.log("stub cleanup report");`);
      const r = Bun.spawnSync(["sh", "-c", input.gateCommand], { env: { ...process.env, HOME: dir } });
      const out = r.stdout.toString();
      expect(r.exitCode).toBe(code === 1 ? 0 : code);
      if (code === 1) {
        expect(out.split("\n")[0]).toBe(`Full Tier B list: ${kit}/state/candidates.json`);
        expect(out).toContain("stub cleanup report");
      }
      else expect(out).toBe("");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cleanup failure preserves its exit status and diagnostic after the Tier B artifact path", () => {
  const dir = mkdtempSync(join(tmpdir(), "cleanup-gate-failure-"));
  try {
    const kit = join(dir, ".local/share/neo/disk");
    mkdirSync(kit, { recursive: true });
    writeFileSync(join(kit, "cleanup.ts"), `
      if (process.argv[2] === "check") process.exit(1);
      console.error("stub cleanup failed: lock unavailable");
      process.exit(23);
    `);
    const r = Bun.spawnSync(["sh", "-c", input.gateCommand], { env: { ...process.env, HOME: dir } });
    expect(r.exitCode).toBe(23);
    expect(r.stdout.toString().split("\n")[0]).toBe(`Full Tier B list: ${kit}/state/candidates.json`);
    expect(r.stderr.toString()).toContain("stub cleanup failed: lock unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// W7 T6 (ADR-0100, spec §9.1, M.8): Neo memory Phase 2 is retired. Auto-memory is the project memory.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { effectiveLoops } from "../src/engine/loops";
import { BUILTIN_GATES } from "../src/engine/loop-types";
import { FACTS_LINE, handoffPrompt, runHandoff } from "../src/engine/context-policy";
import { wrapUpFollowUp } from "../src/engine/reload";
import { retiredMemoryAlert } from "../src/engine/learn-cfg";
import { HISTORY_SEARCH_DESCRIPTION } from "../src/engine/history/tool-text";
import { QUERY_KINDS } from "../src/engine/history/defaults";
import { loadConfig } from "../src/config";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import type { Order } from "../src/types";

const ROOT = resolve(import.meta.dir, "..");
const REMOVED = ["memory", "memory-tool", "memory-recall", "memory-bootstrap"];

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

test("M.8 the four modules are gone and no source file imports them", () => {
  for (const m of REMOVED) expect(existsSync(join(ROOT, "src/engine", `${m}.ts`))).toBe(false);
  const importer = new RegExp(`from\\s+["'](?:\\.{1,2}/)+(?:src/)?(?:engine/)?(?:${REMOVED.join("|")})["']`);
  const hits = [...sources(join(ROOT, "src")), ...sources(join(ROOT, "tools")), ...sources(join(ROOT, "tests"))]
    .filter((f) => !f.endsWith("memory-retired.test.ts"))
    .filter((f) => importer.test(readFileSync(f, "utf8")));
  expect(hits).toEqual([]);
});

test("M.8 effectiveLoops has no memory-dream and BUILTIN_GATES has no memory-scope", () => {
  expect(effectiveLoops().some((l) => l.name === "memory-dream")).toBe(false);
  expect((BUILTIN_GATES as readonly string[]).includes("memory-scope")).toBe(false);
  expect(effectiveLoops().some((l) => "dreamMemory" in l)).toBe(false);
});

test("M.8 the handoff and the wrap-up carry the facts line, always", async () => {
  expect(FACTS_LINE).toContain("auto-memory notes of this project");
  expect(FACTS_LINE).toContain("never another project's, never a secret");
  expect(FACTS_LINE).toContain("A rule goes to CLAUDE.md or `.claude/rules/` only through the operator.");
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "h1", source: "neo", folder: "/p/gold", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "fat-1");
  let task: string | undefined;
  const fakeRun = async (o: Order) => ((task = o.task), { ok: true, sessionId: "fat-1", summary: "written", costUsd: 0 });
  const cfg = { handoffTimeoutMs: 1000 } as never;
  await runHandoff(s, cfg, { registry, ledger, run: fakeRun as never });
  expect(task).toBe(`${FACTS_LINE}\n\n${handoffPrompt("/p/gold")}`);
  expect(wrapUpFollowUp(90_000)).toStartWith(`${FACTS_LINE}\n\n`);
});

test("M.8 with memory.* set in config.json: the keys are listed, one alert names them, and no memory config is read", () => {
  const d = mkdtempSync(join(tmpdir(), "neo-ret-"));
  writeFileSync(join(d, "config.json"), JSON.stringify({ memory: { scopes: ["company"], dreamMaxAdds: 3 } }));
  const cfg = loadConfig(d);
  expect(cfg.retiredMemoryKeys).toEqual(["memory.scopes", "memory.dreamMaxAdds"]);
  expect("memory" in cfg).toBe(false);
  const text = retiredMemoryAlert(cfg.retiredMemoryKeys!);
  expect(text).toBe("`memory.*` is retired (ADR-0100): auto-memory is the project memory; this setting does nothing. Remove it. Keys: memory.scopes, memory.dreamMaxAdds.");
  expect(retiredMemoryAlert([])).toBeUndefined();
});

test("the history_search kinds hint is built from QUERY_KINDS", () => {
  expect(HISTORY_SEARCH_DESCRIPTION).toContain(QUERY_KINDS.join(", "));
});

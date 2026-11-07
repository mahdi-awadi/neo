// ADR-0094 (IF.12, IF.13): each dispatch carries its instruction-file guard; the governor sees it.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchToProject, CUSTOMER_CHAT, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { DEFAULT_INSTRUCTION_FILES_CFG } from "../src/engine/instruction-files";
import { runOrder, type RunDeps, type RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

function makeDeps(): DispatchDeps {
  return {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    customerSandboxCheck: () => undefined,
  };
}
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function recordingStart() {
  const seen: Array<{ deps: RunDeps }> = [];
  const start = (_order: Order, _h: unknown, deps: RunDeps) => {
    seen.push({ deps });
    const done = new Promise<RunResult>(() => {});
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, close: () => {}, active: () => true, done };
  };
  return { seen, start };
}

async function guardOf(chat: number, opts: { workClass?: "interactive" | "background" }): Promise<RunDeps["instructionFiles"]> {
  const root = mkdtempSync(join(tmpdir(), "neo-if12-"));
  mkdirSync(join(root, "gold"));
  const { seen, start } = recordingStart();
  await dispatchToProject("gold", "do it", makeDeps(), chat, { start: start as never, root, ...opts });
  await settle();
  expect(seen).toHaveLength(1);
  return seen[0]!.deps.instructionFiles;
}

test("IF.12 an interactive dispatch has no guard", async () => {
  expect(await guardOf(SUB_CHAT, { workClass: "interactive" })).toBeNull();
});

test("IF.12 a background dispatch is asked", async () => {
  expect((await guardOf(SUB_CHAT, { workClass: "background" }))?.mode).toBe("ask");
});

test("IF.12 a customer dispatch is denied, even an interactive one", async () => {
  expect((await guardOf(CUSTOMER_CHAT, { workClass: "interactive" }))?.mode).toBe("deny");
});

test("IF.13 the governor sees the guard a run is given: the hook asks for a deny-mode CLAUDE.md write", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-if13-"));
  let hook: ((input: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
  const query = (({ options }: { options: { hooks?: { PreToolUse?: Array<{ hooks: Array<(i: Record<string, unknown>) => Promise<Record<string, unknown>>> }> } } }) => {
    hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
    return (async function* () {
      const out = await hook!({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(folder, "CLAUDE.md"), content: "x" }, tool_use_id: "t1" });
      yield { type: "result", subtype: "success", is_error: false, result: JSON.stringify(out), session_id: "s", total_cost_usd: 0 };
    })();
  }) as never;
  const res = await runOrder(
    { id: "o", source: "neo", folder, task: "t", chatId: 1, createdAt: 0 },
    { onMessage: () => {}, onEscalation: async () => "deny" },
    { query, instructionFiles: { mode: "deny", cfg: DEFAULT_INSTRUCTION_FILES_CFG } },
  );
  expect(res.summary).toContain('"permissionDecision":"ask"');
});

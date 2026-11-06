// ADR-0092 S5: a relative file-tool path starts in the shell's folder — plan watch and the checkpoint steer read it so.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_PLANS_CFG, type PlanDeps, type PostPlan } from "../src/engine/plans";
import { createPlanWatch } from "../src/engine/plan-watch";
import { steerAllows } from "../src/engine/context-checkpoint";
import { neoNotePath } from "../src/engine/context-policy";

test("SF.16 (plan-watch half) a relative plan path written from a shell sub-folder is matched from that folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-sf16-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const plan = "docs/superpowers/plans/bars.md";
  const ledger = openLedger(":memory:");
  const postPlan: PostPlan = async () => ({ chatId: -100, messageId: 1 });
  const deps: PlanDeps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan, editPlan: async () => true };
  const watch = createPlanWatch(deps, () => ({ project: "gold", folder: dir, orderId: "o1", chatId: 42 }), {});
  mkdirSync(join(dir, "ui", "docs/superpowers/plans"), { recursive: true });
  mkdirSync(join(dir, "docs/superpowers/plans"), { recursive: true });
  writeFileSync(join(dir, plan), "# Wallet bars\n### Task 1: table\n- [ ] add the bars migration\n- [ ] charge the wallet\n");
  // From ui/, "../docs/superpowers/plans/bars.md" is the project's plan.
  watch.onToolUse("a", "Write", { file_path: "../docs/superpowers/plans/bars.md" }, join(dir, "ui"));
  watch.onToolResult("a", false);
  expect(watch.paths()).toEqual([plan]);
  // Without the shell folder the same path leaves the project and is no plan.
  const other = createPlanWatch(deps, () => ({ project: "gold", folder: dir, orderId: "o2", chatId: 42 }), {});
  other.onToolUse("c", "Write", { file_path: "../docs/superpowers/plans/bars.md" });
  other.onToolResult("c", false);
  expect(other.paths()).toEqual([]);
});

test("SF.16 (checkpoint half) steerAllows resolves a relative note path from the shell folder", () => {
  const folder = "/home/proj";
  const note = neoNotePath(folder);
  expect(steerAllows(folder, "Write", { file_path: note, content: "n" }, "/home/proj/ui")).toBe(true);
  expect(steerAllows(folder, "Write", { file_path: "HANDOFF.md", content: "n" }, "/home/proj/ui")).toBe(false);
});

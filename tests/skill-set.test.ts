import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOrder } from "../src/engine/session-runner";
import { withProjectSkills } from "../src/engine/skill-set";
import type { Order } from "../src/types";

function projectWithSkills(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "neo-skill-set-"));
  for (const n of names) {
    mkdirSync(join(dir, ".claude", "skills", n), { recursive: true });
    writeFileSync(join(dir, ".claude", "skills", n, "SKILL.md"), `---\nname: ${n}\n---\n`);
  }
  return dir;
}

async function launchedSkills(folder: string, skills?: "all" | string[]): Promise<unknown> {
  let seen: { skills?: unknown } = {};
  const q = (args: { options: { skills?: unknown } }) => {
    seen = args.options;
    return (async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0, session_id: "s" };
    })();
  };
  const order: Order = { id: "o1", source: "neo", folder, task: "t", chatId: 1, createdAt: 1 };
  await runOrder(order, { onMessage: () => {}, onEscalation: async () => "deny" }, { query: q as never, ...(skills ? { skills } : {}) });
  return seen.skills;
}

test("a configured skill list keeps the project's own skills visible", async () => {
  const dir = projectWithSkills(["run-tests", "migrate"]);
  const skills = await launchedSkills(dir, ["superpowers:test-driven-development"]);
  expect(skills).toEqual(["superpowers:test-driven-development", "migrate", "run-tests"]);
});

test("an empty list stays empty (the read-only facade turns skills off)", async () => {
  const dir = projectWithSkills(["run-tests"]);
  expect(await launchedSkills(dir, [])).toEqual([]);
});

test("the default stays every discovered skill", async () => {
  expect(await launchedSkills(projectWithSkills(["run-tests"]))).toBe("all");
});

test("withProjectSkills ignores loose files, de-duplicates and tolerates a missing folder", () => {
  const dir = projectWithSkills(["karpathy-guidelines"]);
  writeFileSync(join(dir, ".claude", "skills", "README.md"), "not a skill");
  expect(withProjectSkills(["karpathy-guidelines"], dir)).toEqual(["karpathy-guidelines"]);
  expect(withProjectSkills(["a"], join(dir, "missing"))).toEqual(["a"]);
  expect(withProjectSkills("all", dir)).toBe("all");
  expect(withProjectSkills(undefined, dir)).toBeUndefined();
});

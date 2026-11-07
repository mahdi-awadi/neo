// Importing instruction-files.ts first must not hit an import cycle (ADR-0094 review). A fresh process is
// needed: inside one `bun test` run another file may already have loaded the cycle in a safe order.
import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("IF.15 instruction-files.ts loads first in a fresh process, without a cycle", async () => {
  const file = resolve(import.meta.dir, "../src/engine/instruction-files.ts");
  const p = Bun.spawnSync([process.execPath, "-e", `import(${JSON.stringify(file)}).then((m) => { if (!m.DEFAULT_INSTRUCTION_FILES_CFG) process.exit(2); })`], { stderr: "pipe" });
  expect(p.stderr.toString()).toBe("");
  expect(p.exitCode).toBe(0);
});

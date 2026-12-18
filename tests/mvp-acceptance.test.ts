import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { phases, phaseResults } from "../tools/mvp-check";

test("the main plan runs local Bun suites in phase order and includes both operator frontends", () => {
  expect([...new Set(phases.map(group => group.ids[0]))]).toEqual(["P0", "P1", "P2", "P3", "Loops", "P3b", "P4"]);
  const files = phases.flatMap(group => {
    expect(group.cmd.slice(0, 5)).toEqual([process.execPath, "--no-env-file", "test", "--timeout", "120000"]);
    const paths = group.cmd.slice(5);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(path).toMatch(/^\.\/tests\/[\w.-]+\.test\.ts$/);
      expect(existsSync(join(import.meta.dir, "..", path))).toBe(true);
    }
    return paths;
  });
  expect(new Set(files).size).toBe(files.length);
  for (const name of ["smoke", "daemon-data", "backup-schedule", "provider-router", "session-runner", "daemon-launch-admission", "telegram-commands", "web", "scheduler", "heartbeat", "gemini-email", "planner-browser"]) {
    expect(files).toContain("./tests/" + name + ".test.ts");
  }
});

test("phase success requires all its groups, including the browser checks", () => {
  const results = new Map(phases.map(group => [group, true]));
  const browser = phases.find(group => group.cmd.includes("./tests/planner-browser.test.ts"))!;
  expect(phaseResults(results).P4).toBe("passed");
  results.delete(browser);
  expect(phaseResults(results).P4).toBe("incomplete");
  results.set(browser, false);
  expect(phaseResults(results).P4).toBe("failed");
  expect(phaseResults(results).P3b).toBe("passed");
});

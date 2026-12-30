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

test("the plan covers database recovery, scheduling, silent commands, history and early browser input", () => {
  const expected = {
    P1: ["sqlite", "migration-ownership", "history-daemon-wiring", "history-cfg", "run-command", "ledger-retention", "ledger-workspace-consumers", "run-heads", "message-routes",
      "git-read", "commit-finish", "size-measure", "size-guard"],
    P2: ["worker-stdin", "watchdog", "consult", "queue-timing", "todo-queue", "todo-lanes", "project-message", "command-timing", "resume-cache", "worker-transition",
      "usage-reader", "transcript-reader", "reload", "reload-when-idle", "session-runner-bg-settle", "dispatch-report", "dispatch-evidence", "dispatch-reload-after-finish",
      "session-status", "liveness", "liveness-wiring", "handoff-failure-loop", "handoff-unchanged-note", "tools-usage", "dispatch-commit-finish", "todo-wait-recheck",
      "queue-main-workspace", "todo-sizes", "handoff-next"],
    P3: ["history-work", "history-search", "history-indexer", "history-provenance", "code-refs", "console-start.e2e", "console-page", "console-timing",
      "console-hardening.e2e", "console-panels.e2e", "console-pins-mobile.e2e", "console-rich-feed", "format", "feed-line", "dashboard-journal"],
    Loops: ["fault-injection", "heartbeat", "disk-guard", "disk-guard-runtime", "memory-health-items", "memory-dir", "attention", "history-attention",
      "instruction-snapshot-safety", "producer-engine", "background-reader", "producer-restart"],
    P4: ["project-view", "needs-you", "workspace", "workspace-journal", "workspace-browser"],
  };
  for (const [phase, names] of Object.entries(expected)) {
    const files = phases.filter(group => group.ids.includes(phase)).flatMap(group => group.cmd.slice(5));
    for (const name of names) expect(files).toContain("./tests/" + name + ".test.ts");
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

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tickets } from "../docs/superpowers/plans/neo-solo-backlog.json";
import { checks, bunPassed, parked, selectChecks, localResults } from "../tools/solo/check";

test("the local plan covers every ticket once and explicitly parks the Go migration", () => {
  expect(parked).toEqual(["N18", "N19", "N20", "N21", "N22"]);
  expect(checks.find(c => c.ids.includes("N28"))?.cmd).toContain("./tests/workspace-journal.test.ts");
  expect([...checks.flatMap(c => c.ids), ...parked].sort()).toEqual(tickets.map(t => t.id));
  for (const check of checks) {
    for (const arg of check.cmd.filter(arg => arg.startsWith("./tests/"))) {
      expect(existsSync(join(import.meta.dir, "..", arg))).toBe(true);
    }
  }
});

test("empty, failed, incomplete and skipped Bun runs cannot pass", () => {
  const clean = " 2 pass\n 0 fail\nRan 2 tests across 2 files.";
  expect(bunPassed(clean, 2)).toBe(true);
  for (const output of ["", "0 pass\n0 fail", clean.replace("0 fail", "1 fail"), "1 skip\n" + clean]) {
    expect(bunPassed(output, 2)).toBe(false);
  }
  expect(bunPassed(clean + "\n" + clean, 2)).toBe(false);
  expect(bunPassed(clean, 3)).toBe(false);
});

test("mobile receipts require every scenario and zero skipped or pending tests", () => {
  const [screens, integration] = checks.filter(check => check.mobile);
  const report = "# pass 26\n# skipped 0\n# todo 0\nTests: 30 passed, 30 total";
  expect(screens!.accept(report)).toBe(true);
  expect(screens!.accept(report.replace("30 total", "31 total"))).toBe(false);
  expect(screens!.accept(report.replace("todo 0", "todo 1"))).toBe(false);
  expect(integration!.accept("approve OK trace\n".repeat(9))).toBe(false);
});

test("repeating one worker's output cannot cover both adapters", () => {
  const workers = checks.find(check => check.cmd.includes("tools/worker-lab/check.sh"))!;
  const duplicate = '{"provider":"claude","case":"success","validated":true}\n'.repeat(4)
    + '{"provider":"claude","refused":[]}\n'.repeat(2);
  expect(workers.accept(duplicate)).toBe(false);
});

test("resuming runs all remaining groups and rejects unknown checkpoints", () => {
  expect(selectChecks([])).toEqual(checks);
  expect(selectChecks(["--from", "N28"])).toEqual(checks.slice(checks.findIndex(c => c.ids.includes("N28"))));
  expect(selectChecks(["--from", "N41"])[1]?.name).toBe("mobile screens and types");
  expect([...selectChecks(["--through", "N27"]), ...selectChecks(["--from", "N28"])]).toEqual(checks);
  expect(selectChecks(["--through", "N41"]).at(-1)?.name).toBe("mobile integration");
  expect(() => selectChecks(["--from", "N18"])).toThrow();
  expect(() => selectChecks(["--from"])).toThrow();
});

test("every named backlog regression is in the fixed local suite", () => {
  const commands = new Set(checks.flatMap(check => check.cmd));
  const required = new Set(tickets.flatMap(ticket => ticket.tests));
  expect([...required].filter(path => !commands.has("./" + path))).toEqual([]);
});

test("every group must pass before its ticket can be reported locally", () => {
  const groups = selectChecks(["--from", "N40"]);
  const results = new Map(groups.map(group => [group, true]));
  results.set(groups[1]!, false);
  expect(localResults(results)).toEqual({
    N40: "failed", N41: "failed", N42: "passed", N43: "passed", N44: "passed",
  });
  results.delete(groups[1]!);
  expect(localResults(results).N40).toBe("incomplete");
  expect(localResults(new Map())).toEqual({});
});

test("failed shared regressions also fail the other tickets that name them", () => {
  const results = new Map(checks.map(check => [check, true]));
  results.set(checks.find(check => check.name === "browser actions")!, false);
  const report = localResults(results);
  expect(report.N07).toBe("failed");
  expect(report.N28).toBe("failed");
  expect(report.N29).toBe("passed");
  expect(Object.keys(report)).toHaveLength(tickets.length - parked.length);
});

test("the tracker accounts for every original ticket and matches the evidence guide", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, "../docs", file), "utf8");
  const progress = JSON.parse(read("superpowers/plans/neo-solo-progress.json"));
  const guide = read("solo-implementation.md");
  expect(Object.keys(progress.states)).toEqual(tickets.map(ticket => ticket.id));
  expect(progress.localAcceptance.parked).toEqual(parked);
  expect(progress.localAcceptance.activeTickets).toBe(tickets.length - parked.length);
  for (const ticket of tickets) {
    const { status, note } = progress.states[ticket.id];
    expect(status.trim()).not.toBe("");
    expect(note.trim()).not.toBe("");
    if (ticket.id >= "N13") {
      expect(guide.includes("| " + ticket.id + " · " + ticket.title + " | " + status + " | " + note + " |")).toBe(true);
    }
  }
});

test("the Solo run includes the opt-in email firewall, inbox review, dashboards and planner", () => {
  const commands = new Set(checks.flatMap(check => check.cmd));
  for (const name of ["gemini-email", "card-actions-kinds", "console-compose", "inbox-actions", "dashboard",
    "project-dashboard", "planner", "planner-browser"]) {
    expect(commands.has("./tests/" + name + ".test.ts")).toBe(true);
  }
});

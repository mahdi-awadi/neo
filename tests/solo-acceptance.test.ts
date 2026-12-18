import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tickets } from "../docs/superpowers/plans/neo-solo-backlog.json";
import { checks, bunPassed, parked, selectChecks } from "../tools/solo/check";

test("the local plan covers every ticket once and explicitly parks the Go migration", () => {
  expect(parked).toEqual(["N18", "N19", "N20", "N21", "N22"]);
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

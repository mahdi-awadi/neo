// ADR-0167: the /proc reader's CPU counter. Read-only, on this test's own process.
import { test, expect } from "bun:test";
import { realProcFs } from "../src/engine/proc-tree";

test("cpuTicks reads the process's own and reaped-child CPU time, and only grows", () => {
  const before = realProcFs.cpuTicks!(process.pid)!;
  const until = Date.now() + 120;
  while (Date.now() < until) Math.sqrt(Math.random());
  const after = realProcFs.cpuTicks!(process.pid)!;
  expect(before).toBeGreaterThanOrEqual(0);
  expect(after).toBeGreaterThan(before);
});

test("cpuTicks of a process that is gone is undefined", () => {
  expect(realProcFs.cpuTicks!(2_147_483_000)).toBeUndefined();
});

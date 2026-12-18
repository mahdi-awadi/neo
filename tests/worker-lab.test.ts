import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { boundedWorker, expectedTrace } from "../tools/worker-lab/audit";

test("worker isolation checks the applied cgroup limits and refuses missing or unlimited controls", () => {
  const limits = { cpu: "100000 100000\n", memory: "268435456\n", pids: "64\n" };
  expect(boundedWorker(limits)).toBe(true);
  for (const patch of [{cpu:"max 100000"}, {cpu:"200000 100000"}, {cpu:"0 0"}, {cpu:"1 1 1"},
    {memory:"max"}, {memory:"268435457"}, {pids:"65"}, {pids:""}, {pids:"0"}]) {
    expect(boundedWorker({...limits,...patch})).toBe(false);
  }
});

test("a valid trace must still match the requested adapter, case and read-only grant", () => {
  const trace = readFileSync(join(import.meta.dir,"../tools/scheduler-lab/fixtures/success.ndjson"),"utf8");
  const valid = trace.replace('"read","test"', '"read"').replace('"capability":"test"', '"capability":"read"');
  expect(expectedTrace(valid,"claude","success")).toBe(true);
  expect(expectedTrace(valid,"codex","success")).toBe(false);
  expect(expectedTrace(valid,"claude","cancel")).toBe(false);
  expect(expectedTrace(trace,"claude","success")).toBe(false);
  expect(expectedTrace(valid.replaceAll("P01","P02"),"claude","success")).toBe(false);
  expect(expectedTrace(valid.replaceAll('"epoch":2','"epoch":1'),"claude","success")).toBe(false);
  expect(expectedTrace(valid.replace('"ok"', '"failed"'), "claude", "success")).toBe(false);
  expect(expectedTrace("", "claude","success")).toBe(false);
});

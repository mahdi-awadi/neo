import { test, expect } from "bun:test";
import { describeHostLoad, parseCpuStat } from "../src/engine/host-load";

const STAT_A = "cpu  1000 0 500 8000 100 0 0 400 0 0\ncpu0 1 2 3";
const STAT_B = "cpu  1100 0 550 8100 100 0 0 1250 0 0\ncpu0 1 2 3";

test("parseCpuStat reads the total and steal jiffies from the first line", () => {
  expect(parseCpuStat(STAT_A)).toEqual({ total: 10000, steal: 400 });
  expect(parseCpuStat("garbage")).toBeUndefined();
});

test("describeHostLoad names load, steal since the last read, and swap use", () => {
  const files: Record<string, string> = { "/proc/stat": STAT_A, "/proc/loadavg": "70.93 49.20 47.70 3/900 1234", "/proc/meminfo": "SwapTotal: 1000 kB\nSwapFree: 0 kB" };
  const read = (p: string) => files[p] ?? "";
  const probe = describeHostLoad(read);
  expect(probe()).toBe("host: load 70.9 · swap 100% used"); // first read: no steal delta yet
  files["/proc/stat"] = STAT_B;
  expect(probe()).toBe("host: load 70.9 · CPU steal 77% · swap 100% used"); // (1250-400)/(11100-10000)
});

test("an unreadable /proc gives an empty note, never a throw", () => {
  const probe = describeHostLoad(() => {
    throw new Error("EACCES");
  });
  expect(probe()).toBe("");
});

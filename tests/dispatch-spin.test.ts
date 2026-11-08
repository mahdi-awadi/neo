// P4 Task 4.3 (spec §8.1): a spinning dispatch is found by counting, not by AI — the same digest
// fingerprint N times in a row, or the same tool call N times in a row inside one turn.
import { test, expect } from "bun:test";
import { digestFingerprint, createSpinWatch, isBoundedWait } from "../src/engine/dispatch-report";

test("digestFingerprint: numbers, hex runs and absolute paths do not make a step look new", () => {
  const a = digestFingerprint("Bash: bun test /home/gold/tests/a.test.ts (run 3, 41s)", "fixing the fare list", "8694a46 feat: task 5");
  const b = digestFingerprint("Bash: bun test /home/gold/tests/b.test.ts (run 4, 97s)", "fixing the fare list", "8694a46 feat: task 5");
  expect(a).toBe(b);
  expect(digestFingerprint("Bash: bun test", "fixing the fare list", "9f1c2d0 feat: task 6")).not.toBe(digestFingerprint("Bash: bun test", "fixing the fare list", "8694a46 feat: task 5"));
  expect(digestFingerprint("Edit", "n", "h")).not.toBe(digestFingerprint("Bash", "n", "h"));
  expect(digestFingerprint("Edit", "note one", "h")).not.toBe(digestFingerprint("Edit", "note two", "h"));
});

test("the same fingerprint N times → spinning once; a 4th says nothing; a change resets", () => {
  const w = createSpinWatch({ digests: 3, toolLoopLimit: 8 });
  expect([w.digest("x").spinning, w.digest("x").spinning, w.digest("x").spinning, w.digest("x").spinning]).toEqual([false, false, true, false]);
  expect(w.digest("y")).toEqual({ spinning: false, changed: true });
  expect([w.digest("y").spinning, w.digest("y").spinning]).toEqual([false, true]);
});

test("the same (tool, input) toolLoopLimit times in one turn → once; a turn end resets the count", () => {
  const w = createSpinWatch({ digests: 3, toolLoopLimit: 3 });
  expect([w.tool("Bash", "h1"), w.tool("Bash", "h1"), w.tool("Bash", "h1"), w.tool("Bash", "h1")]).toEqual([false, false, true, false]);
  w.turnEnd();
  expect([w.tool("Bash", "h1"), w.tool("Bash", "h1"), w.tool("Bash", "h1")]).toEqual([false, false, true]); // counted afresh
  expect([w.tool("Bash", "h2"), w.tool("Read", "h2"), w.tool("Bash", "h2")]).toEqual([false, false, false]);
});

test("digestFingerprint: an optional wait output is appended only when given", () => {
  expect(digestFingerprint("Bash", "n", "h", undefined)).toBe(digestFingerprint("Bash", "n", "h"));
  expect(digestFingerprint("Bash", "n", "h")).toBe(["Bash", "n", "h"].join("\u0000"));
  expect(digestFingerprint("Bash", "n", "h", "aaa")).not.toBe(digestFingerprint("Bash", "n", "h", "bbb"));
  expect(digestFingerprint("Bash", "n", "h", "aaa")).not.toBe(digestFingerprint("Bash", "n", "h"));
});

test("isBoundedWait: a loop with a sleep or a timed read is a wait", () => {
  expect(isBoundedWait('for i in $(seq 1 17); do grep -q "^EXIT" /tmp/push-dev.log && break; sleep 5; done; tail -3 /tmp/push-dev.log')).toBe(true);
  expect(isBoundedWait('end=$((SECONDS+85)); while [ $SECONDS -lt $end ]; do s=$(gh run view 1 --json status -q .status); [ "$s" = completed ] && break; sleep 15; done; gh run view 1')).toBe(true);
  expect(isBoundedWait("until curl -sf x; do sleep 2; done")).toBe(true);
  expect(isBoundedWait("for i in 1 2; do read -t 5 < <(tail -f /dev/null); done")).toBe(true);
});

test("isBoundedWait: no loop, no wait, quoted text or odd input is not a wait", () => {
  expect(isBoundedWait('echo "for i in 1; do sleep 5; done"')).toBe(false);
  expect(isBoundedWait("sleep 5; tail log")).toBe(false);
  expect(isBoundedWait("for f in *; do echo $f; done")).toBe(false);
  expect(isBoundedWait("npm test")).toBe(false);
  expect(isBoundedWait("")).toBe(false);
  expect(isBoundedWait(undefined as never)).toBe(false);
  expect(isBoundedWait(5 as never)).toBe(false);
});

import { test, expect } from "bun:test";
import { waitLoop } from "../src/engine/file-wait";

test("waitLoop recognises read-only wait loops and names the .output files", () => {
  expect(waitLoop('until grep -qE "passed|failed|error" /tmp/claude-0/x/tasks/bnfhyjjae.output; do sleep 3; done; tail -12 /tmp/claude-0/x/tasks/bnfhyjjae.output'))
    .toEqual({ names: ["bnfhyjjae.output"] });
  expect(waitLoop("cd /tmp/t; until [ -s b0ndfl8p6.output ] && [ -s biw5ssf77.output ]; do sleep 3; done; tail -n 8 b0ndfl8p6.output")?.names)
    .toEqual(["b0ndfl8p6.output", "biw5ssf77.output"]);
  expect(waitLoop("while ! pgrep -f build; do sleep 5; done")).toEqual({ names: [] });
  expect(waitLoop("until /usr/bin/test -s a.output; do\n sleep 2\ndone")).toEqual({ names: ["a.output"] });
  expect(waitLoop("until kill -0 $PID; do sleep $N; done")).toEqual({ names: [] });
});

test("waitLoop caps the names at eight", () => {
  const files = Array.from({ length: 12 }, (_, i) => `/t/f${i}.output`).join(" ");
  expect(waitLoop(`until ls ${files}; do sleep 1; done`)?.names).toHaveLength(8);
});

test("waitLoop rejects loops that do other work", () => {
  for (const c of [
    "while true; do ./sync.sh; sleep 60; done",
    "while true; do sleep 60; done",
    "sleep 5",
    "npm test",
    "i=0; until grep -q x f; do sleep 2; i=$((i+1)); done",
    "until ./check.sh; do sleep 3; done",
    "until git fetch; do sleep 3; done",
    "until grep -q x f; do sleep 3; echo hi; done",
  ]) expect(waitLoop(c)).toBeUndefined();
});

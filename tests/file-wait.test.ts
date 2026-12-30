import { test, expect } from "bun:test";
import { waitLoop } from "../src/engine/file-wait";

test("waitLoop recognises read-only wait loops and names the .output files", () => {
  expect(waitLoop('until grep -qE "passed|failed|error" /tmp/claude-0/x/tasks/bnfhyjjae.output; do sleep 3; done; tail -12 /tmp/claude-0/x/tasks/bnfhyjjae.output'))
    .toEqual({ names: ["bnfhyjjae.output"] });
  expect(waitLoop("cd /tmp/t; until [ -s b0ndfl8p6.output ] && [ -s biw5ssf77.output ]; do sleep 3; done; tail -n 8 b0ndfl8p6.output")?.names)
    .toEqual(["b0ndfl8p6.output", "biw5ssf77.output"]);
  expect(waitLoop("while ! pgrep -f build; do sleep 5; done")).toEqual({ names: [] });
  expect(waitLoop("until /usr/bin/test -s a.output; do\n sleep 2\ndone")).toEqual({ names: ["a.output"] });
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

test("waitLoop is only a wait loop when it is the whole command (harmless parts around it)", () => {
  expect(waitLoop("until grep -q X f.output; do sleep 3; done; tail -12 f.output")).toEqual({ names: ["f.output"] });
  expect(waitLoop("cd d; until [ -s a.output ]; do sleep 3; done; tail a.output")).toEqual({ names: ["a.output"] });
  for (const c of [
    "until grep -q X f.output; do sleep 3; done && bun run migrate",
    "until grep -q X f.output; do sleep 3; done; make release-build",
    "until grep -q X f.output; do sleep 3; done & npm run build",
    "until grep -q X f.output; do sleep 3; done\nbun run migrate",
    "bun run migrate; until grep -q X f.output; do sleep 3; done",
    "until kill -0 $PID; do sleep $N; done",
    "until grep -q X $(cat p.output); do sleep 3; done",
    "until grep -q X `cat p.output`; do sleep 3; done",
    "until grep -q X p.output > /tmp/x; do sleep 3; done",
    "until grep -q X <(cat p.output); do sleep 3; done",
  ]) expect(waitLoop(c)).toBeUndefined();
});

test("waitLoop names come only from the condition", () => {
  expect(waitLoop("until [ -f /srv/deploy.done ]; do sleep 5; done; grep ERROR x/prod.output")).toEqual({ names: [] });
  expect(waitLoop("until grep -q PASS a/prod.output || [ -f /srv/deploy.done ]; do sleep 5; done")).toEqual({ names: [] });
  expect(waitLoop("until [ -s a.output ] && [ -s b.output ]; do sleep 3; done")).toEqual({ names: ["a.output", "b.output"] });
  expect(waitLoop("until [ -s a.output ] && [ -f /srv/x.done ]; do sleep 3; done")).toEqual({ names: [] });
});

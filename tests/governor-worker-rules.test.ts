import { test, expect } from "bun:test";
import { decide, MONITOR_DENY, BASH_TIMEOUT_DENY, NO_VERIFY_DENY } from "../src/engine/governor";

const CTX = { folder: "/p" } as never;
const bash = (command: string, extra: Record<string, unknown> = {}) => decide("Bash", { command, ...extra }, CTX);

test("Monitor is denied with what to do instead", () => {
  expect(decide("Monitor", { command: "tail -f x" }, CTX)).toEqual({ deny: MONITOR_DENY });
  expect(MONITOR_DENY).toContain("background");
});

test("a Bash timeout parameter is denied, any value", () => {
  expect(bash("ls", { timeout: 120000 })).toEqual({ deny: BASH_TIMEOUT_DENY });
  expect(bash("ls", { timeout: 1 })).toEqual({ deny: BASH_TIMEOUT_DENY });
  expect(BASH_TIMEOUT_DENY).toContain("run_in_background");
});

test("the shell command `timeout` and a Bash call without the parameter are not denied", () => {
  expect(bash("timeout 5 ls")).not.toEqual({ deny: BASH_TIMEOUT_DENY });
  expect(bash("ls")).toEqual({ allow: true });
  expect(bash("ls", { run_in_background: true })).toEqual({ allow: true });
});

test("git commit and git push with --no-verify, and git commit -n, are denied", () => {
  for (const c of [
    "git commit --no-verify -m x", "git commit -m x --no-verify", "git commit -n -m x", "git commit -nm x", "git commit -anm x",
    "git -C /p commit -n -m x", "cd sub && git commit --no-verify -m x", "bash -c 'git commit -n -m x'",
    "git push --no-verify origin dev", "git push origin dev --no-verify", "/usr/bin/git commit -n",
  ]) expect(bash(c)).toEqual({ deny: NO_VERIFY_DENY });
  expect(NO_VERIFY_DENY).toContain("false positive");
});

test("-n or --no-verify as a message, file text, echo, or push dry run is not denied", () => {
  for (const c of [
    `git commit -m "-n"`, `git commit -m "--no-verify"`, `git commit -m 'use --no-verify never'`, "git commit -am '-n'", "git commit -m-n",
    `echo "git commit -n"`, `echo --no-verify > notes.txt`, `grep -rn "--no-verify" src`, "git commit -m x", "git status -n",
  ]) expect(bash(c)).not.toEqual({ deny: NO_VERIFY_DENY });
  // a push dry run is not a skipped hook
  expect(bash("git push -n origin dev")).not.toEqual({ deny: NO_VERIFY_DENY });
});

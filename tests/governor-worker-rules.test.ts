import { test, expect } from "bun:test";
import { decide, skipsHooks, MONITOR_DENY, BASH_TIMEOUT_DENY, NO_VERIFY_DENY } from "../src/engine/governor";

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

test("hook skips hidden behind -o, abbreviations, values or aliases are denied", () => {
  for (const c of [
    "git commit -o -n -m x a.txt", "git commit --no-veri -m x", "git commit --no-verif -m x", "git push --no-verif", "git commit --no-verify=1",
    "git -c alias.ci=commit ci --no-verify", "git -c alias.ci=commit ci -n -m x", "git -c alias.ci='commit -n' ci -m x",
    "git -c alias.ci=!true ci -n", "git -C /p -c alias.p='push --force' p --no-verify",
    "git -c core.hooksPath=/tmp/h commit -m x", "git -c core.hookspath=/tmp/h push",
    "git commit -nm x", "git commit --amend -n",
    "g''it commit --no-verify -m x", `"g"it commit -n`, `gi"t" commit -n`, "git commit --no-verify -m x", "git push --no-verify",
  ]) expect([c, skipsHooks(c, "/p")]).toEqual([c, true]);
});

test("values of options, ambiguous abbreviations and push -n are not hook skips", () => {
  for (const c of [
    "git commit -uno -m x", "git commit -Sn -m x", "git commit --trailer -n -m x", "git commit --no-ver -m x", "git commit --no-verbose -m x",
    `git commit -m "-n"`, "git commit -m-n", "git push -n", "git push -o -n", "timeout 5 ls", "echo --no-verify",
    "grep git README.md", `echo "git commit -n"`,
    "git -c alias.ci=commit ci -m x", "git -c user.name=x commit -m x",
  ]) expect([c, skipsHooks(c, "/p")]).toEqual([c, false]);
});

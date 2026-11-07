// ADR-0093 review fix: a customer session's git is an allowlist inside its own worktree; it can never move an
// operator branch, add a worktree, change config, or reach another repository.
import { test, expect } from "bun:test";
import { decide, type GovernorCtx } from "../src/engine/governor";

const P = "/home/p";
const W = "/tmp/neo-lanes/p-side-5";
const ctx = (kind: "code" | "read-only", folder: string): GovernorCtx => ({
  folder, outOfFolderWrites: "ask", projectFence: { root: "/" },
  lane: { kind, projectFolder: P, todoId: 5, customer: true },
});
const denied = (cmd: string, c: GovernorCtx) => "deny" in decide("Bash", { command: cmd }, c);

test("CH.22 a customer code session cannot move an operator branch or add a worktree", () => {
  const c = ctx("code", W);
  for (const cmd of [
    "git fetch . customer/5:main",
    "git fetch origin dev:dev",
    "git pull . customer/5:main",
    "git worktree add /tmp/x main",
    "git config user.name x",
    "git update-ref refs/heads/main HEAD",
    "git branch -f main HEAD",
    "git branch -D dev",
    "git push origin customer/5",
    "git -C /home/p log",
    "git -C /home/p status",
    "git --git-dir=/home/p/.git log",
    "git -c core.fsmonitor=/tmp/x status",
    "git remote add x /tmp/y",
    "git gc",
    "git reflog expire --all",
    "git symbolic-ref HEAD refs/heads/main",
    "git checkout main",
    "git switch main",
    "git alias-that-runs-code",
  ]) expect(denied(cmd, c), cmd).toBe(true);
});

test("CH.23 a customer code session may read git and commit in its own worktree", () => {
  const c = ctx("code", W);
  for (const cmd of ["git status", "git log --oneline -5", "git diff", "git show HEAD", "git add -A", "git commit -m x", `git -C ${W} log`, "git ls-files", "git checkout -- a.txt", "git branch --show-current"]) {
    expect(denied(cmd, c), cmd).toBe(false);
  }
});

test("CH.24 a customer read-only session reads git in the project folder and writes nothing", () => {
  const c = ctx("read-only", P);
  for (const cmd of ["git status", "git log -3", "git diff HEAD~1", "git show HEAD:a.txt", "git blame a.txt"]) expect(denied(cmd, c), cmd).toBe(false);
  for (const cmd of ["git fetch . customer/5:main", "git commit -m x", "git add a", "git worktree add /tmp/x main", "git config x y", "git -C /home/other log", "git branch -f main HEAD"]) {
    expect(denied(cmd, c), cmd).toBe(true);
  }
});

test("CH.25 an operator side lane keeps today's git rules (fetch and read-only git stay allowed for ops)", () => {
  const ops: GovernorCtx = { folder: P, outOfFolderWrites: "allow", projectFence: { root: "/home" }, lane: { kind: "ops", projectFolder: P, todoId: 5 } };
  expect(denied("git fetch origin", ops)).toBe(false);
  expect(denied("git log -1", ops)).toBe(false);
  expect(denied("git commit -m x", ops)).toBe(true);
});

test("CH.26 a customer code session writes only inside its own worktree (file tools and the shell)", () => {
  const c = ctx("code", W);
  expect("deny" in decide("Write", { file_path: "/tmp/outside.txt", content: "x" }, c)).toBe(true);
  expect("deny" in decide("Write", { file_path: `${W}/a.txt`, content: "x" }, c)).toBe(false);
  expect(denied("echo x > /tmp/outside.txt", c)).toBe(true);
  expect(denied(`echo x > ${W}/a.txt`, c)).toBe(false);
  expect(denied("cp a.txt /home/neo/b.txt", c)).toBe(true);
  // an operator code lane is unchanged: it may write outside the project folder
  const op: GovernorCtx = { folder: W, outOfFolderWrites: "allow", projectFence: { root: "/" }, lane: { kind: "code", projectFolder: P, todoId: 5 } };
  expect(denied("echo x > /tmp/outside.txt", op)).toBe(false);
});

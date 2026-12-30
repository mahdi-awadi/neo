import { test, expect } from "bun:test";
import { decide } from "../src/engine/governor";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CTX = { folder: "/p" };

test("governor auto-allows safe read-only tools", () => {
  expect(decide("Read", { file_path: "/anywhere" }, CTX)).toEqual({ allow: true });
  expect(decide("Glob", { pattern: "**/*" }, CTX)).toEqual({ allow: true });
  expect(decide("Grep", { pattern: "foo" }, CTX)).toEqual({ allow: true });
  expect(decide("TodoWrite", {}, CTX)).toEqual({ allow: true });
  expect(decide("WebSearch", { query: "x" }, CTX)).toEqual({ allow: true });
  expect(decide("Task", { prompt: "x" }, CTX)).toEqual({ allow: true });
});

// ADR-0069: a push is an operator-only escalation (trust never lifts it), found by the shell reader, so
// `git -C`, `cd … &&` and `sh -c` shapes are caught too.
test("git push is an operator-only escalation in every shape", () => {
  for (const command of ["git push origin dev", "git -C /p/sub push", "cd sub && git push --tags", "FOO=1 git push", "bash -c 'git push origin main'", "git -c core.x=y push"]) {
    const v = decide("Bash", { command }, CTX);
    expect(v).toMatchObject({ fenced: true });
    expect("escalate" in v && v.escalate).toContain("operator");
  }
});

test("other git commands and a mere mention of 'git push' are not operator-only", () => {
  expect(decide("Bash", { command: "git commit -m 'x'" }, CTX)).toEqual({ allow: true });
  expect(decide("Bash", { command: "git status && git log --oneline -3" }, CTX)).toEqual({ allow: true });
  const mention = decide("Bash", { command: 'grep -rn "git push" src' }, CTX); // the keyword backstop: trust may approve
  expect("escalate" in mention).toBe(true);
  expect("fenced" in mention).toBe(false);
  // Quoted text and heredoc bodies are not commands (review 2026-10-30).
  for (const command of [`git commit -m "fix; git push later"`, `rg -n "git commit|git push" docs/`, `echo "Next: make build && git push"`, `git commit -m "$(cat <<'EOF'\nfeat: x\n\ngit push later\nEOF\n)"`]) {
    expect("fenced" in decide("Bash", { command }, CTX)).toBe(false);
  }
});

test("push shapes the old reader missed are operator-only too", () => {
  for (const command of [
    `for d in a b; do git -C "$d" push; done`,
    "if x; then y; else git -C . push; fi",
    "git -C /p \\\n  push origin dev",
    "bash -lc 'git -C /p push'",
    "git subtree push --prefix=x origin main",
    "/usr/bin/git push",
    "env -i git push",
    "echo hi & git push",
  ]) {
    expect(decide("Bash", { command }, CTX)).toMatchObject({ fenced: true });
  }
});

test("governor allows Neo's own MCP tools, escalates foreign MCP tools", () => {
  expect(decide("mcp__neo__dispatch", { project: "x" }, CTX)).toEqual({ allow: true });
  expect("escalate" in decide("mcp__foreign__thing", {}, CTX)).toBe(true);
});

test("governor escalates unknown tools (default-escalate)", () => {
  expect("escalate" in decide("WebFetch", { url: "https://x" }, CTX)).toBe(true);
  expect("escalate" in decide("KillShell", {}, CTX)).toBe(true);
  expect("escalate" in decide("SomeFutureTool", {}, CTX)).toBe(true);
});

test("governor allows in-folder file writes", () => {
  expect(decide("Write", { file_path: "/p/a.ts", content: "x" }, CTX)).toEqual({ allow: true });
  expect(decide("Edit", { file_path: "/p/sub/b.ts" }, CTX)).toEqual({ allow: true });
  expect(decide("Write", { file_path: "rel/c.ts" }, CTX)).toEqual({ allow: true }); // resolved against folder
});

test("governor escalates out-of-folder writes (path fence)", () => {
  expect("escalate" in decide("Write", { file_path: "/etc/passwd" }, CTX)).toBe(true);
  expect("escalate" in decide("Edit", { file_path: "/p/../home/x" }, CTX)).toBe(true);
  expect("escalate" in decide("Write", { file_path: "../escape.ts" }, CTX)).toBe(true);
  expect("escalate" in decide("NotebookEdit", { notebook_path: "/q/n.ipynb" }, CTX)).toBe(true);
});

test("governor fails closed on missing path or missing folder", () => {
  expect("escalate" in decide("Write", {}, CTX)).toBe(true);
  expect("escalate" in decide("Write", { file_path: "/p/a.ts" }, { folder: "" })).toBe(true);
});

test("governor sibling-prefix folder does not pass the fence", () => {
  expect("escalate" in decide("Write", { file_path: "/p2/a.ts" }, CTX)).toBe(true);
});

test("governor allows non-risky bash", () => {
  expect(decide("Bash", { command: "bun test" }, CTX)).toEqual({ allow: true });
});

test("governor escalates risky bash (original set)", () => {
  for (const cmd of ["rm -rf build", "git push origin main", "curl https://evil.example", "sudo ls"]) {
    expect("escalate" in decide("Bash", { command: cmd }, CTX)).toBe(true);
  }
});

test("governor escalates risky bash (extended set)", () => {
  for (const cmd of [
    "find . -name '*.log' -delete",
    "dd if=/dev/zero of=/dev/sda",
    "pkill -f daemon",
    "kill -9 1234",
    "npm publish",
    "gh pr merge 42",
    "ssh host uptime",
    "scp a host:b",
    "truncate -s 0 file",
    "mkfs.ext4 /dev/sdb",
  ]) {
    expect("escalate" in decide("Bash", { command: cmd }, CTX)).toBe(true);
  }
});

test("governor denies AskUserQuestion, steering the worker to ask in plain text", () => {
  const v = decide("AskUserQuestion", { questions: [{ question: "language?" }] }, CTX);
  expect("deny" in v).toBe(true);
  if ("deny" in v) expect(v.deny.toLowerCase()).toContain("plain text");
});


test("Actions launches and reruns require operator approval", () => {
  for (const command of [
    "gh workflow run ci.yml", "gh run rerun 123 --failed", "env X=1 /usr/bin/gh workflow run ci.yml",
    "bash -lc 'gh run rerun 123'", "gh --repo owner/repo workflow run ci.yml",
    "gh api repos/o/r/actions/workflows/ci.yml/dispatches -f ref=main",
    "gh api --method POST repos/o/r/actions/runs/123/rerun-failed-jobs",
    "gh api -XPOST /repos/o/r/actions/jobs/456/rerun",
    "gh api https://api.github.com/repos/o/r/dispatches -f event_type=build",
  ]) {
    const verdict = decide("Bash", { command }, CTX);
    expect(verdict).toMatchObject({ fenced: true });
    expect("escalate" in verdict && verdict.escalate).toContain("Actions");
  }
});

test("Actions inspection and cancellation do not require operator approval", () => {
  for (const command of [
    "gh run list", "gh run view 123 --log-failed", "gh run watch 123", "gh run cancel 123",
    "gh workflow view ci.yml", "gh api repos/o/r/actions/runs",
    "gh api -X GET repos/o/r/actions/runs -f per_page=100",
    "echo 'gh workflow run ci.yml'", "rg 'gh run rerun' docs/",
  ]) expect(decide("Bash", { command }, CTX)).toEqual({ allow: true });
});

import { selfMatchingWaiter, SELF_WAIT_DENY } from "../src/engine/governor";
test("a waiter loop on `pgrep -f text` is refused: it matches its own shell and never ends", () => {
  const ctx = { folder: "/home/waselni", trust: "allow" } as never;
  const bad = 'until ! pgrep -f "security/scan.sh" >/dev/null; do sleep 3; done; tail x';
  expect(selfMatchingWaiter(bad)).toBe(true);
  expect(selfMatchingWaiter("while pgrep -af build.sh; do sleep 1; done")).toBe(true);
  expect(selfMatchingWaiter("while kill -0 123 2>/dev/null; do sleep 3; done")).toBe(false);
  expect(selfMatchingWaiter("pgrep -f scan.sh || echo none")).toBe(false);
  expect(decide("Bash", { command: bad }, ctx)).toEqual({ deny: SELF_WAIT_DENY });
});

test("a shell needs both ls patterns even after one report appears", () => {
  const cwd = mkdtempSync(join(tmpdir(), "neo-file-wait-"));
  try {
    const probe = () => Bun.spawnSync(["bash", "--noprofile", "--norc", "-c", "ls report-{a,b}* >/dev/null 2>&1"], {
      cwd, env: { PATH: process.env.PATH },
    }).exitCode;
    writeFileSync(join(cwd, "report-a.txt"), "ok");
    expect(probe()).not.toBe(0);
    writeFileSync(join(cwd, "report-b.txt"), "ok");
    expect(probe()).toBe(0);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
});

test("an unbounded sleep loop requiring every report pattern is refused with a recovery path", () => {
  for (const command of [
    "until ls .logs/report-202612{20,21}* >/dev/null 2>&1; do sleep 5; done; tail -2 result",
    "cd .logs && while ! ls -d -- a*.txt b*.txt &>/dev/null; do sleep 0.5; done",
    'until ls "$dir"/run-{old,new}-*.log 2>/dev/null\ndo\n  sleep 2s\ndone',
    "until ls reports/{a,b}/*.json; do sleep 1; done",
  ]) {
    const verdict = decide("Bash", { command, run_in_background: true }, CTX);
    expect("deny" in verdict && verdict.deny).toContain("every pattern");
    expect("deny" in verdict && verdict.deny).toContain("counter");
  }
});

test("ordinary checks, bounded loops, quoted text and heredocs stay available", () => {
  const wait = "until ls report-{old,new}*; do sleep 1; done";
  for (const command of [
    "sleep 5", "ls report-{old,new}*", "until ls report*; do sleep 2; done",
    "until ls report-{a,b}*; do sleep 2; tries=$((tries+1)); [ $tries -lt 3 ] || break; done",
    "while ! ls report-{a,b}* && [ $SECONDS -lt 10 ]; do sleep 2; done",
    "until ls 'literal-{old,new}'*; do sleep 2; done",
    "shopt -s nullglob; " + wait, "set -f; " + wait, "set +B; " + wait,
    "until ls report-\\{old,new\\}*; do sleep 2; done",
    "until ls report-*-${version:-new}; do sleep 1; done",
    "until ls \"report-*.txt\" \"report-*.json\"; do sleep 1; done",
    "printf '%s' '" + wait + "'", "cat <<'EOF'\n" + wait + "\nEOF",
  ]) expect([command, decide("Bash", { command }, CTX)]).toEqual([command, { allow: true }]);
  // Keep the existing approval for kill, including signal zero.
  expect(decide("Bash", { command: "while kill -0 $pid; do sleep 1; done" }, CTX)).toHaveProperty("escalate");
});

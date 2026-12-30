import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitRun, unversionedFolder } from "../src/engine/git-read";
import { recordRunHeads } from "../src/engine/run-heads";
import { openLedger } from "../src/engine/ledger";

test("a fast negative requires no Git markers on the physical path and no routing overrides", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-git-discovery-"));
  const sub = join(root, "src", "app");
  mkdirSync(sub, { recursive: true });
  try {
    expect(unversionedFolder(sub)).toBe(true);
    expect(unversionedFolder(sub, { GIT_DIR: root })).toBe(false);
    expect(unversionedFolder(join(root, "missing"))).toBe(false);
    expect(git(sub, ["rev-parse", "HEAD"])).toBeUndefined();
    writeFileSync(join(root, "HEAD"), "ref: refs/heads/main\n");
    expect(unversionedFolder(sub)).toBe(false); // could be bare
    rmSync(join(root, "HEAD"));
    writeFileSync(join(root, "src", ".git"), "gitdir: ../metadata");
    expect(unversionedFolder(sub)).toBe(false); // gitfile, including unavailable targets
    rmSync(join(root, "src", ".git"));
    expect(unversionedFolder(sub)).toBe(true);
    mkdirSync(join(root, "src", ".git"));
    expect(unversionedFolder(sub)).toBe(true); // an empty metadata directory cannot contain a Git repository
    const moved = join(root, "link");
    symlinkSync(sub, moved);
    expect(gitRun(join(root, "src"), ["init", "-q", "-b", "main"]).status).toBe(0);
    expect(unversionedFolder(moved)).toBe(false);
    expect(git(moved, ["rev-parse", "--show-toplevel"])?.trim()).toBe(join(root, "src"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the two bookkeepers can share the current observation without reusing historical bases", () => {
  const d = mkdtempSync(join(tmpdir(), "neo-head-sample-"));
  const ledger = openLedger(":memory:");
  const order = { folder: d, id: "one", source: "neo" as const, chatId: 1, createdAt: 1, task: "fixture" };
  try {
    ledger.recordOrder(order);
    expect(recordRunHeads.start(ledger, "one", d)).toEqual({ folder: d, sha: undefined });
    expect(gitRun(d, ["init", "-q", "-b", "main"]).status).toBe(0);
    expect(gitRun(d, ["-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "one"]).status).toBe(0);
    const start = recordRunHeads.start(ledger, "one", d);
    expect(start?.sha).toBe(git(d, ["rev-parse", "HEAD"])!.trim());
    expect(recordRunHeads.start(ledger, "one", d)).toBeUndefined();
    ledger.recordOutcome("one", "done", "ok", 3);
    expect(recordRunHeads.end(ledger, "one", d)).toEqual(start);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

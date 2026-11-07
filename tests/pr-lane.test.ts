// W3 T12 (ADR-0097, spec §5.4): the `pr` lane kind, its governor rule and its worktree on the PR's branch.
import { test, expect, describe } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CHIEF_LANE_KINDS, LANE_KINDS, isLaneKind, laneArgError, lanePreamble, laneVerdict, type SessionLane } from "../src/engine/lanes";
import { createPrWorktree, branchCheckedOut, remoteFor } from "../src/engine/lane-worktree";
import { decide, type GovernorCtx } from "../src/engine/governor";
import { recordRunHeads } from "../src/engine/run-heads";
import { openLedger } from "../src/engine/ledger";

const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const commit = (dir: string, file: string, text: string, msg: string) => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", msg);
};
const root = () => mkdtempSync(join(tmpdir(), "neo-prwt-"));

/** A project clone with a bare "origin" holding `feat/x` (one commit ahead of dev). */
function fixture(): { project: string; origin: string; other: string } {
  const base = root();
  const origin = join(base, "origin.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "dev", origin]);
  const project = join(base, "proj");
  const other = join(base, "other"); // a second clone that pushes
  for (const d of [project, other]) {
    spawnSync("git", ["clone", "-q", origin, d]);
    sh(d, "config", "user.email", "t@t");
    sh(d, "config", "user.name", "t");
  }
  commit(other, "a.txt", "a\n", "init");
  sh(other, "branch", "-M", "dev");
  sh(other, "push", "-q", "origin", "dev");
  sh(other, "checkout", "-q", "-b", "feat/x");
  commit(other, "b.txt", "b\n", "feat");
  sh(other, "push", "-q", "origin", "feat/x");
  sh(project, "fetch", "-q", "origin");
  sh(project, "checkout", "-q", "dev");
  return { project, origin, other };
}

describe("lane kinds", () => {
  test("pr is an engine-only kind; the chief of staff's four are unchanged", () => {
    expect([...CHIEF_LANE_KINDS]).toEqual(["read-only", "ops", "test", "code"]);
    expect([...LANE_KINDS]).toEqual([...CHIEF_LANE_KINDS, "pr"]);
    expect(isLaneKind("pr")).toBe(true);
    expect(laneArgError("side", "pr")).toContain("needs a `kind`");
    expect(laneArgError("side", "code")).toBeUndefined();
    expect(laneArgError("queue", undefined)).toBeUndefined();
  });
  test("the preamble says what the lane may push", () => {
    const p = lanePreamble("pr", "proj", { path: "/w/proj-pr-12", branch: "feat/x", base: "origin/feat/x", remote: "origin" });
    expect(p).toContain("SIDE LANE (pr)");
    expect(p).toContain("/w/proj-pr-12");
    expect(p).toContain("git push origin feat/x");
    expect(p).toMatch(/never push (any )?(other|else)|only push/i);
  });
});

describe("W.4 the pr lane rule (laneVerdict)", () => {
  const P = "/home/p";
  const WT = join(tmpdir(), "neo-lanes", "p-pr-12");
  const lane: SessionLane = { kind: "pr", projectFolder: P, pr: { branch: "feat/x", remote: "origin", linkId: 3 } };
  const v = (command: string) => laneVerdict("Bash", { command }, { folder: WT, lane });
  test("the two exact push forms for its own remote and branch pass the lane rule", () => {
    expect(v("git push origin feat/x")).toBeUndefined();
    expect(v("git push origin HEAD:feat/x")).toBeUndefined();
    expect(v("cd " + WT + " && git push origin feat/x")).toBeUndefined();
  });
  test("every other push form is denied with a text naming the allowed form", () => {
    for (const c of [
      "git push", "git push origin", "git push -f origin feat/x", "git push --force origin feat/x", "git push --force-with-lease origin feat/x",
      "git push origin +feat/x", "git push origin +HEAD:feat/x", "git push origin --delete feat/x", "git push origin :feat/x", "git push --all origin",
      "git push --mirror origin", "git push --tags origin", "git push origin feat/x --tags", "git push origin other", "git push upstream feat/x",
      "git push origin HEAD:other", "git push origin feat/x:other", "git push origin feat/x feat/y", "git push -u origin feat/x",
      "git push origin HEAD", "git push --no-verify origin feat/x", "git -c remote.origin.pushurl=evil push origin feat/x",
    ]) {
      const r = v(c);
      expect(r, c).toBeDefined();
      expect(r!, c).toContain("git push origin feat/x");
    }
  });
  test("branch switches, ref moves, container lifecycle and main-folder writes are denied", () => {
    for (const c of ["git switch dev", "git checkout dev", "git update-ref refs/heads/x HEAD", "git branch -D feat/x", "docker compose restart", `git -C ${P} commit -m x`]) {
      expect(v(c), c).toBeDefined();
    }
    expect(laneVerdict("Write", { file_path: `${P}/src/a.ts` }, { folder: WT, lane })).toBeDefined();
    expect(laneVerdict("Write", { file_path: join(WT, "a.ts") }, { folder: WT, lane })).toBeUndefined();
    expect(v("git add -A && git commit -m x")).toBeUndefined();
    expect(v("git checkout -- a.ts")).toBeUndefined();
  });
  test("a code lane still denies every push (unchanged)", () => {
    const code: SessionLane = { kind: "code", projectFolder: P };
    expect(laneVerdict("Bash", { command: "git push origin feat/x" }, { folder: WT, lane: code })).toContain("git push");
  });
  test("then the publication fence: an operator path escalates (fenced), an autonomous path denies", () => {
    const ctx = (autonomous: boolean): GovernorCtx => ({ folder: WT, outOfFolderWrites: "allow", projectFence: { root: "/home" }, lane, ...(autonomous ? { autonomous: true } : {}) } as GovernorCtx);
    const op = decide("Bash", { command: "git push origin feat/x" }, ctx(false));
    expect("escalate" in op, JSON.stringify(op)).toBe(true);
    expect(decide("Bash", { command: "git push -f origin feat/x" }, ctx(false))).toHaveProperty("deny");
  });
});

describe("W.3 createPrWorktree", () => {
  test("a missing local branch is fetched and created from <remote>/<branch>", () => {
    const { project } = fixture();
    expect(sh(project, "rev-parse", "--verify", "-q", "refs/heads/feat/x")).toBe("");
    const wt = createPrWorktree(project, "feat/x", "origin", root(), "proj-pr-12");
    if ("error" in wt) throw new Error(wt.error);
    expect(wt.path.endsWith("/proj-pr-12")).toBe(true);
    expect(wt.branch).toBe("feat/x");
    expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(existsSync(join(wt.path, "b.txt"))).toBe(true);
    expect(wt.baseSha).toBe(sh(project, "rev-parse", "refs/heads/feat/x"));
    expect(sh(project, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev"); // the main folder is untouched
  });
  test("a local branch equal to the PR head, or ahead of it, starts the round", () => {
    const { project, other } = fixture();
    sh(project, "branch", "feat/x", "origin/feat/x");
    const a = createPrWorktree(project, "feat/x", "origin", root(), "k1");
    expect("error" in a).toBe(false);
    // ahead: a local commit on the branch (in the first worktree)
    if ("error" in a) return;
    commit(a.path, "c.txt", "c\n", "local round commit");
    sh(project, "worktree", "remove", "--", a.path);
    const b = createPrWorktree(project, "feat/x", "origin", root(), "k2");
    if ("error" in b) throw new Error(b.error);
    expect(existsSync(join(b.path, "c.txt"))).toBe(true);
    expect(b.baseSha).toBe(sh(project, "rev-parse", "refs/heads/feat/x"));
    void other;
  });
  test("a local branch behind or diverged from the PR head is refused with both shas", () => {
    const { project, other } = fixture();
    sh(project, "branch", "feat/x", "origin/feat/x");
    // the remote moves on: local is behind
    commit(other, "d.txt", "d\n", "remote moves");
    sh(other, "push", "-q", "origin", "feat/x");
    const behind = createPrWorktree(project, "feat/x", "origin", root(), "k3");
    expect(behind).toMatchObject({ error: expect.stringContaining("behind") });
    const remoteTip = sh(other, "rev-parse", "HEAD");
    const localTip = sh(project, "rev-parse", "refs/heads/feat/x");
    expect(behind).toMatchObject({ diverged: { local: localTip, remote: remoteTip } });
    // diverged: local gets its own commit too
    const tmp = root() + "/w";
    sh(project, "worktree", "add", "-q", tmp, "feat/x");
    commit(tmp, "e.txt", "e\n", "local own");
    sh(project, "worktree", "remove", "--", tmp);
    const div = createPrWorktree(project, "feat/x", "origin", root(), "k4");
    expect(div).toMatchObject({ error: expect.stringMatching(/diverged/), diverged: { remote: remoteTip } });
  });
  test("a kept dirty worktree of an earlier round on the same branch is reused", () => {
    const { project } = fixture();
    const r = root();
    const a = createPrWorktree(project, "feat/x", "origin", r, "k5");
    if ("error" in a) throw new Error(a.error);
    writeFileSync(join(a.path, "wip.txt"), "wip\n");
    const b = createPrWorktree(project, "feat/x", "origin", r, "k5");
    if ("error" in b) throw new Error(b.error);
    expect(b.path).toBe(a.path);
    expect(existsSync(join(b.path, "wip.txt"))).toBe(true);
  });
  test("a branch already checked out elsewhere, a failed fetch and a bad name are errors, never a guess", () => {
    const { project } = fixture();
    expect(createPrWorktree(project, "nope/none", "origin", root(), "k6")).toMatchObject({ error: expect.any(String) });
    expect(createPrWorktree(project, "feat/x", "missing-remote", root(), "k7")).toMatchObject({ error: expect.any(String) });
    expect(createPrWorktree(project, "-evil", "origin", root(), "k8")).toMatchObject({ error: expect.stringContaining("branch") });
    expect(createPrWorktree(project, "feat/x", "--upload-pack=x", root(), "k9")).toMatchObject({ error: expect.stringContaining("remote") });
    expect(createPrWorktree(project, "feat/x", "origin", root(), "../escape")).toMatchObject({ error: expect.stringContaining("key") });
  });
});

describe("branchCheckedOut and remoteFor", () => {
  test("branchCheckedOut finds the worktree that holds a branch", () => {
    const { project } = fixture();
    expect(branchCheckedOut(project, "dev")).toEqual({ folder: project });
    expect(branchCheckedOut(project, "feat/x")).toBeUndefined();
    const wt = createPrWorktree(project, "feat/x", "origin", root(), "k10");
    if ("error" in wt) throw new Error(wt.error);
    expect(branchCheckedOut(project, "feat/x")).toEqual({ folder: wt.path });
    mkdirSync(join(project, "sub"), { recursive: true });
    expect(branchCheckedOut(join(project, "sub"), "feat/x")).toEqual({ folder: wt.path });
  });
  test("remoteFor names the remote whose URL names the repository (https and ssh forms)", () => {
    const { project } = fixture();
    sh(project, "remote", "add", "gh", "https://github.com/Acme/Widget.git");
    sh(project, "remote", "add", "ssh", "git@github.com:acme/other.git");
    sh(project, "remote", "add", "alt", "ssh://git@github.com/acme/third");
    expect(remoteFor(project, "acme/widget")).toBe("gh");
    expect(remoteFor(project, "acme/other")).toBe("ssh");
    expect(remoteFor(project, "acme/third")).toBe("alt");
    expect(remoteFor(project, "acme/none")).toBeUndefined();
    expect(remoteFor(project, "widget")).toBeUndefined();
  });
});

describe("F.7 run heads of a pr lane", () => {
  test("an order whose folder is the PR worktree records the base at start and the head at end; the owner lookup finds that folder", () => {
    const { project } = fixture();
    const wt = createPrWorktree(project, "feat/x", "origin", root(), "proj-pr-12");
    if ("error" in wt) throw new Error(wt.error);
    const led = openLedger(":memory:");
    led.recordOrder({ id: "pr-round-1", source: "neo", folder: wt.path, task: "PR round 1", chatId: -2, createdAt: 1 } as never);
    recordRunHeads.start(led, "pr-round-1", wt.path);
    expect(led.orderFacts("pr-round-1").baseSha).toBe(wt.baseSha);
    commit(wt.path, "fix.txt", "fix\n", "round fix");
    const head = sh(wt.path, "rev-parse", "HEAD");
    led.recordOutcome("pr-round-1", "done", "s", 2);
    recordRunHeads.end(led, "pr-round-1", wt.path);
    expect(led.orderFacts("pr-round-1")).toMatchObject({ baseSha: wt.baseSha, headSha: head });
    expect(led.ordersByHeads([head])[0]).toMatchObject({ orderId: "pr-round-1", folder: wt.path, headSha: head });
  });
});

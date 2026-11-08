import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const helper = join(import.meta.dir, "../tools/security/push-snapshots.ts");
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "neo-push-tree-"));
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", dir, ...args]);
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "test");
  writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n# unsafe committed\n");
  git("add", "-A"); git("commit", "-qm", "initial");
  const snapshot = (...args: string[]) => {
    const root = join(mkdtempSync(join(tmpdir(), "neo-push-output-")), "trees");
    const p = Bun.spawnSync([process.execPath, helper, dir, root, ...args]);
    const fields = p.stdout.toString().split("\0").filter(Boolean);
    const trees = [] as Array<{ sha: string; path: string }>;
    for (let i = 0; i < fields.length; i += 2) trees.push({ sha: fields[i]!, path: fields[i + 1]! });
    return { exit: p.exitCode, error: p.stderr.toString(), trees, root };
  };
  return { dir, git, snapshot };
}

describe("publication tree snapshots", () => {
  test("committed bytes include ignored tracked and export-ignore files, never dirty or ignored local content", () => {
    const r = repo();
    writeFileSync(join(r.dir, ".gitignore"), "ignored*\n");
    writeFileSync(join(r.dir, ".gitattributes"), "exported export-ignore\n");
    writeFileSync(join(r.dir, "ignored-tracked"), "tracked despite ignore");
    writeFileSync(join(r.dir, "exported"), "still published");
    r.git("add", ".gitignore", ".gitattributes", "exported"); r.git("add", "-f", "ignored-tracked"); r.git("commit", "-qm", "tracked scope");
    writeFileSync(join(r.dir, "Dockerfile"), "safe dirty bytes");
    writeFileSync(join(r.dir, "ignored-local"), "not published");
    writeFileSync(join(r.dir, "local"), "not published either");
    const s = r.snapshot("HEAD", "--not", "--remotes");
    expect(s.exit).toBe(0); expect(s.trees).toHaveLength(1);
    const path = s.trees[0]!.path;
    expect(readFileSync(join(path, "Dockerfile"), "utf8")).toBe("FROM scratch\n# unsafe committed\n");
    expect(readFileSync(join(path, "ignored-tracked"), "utf8")).toBe("tracked despite ignore");
    expect(readFileSync(join(path, "exported"), "utf8")).toBe("still published");
    expect(existsSync(join(path, "ignored-local"))).toBe(false); expect(existsSync(join(path, "local"))).toBe(false);
    rmSync(join(r.dir, "Dockerfile"));
    expect(readFileSync(join(r.snapshot("HEAD").trees[0]!.path, "Dockerfile"), "utf8")).toContain("unsafe committed");
  });
  test("all positive tips are retained and deduplicated even when remote exclusions cover them", () => {
    const r = repo(); const first = r.git("rev-parse", "HEAD");
    r.git("update-ref", "refs/remotes/origin/dev", first);
    writeFileSync(join(r.dir, "later"), "later"); r.git("add", "later"); r.git("commit", "-qm", "later");
    const second = r.git("rev-parse", "HEAD");
    const s = r.snapshot(first, second, first, "--not", "--remotes");
    expect(s.exit).toBe(0); expect(s.trees.map(t => t.sha)).toEqual([first, second]);
    expect(existsSync(join(s.trees[0]!.path, "later"))).toBe(false);
    expect(readFileSync(join(s.trees[1]!.path, "later"), "utf8")).toBe("later");
    expect(r.snapshot(`${first}..${second}`).trees.map(t => t.sha)).toEqual([second]);
  });
  test("whitespace filenames and safe internal symlink chains preserve their committed data", () => {
    const r = repo(); mkdirSync(join(r.dir, "files"));
    writeFileSync(join(r.dir, "files", "a space\tand\nnewline"), "literal");
    symlinkSync("files", join(r.dir, "alias")); symlinkSync("alias/a space\tand\nnewline", join(r.dir, "chain"));
    r.git("add", "-A"); r.git("commit", "-qm", "links");
    const s = r.snapshot("HEAD"); expect(s.exit).toBe(0);
    expect(lstatSync(join(s.trees[0]!.path, "chain")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(s.trees[0]!.path, "alias"))).toBe("files");
    expect(readFileSync(join(s.trees[0]!.path, "chain"), "utf8")).toBe("literal");
  });
  for (const [name, target] of [["escape", "../outside"], ["absolute", "/tmp/outside"], ["cycle", "bad"]]) {
    test(`${name} links fail explicitly and remove partial snapshots`, () => {
      const r = repo(); symlinkSync(target!, join(r.dir, "bad")); r.git("add", "bad"); r.git("commit", "-qm", "bad link");
      const s = r.snapshot("HEAD"); expect(s.exit).not.toBe(0); expect(s.error).toContain("snapshot"); expect(existsSync(s.root)).toBe(false);
    });
  }
  test("a link through another escaping link fails without touching its destination", () => {
    const r = repo(); symlinkSync("../outside", join(r.dir, "a")); symlinkSync("a/file", join(r.dir, "b"));
    r.git("add", "-A"); r.git("commit", "-qm", "escape chain");
    const s = r.snapshot("HEAD"); expect(s.exit).not.toBe(0); expect(existsSync(s.root)).toBe(false);
  });

  test("a safe link may be traversed again after its first expansion finishes", () => {
    const r = repo(); mkdirSync(join(r.dir,"dir")); writeFileSync(join(r.dir,"dir/file"),"inside");
    symlinkSync("dir",join(r.dir,"a")); symlinkSync("a/../a/file",join(r.dir,"b"));
    r.git("add","-A"); r.git("commit","-qm","repeated link");
    const s=r.snapshot("HEAD"); expect(s.exit).toBe(0); expect(readFileSync(join(s.trees[0]!.path,"b"),"utf8")).toBe("inside");
  });
  test("a missing committed blob blocks and removes the partial tree", () => {
    const r=repo(); const oid=r.git("rev-parse","HEAD:Dockerfile");
    rmSync(join(r.dir,".git/objects",oid.slice(0,2),oid.slice(2)));
    const s=r.snapshot("HEAD"); expect(s.exit).not.toBe(0); expect(s.error).toContain("git cat-file failed"); expect(existsSync(s.root)).toBe(false);
  });
  test("gitlinks fail visibly instead of omitting their unpublished contents", () => {
    const r = repo(); const head = r.git("rev-parse", "HEAD");
    r.git("update-index", "--add", "--cacheinfo", `160000,${head},submodule`); r.git("commit", "-qm", "gitlink");
    const s = r.snapshot("HEAD"); expect(s.exit).not.toBe(0); expect(s.error).toContain("submodule"); expect(existsSync(s.root)).toBe(false);
  });
  for (const args of [[], ["missing-revision"], ["HEAD", "missing-revision"], ["--all"], ["^HEAD"], ["HEAD", "--not", "missing-revision"]]) {
    test(`invalid or ambiguous publication revisions fail: ${JSON.stringify(args)}`, () => {
      const r = repo(); const s = r.snapshot(...args); expect(s.exit).not.toBe(0); expect(s.error).toContain("snapshot"); expect(existsSync(s.root)).toBe(false);
    });
  }
});

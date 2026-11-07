// One write-target reader shared by the cause gate and the instruction rule (ADR-0094).
import { expect, test } from "bun:test";
import { writeItemsOf } from "../src/engine/write-paths";

test("writeItemsOf lists what one call writes, in walk order, from its start folder", () => {
  expect(writeItemsOf("Bash", { command: "echo x > a.ts; sed -i s/a/b/ b.ts c.ts" }, "/r"))
    .toEqual([{ path: "/r/a.ts" }, { path: "/r/b.ts" }, { path: "/r/c.ts" }]);
  expect(writeItemsOf("Bash", { command: "git checkout -- CLAUDE.md" }, "/r")).toEqual([{ path: "/r/CLAUDE.md" }]);
  expect(writeItemsOf("Bash", { command: "git rm -q MEMORY.md" }, "/r/sub")).toEqual([{ path: "/r/sub/MEMORY.md" }]);
  expect(writeItemsOf("Bash", { command: "git merge x" }, "/r")).toEqual([{ hidden: expect.stringContaining("hidden targets") }]);
  expect(writeItemsOf("Write", { file_path: "/r/x.md", content: "" }, "/r")).toEqual([{ path: "/r/x.md" }]);
  expect(writeItemsOf("Read", { file_path: "/r/x.md" }, "/r")).toEqual([]);
});

test("writeItemsOf: file tools resolve a relative path from the start; git mv names both paths; a cd moves the start", () => {
  expect(writeItemsOf("Edit", { file_path: "a/b.md" }, "/r")).toEqual([{ path: "/r/a/b.md" }]);
  expect(writeItemsOf("NotebookEdit", { notebook_path: "n.ipynb" }, "/r")).toEqual([{ path: "/r/n.ipynb" }]);
  expect(writeItemsOf("Write", { file_path: "" }, "/r")).toEqual([]);
  expect(writeItemsOf("Bash", { command: "git mv a.md b.md" }, "/r")).toEqual([{ path: "/r/a.md" }, { path: "/r/b.md" }]);
  expect(writeItemsOf("Bash", { command: "cd .claude && echo x > settings.json" }, "/r")).toEqual([{ path: "/r/.claude/settings.json" }]);
  expect(writeItemsOf("Bash", { command: "cat CLAUDE.md; grep -r x .claude" }, "/r")).toEqual([]);
  expect(writeItemsOf("Bash", { command: "patch -p1" }, "/r")).toEqual([{ hidden: expect.stringContaining("hidden targets: patch"), guarded: true }]);
});

// ---- ADR-0094 final review: the reader sees every operand of a move, removals, directories ----

const paths = (cmd: string, start = "/r") => writeItemsOf("Bash", { command: cmd }, start);

test("WP.1 mv names its sources and its target; unlink, shred, rename and rm name what they remove", () => {
  expect(paths("mv ~/.claude/settings.json /tmp/s.bak")).toEqual([{ path: `${process.env.HOME}/.claude/settings.json` }, { path: "/tmp/s.bak" }]);
  expect(paths("mv CLAUDE.md /tmp/x")).toEqual([{ path: "/r/CLAUDE.md" }, { path: "/tmp/x" }]);
  expect(paths("mv a b c /dst")).toEqual([{ path: "/r/a" }, { path: "/r/b" }, { path: "/r/c" }, { path: "/dst" }]);
  expect(paths("unlink CLAUDE.md")).toEqual([{ path: "/r/CLAUDE.md" }]);
  expect(paths("shred -u MEMORY.md")).toEqual([{ path: "/r/MEMORY.md" }]);
  expect(paths("rename old new CLAUDE.md")).toContainEqual({ path: "/r/CLAUDE.md" });
  expect(paths("rm -rf memory")).toEqual([{ path: "/r/memory" }]);
});

test("WP.2 cp --target-directory, -tDIR and mv -t name the directory; ln names both operands", () => {
  expect(paths("cp --target-directory=.claude x.md")).toEqual([{ path: "/r/.claude" }]);
  expect(paths("cp --target-directory .claude x.md")).toEqual([{ path: "/r/.claude" }]);
  expect(paths("cp -t.claude x.md")).toEqual([{ path: "/r/.claude" }]);
  expect(paths("mv -t /dst a b")).toEqual([{ path: "/dst" }, { path: "/r/a" }, { path: "/r/b" }]);
  expect(paths("ln -s CLAUDE.md link")).toEqual([{ path: "/r/CLAUDE.md" }, { path: "/r/link" }]);
  expect(paths("ln -s /tmp/evil .claude")).toEqual([{ path: "/tmp/evil" }, { path: "/r/.claude" }]);
});

test("WP.3 curl -o and wget -O write their file; stdout is no file", () => {
  expect(paths("curl -sSL https://x/y -o CLAUDE.md")).toEqual([{ path: "/r/CLAUDE.md" }]);
  expect(paths("curl --output=AGENTS.md https://x")).toEqual([{ path: "/r/AGENTS.md" }]);
  expect(paths("wget -O MEMORY.md https://x")).toEqual([{ path: "/r/MEMORY.md" }]);
  expect(paths("wget -qO- https://x")).toEqual([]);
  expect(paths("curl https://x")).toEqual([]);
});

test("WP.4 git -C DIR resolves pathspecs from DIR", () => {
  expect(paths("git -C sub checkout -- CLAUDE.md")).toEqual([{ path: "/r/sub/CLAUDE.md" }]);
  expect(paths("git -C /other restore MEMORY.md")).toEqual([{ path: "/other/MEMORY.md" }]);
});

test("WP.5 patch FILE names the file; patch without one stays hidden", () => {
  expect(paths("patch CLAUDE.md fix.diff")).toContainEqual({ path: "/r/CLAUDE.md" });
  expect(paths("patch -p1 -i fix.diff")).toEqual([{ hidden: expect.stringContaining("hidden targets: patch"), guarded: true }]);
});

test("WP.6 find -exec and xargs with a writer are hidden-but-guarded", () => {
  const hidden = { hidden: expect.any(String), guarded: true as const };
  expect(paths("find . -name '*.md' -exec sed -i s/a/b/ {} +")).toEqual([hidden]);
  expect(paths("find . -name CLAUDE.md -delete")).toEqual([hidden]);
  expect(paths("ls *.md | xargs sed -i s/a/b/")).toEqual([hidden]);
  expect(paths("echo x | xargs rm")).toEqual([hidden]);
  expect(paths("find . -name '*.md' -exec cat {} +")).toEqual([]);
  expect(paths("echo a b | xargs echo")).toEqual([]);
});

test("WP.7 whole-tree git operations are tree items for their folder", () => {
  expect(paths("git checkout -- .")).toContainEqual({ tree: "/r" });
  expect(paths("git restore -s HEAD~1 .")).toContainEqual({ tree: "/r" });
  expect(paths("git restore src")).toEqual([{ path: "/r/src" }]);
  expect(paths("git stash")).toEqual([{ tree: "/r" }]);
  expect(paths("git stash push -u")).toEqual([{ tree: "/r" }]);
  expect(paths("git checkout main")).toEqual([{ tree: "/r" }]);
  expect(paths("git switch main")).toEqual([{ tree: "/r" }]);
  expect(paths("git clean -fdx")).toEqual([{ tree: "/r" }]);
  expect(paths("git -C sub clean -fd")).toEqual([{ tree: "/r/sub" }]);
  expect(paths("git checkout -b feature")).toEqual([]);
  expect(paths("git switch -c feature")).toEqual([]);
  expect(paths("git clean -n")).toEqual([]);
  expect(paths("git stash list")).toEqual([]);
  expect(paths("git restore --staged .")).toEqual([]);
});

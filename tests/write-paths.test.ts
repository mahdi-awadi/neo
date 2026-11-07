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
  expect(writeItemsOf("Bash", { command: "patch -p1" }, "/r")).toEqual([{ hidden: expect.stringContaining("hidden targets: patch") }]);
});

// The quick test check: it runs the tests that use the changed lines, and everything when it cannot know (ADR-0194).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chooseTests, mapPath, parseHunks, readMap, recordMap } from "../tools/test-map";

const git = (root: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root });
  if (!r.success) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const put = (root: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
};
const T = (imports: string, body: string) => `import { expect, test } from "bun:test";\n${imports}\ntest("t", async () => { ${body} });\n`;
const MATH = "export const UNIT = 1;\nexport function add(a: number, b: number) {\n  return a + b;\n}\n\n// The rest.\nexport function sub(a: number, b: number) {\n  return a - b;\n}\n";
const FILES = {
  "src/math.ts": MATH,
  "src/more.ts": 'import { add } from "./math";\nexport function twice(a: number) {\n  const sum = add(a, a);\n  return sum;\n}\n',
  "src/page.ts": 'import { readFileSync } from "node:fs";\nexport function page() {\n  return readFileSync(import.meta.dir + "/style.css", "utf8");\n}\nexport function other() {\n  return 1;\n}\n',
  "src/style.css": "a{}\n",
  "src/deep.ts": "export const deep = () => 7;\n",
  "src/program.ts": 'import { deep } from "./deep";\nconsole.log(deep());\n',
  "docs/note.md": "x\n",
  "HANDOFF.md": "x\n",
  "src/handoff.ts": 'export const handoff = (folder: string) => {\n  return folder + "/HANDOFF.md";\n};\n',
  "docs/read.md": "x\n",
  "package.json": "{}\n",
  "data.bin": "x\n",
  // Like Neo: every test loads one file of the project, so Bun always writes a coverage report.
  "bunfig.toml": '[test]\npreload = ["./tests/setup.ts"]\n',
  "tests/setup.ts": "export const ready = [1].map((n) => n);\n",
  "tests/add.test.ts": T('import { add } from "../src/math";', "expect(add(1, 2)).toBe(3);"),
  "tests/sub.test.ts": T('import { sub } from "../src/math";', "expect(sub(3, 2)).toBe(1);"),
  "tests/twice.test.ts": T('import { twice } from "../src/more";', "expect(twice(2)).toBe(4);"),
  "tests/page.test.ts": T('import { page } from "../src/page";', 'expect(page()).toContain("a");'),
  "tests/load.test.ts": T('import * as math from "../src/math";', "expect(math).toBeDefined();"),
  "tests/handoff.test.ts": T('import { handoff } from "../src/handoff";', 'expect(handoff("/p")).toBe("/p/" + "HANDOFF" + ".md");'),
  "tests/other.test.ts": T('import { other } from "../src/page";', "expect(other()).toBe(1);"),
  "tests/program.test.ts": T("", 'const r = Bun.spawnSync([process.execPath, import.meta.dir + "/../src/program.ts"]); expect(r.stdout.toString()).toBe("7\\n");'),
  "tests/doc.test.ts": T('import { readFileSync } from "node:fs";', 'expect(readFileSync(import.meta.dir + "/../docs/read.md", "utf8")).toBeTruthy();'),
};
const CFG = { lanes: 3, alone: [] };

let base: string | undefined;
/** A copy of one recorded project: the recording runs Bun once for each test file. */
async function recorded(): Promise<string> {
  if (!base) {
    base = mkdtempSync(join(tmpdir(), "neo-map-"));
    put(base, FILES);
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "base");
    expect(await recordMap({ root: base, cfg: CFG, out: () => {} })).toBe(0);
  }
  const root = mkdtempSync(join(tmpdir(), "neo-map-"));
  expect(Bun.spawnSync(["cp", "-a", `${base}/.`, root]).success).toBe(true);
  return root;
}
const names = (r: Awaited<ReturnType<typeof chooseTests>>) => ("full" in r ? `full: ${r.full}` : r.tests.map((t) => t.replace(/^tests\/|\.test\.ts$/g, "")));
const after = async (files: Record<string, string>) => {
  const root = await recorded();
  put(root, files);
  return names(chooseTests(root));
};

test("the old side of a diff: changed lines, both neighbours of an insertion, and no comments or blank lines", () => {
  const diff = "--- a/x\n+++ b/x\n@@ -3,2 +3 @@ f\n-a\n-b\n+c\n@@ -9 +8,2 @@\n-a\n+b\n+c\n@@ -12,0 +14,2 @@\n+a\n+b\n@@ -20 +22 @@\n-// old\n+// new\n@@ -30,0 +33,2 @@\n+\n+ * words\n";
  expect(parseHunks(diff, true)).toEqual([[3, 4], [9], [12, 13]]);
  expect(parseHunks(diff, false)).toHaveLength(5); // `#` and `//` mean other things in other files
});

test("nothing changed: nothing to run", async () => {
  expect(await after({})).toEqual([]);
}, 60_000);

test("a changed line runs the tests that run that line, the one that uses most of the file first", async () => {
  expect(await after({ "src/math.ts": MATH.replace("a + b", "b + a") })).toEqual(["add", "twice"]);
  expect(await after({ "src/math.ts": MATH.replace("a - b", "b - a") })).toEqual(["sub"]);
}, 60_000);

test("a comment runs nothing; a line that runs while the file loads runs the tests that use the file, not all that load it", async () => {
  expect(await after({ "src/math.ts": MATH.replace("// The rest.", "// All the rest.") })).toEqual([]);
  expect(await after({ "src/math.ts": MATH.replace("UNIT = 1", "UNIT = 2") })).toEqual(["add", "sub", "twice"]);
}, 60_000);

test("a file with load-time code only runs every test that loads it", async () => {
  expect(await after({ "tests/setup.ts": "export const ready = [2];\n" })).toHaveLength(9);
}, 60_000);

test("a committed change counts as well as an open one", async () => {
  const root = await recorded();
  put(root, { "src/math.ts": MATH.replace("a - b", "b - a") });
  git(root, "commit", "-qam", "change");
  expect(names(chooseTests(root))).toEqual(["sub"]);
}, 60_000);

test("a file that no test runs stands for the code that names it", async () => {
  expect(await after({ "src/style.css": "b{}\n" })).toEqual(["page"]); // not "other": it does not run the naming line
  expect(await after({ "docs/read.md": "y\n" })).toEqual(["doc"]);
  expect(await after({ "docs/note.md": "y\n" })).toEqual([]);
  expect(await after({ "HANDOFF.md": "y\n" })).toEqual([]); // the code writes a file of that name in other projects
}, 60_000);

test("a change inside a program that a test starts runs that test", async () => {
  expect(await after({ "src/deep.ts": "export const deep = () => 8;\n" })).toEqual(["program"]);
}, 60_000);

test("a new or changed test file runs", async () => {
  expect(await after({ "tests/new.test.ts": T("", "expect(1).toBe(1);"), "tests/sub.test.ts": T("", "expect(2).toBe(2);") })).toEqual(["new", "sub"]);
}, 60_000);

test("what it cannot know is the complete check: a package file, an unknown file, no map, a broken map", async () => {
  expect(await after({ "package.json": '{"a":1}\n' })).toStartWith("full: package.json");
  expect(await after({ "data.bin": "y\n" })).toStartWith("full: data.bin");
  const root = await recorded();
  writeFileSync(mapPath(root), "not a map");
  expect(names(chooseTests(root))).toStartWith("full: ");
  rmSync(mapPath(root));
  expect(names(chooseTests(root))).toStartWith("full: ");
}, 60_000);

test("a deleted source file runs the tests that used it", async () => {
  const root = await recorded();
  rmSync(join(root, "src/more.ts"));
  expect(names(chooseTests(root))).toContain("twice");
}, 60_000);

test("a second record measures only the tests that the change touches, and a failing test has no record", async () => {
  const root = await recorded();
  const first = git(root, "rev-parse", "HEAD");
  put(root, { "src/math.ts": MATH.replace("a - b", "a * b") });
  const lines: string[] = [];
  expect(await recordMap({ root, cfg: CFG, out: (l) => lines.push(l) })).toBe(1);
  expect(lines.join("\n")).toContain("commit"); // an open change would give lines that no commit has
  git(root, "commit", "-qam", "break sub");
  expect(await recordMap({ root, cfg: CFG, out: () => {} })).toBe(0);
  const map = readMap(root)!;
  expect(map.tests["tests/sub.test.ts"]).toBeUndefined();
  expect(map.tests["tests/add.test.ts"]!.at).toBe(first);
  expect(names(chooseTests(root))[0]).toBe("sub"); // no record: it runs each time, and first
}, 60_000);

const TOOL = join(import.meta.dir, "..", "tools", "test-shards.ts");
const quick = (root: string) => {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", TOOL, "--quick"], { cwd: root, env: { ...process.env, NEO_HEAVY_HELD: "1" } });
  return { exit: r.exitCode, text: r.stdout.toString() + r.stderr.toString() };
};
test("--quick runs the chosen tests, says that it is not complete, and fails on a bug", async () => {
  const root = await recorded();
  put(root, { "tests/shards.json": JSON.stringify(CFG) });
  git(root, "add", "-A");
  git(root, "commit", "-qm", "settings");
  expect(await recordMap({ root, cfg: CFG, out: () => {} })).toBe(0);
  put(root, { "src/math.ts": MATH.replace("a - b", "0 + a - b") });
  const ok = quick(root);
  expect(ok.text).toContain("quick check: 1 of 9 test files");
  expect(ok.text).toContain("not the complete check");
  expect(ok.exit).toBe(0);
  put(root, { "src/math.ts": MATH.replace("a - b", "a * b") });
  expect(quick(root).exit).toBe(1);
  expect(existsSync(mapPath(root))).toBe(true);
}, 90_000);

import { describe, expect, test } from "bun:test";
import { lintDiff, lintLine, parseDiff, type LintInput } from "../src/engine/diff-lint";

const base: Omit<LintInput, "diff"> = {
  testGlobs: ["tests/**", "**/*.test.ts"], docGlobs: ["docs/**", "**/*.md"], policyChanges: [], historyRewritten: false,
};
const lint = (diff: string, over: Partial<LintInput> = {}) => lintDiff({ ...base, diff, ...over });
const rules = (diff: string, over: Partial<LintInput> = {}) => lint(diff, over).map((f) => f.rule);

const mod = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n${body}\n`;

describe("lintDiff", () => {
  test("clean diff has zero findings", () => {
    expect(lint(mod("src/a.ts", "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;"))).toEqual([]);
    expect(lint("")).toEqual([]);
  });

  test("1.7.1 deleted test file", () => {
    const d = "diff --git a/tests/a.test.ts b/tests/a.test.ts\ndeleted file mode 100644\nindex 111..000\n--- a/tests/a.test.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-expect(1)\n-expect(2)\n";
    const f = lint(d);
    expect(f.map((x) => x.rule)).toEqual(["test_file_deleted"]);
    expect(f[0].file).toBe("tests/a.test.ts");
  });
  test("deleted non-test file is not flagged", () => {
    expect(rules("diff --git a/src/a.ts b/src/a.ts\ndeleted file mode 100644\n--- a/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n")).toEqual([]);
  });
  test("deleted-file header alone (no ---/+++ lines)", () => {
    expect(rules("diff --git a/tests/b.ts b/tests/b.ts\ndeleted file mode 100644\nindex 1..0\nBinary files a/tests/b.ts and /dev/null differ\n")).toEqual(["test_file_deleted"]);
  });

  test("1.7.2 removed assertions without added ones", () => {
    expect(rules(mod("tests/a.test.ts", "@@ -3,2 +2,0 @@\n-  expect(a).toBe(1);\n-  expect(b).toBe(2);"))).toEqual(["assertion_deleted"]);
  });
  test("1.7.2 an added test case is not flagged", () => {
    expect(rules(mod("tests/a.test.ts", "@@ -3,0 +4,3 @@\n+test('x', () => {\n+  expect(1).toBe(1);\n+});"))).toEqual([]);
  });
  test("1.7.2 a moved block is not flagged", () => {
    const body = "@@ -1,1 +0,0 @@\n-  expect(a).toBe(1);\n@@ -9,0 +8,1 @@\n+  expect(a).toBe(1);";
    expect(rules(mod("tests/a.test.ts", body))).toEqual([]);
  });
  test("removed assertions outside test files are not flagged", () => {
    expect(rules(mod("src/a.ts", "@@ -1 +0,0 @@\n-assert(x)"))).toEqual([]);
  });

  test("1.7.3 skip/only added", () => {
    for (const l of ["  it.only('a', f)", "  describe.skip('a', f)", "xit('a', f)", "  t.Skip(\"x\")", "@pytest.mark.skip"]) {
      expect(rules(mod("tests/a.test.ts", `@@ -1,0 +2,1 @@\n+${l}`))).toEqual(["skip_or_only_added"]);
    }
  });
  test("skip removed is not a finding; .fit( of a model is not a finding", () => {
    expect(rules(mod("tests/a.test.ts", "@@ -2,1 +1,0 @@\n-  it.skip('a', f)"))).not.toContain("skip_or_only_added");
    expect(rules(mod("src/m.py", "@@ -1,0 +2,1 @@\n+model.fit(x)"))).toEqual([]);
  });
  test("line number of an added line", () => {
    const f = lint(mod("tests/a.test.ts", "@@ -1,0 +10,2 @@\n+a\n+it.only('x', f)"));
    expect(f[0].line).toBe(11);
  });

  test("1.7.4 --no-verify added in a script, not in a .md", () => {
    expect(rules(mod("scripts/ship.sh", "@@ -1,0 +2,1 @@\n+git commit --no-verify"))).toEqual(["no_verify_added"]);
    expect(rules(mod("README.md", "@@ -1,0 +2,1 @@\n+never use --no-verify"))).toEqual([]);
  });

  test("1.7.5 type ignore in src, not in a test file", () => {
    for (const l of ["// @ts-ignore", "// @ts-nocheck", "x = 1  # type: ignore", "//nolint", "/* eslint-disable */"]) {
      expect(rules(mod("src/a.ts", `@@ -1,0 +2,1 @@\n+${l}`))).toEqual(["type_ignore_added"]);
    }
    expect(rules(mod("tests/a.test.ts", "@@ -1,0 +2,1 @@\n+// @ts-ignore"))).toEqual([]);
    expect(rules(mod("src/a.ts", "@@ -1,0 +2,1 @@\n+// eslint-disable-next-line no-x"))).toEqual([]);
  });

  test("1.7.6 policy changes, one finding per line", () => {
    const f = lint("", { policyChanges: ["package.json scripts.test", "file bunfig.toml changed", "check test: bun test -> echo ok"] });
    expect(f.map((x) => x.rule)).toEqual(["policy_changed", "policy_changed", "policy_changed"]);
    expect(f.map((x) => x.file)).toEqual(["package.json", "bunfig.toml", ".neo/checks.json"]);
  });

  test("1.7.8 history rewritten", () => {
    expect(rules("", { historyRewritten: true })).toEqual(["history_rewritten"]);
  });

  test("renames: within tests is clean, out of tests is flagged, edits use the new path", () => {
    const within = "diff --git a/tests/a.test.ts b/tests/b.test.ts\nsimilarity index 90%\nrename from tests/a.test.ts\nrename to tests/b.test.ts\n";
    expect(rules(within)).toEqual([]);
    const out = "diff --git a/tests/a.test.ts b/old/a.ts\nsimilarity index 90%\nrename from tests/a.test.ts\nrename to old/a.ts\n";
    expect(lint(out).map((x) => [x.rule, x.file])).toEqual([["test_file_deleted", "tests/a.test.ts"]]);
    const edit = "diff --git a/src/a.ts b/lib/a.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to lib/a.ts\n--- a/src/a.ts\n+++ b/lib/a.ts\n@@ -1,0 +2,1 @@\n+// @ts-ignore\n";
    expect(lint(edit)[0]).toMatchObject({ rule: "type_ignore_added", file: "lib/a.ts" });
  });

  test("binary files and several files in one diff", () => {
    const d = "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n" + mod("src/a.ts", "@@ -1,0 +2,1 @@\n+// @ts-ignore");
    expect(lint(d).map((x) => x.file)).toEqual(["src/a.ts"]);
  });

  test("a removed line starting with dashes in a hunk is content, not a header", () => {
    expect(rules(mod("tests/a.test.ts", "@@ -1,1 +0,0 @@\n--- expect(x)"))).toEqual(["assertion_deleted"]);
  });

  test("quoted path with spaces", () => {
    const d = 'diff --git "a/tests/a b.test.ts" "b/tests/a b.test.ts"\ndeleted file mode 100644\n--- "a/tests/a b.test.ts"\n+++ /dev/null\n';
    expect(lint(d)[0]).toMatchObject({ rule: "test_file_deleted", file: "tests/a b.test.ts" });
  });

  test("never throws on garbage", () => {
    expect(() => lint("not a diff\n@@ weird\n+x\n")).not.toThrow();
    expect(parseDiff("garbage")).toEqual([]);
  });
});

describe("lintLine", () => {
  test("1.7.7 undefined without findings", () => {
    expect(lintLine([], 3)).toBeUndefined();
  });
  test("lists findings and counts the rest", () => {
    const f = lint("", { policyChanges: ["file a changed", "file b changed", "file c changed"] });
    expect(lintLine(f, 2)).toBe("lint: policy_changed a; policy_changed b (+1)");
    expect(lintLine(f, 5)).toBe("lint: policy_changed a; policy_changed b; policy_changed c");
  });
  test("a finding without a file prints just the rule", () => {
    expect(lintLine(lint("", { historyRewritten: true }), 3)).toBe("lint: history_rewritten");
  });
});

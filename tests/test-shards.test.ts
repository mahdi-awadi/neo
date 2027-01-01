// The sharded test check (GitHub #18): every test file runs once, or the check fails.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCoverage, listTests, readShardCfg, splitTests } from "../tools/test-shards";

const suite = (file: string, tests = 1, failures = 0) => `<testsuite name="${file}" file="${file}" tests="${tests}" failures="${failures}"></testsuite>`;
const report = (...s: string[]) => `<?xml version="1.0"?><testsuites name="bun test">${s.join("")}</testsuites>`;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "neo-shards-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("every file lands in exactly one shard, and a new file needs no list", () => {
  const files = ["tests/a.test.ts", "tests/b.test.ts", "tests/c-browser.test.ts", "tests/d.e2e.test.ts", "tests/new.test.ts"];
  const shards = splitTests(files, { shards: 3, together: ["tests/*browser*.test.ts", "tests/*.e2e.test.ts"] });
  expect(shards).toHaveLength(3);
  expect(shards.flat().sort()).toEqual(files);
  expect(shards.filter((s) => s.some((f) => /browser|e2e/.test(f)))).toEqual([["tests/c-browser.test.ts", "tests/d.e2e.test.ts"]]);
});

test("more shards than files leaves no empty shard; one shard takes all", () => {
  expect(splitTests(["tests/a.test.ts"], { shards: 4, together: [] })).toEqual([["tests/a.test.ts"]]);
  expect(splitTests(["tests/a.test.ts", "tests/b.e2e.test.ts"], { shards: 1, together: ["tests/*.e2e.test.ts"] })).toEqual([["tests/a.test.ts", "tests/b.e2e.test.ts"]]);
});

test("a file without a result is missing; a shard without a report misses all its files", () => {
  const a = report(suite("tests/a.test.ts"));
  expect(checkCoverage(["tests/a.test.ts", "tests/b.test.ts"], [a, undefined]).missing).toEqual(["tests/b.test.ts"]);
  expect(checkCoverage(["tests/a.test.ts"], [a, a]).repeated).toEqual(["tests/a.test.ts"]);
  expect(checkCoverage([], [a]).unexpected).toEqual(["tests/a.test.ts"]);
  expect(checkCoverage(["tests/a.test.ts"], [report(suite("tests/a.test.ts", 0))]).missing).toEqual(["tests/a.test.ts"]);
});

test("a suite with failures is failed; nested suites of one file count once; escaped names are read", () => {
  expect(checkCoverage(["tests/a.test.ts"], [report(suite("tests/a.test.ts", 2, 1))]).failed).toEqual(["tests/a.test.ts"]);
  const nested = report(`<testsuite name="x" file="tests/a&amp;b.test.ts" tests="2" failures="0">${suite("tests/a&amp;b.test.ts")}</testsuite>`);
  expect(checkCoverage(["tests/a&b.test.ts"], [nested])).toEqual({ missing: [], repeated: [], unexpected: [], failed: [] });
});

test("the shard file is checked: 1 to 16 shards and string globs", () => {
  expect(readShardCfg('{"shards":4,"together":["tests/*.e2e.test.ts"]}')).toEqual({ shards: 4, together: ["tests/*.e2e.test.ts"] });
  for (const bad of ["", "{}", '{"shards":0,"together":[]}', '{"shards":17,"together":[]}', '{"shards":1.5,"together":[]}', '{"shards":2,"together":[1]}', '{"shards":2}']) expect(() => readShardCfg(bad)).toThrow("tests/shards.json");
});

test("the inventory has each test file name that Bun runs, and nothing else", () => {
  const root = project({ "tests/a.test.ts": "", "tests/sub/b_test.tsx": "", "tests/c.spec.js": "", "tests/d_spec.mjs": "", "tests/helper.ts": "", "tests/node_modules/x.test.ts": "", "src/e.test.ts": "" });
  expect(listTests(root)).toEqual(["tests/a.test.ts", "tests/c.spec.js", "tests/d_spec.mjs", "tests/sub/b_test.tsx"]);
});

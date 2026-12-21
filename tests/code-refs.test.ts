import { describe, expect, test } from "bun:test";
import { findCodeRefs, lineWindowState } from "../src/engine/history/code-refs";

const ROOT = "/home";
const lines = (n: number, tag = "l") => Array.from({ length: n }, (_, i) => `${tag}${i + 1}`);

describe("findCodeRefs", () => {
  test("a relative path with a line range belongs to the entry's project", () => {
    expect(findCodeRefs("see src/a.ts:10-12 for it", "neo", ROOT)).toEqual([{ project: "neo", path: "src/a.ts", from: 10, to: 12 }]);
  });
  test("one line, and a whole file", () => {
    expect(findCodeRefs("src/a.ts:7 and docs/x.md.", "neo", ROOT)).toEqual([
      { project: "neo", path: "src/a.ts", from: 7, to: 7 },
      { project: "neo", path: "docs/x.md", from: 0, to: 0 },
    ]);
  });
  test("P.4 an absolute path under the work root maps to its project", () => {
    expect(findCodeRefs("fix /home/waselni/src/x.ts:5 now", "neo", ROOT)).toEqual([{ project: "waselni", path: "src/x.ts", from: 5, to: 5 }]);
    expect(findCodeRefs("fix /home/waselni/src/x.ts:5", undefined, "/home/")).toHaveLength(1);
  });
  test("an absolute path outside the work root is ignored", () => {
    expect(findCodeRefs("/etc/nginx/nginx.conf and /homestead/a/b.ts", "neo", ROOT)).toEqual([]);
  });
  test("a relative path with no own project is dropped", () => {
    expect(findCodeRefs("src/a.ts:1", undefined, ROOT)).toEqual([]);
  });
  test("urls, traversal, versions and bare words are not paths", () => {
    const t = "https://example.com/a/b.ts ../x/y.ts a/../b.ts v1.2.3 e.g. file.ts 3.5/4.5 a/b.123";
    expect(findCodeRefs(t, "neo", ROOT)).toEqual([]);
  });
  test("duplicates collapse, order of first appearance kept; a reversed range is swapped", () => {
    expect(findCodeRefs("src/a.ts:3 then src/a.ts:3, src/b.ts:9-4", "neo", ROOT)).toEqual([
      { project: "neo", path: "src/a.ts", from: 3, to: 3 },
      { project: "neo", path: "src/b.ts", from: 4, to: 9 },
    ]);
  });
  test("a path in backticks, brackets and quotes; dotted directories", () => {
    expect(findCodeRefs("(`.github/workflows/ci.yml`) \"src/a.ts:2\"", "neo", ROOT).map((r) => r.path)).toEqual([".github/workflows/ci.yml", "src/a.ts"]);
  });
  test("a huge text of non-matches stays fast and empty", () => {
    expect(findCodeRefs("a/".repeat(50_000), "neo", ROOT)).toEqual([]);
  });
});

describe("lineWindowState (P.3)", () => {
  const anchor = lines(20);
  test("a matching window and a distinct first line do not scan the rest of a large file", () => {
    let reads = 0;
    const body = Array.from({ length: 10_000 }, (_, i) => "line " + i);
    const tracked = (rows: string[]) => new Proxy(rows, { get(target, key, self) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, self);
    } });
    const head = body.slice();
    head[0] = "changed";
    head[9875] += " \t\r";
    expect(lineWindowState(tracked(body), tracked(head), 9875, 9877)).toEqual({ state: "ok" });
    expect(lineWindowState(tracked(body), tracked(head), 0, 0)).toEqual({ state: "changed" });
    expect(reads).toBeLessThan(20);
  });
  test("equally near moves prefer the earlier line and ignore trailing Unicode spaces", () => {
    expect(lineWindowState(["x", "needle", "y"], ["needle\u2002", "x", "needle"], 2, 2))
      .toEqual({ state: "moved", nowFrom: 1, nowTo: 1 });
  });
  test("no change is ok", () => {
    expect(lineWindowState(anchor, [...anchor], 10, 12)).toEqual({ state: "ok" });
  });
  test("an edit inside the window is changed", () => {
    const head = [...anchor];
    head[10] = "edited";
    expect(lineWindowState(anchor, head, 10, 12)).toEqual({ state: "changed" });
  });
  test("lines inserted above → moved with the new lines", () => {
    const head = ["x", "y", "z", ...anchor];
    expect(lineWindowState(anchor, head, 10, 12)).toEqual({ state: "moved", nowFrom: 13, nowTo: 15 });
  });
  test("an edit elsewhere keeps the window ok", () => {
    const head = [...anchor];
    head[0] = "other";
    expect(lineWindowState(anchor, head, 10, 12).state).toBe("ok");
  });
  test("a deleted file is gone", () => {
    expect(lineWindowState(anchor, undefined, 10, 12)).toEqual({ state: "gone" });
    expect(lineWindowState(anchor, undefined, 0, 0)).toEqual({ state: "gone" });
  });
  test("no anchor content is unknown (never stale)", () => {
    expect(lineWindowState(undefined, anchor, 10, 12)).toEqual({ state: "unknown" });
    expect(lineWindowState(undefined, undefined, 10, 12)).toEqual({ state: "unknown" });
  });
  test("a window past the end of the anchor file, or all blank, is unknown", () => {
    expect(lineWindowState(anchor, anchor, 30, 31)).toEqual({ state: "unknown" });
    expect(lineWindowState(["a", "", "  ", "b"], ["b"], 2, 3)).toEqual({ state: "unknown" });
  });
  test("trailing spaces and CR are ignored", () => {
    expect(lineWindowState(["a  ", "b\r"], ["a", "b"], 1, 2)).toEqual({ state: "ok" });
  });
  test("the match nearest the old place wins when the block repeats", () => {
    const a = ["p", "q", "r", "s"];
    const head = ["p", "q", "r", "s", "n", "p", "q", "r", "s"];
    expect(lineWindowState(a, head, 1, 2)).toEqual({ state: "ok" });
    const head2 = ["n", "n", "p", "q", "n", "p", "q"];
    expect(lineWindowState(a, head2, 1, 2)).toEqual({ state: "moved", nowFrom: 3, nowTo: 4 });
  });
  test("a whole-file reference: equal is ok, different is changed, a pure shift is not moved", () => {
    expect(lineWindowState(anchor, [...anchor], 0, 0)).toEqual({ state: "ok" });
    expect(lineWindowState(anchor, ["x", ...anchor], 0, 0)).toEqual({ state: "changed" });
  });
  test("an empty head file with a line window is changed", () => {
    expect(lineWindowState(anchor, [], 10, 12)).toEqual({ state: "changed" });
  });
});

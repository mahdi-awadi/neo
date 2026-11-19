import { describe, expect, test } from "bun:test";
import {
  normaliseFinding, oldSideRanges, permuteHunks, resolveOpen, shares, vote, type FindingLike, type FindingRow,
} from "../src/engine/review-findings";

const K = { lineSlack: 3, textJaccard: 0.6 };
const fl = (text: string, file?: string, line?: number, severity = "major"): FindingLike => ({ text, severity, ...(file ? { file } : {}), ...(line ? { line } : {}) });

describe("normaliseFinding", () => {
  test("drops numbers, hex, paths, punctuation", () => {
    expect(normaliseFinding("Bug at src/a.ts:42 — fails with 0xdeadbeef and abc1234def, 3 times!")).toBe("bug at fails with and times");
    expect(normaliseFinding("  Missing   CHECK, again. ")).toBe("missing check again");
    expect(normaliseFinding("defaced value")).toBe("defaced value");
    expect(normaliseFinding("see a.ts line 9")).toBe("see line");
  });
});

describe("shares", () => {
  test("S9.2 same file and lines within slack", () => {
    expect(shares(fl("x", "a.ts", 10), fl("totally other", "a.ts", 13), K)).toBe(true);
    expect(shares(fl("x", "a.ts", 10), fl("x", "a.ts", 14), K)).toBe(false);
    expect(shares(fl("x", "a.ts", 10), fl("x", "b.ts", 10), K)).toBe(false);
  });
  test("S9.2 by Jaccard when a file is missing", () => {
    expect(shares(fl("the total is wrong when empty"), fl("The total is wrong when empty!", "a.ts", 5), K)).toBe(true);
    expect(shares(fl("the total is wrong"), fl("unrelated words entirely here", "a.ts", 5), K)).toBe(false);
    expect(shares(fl("the total is wrong when empty", "a.ts"), fl("the total is wrong when empty", "a.ts", 50), K)).toBe(true);
  });
});

describe("oldSideRanges", () => {
  test("parses -U0 hunks, new and deleted files", () => {
    const d = [
      "diff --git a/src/a.ts b/src/a.ts", "index 1..2 100644", "--- a/src/a.ts", "+++ b/src/a.ts",
      "@@ -10,2 +10,3 @@", "-x", "-y", "+a", "+b", "+c", "@@ -30 +31,0 @@", "-z",
      "diff --git a/src/new.ts b/src/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/src/new.ts", "@@ -0,0 +1,2 @@", "+q", "+r",
      "diff --git a/src/gone.ts b/src/gone.ts", "deleted file mode 100644", "--- a/src/gone.ts", "+++ /dev/null", "@@ -1,3 +0,0 @@", "-1", "-2", "-3",
      "diff --git a/src/ins.ts b/src/ins.ts", "--- a/src/ins.ts", "+++ b/src/ins.ts", "@@ -5,0 +6,2 @@", "+i", "+j",
    ].join("\n");
    const r = oldSideRanges(d);
    expect(r.get("src/a.ts")).toEqual([[10, 11], [30, 30]]);
    expect(r.get("src/gone.ts")).toBe("deleted");
    expect(r.has("src/new.ts")).toBe(false);
    expect(r.get("src/ins.ts")).toEqual([[5, 6]]);
  });
});

describe("resolveOpen", () => {
  const row = (id: number, text: string, file?: string, line?: number): FindingRow => ({ ...fl(text, file, line), id, norm: normaliseFinding(text) });
  test("S9.1 fixed / persisted / dropped", () => {
    const changed = oldSideRanges(["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -10,2 +10,2 @@", "-x", "-y", "+a", "+b"].join("\n"));
    const open = [row(1, "null deref", "a.ts", 10), row(2, "still wrong", "a.ts", 11), row(3, "elsewhere", "b.ts", 4), row(4, "far in changed file", "a.ts", 200)];
    const next = [fl("still wrong", "a.ts", 14)];
    expect(resolveOpen(open, next, changed, K)).toEqual([
      { id: 1, status: "fixed" }, { id: 2, status: "persisted" }, { id: 3, status: "dropped" }, { id: 4, status: "dropped" },
    ]);
  });
  test("deleted file counts as fixed; a finding with no line in a changed file is fixed", () => {
    const changed = oldSideRanges(["diff --git a/g.ts b/g.ts", "--- a/g.ts", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b"].join("\n"));
    expect(resolveOpen([row(1, "bad", "g.ts", 2), row(2, "bad file", "g.ts")], [], changed, K).map((r) => r.status)).toEqual(["fixed", "fixed"]);
  });
});

describe("permuteHunks", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
    "@@ -1 +1 @@", "-a1", "+a2", "@@ -10 +10 @@", "-b1", "+b2", "@@ -20 +20 @@", "-c1", "+c2", "@@ -30 +30 @@", "-d1", "+d2",
    "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -5 +5 @@", "-e1", "+e2",
    "[diff cut]",
  ].join("\n");
  const hunks = (d: string) => d.split("\n").filter((l) => l.startsWith("@@") || /^[-+][a-e]\d$/.test(l));
  test("S9.3 keeps hunks, stable per seed, differs for >= 3 hunks", () => {
    const p1 = permuteHunks(diff, "o1:1");
    expect(permuteHunks(diff, "o1:1")).toBe(p1);
    expect(p1.split("\n").sort()).toEqual(diff.split("\n").sort());
    expect(p1.endsWith("[diff cut]")).toBe(true);
    expect(p1.startsWith("diff --git")).toBe(true);
    // every hunk header is still followed by its own two body lines
    const l = p1.split("\n");
    l.forEach((x, i) => { if (x.startsWith("@@")) expect(l[i + 1]![0] === "-" && l[i + 2]![0] === "+").toBe(true); });
    const seeds = ["o1:1", "o1:2", "o1:3", "o1:4"].map((s) => permuteHunks(diff, s));
    expect(new Set(seeds).size).toBeGreaterThan(1);
    expect(hunks(p1).length).toBe(hunks(diff).length);
  });
  test("fewer than 2 hunks, or no hunks, is unchanged", () => {
    expect(permuteHunks("not a diff", "s")).toBe("not a diff");
    const one = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1 +1 @@", "-x", "+y"].join("\n");
    expect(permuteHunks(one, "s")).toBe(one);
  });
});

describe("vote", () => {
  test("keeps 2 of 3, highest severity, drops singletons", () => {
    const p1 = [fl("race in cache", "c.ts", 10, "major"), fl("typo only me", "z.ts", 1)];
    const p2 = [fl("cache race condition", "c.ts", 11, "blocker")];
    const p3 = [fl("something else entirely", "q.ts", 99)];
    const r = vote([p1, p2, p3], { ...K, quorum: 2 });
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]).toMatchObject({ severity: "blocker", file: "c.ts" });
    expect(r.singletons.map((s) => s.text).sort()).toEqual(["something else entirely", "typo only me"]);
  });
  test("two findings in one pass do not make a quorum together", () => {
    const r = vote([[fl("dup", "a.ts", 1), fl("dup", "a.ts", 2)], []], { ...K, quorum: 2 });
    expect(r.kept).toEqual([]);
    expect(r.singletons).toHaveLength(2);
  });
});

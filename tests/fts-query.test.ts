// F.7 (W7 T5): `safeFtsQuery` moved from memory-recall.ts to fts-query.ts. These are its tests, unchanged.
import { test, expect } from "bun:test";
import { safeFtsQuery } from "../src/engine/fts-query";

test("safeFtsQuery default mode is all-words (implicit AND), quotes escaped", () => {
  expect(safeFtsQuery('foo "bar" baz')).toBe('"foo" """bar""" "baz"');
  expect(safeFtsQuery("   ")).toBe('""');
});

test("safeFtsQuery any mode joins with OR", () => {
  expect(safeFtsQuery("alpha beta", { mode: "any" })).toBe('"alpha" OR "beta"');
});

test("safeFtsQuery any mode drops stop words (case-insensitive); only stop words gives the empty query", () => {
  const stop = new Set(["the", "a"]);
  expect(safeFtsQuery("The cat A hat", { mode: "any", stopWords: stop })).toBe('"cat" OR "hat"');
  expect(safeFtsQuery("the a", { mode: "any", stopWords: stop })).toBe('""');
});

test("safeFtsQuery cuts to maxTerms keeping the longest, in original order; quotes escaped", () => {
  expect(safeFtsQuery("a bbbb cc dddddd", { mode: "any", maxTerms: 2 })).toBe('"bbbb" OR "dddddd"');
  expect(safeFtsQuery('x"y', { mode: "any" })).toBe('"x""y"');
});

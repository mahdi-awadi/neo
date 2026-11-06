import { describe, expect, test } from "bun:test";
import {
  ACCEPTANCE_GUIDE,
  acceptanceState,
  governorAllows,
  parseAcceptance,
  quoteArgv,
  type AcceptanceItem,
} from "../src/engine/acceptance";

const allowAll = () => true;
const ctx = { programs: ["bun", "go"], allowed: allowAll };
const auto = (extra: object = {}) => ({ text: "tests pass", kind: "required-auto", check: ["bun", "test", "x"], ...extra });

describe("parseAcceptance (AC 1.9.1)", () => {
  test("a1: accepts the three kinds and numbers ids a1..", () => {
    const r = parseAcceptance([auto(), { text: "looks right", kind: "required-human" }, { text: "fyi", kind: "info" }], ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.items.map((i) => i.id)).toEqual(["a1", "a2", "a3"]);
  });
  test("a2: undefined or empty is an empty list", () => {
    expect(parseAcceptance(undefined, ctx)).toEqual({ ok: true, items: [] });
    expect(parseAcceptance([], ctx)).toEqual({ ok: true, items: [] });
  });
  test("a3: required-auto without check is rejected", () => {
    expect(parseAcceptance([{ text: "t", kind: "required-auto" }], ctx).ok).toBe(false);
  });
  test("a4: check on info or required-human is rejected", () => {
    expect(parseAcceptance([{ text: "t", kind: "info", check: ["bun"] }], ctx).ok).toBe(false);
    expect(parseAcceptance([{ text: "t", kind: "required-human", check: ["bun"] }], ctx).ok).toBe(false);
  });
  test("a5: 11 items rejected, 10 accepted", () => {
    const mk = (n: number) => Array.from({ length: n }, () => ({ text: "t", kind: "info" }));
    expect(parseAcceptance(mk(11), ctx).ok).toBe(false);
    expect(parseAcceptance(mk(10), ctx).ok).toBe(true);
  });
  test("a6: text length 1..300", () => {
    expect(parseAcceptance([{ text: "x".repeat(301), kind: "info" }], ctx).ok).toBe(false);
    expect(parseAcceptance([{ text: "x".repeat(300), kind: "info" }], ctx).ok).toBe(true);
    expect(parseAcceptance([{ text: "", kind: "info" }], ctx).ok).toBe(false);
  });
  test("a7: check bounds 1..20 args, each 1..300 chars, strings only", () => {
    expect(parseAcceptance([auto({ check: [] })], ctx).ok).toBe(false);
    expect(parseAcceptance([auto({ check: Array(21).fill("bun") })], ctx).ok).toBe(false);
    expect(parseAcceptance([auto({ check: ["bun", ""] })], ctx).ok).toBe(false);
    expect(parseAcceptance([auto({ check: ["bun", "x".repeat(301)] })], ctx).ok).toBe(false);
    expect(parseAcceptance([auto({ check: ["bun", 3] })], ctx).ok).toBe(false);
  });
  test("a8: a program outside the policy is rejected", () => {
    const r = parseAcceptance([auto({ check: ["cargo", "test"] })], ctx);
    expect(r.ok).toBe(false);
  });
  test("a9: a command the governor does not allow is rejected", () => {
    const r = parseAcceptance([auto()], { programs: ["bun"], allowed: () => false });
    expect(r.ok).toBe(false);
  });
  test("a10: any auto item with no accepted policy is rejected, human and info still pass", () => {
    const none = { programs: undefined, allowed: allowAll };
    const r = parseAcceptance([auto()], none);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toContain("required-human or info");
    expect(parseAcceptance([{ text: "t", kind: "required-human" }, { text: "u", kind: "info" }], none).ok).toBe(true);
  });
  test("a11: non-array, bad kind and non-object entries are rejected with problems", () => {
    expect(parseAcceptance("x", ctx).ok).toBe(false);
    expect(parseAcceptance([{ text: "t", kind: "nope" }], ctx).ok).toBe(false);
    expect(parseAcceptance([null], ctx).ok).toBe(false);
  });
  test("a12: all problems are collected", () => {
    const r = parseAcceptance([{ text: "", kind: "info" }, { text: "t", kind: "required-auto" }], ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.length).toBeGreaterThanOrEqual(2);
  });
  test("a13: the injected allowed() gets the argv", () => {
    const seen: string[][] = [];
    parseAcceptance([auto()], { programs: ["bun"], allowed: (a) => (seen.push(a), true) });
    expect(seen).toEqual([["bun", "test", "x"]]);
  });
});

describe("governorAllows (real governor)", () => {
  const allows = governorAllows("/tmp/some-project");
  test("a14: bun test x allowed when bun is a policy program", () => {
    const r = parseAcceptance([auto()], { programs: ["bun"], allowed: allows });
    expect(r.ok).toBe(true);
  });
  test("a15: curl and rm -rf are refused", () => {
    expect(allows(["curl", "https://example.com"])).toBe(false);
    expect(allows(["rm", "-rf", "x"])).toBe(false);
    const r = parseAcceptance([auto({ check: ["curl", "http://x"] })], { programs: ["curl"], allowed: allows });
    expect(r.ok).toBe(false);
  });
});

describe("quoteArgv", () => {
  test("a16: single-quotes each arg, escaping embedded quotes", () => {
    expect(quoteArgv(["bun", "test", "a b", "it's"])).toBe(`'bun' 'test' 'a b' 'it'\\''s'`);
  });
});

describe("acceptanceState (AC 1.9.4)", () => {
  const items: AcceptanceItem[] = [
    { id: "a1", text: "t", kind: "required-auto", check: ["bun"] },
    { id: "a2", text: "h", kind: "required-human" },
    { id: "a3", text: "i", kind: "info" },
  ];
  test("a17: nothing passed leaves auto and human unmet, info never listed", () => {
    const s = acceptanceState(items, {});
    expect(s.complete).toBe(false);
    expect(s.unmetAuto.map((i) => i.id)).toEqual(["a1"]);
    expect(s.unmetHuman.map((i) => i.id)).toEqual(["a2"]);
  });
  test("a18: complete once both required items have passes", () => {
    const s = acceptanceState(items, { a1: { by: "engine", at: 1, verificationId: 3 }, a2: { by: "operator", at: 2 } });
    expect(s).toEqual({ complete: true, unmetAuto: [], unmetHuman: [] });
  });
  test("a19: info alone never blocks; empty list is complete", () => {
    expect(acceptanceState([items[2]!], {}).complete).toBe(true);
    expect(acceptanceState([], {}).complete).toBe(true);
  });
  test("a20: any recorded pass counts, whoever made it (accept passes operator-side)", () => {
    const s = acceptanceState(items, { a1: { by: "operator", at: 1 }, a2: { by: "engine", at: 1 } });
    expect(s.complete).toBe(true);
  });
});

test("a21: ACCEPTANCE_GUIDE is short", () => {
  expect(ACCEPTANCE_GUIDE.length).toBeLessThanOrEqual(350);
  expect(ACCEPTANCE_GUIDE).toContain("required-auto");
});

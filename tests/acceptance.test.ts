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

// P1b T3 (ADR-0115 spec §4, §5, S7.1-S7.3)
import { agreedRequired, codeEdited, mergeProposal } from "../src/engine/acceptance";

describe("P1b contract helpers", () => {
  const company: AcceptanceItem[] = [{ id: "a1", text: "co", kind: "required-human" }];
  const w = (id: string, text: string, extra: Partial<AcceptanceItem> = {}): AcceptanceItem =>
    ({ id, text, kind: "info", origin: "worker", phase: "agreed", addedAt: 1, ...extra });
  const f = { now: 50, maxItems: 10 };
  const prop = (...t: Array<[string, AcceptanceItem["kind"]]>): AcceptanceItem[] => t.map(([text, kind], i) => ({ id: `a${i + 1}`, text, kind }));

  test("S7.1 worker set replaced before the edit, company items kept", () => {
    const cur = [...company, w("a2", "old")];
    const r = mergeProposal(cur, prop(["new one", "info"], ["new two", "required-human"]), { ...f, codeEdited: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items.map((i) => [i.id, i.text, i.origin ?? "company"])).toEqual([["a1", "co", "company"], ["a2", "new one", "worker"], ["a3", "new two", "worker"]]);
    expect(r.items.slice(1).every((i) => i.phase === "agreed" && i.addedAt === 50)).toBe(true);
    expect(r.added).toEqual(["a2", "a3"]);
  });

  test("S7.2 after the edit only additions, marked late; removal, kind or text change refused", () => {
    const cur = [...company, w("a2", "keep", { kind: "required-human" })];
    const same = { ...f, codeEdited: true };
    const ok = mergeProposal(cur, prop(["keep", "required-human"], ["extra", "info"]), same);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.items.at(-1)).toMatchObject({ id: "a3", text: "extra", origin: "worker", phase: "late", addedAt: 50 });
      expect(ok.items.slice(0, 2)).toEqual(cur);
      expect(ok.added).toEqual(["a3"]);
    }
    expect(mergeProposal(cur, [], same).ok).toBe(false);
    expect(mergeProposal(cur, prop(["keep", "info"]), same).ok).toBe(false);
    expect(mergeProposal(cur, prop(["changed", "required-human"]), same).ok).toBe(false);
  });

  test("P1b T12: a reordered list after the edit keeps every item by id, adds nothing", () => {
    const cur = [...company, w("a2", "first", { kind: "required-human" }), w("a3", "second")];
    const r = mergeProposal(cur, prop(["second", "info"], ["first", "required-human"]), { ...f, codeEdited: true, ids: ["a3", "a2"] });
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.items).toEqual(cur); expect(r.added).toEqual([]); }
  });
  test("P1b T12: a reordered list without ids matches by normalized text; only the new item is late", () => {
    const cur = [...company, w("a2", "First thing", { kind: "required-human" }), w("a3", "second")];
    const r = mergeProposal(cur, prop(["second", "info"], ["new", "info"], ["  first   THING ", "required-human"]), { ...f, codeEdited: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.items.slice(0, 3)).toEqual(cur);
      expect(r.items[3]).toMatchObject({ id: "a4", text: "new", phase: "late" });
      expect(r.added).toEqual(["a4"]);
    }
  });
  test("P1b T12: a known id with changed text or kind is a problem; a re-word without an id is still a problem", () => {
    const cur = [...company, w("a2", "keep", { kind: "required-human" })];
    const same = { ...f, codeEdited: true };
    expect(mergeProposal(cur, prop(["keep it", "required-human"]), { ...same, ids: ["a2"] }).ok).toBe(false);
    expect(mergeProposal(cur, prop(["keep", "info"]), { ...same, ids: ["a2"] }).ok).toBe(false);
    const reword = mergeProposal(cur, prop(["keep, reworded", "required-human"]), same);
    expect(reword.ok).toBe(false);
    if (!reword.ok) expect(reword.problems.join(" ")).toContain("a2: missing");
  });
  test("P1b T12: duplicate texts each match at most once", () => {
    const cur = [...company, w("a2", "same"), w("a3", "same")];
    const one = mergeProposal(cur, prop(["same", "info"]), { ...f, codeEdited: true });
    expect(one.ok).toBe(false); // one of the two is missing
    const two = mergeProposal(cur, prop(["same", "info"], ["same", "info"], ["same", "info"]), { ...f, codeEdited: true });
    expect(two.ok).toBe(true);
    if (two.ok) expect(two.added).toEqual(["a4"]);
  });
  test("P1b T12: an unknown id, an id sent twice, or a changed company item is refused (fail closed); an unchanged echo is fine", () => {
    const cur = [...company, w("a2", "mine")];
    const same = { ...f, codeEdited: true };
    expect(mergeProposal(cur, prop(["mine", "info"], ["x", "info"]), { ...same, ids: ["a2", "a9"] }).ok).toBe(false);
    expect(mergeProposal(cur, prop(["mine", "info"], ["mine", "info"]), { ...same, ids: ["a2", "a2"] }).ok).toBe(false);
    expect(mergeProposal(cur, prop(["co changed", "required-human"], ["mine", "info"]), { ...same, ids: ["a1", "a2"] }).ok).toBe(false);
    for (const ff of [same, { ...f, codeEdited: false }]) {
      const echo = mergeProposal(cur, prop(["co", "required-human"], ["mine", "info"]), { ...ff, ids: ["a1", undefined] });
      expect(echo.ok).toBe(true);
      if (echo.ok) expect(echo.items.map((i) => i.id)).toEqual(["a1", "a2"]);
    }
  });
  test("P1b T12: before the edit a matched own item keeps its id and takes the new text; the rest is replaced", () => {
    const cur = [...company, w("a2", "old"), w("a3", "drop me")];
    const r = mergeProposal(cur, prop(["new", "info"], ["old, better", "required-human"]), { ...f, codeEdited: false, ids: [undefined, "a2"] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.items.map((i) => [i.id, i.text, i.phase])).toEqual([["a1", "co", undefined], ["a3", "new", "agreed"], ["a2", "old, better", "agreed"]]);
      expect(r.added).toEqual(["a3"]);
    }
  });

  test("P1b T12: a late item stays late when the tree later reads clean (never promoted to the contract)", () => {
    const cur = [...company, w("a2", "early"), w("a3", "added late", { phase: "late" })];
    const r = mergeProposal(cur, prop(["early", "info"], ["added late", "info"]), { ...f, codeEdited: false });
    expect(r.ok && r.items.map((i) => [i.id, i.phase])).toEqual([["a1", undefined], ["a2", "agreed"], ["a3", "late"]]);
  });

  test("maxItems caps the merged list", () => {
    const r = mergeProposal(company, prop(["a", "info"], ["b", "info"]), { now: 1, maxItems: 2, codeEdited: false });
    expect(r.ok).toBe(false);
  });

  test("S7.3 codeEdited ignores docs and scratch, counts tests", () => {
    const g = { docs: ["docs/**", "**/*.md"], scratch: [".neo/scratch/**"] };
    expect(codeEdited([], g)).toBe(false);
    expect(codeEdited(["docs/a.md", "README.md", ".neo/scratch/x.ts"], g)).toBe(false);
    expect(codeEdited(["docs/a.md", "tests/a.test.ts"], g)).toBe(true);
    expect(codeEdited(["src/a.ts"], g)).toBe(true);
  });

  test("tester item needs testerKinds; surface and visible only on tester items", () => {
    const t = { text: "page shows title", kind: "required-tester", surface: "ui", visible: true };
    expect(parseAcceptance([t], ctx).ok).toBe(false);
    const ok = parseAcceptance([t], { ...ctx, testerKinds: true });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.items[0]).toEqual({ id: "a1", text: "page shows title", kind: "required-tester", surface: "ui", visible: true });
    expect(parseAcceptance([{ text: "x", kind: "info", surface: "ui" }], { ...ctx, testerKinds: true }).ok).toBe(false);
    expect(parseAcceptance([{ text: "x", kind: "info", visible: true }], { ...ctx, testerKinds: true }).ok).toBe(false);
    expect(parseAcceptance([{ ...t, surface: "cli" }], { ...ctx, testerKinds: true }).ok).toBe(false);
    expect(parseAcceptance([{ ...t, check: ["bun"] }], { ...ctx, testerKinds: true }).ok).toBe(false);
  });

  test("origin and firstId are applied to parsed items", () => {
    const r = parseAcceptance([{ text: "x", kind: "info" }], { ...ctx, origin: "worker", firstId: 4 });
    expect(r).toEqual({ ok: true, items: [{ id: "a4", text: "x", kind: "info", origin: "worker" }] });
  });

  test("old rows read as company + agreed", () => {
    expect(agreedRequired([{ id: "a1", text: "t", kind: "required-human" }])).toBe(1);
    const r = mergeProposal([{ id: "a1", text: "t", kind: "required-human" }], [], { ...f, codeEdited: false });
    expect(r.ok && r.items).toEqual([{ id: "a1", text: "t", kind: "required-human" }]);
  });

  test("agreedRequired ignores info and late", () => {
    expect(agreedRequired([
      { id: "a1", text: "t", kind: "required-auto", check: ["bun"] },
      { id: "a2", text: "t", kind: "required-tester" },
      { id: "a3", text: "t", kind: "info" },
      { id: "a4", text: "t", kind: "required-human", phase: "late" },
    ])).toBe(2);
  });

  test("acceptanceState counts tester items with the engine items", () => {
    const s = acceptanceState([{ id: "a1", text: "t", kind: "required-tester" }], {});
    expect(s.complete).toBe(false);
    expect(s.unmetAuto.map((i) => i.id)).toEqual(["a1"]);
    expect(acceptanceState([{ id: "a1", text: "t", kind: "required-tester" }], { a1: { by: "engine", at: 1 } }).complete).toBe(true);
  });
});

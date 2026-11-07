// W7 T9 (spec §8.2-8.4; acceptance T.5 text half, T.6): the pure trailer set, lines, section, check, finish brief.
import { expect, test } from "bun:test";
import {
  TRAILERS_END, TRAILERS_START, checkTrailers, trailerFinishBrief, trailerLines, trailerSetFor, trailersSection,
  type TrailerValues,
} from "../src/engine/trailers";
import { msgRef } from "../src/engine/trace";

const ORDER = "ab12cd34-ffff-4000-8000-000000000000";
const withTodo = trailerSetFor({ threadId: 5000, todoId: 1189, orderId: ORDER });
const noTodo = trailerSetFor({ threadId: 5000, orderId: ORDER, planId: 77 });
const tv = (p: Partial<TrailerValues> = {}): TrailerValues => ({ trace: [], todo: [], order: [], plan: [], ...p });
const full = (o: Partial<TrailerValues> = {}): TrailerValues =>
  tv({ trace: [msgRef(5000)], todo: ["1189"], plan: ["none"], ...o });

test("set: trace is the thread m-ref; todo wins; plan none by default", () => {
  expect(withTodo).toEqual({ trace: msgRef(5000), todo: 1189, plan: "none" });
  expect(trailerLines(withTodo)).toEqual([`Neo-Trace: ${msgRef(5000)}`, "Neo-Todo: 1189", "Neo-Plan: none"]);
});

test("set: without a todo the order's first 8 hex; plan from the todo's plan", () => {
  expect(noTodo).toEqual({ trace: msgRef(5000), order: "ab12cd34", plan: 77 });
  expect(trailerLines(noTodo)).toEqual([`Neo-Trace: ${msgRef(5000)}`, "Neo-Order: ab12cd34", "Neo-Plan: 77"]);
});

test("section: markers, exact lines, example, and the require sentence only in require", () => {
  const ask = trailersSection(withTodo, "ask");
  expect(ask.startsWith(TRAILERS_START)).toBe(true);
  expect(ask.endsWith(TRAILERS_END)).toBe(true);
  for (const l of trailerLines(withTodo)) expect(ask).toContain(`\n${l}\n`);
  expect(ask).toContain(
    `git commit -m "<message>" --trailer "Neo-Trace: ${msgRef(5000)}" --trailer "Neo-Todo: 1189" --trailer "Neo-Plan: none"`,
  );
  expect(ask).not.toContain("Neo checks every commit");
  const req = trailersSection(withTodo, "require");
  expect(req).toContain("Neo checks every commit of this run; a commit without them is not done.");
  expect(req.endsWith(TRAILERS_END)).toBe(true);
  expect(trailersSection(noTodo, "ask")).toContain("Neo-Order: ab12cd34");
});

test("check: equal set is ok", () => {
  expect(checkTrailers([{ sha: "a", trailers: full() }], withTodo)).toEqual({ ok: ["a"], carried: [], missing: [] });
  const o = tv({ trace: [msgRef(5000)], order: ["ab12cd34"], plan: ["77"] });
  expect(checkTrailers([{ sha: "b", trailers: o }], noTodo).ok).toEqual(["b"]);
});

test("check: a missing key, none at all, is missing", () => {
  const r = checkTrailers(
    [{ sha: "a", trailers: full({ plan: [] }) }, { sha: "b", trailers: tv() }, { sha: "c", trailers: full({ trace: [] }) }],
    withTodo,
  );
  expect(r.missing).toEqual(["a", "b", "c"]);
});

test("check: another order's full set is carried", () => {
  const r = checkTrailers(
    [
      { sha: "a", trailers: full({ todo: ["900"] }) },
      { sha: "b", trailers: tv({ trace: ["m1"], order: ["deadbeef"], plan: ["3"] }) },
    ],
    withTodo,
  );
  expect(r.carried).toEqual(["a", "b"]);
});

test("check: two values or a malformed value is missing", () => {
  const r = checkTrailers(
    [
      { sha: "a", trailers: full({ todo: ["1189", "1190"] }) },
      { sha: "b", trailers: full({ todo: ["abc"] }) },
      { sha: "c", trailers: full({ plan: ["soon"] }) },
      { sha: "d", trailers: full({ order: ["ab12cd34"] }) },
      { sha: "e", trailers: full({ trace: ["not a ref"] }) },
    ],
    withTodo,
  );
  expect(r).toEqual({ ok: [], carried: [], missing: ["a", "b", "c", "d", "e"] });
});

test("finish brief: short shas, exact lines, rebase from the start sha", () => {
  const b = trailerFinishBrief(["0123456789abcdef", "fedcba9876543210"], withTodo, "start123");
  expect(b).toContain("lack Neo's trailers: 0123456, fedcba9.");
  for (const l of trailerLines(withTodo)) expect(b).toContain(`\n${l}\n`);
  expect(b).toContain(
    `git rebase --exec 'git commit --amend --no-edit --trailer "Neo-Trace: ${msgRef(5000)}" --trailer "Neo-Todo: 1189" --trailer "Neo-Plan: none"' start123`,
  );
  expect(b.endsWith("Then end.")).toBe(true);
});

test("an order with no thread: the exact lines the section asks for (Neo-Trace: none) are ok, not missing", () => {
  const s = trailerSetFor({ orderId: ORDER });
  const t = { trace: ["none"], todo: [], order: [ORDER.slice(0, 8)], plan: ["none"] };
  expect(checkTrailers([{ sha: "a".repeat(40), trailers: t }], s)).toEqual({ ok: ["a".repeat(40)], carried: [], missing: [] });
});

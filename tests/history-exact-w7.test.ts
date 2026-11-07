// W7 K.4: the new id kinds reach their exact lookups.
import { expect, test } from "bun:test";
import { exactLookup, parseQuery } from "../src/engine/history/exact";

const look = (q: string) => parseQuery(q).tokens.map((t) => exactLookup(t));

test("ADR 67 and adr-0067 look up the adr meta, zero-padded", () => {
  expect(look("ADR 67")).toEqual([{ refs: [], meta: { field: "adr", value: "0067" } }]);
  expect(look("adr-0067")).toEqual(look("ADR 67"));
});

test("incident, cause and repo refs are direct refs; the query is ids only", () => {
  expect(look("incident #12")).toEqual([{ refs: ["inc:12"] }]);
  expect(look("inc:12")).toEqual([{ refs: ["inc:12"] }]);
  expect(look("cause:3")).toEqual([{ refs: ["cause:3"] }]);
  expect(look("commit:neo/0123456789abcdef0123456789abcdef01234567")).toEqual([{ refs: ["commit:neo/0123456789abcdef0123456789abcdef01234567"] }]);
  expect(parseQuery("incident #12 ADR 67").idOnly).toBe(true);
  expect(parseQuery("rollback incident #12").idOnly).toBe(false);
});

test("Neo-Todo: 1189 finds todo 1189 by ref and meta (its linked commits carry the todo meta)", () => {
  expect(look("Neo-Todo: 1189")).toEqual([{ refs: ["todo:1189"], meta: { field: "todo", value: 1189 } }]);
});

import { test, expect } from "bun:test";
import { refSuffix } from "../src/engine/trace";
import { knownIds } from "../src/engine/operator-bus";

test("an answer line shows its ref in auto mode and hides it when off", () => {
  expect(refSuffix("answer", false, "m12", "auto")).toBe(" · `m12`");
  expect(refSuffix("answer", false, "m12", "off")).toBe("");
});

test("knownIds keeps answerTo and adds no key for an empty line", () => {
  expect(knownIds({ msgId: 1, answerTo: 7 })).toEqual({ msgId: 1, answerTo: 7 });
  expect(Object.keys(knownIds({}))).toEqual([]);
});

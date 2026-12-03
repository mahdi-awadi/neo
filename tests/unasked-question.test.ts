// A worker's final message that asks the operator for something without an ask_operator card (eticket-v3
// #1850, 3 Dec 2026: "needs your fresh approval", "still unanswered by you", "waits for your answer").
import { test, expect } from "bun:test";
import { unaskedOperatorQuestion, unaskedQuestionBrief } from "../src/engine/unasked-question";

test("finds the #1850 phrasings", () => {
  expect(unaskedOperatorQuestion("Nothing is pushed: the publication hold still applies, so a push needs your fresh approval.")).toContain("needs your fresh approval");
  expect(unaskedOperatorQuestion("**OQ1 and OQ2 are still unanswered by you.** Dev uploads stay off.")).toContain("unanswered by you");
  expect(unaskedOperatorQuestion("The sign-in separation (ADR-0351) still waits for your answer to Q1–Q5 in its plan.")).toContain("waits for your answer");
});

test("finds direct questions to the operator", () => {
  expect(unaskedOperatorQuestion("Do you want me to release dev to main?")).toBeDefined();
  expect(unaskedOperatorQuestion("Should I run the migration on prod now?")).toBeDefined();
  expect(unaskedOperatorQuestion("Release, once you approve a push: proto first.")).toBeDefined();
});

test("ignores reports that ask nothing", () => {
  expect(unaskedOperatorQuestion("The airline logo upload is finished and committed on dev. I need nothing from you to close it.")).toBeUndefined();
  expect(unaskedOperatorQuestion("Tests pass. Should the cache miss, the client retries once.")).toBeUndefined();
  expect(unaskedOperatorQuestion("No reply is needed.")).toBeUndefined();
  expect(unaskedOperatorQuestion("")).toBeUndefined();
});

test("the brief quotes the line and names ask_operator", () => {
  const b = unaskedQuestionBrief("a push needs your fresh approval");
  expect(b).toContain("a push needs your fresh approval");
  expect(b).toContain("ask_operator");
});

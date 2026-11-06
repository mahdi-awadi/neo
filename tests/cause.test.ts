import { describe, expect, test } from "bun:test";
import { CAUSE_LIMITS, OBSERVATION_KINDS, causeLine, type CauseRow, type SuspectedCause } from "../src/engine/cause";

const body: SuspectedCause = {
  status: "suspected", file: "src/cart.ts", line: 41, condition: "the total is read before the discount",
  firstWrongState: "total=10", whyUpstream: "discount applied late", observations: [],
  distinguishingExperiment: "swap order", rejected: [],
};
function row(over: Partial<CauseRow> = {}): CauseRow {
  return {
    id: 1, orderId: "o1", project: "p", folder: "/f", revision: 2, kind: "suspected", status: "suspected",
    file: "src/cart.ts", line: 41, body, recordedAt: 1, ...over,
  };
}

describe("causeLine (spec 3.5)", () => {
  test("suspected", () => {
    expect(causeLine(row())).toBe("suspected #2 src/cart.ts:41 — the total is read before the discount");
  });
  test("supported", () => {
    expect(causeLine(row({ status: "supported", revision: 3 }))).toBe(
      "supported #3 src/cart.ts:41 — the total is read before the discount");
  });
  test("cross-project cause carries the project", () => {
    expect(causeLine(row({ causeProject: "billing" }))).toBe(
      "suspected #2 billing:src/cart.ts:41 — the total is read before the discount");
  });
  test("no_defect uses the summary", () => {
    const r = row({
      kind: "no_defect", status: "no_defect", file: undefined, line: undefined, revision: 1,
      body: { noDefectFound: { summary: "works as designed", observations: [] } },
    });
    expect(causeLine(r)).toBe("no defect #1 — works as designed");
  });
  test("a long condition is cut at 120 chars with an ellipsis", () => {
    const long = "x".repeat(300);
    const line = causeLine(row({ body: { ...body, condition: long } }));
    expect(line).toBe(`suspected #2 src/cart.ts:41 — ${"x".repeat(120)}…`);
  });
});

describe("constants (spec 3.5)", () => {
  test("OBSERVATION_KINDS", () => expect([...OBSERVATION_KINDS]).toEqual(["log", "trace", "test", "repro"]));
  test("CAUSE_LIMITS", () => {
    expect(CAUSE_LIMITS).toEqual({ file: 300, ref: 300, excerpt: 400, condition: 300, firstWrongState: 300,
      whyUpstream: 400, experiment: 300, rejected: 10, rejectedChars: 200, observations: 10, summary: 240 });
  });
});

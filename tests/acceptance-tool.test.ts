import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ACCEPTANCE_ARGS, ACCEPTANCE_DESCRIPTION, ACCEPTANCE_TOOL, acceptanceReply } from "../src/engine/acceptance-tool";
import type { AcceptanceItem } from "../src/engine/acceptance";

const items: AcceptanceItem[] = [
  { id: "a1", text: "ثبت الحجز", kind: "required-tester", surface: "ui", visible: true, origin: "worker", phase: "agreed" },
  { id: "a2", text: "tests pass", kind: "required-auto", check: ["bun", "test"], origin: "worker", phase: "late" },
  { id: "a3", text: "fyi", kind: "info" },
];

describe("acceptance tool contract", () => {
  test("tool name", () => expect(ACCEPTANCE_TOOL).toBe("acceptance"));
  test("description ≤ 600 chars and names first-edit, planner, kinds", () => {
    expect(ACCEPTANCE_DESCRIPTION.length).toBeLessThanOrEqual(600);
    expect(ACCEPTANCE_DESCRIPTION).toMatch(/first/i);
    expect(ACCEPTANCE_DESCRIPTION).toMatch(/before any code edit/i);
    expect(ACCEPTANCE_DESCRIPTION).toMatch(/planner/i);
    for (const k of ["required-auto", "required-tester", "required-human", "info"]) expect(ACCEPTANCE_DESCRIPTION).toContain(k);
    expect(ACCEPTANCE_DESCRIPTION).toMatch(/additions only/i);
  });
  test("args accept the four kinds", () => {
    const schema = z.object(ACCEPTANCE_ARGS);
    const r = schema.safeParse({ items: [
      { text: "t", kind: "required-auto", check: ["bun", "test"] }, { text: "t", kind: "required-tester", surface: "ui", visible: true },
      { text: "t", kind: "required-human" }, { text: "t", kind: "info" },
    ] });
    expect(r.success).toBe(true);
    expect(schema.safeParse({ items: [{ kind: "info" }] }).success).toBe(false);
  });
  test("reply lists id, kind, phase; ids and counts are LTR-safe plain text", () => {
    const r = acceptanceReply(items, { codeEdited: false });
    expect(r).toContain("a1 required-tester agreed");
    expect(r).toContain("a2 required-auto late");
    expect(r).toContain("a3 info agreed");
    expect(r).toContain("3 items");
    // no bidi controls, no markup around numbers
    expect(r).not.toMatch(/[‎‏‪-‮⁦-⁩]/);
  });
  test("reply after the edit says additions only", () => {
    expect(acceptanceReply(items, { codeEdited: true })).toMatch(/additions only/i);
    expect(acceptanceReply(items, { codeEdited: false })).not.toMatch(/additions only/i);
  });
});

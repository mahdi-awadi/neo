import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { formatLines, runW4Check, W4_CHECKS, type CheckLine } from "../tools/w4-check";

describe("w4-check", () => {
  test("every check passes on the built-in fixtures", async () => {
    const lines = await runW4Check();
    expect(lines.filter((l) => !l.ok)).toEqual([]);
    expect(lines.map((l) => l.name)).toEqual([...W4_CHECKS]);
  });

  test("it leaves no temp folder behind", async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("w4-check-"));
    await runW4Check();
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith("w4-check-"))).toEqual(before);
  });

  test("a broken fixture is reported as a failed line, not thrown", async () => {
    const lines = await runW4Check({ breakArchive: true });
    expect(lines.find((l) => l.name === "archive")!.ok).toBe(false);
    expect(lines.filter((l) => l.ok).length).toBe(W4_CHECKS.length - 1);
  });

  test("a throwing check becomes one failed line and the rest still run", async () => {
    const lines = await runW4Check({ throwIn: "meter" });
    expect(lines.find((l) => l.name === "meter")!.ok).toBe(false);
    expect(lines.length).toBe(W4_CHECKS.length);
  });

  test("format: one pass or fail line per check", () => {
    const lines: CheckLine[] = [{ name: "a", ok: true, detail: "fine" }, { name: "b", ok: false, detail: "bad" }];
    expect(formatLines(lines)).toEqual(["PASS a: fine", "FAIL b: bad"]);
  });
});

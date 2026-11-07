import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLines, runW7Check, W7_CHECKS, type CheckLine } from "../tools/history/w7-check";

describe("w7-check", () => {
  test("every check passes on the built-in fixtures", async () => {
    const lines = await runW7Check();
    const bad = lines.filter((l) => !l.ok);
    expect(bad).toEqual([]);
    expect(lines.map((l) => l.name)).toEqual([...W7_CHECKS]);
  });

  test("it leaves no temp folder behind", async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith("w7-check-"));
    await runW7Check();
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith("w7-check-"));
    expect(after).toEqual(before);
  });

  test("a broken fixture is reported as a failed line, not thrown", async () => {
    const lines = await runW7Check({ breakTrailers: true });
    const t = lines.find((l) => l.name === "trailers")!;
    expect(t.ok).toBe(false);
    expect(lines.filter((l) => l.ok).length).toBe(W7_CHECKS.length - 1);
  });

  test("a throwing check becomes one failed line and the rest still run", async () => {
    const lines = await runW7Check({ throwIn: "provenance" });
    expect(lines.find((l) => l.name === "provenance")!.ok).toBe(false);
    expect(lines.length).toBe(W7_CHECKS.length);
  });

  test("format: one pass or fail line per check", () => {
    const lines: CheckLine[] = [{ name: "a", ok: true, detail: "fine" }, { name: "b", ok: false, detail: "bad" }];
    expect(formatLines(lines)).toEqual(["PASS a: fine", "FAIL b: bad"]);
  });

  test("the temp root is gone and the repo path is not the project folder", async () => {
    const lines = await runW7Check();
    expect(lines.every((l) => !l.detail.includes("/home/neo"))).toBe(true);
    expect(existsSync(join(tmpdir(), "w7-check-none"))).toBe(false);
  });
});

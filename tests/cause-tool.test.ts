import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCause, causeReply, fsCauseCheck, CAUSE_ARGS, CAUSE_TOOL, CAUSE_DESCRIPTION } from "../src/engine/cause-tool";
import type { CauseRow } from "../src/engine/cause";

let root: string, folder: string, workRoot: string;
const testGlobs = ["tests/**"];
const scratchGlobs = [".neo/scratch/**"];
const mk = () => fsCauseCheck({ folder, workRoot, testGlobs, scratchGlobs, maxBytes: 100_000 });
const obs = { kind: "log", ref: "app.log", excerpt: "total=0" };
const valid = () => ({
  status: "suspected", file: "src/cart.ts", line: 41, condition: "discount applied after total",
  firstWrongState: "total is 0", whyUpstream: "the render only prints total", observations: [obs],
  distinguishingExperiment: "move the discount before the total", rejected: ["rounding"],
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cause-tool-"));
  workRoot = join(root, "work");
  folder = join(workRoot, "app");
  mkdirSync(join(folder, "src"), { recursive: true });
  mkdirSync(join(folder, "tests"), { recursive: true });
  mkdirSync(join(workRoot, "other", "lib"), { recursive: true });
  writeFileSync(join(folder, "src/cart.ts"), Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n") + "\n");
  writeFileSync(join(folder, "tests/cart.test.ts"), "x\n");
  writeFileSync(join(workRoot, "other/lib/a.ts"), "a\nb\nc\n");
  writeFileSync(join(root, "outside.txt"), "s\n");
  symlinkSync(join(root, "outside.txt"), join(folder, "src/link.ts"));
  writeFileSync(join(folder, "src/big.ts"), "x".repeat(200_000));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("cause tool", () => {
  test("exports", () => {
    expect(CAUSE_TOOL).toBe("cause");
    expect(CAUSE_DESCRIPTION.length).toBeLessThanOrEqual(700);
    expect(Object.keys(CAUSE_ARGS)).toContain("file");
  });

  test("valid suspected cause", () => {
    const r = normalizeCause(valid(), mk());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.cause).toMatchObject({ status: "suspected", file: "src/cart.ts", line: 41 });
      expect(r.target).toEqual({ project: "app", folder, file: "src/cart.ts" });
    }
  });

  test("valid noDefectFound", () => {
    const r = normalizeCause({ noDefectFound: { summary: "works as designed", observations: [obs] } }, mk());
    expect(r.ok).toBe(true);
    if (r.ok) expect("noDefectFound" in r.cause).toBe(true);
  });

  test("unknown extra fields are ignored", () => {
    const r = normalizeCause({ ...valid(), extra: 1 }, mk());
    expect(r.ok).toBe(true);
    if (r.ok) expect("extra" in r.cause).toBe(false);
  });

  const bad = (patch: Record<string, unknown>) => {
    const r = normalizeCause({ ...valid(), ...patch }, mk());
    expect(r.ok).toBe(false);
    return r.ok ? [] : r.problems.join("\n");
  };

  test("refusals", () => {
    expect(bad({ status: "supported" })).toContain("Neo sets supported itself");
    expect(bad({ status: "other" })).toContain("status");
    expect(bad({ line: 0 })).toContain("line");
    expect(bad({ line: 1.5 })).toContain("line");
    expect(bad({ line: 51 })).toContain("50");
    expect(bad({ file: "/etc/passwd" })).toContain("relative");
    expect(bad({ file: "../x.ts" })).toContain("..");
    expect(bad({ file: "src/a\0b" })).toContain("NUL");
    expect(bad({ file: "src/missing.ts" })).toContain("regular file");
    expect(bad({ file: "src/link.ts" })).toContain("regular file");
    expect(bad({ file: "src/big.ts" })).toContain("src/big.ts");
    expect(bad({ condition: "" })).toContain("condition");
    expect(bad({ condition: "x".repeat(301) })).toContain("condition");
    expect(bad({ observations: [] })).toContain("observation");
    expect(bad({ observations: Array(11).fill(obs) })).toContain("observation");
    expect(bad({ observations: [{ kind: "log", ref: "", excerpt: "x" }] })).toContain("observations[0]");
    expect(bad({ observations: [{ kind: "nope", ref: "a", excerpt: "x" }] })).toContain("observations[0]");
    expect(bad({ observations: [{ kind: "test", ref: "src/cart.ts", excerpt: "x" }] })).toContain("test globs");
    expect(bad({ observations: [{ kind: "test", ref: "tests/nope.test.ts", excerpt: "x" }] })).toContain("existing");
    expect(bad({ observations: [{ kind: "repro", ref: "src/cart.ts", excerpt: "x" }] })).toContain("repro");
    expect(bad({ rejected: Array(11).fill("a") })).toContain("rejected");
    expect(bad({ rejected: ["x".repeat(201)] })).toContain("rejected[0]");
    expect(bad({ whyUpstream: "key AKIAIOSFODNN7EXAMPLE here" })).toContain("without the secret");
  });

  test("valid test and repro observations", () => {
    const r = normalizeCause({ ...valid(), observations: [
      { kind: "test", ref: "tests/cart.test.ts", excerpt: "fails" },
      { kind: "trace", ref: "free text", excerpt: "x" },
    ] }, mk());
    expect(r.ok).toBe(true);
  });

  test("both shapes or neither is refused", () => {
    const both = normalizeCause({ ...valid(), noDefectFound: { summary: "s", observations: [obs] } }, mk());
    expect(both.ok).toBe(false);
    expect(normalizeCause({}, mk()).ok).toBe(false);
    expect(normalizeCause("x", mk()).ok).toBe(false);
    const nd = normalizeCause({ noDefectFound: { summary: "", observations: [] } }, mk());
    expect(nd.ok).toBe(false);
  });

  test("one call with five problems returns all five", () => {
    const r = normalizeCause({ ...valid(), status: "supported", line: 0, condition: "", file: "../x", observations: [] }, mk());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.length).toBeGreaterThanOrEqual(5);
  });

  test("another project", () => {
    const r = normalizeCause({ ...valid(), project: "other", file: "lib/a.ts", line: 3 }, mk());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.target).toEqual({ project: "other", folder: join(workRoot, "other"), file: "lib/a.ts" });
    const over = normalizeCause({ ...valid(), project: "other", file: "lib/a.ts", line: 4 }, mk());
    expect(over.ok).toBe(false);
  });

  test("unknown project is a problem", () => {
    const r = normalizeCause({ ...valid(), project: "nope" }, mk());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join("\n")).toContain("nope");
  });

  test("replies name the revision and the reproduction rule", () => {
    const row = { revision: 2, kind: "suspected", status: "suspected", file: "src/cart.ts", line: 41,
      body: valid() } as unknown as CauseRow;
    const enforce = causeReply(row, { mode: "enforce" });
    expect(enforce).toContain("revision 2");
    expect(enforce).toContain("fails on the base commit");
    expect(enforce).toContain("You may now edit code");
    const observe = causeReply(row, { mode: "observe" });
    expect(observe).toContain("revision 2");
    expect(observe).toContain("code edits made before a cause");
    const nd = causeReply({ revision: 1, kind: "no_defect", status: "no_defect",
      body: { noDefectFound: { summary: "s", observations: [obs] } } } as unknown as CauseRow, { mode: "enforce" });
    expect(nd).toContain("no defect");
    expect(nd).toContain("no_change_needed");
  });
});

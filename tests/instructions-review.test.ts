import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReport, quarterOf, renderInputs, reportName } from "../tools/instructions/review";
import { validateLoopInput, type LoopInput } from "../src/engine/loop-validate";
import { isValidCron } from "../src/engine/trigger";

const d = (iso: string) => new Date(iso);

describe("quarterOf (UTC)", () => {
  test.each([
    ["2026-12-31T23:59:59Z", 2026, 4 as const],
    ["2027-01-01T00:00:00Z", 2027, 1],
    ["2027-01-01T06:00:00Z", 2027, 1],
    ["2027-03-31T23:59:59Z", 2027, 1],
    ["2027-04-01T00:00:00Z", 2027, 2],
    ["2027-06-30T23:59:59Z", 2027, 2],
    ["2027-07-01T00:00:00Z", 2027, 3],
    ["2027-09-30T23:59:59Z", 2027, 3],
    ["2027-10-01T00:00:00Z", 2027, 4],
  ])("%s", (iso, year, q) => {
    expect(quarterOf(d(iso))).toEqual({ year, quarter: q as 1 | 2 | 3 | 4 });
  });

  test("uses UTC, not the local zone", () => {
    expect(quarterOf(d("2027-03-31T23:30:00-05:00"))).toEqual({ year: 2027, quarter: 2 });
  });

  test("report name", () => {
    expect(reportName(d("2027-04-01T00:00:00Z"))).toBe("instructions-2027-Q2.md");
  });
});

describe("check", () => {
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "instr-review-"));
    mkdirSync(join(root, "docs", "reviews"), { recursive: true });
    return root;
  };

  test("passes when the current quarter's report exists", () => {
    const root = repo();
    writeFileSync(join(root, "docs/reviews/instructions-2027-Q1.md"), "# r");
    expect(checkReport(root, d("2027-03-31T23:59:00Z")).ok).toBe(true);
  });

  test("fails on the first minute of the next quarter, with one clear line", () => {
    const root = repo();
    writeFileSync(join(root, "docs/reviews/instructions-2027-Q1.md"), "# r");
    const r = checkReport(root, d("2027-04-01T00:00:00Z"));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("instructions-2027-Q2.md");
    expect(r.message).not.toContain("\n");
  });

  test("fails when the docs/reviews folder is missing, and for an empty file", () => {
    const root = mkdtempSync(join(tmpdir(), "instr-review-"));
    expect(checkReport(root, d("2027-01-01T06:00:00Z")).ok).toBe(false);
    mkdirSync(join(root, "docs", "reviews"), { recursive: true });
    writeFileSync(join(root, "docs/reviews/instructions-2027-Q1.md"), "");
    expect(checkReport(root, d("2027-01-01T06:00:00Z")).ok).toBe(false);
  });
});

describe("inputs", () => {
  test("lists the files, the rules per size, and the read-only notes", () => {
    const root = mkdtempSync(join(tmpdir(), "instr-inputs-"));
    writeFileSync(join(root, "CLAUDE.md"), "repo rules line\n");
    const home = mkdtempSync(join(tmpdir(), "instr-home-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "global rules\n");
    const out = renderInputs(root, home);
    expect(out).toContain("repo rules line");
    expect(out).toContain("AGENTS.md");
    expect(out).toContain("(missing)");
    for (const size of ["quick", "standard", "big"]) expect(out).toContain(`standing rules: ${size}`);
    expect(out).toContain("docs-audit");
    expect(out).toContain("memory_over_limit");
    expect(out).toContain("flag only");
    expect(out).toContain("read only");
  });
});

describe("the checked-in loop", () => {
  const dir = join(import.meta.dir, "../docs/loops");
  const raw = JSON.parse(readFileSync(join(dir, "instructions-review.json"), "utf8")) as LoopInput & { promptFile: string };
  const prompt = readFileSync(join(dir, raw.promptFile), "utf8");

  test("validates, quarterly at 06:00 UTC, one fresh iteration, goal = review check", () => {
    expect(isValidCron("0 6 1 1,4,7,10 *")).toBe(true);
    const r = validateLoopInput({ ...raw, prompt }, { existingNames: [], folderOk: () => true });
    expect("def" in r).toBe(true);
    if (!("def" in r)) return;
    expect(r.def.trigger).toEqual({ kind: "cron", expr: "0 6 1 1,4,7,10 *" });
    expect(r.def.goal).toMatchObject({ kind: "command", command: ["sh", "-c", "bun tools/instructions/review.ts check"] });
    expect(r.def.freshSession).toBe(true);
    expect(raw.maxIterations).toBe(1);
  });

  test("the prompt states the job and the limits", () => {
    expect(prompt).toContain("review.ts inputs");
    expect(prompt).toContain("docs/reviews/instructions-");
    expect(prompt).toMatch(/keep/i);
    expect(prompt).toMatch(/reword/i);
    expect(prompt).toMatch(/delete/i);
    expect(prompt).toContain("ADR-0094");
    expect(prompt).toContain("MEMORY.md");
    expect(prompt).toMatch(/never push/i);
  });

  test("commits the report by pathspec and states the ADR-0094 scope exactly", () => {
    expect(prompt).toContain("git add docs/reviews/<file>");
    expect(prompt).toContain('git commit -m "<message>" -- docs/reviews/<file>');
    expect(prompt).not.toContain("git add -A");
    expect(prompt).not.toMatch(/commit -a\b/);
    expect(prompt).toContain("ADR-0094 guards CLAUDE.md, AGENTS.md,");
    expect(prompt).toContain("`.mcp.json`, `.claude/` and `.codex/`");
    expect(prompt).toContain("changes nothing except its own report file");
    expect(prompt).not.toMatch(/standing-rules code/);
  });
});

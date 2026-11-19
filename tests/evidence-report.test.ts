// Plan v2 Q.1: the evidence of a code order, built by the engine from facts it already has (verifications, claim,
// run commits, spend). Pure; no model call.
import { expect, test } from "bun:test";
import { buildEvidence, type EvidenceFacts } from "../src/engine/evidence-report";
import type { Verification } from "../src/engine/verdict";

const H = "a".repeat(40);
const ver = (over: Partial<Verification> = {}): Verification => ({
  orderId: "order-1", trigger: "settle", workKind: "feature", required: ["checks", "review"], result: "pass", reason: "all checks passed",
  evidence: [
    { kind: "check", name: "test", source: "engine", ok: true, cmd: ["bun", "test"], exit: 0, durationMs: 1200, excerpt: "line1\nline2\n 42 pass\n 0 fail\nRan 42 tests across 3 files." },
    { kind: "check", name: "lint", source: "engine", ok: false, cmd: ["bun", "run", "lint"], exit: 1, durationMs: 300 },
    { kind: "review", name: "review", source: "engine", ok: false, note: "review: 1 deficiencies", excerpt: "- [major] a.ts:3: no test for the empty case" },
    { kind: "heldout", name: "secret-suite", source: "engine", ok: true, private: true, excerpt: "held-out output" },
  ],
  findings: [], headSha: H, envId: "e", startedAt: 0, endedAt: 1, ...over,
});
const facts = (over: Partial<EvidenceFacts> = {}): EvidenceFacts => ({
  project: "proj", orderId: "order-1", todoId: 7, mode: "enforce", workKind: "feature",
  verdict: { verdict: "ready", reason: "verified" },
  verifications: [ver()],
  commits: [{ sha: "b".repeat(40), committedAt: 1_700_000_000_000 }],
  spend: { costUsd: 0.4251, tokens: { input: 100, output: 20, cacheRead: 5, cacheCreation: 0 } },
  ...over,
});

test("not a code order (no commit, no verification): no evidence", () => {
  expect(buildEvidence(facts({ commits: [], verifications: [] }), { maxChars: 20_000, excerptLines: 5 })).toBeUndefined();
});

test("the line names the verdict, checks, review, commits and spend", () => {
  const e = buildEvidence(facts(), { maxChars: 20_000, excerptLines: 5 })!;
  expect(e.line).toBe("evidence: verdict ready · checks 1/2 passed · review 1 finding · 1 commit · $0.43");
});

test("the file: commands with exit codes, output tail (test counts), commits, spend; held-out is never shown", () => {
  const { text } = buildEvidence(facts(), { maxChars: 20_000, excerptLines: 2 })!;
  expect(text).toContain("# Evidence: proj, todo #7");
  expect(text).toContain("Verdict: ready (verified)");
  expect(text).toContain("- check test: passed, exit 0, 1200 ms, `bun test`");
  expect(text).toContain("- check lint: FAILED, exit 1, 300 ms, `bun run lint`");
  expect(text).toContain("     0 fail\n    Ran 42 tests across 3 files.");
  expect(text).not.toContain("line1");
  expect(text).toContain("- [major] a.ts:3: no test for the empty case");
  expect(text).toContain(`- ${"b".repeat(12)}`);
  expect(text).toContain("Run cost: $0.4251");
  expect(text).toContain("input 100, output 20, cache read 5, cache write 0");
  expect(text).not.toContain("secret-suite");
  expect(text).not.toContain("held-out output");
});

test("a secret shape in any output line is replaced by the pattern's name", () => {
  const v = ver({ evidence: [{ kind: "check", name: "test", source: "engine", ok: true, exit: 0, excerpt: "token ghp_" + "A".repeat(36) }] });
  const { text } = buildEvidence(facts({ verifications: [v] }), { maxChars: 20_000, excerptLines: 5 })!;
  expect(text).not.toContain("ghp_");
  expect(text).toContain("[redacted:");
});

test("the worker's own claim is shown as its report, not as evidence", () => {
  const claim = { status: "ready" as const, summary: "did it", ran: [{ cmd: "bun test", exit: 0 }], changed: [], ref: null, risks: [], assumptions: [] };
  const { text } = buildEvidence(facts({ claim }), { maxChars: 20_000, excerptLines: 5 })!;
  expect(text).toContain("## The worker's report (not checked by the engine)");
  expect(text).toContain("- ran `bun test`: exit 0");
});

test("UI work: captures listed by locale; a policy locale with no capture is named", () => {
  const v = ver({
    workKind: "ui",
    evidence: [{ kind: "capture", name: "home en after", source: "worker", ok: true, ref: "/x/ev/abc.png", note: "console errors 0, failed requests 0" }],
  });
  const { text, line } = buildEvidence(facts({ workKind: "ui", verifications: [v], locales: ["ar", "en"] }), { maxChars: 20_000, excerptLines: 5 })!;
  expect(text).toContain("- home en after: ok, abc.png");
  expect(text).toContain("No capture for locale: ar");
  expect(line).toContain("captures 1 (missing ar)");
});

test("no verification (verify off): the line has commits and spend only", () => {
  const e = buildEvidence(facts({ mode: "off", verdict: undefined, verifications: [] }), { maxChars: 20_000, excerptLines: 5 })!;
  expect(e.line).toBe("evidence: 1 commit · $0.43");
  expect(e.text).toContain("Verdict: none (verification is off)");
});

test("the file is cut at maxChars and says so", () => {
  const { text } = buildEvidence(facts(), { maxChars: 200, excerptLines: 5 })!;
  expect(text.length).toBeLessThanOrEqual(200 + 40);
  expect(text).toContain("[evidence cut at 200 characters]");
});

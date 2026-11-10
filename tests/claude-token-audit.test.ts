import { expect, test } from "bun:test";
import { createClaudeAudit, parseArgs, scanClaudeAudit } from "../tools/claude-token-audit";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SINCE = Date.parse("2026-11-01T00:00:00Z");
const UNTIL = Date.parse("2026-11-08T00:00:00Z");
const main = { project: "-home-neo", helper: false };
function line(id: string, read: number, write = 0, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "assistant", timestamp: "2026-11-04T12:00:00Z",
    message: { id, model: "claude-opus-test", usage: {
      input_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: write,
      cache_creation: { ephemeral_1h_input_tokens: write },
    } }, ...extra,
  });
}

test("audit counts each response once across streamed blocks and forked transcript copies", () => {
  const a = createClaudeAudit(SINCE, UNTIL);
  a.addLine(line("m1", 100, 10), main);
  a.addLine(line("m1", 100, 10), main);
  a.addLine(line("m1", 100, 10), { project: "-home-other", helper: true });
  a.addLine(line("m2", 200_000, 20), { ...main, helper: true });
  const r = a.snapshot();
  expect(r.total.responses).toBe(2);
  expect(r.total.input).toBe(4);
  expect(r.total.cacheRead).toBe(200_100);
  expect(r.total.cacheWrite).toBe(30);
  expect(r.total.write1h).toBe(30);
  expect(r.total.inputSide).toBe(200_134);
  expect(r.byBucket.main.responses).toBe(1);
  expect(r.byBucket.helper.responses).toBe(1);
  expect(r.total.responsesOver200k).toBe(1);
  expect(r.total.inputShareOver200k).toBeCloseTo(200_022 / 200_134);
});

test("audit ignores synthetic responses, missing usage and dates outside the requested window", () => {
  const a = createClaudeAudit(SINCE, UNTIL);
  a.addLine("not json", main);
  a.addLine(line("old", 999, 0, { timestamp: "2026-10-01T00:00:00Z" }), main);
  a.addLine(line("future", 999, 0, { timestamp: "2026-11-09T00:00:00Z" }), main);
  a.addLine(line("bad-date", 999, 0, { timestamp: "bad" }), main);
  a.addLine(line("user", 999, 0, { type: "user" }), main);
  a.addLine(line("synthetic", 999, 0, { message: { id: "fake", model: "<synthetic>", usage: { input_tokens: 999 } } }), main);
  a.addLine(line("no-usage", 999, 0, { message: { id: "empty", model: "claude-opus-test" } }), main);
  const r = a.snapshot();
  expect(r.total.responses).toBe(0);
  expect(r.malformedLines).toBe(1);
  expect(r.invalidTimestamps).toBe(1);
  expect(r.total.cacheReadShare).toBeNull();
  expect(r.total.contextP50).toBeNull();
});

test("scan reads only main and helper transcript metadata, leaving the files unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-audit-"));
  try {
    mkdirSync(join(root, "-home-neo", "s1", "subagents"), { recursive: true });
    const p = join(root, "-home-neo", "s1.jsonl");
    const content = `${line("main", 100)}\n`;
    writeFileSync(p, content);
    writeFileSync(join(root, "-home-neo", "s1", "subagents", "agent-a.jsonl"), `${line("helper", 50)}\n`);
    // An unrelated export under the projects tree is not an SDK transcript.
    mkdirSync(join(root, "exports"));
    writeFileSync(join(root, "exports", "other.txt"), "do not read");
    const r = await scanClaudeAudit(root, SINCE, UNTIL);
    expect(r.filesRead).toBe(2);
    expect(r.total.responses).toBe(2);
    expect(r.byBucket.helper.cacheRead).toBe(50);
    expect(readFileSync(p, "utf8")).toBe(content);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI refuses ambiguous windows and unknown flags", () => {
  expect(() => parseArgs(["--since", "bad"], UNTIL)).toThrow();
  expect(() => parseArgs(["--since", "2026-11-09"], UNTIL)).toThrow();
  expect(() => parseArgs(["--projects"], UNTIL)).toThrow();
  expect(() => parseArgs(["--typo"], UNTIL)).toThrow();
  expect(parseArgs(["--since", "2026-11-01", "--json"], UNTIL).since).toBe(SINCE);
});

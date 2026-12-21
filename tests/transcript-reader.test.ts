import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeUsageLines, readTranscript, type TranscriptState } from "../src/engine/transcript-reader";

test("byte filtering keeps each possible usage line once and ignores unrelated tool output", () => {
  const first = '{"usage":{"usage":1},"text":"\\u0645"}';
  const escaped = '{"\\u0075sage":{},"id":"أمر"}';
  const last = '{"message":{"usage":{"input_tokens":27}}}';
  const noise = JSON.stringify({ type: "user", message: { content: "output نتيجة".repeat(90_000) } });
  const block = [first, noise, escaped, noise, last].join("\n");
  expect(decodeUsageLines(Buffer.from(block))).toBe([first, escaped, last].join("\n"));
  expect(decodeUsageLines(Buffer.from(noise + "\n"))).toBe("");
  expect(decodeUsageLines(Buffer.from(first + "\n" + last + "\n"))).toBe(first + "\n" + last);
});

test("the shared transcript reader folds only uncommitted bytes and keeps the previous view intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-transcript-tail-"));
  const path = join(dir, "a.jsonl");
  let state: TranscriptState<string[]> | undefined;
  const chunks: string[] = [];
  function read() {
    state = readTranscript(path, state, {
      copy: rows => rows ? [...rows] : [],
      add: (rows, block) => { chunks.push(block); rows.push(...block.trim().split("\n")); },
    });
    return state?.current;
  }
  try {
    writeFileSync(path, "one\ntwo\npar");
    const first = read();
    expect(first).toEqual(["one", "two", "par"]);
    chunks.length = 0;
    expect(read()).toEqual(first);
    expect(chunks).toHaveLength(0);
    appendFileSync(path, "tial\nthree\n");
    expect(read()).toEqual(["one", "two", "partial", "three"]);
    expect(chunks).toEqual(["partial\nthree\n"]);
    expect(first).toEqual(["one", "two", "par"]);
    chunks.length = 0;
    appendFileSync(path, "four\n");
    expect(read()).toHaveLength(5);
    expect(chunks).toEqual(["four\n"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

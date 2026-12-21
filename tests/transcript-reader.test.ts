import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscript, type TranscriptState } from "../src/engine/transcript-reader";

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

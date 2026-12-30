import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "../src/engine/encode-cwd";
import { captureResumeCache } from "../src/engine/resume-cache";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const usage = (tokens: number) => JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: tokens } } });
function fixture(old: string) {
  const projectsDir = mkdtempSync(join(tmpdir(), "resume-test-"));
  dirs.push(projectsDir);
  const dir = join(projectsDir, encodeCwd("/sample"));
  mkdirSync(dir);
  const path = join(dir, "test.jsonl");
  writeFileSync(path, old);
  const capture = () => captureResumeCache("/sample", "test", { projectsDir });
  return { path, capture };
}

test("a resume cursor reads only the first assistant usage after the captured byte position", () => {
  for (const prefix of ["", usage(999) + "\n", usage(999), "🌐\r\n" + usage(999) + "\r\n"]) {
    const { path, capture } = fixture(prefix);
    const probe = capture()!;
    expect(probe()).toBeUndefined();
    appendFileSync(path, (prefix && !prefix.endsWith("\n") ? "\n" : "") + "bad JSON\n" +
      JSON.stringify({ type: "user", text: "🌐".repeat(32_768) }) + "\n" + usage(0) + "\n" + usage(400) + "\n");
    expect(probe()).toBe(0);
  }
});

test("incomplete pre-resume records cannot become the first post-resume answer", () => {
  const { path, capture } = fixture(usage(300).slice(0, -1));
  const probe = capture()!;
  appendFileSync(path, "}\n" + usage(25));
  expect(probe()).toBe(25);
});

test("malformed usage cannot become a false cache miss or mask the first valid hit", () => {
  const { path, capture } = fixture("");
  const probe = capture()!;
  for (const usage of [[], "bad", {}, { cache_read_input_tokens: null }, { cache_read_input_tokens: "0" },
    { cache_read_input_tokens: -1 }, { cache_read_input_tokens: 0.1 }]) {
    appendFileSync(path, JSON.stringify({ type: "assistant", message: { usage } }) + "\n");
    expect(probe()).toBeUndefined();
  }
  appendFileSync(path, usage(1024) + "\n");
  expect(probe()).toBe(1024);
});

test("rotated, shortened, rewritten or missing transcripts produce no observations", () => {
  for (const action of ["replace", "truncate", "rewrite", "delete"]) {
    const { path, capture } = fixture(usage(4) + "\n");
    const probe = capture()!;
    if (action === "replace") renameSync(path, path + ".old");
    if (action === "truncate") truncateSync(path, 1);
    if (action === "delete") rmSync(path);
    if (action === "rewrite" || action === "replace") writeFileSync(path, usage(5) + "\n" + usage(10) + "\n");
    expect(probe()).toBeUndefined();
  }
});

test("a missing or symlinked transcript is skipped", () => {
  const { path, capture } = fixture("");
  renameSync(path, path + ".old");
  expect(capture()).toBeUndefined();
  symlinkSync(path + ".old", path);
  expect(capture()).toBeUndefined();
});

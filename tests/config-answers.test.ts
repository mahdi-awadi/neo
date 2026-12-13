import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "neo-cfg-answers-"));

test("answers defaults to pin on, one pinned answer per chat", () => {
  expect(loadConfig(dir()).answers).toEqual({ pin: true, pinMax: 1 });
});

test("answers is read from config.json through readAnswersCfg", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ answers: { pin: false, pinMax: 3 } }));
  expect(loadConfig(d).answers).toEqual({ pin: false, pinMax: 3 });
});

test("a bad answers value keeps the default key by key", () => {
  const d = dir();
  writeFileSync(join(d, "config.json"), JSON.stringify({ answers: { pin: "yes", pinMax: 99 } }));
  expect(loadConfig(d).answers).toEqual({ pin: true, pinMax: 1 });
});

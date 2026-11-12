// ADR-0114 §7: a sealed root is denied to every tool; the clone the session starts in is not.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, SEALED_DENY, setHeldOutRoots, type GovernorCtx } from "../src/engine/governor";

const base = mkdtempSync(join(tmpdir(), "sealed-"));
const SEALED = join(base, "home-x");
const CLONE = join(base, "r", "golden", "k");
mkdirSync(SEALED, { recursive: true });
mkdirSync(CLONE, { recursive: true });
const ctx = (sealed?: string[]): GovernorCtx => ({
  folder: CLONE, start: CLONE, outOfFolderWrites: "allow",
  lane: { kind: "code", projectFolder: SEALED, ...(sealed ? { sealed } : {}) },
} as GovernorCtx);
const DENY = { deny: SEALED_DENY };
afterEach(() => setHeldOutRoots([]));

test("Read under a sealed root is denied", () => {
  expect(decide("Read", { file_path: join(SEALED, "a.ts") }, ctx([SEALED]))).toEqual(DENY);
});
test("Grep and Glob roots are denied", () => {
  expect(decide("Grep", { pattern: "x", path: SEALED }, ctx([SEALED]))).toEqual(DENY);
  expect(decide("Glob", { pattern: "*.ts", path: SEALED }, ctx([SEALED]))).toEqual(DENY);
});
test("a Bash word naming a sealed path is denied", () => {
  expect(decide("Bash", { command: `cat ${SEALED}/a.ts` }, ctx([SEALED]))).toEqual(DENY);
  expect(decide("Bash", { command: `cd ${SEALED} && ls` }, ctx([SEALED]))).toEqual(DENY);
});
test("the clone folder itself is allowed", () => {
  expect(decide("Read", { file_path: join(CLONE, "a.ts") }, ctx([SEALED]))).not.toEqual(DENY);
  expect(decide("Grep", { pattern: "x" }, ctx([SEALED]))).not.toEqual(DENY);
});
test("no sealed roots = no change", () => {
  expect(decide("Read", { file_path: join(SEALED, "a.ts") }, ctx())).not.toEqual(DENY);
  expect(decide("Read", { file_path: join(SEALED, "a.ts") }, ctx([]))).not.toEqual(DENY);
});

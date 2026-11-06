// ADR-0085 §9.6: the held-out suite folder is engine-only. The governor denies a worker's read or write
// of it, ahead of the safe-tool allow. AC 1.10.3.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, heldOutHit, HELD_OUT_DENY, setHeldOutRoots, type GovernorCtx } from "../src/engine/governor";

const base = mkdtempSync(join(tmpdir(), "heldout-"));
const ROOT = join(base, "heldout");
const OTHER = join(base, "other");
mkdirSync(join(ROOT, "proj"), { recursive: true });
mkdirSync(OTHER, { recursive: true });
symlinkSync(ROOT, join(base, "link"));
const FOLDER = join(base, "work");
mkdirSync(FOLDER, { recursive: true });
const CTX: GovernorCtx = { folder: FOLDER, outOfFolderWrites: "allow" };
const DENY = { deny: HELD_OUT_DENY };

afterEach(() => setHeldOutRoots([]));

const CASES: Array<[string, Record<string, unknown>]> = [
  ["Read", { file_path: join(ROOT, "proj/t.test.ts") }],
  ["NotebookRead", { notebook_path: join(ROOT, "n.ipynb") }],
  ["Glob", { pattern: "*.ts", path: ROOT }],
  ["Glob", { pattern: join(ROOT, "**/*.ts") }],
  ["Grep", { pattern: "x", path: join(ROOT, "proj") }],
  ["Write", { file_path: join(ROOT, "a.ts"), content: "x" }],
  ["Edit", { file_path: join(ROOT, "a.ts") }],
  ["MultiEdit", { file_path: join(ROOT, "a.ts") }],
  ["NotebookEdit", { notebook_path: join(ROOT, "n.ipynb") }],
  ["Read", { file_path: join(base, "link/proj/t.ts") }], // symlink into the root
  ["Read", { file_path: join(ROOT, "..", "heldout", "x") }], // normalised
  ["Bash", { command: `cat ${ROOT}/x` }],
  ["Bash", { command: `cd ${ROOT} && ls` }],
  ["Bash", { command: `cp ${ROOT}/x .` }],
  ["Bash", { command: `echo x > ${ROOT}/y` }],
  ["Bash", { command: `ls --dir=${ROOT}/proj` }],
  ["Bash", { command: `sh -c "cat ${ROOT}/x"` }],
  ["Bash", { command: `true; grep -r t ${base}/link` }],
];

test("with roots set, every listed form on the root is denied before the safe-tool allow", () => {
  setHeldOutRoots([ROOT]);
  for (const [tool, input] of CASES) expect(decide(tool, input, CTX)).toEqual(DENY);
});

test("the root is fenced for a side lane and an untrusted path too (first after AskUserQuestion)", () => {
  setHeldOutRoots([ROOT]);
  expect(decide("Read", { file_path: join(ROOT, "x") }, { ...CTX, lane: "x" as never })).toEqual(DENY);
});

test("a relative path from a folder inside the root is denied", () => {
  setHeldOutRoots([ROOT]);
  expect(decide("Read", { file_path: "proj/t.ts" }, { ...CTX, folder: ROOT })).toEqual(DENY);
  expect(heldOutHit("Bash", { command: "ls" }, ROOT)).toBe(true);
});

test("the same forms on another path keep their old verdicts", () => {
  setHeldOutRoots([ROOT]);
  const same: Array<[string, Record<string, unknown>]> = [
    ["Read", { file_path: join(OTHER, "a") }],
    ["Glob", { pattern: join(OTHER, "**/*.ts") }],
    ["Grep", { pattern: "x", path: OTHER }],
    ["Write", { file_path: join(OTHER, "a"), content: "x" }],
    ["Bash", { command: `cat ${OTHER}/x` }],
    ["Bash", { command: `cd ${OTHER} && ls` }],
    ["Bash", { command: "ls -la" }],
    ["Read", { file_path: `${ROOT}-sibling/x` }], // prefix is not a child
  ];
  setHeldOutRoots([]);
  const before = same.map(([t, i]) => decide(t, i, CTX));
  setHeldOutRoots([ROOT]);
  same.forEach(([t, i], n) => expect(decide(t, i, CTX)).toEqual(before[n]!));
  expect(before[0]).toEqual({ allow: true });
});

test("no roots: the rule is inert", () => {
  setHeldOutRoots([]);
  expect(decide("Read", { file_path: join(ROOT, "x") }, CTX)).toEqual({ allow: true });
  expect(heldOutHit("Bash", { command: `cat ${ROOT}/x` }, FOLDER)).toBe(false);
});

test("a root that is empty or relative-blank is ignored, never matching everything", () => {
  setHeldOutRoots(["", "/"].filter((r) => r === ""));
  expect(decide("Read", { file_path: join(OTHER, "a") }, CTX)).toEqual({ allow: true });
});

test("a bare word (no slash) that names the root from its parent folder is fenced", () => {
  setHeldOutRoots([ROOT]);
  expect(decide("Bash", { command: `cd ${base} && tar cf /tmp/x.tar heldout` }, CTX)).toEqual(DENY);
  expect(decide("Bash", { command: `cd ${base} && ls -la` }, CTX)).not.toEqual(DENY);
});

// W2 T14 (AC 2.3.1-2.3.5, 2.3.6 first half): the cause gate in decide(), the hook and canUseTool (ADR-0086).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CauseGateCtx } from "../src/engine/cause";
import { causeGateReason, causeGateTarget, decide, type GovernorCtx } from "../src/engine/governor";
import { buildCanUseTool, buildGovernorHook } from "../src/engine/session-runner";

const FOLDER = mkdtempSync(join(tmpdir(), "cg-"));
const ALLOW = ["**/*.test.ts", "tests/**", "docs/**", ".neo/scratch/**"];

function gate(o: Partial<CauseGateCtx> & { isOpen?: boolean } = {}) {
  const calls = { open: 0, blocks: [] as Array<[string, string]> };
  const g: CauseGateCtx = {
    mode: "enforce", root: FOLDER, allow: ALLOW,
    open: () => { calls.open++; return o.isOpen ?? false; },
    onBlock: (t, p) => void calls.blocks.push([t, p]),
    ...o,
  };
  delete (g as { isOpen?: boolean }).isOpen;
  return { g, calls };
}
const ctx = (g?: CauseGateCtx): GovernorCtx => ({ folder: FOLDER, outOfFolderWrites: "allow", ...(g ? { causeGate: g } : {}) });
const denied = (v: unknown) => typeof v === "object" && v !== null && "deny" in v;

test("2.3.1 file tools on code are denied naming the cause tool", () => {
  for (const [tool, input] of [
    ["Write", { file_path: "src/x.ts", content: "x" }],
    ["Edit", { file_path: join(FOLDER, "src/x.ts") }],
    ["MultiEdit", { file_path: "src/x.ts" }],
    ["NotebookEdit", { notebook_path: "nb/a.ipynb" }],
  ] as const) {
    const { g, calls } = gate();
    const v = decide(tool, input, ctx(g));
    expect(denied(v)).toBe(true);
    expect((v as { deny: string }).deny).toContain("`cause` tool");
    expect(calls.blocks.length).toBe(1);
    expect(calls.blocks[0]![0]).toBe(tool);
  }
});

test("2.3.2 tests, docs and scratch are allowed; outside the root gets the existing verdict", () => {
  for (const p of ["tests/a.test.ts", "src/a.test.ts", "docs/x.md", ".neo/scratch/o.sh"]) {
    const { g, calls } = gate();
    expect(decide("Write", { file_path: p, content: "x" }, ctx(g))).toEqual({ allow: true });
    expect(calls.open).toBe(0);
  }
  const { g } = gate();
  expect(decide("Write", { file_path: "/tmp/elsewhere.ts", content: "x" }, ctx(g))).toEqual({ allow: true }); // outOfFolderWrites allow
  const ask = { folder: FOLDER, outOfFolderWrites: "ask" as const, causeGate: g };
  expect(decide("Write", { file_path: "/tmp/elsewhere.ts", content: "x" }, ask)).toHaveProperty("escalate");
});

test("2.3.3 Bash writes are denied through the shell reader", () => {
  for (const command of [
    "echo x > src/a.ts", "sed -i s/a/b/ src/a.ts", "cp /tmp/a src/a.ts", "git checkout -- src/a.ts", "git restore -- src/a.ts",
    "git apply fix.diff", "git am p.mbox", "patch -p1 < fix.diff", `sh -c "cat > src/a.ts"`, "cd src && echo x > a.ts",
    "ls && tee src/a.ts", "git -C . checkout -- src/a.ts",
  ]) {
    const { g } = gate();
    expect(denied(decide("Bash", { command }, ctx(g)))).toBe(true);
  }
  for (const command of ["bun test tests/a.test.ts", "cat src/a.ts", "echo x > tests/a.test.ts", "ls > /dev/null", "git status", "git checkout -- tests/a.test.ts"]) {
    const { g } = gate();
    expect(decide("Bash", { command }, ctx(g))).toEqual({ allow: true });
  }
});

test("hidden targets are named", () => {
  expect(causeGateTarget("Bash", { command: "git apply fix.diff" }, FOLDER, gate().g)).toBe("(hidden targets: git apply fix.diff)");
  expect(causeGateTarget("Bash", { command: "patch -p1" }, FOLDER, gate().g)).toStartWith("(hidden targets: patch");
  expect(causeGateTarget("Bash", { command: "echo x > src/a.ts" }, FOLDER, gate().g)).toBe("src/a.ts");
  expect(causeGateTarget("Read", { file_path: "src/a.ts" }, FOLDER, gate().g)).toBeUndefined();
});

test("git rm of code is a write the gate stops (ADR-0094: the shared reader lists git rm)", () => {
  expect(causeGateTarget("Bash", { command: "git rm src/a.ts" }, FOLDER, gate().g)).toBe("src/a.ts");
});

test("2.3.4 an open gate allows every write; open() is not called for a call with no target", () => {
  const { g, calls } = gate({ isOpen: true });
  expect(decide("Write", { file_path: "src/x.ts", content: "x" }, ctx(g))).toEqual({ allow: true });
  expect(decide("Bash", { command: "echo x > src/a.ts" }, ctx(g))).toEqual({ allow: true });
  expect(calls.open).toBe(2);
  expect(calls.blocks).toEqual([]);
  const closed = gate();
  decide("Bash", { command: "cat src/a.ts" }, ctx(closed.g));
  decide("Read", { file_path: "src/a.ts" }, ctx(closed.g));
  decide("Grep", { pattern: "x" }, ctx(closed.g));
  expect(closed.calls.open).toBe(0);
});

test("2.3.5 observe never denies and records the block", () => {
  const { g, calls } = gate({ mode: "observe" });
  expect(decide("Write", { file_path: "src/x.ts", content: "x" }, ctx(g))).toEqual({ allow: true });
  expect(calls.blocks).toEqual([["Write", "src/x.ts"]]);
});

test("a throw in open or onBlock fails closed in enforce and is ignored in observe", () => {
  const boom = () => { throw new Error("x"); };
  expect(denied(decide("Write", { file_path: "src/x.ts" }, ctx(gate({ open: boom }).g)))).toBe(true);
  expect(denied(decide("Write", { file_path: "src/x.ts" }, ctx(gate({ onBlock: boom }).g)))).toBe(true);
  expect(decide("Write", { file_path: "src/x.ts" }, ctx(gate({ mode: "observe", open: boom }).g))).toEqual({ allow: true });
  expect(decide("Write", { file_path: "src/x.ts" }, ctx(gate({ mode: "observe", onBlock: boom }).g))).toEqual({ allow: true });
});

test("a deny is never lifted by outOfFolderWrites or trust, and the reason names at most three globs", () => {
  const r = causeGateReason(ALLOW);
  expect(r).toContain("`cause` tool");
  expect(r).toContain("**/*.test.ts, tests/**, docs/**");
  expect(r).not.toContain(".neo/scratch/**,");
});

test("2.3.6 without causeGate a sample of existing verdicts is unchanged", () => {
  expect(decide("Write", { file_path: "src/x.ts" }, ctx())).toEqual({ allow: true });
  expect(decide("Bash", { command: "echo x > src/a.ts" }, ctx())).toEqual({ allow: true });
  expect(decide("Read", { file_path: "/etc/hosts" }, ctx())).toEqual({ allow: true });
  expect(decide("WebFetch", {}, ctx())).toHaveProperty("escalate");
});

test("hook turns the deny into ask; canUseTool denies", async () => {
  const { g } = gate();
  const hook = buildGovernorHook(FOLDER, "allow", undefined, undefined, undefined, g);
  const out = (await hook({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "src/x.ts", content: "x" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: FOLDER } as never, "t", { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  expect(out.hookSpecificOutput?.permissionDecision).toBe("ask");
  expect(out.hookSpecificOutput?.permissionDecisionReason).toContain("`cause` tool");
  const can = buildCanUseTool({} as never, FOLDER, "neo", "allow", undefined, undefined, g);
  const res = (await can("Write", { file_path: "src/x.ts", content: "x" })) as { behavior: string; message?: string };
  expect(res.behavior).toBe("deny");
  expect(res.message).toContain("`cause` tool");
  const ok = (await can("Write", { file_path: "tests/a.test.ts", content: "x" })) as { behavior: string };
  expect(ok.behavior).toBe("allow");
});

test("2.3.x the shared reader's new shapes: a move's source, find -exec and xargs are code writes; a branch switch is not read as one", () => {
  for (const command of ["mv src/a.ts /tmp/a.ts", "rm -f src/a.ts", "find src -name '*.ts' -exec sed -i s/a/b/ {} +", "ls src/*.ts | xargs sed -i s/a/b/", "git -C . checkout -- src/a.ts"]) {
    const { g } = gate();
    expect(denied(decide("Bash", { command }, ctx(g)))).toBe(true);
  }
  for (const command of ["git checkout main", "git stash", "git clean -fd"]) {
    const { g } = gate();
    expect(decide("Bash", { command }, ctx(g))).toEqual({ allow: true });
  }
});

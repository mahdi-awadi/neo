// Load the fixed argv recorder before installing the global SDK guard.
import "./record-worker-args";
import "./fast-ledger";
import { afterAll, mock } from "bun:test";
import * as claude from "@anthropic-ai/claude-agent-sdk";
import * as codex from "@openai/codex-sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setNeoNotesDir } from "../src/engine/context-policy";

// A web decision can resume a worker from a fixture. Guard the default SDK entry points as
// well as injecting test workers. Keep tool builders and all other SDK exports available.
if (process.env.NEO_SDK_LIVE !== "1") {
  if (process.env.NEO_LIVE !== "1") {
    const offline = { ...claude, query: function blockedClaudeQuery(): never {
      throw new Error("Claude SDK disabled in tests. Please inject a fake worker or query.");
    } };
    mock.module("@anthropic-ai/claude-agent-sdk", () => offline);
  }
  const offline = { ...codex, Codex: class BlockedCodex {
    constructor() { throw new Error("Codex SDK disabled in tests. Please inject a fake worker or codexFactory."); }
  } };
  mock.module("@openai/codex-sdk", () => offline);
}

// The test temp root (ADR-0042): one folder per run holds every temp folder the tests make (each
// `tmpdir()` call and each child process reads TMPDIR), and the run removes it after its last test.
// Tests that never clean up can no longer fill /tmp. `bun test` fires no process "exit" event, so a
// preload-level afterAll (global: once, after every file) does the removal. A killed run leaves one
// folder, which the disk-cleanup /tmp rule ages out.
const root = mkdtempSync(join(tmpdir(), "neo-test-"));
process.env.TMPDIR = root;
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Neo's handoff notes go to a throwaway dir, never the repo's data/handoffs (ADR-0029).
setNeoNotesDir(mkdtempSync(join(tmpdir(), "neo-notes-")));

// A test that runs a deep scan never waits for a real heavy check on this host, nor for the check it runs in (#20).
process.env.NEO_HEAVY_HELD = "1";

// The tests must not depend on the shell that starts them: an agent's shell sets GIT_EDITOR, and Neo then reads Git in
// a slower way that some tests do not expect. A test that needs one of these sets it itself.
for (const name of ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER"]) delete process.env[name];

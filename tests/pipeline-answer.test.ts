// ADR-0127 S5: the pipeline gives operator sessions the `answer` tool and records an answer line against the
// operator message it answers.
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchDepsFrom } from "../src/engine/pipeline";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createTrace } from "../src/engine/trace";
import { createAnswerPins } from "../src/engine/answer-pins";
import { loadConfig } from "../src/config";

function harness() {
  const raw: Array<{ text: string; meta: any }> = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const trace = createTrace({ ledger, registry });
  const cfg = loadConfig(mkdtempSync(join(tmpdir(), "neo-answer-pipe-")));
  const deps = {
    cfg, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c: number, text: string, _p?: string, _pr?: string, meta?: unknown) => void raw.push({ text, meta }),
    askApproval: async () => "allow" as const,
    trace,
  };
  return { raw, ledger, trace, cfg, deps };
}

test("dispatchDepsFrom carries cfg.answers", () => {
  const h = harness();
  expect(dispatchDepsFrom(h.deps as never).answers).toEqual(h.cfg.answers);
});

test("both operator sessions are built with the answer tool", () => {
  const src = readFileSync(join(import.meta.dir, "../src/engine/pipeline.ts"), "utf8");
  const calls = src.split("\n").filter((l) => l.includes("neoMcpServers(dispatchDepsFrom"));
  expect(calls.length).toBe(2);
  for (const l of calls) expect(l).toContain("answer: true");
});

test("an answer line is recorded as kind answer, pinned-recorded, and answerTo reaches the channel", () => {
  const h = harness();
  const q = h.trace.inbound({ chatId: 7, text: "how is it going?", surface: "telegram" });
  const pins = createAnswerPins({ ledger: h.ledger, cfg: () => h.cfg.answers!, now: () => 1 });
  expect(pins.claim(q.msgId)).toBe(true);
  void dispatchDepsFrom(h.deps as never).reply(7, "all good", "neo", "done", { kind: "answer", answerTo: q.msgId, cause: q });
  expect(h.raw[0]!.meta.answerTo).toBe(q.msgId);
  expect(h.raw[0]!.meta.kind).toBe("answer");
  const row = h.ledger.messageById(h.raw[0]!.meta.msgId)!;
  expect(row.kind).toBe("answer");
  expect(pins.list().map((r) => r.id)).toEqual([row.id]);
});

test("a recording fault still delivers the answer", () => {
  const h = harness();
  (h.deps.trace as any).outbound = () => { throw new Error("db down"); };
  void dispatchDepsFrom(h.deps as never).reply(7, "all good", "neo", "done", { kind: "answer", answerTo: 5 });
  expect(h.raw.length).toBe(1);
  expect(h.raw[0]!.text).toContain("all good");
});

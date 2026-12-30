// P4 Task 4.2 (ADR-0018, spec §7 + §8): the engine producer — what the engine itself knows needs the
// operator, read from the ledger and the registry only. One test per kind, with a fake clock.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger, type Ledger, type ThreadState } from "../src/engine/ledger";
import { createRegistry, type Registry } from "../src/engine/registry";
import { dismiss, listOpen } from "../src/engine/attention";
import { engineDrafts, runEngineProducer, readAttentionCfg, ENGINE_KINDS, type EngineProducerDeps } from "../src/engine/producers/engine";
import type { Order } from "../src/types";

const H = 3_600_000;
const T0 = 1_000 * H;

function setup(over: Partial<EngineProducerDeps> = {}) {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const deps: EngineProducerDeps = {
    ledger,
    registry,
    cfg: { ...readAttentionCfg(undefined), approvalRemindMs: 30 * 60_000, companyFolder: "/home/neo/agent" },
    ...over,
  };
  return { ledger, registry, deps };
}

function session(registry: Registry, folder: string) {
  const order: Order = { id: crypto.randomUUID(), source: "neo", folder, task: "t", chatId: 1, createdAt: 0 };
  const s = registry.add(order, 0);
  registry.setStatus(s.id, "running");
  return s;
}

function thread(l: Ledger, o: { project?: string; folder?: string; state: ThreadState; at: number }): number {
  const id = l.insertMessage({ chatId: 1, role: "user", content: "fix the fare list", at: o.at, surface: "web" });
  l.insertThread({ id, origin: "operator", title: "fix the fare list", state: o.state, createdAt: o.at, project: o.project, folder: o.folder });
  l.setMessageThread(id, id);
  l.touchThread(id, id, o.at);
  return id;
}

const kinds = (deps: EngineProducerDeps, now: number) => engineDrafts(deps, now).map((d) => d.kind);

test("approval_stuck: an approval pending longer than approvalRemindMs is a high item; a fresh one is not", () => {
  const { registry, deps } = setup();
  const s = session(registry, "/home/gold");
  registry.noteBlocked(s.id, { kind: "approval", label: "Bash: rm -rf build", since: T0 });
  expect(kinds(deps, T0 + 10 * 60_000)).toEqual([]);
  const [d] = engineDrafts(deps, T0 + 31 * 60_000);
  expect(d).toMatchObject({ project: s.name, folder: "/home/gold", source: "engine", kind: "approval_stuck", severity: "high" });
  expect(d!.title).toContain("Bash: rm -rf build");
  // A decision block is not an approval.
  registry.noteBlocked(s.id, { kind: "decision", label: "ship?", since: T0 });
  expect(kinds(deps, T0 + 31 * 60_000)).toEqual([]);
});

test("dispatch_spinning: a running session the dispatch marked as spinning is a high item; cleared → gone", () => {
  const { ledger, registry, deps } = setup();
  const s = session(registry, "/home/gold");
  registry.noteSpinning(s.id, { label: "Bash: bun test", since: T0 });
  const [d] = engineDrafts(deps, T0 + H);
  expect(d).toMatchObject({ project: "gold", kind: "dispatch_spinning", key: s.id, severity: "high" });
  expect(d!.title).toContain("Bash: bun test");
  runEngineProducer(deps, T0 + H);
  registry.noteSpinning(s.id, undefined);
  expect(runEngineProducer(deps, T0 + 2 * H).resolved).toHaveLength(1);
  expect(listOpen(ledger, { now: T0 + 2 * H })).toEqual([]);
});

test("queue_paused: a todo queue paused longer than queuePausedHours", () => {
  const { ledger, deps } = setup();
  ledger.setTodoPaused("/home/gold", "a todo failed", T0);
  expect(kinds(deps, T0 + 5 * H)).toEqual([]);
  const [d] = engineDrafts(deps, T0 + 7 * H);
  expect(d).toMatchObject({ project: "gold", folder: "/home/gold", kind: "queue_paused", key: "/home/gold", severity: "normal" });
  expect(d!.title).toContain("a todo failed");
});

test("thread_failed: a failed thread inside the lookback; an older one ages out", () => {
  const { ledger, deps } = setup();
  const id = thread(ledger, { project: "gold", folder: "/home/gold", state: "failed", at: T0 });
  const [d] = engineDrafts(deps, T0 + H);
  expect(d).toMatchObject({ project: "gold", folder: "/home/gold", kind: "thread_failed", key: String(id) });
  expect(kinds(deps, T0 + (deps.cfg.failedLookbackHours + 1) * H)).toEqual([]);
});

test("thread_waiting: a thread waiting longer than waitingHours; a recent one is not", () => {
  const { ledger, deps } = setup();
  thread(ledger, { project: "gold", folder: "/home/gold", state: "waiting", at: T0 });
  expect(kinds(deps, T0 + 11 * H)).toEqual([]);
  expect(kinds(deps, T0 + 13 * H)).toEqual(["thread_waiting"]);
  // ADR-0059: the thread, its title and since when — the console says "waiting 13h for an answer".
  const d = engineDrafts(deps, T0 + 13 * H).find((x) => x.kind === "thread_waiting")!;
  expect(d.facts).toMatchObject({ since: T0 });
  expect(typeof d.facts!.threadTitle).toBe("string");
});

test("decision_stale: an open decision older than decisionStaleHours; no project → the company", () => {
  const { ledger, deps } = setup();
  ledger.openDecision({ kind: "decision", question: "ship the fare list?", project: "gold", folder: "/home/gold" }, T0);
  ledger.openDecision({ kind: "decision", question: "which repo?" }, T0);
  ledger.openDecision({ kind: "alert", question: "disk 90%" }, T0);
  expect(kinds(deps, T0 + 23 * H)).toEqual([]);
  const ds = engineDrafts(deps, T0 + 25 * H);
  expect(ds.map((d) => [d.kind, d.project, d.folder])).toEqual([
    ["decision_stale", "gold", "/home/gold"],
    ["decision_stale", "agent", "/home/neo/agent"],
  ]);
});

test("ctx_window_suspect: occupancy over 1 names the model and the window; a sane one is quiet", () => {
  let occ = 0.5;
  const { registry, deps } = setup({ measure: () => ({ occupancy: occ, model: "claude-opus-5-5", windowTokens: 200_000 }) });
  const s = session(registry, "/home/gold");
  registry.setSdkSessionId(s.id, "sdk-1");
  expect(kinds(deps, T0)).toEqual([]);
  occ = 1.4;
  const [d] = engineDrafts(deps, T0);
  expect(d).toMatchObject({ project: s.name, kind: "ctx_window_suspect", key: "/home/gold" });
  expect(d!.title).toContain("claude-opus-5-5");
  expect(d!.title).toContain("200000");
  expect(d!.title).toContain("140%");
});

test("a measure that throws costs only its own kind, never the other items", () => {
  const { ledger, registry, deps } = setup({ measure: () => { throw new Error("transcript unreadable"); } });
  const s = session(registry, "/home/gold");
  registry.setSdkSessionId(s.id, "sdk-1");
  ledger.setTodoPaused("/home/gold", "a todo failed", T0);
  expect(kinds(deps, T0 + 7 * H)).toEqual(["queue_paused"]);
});

test("runEngineProducer reconciles: items open, then resolve when the cause is gone", () => {
  const { ledger, deps } = setup();
  ledger.setTodoPaused("/home/gold", "a todo failed", T0);
  runEngineProducer(deps, T0 + 7 * H);
  expect(listOpen(ledger, { now: T0 + 7 * H }).map((r) => r.kind)).toEqual(["queue_paused"]);
  ledger.setTodoPaused("/home/gold", null);
  runEngineProducer(deps, T0 + 8 * H);
  expect(listOpen(ledger, { now: T0 + 8 * H })).toEqual([]);
});

test("a kind whose read fails keeps its open items (no false resolve); the other kinds still reconcile", () => {
  let broken = false;
  const { ledger, registry, deps } = setup({
    measure: () => {
      if (broken) throw new Error("transcript unreadable");
      return { occupancy: 1.4, model: "m", windowTokens: 200_000 };
    },
  });
  const s = session(registry, "/home/gold");
  registry.setSdkSessionId(s.id, "sdk-1");
  ledger.setTodoPaused("/home/gold", "a todo failed", T0);
  runEngineProducer(deps, T0 + 7 * H);
  expect(listOpen(ledger, { now: T0 + 7 * H }).map((r) => r.kind).sort()).toEqual(["ctx_window_suspect", "queue_paused"]);
  broken = true;
  ledger.setTodoPaused("/home/gold", null);
  runEngineProducer(deps, T0 + 8 * H);
  expect(listOpen(ledger, { now: T0 + 8 * H }).map((r) => r.kind)).toEqual(["ctx_window_suspect"]);
});

test("more waiting threads than one page: the oldest are read first and nothing is falsely resolved", () => {
  const { ledger, deps } = setup();
  for (let i = 0; i < 102; i++) thread(ledger, { project: "gold", folder: "/home/gold", state: "waiting", at: T0 + i });
  const first = runEngineProducer(deps, T0 + 20 * H);
  expect(first.opened).toHaveLength(100);
  const keys = new Set(listOpen(ledger, { now: T0 + 20 * H }).map((r) => Number(r.key)));
  const ids = ledger.threadsByState("waiting", { limit: 200 }).map((t) => t.id);
  expect(keys.has(Math.min(...ids))).toBe(true); // the oldest waiting thread is in
  expect(runEngineProducer(deps, T0 + 21 * H).resolved).toEqual([]);
});

test("project names come from the folder, the same for every kind (a session named gold-2 is still gold)", () => {
  const { registry, deps } = setup();
  session(registry, "/home/other/gold");
  const s2 = session(registry, "/home/gold");
  expect(s2.name).toBe("gold-2");
  registry.noteBlocked(s2.id, { kind: "approval", label: "Bash", since: T0 });
  expect(engineDrafts(deps, T0 + H).map((d) => d.project)).toEqual(["gold"]);
});

test("a new ctx_window_suspect item also records one event naming the model and window", () => {
  const { ledger, registry, deps } = setup({ measure: () => ({ occupancy: 2.35, model: "claude-opus-5-5", windowTokens: 200_000 }) });
  const s = session(registry, "/home/gold");
  registry.setSdkSessionId(s.id, "sdk-1");
  runEngineProducer(deps, T0);
  runEngineProducer(deps, T0 + 60_000);
  const ev = ledger.listEvents({ kind: "ctx_window_suspect" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ model: "claude-opus-5-5", windowTokens: 200_000, occupancy: 2.35 });
});

test("every kind the producer emits is listed in ENGINE_KINDS", () => {
  expect([...ENGINE_KINDS].sort()).toEqual(["approval_stuck", "backup_failed", "ctx_window_suspect", "decision_stale", "dispatch_spinning", "history_degraded", "history_off", "instruction_changed", "queue_paused", "thread_failed", "thread_waiting"]);
});

test("readAttentionCfg: defaults, and only well-typed positive numbers are kept", () => {
  expect(readAttentionCfg(undefined)).toEqual({ queuePausedHours: 6, waitingHours: 12, decisionStaleHours: 24, failedLookbackHours: 72, keepResolvedDays: 30, snoozeHours: 24, listLines: 30, listButtons: 10, staleBranchDays: 21, worktreeIdleHours: 12, digestAt: "0 8 * * *" });
  expect(readAttentionCfg({ waitingHours: 2, decisionStaleHours: "x", queuePausedHours: -1 })).toMatchObject({ waitingHours: 2, decisionStaleHours: 24, queuePausedHours: 6 });
});


// ADR-0094 (IF.20): the instruction check's event becomes an attention item for itemHours.
function instructionEvent(l: Ledger, at: number, over: Record<string, unknown> = {}): void {
  l.recordEvent("instruction_files_changed", { at, folder: "/home/gold", data: { project: "gold", folder: "/home/gold", launch: "loop", paths: ["/home/gold/CLAUDE.md"], count: 1, truncated: false, ...over } });
}

test("IF.20 each instruction_files_changed event inside itemHours is one open high item", () => {
  const { ledger, deps } = setup();
  instructionEvent(ledger, T0);
  instructionEvent(ledger, T0 + H, { paths: ["/home/gold/.claude/settings.json", "/home/gold/AGENTS.md"], count: 2, launch: "dispatch" });
  runEngineProducer(deps, T0 + 2 * H);
  const open = listOpen(ledger, { now: T0 + 2 * H }).filter((r) => r.kind === "instruction_changed");
  expect(open).toHaveLength(2);
  expect(new Set(open.map((r) => r.key)).size).toBe(2);
  const first = open.find((r) => r.facts?.launch === "loop")!;
  expect(first).toMatchObject({ source: "engine", severity: "high", project: "gold", folder: "/home/gold", title: "Instruction files changed during an unattended run: /home/gold/CLAUDE.md" });
  expect(first.facts).toMatchObject({ paths: "/home/gold/CLAUDE.md", launch: "loop", project: "gold", at: T0, since: T0 });
});

test("IF.20 (W7 9.9.3) a memory file whose content matches the latest memory_write is the engine's own write: no item; a later edit is reported", () => {
  const { ledger, deps } = setup();
  const dir = mkdtempSync(join(tmpdir(), "if-mem-"));
  const note = join(dir, "feedback_x.md");
  const other = join(dir, "other.md");
  writeFileSync(note, "engine text\n");
  writeFileSync(other, "worker text\n");
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  ledger.recordEvent("memory_write", { at: T0 - 1, data: { project: "gold", file: "feedback_x.md", sha256: sha("engine text\n") } });
  instructionEvent(ledger, T0, { paths: [note], count: 1 });
  instructionEvent(ledger, T0 + 1, { paths: [note, other], count: 2 });
  runEngineProducer(deps, T0 + H);
  const open = listOpen(ledger, { now: T0 + H }).filter((r) => r.kind === "instruction_changed");
  expect(open).toHaveLength(1);
  expect(open[0]!.facts).toMatchObject({ paths: other, count: 1 });
  // the file is edited after the engine wrote it: the hash no longer matches, so it is reported
  writeFileSync(note, "changed by a worker\n");
  runEngineProducer(deps, T0 + H + 1);
  expect(listOpen(ledger, { now: T0 + H + 1 }).filter((r) => r.kind === "instruction_changed").length).toBe(2);
});

test("IF.20 one memory journal read per scan, with the newest write winning and no link or oversized exemption", () => {
  const { ledger, deps } = setup({ instructionMaxFileBytes: 4 });
  const dir = mkdtempSync(join(tmpdir(), "if-replaced-"));
  const files = ["same.md", "old.md", "link.md", "long.md"];
  const remember = (file: string, text: string) => ledger.recordEvent("memory_write", {
    at: T0 - 1, data: { project: "gold", file, sha256: createHash("sha256").update(text).digest("hex") },
  });
  try {
    for (const file of files) {
      const path = join(dir, file);
      const text = file === "long.md" ? "large" : "same";
      if (file === "link.md") symlinkSync(join(dir, "same.md"), path);
      else writeFileSync(path, text);
      remember(file, text);
      if (file === "old.md") remember(file, "edit");
      instructionEvent(ledger, T0, { paths: [path] });
    }
    let queries = 0;
    const list = ledger.listEvents;
    ledger.listEvents = opts => {
      if (opts?.kind === "memory_write") queries++;
      return list(opts);
    };
    const scan = () => engineDrafts(deps, T0 + H).filter(d => d.kind === "instruction_changed").map(d => d.facts!.paths).sort();
    expect(scan()).toEqual(["link.md", "long.md", "old.md"].map(file => join(dir, file)));
    expect(queries).toBe(1);
    remember("old.md", "same");
    expect(scan()).toEqual(["link.md", "long.md"].map(file => join(dir, file)));
    expect(queries).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("IF.20 a dismissed item stays closed on the next scan; an event older than itemHours resolves its item", () => {
  const { ledger, deps } = setup();
  instructionEvent(ledger, T0);
  instructionEvent(ledger, T0 + H);
  runEngineProducer(deps, T0 + 2 * H);
  const [a, b] = listOpen(ledger, { now: T0 + 2 * H });
  dismiss(ledger, a!.id, T0 + 2 * H);
  runEngineProducer(deps, T0 + 3 * H);
  expect(listOpen(ledger, { now: T0 + 3 * H }).map((r) => r.id)).toEqual([b!.id]);
  // itemHours is 72: at T0 + 73h the first event is outside the window, the second (T0 + H) is still inside.
  runEngineProducer(deps, T0 + 73 * H);
  expect(listOpen(ledger, { now: T0 + 73 * H }).map((r) => r.id)).toEqual([b!.id]);
  runEngineProducer(deps, T0 + 74 * H);
  expect(listOpen(ledger, { now: T0 + 74 * H })).toEqual([]);
});

test("IF.20 the item window follows instructionItemHours", () => {
  const { ledger, deps } = setup({ instructionItemHours: 2 });
  instructionEvent(ledger, T0);
  runEngineProducer(deps, T0 + H);
  expect(listOpen(ledger, { now: T0 + H })).toHaveLength(1);
  runEngineProducer(deps, T0 + 3 * H);
  expect(listOpen(ledger, { now: T0 + 3 * H })).toEqual([]);
});

test("item 10: an instruction event read cut at one page is partial: the items past the page stay open", () => {
  const { ledger, deps } = setup();
  instructionEvent(ledger, T0, { paths: ["/home/gold/first.md"] });
  runEngineProducer(deps, T0 + H);
  for (let i = 0; i < 100; i++) instructionEvent(ledger, T0 + H + i, { paths: [`/home/gold/f${i}.md`] });
  runEngineProducer(deps, T0 + 2 * H);
  // (listOpen is itself capped at one page: count the live rows.)
  const live = ledger.attentionRows("gold", "engine").filter((r) => r.kind === "instruction_changed" && r.resolvedAt === undefined);
  expect(live).toHaveLength(101);
});

test("item 11: overlapping runs that changed the same path give one item; a later separate run gives its own", () => {
  const { ledger, deps } = setup();
  const p = "/home/gold/memory/MEMORY.md";
  // A and B lived at the same time (B started before A ended); both saw the change.
  instructionEvent(ledger, T0 + 10, { paths: [p], startedAt: T0, overlap: 1 });
  instructionEvent(ledger, T0 + 20, { paths: [p], startedAt: T0 + 5, overlap: 1 });
  runEngineProducer(deps, T0 + H);
  const one = listOpen(ledger, { now: T0 + H }).filter((r) => r.kind === "instruction_changed");
  expect(one).toHaveLength(1);
  expect(one[0]!.severity).toBe("normal"); // another session was live in the folder: not certainly the unattended run's
  expect(one[0]!.facts).toMatchObject({ overlap: 1 });
  // A run that started after those ended is a separate event with its own item (and no overlap: high).
  instructionEvent(ledger, T0 + 2 * H, { paths: [p], startedAt: T0 + 2 * H - 5, overlap: 0 });
  runEngineProducer(deps, T0 + 3 * H);
  const two = listOpen(ledger, { now: T0 + 3 * H }).filter((r) => r.kind === "instruction_changed");
  expect(two).toHaveLength(2);
  expect(two.map((r) => r.severity).sort()).toEqual(["high", "normal"]);
});

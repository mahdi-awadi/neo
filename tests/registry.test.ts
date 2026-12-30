import { test, expect } from "bun:test";
import { createRegistry, trackApprovals } from "../src/engine/registry";
import type { Order } from "../src/types";

function order(over: Partial<Order> = {}): Order {
  return {
    id: over.id ?? crypto.randomUUID(),
    source: over.source ?? "neo",
    folder: over.folder ?? "/home/neo/projects/alpha",
    task: over.task ?? "do it",
    chatId: over.chatId ?? 100,
    createdAt: over.createdAt ?? 1,
  };
}

test("add registers a session addressable by id, name, and chat", () => {
  const reg = createRegistry();
  const o = order({ folder: "/home/neo/projects/alpha", chatId: 100 });
  const s = reg.add(o, 1000);
  expect(s.id).toBe(o.id);
  expect(s.name).toBe("alpha");
  expect(s.sdkSessionId).toBe("");
  expect(s.status).toBe("running");
  expect(s.startedAt).toBe(1000);
  expect(s.lastActivityAt).toBe(1000);
  expect(reg.get(o.id)).toEqual(s);
  expect(reg.findByName("alpha")).toEqual(s);
  // A freshly-added project is NOT addressable by chat until it's explicitly focused (default = company).
  expect(reg.findByChat(100)).toBeUndefined();
  reg.setFocus(100, o.id, "once");
  expect(reg.findByChat(100)).toEqual(s);
});

test("tracks a default (fallback) session, gone once removed", () => {
  const reg = createRegistry();
  const s = reg.add(order({ folder: "/home/neo/agent", chatId: -1 }), 1);
  expect(reg.getDefault()).toBeUndefined();
  reg.setDefault(s.id);
  expect(reg.getDefault()?.id).toBe(s.id);
  reg.remove(s.id);
  expect(reg.getDefault()).toBeUndefined();
});

test("tracks two concurrent sessions independently", () => {
  const reg = createRegistry();
  reg.add(order({ folder: "/p/alpha", chatId: 1 }), 1);
  reg.add(order({ folder: "/p/beta", chatId: 2 }), 2);
  expect(reg.list().length).toBe(2);
});

test("uniquifies names when two sessions share a folder basename", () => {
  const reg = createRegistry();
  reg.add(order({ folder: "/x/proj", chatId: 1 }), 1);
  const second = reg.add(order({ folder: "/y/proj", chatId: 2 }), 2);
  expect(second.name).toBe("proj-2");
});

test("a main session can only replace the exact idle entry for that folder", () => {
  const reg = createRegistry();
  const first = reg.add(order(), 1);
  const next = order();
  expect(() => reg.add(next, 2)).toThrow();
  expect(() => reg.add(next, 2, { replaceIdle: first })).toThrow();
  reg.setStatus(first.id, "idle");
  expect(() => reg.add(next, 2)).toThrow();
  reg.attachControl(first.id, { active: () => true, followUp() {}, interrupt: async () => {} });
  expect(() => reg.add(next, 2, { replaceIdle: first })).toThrow();
  reg.detachControl(first.id);
  expect(() => reg.add(next, 2, { replaceIdle: { ...first } })).toThrow();
  expect(() => reg.add(order({ folder: "/elsewhere/alpha" }), 2, { replaceIdle: first })).toThrow();
  expect(reg.list()).toEqual([first]);
  reg.setDefault(first.id);
  expect(() => reg.add(next, 2, { replaceIdle: first })).toThrow();
  expect(reg.getDefault()).toBe(first);
});

test("replacing an idle project keeps its name and leaves side lanes and namesakes alone", () => {
  const reg = createRegistry();
  const other = reg.add(order({ folder: "/elsewhere/alpha" }), 1);
  const first = reg.add(order(), 2);
  const side = reg.add(order(), 3, { lane: { kind: "read-only", projectFolder: first.order.folder } });
  reg.setStatus(first.id, "idle");
  reg.setSdkSessionId(first.id, "prior-thread", "codex");
  reg.restoreCause(first.id, { threadId: 3, msgId: 4 });
  reg.setFocus(1, first.id, "pinned");
  reg.setFocus(2, other.id, "once");
  const next = reg.add(order(), 4, { replaceIdle: first });
  expect(reg.get(first.id)).toBeUndefined();
  expect(reg.findByName("alpha-2")).toBe(next);
  expect(reg.findByFolder(next.order.folder)).toBe(next);
  expect(reg.findByChat(1)).toBe(next);
  expect(reg.findByChat(2)).toBe(other);
  expect(reg.sideLanes()).toEqual([side]);
  expect(reg.lastCauseOf(first.id)).toBeUndefined();
  expect(reg.lastCauseOf(next.id)).toBeUndefined();
  expect(next.sdkSessionId).toBe("");
  expect(next.sdkProvider).toBeUndefined();
  expect(() => reg.add(order(), 5, { replaceIdle: first })).toThrow();
});

test("findByChat returns ONLY the focused session — no most-recent fallback (default = company)", () => {
  const reg = createRegistry();
  const a = reg.add(order({ folder: "/p/a", chatId: 5 }), 1);
  reg.add(order({ folder: "/p/b", chatId: 5 }), 2);
  // Nothing focused: findByChat is undefined so the pipeline falls back to the company/default.
  expect(reg.findByChat(5)).toBeUndefined();
  reg.setFocus(5, a.id, "pinned");
  expect(reg.findByChat(5)?.id).toBe(a.id);
});

test("getFocus carries the mode and drops when the focused session closes", () => {
  const reg = createRegistry();
  const a = reg.add(order({ folder: "/p/a", chatId: 5 }), 1);
  reg.setFocus(5, a.id, "once");
  expect(reg.getFocus(5)).toEqual({ session: reg.get(a.id)!, mode: "once" });
  reg.setStatus(a.id, "done"); // closed → focus no longer resolves
  expect(reg.getFocus(5)).toBeUndefined();
  expect(reg.findByChat(5)).toBeUndefined();
});

test("clearFocus reverts a chat to the default target", () => {
  const reg = createRegistry();
  const a = reg.add(order({ folder: "/p/a", chatId: 5 }), 1);
  reg.setFocus(5, a.id, "pinned");
  expect(reg.findByChat(5)?.id).toBe(a.id);
  reg.clearFocus(5);
  expect(reg.getFocus(5)).toBeUndefined();
  expect(reg.findByChat(5)).toBeUndefined();
});

test("focus is per-chat: focusing in one chat never leaks into another", () => {
  const reg = createRegistry();
  const a = reg.add(order({ folder: "/p/a", chatId: 5 }), 1);
  reg.setFocus(5, a.id, "once");
  expect(reg.getFocus(5)?.session.id).toBe(a.id);
  expect(reg.getFocus(7)).toBeUndefined();
});

test("attachControl stores a control handle retrievable by id and cleared on remove", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o, 1);
  const ctrl = { followUp: () => {}, interrupt: async () => {} };
  reg.attachControl(o.id, ctrl);
  expect(reg.getControl(o.id)).toBe(ctrl);
  reg.remove(o.id);
  expect(reg.getControl(o.id)).toBeUndefined();
});

test("attachControl after the session was removed does not leak a control (best-effort interrupts, doesn't store)", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o, 1);
  reg.remove(o.id); // e.g. /kill during a pending gate
  let interrupted = false;
  const ctrl = { followUp: () => {}, interrupt: async () => void (interrupted = true) };
  reg.attachControl(o.id, ctrl);
  expect(reg.getControl(o.id)).toBeUndefined();
  expect(interrupted).toBe(true);
});

test("touch, setStatus, setSdkSessionId, and remove mutate the entry", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o, 1);
  reg.touch(o.id, 50);
  reg.setStatus(o.id, "idle");
  reg.setSdkSessionId(o.id, "sdk-xyz");
  const s = reg.get(o.id)!;
  expect(s.lastActivityAt).toBe(50);
  expect(s.status).toBe("idle");
  expect(s.sdkSessionId).toBe("sdk-xyz");
  reg.remove(o.id);
  expect(reg.get(o.id)).toBeUndefined();
});

test("noteActivity sets the label and keeps `since` while the label is unchanged", () => {
  const r = createRegistry();
  const s = r.add({ id: "a1", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteActivity(s.id, "Bash: bun test", 100);
  expect(r.get(s.id)?.activity).toEqual({ label: "Bash: bun test", since: 100 });
  r.noteActivity(s.id, "Bash: bun test", 500); // same label -> since unchanged (measures how long it's ground on it)
  expect(r.get(s.id)?.activity).toEqual({ label: "Bash: bun test", since: 100 });
  r.noteActivity(s.id, "replying", 900); // new label -> since resets
  expect(r.get(s.id)?.activity).toEqual({ label: "replying", since: 900 });
});

test("noteAlert stamps alertedAt", () => {
  const r = createRegistry();
  const s = r.add({ id: "a2", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteAlert(s.id, 42);
  expect(r.get(s.id)?.alertedAt).toBe(42);
});

test("noteHeartbeat advances the authoritative activity clock without touching the label", () => {
  const r = createRegistry();
  const s = r.add({ id: "h1", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteActivity(s.id, "Bash: bun test", 100);
  r.noteHeartbeat(s.id, 5_000); // a partial generation delta: alive, nothing new to show
  expect(r.get(s.id)?.lastActivityAt).toBe(5_000);
  expect(r.get(s.id)?.activity).toEqual({ label: "Bash: bun test", since: 100 });
});

test("noteActivity also advances the activity clock (a tool call IS activity)", () => {
  const r = createRegistry();
  const s = r.add({ id: "h2", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteActivity(s.id, "Bash: bun test", 100);
  expect(r.get(s.id)?.lastActivityAt).toBe(100);
  r.noteActivity(s.id, "Bash: bun test", 900); // same label, still a fresh sign of life
  expect(r.get(s.id)?.lastActivityAt).toBe(900);
});

test("noteOutput advances both clocks — operator-visible output is also activity", () => {
  const r = createRegistry();
  const s = r.add({ id: "h3", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteOutput(s.id, 700);
  expect(r.get(s.id)?.lastOutputAt).toBe(700);
  expect(r.get(s.id)?.lastActivityAt).toBe(700);
});

test("noteBlocked records and clears what the operator owes the session", () => {
  const r = createRegistry();
  const s = r.add({ id: "h4", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  r.noteBlocked(s.id, { kind: "approval", label: "Write outside project", since: 10 });
  expect(r.get(s.id)?.blockedOn).toEqual({ kind: "approval", label: "Write outside project", since: 10 });
  r.noteBlocked(s.id, undefined);
  expect(r.get(s.id)?.blockedOn).toBeUndefined();
});

test("late approval answers cannot clear a newer decision or another run's hold", () => {
  const r = createRegistry();
  const s = r.add(order(), 0);
  r.setStatus(s.id, "running", 0);
  const phases: string[] = [];
  const ask = trackApprovals(r, s.id, phase => phases.push(phase));
  const release = ask("first", 10);
  const decision = { kind: "decision", label: "plan", since: 20 } as const;
  r.noteBlocked(s.id, decision);
  release(100);
  release(110);
  expect(s.blockedOn).toBe(decision);
  expect(s.lastActivityAt).toBe(0);
  expect(phases).toEqual(["held", "resumed"]);

  r.noteBlocked(s.id, undefined);
  const old = ask("same", 200);
  r.setStatus(s.id, "idle");
  r.setStatus(s.id, "running", 200);
  const current = trackApprovals(r, s.id)("same", 200);
  old(300);
  expect(s.blockedOn?.kind).toBe("approval");
  expect(s.lastActivityAt).toBe(200);
  current(400);
  expect(s.lastActivityAt).toBe(400);
  expect(s.approvalEndedAt).toBe(400);
  r.noteTurnActive(s.id, 500);
  expect(s.approvalEndedAt).toBeUndefined();
});

test("the clock helpers ignore an unknown id instead of throwing (observer-only contract)", () => {
  const r = createRegistry();
  expect(() => r.noteHeartbeat("gone", 1)).not.toThrow();
  expect(() => r.noteOutput("gone", 1)).not.toThrow();
  expect(() => r.noteBlocked("gone", undefined)).not.toThrow();
});

test("cause bookkeeping: newest delivered cause wins, endTurn answers all and clears", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  expect(reg.causeOf(o.id)).toBeUndefined();
  reg.setCause(o.id, { msgId: 1, threadId: 1 });
  reg.setCause(o.id, { msgId: 2, threadId: 1 });
  expect(reg.causeOf(o.id)).toEqual({ msgId: 2, threadId: 1 });
  expect(reg.endTurn(o.id)).toEqual([{ msgId: 1, threadId: 1 }, { msgId: 2, threadId: 1 }]);
  expect(reg.causeOf(o.id)).toBeUndefined();
  expect(reg.endTurn(o.id)).toEqual([]);
  reg.setCause(o.id, { msgId: 3, threadId: 3 });
  reg.remove(o.id);
  expect(reg.causeOf(o.id)).toBeUndefined();
});

test("lastCauseOf keeps the newest cause after the turn ends, until the session is removed", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  expect(reg.lastCauseOf(o.id)).toBeUndefined();
  reg.setCause(o.id, { msgId: 1, threadId: 1 });
  reg.setCause(o.id, { msgId: 2, threadId: 2 });
  reg.endTurn(o.id);
  expect(reg.lastCauseOf(o.id)).toEqual({ msgId: 2, threadId: 2 });
  reg.remove(o.id);
  expect(reg.lastCauseOf(o.id)).toBeUndefined();
});

test("turn accounting: a turn answers only what it consumed; unconsumed causes wait for the next turn", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  const A = { msgId: 1, threadId: 1 };
  const B = { msgId: 2, threadId: 2 };
  reg.setCause(o.id, A);
  reg.startTurn(o.id, 1);
  reg.setCause(o.id, B);
  expect(reg.causeOf(o.id)).toEqual(A); // newest consumed by the current turn
  expect(reg.pendingCauses(o.id)).toEqual([A, B]);
  expect(reg.endTurn(o.id)).toEqual([A]);
  expect(reg.pendingCauses(o.id)).toEqual([B]);
  reg.startTurn(o.id, 1);
  expect(reg.causeOf(o.id)).toEqual(B);
  expect(reg.endTurn(o.id)).toEqual([B]);
  expect(reg.lastCauseOf(o.id)).toEqual(B);
});

test("turn accounting: an input without a cause takes its turn slot; endTurn all answers what is left", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  const B = { msgId: 2, threadId: 2 };
  reg.deliver(o.id); // e.g. a dispatcher report: no operator message
  reg.setCause(o.id, B);
  reg.startTurn(o.id, 1);
  expect(reg.causeOf(o.id)).toBeUndefined(); // the uncaused input is what runs
  expect(reg.endTurn(o.id)).toEqual([]);
  expect(reg.endTurn(o.id, { all: true })).toEqual([B]);
  expect(reg.pendingCauses(o.id)).toEqual([]);
});

test("restoreCause seeds only the last cause: no live cause, nothing pending", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  reg.restoreCause(o.id, { msgId: 9, threadId: 9 });
  expect(reg.causeOf(o.id)).toBeUndefined();
  expect(reg.pendingCauses(o.id)).toEqual([]);
  expect(reg.lastCauseOf(o.id)).toEqual({ msgId: 9, threadId: 9 });
});

test("rolling back a failed SDK start withdraws only its input and restores previous attribution", () => {
  const reg = createRegistry();
  const o = order();
  reg.add(o);
  const old = { msgId: 1, threadId: 1 };
  const failed = { msgId: 2, threadId: 2 };
  const later = { msgId: 3, threadId: 3 };
  reg.restoreCause(o.id, old);
  const undo = reg.deliver(o.id, failed);
  reg.startTurn(o.id, 1);
  reg.deliver(o.id, later);
  undo(); undo();
  expect(reg.lastCauseOf(o.id)).toEqual(old);
  expect(reg.pendingCauses(o.id)).toEqual([later]);
  expect(reg.causeOf(o.id)).toEqual(later);
});

test("a stale rollback cannot withdraw an input belonging to a replacement session", () => {
  const reg = createRegistry();
  const o = order();
  const cause = { msgId: 9, threadId: 3 };
  reg.add(o);
  const undo = reg.deliver(o.id, cause);
  reg.remove(o.id);
  reg.add(o);
  reg.deliver(o.id, cause);
  reg.startTurn(o.id, 1);
  undo();
  expect(reg.lastCauseOf(o.id)).toBe(cause);
  expect(reg.pendingCauses(o.id)).toEqual([cause]);
});

test("noteProgress moves both clocks; noteHeartbeat moves only activity", () => {
  const reg = createRegistry();
  const s = reg.add(order(), 1);
  expect(s.lastProgressAt).toBeUndefined();
  reg.noteProgress(s.id, 5);
  reg.noteHeartbeat(s.id, 9);
  expect(reg.get(s.id)).toMatchObject({ lastProgressAt: 5, lastActivityAt: 9 });
  reg.noteProgress("gone", 10);
});

test("a held stop is dropped when the session starts a later run", () => {
  const reg = createRegistry();
  const s = reg.add(order(), 1);
  reg.holdStop(s.id, { by: { kind: "operator", surface: "web" }, code: "operator_stop", at: 2 });
  reg.setStatus(s.id, "idle");
  reg.setStatus(s.id, "running");
  let calls = 0;
  reg.attachControl(s.id, { followUp: () => {}, interrupt: async () => void calls++ });
  expect(calls).toBe(0);
});

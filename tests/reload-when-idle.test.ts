// 3 Dec 2026: ~15 reloads in a day, each cutting 2–4 running tasks (eticket-v3 #1850 among them). /reload now
// waits for running work to finish (the queue starts nothing new meanwhile), bounded by a maximum wait;
// `/reload now` keeps the immediate drain.
import { test, expect } from "bun:test";
import { createLifecycle, reloadDue, RELOAD_WAIT_MAX_MS_DEFAULT } from "../src/engine/reload";
import { handleCommand } from "../src/engine/commands";

test("a pending reload holds new work but is not a drain", () => {
  const l = createLifecycle();
  expect(l.reloadPending()).toBe(false);
  l.setReloadPending(1_000);
  expect(l.reloadPending()).toBe(true);
  expect(l.draining()).toBe(false);
  expect(l.reloadPendingSince()).toBe(1_000);
});

test("a pending reload is due when no work runs, or at the maximum wait", () => {
  expect(reloadDue({ since: undefined, busy: 0, now: 5_000, maxWaitMs: 60_000 })).toBe(false);
  expect(reloadDue({ since: 0, busy: 2, now: 5_000, maxWaitMs: 60_000 })).toBe(false);
  expect(reloadDue({ since: 0, busy: 0, now: 5_000, maxWaitMs: 60_000 })).toBe(true);
  expect(reloadDue({ since: 0, busy: 2, now: 60_000, maxWaitMs: 60_000 })).toBe(true);
  expect(RELOAD_WAIT_MAX_MS_DEFAULT).toBe(30 * 60_000);
});

test("/reload waits for running work; /reload now drains at once", async () => {
  const calls: string[] = [];
  const deps = {
    requestReload: () => void calls.push("now"),
    requestReloadWhenIdle: () => {
      calls.push("idle");
      return ["eticket-v3 #1861"];
    },
  };
  const waited = handleCommand("/reload", 1, deps as never);
  expect(calls).toEqual(["idle"]);
  expect(waited?.text).toContain("eticket-v3 #1861");
  expect(waited?.text).toContain("/reload now");
  handleCommand("/reload now", 1, deps as never);
  expect(calls).toEqual(["idle", "now"]);
});

test("/reload with nothing running reloads at once", async () => {
  const calls: string[] = [];
  const deps = { requestReload: () => void calls.push("now"), requestReloadWhenIdle: () => (calls.push("idle"), []) };
  const r = handleCommand("/reload", 1, deps as never);
  expect(calls).toEqual(["idle"]);
  expect(r?.text).toContain("reloading");
});

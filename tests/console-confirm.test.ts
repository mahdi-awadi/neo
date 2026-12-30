// A destructive one-tap control (the project kill ✕) needs a second tap on every pointer (it is
// always visible on touch, next to the row's own tap target): the first tap arms it, a second tap within the
// window fires, a late second tap arms again.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { CONFIRM_MIN_MS, CONFIRM_WINDOW_MS, armedFor, confirmTap } from "../src/frontends/web/confirm";

const APP = readFileSync(join(import.meta.dir, "../src/frontends/web/app.ts"), "utf8");

test("confirmTap: arm, then fire inside the window; a late tap arms again", () => {
  expect(confirmTap(undefined, 1000)).toBe("arm");
  expect(confirmTap(1000, 1000 + CONFIRM_WINDOW_MS - 1)).toBe("fire");
  expect(confirmTap(1000, 1000 + CONFIRM_WINDOW_MS + 1)).toBe("arm");
});

test("the kill button uses an icon (no font glyph), an accessible name, and the two-tap rule", () => {
  expect(APP).not.toContain('k.textContent = "✕"');
  expect(APP).toContain("confirmTap(");
  expect(APP).toMatch(/k\.setAttribute\("aria-label"/);
  expect(en.projects.killConfirm).toBeTruthy();
  expect(ar.projects.killConfirm).toBeTruthy();
  expect(ar.projects.killConfirm).not.toBe(en.projects.killConfirm);
});

test("armedFor: an arm survives a re-render inside the window and expires after it", () => {
  const arms = new Map<number, number>();
  expect(armedFor(arms, 1, 5000)).toBeUndefined();
  arms.set(1, 1000);
  expect(armedFor(arms, 1, 1000 + CONFIRM_WINDOW_MS - 1)).toBe(1000);
  expect(armedFor(arms, 1, 1000 + CONFIRM_WINDOW_MS + 1)).toBeUndefined();
  expect(arms.has(1)).toBe(false); // an expired arm is dropped
});

test("renderProjects keeps kill arms in a module-level Map and restores them on rebuild", () => {
  expect(APP).toMatch(/^const killArms = new Map<[^>]+>\(\);$/m);
  expect(APP).toContain("armedFor(killArms, target");
  expect(APP).toContain("killArms.delete(target)");
});

test("confirmTap: a second tap inside CONFIRM_MIN_MS waits (a double-click never fires)", () => {
  expect(CONFIRM_MIN_MS).toBe(600);
  expect(confirmTap(1000, 1599)).toBe("wait");
  expect(confirmTap(1000, 1600)).toBe("fire");
  expect(confirmTap(1000, 5001)).toBe("arm");
  const arms = new Map<string, number>([["s1:o1", 1000]]);
  expect(armedFor(arms, "s1:o1", 1599)).toBe(1000); // a waiting tap leaves the arm as it was
  expect(armedFor(arms, "s1:o2", 1599)).toBeUndefined(); // a new target of the same row is not armed
});

test("no caller of confirmTap treats \"wait\" as a fire", () => {
  const calls = APP.split("\n").filter((l) => l.includes("confirmTap("));
  expect(calls.length).toBeGreaterThan(1);
  // Each caller acts only on "fire": an early second tap ("wait") stops short of the request.
  expect(APP.split('!== "fire"').length - 1).toBe(calls.length);
});

test("a fired stop disarms its button, also when the server refuses it", () => {
  expect(APP).toContain("disarm(); // a refused stop");
});

test("the Recent list shows a stopped order as stopped by the operator (ADR-0167)", () => {
  const recent = APP.slice(APP.indexOf("function renderRecent("), APP.indexOf("function renderRecent(") + 900);
  expect(recent).toContain('o.status === "stopped" ? "⊘"');
  expect(recent).toContain('t("recent.stopped")');
});

// W7 spec §8.5: trailer mode `require` with verification `off` behaves as `ask`; the boot names each such project.
import { test, expect } from "bun:test";
import { requireWithoutVerify, trailerModeFor } from "../src/engine/trailers";
import type { TrailersCfg } from "../src/engine/history/defaults";
import type { VerifyCfg } from "../src/engine/verify-cfg";

const verify = (mode: string, projects: Record<string, { mode: string }> = {}) => ({ mode, projects }) as unknown as VerifyCfg;

test("trailerModeFor: project wins over the global mode", () => {
  const t: TrailersCfg = { mode: "ask", projects: { a: "require" } };
  expect(trailerModeFor(t, "a")).toBe("require");
  expect(trailerModeFor(t, "b")).toBe("ask");
});

test("lists projects with require while verification is off", () => {
  const t: TrailersCfg = { mode: "off", projects: { a: "require", b: "require", c: "ask" } };
  expect(requireWithoutVerify(t, verify("off", { b: { mode: "observe" } }))).toEqual(["a"]);
});

test("nothing when verification is on or trailers are not require", () => {
  expect(requireWithoutVerify({ mode: "require", projects: {} }, verify("enforce"))).toEqual([]);
  expect(requireWithoutVerify({ mode: "ask", projects: {} }, verify("off"))).toEqual([]);
});

test("a project whose verify mode is off while the global one is on is listed", () => {
  const t: TrailersCfg = { mode: "require", projects: {} };
  expect(requireWithoutVerify(t, verify("observe", { x: { mode: "off" } }))).toEqual(["x"]);
});

test("global require with global verify off and no named projects warns once for '*'", () => {
  expect(requireWithoutVerify({ mode: "require", projects: {} }, verify("off"))).toEqual(["*"]);
});

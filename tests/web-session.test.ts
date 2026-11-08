import { test, expect } from "bun:test";
import { createSessionStore } from "../src/engine/web-session";

const store = () => createSessionStore({ secret: "s3cr3t", ttlSec: 1000 });

test("issues a token that verifies back to the user id", () => {
  const s = store();
  const tok = s.issue(555, 1000);
  expect(s.verify(tok, 1500)).toBe(555);
});

test("rejects a tampered token", () => {
  const s = store();
  const tok = s.issue(555, 1000);
  const bad = tok.slice(0, -1) + (tok.endsWith("a") ? "b" : "a"); // flip last char
  expect(s.verify(bad, 1500)).toBeUndefined();
});

test("rejects an expired token", () => {
  const s = store();
  const tok = s.issue(555, 1000); // expires at 2000
  expect(s.verify(tok, 2001)).toBeUndefined();
});

test("rejects a token signed with a different secret", () => {
  const tok = createSessionStore({ secret: "one", ttlSec: 1000 }).issue(555, 1000);
  expect(createSessionStore({ secret: "two", ttlSec: 1000 }).verify(tok, 1500)).toBeUndefined();
});

test("rejects malformed tokens", () => {
  const s = store();
  expect(s.verify("garbage", 1500)).toBeUndefined();
  expect(s.verify("a.b", 1500)).toBeUndefined();
});

test("csrf: one stable token per session, different per session and per secret", () => {
  const s = store();
  const a = s.issue(555, 1000);
  const b = s.issue(555, 1001);
  expect(s.csrf(a)).toMatch(/^[0-9a-f]{64}$/);
  expect(s.csrf(a)).toBe(s.csrf(a));
  expect(s.csrf(a)).not.toBe(s.csrf(b));
  expect(s.csrf(a)).not.toBe(a.split(".")[2]); // not the session signature
  expect(createSessionStore({ secret: "other", ttlSec: 1000 }).csrf(a)).not.toBe(s.csrf(a));
});

test("csrfOk: only the session's own token passes; missing, short, long and non-hex are false", () => {
  const s = store();
  const a = s.issue(555, 1000);
  const b = s.issue(555, 1001);
  expect(s.csrfOk(a, s.csrf(a))).toBe(true);
  expect(s.csrfOk(a, s.csrf(b))).toBe(false);
  expect(s.csrfOk(a, null)).toBe(false);
  expect(s.csrfOk(a, "")).toBe(false);
  expect(s.csrfOk(a, s.csrf(a).slice(1))).toBe(false);
  expect(s.csrfOk(a, s.csrf(a) + "00")).toBe(false);
  expect(s.csrfOk(a, "z".repeat(64))).toBe(false);
});

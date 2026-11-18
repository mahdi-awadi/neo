// Review hardening of the card path: plan actions are own keys only, the who line escapes the surface, and a module's
// detail never replaces the translated outcome on the console.
import { expect, test } from "bun:test";
import { parseCardAction } from "../src/engine/card-actions";
import { isPlanAction } from "../src/engine/plans";
import { resultLine, translator } from "../src/engine/card-text";
import { whoLineHtml } from "../src/frontends/web/card-ui";
import { actOutcome } from "../src/frontends/web/act";
import EN from "../src/frontends/web/locales/en/console.json";
import AR from "../src/frontends/web/locales/ar/console.json";

test("a plan action is an own key: constructor and __proto__ are refused", () => {
  for (const s of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    expect(isPlanAction(s)).toBe(false);
    expect("error" in parseCardAction({ kind: "plan", id: 1, version: 1, action: s })).toBe(true);
  }
  expect(isPlanAction("approve")).toBe(true);
});

test("the who line escapes an unknown surface", () => {
  const html = whoLineHtml({ action: "allow", via: "<img src=x onerror=alert(1)>", at: 1000 }, translator(EN), 5000);
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img");
});

test("console result: the Arabic outcome first, the detail under it", () => {
  const t = translator(AR);
  const line = resultLine({ code: "done", detail: "queued as #12" }, t, { stacked: true });
  expect(line.startsWith("تم")).toBe(true);
  expect(line).toContain("queued as #12");
  expect(resultLine({ code: "done", detail: "queued as #12" }, t)).toBe("queued as #12");
  expect(resultLine({ code: "done" }, t, { stacked: true })).toBe("تم");
});

test("a csrf refusal body reads as words, never the bare code", () => {
  const body = { ok: false, error: "csrf", text: "Your console session changed. Open the page again." };
  expect(actOutcome(403, body).text).not.toBe("csrf");
  expect(actOutcome(403, body).text).toContain("session changed");
});

test("the console's dismiss body parses to a dismiss and nothing else is copied", () => {
  expect(parseCardAction({ kind: "decision", id: "d1", answer: { dismiss: true, extra: 1 } })).toEqual({ kind: "decision", id: "d1", answer: { dismiss: true } });
});

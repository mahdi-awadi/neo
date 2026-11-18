// ADR-0102 Task 9: the console's card buttons. The pure parts of src/frontends/web/card-ui.ts, the catalogues'
// card families, and the wiring facts of app.ts that no DOM-free test can run.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createConsoleI18n } from "../src/frontends/web/i18n";
import { answerLine, resultText, type ResultCode } from "../src/engine/card-text";
import { answerFactOf, cardEffects, escalationState, requestFailure, whoLineHtml } from "../src/frontends/web/card-ui";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const WEB = join(import.meta.dir, "../src/frontends/web");
const APP = readFileSync(join(WEB, "app.ts"), "utf8");
const CODES: ResultCode[] = [
  "allowed", "denied", "answered", "resuming", "acknowledged", "dismissed", "done", "drafting", "sendAsked", "already", "busy", "changed", "gone",
  "notWaiting", "useAllowDeny", "usePlanButtons", "ackOnly", "refused", "unavailable", "invalid",
];
const VIAS = ["telegram", "web", "company", "engine"];
const tr = (lang: "en" | "ar") => {
  const i = createConsoleI18n(lang);
  // Like the console's `tx`: plain text, so the caller escapes what it puts into markup.
  return (k: string, p?: Record<string, string | number>) => i.t(k, { ...p, interpolation: { escapeValue: false } }) as string;
};

describe("resultText", () => {
  test("renders every ResultCode in EN and in AR with its params, then the detail as text", () => {
    for (const lang of ["en", "ar"] as const) {
      const t = tr(lang);
      for (const code of CODES) {
        const line = resultText({ code, params: { answer: "yes", surface: "telegram", ageMs: 120_000, project: "neo" }, detail: "why" }, t);
        expect(line, `${lang} ${code}`).not.toContain("card.result");
        expect(line).not.toContain("{{");
        if (code !== "already" && code !== "busy") expect(line.endsWith("— why"), `${lang} ${code}`).toBe(true);
      }
    }
    expect(resultText({ code: "already", params: { answer: "allow", surface: "web", ageMs: 120_000 } }, tr("en"))).toBe("Already answered: allow — on the console, 2 min ago");
  });
});

describe("answerLine in the console style", () => {
  const fact = { action: "allow", via: "telegram", at: 1_000_000 - 120_000 };
  test("EN: 'Allowed on Telegram · 2 min ago'", () => {
    expect(answerLine(fact, tr("en"), { now: 1_000_000, style: "console" })).toBe("✅ Allowed — on Telegram · 2 min ago");
  });
  test("AR: the age comes back as an LTR isolate, and so does the answer text", () => {
    const line = whoLineHtml({ action: "answered", via: "web", at: 1_000_000 - 120_000, text: "نعم 12" }, tr("ar"), 1_000_000);
    expect(line).toContain('<bdi dir="ltr" class="ref">');
    expect(line).toContain("<bdi>نعم 12</bdi>");
    expect(line.match(/<bdi dir="ltr" class="ref">[^<]*<\/bdi>/)![0]).toContain("2");
  });
  test("the answer text is escaped", () => {
    expect(whoLineHtml({ action: "answered", via: "web", at: 0, text: "<b>x</b>" }, tr("en"), 1000)).not.toContain("<b>x");
  });
});

describe("requestFailure", () => {
  test("a 403 csrf is the session-changed message with its button (Review focus 1)", () => {
    const f = requestFailure(403, { ok: false, error: "csrf" }, tr("en"))!;
    expect(f.kind).toBe("session");
    expect(f.text).toBe("Your console session changed. Open the page again.");
    expect(f.button).toBe("Open the page again");
    expect(requestFailure(403, { ok: false, error: "csrf" }, tr("ar"))!.text).not.toContain("card.session");
  });
  test("a 401 is sign in again", () => {
    const f = requestFailure(401, null, tr("en"))!;
    expect(f.kind).toBe("signIn");
    expect(f.text).toBe("Sign in again.");
  });
  test("other statuses are not a session failure", () => {
    expect(requestFailure(403, { error: "not_admin" }, tr("en"))).toBeUndefined();
    expect(requestFailure(200, { ok: true }, tr("en"))).toBeUndefined();
    expect(requestFailure(409, { error: "csrf" }, tr("en"))).toBeUndefined();
  });
});

describe("escalation view state", () => {
  test("a waiting one is live, one a restart left is not waiting, a closed one is closed", () => {
    expect(escalationState({ answerable: true, live: true })).toBe("live");
    expect(escalationState({ answerable: true, live: false })).toBe("notWaiting");
    expect(escalationState({ answerable: false, live: false })).toBe("closed");
  });
  test("answerFactOf reads a closed row; none for an open one", () => {
    expect(answerFactOf({ answerable: false, status: "answered", answer: "allow", answeredVia: "web", answeredAt: 5 }, true)).toEqual({ action: "allow", via: "web", at: 5 });
    expect(answerFactOf({ answerable: false, status: "dismissed", answer: "stopped", answeredVia: "engine", answeredAt: 5 }, true)).toEqual({ action: "closed", text: "stopped", via: "engine", at: 5 });
    expect(answerFactOf({ answerable: false, status: "answered", answer: "blue", answeredVia: "telegram", answeredAt: 5 }, false)).toEqual({ action: "answered", text: "blue", via: "telegram", at: 5 });
    expect(answerFactOf({ answerable: true, status: "open" }, true)).toBeUndefined();
    expect(answerFactOf({ answerable: false, status: "answered", answer: "x" }, false)).toBeUndefined();
  });
});

describe("the SSE card event", () => {
  test("each subject kind reloads the surfaces it lives on", () => {
    expect(cardEffects({ subject: "dec:abc", event: "answered" })).toEqual({ pins: true, inbox: false, running: false });
    expect(cardEffects({ subject: "plan:3", event: "changed" })).toEqual({ pins: true, inbox: false, running: false });
    expect(cardEffects({ subject: "att:9", event: "closed" })).toEqual({ pins: true, inbox: false, running: false });
    expect(cardEffects({ subject: "inbox:7", event: "changed" })).toEqual({ pins: false, inbox: true, running: false });
    expect(cardEffects({ subject: "tool:u1", event: "closed" })).toEqual({ pins: false, inbox: false, running: true });
    expect(cardEffects({ subject: "dec:abc", event: "opened" })).toEqual({ pins: true, inbox: false, running: false });
  });
  test("app.ts handles the event and sends the csrf failure through requestFailure", () => {
    expect(APP).toContain('e.type === "card"');
    expect(APP).toContain("requestFailure(");
    expect(APP).not.toContain("confirm(tx(\"inbox.confirmSend\"))");
    expect(APP).not.toContain("item.approvalHint");
  });
});

describe("catalogue", () => {
  test("every ResultCode has an EN and an AR text; card.surface has every AnswerVia; pins.kind has escalation", () => {
    for (const cat of [en, ar] as const) {
      for (const c of CODES) expect((cat.card.result as Record<string, string>)[c], c).toBeTruthy();
      for (const v of VIAS) expect((cat.card.surface as Record<string, string>)[v], v).toBeTruthy();
      expect(cat.pins.kind.escalation).toBeTruthy();
      for (const k of ["allow", "deny", "allowHint", "approval", "notWaiting", "answeredLine"]) expect((cat.card as Record<string, unknown>)[k], k).toBeTruthy();
      for (const k of ["changed", "signIn", "reload"]) expect((cat.card.session as Record<string, string>)[k], k).toBeTruthy();
      for (const k of ["changesLabel", "changesSend", "confirmStop"]) expect((cat.card.plan as Record<string, string>)[k], k).toBeTruthy();
      expect((cat.waiting.next as Record<string, string>).allow).toBeTruthy();
      expect(JSON.stringify(cat)).not.toContain("approvalHint");
      expect((cat.inbox as Record<string, unknown>).confirmSend).toBeUndefined();
    }
  });
});

// ADR-0087 (decision 5): production telemetry reaches a worker as an allow-list of structured fields only.
// Free text, attributes and exception messages are dropped, never redacted.
import { describe, expect, test } from "bun:test";
import { frameOf, framesOf, safeErrorType, safeRoute, structuredLog, structuredSpan } from "../src/engine/telemetry-structured";

const SENTENCE = "Please cancel my booking, my daughter Layla Hassan is sick";
const EMAIL = "layla.hassan@example.org";
const PHONE = "+964 770 123 4567";

describe("shape validators", () => {
  test("an error type is an identifier, never a sentence", () => {
    expect(safeErrorType("TypeError")).toBe("TypeError");
    expect(safeErrorType("pkg.errors.NotFound")).toBe("pkg.errors.NotFound");
    expect(safeErrorType(SENTENCE)).toBeUndefined();
    expect(safeErrorType(EMAIL)).toBeUndefined();
  });
  test("a route keeps a path shape and drops a phone or an email in it", () => {
    expect(safeRoute("GET /api/orders/{id}")).toBe("GET /api/orders/{id}");
    expect(safeRoute(`/users/${EMAIL}/orders`)).toBeUndefined();
    expect(safeRoute(`/users/${PHONE.replace(/ /g, "")}/orders`)).toBeUndefined();
    expect(safeRoute(SENTENCE)).toBeUndefined();
  });
  test("a stack frame keeps file, function and line only", () => {
    expect(frameOf("    at handle (/srv/app/src/cart.ts:42:7)")).toEqual({ file: "/srv/app/src/cart.ts", function: "handle", line: 42 });
    expect(frameOf("    at /srv/app/src/cart.ts:9:1")).toEqual({ file: "/srv/app/src/cart.ts", line: 9 });
    expect(frameOf('  File "/srv/app/pay.py", line 17, in charge')).toEqual({ file: "/srv/app/pay.py", function: "charge", line: 17 });
    expect(frameOf("TypeError: " + SENTENCE)).toBeUndefined();
    expect(framesOf(`TypeError: ${SENTENCE}\n    at a (x.ts:1:1)\n    at b (y.ts:2:2)`, 1)).toEqual([{ file: "x.ts", function: "a", line: 1 }]);
  });
});

describe("structuredLog", () => {
  test("a JSON line becomes the allow-listed fields; the message is dropped", () => {
    const line = JSON.stringify({
      level: "error", msg: SENTENCE, message: SENTENCE, error: { type: "ValidationError", message: `${EMAIL} ${PHONE}` }, route: "POST /api/book",
      status: 500, count: 3, user_email: EMAIL, phone: PHONE, ts: "2026-11-08T10:00:00Z",
      stack: `ValidationError: ${SENTENCE} ${EMAIL}\n    at book (/srv/app/book.ts:10:3)`,
    });
    const r = structuredLog({ app: "shop" }, line, 30)!;
    expect(r).toEqual({ level: "error", errorType: "ValidationError", route: "POST /api/book", status: 500, count: 3, frames: [{ file: "/srv/app/book.ts", function: "book", line: 10 }] });
    const text = JSON.stringify(r);
    for (const s of ["Layla", "daughter", EMAIL, "770", "cancel"]) expect(text).not.toContain(s);
  });
  test("a plain-text line is dropped whole", () => {
    expect(structuredLog({}, `${SENTENCE} ${EMAIL}`, 30)).toBeUndefined();
  });
  test("a field whose value looks like a phone or email is dropped", () => {
    const r = structuredLog({}, JSON.stringify({ level: "warn", route: `/pay/${EMAIL}`, error_type: PHONE }), 30);
    expect(r).toEqual({ level: "warn" });
  });
  test("a line with no allowed field is dropped", () => {
    expect(structuredLog({}, JSON.stringify({ msg: SENTENCE }), 30)).toBeUndefined();
  });
});

describe("structuredSpan", () => {
  test("keeps ids, timing, status and allow-listed attributes; drops names with free text, events and messages", () => {
    const s = structuredSpan({
      spanId: "ab12", parentSpanId: "cd34", name: `charge for ${EMAIL}`, startMs: 1000, durationMs: 25, statusCode: "error", service: "shop",
      attributes: { "http.route": "/api/pay", "http.status_code": 500, "http.request.body": SENTENCE, "user.email": EMAIL, "exception.type": "CardError", "exception.message": `${PHONE} declined` },
      events: [{ name: "exception", attributes: { "exception.message": SENTENCE, "exception.type": "CardError", "exception.stacktrace": `CardError: ${SENTENCE}\n    at pay (/srv/pay.ts:5:1)` } }],
    }, 30)!;
    const text = JSON.stringify(s);
    for (const x of ["Layla", "daughter", EMAIL, "770", "charge for", "declined"]) expect(text).not.toContain(x);
    expect(s.route).toBe("/api/pay");
    expect(s.status).toBe(500);
    expect(s.errorType).toBe("CardError");
    expect(s.frames).toEqual([{ file: "/srv/pay.ts", function: "pay", line: 5 }]);
    expect(s.name).toBeUndefined();
  });
  test("a span name of identifier shape is kept", () => {
    expect(structuredSpan({ spanId: "a", name: "GET /api/cart", startMs: 1, durationMs: 2, attributes: {}, events: [] }, 5)!.name).toBe("GET /api/cart");
  });
});

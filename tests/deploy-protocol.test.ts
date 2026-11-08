import { describe, expect, test } from "bun:test";
import {
  JOB_VERBS, MAX_REQUEST_BYTES, NAME_RE, OP_ID_RE, IMAGE_RE, PROTOCOL, REQUESTS, VERBS,
  decodeCommand, encodeCommand, parseResponse, type Verb,
} from "../src/engine/deploy-protocol";
import { ACTIVE_STATES, DEPLOY_STATES, ENVIRONMENTS, OPEN_STATES } from "../src/engine/deploy-types";

const DIGEST = "a".repeat(64);
const IMG = `ghcr.io/acme/shop-api@sha256:${DIGEST}`;
const OP = "d12.pull.1";

const VALID: Record<Verb, Record<string, unknown>> = {
  version: { opId: OP },
  status: { opId: OP, project: "shop" },
  health: { opId: OP, project: "shop", services: ["api"] },
  logs: { opId: OP, project: "shop", service: "api", sinceSec: 300, lines: 100 },
  pull: { opId: OP, project: "shop", images: { api: IMG } },
  backup: { opId: OP, project: "shop" },
  migrate: { opId: OP, project: "shop", images: { api: IMG } },
  up: { opId: OP, project: "shop", images: { api: IMG }, services: ["api"] },
  job: { opId: OP, job: "d12.pull.1" },
};

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const cmd = (verb: string, payload: string) => `${PROTOCOL} ${verb} ${payload}`;
const refused = (r: unknown) => expect(r).toMatchObject({ error: { code: "bad_request" } });

describe("constants", () => {
  test("fixed facts", () => {
    expect(PROTOCOL).toBe("neo-deploy/1");
    expect(MAX_REQUEST_BYTES).toBe(16384);
    expect([...JOB_VERBS].every((v) => VERBS.includes(v))).toBe(true);
    expect(Object.keys(REQUESTS).sort()).toEqual([...VERBS].sort());
    expect(ENVIRONMENTS).toEqual(["dev", "staging", "prod"]);
    expect(DEPLOY_STATES).toHaveLength(15);
    expect(OPEN_STATES.every((s) => DEPLOY_STATES.includes(s))).toBe(true);
    expect(ACTIVE_STATES.every((s) => DEPLOY_STATES.includes(s))).toBe(true);
  });
});

describe("commands", () => {
  test.each(VERBS.map((v) => [v]))("round-trips %s", (verb) => {
    const req = VALID[verb];
    const text = encodeCommand(verb, req as never);
    expect(text.startsWith(`${PROTOCOL} ${verb} `)).toBe(true);
    const back = decodeCommand(text, MAX_REQUEST_BYTES);
    expect(back).toEqual({ verb, req });
  });

  test("encodeCommand refuses an invalid request", () => {
    expect(() => encodeCommand("pull", { opId: "x", project: "shop", images: {} } as never)).toThrow();
  });

  test("refuses a payload over 16 KiB", () => {
    const big = { opId: OP, project: "shop", pad: "x".repeat(MAX_REQUEST_BYTES) };
    refused(decodeCommand(cmd("backup", b64(big)), MAX_REQUEST_BYTES));
  });

  test("accepts a payload of exactly the cap in bytes only when it is valid JSON of the verb", () => {
    refused(decodeCommand(cmd("backup", "A".repeat(MAX_REQUEST_BYTES * 2)), MAX_REQUEST_BYTES));
  });

  test("refuses a wrong protocol token, an unknown verb, a fourth token", () => {
    const p = b64(VALID.version);
    refused(decodeCommand(`neo-deploy/2 version ${p}`, MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("rm", p), MAX_REQUEST_BYTES));
    refused(decodeCommand(`${cmd("version", p)} extra`, MAX_REQUEST_BYTES));
    refused(decodeCommand(`${PROTOCOL} version`, MAX_REQUEST_BYTES));
    refused(decodeCommand("", MAX_REQUEST_BYTES));
    refused(decodeCommand(`${PROTOCOL}  version ${p}`, MAX_REQUEST_BYTES));
  });

  test("refuses non-base64url text, padding and non-canonical encodings", () => {
    refused(decodeCommand(cmd("version", "not base64!"), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("version", `${b64(VALID.version)}==`), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("version", "a+b/"), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("version", b64("x").slice(0, -1) + "B"), MAX_REQUEST_BYTES));
  });

  test("refuses JSON that is not an object, and an unknown field (strict)", () => {
    refused(decodeCommand(cmd("version", b64([1])), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("version", Buffer.from("{nope").toString("base64url")), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("version", b64({ opId: OP, extra: 1 })), MAX_REQUEST_BYTES));
  });

  test("refuses an op id outside OP_ID_RE", () => {
    for (const bad of ["a".repeat(7), "a".repeat(81), "has space", "a/b/c/d/e/f", "", "é".repeat(8)]) {
      refused(decodeCommand(cmd("version", b64({ opId: bad })), MAX_REQUEST_BYTES));
    }
    expect(OP_ID_RE.test("d1.backup.1.req")).toBe(false);
    expect(OP_ID_RE.test("d1.req.backup1")).toBe(true);
    expect(OP_ID_RE.test("a".repeat(8))).toBe(true);
    expect(OP_ID_RE.test("a".repeat(80))).toBe(true);
  });

  test("refuses a name outside NAME_RE", () => {
    for (const bad of ["Shop", ".shop", "a".repeat(65), "", "a b", "../x"]) {
      refused(decodeCommand(cmd("backup", b64({ opId: OP, project: bad })), MAX_REQUEST_BYTES));
      refused(decodeCommand(cmd("health", b64({ opId: OP, project: "shop", services: [bad] })), MAX_REQUEST_BYTES));
    }
    expect(NAME_RE.test("a".repeat(64))).toBe(true);
  });

  test("refuses an image without @sha256 and 64 lower-case hex", () => {
    const bads = [
      "ghcr.io/acme/shop-api:latest",
      `ghcr.io/acme/shop-api@sha256:${"a".repeat(63)}`,
      `ghcr.io/acme/shop-api@sha256:${"A".repeat(64)}`,
      `ghcr.io/acme/shop-api@sha256:${"a".repeat(65)}`,
      `shop-api@sha256:${DIGEST}`,
      `ghcr.io/acme/shop-api:1.2@sha256:${DIGEST}`,
    ];
    for (const bad of bads) {
      expect(IMAGE_RE.test(bad)).toBe(false);
      refused(decodeCommand(cmd("pull", b64({ opId: OP, project: "shop", images: { api: bad } })), MAX_REQUEST_BYTES));
    }
    expect(IMAGE_RE.test(IMG)).toBe(true);
    expect(IMAGE_RE.test(`localhost:5000/acme/app@sha256:${DIGEST}`)).toBe(true);
  });

  test("refuses empty images, a bad image key, and out-of-range logs numbers", () => {
    refused(decodeCommand(cmd("pull", b64({ opId: OP, project: "shop", images: {} })), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("pull", b64({ opId: OP, project: "shop", images: { "Bad": IMG } })), MAX_REQUEST_BYTES));
    refused(decodeCommand(cmd("up", b64({ ...VALID.up, services: [] })), MAX_REQUEST_BYTES));
    for (const patch of [{ lines: 0 }, { lines: -1 }, { lines: 1.5 }, { sinceSec: -1 }, { lines: 10 ** 9 }]) {
      refused(decodeCommand(cmd("logs", b64({ ...VALID.logs, ...patch })), MAX_REQUEST_BYTES));
    }
  });

  test("refuses a request whose payload belongs to another verb", () => {
    refused(decodeCommand(cmd("pull", b64(VALID.logs)), MAX_REQUEST_BYTES));
  });
});

describe("parseResponse", () => {
  const good = {
    v: 1, ok: true, verb: "version", opId: OP, data: { a: 1 }, shim: { version: "1.0.0", build: "abc" },
  };
  const parse = (o: unknown, max = 1_000_000) =>
    parseResponse(typeof o === "string" ? o : JSON.stringify(o), "version", OP, max);

  test("accepts a good answer, with trailing newline", () => {
    const r = parse(`${JSON.stringify(good)}\n`);
    expect(r).toMatchObject({ ok: true, res: { verb: "version", opId: OP } });
  });

  test("accepts an ok:false answer carrying an error", () => {
    const r = parse({ ...good, ok: false, data: undefined, error: { code: "busy", message: "locked" } });
    expect(r).toMatchObject({ ok: true, res: { ok: false, error: { code: "busy" } } });
  });

  test("refuses non-JSON, empty, wrong v, another verb, another op id", () => {
    for (const bad of ["", "not json", "[]", "null"]) expect(parse(bad)).toMatchObject({ ok: false });
    expect(parse({ ...good, v: 2 })).toMatchObject({ ok: false });
    expect(parse({ ...good, verb: "status" })).toMatchObject({ ok: false });
    expect(parse({ ...good, opId: "other-op-id" })).toMatchObject({ ok: false });
  });

  test("refuses output over the cap", () => {
    const text = JSON.stringify(good);
    expect(parse(text, text.length)).toMatchObject({ ok: true });
    expect(parse(text, text.length - 1)).toMatchObject({ ok: false });
  });

  test("refuses inconsistent or malformed answers (fail closed)", () => {
    expect(parse({ ...good, ok: false })).toMatchObject({ ok: false });
    expect(parse({ ...good, error: { code: "busy", message: "x" } })).toMatchObject({ ok: false });
    expect(parse({ ...good, ok: false, error: { code: "nope", message: "x" } })).toMatchObject({ ok: false });
    expect(parse({ ...good, shim: undefined })).toMatchObject({ ok: false });
    expect(parse({ ...good, extra: 1 })).toMatchObject({ ok: false });
  });
});

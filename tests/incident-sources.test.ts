import { test, expect, describe } from "bun:test";
import { faultSignature } from "../src/engine/fault";
import { sourceAllowed, parseSourceLines, readCommandSource, readEngineFaults, readTrackerSource, type IncidentSourceCfg } from "../src/engine/incident-sources";
import { runCommand } from "../src/engine/run-command";
import type { OrderLineage, EngineEvent } from "../src/engine/ledger";

const S = (o: Partial<IncidentSourceCfg> = {}): IncidentSourceCfg => ({ project: "p", kind: "command", env: "dev", ...o });
const line = (o: Record<string, unknown>) => JSON.stringify({ fingerprint: "f1", title: "T", count: 2, firstSeen: 1000, lastSeen: 2000, ...o });

describe("faultSignature", () => {
  test("same text as the reporter's expression", () => {
    const old = (c: string, m: string) => `${c}|${m.split("\n")[0].slice(0, 200).replace(/\d+/g, "#")}`;
    expect(faultSignature("x", "retry in 30s")).toBe(old("x", "retry in 30s"));
    expect(faultSignature("x", "retry in 30s")).toBe("x|retry in #s");
    expect(faultSignature("c", "a".repeat(300) + "\nsecond")).toBe(old("c", "a".repeat(300) + "\nsecond"));
  });
});

describe("sourceAllowed", () => {
  test("dev is allowed", () => expect(sourceAllowed(S(), "never")).toEqual({ ok: true }));
  test("prod + never is refused", () => {
    const r = sourceAllowed(S({ env: "prod" }), "never");
    expect(r.ok).toBe(false);
  });
  test("prod + redacted is refused for a source that returns free text (command, engine faults)", () => {
    for (const kind of ["command", "engine-faults"] as const) {
      const r = sourceAllowed(S({ kind, env: "prod" }), "redacted");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.why).toContain("structured");
    }
  });
  test("the tracker source is allowed on dev; on prod only with redacted (structured fields only)", () => {
    expect(sourceAllowed(S({ kind: "tracker" }), "never")).toEqual({ ok: true });
    expect(sourceAllowed(S({ kind: "tracker", env: "prod" }), "never").ok).toBe(false);
    expect(sourceAllowed(S({ kind: "tracker", env: "prod" }), "redacted")).toEqual({ ok: true });
  });
});

describe("parseSourceLines", () => {
  test("valid lines, ms and ISO times, optional fields", () => {
    const out = [line({}), line({ fingerprint: "f2", firstSeen: "2026-01-01T00:00:00Z", lastSeen: 5, users: 3, traceId: "t", excerpt: "e" })].join("\n");
    const r = parseSourceLines(out, 10);
    expect(r.invalid).toBe(0);
    expect(r.issues).toHaveLength(2);
    expect(r.issues[1]).toMatchObject({ fingerprint: "f2", firstSeen: Date.parse("2026-01-01T00:00:00Z"), users: 3, traceId: "t", excerpt: "e" });
  });
  test("five kinds of invalid line are counted", () => {
    const out = [
      "not json",
      line({ fingerprint: "" }),
      line({ title: "x".repeat(201) }),
      line({ count: -1 }),
      line({ lastSeen: "nonsense" }),
      "",
    ].join("\n");
    const r = parseSourceLines(out, 10);
    expect(r.issues).toHaveLength(0);
    expect(r.invalid).toBe(5);
  });
  test("maxItems caps the issues", () => {
    const out = [1, 2, 3].map((n) => line({ fingerprint: `f${n}` })).join("\n");
    expect(parseSourceLines(out, 2).issues.map((i) => i.fingerprint)).toEqual(["f1", "f2"]);
  });
  test("url: only http(s), stored redacted", () => {
    const ok = parseSourceLines(line({ url: "https://u:p@h.example/a/b?token=1#x" }), 5).issues[0];
    expect(ok.url).toBe("https://h.example/a/b");
    const bad = parseSourceLines(line({ url: "file:///etc/passwd" }), 5);
    expect(bad.invalid).toBe(1);
    expect(bad.issues).toHaveLength(0);
  });
  test("a secret-shaped title or excerpt is withheld", () => {
    const secret = "ghp_" + "a".repeat(36);
    const r = parseSourceLines(line({ title: secret, excerpt: `boom ${secret}` }), 5).issues[0];
    expect(r.title).toMatch(/^\[withheld: looks like a secret \(.+\)\]$/);
    expect(r.excerpt).toMatch(/^\[withheld: looks like a secret \(.+\)\]$/);
  });
});

describe("readCommandSource", () => {
  const d = (over = {}) => ({ run: runCommand, folder: "/tmp", timeoutMs: 5000, maxOutputChars: 10_000, maxItems: 10, ...over });
  test("two JSON lines", async () => {
    const out = `${line({ fingerprint: "a" })}\n${line({ fingerprint: "b" })}\n`;
    const r = await readCommandSource(S({ command: ["printf", "%s", out] }), d());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.issues.map((i) => i.fingerprint)).toEqual(["a", "b"]);
  });
  test("exit 1 fails", async () => {
    const r = await readCommandSource(S({ command: ["sh", "-c", "exit 1"] }), d());
    expect(r.ok).toBe(false);
  });
  test("timeout fails", async () => {
    const r = await readCommandSource(S({ command: ["sleep", "5"] }), d({ timeoutMs: 100 }));
    expect(r.ok).toBe(false);
  });
  test("spawn error fails; no command fails", async () => {
    expect((await readCommandSource(S({ command: ["/no/such/bin"] }), d())).ok).toBe(false);
    expect((await readCommandSource(S(), d())).ok).toBe(false);
  });
});

describe("readEngineFaults", () => {
  const ev = (component: string, message: string, at: number, orderId?: string): EngineEvent => ({ kind: "engine_fault", at, orderId, data: { component, message } });
  const lineage = (orderId: string, origin?: "ingress"): OrderLineage => ({
    orderId, complete: true, tooDeep: false,
    chain: [{ id: orderId, chatId: 1, source: "neo", ...(origin ? { threadId: 1, threadOrigin: origin } : {}) } as any],
  });
  const rig = (events: EngineEvent[], lineages: Record<string, OrderLineage> = {}) => ({
    ledger: {
      eventsInWindow: () => events,
      historyLineage: (ids: string[]) => new Map(ids.map((i) => [i, lineages[i] ?? lineage(i)])),
    } as any,
    since: 0, until: 10_000, exclude: ["ingress", "inbox"], lineageDepth: 5, maxItems: 10,
  });
  test("groups by signature with digit normalisation", () => {
    const r = readEngineFaults(rig([ev("heartbeat", "retry in 30s\nstack", 100), ev("heartbeat", "retry in 45s", 300), ev("heartbeat", "retry in 7s", 200)]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ fingerprint: "heartbeat|retry in #s", title: "heartbeat: retry in 30s", count: 3, firstSeen: 100, lastSeen: 300 });
  });
  test("an excluded component prefix is left out", () => {
    const r = readEngineFaults(rig([ev("ingress.mail", "x", 1), ev("inbox", "y", 2), ev("loop", "z", 3)]));
    expect(r.ok && r.issues.map((i) => i.title)).toEqual(["loop: z"]);
  });
  test("an ingress-lineage order is left out; no order is kept", () => {
    const r = readEngineFaults(rig([ev("a", "x", 1, "o1"), ev("b", "y", 2, "o2"), ev("c", "z", 3)], { o1: lineage("o1", "ingress") }));
    expect(r.ok && r.issues.map((i) => i.title).sort()).toEqual(["b: y", "c: z"]);
  });
  test("a secret in the message is withheld; maxItems caps", () => {
    const r = readEngineFaults({ ...rig([ev("a", "ghp_" + "a".repeat(36), 1), ev("b", "q", 2), ev("c", "r", 3)]), maxItems: 2 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.issues).toHaveLength(2);
    expect(r.truncated).toBe(true);
    expect(r.issues[0].title).toMatch(/withheld/);
  });
  test("reads the NEWEST events and says so when the scan limit cut the read", () => {
    let seen: any;
    const many = Array.from({ length: 5000 }, (_, i) => ev("a", "x", i + 1));
    const r = readEngineFaults({ ...rig([]), ledger: { eventsInWindow: (o: any) => ((seen = o), many), historyLineage: () => new Map() } as any });
    expect(seen.newestFirst).toBe(true);
    expect(r.ok && r.truncated).toBe(true);
    const small = readEngineFaults(rig([ev("a", "x", 1)]));
    expect(small.ok && small.truncated).toBe(false);
  });
  test("a ledger error is a failed read", () => {
    const d = rig([]);
    d.ledger.eventsInWindow = () => { throw new Error("db"); };
    expect(readEngineFaults(d)).toEqual({ ok: false, error: "db" });
  });
});

describe("readTrackerSource (T32, ADR-0087)", () => {
  const SENTENCE = "Please cancel my booking, my daughter Layla Hassan is sick";
  const EMAIL = "layla.hassan@example.org";
  const PHONE = "+964 770 123 4567";
  const token = `t-${crypto.randomUUID()}`;
  const T = (o: Partial<IncidentSourceCfg> = {}): IncidentSourceCfg =>
    S({ kind: "tracker", url: "http://127.0.0.1:9999", org: "acme", trackerProject: "shop", tokenEnv: "TRK_READ_VAR", ...o });
  const issue = (o: Record<string, unknown> = {}) => ({
    id: "101", shortId: "SHOP-1", title: `TypeError: ${SENTENCE} ${EMAIL}`, culprit: "POST /api/book", count: "12", userCount: 4,
    firstSeen: "2026-11-01T00:00:00Z", lastSeen: "2026-11-07T00:00:00Z", permalink: "https://trk.example.org/acme/issues/101/?token=abc#x",
    metadata: { type: "TypeError", value: `${SENTENCE} ${PHONE}` }, ...o,
  });
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
  const D = (fetch: (url: string, init: { headers: Record<string, string>; redirect: string }) => Promise<Response>, over: Record<string, unknown> = {}) =>
    ({ fetch: fetch as never, timeoutMs: 2000, maxItems: 10, maxBodyBytes: 100_000, token, ...over });

  test("two issues map to SourceIssue; the request is the bounded read-only issue list with the engine-held token", async () => {
    const calls: Array<{ url: string; auth: string | undefined; redirect: string }> = [];
    const r = await readTrackerSource(T(), D(async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, redirect: init.redirect });
      return new Response(JSON.stringify([issue({ title: "Boom in cart" }), issue({ id: 102, count: 3, userCount: undefined, shortId: "SHOP-2" })]));
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.issues.map((i) => i.fingerprint)).toEqual(["101", "102"]);
    expect(r.issues[0]).toMatchObject({ count: 12, users: 4, firstSeen: Date.parse("2026-11-01T00:00:00Z"), lastSeen: Date.parse("2026-11-07T00:00:00Z"), url: "https://trk.example.org/acme/issues/101/" });
    expect(calls[0]).toMatchObject({ auth: `Bearer ${token}`, redirect: "manual" });
    expect(calls[0]!.url).toContain("/api/0/projects/acme/shop/issues/");
    expect(calls[0]!.url).toContain("query=is%3Aunresolved");
  });
  test("dev keeps the title (secret rule applied); a secret-shaped title is withheld", async () => {
    const r = await readTrackerSource(T(), D(json([issue({ title: "Boom in cart" }), issue({ id: 2, title: `bad password=${token}xyz` })])));
    if (!r.ok) throw new Error(r.error);
    expect(r.issues[0]!.title).toBe("Boom in cart");
    expect(r.issues[1]!.title).toContain("withheld");
    expect(JSON.stringify(r.issues)).not.toContain(token);
  });
  test("prod: customer text in the title, the exception value, an email or a phone leaves no trace; the error type and route stay", async () => {
    const r = await readTrackerSource(T({ env: "prod" }), D(json([issue(), issue({ id: "103", metadata: { type: SENTENCE }, culprit: `/users/${EMAIL}`, title: SENTENCE })])));
    if (!r.ok) throw new Error(r.error);
    expect(r.issues[0]!.title).toBe("TypeError in POST /api/book");
    expect(r.issues[1]!.title).toBe("issue SHOP-1");
    const text = JSON.stringify(r.issues);
    for (const bad of ["Layla", "Hassan", "daughter", "cancel", EMAIL, "770", "123 4567"]) expect(text).not.toContain(bad);
  });
  test("a 401, a redirect, an oversized body, a non-JSON body and a non-list body are errors with no body text", async () => {
    const errs: string[] = [];
    for (const f of [
      async () => new Response(`denied for ${EMAIL} ${token}`, { status: 401 }),
      async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/x?secret=1" } }),
      async () => new Response("x".repeat(500)),
      async () => new Response("<html>"),
      json({ detail: SENTENCE }),
    ]) {
      const r = await readTrackerSource(T(), D(f as never, { maxBodyBytes: 100 }));
      expect(r.ok).toBe(false);
      if (!r.ok) errs.push(r.error);
    }
    expect(errs).toEqual(["HTTP 401", "the tracker redirected (refused)", "the answer is larger than 100 bytes", "the answer is not JSON", "the answer is not an issue list"]);
    expect(errs.join(" ")).not.toContain(token);
  });
  test("a malformed item is skipped and counted; maxItems truncates", async () => {
    const r = await readTrackerSource(T(), D(json([issue(), { id: "x" }, issue({ id: "5", count: "many" }), issue({ id: "6" }), issue({ id: "7" })]), { maxItems: 2 }));
    if (!r.ok) throw new Error(r.error);
    expect(r.issues.map((i) => i.fingerprint)).toEqual(["101", "6"]);
    expect(r.invalid).toBe(2);
    expect(r.truncated).toBe(true);
  });
  test("a missing token, a missing field and a dead server are errors, never a throw", async () => {
    expect((await readTrackerSource(T(), D(json([]), { token: undefined }))).ok).toBe(false);
    expect((await readTrackerSource(T({ url: undefined }), D(json([])))).ok).toBe(false);
    const r = await readTrackerSource(T(), D(async () => { throw new Error(`connect failed ${token}`); }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).not.toContain(token);
  });
});

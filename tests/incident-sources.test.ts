import { test, expect, describe } from "bun:test";
import { faultSignature } from "../src/engine/fault";
import { sourceAllowed, parseSourceLines, readCommandSource, readEngineFaults, type IncidentSourceCfg } from "../src/engine/incident-sources";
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
  test("prod + redacted is still refused: no redaction exists until T31, so it acts as never", () => {
    const r = sourceAllowed(S({ env: "prod" }), "redacted");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toContain("redact");
  });
  test("tracker waits for decision 5", () => {
    const r = sourceAllowed(S({ kind: "tracker" }), "redacted");
    expect(r).toEqual({ ok: false, why: "the tracker source waits for operator decision 5" });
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

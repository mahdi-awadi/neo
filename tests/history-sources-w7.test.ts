// W7 T14 (spec §4.1–4.2, §4.7, §5.5; S.1–S.5): the ledger-backed why sources — incident, cause, a result's run
// commits, the production text rule — their feed mapping and the `added` reconcile after the upgrade.
import { afterEach, describe, expect, test } from "bun:test";
import { openLedger, type Ledger, type SourceIssueRow } from "../src/engine/ledger";
import { CUSTOMER_CHAT, SUB_CHAT } from "../src/engine/chats";
import { SOURCES_DEFAULTS } from "../src/engine/history/defaults";
import { createIndexer, type IndexerDeps } from "../src/engine/history/indexer";
import { createQueryGate } from "../src/engine/history/services";
import { extractSource, ledgerLookups, type Extracted, type SourceCtx, type SourceExtract } from "../src/engine/history/sources";
import { bench, order, todo, type Bench } from "./fixtures/history-harness";

const T0 = Date.UTC(2026, 10, 7, 10, 0, 0);
const MIN = 60_000;
const FIX = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
const DEP = "0123456789abcdef0123456789abcdef01234567";
const HEAD = "fedcba9876543210fedcba9876543210fedcba98";

const issue = (over: Partial<SourceIssueRow> = {}): SourceIssueRow => ({
  fingerprint: "fp-cart", title: "TypeError: total is undefined", count: 3, firstSeen: 1_000, lastSeen: 2_000,
  excerpt: "at cart.ts:41 reading discount", project: "eticket", folder: "/home/eticket", source: "sentry", env: "dev", ...over,
});
const suspected = {
  status: "suspected" as const, file: "src/cart.ts", line: 41, condition: "the discount is read before it is set",
  firstWrongState: "total is NaN after applyDiscount", whyUpstream: "the cart never waits for the price call",
  observations: [{ kind: "log" as const, ref: "log:1", excerpt: "price call returned late" }],
  distinguishingExperiment: "delay the price call by 1s and watch the total", rejected: ["a rounding error"],
};

function ctxFor(led: Ledger, over: Partial<SourceCtx> = {}): SourceCtx {
  return { look: ledgerLookups(led, SOURCES_DEFAULTS), workRoot: "/home", cfg: SOURCES_DEFAULTS, boilerplate: new Set(), ...over };
}
function extract(led: Ledger, table: Parameters<Ledger["historyRows"]>[0], key: string | number, ctx = ctxFor(led)): Extracted {
  const [r] = led.historyRows(table, [String(key)]);
  if (!r) throw new Error(`no ${table} row ${key}`);
  return extractSource(table, r.row, ctx);
}
function source(x: Extracted): SourceExtract {
  if (x.status !== "source") throw new Error(`not a source: ${JSON.stringify(x)}`);
  return x.source;
}
const withOrder = (led: Ledger, id = "o1", chatId = SUB_CHAT) => led.recordOrder(order({ id, chatId }));

describe("S.1 incident", () => {
  test("a dev incident gives inc:<id> with every field in its text, the shas in meta.commits, at = first seen", () => {
    const led = openLedger(":memory:");
    withOrder(led, "oabcdef123456");
    const c = led.recordCause({ orderId: "oabcdef123456", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "src/cart.ts", line: 41, body: suspected }, 50);
    const row = led.upsertIncidentFromSource(issue({ whatChangedFrom: "v1", whatChangedTo: "v2" }), 1_000).row;
    led.updateIncident(row.id, { causeId: c.id, fixSha: FIX, fixOrderId: "oabcdef123456", testPath: "tests/cart.test.ts", state: "deployed", fixVerifiedAt: 3_000_000_000, deployedAt: 4_000_000_000, deployedSha: DEP, reopenedCount: 2 }, 5_000);
    const t = led.addTodo(todo({ incidentId: row.id }));
    const s = source(extract(led, "incidents", row.id));
    expect(s).toMatchObject({ ref: `inc:${row.id}`, kind: "incident", project: "eticket", at: 1_000, title: "TypeError: total is undefined" });
    for (const part of [
      "at cart.ts:41 reading discount", "state deployed", "opened", "fix verified", "deployed 1970", "fingerprint fp-cart", "suspected #1 src/cart.ts:41",
      `fix ${FIX} (order oabcdef1)`, "test tests/cart.test.ts", `deployed ${DEP}`, "what changed v1 → v2", "reopened 2×",
    ]) expect(s.text).toContain(part);
    expect(s.meta).toMatchObject({ incident: row.id, order: "oabcdef123456", todo: t.id });
    expect(s.meta.commits).toEqual(expect.arrayContaining([FIX, DEP]));
    expect(s.firewall).toBeUndefined();
  });

  test("a sighting (count, last seen) changes nothing: the same hash", () => {
    const led = openLedger(":memory:");
    const row = led.upsertIncidentFromSource(issue(), 1_000).row;
    const before = source(extract(led, "incidents", row.id)).hash;
    led.upsertIncidentFromSource(issue({ count: 99, users: 7, lastSeen: 9_999 }), 9_999);
    expect(source(extract(led, "incidents", row.id)).hash).toBe(before);
  });

  test("a cause of a customer order is left out of the incident's text", () => {
    const led = openLedger(":memory:");
    withOrder(led, "ocust", CUSTOMER_CHAT);
    const c = led.recordCause({ orderId: "ocust", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "src/cart.ts", line: 41, body: suspected }, 50);
    const row = led.upsertIncidentFromSource(issue(), 1_000).row;
    led.updateIncident(row.id, { causeId: c.id }, 2_000);
    expect(source(extract(led, "incidents", row.id)).text).not.toContain("discount is read");
  });
});

describe("S.2 production text rule", () => {
  const prod = () => {
    const led = openLedger(":memory:");
    const row = led.upsertIncidentFromSource(issue({ env: "prod", title: "Payment crash for card holder", excerpt: "stack: pay.ts:9" }), 1_000).row;
    return { led, row };
  };
  const cases: Array<[string, Partial<SourceCtx>, boolean]> = [
    ["the defaults", {}, false],
    ["prodIncidentText alone", { cfg: { ...SOURCES_DEFAULTS, prodIncidentText: true } }, false],
    ["prodTelemetry redacted alone", { prodTelemetry: "redacted" }, false],
    ["prodIncidentText with prodTelemetry never", { cfg: { ...SOURCES_DEFAULTS, prodIncidentText: true }, prodTelemetry: "never" }, false],
    ["both", { cfg: { ...SOURCES_DEFAULTS, prodIncidentText: true }, prodTelemetry: "redacted" }, true],
  ];
  for (const [name, over, text] of cases) {
    test(`${name}: title and excerpt ${text ? "are" : "are not"} indexed`, () => {
      const { led, row } = prod();
      const s = source(extract(led, "incidents", row.id, ctxFor(led, over)));
      if (text) {
        expect(s.title).toBe("Payment crash for card holder");
        expect(s.text).toContain("stack: pay.ts:9");
        expect(s.firewall).toBeUndefined();
      } else {
        expect(s.title).toBe(`incident #${row.id} (eticket, prod)`);
        expect(s.text).not.toContain("Payment crash");
        expect(s.text).not.toContain("pay.ts");
        expect(s.text).toContain("fingerprint fp-cart");
        expect(s.firewall).toBe("prod_incident_text");
      }
    });
  }
});

describe("S.2b an unknown env fails closed (W7 review #18)", () => {
  test("only dev gets full text; any other env value is held back like prod", () => {
    const led = openLedger(":memory:");
    const row = led.upsertIncidentFromSource(issue({ env: "staging" as never, title: "Payment crash for card holder", excerpt: "stack: pay.ts:9" }), 1_000).row;
    const s = source(extract(led, "incidents", row.id, ctxFor(led)));
    expect(s.text).not.toContain("Payment crash");
    expect(s.firewall).toBe("prod_incident_text");
  });
});

describe("S.3 cause", () => {
  test("a suspected cause gives cause:<id> with its fields; at = recorded", () => {
    const led = openLedger(":memory:");
    withOrder(led);
    const t = led.addTodo(todo());
    const c = led.recordCause({ orderId: "o1", todoId: t.id, project: "eticket", folder: "/home/eticket", kind: "suspected", file: "src/cart.ts", line: 41, causeProject: "pricing", headSha: HEAD, body: suspected }, 77);
    const s = source(extract(led, "causes", c.id));
    expect(s).toMatchObject({ ref: `cause:${c.id}`, kind: "cause", project: "eticket", at: 77 });
    expect(s.title).toStartWith("suspected #1");
    for (const part of ["pricing", "src/cart.ts:41", "the discount is read before it is set", "total is NaN", "never waits", "delay the price call", "rejected: a rounding error", "log log:1: price call returned late", "status suspected", `head ${HEAD}`]) expect(s.text).toContain(part);
    expect(s.meta).toMatchObject({ cause: c.id, order: "o1", todo: t.id });
    expect(s.meta.commits).toEqual([HEAD]);
  });

  test("a no-defect cause gives its summary and observations", () => {
    const led = openLedger(":memory:");
    withOrder(led);
    const c = led.recordCause({ orderId: "o1", project: "eticket", folder: "/home/eticket", kind: "no_defect", body: { noDefectFound: { summary: "the data was stale, not the code", observations: [{ kind: "test", ref: "t.ts", excerpt: "passes" }] } } }, 5);
    const s = source(extract(led, "causes", c.id));
    expect(s.text).toContain("the data was stale, not the code");
    expect(s.text).toContain("test t.ts: passes");
    expect(s.text).toContain("status no_defect");
  });

  test("a cause of a -3 order is excluded", () => {
    const led = openLedger(":memory:");
    withOrder(led, "oc", CUSTOMER_CHAT);
    const c = led.recordCause({ orderId: "oc", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "a.ts", line: 1, body: suspected }, 5);
    expect(extract(led, "causes", c.id)).toMatchObject({ status: "excluded", ref: `cause:${c.id}`, rule: "customer_chat" });
  });

  test("markCauseSupported gives status supported and a new hash", () => {
    const led = openLedger(":memory:");
    withOrder(led);
    const c = led.recordCause({ orderId: "o1", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "a.ts", line: 1, body: suspected }, 5);
    const before = source(extract(led, "causes", c.id));
    expect(led.markCauseSupported(c.id, 12, 99)).toBe(true);
    const after = source(extract(led, "causes", c.id));
    expect(after.text).toContain("status supported (verification 12)");
    expect(after.hash).not.toBe(before.hash);
  });
});

describe("S.4 result run commits", () => {
  const rc = (sha: string, committedAt: number) => ({ folder: "/home/eticket", sha, orderId: "o1", committedAt, at: committedAt });
  test("a result lists its order's run commits in meta.runCommits", () => {
    const led = openLedger(":memory:");
    withOrder(led);
    led.recordOutcome("o1", "done", "Fixed the cart total after the discount.", 500);
    expect(source(extract(led, "outcomes", "o1")).meta).not.toHaveProperty("runCommits");
    led.recordRunCommits([rc(HEAD, 400), rc(FIX, 300)]);
    expect((source(extract(led, "outcomes", "o1")).meta as { runCommits?: string[] }).runCommits).toEqual([FIX, HEAD]);
  });
});

// ── The indexer ──────────────────────────────────────────────────────────────────────────────────────────

let benches: Bench[] = [];
afterEach(() => {
  for (const b of benches.splice(0)) b.stop();
});
function setup(): Bench {
  const b = bench();
  benches.push(b);
  return b;
}
function indexer(b: Bench, over: Partial<IndexerDeps> = {}) {
  return createIndexer({
    store: b.store, ledger: b.led, cfg: b.cfg, workRoot: b.workRoot, embedder: b.embedder, vectors: b.vectors,
    events: b.record, gate: createQueryGate(), pid: process.pid, ...over,
  });
}

describe("feed mapping", () => {
  test("an incident and a cause reach the index through the feed; a sighting writes nothing", async () => {
    const b = setup();
    const ix = indexer(b);
    await ix.tick(T0);
    b.led.recordOrder(order({ id: "o1" }));
    const row = b.led.upsertIncidentFromSource(issue(), 1_000).row;
    const c = b.led.recordCause({ orderId: "o1", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "src/cart.ts", line: 41, body: suspected }, 50);
    const r = await ix.tick(T0 + MIN);
    expect(b.store.getSource(`inc:${row.id}`)?.kind).toBe("incident");
    expect(b.store.getSource(`cause:${c.id}`)?.kind).toBe("cause");
    expect(r.sources.indexed).toBeGreaterThanOrEqual(2);
    b.led.upsertIncidentFromSource(issue({ count: 50, lastSeen: 8_000 }), 8_000);
    const again = await ix.tick(T0 + 2 * MIN);
    expect(again.feed.read).toBe(0);
  });

  test("a production incident is indexed under prod_incident_text, counted in history_firewall_skip", async () => {
    const b = setup();
    const ix = indexer(b);
    await ix.tick(T0);
    const row = b.led.upsertIncidentFromSource(issue({ env: "prod", title: "Secretive prod title" }), 1_000).row;
    await ix.tick(T0 + MIN);
    expect(b.store.getSource(`inc:${row.id}`)?.title).toBe(`incident #${row.id} (eticket, prod)`);
    expect(b.events.find((e) => e.kind === "history_firewall_skip")?.data).toMatchObject({ prod_incident_text: 1 });
  });

  test("a customer cause is not indexed and counted", async () => {
    const b = setup();
    const ix = indexer(b);
    await ix.tick(T0);
    b.led.recordOrder(order({ id: "oc", chatId: CUSTOMER_CHAT }));
    const c = b.led.recordCause({ orderId: "oc", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "a.ts", line: 1, body: suspected }, 5);
    await ix.tick(T0 + MIN);
    expect(b.store.getSource(`cause:${c.id}`)).toBeUndefined();
    expect(b.events.find((e) => e.kind === "history_firewall_skip")?.data).toHaveProperty("customer_chat");
  });

  test("a run commit recorded after the outcome reaches the result entry", async () => {
    const b = setup();
    const ix = indexer(b);
    await ix.tick(T0);
    b.led.recordOrder(order({ id: "o1" }));
    b.led.recordOutcome("o1", "done", "Fixed the cart total after the discount.", 500);
    await ix.tick(T0 + MIN);
    expect(b.store.getSource("result:o1")?.meta).not.toHaveProperty("runCommits");
    b.led.recordRunCommits([{ folder: "/home/eticket", sha: HEAD, orderId: "o1", committedAt: 600, at: 600 }]);
    await ix.tick(T0 + 2 * MIN);
    expect((b.store.getSource("result:o1")?.meta as { runCommits?: string[] }).runCommits).toEqual([HEAD]);
    expect(b.store.getSource(`commit:eticket/${HEAD}`)).toBeUndefined(); // the commit entry is the repo feed's
  });
});

describe("S.5 the added reconcile", () => {
  test("after the upgrade the first pass walks only incidents and causes, then marks them walked", async () => {
    const b = setup();
    const ix = indexer(b);
    b.led.addTodo(todo({ brief: "An old todo that must not be walked again after the upgrade." }));
    b.led.recordOrder(order({ id: "o1" }));
    await ix.tick(T0); // the first reconcile walks every table
    expect(JSON.parse(b.store.getState("reconcile.tables")!)).toEqual(expect.arrayContaining(["orders", "incidents", "causes"]));
    // Simulate the upgrade: the store knows only the old tables, and new rows exist that the feed skipped.
    b.store.setState("reconcile.tables", "");
    const row = b.led.upsertIncidentFromSource(issue(), 1_000).row;
    const c = b.led.recordCause({ orderId: "o1", project: "eticket", folder: "/home/eticket", kind: "suspected", file: "src/cart.ts", line: 41, body: suspected }, 50);
    b.store.setState("feed.cursor", String(b.led.historyFeedBounds().newest));
    const r = await ix.tick(T0 + MIN);
    expect(r.reconcile).toMatchObject({ reason: "added", done: true });
    expect(r.sources.indexed).toBe(2);
    expect(r.sources.unchanged).toBe(0); // the old tables were not walked
    expect(b.store.getSource(`inc:${row.id}`)).toBeDefined();
    expect(b.store.getSource(`cause:${c.id}`)).toBeDefined();
    expect(JSON.parse(b.store.getState("reconcile.tables")!)).toEqual(expect.arrayContaining(["incidents", "causes"]));
    const next = await ix.tick(T0 + 2 * MIN);
    expect(next.reconcile).toBeUndefined();
  });

  test("a fresh index writes the walked tables at the end of its first reconcile", async () => {
    const b = setup();
    await indexer(b).tick(T0);
    expect(b.store.getState("reconcile.tables")).toContain("incidents");
    const again = await indexer(b).tick(T0 + MIN);
    expect(again.reconcile).toBeUndefined();
  });
});

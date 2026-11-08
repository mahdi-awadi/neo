// WCCA W6 T20 (AC 6.4.10): the compat-matrix built-in loop. Zero tokens; unavailable is never a pass; resolves only its own kinds.
import { expect, test } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { compatMatrixGate, type CompatLoopSeam } from "../src/engine/compat-loop";
import { BUILTIN_GATES, CUSTOM_BUILTIN_GATES, isScriptOnly } from "../src/engine/loop-types";
import { configureLoopBuiltins, runGate } from "../src/engine/loop-gate";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { effectiveLoops } from "../src/engine/loops";
import type { ProjectGraph } from "../src/engine/project-graph";
import type { CellInput } from "../src/engine/verify";
import type { CellResult } from "../src/engine/verify-hub";

const NOW = 1_800_000_000_000;
const ctx = (observe = false) => ({ observe, how: "scheduled" as const });
const loop = () => effectiveLoops().find((l) => l.name === "compat-matrix")!;
const P = "a".repeat(40);
const C1 = "b".repeat(40);
const C2 = "c".repeat(40);

/** A graph of one provider `shop` (API shop-api) and consumers shop-web and shop-admin. */
function graph(consumers = ["shop-web", "shop-admin"]): ProjectGraph {
  const folder = (p: string) => `/work/${p}`;
  return {
    entry: (p: string) => ({ project: p, folder: folder(p), hash: "h", acceptedAt: 1, entry: { provides: p === "shop" ? [{ name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" }] : [] } }),
    projects: () => ["shop", ...consumers],
    providerOf: (api: string) => (api === "shop-api" ? { project: "shop", api: { name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" } } : undefined),
    consumersOf: (api: string) => (api === "shop-api" ? consumers : []),
  } as unknown as ProjectGraph;
}

function seam(results: Record<string, CellResult["result"]>, o: { max?: number; live?: Record<string, { sha: string } | "na" | "unknown">; cached?: Set<string> } = {}) {
  const runs: CellInput[] = [];
  const live = o.live ?? { "shop:prod": { sha: P }, "shop-web:prod": { sha: C1 }, "shop-admin:prod": { sha: C2 } };
  const s: CompatLoopSeam = {
    graph: () => graph(),
    maxCellsPerRun: () => o.max ?? 40,
    liveSha: async (project, _folder, env) => live[`${project}:${env}`] ?? "na",
    contract: async (api, provider, sha) => ({ api, type: "openapi", project: provider.project, sha, path: "openapi.yaml", text: "t", hash: "hash" }),
    verifyCell: async (i) => {
      runs.push(i);
      return { result: results[`${i.consumer}:${i.env}`] ?? "pass", reason: "r", cached: o.cached?.has(`${i.consumer}:${i.env}`) ?? false };
    },
  };
  return { s, runs };
}

const open = (l: ReturnType<typeof openLedger>, project: string) => l.attentionRows(project, "changeset").filter((r) => r.resolvedAt === undefined);

test("the loop is defined script-only, off by default, daily at 05:00, and the gate name is built-in only", () => {
  const def = loop();
  expect(def).toBeDefined();
  expect(isScriptOnly(def)).toBe(true);
  expect(def.gate).toEqual({ kind: "builtin", name: "compat-matrix" });
  expect(def.trigger).toEqual({ kind: "cron", expr: "0 5 * * *" });
  expect(def.enabledByDefault).toBe(false);
  expect([...BUILTIN_GATES]).toContain("compat-matrix");
  expect(CUSTOM_BUILTIN_GATES as readonly string[]).not.toContain("compat-matrix");
});

test("a failing cell raises compat_broken on the consumer with the reported facts; a passing cell raises nothing", async () => {
  const ledger = openLedger(":memory:");
  const { s, runs } = seam({ "shop-web:prod": "fail" });
  const r = await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: s });
  expect(r).toMatchObject({ fire: false });
  expect(runs.map((x) => x.consumer).sort()).toEqual(["shop-admin", "shop-web"]);
  const rows = open(ledger, "shop-web");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "compat_broken", key: "shop-api:prod", source: "changeset" });
  expect(rows[0]!.facts).toEqual({ project: "shop-web", from: C1.slice(0, 7), name: "shop-api", others: "shop", to: P.slice(0, 7), env: "prod" });
  expect(open(ledger, "shop-admin")).toEqual([]);
});

test("review: matrix.enabled false runs nothing and raises nothing", async () => {
  const ledger = openLedger(":memory:");
  const { s, runs } = seam({ "shop-web:prod": "fail" });
  const r = await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: { ...s, enabled: () => false } });
  expect(r).toMatchObject({ fire: false });
  expect(r).not.toHaveProperty("error");
  expect(runs).toEqual([]);
  expect(open(ledger, "shop-web")).toEqual([]);
});

test("a later pass resolves the broken item", async () => {
  const ledger = openLedger(":memory:");
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  expect(open(ledger, "shop-web")).toHaveLength(1);
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: seam({}).s });
  expect(open(ledger, "shop-web")).toEqual([]);
});

test("an unchecked consumer raises compat_unchecked; it replaces a broken item for the same cell", async () => {
  const ledger = openLedger(":memory:");
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: seam({ "shop-web:prod": "unchecked" }).s });
  const rows = open(ledger, "shop-web");
  expect(rows.map((x) => x.kind)).toEqual(["compat_unchecked"]);
  expect(rows[0]!.facts).toEqual({ project: "shop-web", name: "shop-api", env: "prod" });
});

test("unavailable is never a pass: a broken item stays open and nothing new is raised", async () => {
  const ledger = openLedger(":memory:");
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  const r = await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: seam({ "shop-web:prod": "unavailable", "shop-admin:prod": "unavailable" }).s });
  expect(open(ledger, "shop-web").map((x) => x.kind)).toEqual(["compat_broken"]);
  expect(open(ledger, "shop-admin")).toEqual([]);
  expect((r as { detail: string }).detail).toContain("unavailable");
});

test("an unknown live version is skipped and keeps an existing item", async () => {
  const ledger = openLedger(":memory:");
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  const live = { "shop:prod": { sha: P }, "shop-web:prod": "unknown" as const, "shop-admin:prod": { sha: C2 } };
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: seam({}, { live }).s });
  expect(open(ledger, "shop-web").map((x) => x.kind)).toEqual(["compat_broken"]);
});

test("a provider without a live version in an environment runs no cell there", async () => {
  const ledger = openLedger(":memory:");
  const { s, runs } = seam({}, { live: { "shop:prod": "unknown", "shop-web:prod": { sha: C1 } } });
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: s });
  expect(runs).toEqual([]);
});

test("maxCellsPerRun counts new runs only; cached cells are free; the rest waits for the next run", async () => {
  const ledger = openLedger(":memory:");
  const { s, runs } = seam({ "shop-admin:prod": "fail" }, { max: 1, cached: new Set(["shop-web:prod"]) });
  const r = await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: s });
  expect(runs.map((x) => x.consumer)).toEqual(["shop-web", "shop-admin"]); // web is cached (free), admin is the one new run
  const two = seam({}, { max: 1 });
  const r2 = await compatMatrixGate(loop(), ctx(), { ledger: openLedger(":memory:"), now: () => NOW, compat: two.s });
  expect(two.runs).toHaveLength(1);
  expect((r2 as { detail: string }).detail).toMatch(/1 .*left/);
  expect(r).toMatchObject({ fire: false });
});

test("another changeset item of the same project is not resolved by the loop", async () => {
  const ledger = openLedger(":memory:");
  ledger.insertAttention({ project: "shop-web", folder: "/work/shop-web", source: "changeset", kind: "changeset_not_live", key: "cs1", title: "t", severity: "normal" }, NOW);
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: seam({}).s });
  expect(open(ledger, "shop-web").map((x) => x.kind)).toEqual(["changeset_not_live"]);
});

test("observe mode runs the cells, lists what it would raise, and raises nothing", async () => {
  const ledger = openLedger(":memory:");
  const r = await compatMatrixGate(loop(), ctx(true), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  expect(r).toMatchObject({ fire: true });
  expect((r as { context: string }).context).toContain("compat_broken");
  expect((r as { context: string }).context).toContain("shop-web");
  expect(open(ledger, "shop-web")).toEqual([]);
});

test("no seam is a gate error; no ledger outside observe is a gate error; a throwing seam is a gate error and changes nothing", async () => {
  const ledger = openLedger(":memory:");
  expect(await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW })).toMatchObject({ fire: false, error: true });
  expect(await compatMatrixGate(loop(), ctx(), { compat: seam({}).s })).toMatchObject({ fire: false, error: true });
  await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  const bad = { ...seam({}).s, verifyCell: async () => { throw new Error("boom"); } };
  expect(await compatMatrixGate(loop(), ctx(), { ledger, now: () => NOW + 1, compat: bad })).toMatchObject({ fire: false, error: true });
  expect(open(ledger, "shop-web").map((x) => x.kind)).toEqual(["compat_broken"]);
});

test("runGate reaches the gate through the configured built-ins", async () => {
  const ledger = openLedger(":memory:");
  configureLoopBuiltins({ cfg: () => ({}) as never, ledger, now: () => NOW, compat: seam({ "shop-web:prod": "fail" }).s });
  try {
    const r = await runGate(loop(), ctx(), { loops: DEFAULT_LOOPS_CFG });
    expect(r).toMatchObject({ fire: false });
    expect(open(ledger, "shop-web")).toHaveLength(1);
  } finally { configureLoopBuiltins(undefined); }
});

// W6 T18 (spec §10.2, AC S.2): /changeset, /catalog, /blast, /compat — admin only, "unavailable" without their deps.
import { beforeEach, describe, expect, test } from "bun:test";
import { handleCommand, telegramCommands } from "../src/engine/commands";
import { createRegistry } from "../src/engine/registry";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { openTrustStore } from "../src/engine/trust";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import type { CatalogEntry } from "../src/engine/catalog";
import type { CsFacts } from "../src/engine/changeset-text";

const strip = (s: string) => s.replace(/[⁦⁧⁨⁩]/g, "");
const ADMIN = 1;
const OTHER = 2;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

const entry = (name: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  v: 1, name, type: "service", lifecycle: "production", provides: [], consumes: [], dependsOn: [], ...over,
});
const shop = entry("shop", { provides: [{ name: "shop-api", type: "openapi", lifecycle: "production", contract: "openapi.yaml" }] });
const app = entry("app", { consumes: ["shop-api"] });
const accepted = (project: string, e: CatalogEntry, hash: string): AcceptedCatalog => ({ project, folder: `/w/${project}`, hash, entry: e, acceptedAt: 1 });

const facts: CsFacts = {
  id: 12, title: "rename price", kind: "breaking", provider: "shop", apis: ["shop-api"], envs: ["prod"], state: "running", planHash: "p".repeat(64),
  legs: [{ key: "provider", seq: 1, project: "shop", role: "provider", state: "live", sha: "1234567890" }],
};

let ledger: Ledger;
let calls: string[];

function deps(over: Record<string, unknown> = {}): any {
  const graph = buildGraph([accepted("shop", shop, HASH_A), accepted("app", app, HASH_B)], { projectExists: () => true });
  return {
    registry: createRegistry(), ledger, trust: openTrustStore(":memory:"), isAdmin: (c: number) => c === ADMIN,
    changesets: {
      status: (id?: number) => (id === undefined ? { list: [facts] } : id === 12 ? { list: [facts], sheet: facts, legs: [{ key: "provider", handoff: "Handoff text for provider" }, { key: "app" }] } : { list: [] }),
      cancel: (id: number, by: string) => { calls.push(`cancel ${id} ${by}`); return { ok: true, text: `Change-set ${id} is cancelled.` }; },
      async retryLeg(id: number, key: string, by: string) { calls.push(`retry ${id} ${key} ${by}`); return { ok: true, text: "retried" }; },
      confirmLeg: (id: number, key: string, env: string, by: string) => { calls.push(`confirm ${id} ${key} ${env} ${by}`); return { ok: true, text: "confirmed" }; },
    },
    graph: () => graph,
    compat: { async check(api: string, env: string | undefined, by: string) { calls.push(`check ${api} ${env} ${by}`); return { text: "checked" }; } },
    ...over,
  };
}
const run = async (text: string, chat = ADMIN, d = deps()) => {
  const r = handleCommand(text, chat, d)!;
  return strip(r.later ? (await r.later).text : r.text);
};

beforeEach(() => { ledger = openLedger(":memory:"); calls = []; });

describe("menu and help", () => {
  test("the four commands are in the / menu and /help", () => {
    const names = telegramCommands().map((c) => c.command);
    for (const n of ["changeset", "catalog", "blast", "compat"]) expect(names).toContain(n);
    return run("/help").then((t) => { for (const n of ["/changeset", "/catalog", "/blast", "/compat"]) expect(t).toContain(n); });
  });
});

describe("admin only and unavailable", () => {
  test.each(["/changeset", "/changeset 12", "/changeset cancel 12", "/catalog", "/catalog accept shop aaaaaaaa", "/blast shop", "/compat shop-api"])("%s refuses a non-admin", async (cmd) => {
    expect(await run(cmd, OTHER)).toContain("Admin only");
    expect(calls).toEqual([]);
  });
  test("each says unavailable without its dependency", async () => {
    expect(await run("/changeset", ADMIN, deps({ changesets: undefined }))).toContain("unavailable");
    for (const c of ["/catalog", "/blast shop", "/compat shop-api"]) expect(await run(c, ADMIN, deps({ graph: undefined }))).toContain("unavailable");
    expect(await run("/compat shop-api check", ADMIN, deps({ compat: undefined }))).toContain("unavailable");
  });
});

describe("/changeset", () => {
  test("lists open change-sets with LTR isolates", async () => {
    const r = handleCommand("/changeset", ADMIN, deps())!;
    expect(r.text).toContain("⁦12⁩");
    expect(strip(r.text)).toContain("cs-12 breaking shop");
  });
  test("a sheet, a leg handoff, and misses", async () => {
    expect(await run("/changeset 12")).toContain("State: running");
    expect(await run("/changeset cs-12 provider")).toBe("Handoff text for provider");
    expect(await run("/changeset 12 app")).toContain("no handoff");
    expect(await run("/changeset 12 nope")).toContain("no leg");
    expect(await run("/changeset 99")).toContain("There is no change-set 99");
    expect(await run("/changeset x")).toContain("Usage");
  });
  test("cancel and retry call the seams with the chat as actor", async () => {
    expect(await run("/changeset cancel 12")).toContain("cancelled");
    expect(await run("/changeset retry 12 app")).toBe("retried");
    expect(calls).toEqual(["cancel 12 chat:1", "retry 12 app chat:1"]);
    expect(await run("/changeset retry 12")).toContain("Usage");
    expect(await run("/changeset cancel")).toContain("Usage");
  });
  test("confirm calls the seam with the leg, the environment and the chat as actor; a bad shape gets the usage", async () => {
    expect(await run("/changeset confirm 12 app prod")).toBe("confirmed");
    expect(calls).toEqual(["confirm 12 app prod chat:1"]);
    for (const bad of ["/changeset confirm 12 app", "/changeset confirm 12 app mars", "/changeset confirm x app prod", "/changeset confirm 12 app prod extra"]) {
      expect(await run(bad)).toContain("Usage");
    }
    expect(calls.length).toBe(1);
  });
  test("review 18: retry and confirm accept a leg key with a colon", async () => {
    expect(await run("/changeset retry 12 consumer:shop-web")).toBe("retried");
    expect(await run("/changeset confirm 12 consumer:shop-web prod")).toBe("confirmed");
    expect(calls).toEqual(["retry 12 consumer:shop-web chat:1", "confirm 12 consumer:shop-web prod chat:1"]);
    expect(await run("/changeset retry 12 :bad")).toContain("Usage");
  });

  test("confirm is refused for a non-admin and calls nothing", async () => {
    expect(await run("/changeset confirm 12 app prod", 999)).toContain("Admin only");
    expect(calls).toEqual([]);
  });
  test("a retry that throws is reported, not thrown", async () => {
    const d = deps();
    d.changesets.retryLeg = async () => { throw new Error("boom"); };
    expect(await run("/changeset retry 12 app", ADMIN, d)).toContain("boom");
  });
});

describe("/catalog", () => {
  function seed() {
    ledger.saveCatalogVersion({ project: "shop", hash: HASH_A, folder: "/w/shop", entry: shop, branch: "main", sourceSha: "s1", seenAt: 1 });
    ledger.acceptCatalog("shop", HASH_A, "t", 2);
    ledger.saveCatalogVersion({ project: "shop", hash: HASH_B, folder: "/w/shop", entry: shop, branch: "main", sourceSha: "s2", seenAt: 3 });
  }
  test("lists projects with the accepted and waiting hash", async () => {
    seed();
    expect(await run("/catalog")).toContain(`shop · accepted ${"a".repeat(12)} · waiting ${"b".repeat(12)}`);
  });
  test("a project with only a waiting first version is listed", async () => {
    ledger.saveCatalogVersion({ project: "newp", hash: HASH_B, folder: "/w/newp", entry: shop, branch: "main", sourceSha: "s1", seenAt: 1 });
    const t = await run("/catalog");
    expect(t).toContain(`newp · not accepted · waiting ${"b".repeat(12)}`);
    expect(t).not.toContain("No project has");
  });
  test("accept and reject work without a graph", async () => {
    ledger.saveCatalogVersion({ project: "newp", hash: HASH_B, folder: "/w/newp", entry: shop, branch: "main", sourceSha: "s1", seenAt: 1 });
    expect(await run(`/catalog accept newp ${"b".repeat(12)}`, ADMIN, deps({ graph: undefined }))).toContain("accepted the catalogue version of newp");
    expect(await run("/catalog", ADMIN, deps({ graph: undefined }))).toContain("unavailable");
  });
  test("an empty catalogue says so", async () => {
    expect(await run("/catalog")).toContain("No project has an accepted");
  });
  test("one project: type, APIs, consumes, blast radius, waiting", async () => {
    seed();
    const t = await run("/catalog shop");
    expect(t).toContain("shop · service · production");
    expect(t).toContain("shop-api (openapi.yaml)");
    expect(t).toContain("direct 1 (app)");
    expect(t).toContain(`/catalog accept shop ${"b".repeat(12)}`);
    expect(await run("/catalog ghost")).toContain("No catalogue entry");
  });
  test("accept and reject go through answerCatalog; a stale hash is refused", async () => {
    seed();
    expect(await run(`/catalog accept shop ${"b".repeat(12)}`)).toContain("accepted the catalogue version of shop");
    expect(ledger.catalogVersions("shop").find((v) => v.hash === HASH_B)?.acceptedBy).toBe("chat:1");
    expect(await run(`/catalog reject shop ${"b".repeat(12)}`)).toContain("out of date");
    expect(await run("/catalog accept shop zz")).toContain("Usage");
  });
});

describe("/blast and /compat", () => {
  test("blast radius", async () => {
    const t = await run("/blast shop");
    expect(t).toContain("direct (1): app");
    expect(t).toContain("shop-api: app");
    expect(await run("/blast ghost")).toContain("No accepted catalogue entry");
    expect(await run("/blast")).toContain("Usage");
  });
  test("the matrix from cached cells: latest per consumer and env, else not checked", async () => {
    const key = { consumer: "app", consumerSha: "c".repeat(40), api: "shop-api", contractHash: "h", env: "prod" as const, policyHash: "p" };
    ledger.cellPut({ ...key, provider: "shop", providerSha: "d".repeat(40), result: "fail", at: 1 });
    ledger.cellPut({ ...key, consumerSha: "e".repeat(40), provider: "shop", providerSha: "d".repeat(40), result: "pass", at: 2 });
    const t = await run("/compat shop-api");
    expect(t).toContain("prod pass eeeeeee");
    expect(t).toContain("not checked");
    expect(await run("/compat shop-api staging")).not.toContain("prod");
    expect(await run("/compat nope")).toContain("No accepted provider");
    expect(await run("/compat shop-api bogus")).toContain("Usage");
  });
  test("check runs in the background with the env and actor", async () => {
    expect(await run("/compat shop-api prod check")).toBe("checked");
    expect(calls).toEqual(["check shop-api prod chat:1"]);
  });
});

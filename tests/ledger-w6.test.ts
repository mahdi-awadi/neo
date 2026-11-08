// W6 ledger v25 methods (ADR-0103, spec §11; AC F.2).
import { test, expect, describe } from "bun:test";
import { openLedger, type Ledger, type NewChangeset, type NewLeg, type NewCatalogVersion, type CompatCell } from "../src/engine/ledger";
import type { ChangesetPlan } from "../src/engine/changeset-types";

const mem = (): Ledger => openLedger(":memory:");
const plan = (over: Partial<ChangesetPlan> = {}): ChangesetPlan => ({
  v: 1, title: "t", kind: "additive", provider: "api", apis: ["orders"], envs: ["dev"], legs: [], catalog: {}, policies: {}, ...over,
});
const cs = (over: Partial<NewChangeset> = {}): NewChangeset => ({
  title: "t", kind: "additive", provider: "api", apis: ["orders"], envs: ["dev"], plan: plan(), planHash: "h1", proposedBy: "company", ...over,
});
const legs = (): NewLeg[] => [
  { key: "provider", seq: 1, project: "api", folder: "/api", role: "provider", after: [] },
  { key: "consumer:web", seq: 2, project: "web", folder: "/web", role: "consumer", after: ["provider"] },
];
const cv = (over: Partial<NewCatalogVersion> = {}): NewCatalogVersion => ({
  project: "api", hash: "c1", folder: "/api", entry: { name: "api" }, branch: "main", sourceSha: "s1", seenAt: 10, ...over,
});
const id = (r: { id: number } | { existing: number }): number => ("id" in r ? r.id : r.existing);

describe("catalogue versions", () => {
  test("saveCatalogVersion is idempotent on (project, hash); versions list newest first", () => {
    const led = mem();
    expect(led.saveCatalogVersion(cv({ warnings: ["w"] }))).toBe(true);
    expect(led.saveCatalogVersion(cv())).toBe(false);
    led.saveCatalogVersion(cv({ hash: "c2", seenAt: 20, entry: null }));
    const v = led.catalogVersions("api");
    expect(v.map((x) => x.hash)).toEqual(["c2", "c1"]);
    expect(v[0]!.entry).toBeNull();
    expect(v[1]!.entry).toEqual({ name: "api" });
    expect(v[1]!.warnings).toEqual(["w"]);
    expect("acceptedAt" in v[1]!).toBe(false);
  });

  test("accept and reject apply only to the newest seen, unanswered version", () => {
    const led = mem();
    led.saveCatalogVersion(cv());
    led.saveCatalogVersion(cv({ hash: "c2", seenAt: 20 }));
    expect(led.acceptCatalog("api", "c1", "op", 30)).toBe(false); // not the newest
    expect(led.rejectCatalog("api", "c1", "op", 30)).toBe(false);
    expect(led.acceptCatalog("api", "c2", "op", 30)).toBe(true);
    expect(led.acceptCatalog("api", "c2", "op", 31)).toBe(false); // answered
    expect(led.rejectCatalog("api", "c2", "op", 31)).toBe(false);
    led.saveCatalogVersion(cv({ hash: "c3", seenAt: 40 }));
    expect(led.rejectCatalog("api", "c3", "op2", 41)).toBe(true);
    const c3 = led.catalogVersions("api")[0]!;
    expect(c3.rejectedBy).toBe("op2");
    expect(c3.rejectedAt).toBe(41);
    expect(led.acceptCatalog("api", "nope", "op", 50)).toBe(false);
  });

  test("acceptedCatalogs: newest accepted per project; a removal drops the project", () => {
    const led = mem();
    led.saveCatalogVersion(cv());
    led.acceptCatalog("api", "c1", "op", 11);
    led.saveCatalogVersion(cv({ hash: "c2", seenAt: 20, entry: { name: "api2" } }));
    led.acceptCatalog("api", "c2", "op", 21);
    led.saveCatalogVersion(cv({ project: "web", hash: "w1", folder: "/web" }));
    led.acceptCatalog("web", "w1", "op", 12);
    led.saveCatalogVersion(cv({ project: "web", hash: "w2", folder: "/web", entry: null, seenAt: 30 }));
    led.acceptCatalog("web", "w2", "op", 31);
    led.saveCatalogVersion(cv({ project: "old", hash: "o1", seenAt: 5 })); // never accepted
    const got = led.acceptedCatalogs();
    expect(got.map((x) => [x.project, x.hash])).toEqual([["api", "c2"]]);
    expect(got[0]!.entry).toEqual({ name: "api2" });
  });
});

describe("change-sets", () => {
  test("insertChangeset writes the row and its legs; optional fields only when given", () => {
    const led = mem();
    const r = led.insertChangeset(cs({ threadId: 4 }), legs(), 100);
    expect("id" in r && r.supersededIds).toEqual([]);
    const row = led.changesetById(id(r))!;
    expect(row.state).toBe("proposed");
    expect(row.createdAt).toBe(100);
    expect(row.threadId).toBe(4);
    expect("orderId" in row).toBe(false);
    expect(row.apis).toEqual(["orders"]);
    expect(row.plan.kind).toBe("additive");
    const l = led.legsOf(id(r));
    expect(l.map((x) => [x.key, x.state, x.after])).toEqual([["provider", "held", []], ["consumer:web", "held", ["provider"]]]);
    expect(l[0]!.noChange).toBe(false);
    expect(l[0]!.attempts).toBe(0);
    expect("todoId" in l[0]!).toBe(false);
  });

  test("the same plan hash returns the existing id while open; an ended one does not block", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs(), legs(), 1));
    expect(led.insertChangeset(cs(), legs(), 2)).toEqual({ existing: a });
    expect(led.changesetsInStates(["proposed"])).toHaveLength(1);
    led.transitionChangeset(a, ["proposed"], "rejected", {}, 3);
    const b = led.insertChangeset(cs(), legs(), 4);
    expect("id" in b && b.id).not.toBe(a);
  });

  test("a new plan supersedes a proposed row of the same provider and APIs, never a running one", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs(), legs(), 1));
    const other = id(led.insertChangeset(cs({ planHash: "ho", apis: ["billing"] }), legs(), 1));
    const b = led.insertChangeset(cs({ planHash: "h2" }), legs(), 2);
    expect("id" in b && b.supersededIds).toEqual([a]);
    expect(led.changesetById(a)).toMatchObject({ state: "superseded", endedAt: 2 });
    expect(led.changesetById(other)!.state).toBe("proposed");
    const bId = id(b);
    led.transitionChangeset(bId, ["proposed"], "running", { approvedBy: "op", approvedRef: "tap:1", approvedAt: 3 }, 3);
    const c = led.insertChangeset(cs({ planHash: "h3" }), legs(), 4);
    expect("id" in c && c.supersededIds).toEqual([]);
    expect(led.changesetById(bId)!.state).toBe("running");
  });

  test("a throwing leg insert rolls the whole insert (and the supersede) back", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs(), legs(), 1));
    const dup = [...legs(), { key: "provider", seq: 1, project: "api", folder: "/api", role: "provider" as const, after: [] }];
    expect(() => led.insertChangeset(cs({ planHash: "h2" }), dup, 2)).toThrow();
    expect(led.changesetById(a)!.state).toBe("proposed");
    expect(led.changesetsInStates(["proposed", "superseded"])).toHaveLength(1);
  });

  test("transitionChangeset moves only from a listed state; final states set ended_at; patch applies", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs(), legs(), 1));
    expect(led.transitionChangeset(a, ["running"], "done", {}, 2)).toBe(false);
    expect(led.transitionChangeset(a, [], "done", {}, 2)).toBe(false);
    expect(led.transitionChangeset(a, ["proposed"], "running", { approvedBy: "op", approvedRef: "r", approvedAt: 5, outcome: undefined }, 5)).toBe(true);
    let row = led.changesetById(a)!;
    expect(row).toMatchObject({ state: "running", approvedBy: "op", approvedRef: "r", approvedAt: 5, updatedAt: 5 });
    expect(row.endedAt).toBeUndefined();
    expect(led.transitionChangeset(a, ["running", "needs_operator"], "done", { outcome: "all live" }, 9)).toBe(true);
    row = led.changesetById(a)!;
    expect(row).toMatchObject({ state: "done", outcome: "all live", endedAt: 9 });
    expect(led.transitionChangeset(a, ["running"], "cancelled", {}, 10)).toBe(false);
  });

  test("changesetsInStates and openChangesetsOn", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs({ apis: ["orders", "pay"] }), legs(), 1));
    const b = id(led.insertChangeset(cs({ planHash: "h2", apis: ["billing"] }), legs(), 2));
    const c = id(led.insertChangeset(cs({ planHash: "h3", apis: ["pay"] }), legs(), 3));
    led.transitionChangeset(c, ["proposed"], "done", {}, 4);
    expect(led.changesetsInStates(["proposed"]).map((x) => x.id)).toEqual([a, b]);
    expect(led.changesetsInStates([])).toEqual([]);
    expect(led.openChangesetsOn(["pay"]).map((x) => x.id)).toEqual([a]);
    expect(led.openChangesetsOn(["pay", "billing"]).map((x) => x.id)).toEqual([a, b]);
    expect(led.openChangesetsOn([])).toEqual([]);
    expect(led.openChangesetsOn(["pa"])).toEqual([]);
  });
});

describe("legs", () => {
  const setup = () => {
    const led = mem();
    const csId = id(led.insertChangeset(cs(), legs(), 1));
    return { led, csId, l: led.legsOf(csId) };
  };

  test("transitionLeg moves only from a listed state; patch writes JSON and flags; end states set ended_at", () => {
    const { led, l } = setup();
    const p = l[0]!;
    expect(led.transitionLeg(p.id, ["running"], "checking", {}, 2)).toBe(false);
    expect(led.transitionLeg(p.id, ["held"], "queued", { startedAt: 2, baseSha: "b" }, 2)).toBe(true);
    expect(led.transitionLeg(p.id, ["queued"], "running", { noChange: true, live: [{ env: "dev", source: "belief", state: "live" }], attempts: 1 }, 3)).toBe(true);
    let row = led.legsOf(p.changesetId)[0]!;
    expect(row).toMatchObject({ state: "running", startedAt: 2, baseSha: "b", noChange: true, attempts: 1, updatedAt: 3 });
    expect(row.live).toEqual([{ env: "dev", source: "belief", state: "live" }]);
    expect(row.endedAt).toBeUndefined();
    expect(led.transitionLeg(p.id, ["running"], "failed", { reason: "boom" }, 7)).toBe(true);
    row = led.legsOf(p.changesetId)[0]!;
    expect(row).toMatchObject({ state: "failed", reason: "boom", endedAt: 7 });
  });

  test("patchLeg changes fields only while the leg is in the state; the state stays", () => {
    const { led, l } = setup();
    const p = l[0]!;
    expect(led.patchLeg(p.id, "running", { headSha: "x" }, 2)).toBe(false);
    expect(led.patchLeg(p.id, "held", { handoffPath: "/h", handoff: "text", gate: { cells: [], confirmed: [] }, proposals: { dev: { at: 2 } } }, 2)).toBe(true);
    const row = led.legsOf(p.changesetId)[0]!;
    expect(row).toMatchObject({ state: "held", handoffPath: "/h", handoff: "text", updatedAt: 2 });
    expect(row.gate).toEqual({ cells: [], confirmed: [] });
    expect(row.proposals).toEqual({ dev: { at: 2 } });
  });

  test("a leg has one open todo: a second throws, the first ended todo frees it; legByTodo resolves both links", () => {
    const { led, l } = setup();
    const p = l[0]!;
    const base = { project: "api", folder: "/api", brief: "b", workClass: "background" as const, createdBy: "company" as const, changesetLegId: p.id };
    const t1 = led.addTodo(base, 5);
    expect(t1.changesetLegId).toBe(p.id);
    expect(led.openTodoForLeg(p.id)?.id).toBe(t1.id);
    expect(() => led.addTodo(base, 6)).toThrow();
    // crash window: the todo exists, the leg has no todo_id yet
    expect(led.legByTodo(t1.id)?.id).toBe(p.id);
    led.patchLeg(p.id, "held", { todoId: t1.id }, 7);
    expect(led.legByTodo(t1.id)?.id).toBe(p.id);
    expect(led.legByTodo(9999)).toBeUndefined();
  });

  test("openTodoForLeg ignores ended todos and plain todos have no changesetLegId", () => {
    const { led, l } = setup();
    const t = led.addTodo({ project: "api", folder: "/api", brief: "b", workClass: "background", createdBy: "company", changesetLegId: l[0]!.id }, 5);
    led.updateTodo(t.id, { status: "done", endedAt: 6 });
    expect(led.openTodoForLeg(l[0]!.id)).toBeUndefined();
    const t2 = led.addTodo({ project: "api", folder: "/api", brief: "b", workClass: "background", createdBy: "company", changesetLegId: l[0]!.id }, 7);
    expect(led.openTodoForLeg(l[0]!.id)?.id).toBe(t2.id);
    const plain = led.addTodo({ project: "api", folder: "/api", brief: "b", workClass: "background", createdBy: "company" }, 8);
    expect("changesetLegId" in plain).toBe(false);
  });
});

describe("compat cells and metrics", () => {
  const cell = (over: Partial<CompatCell> = {}): CompatCell => ({
    consumer: "web", consumerSha: "cs", api: "orders", contractHash: "ch", env: "dev", policyHash: "ph", provider: "api", providerSha: "ps",
    result: "pass", at: 100, ...over,
  });
  const key = { consumer: "web", consumerSha: "cs", api: "orders", contractHash: "ch", env: "dev" as const, policyHash: "ph" };

  test("cellPut replaces by key; cellGet hides an unavailable row older than the retry time", () => {
    const led = mem();
    expect(led.cellGet(key, 100, 50)).toBeUndefined();
    led.cellPut(cell({ result: "unavailable", reason: "host down", verificationId: 3 }));
    expect(led.cellGet(key, 140, 50)).toMatchObject({ result: "unavailable", reason: "host down", verificationId: 3 });
    expect(led.cellGet(key, 151, 50)).toBeUndefined();
    led.cellPut(cell({ result: "pass", at: 200 }));
    const got = led.cellGet(key, 10_000, 50)!;
    expect(got.result).toBe("pass");
    expect("reason" in got).toBe(false);
    expect(led.cellsForApi("orders")).toHaveLength(1);
  });

  test("a pass or fail row never expires", () => {
    const led = mem();
    led.cellPut(cell({ result: "fail", reason: "x" }));
    expect(led.cellGet(key, 1e9, 1)?.result).toBe("fail");
  });

  test("cellsForApi filters by env and orders newest first", () => {
    const led = mem();
    led.cellPut(cell({ at: 1 }));
    led.cellPut(cell({ env: "prod", at: 3 }));
    led.cellPut(cell({ consumer: "app", at: 2 }));
    led.cellPut(cell({ api: "other" }));
    expect(led.cellsForApi("orders").map((c) => c.at)).toEqual([3, 2, 1]);
    expect(led.cellsForApi("orders", "dev").map((c) => c.at)).toEqual([2, 1]);
    expect(led.cellsForApi("nothing")).toEqual([]);
  });

  test("changesetMetrics counts by state in [since, until)", () => {
    const led = mem();
    const a = id(led.insertChangeset(cs(), legs(), 10));
    id(led.insertChangeset(cs({ planHash: "h2", apis: ["x"] }), legs(), 20));
    id(led.insertChangeset(cs({ planHash: "h3", apis: ["y"] }), legs(), 99));
    led.transitionChangeset(a, ["proposed"], "done", {}, 11);
    led.cellPut(cell({ at: 15 }));
    led.cellPut(cell({ api: "z", result: "fail", at: 16 }));
    expect(led.changesetMetrics(0, 50)).toEqual({ changesets: { done: 1, proposed: 1 }, legs: { held: 4 }, cells: { pass: 1, fail: 1 } });
    expect(led.changesetMetrics(50, 100).changesets).toEqual({ proposed: 1 });
  });
});

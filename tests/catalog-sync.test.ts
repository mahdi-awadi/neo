// W6 T12 (spec 4.3, 4.4; AC 6.1.4, 6.1.5, S.4 catalogue half): the catalogue sync in the repo scan.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { createGitRead } from "../src/engine/git-read";
import { DEFAULT_CATALOG_CFG, type CatalogCfg } from "../src/engine/changeset-cfg";
import { createCatalogSync, answerCatalog, catalogReadKey } from "../src/engine/catalog-sync";
import { runScan } from "../src/engine/producers/scan";
import { createRegistry } from "../src/engine/registry";
import { readAttentionCfg } from "../src/engine/producers/engine";
import { applyAttentionAction, attentionActions } from "../src/engine/attention-actions";
import { CATALOG_KINDS, CLASSED_KINDS, attentionClass } from "../src/engine/needs-you";
import { badgeLabel, explainAttention, reasonComplete, whyEn } from "../src/engine/attention-explain";
import type { AttentionRow } from "../src/engine/ledger";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const git = (dir: string, ...a: string[]) => spawnSync("git", ["-c", "commit.gpgsign=false", "-C", dir, ...a], { encoding: "utf8" });
const read = createGitRead({ timeoutMs: 10_000 });

const yaml = (name: string, extra = "") => `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ${name}
spec:
  type: service
  lifecycle: production
${extra}`;

function repo(name: string, text?: string) {
  const root = mkdtempSync(join(tmpdir(), "neo-catsync-"));
  made.push(root);
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "README.md"), "x");
  if (text !== undefined) writeFileSync(join(dir, "neo.yaml"), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return { root, dir };
}
const commit = (dir: string, msg = "c") => { git(dir, "add", "-A"); git(dir, "commit", "-qm", msg); };

function rig(over: Partial<CatalogCfg> = {}, exists: (n: string) => boolean = () => true) {
  const ledger = openLedger(":memory:");
  let now = 1_000_000;
  const cfg = { ...DEFAULT_CATALOG_CFG, enabled: true, readEveryMs: 0, ...over };
  const sync = createCatalogSync({ ledger, read, cfg: () => cfg, now: () => now, projectExists: exists });
  return { ledger, sync, tick: (ms = 1000) => { now += ms; }, now: () => now };
}
const open = (l: ReturnType<typeof openLedger>, project: string, kind?: string) =>
  l.attentionRows(project, "catalog").filter((r) => r.resolvedAt === undefined && (!kind || r.kind === kind));

test("a committed neo.yaml writes one version and one catalog_changed item with its diff", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const v = r.ledger.catalogVersions("shop");
  expect(v.length).toBe(1);
  expect(v[0]!.acceptedAt).toBeUndefined();
  const [item] = open(r.ledger, "shop", "catalog_changed");
  expect(item!.detail).toContain("+ component shop");
  expect(item!.facts).toMatchObject({ hash: v[0]!.hash });
  expect(r.ledger.listEvents({ kind: "catalog_read" }).length).toBe(1);
  expect(r.ledger.acceptedCatalogs()).toEqual([]); // not in the graph until accepted
});

test("a new tip with the same file writes nothing; a changed file writes one more version", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  writeFileSync(join(dir, "README.md"), "y");
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(1);
  expect(r.ledger.listEvents({ kind: "catalog_read" }).length).toBe(1);
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: team-a\n"));
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(2);
});

test("only the committed base branch counts: an uncommitted edit and another branch change nothing", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: dirty\n"));
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(1);
  git(dir, "checkout", "-q", "-b", "side");
  commit(dir, "side");
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(1);
});

test("the read is bounded in time: within readEveryMs nothing is read", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig({ readEveryMs: 60_000 });
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: b\n"));
  commit(dir);
  r.tick(1000);
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(1);
  r.tick(60_000);
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(2);
});

test("an invalid file raises one catalog_invalid item and keeps the accepted version; a valid one clears it", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const hash = r.ledger.catalogVersions("shop")[0]!.hash;
  expect(answerCatalog(r.ledger, { project: "shop", hash, how: "accept", by: "op", now: 5 }).ok).toBe(true);
  writeFileSync(join(dir, "neo.yaml"), "kind: [unclosed");
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(open(r.ledger, "shop", "catalog_invalid").length).toBe(1);
  expect(r.ledger.catalogVersions("shop").length).toBe(1);
  expect(r.ledger.acceptedCatalogs().map((x) => x.hash)).toEqual([hash]);
  writeFileSync(join(dir, "neo.yaml"), yaml("shop"));
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(open(r.ledger, "shop", "catalog_invalid").length).toBe(0);
});

test("an oversize file is invalid without being read", async () => {
  const { dir } = repo("shop", yaml("shop") + "# " + "x".repeat(200) + "\n");
  const r = rig({ maxBytes: 100 });
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(open(r.ledger, "shop", "catalog_invalid").length).toBe(1);
  expect(r.ledger.catalogVersions("shop").length).toBe(0);
});

test("ignored fields raise one catalog_ignored item", async () => {
  const { dir } = repo("shop", yaml("shop", "  deploy: {host: x}\n"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(open(r.ledger, "shop", "catalog_ignored").length).toBe(1);
});

test("a removed file raises catalog_changed 'removed' for an accepted project; Accept drops it from the graph", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  answerCatalog(r.ledger, { project: "shop", hash: r.ledger.catalogVersions("shop")[0]!.hash, how: "accept", by: "op", now: 5 });
  unlinkSync(join(dir, "neo.yaml"));
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const [item] = open(r.ledger, "shop", "catalog_changed");
  expect(item!.title).toContain("removed");
  expect(r.ledger.acceptedCatalogs().length).toBe(1); // still accepted until the operator answers
  writeFileSync(join(dir, "README.md"), "z");
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop").length).toBe(2); // not asked again
  const out = answerCatalog(r.ledger, { project: "shop", hash: String(item!.facts!.hash), how: "accept", by: "op", now: 9 });
  expect(out.ok).toBe(true);
  expect(r.ledger.acceptedCatalogs()).toEqual([]);
});

test("no repository, no file, no branch: no item; disabled: nothing is read", async () => {
  const none = repo("plain");
  const r = rig();
  await r.sync.step({ folder: none.dir, project: "plain", base: "main" });
  await r.sync.step({ folder: none.dir, project: "plain", base: "nope" });
  const nogit = mkdtempSync(join(tmpdir(), "neo-nogit-"));
  made.push(nogit);
  await r.sync.step({ folder: nogit, project: "nogit", base: "main" });
  expect(r.ledger.allOpenAttention(r.now()).length).toBe(0);
  const { dir } = repo("shop", yaml("shop"));
  const off = rig({ enabled: false });
  await off.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(off.ledger.catalogVersions("shop")).toEqual([]);
  expect(off.ledger.getMeta(catalogReadKey("shop"))).toBeUndefined();
});

test("Accept is hash-bound, once, newest only; Reject keeps the old version and never asks again for that hash", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const h1 = r.ledger.catalogVersions("shop")[0]!.hash;
  expect(answerCatalog(r.ledger, { project: "shop", hash: "deadbeef", how: "accept", by: "op", now: 1 })).toEqual({ ok: false, text: "This card is out of date." });
  expect(answerCatalog(r.ledger, { project: "shop", hash: h1.slice(0, 12), how: "accept", by: "op", now: 2 }).ok).toBe(true); // prefix works
  expect(answerCatalog(r.ledger, { project: "shop", hash: h1, how: "accept", by: "op", now: 3 }).ok).toBe(false); // once
  expect(open(r.ledger, "shop", "catalog_changed").length).toBe(0);
  expect(r.ledger.listEvents({ kind: "catalog_accepted" }).length).toBe(1);
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: b\n"));
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const h2 = r.ledger.catalogVersions("shop")[0]!.hash;
  expect(answerCatalog(r.ledger, { project: "shop", hash: h1, how: "accept", by: "op", now: 4 }).ok).toBe(false); // not the newest
  expect(answerCatalog(r.ledger, { project: "shop", hash: h2, how: "reject", by: "op", now: 5 }).ok).toBe(true);
  expect(r.ledger.acceptedCatalogs().map((x) => x.hash)).toEqual([h1]);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  writeFileSync(join(dir, "README.md"), "q");
  commit(dir);
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(open(r.ledger, "shop", "catalog_changed").length).toBe(0);
});

test("the tap: Accept and Reject on the item, bound to its hash; a stale card is refused and keeps its buttons", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const item = open(r.ledger, "shop", "catalog_changed")[0]!;
  expect(attentionActions(item)).toEqual(["accept", "reject", "snooze"]);
  const stale = rig();
  stale.ledger.insertAttention({ project: "shop", folder: dir, source: "catalog", kind: "catalog_changed", key: "shop", title: "t", severity: "normal", facts: { hash: "ab".repeat(32) } }, 1);
  const sid = stale.ledger.attentionRows("shop", "catalog")[0]!.id;
  const refused = await applyAttentionAction({ ledger: stale.ledger, snoozeMs: 1 }, sid, "accept", 5);
  expect(refused.ok).toBe(false);
  expect(refused.text).toBe("This card is out of date.");
  const ok = await applyAttentionAction({ ledger: r.ledger, snoozeMs: 1 }, item.id, "accept", 5, "telegram:42");
  expect(ok.ok).toBe(true);
  expect(r.ledger.acceptedCatalogs().length).toBe(1);
  expect(r.ledger.acceptedCatalogs()[0]!.acceptedBy).toBe("telegram:42");
  expect(r.ledger.attentionById(item.id)!.resolvedAt).toBe(5);
  expect((await applyAttentionAction({ ledger: r.ledger, snoozeMs: 1 }, item.id, "reject", 6)).ok).toBe(false); // already resolved
  const other = rig();
  other.ledger.insertAttention({ project: "shop", folder: dir, source: "catalog", kind: "catalog_cycle", key: "k", title: "t", severity: "low" }, 1);
  const oid = other.ledger.attentionRows("shop", "catalog")[0]!.id;
  expect((await applyAttentionAction({ ledger: other.ledger, snoozeMs: 1 }, oid, "accept", 5)).ok).toBe(false);
});

test("graphStep: dangling, cycle and conflict items, per project; they clear when fixed", async () => {
  const a = repo("a", yaml("a", "  dependsOn:\n    - component:b\n    - component:ghost\n"));
  const b = repo("b", yaml("b", "  dependsOn:\n    - component:a\n"));
  const r = rig({}, (n) => n !== "ghost");
  for (const [dir, p] of [[a.dir, "a"], [b.dir, "b"]] as const) {
    await r.sync.step({ folder: dir, project: p, base: "main" });
    answerCatalog(r.ledger, { project: p, hash: r.ledger.catalogVersions(p)[0]!.hash, how: "accept", by: "op", now: 5 });
  }
  r.sync.graphStep();
  expect(open(r.ledger, "a", "catalog_dangling").length).toBe(1);
  expect(open(r.ledger, "a", "catalog_cycle").length).toBe(1);
  expect(open(r.ledger, "b", "catalog_cycle").length).toBe(1);
  // the read items are left alone by the graph step
  const c = repo("c", yaml("c"));
  await r.sync.step({ folder: c.dir, project: "c", base: "main" });
  r.sync.graphStep();
  expect(open(r.ledger, "c", "catalog_changed").length).toBe(1);
  // fix: b stops depending on a
  writeFileSync(join(b.dir, "neo.yaml"), yaml("b"));
  commit(b.dir);
  r.tick();
  await r.sync.step({ folder: b.dir, project: "b", base: "main" });
  answerCatalog(r.ledger, { project: "b", hash: r.ledger.catalogVersions("b")[0]!.hash, how: "accept", by: "op", now: 9 });
  r.sync.graphStep();
  expect(open(r.ledger, "a", "catalog_cycle").length).toBe(0);
  expect(open(r.ledger, "b", "catalog_cycle").length).toBe(0);
});

test("graphStep: two projects with one component name raise catalog_conflict on both", async () => {
  const x = repo("x", yaml("x"));
  const y = repo("y", yaml("x"));
  // the name must equal the folder name to parse, so seed accepted rows directly
  const r = rig();
  const entry = { v: 1, name: "same", type: "service", lifecycle: "production", provides: [], consumes: [], dependsOn: [] };
  for (const [p, dir] of [["x", x.dir], ["y", y.dir]] as const) {
    r.ledger.saveCatalogVersion({ project: p, hash: `${p}`.repeat(64).slice(0, 64), folder: dir, entry, branch: "main", sourceSha: "s", seenAt: 1 });
    r.ledger.acceptCatalog(p, `${p}`.repeat(64).slice(0, 64), "op", 2);
  }
  r.sync.graphStep();
  expect(open(r.ledger, "x", "catalog_conflict").length).toBe(1);
  expect(open(r.ledger, "y", "catalog_conflict").length).toBe(1);
  expect(attentionClass("catalog_conflict")).toBe("needs_you");
});

test("the scan runs the catalogue sync for a tracked repo, only when enabled, and a fault never fails the scan", async () => {
  const { root, dir } = repo("shop", yaml("shop"));
  const ledger = openLedger(":memory:");
  const deps = (enabled: boolean) => ({
    ledger, registry: createRegistry(), read, workRoot: root, neoFolder: dir, attention: readAttentionCfg(undefined),
    projects: {}, now: () => 2_000_000,
    catalog: { cfg: () => ({ ...DEFAULT_CATALOG_CFG, enabled, readEveryMs: 0 }), projectExists: () => true },
  });
  await runScan(deps(false));
  expect(ledger.catalogVersions("shop")).toEqual([]);
  await runScan(deps(true));
  expect(ledger.catalogVersions("shop").length).toBe(1);
  expect(ledger.attentionRows("shop", "catalog").filter((r) => r.kind === "catalog_changed").length).toBe(1);
  await runScan({ ...deps(true), read: { git: async () => ({ ok: false, out: "", err: "boom" }), gh: async () => ({ ok: false, out: "" }) } });
});

// ── S.4 (catalogue half): class table, explain templates, locales ────────────────────────────────
test("every catalogue kind is classed (spec 10.4) with AR and EN badge and reason, and its facts fill the reason", () => {
  expect([...CATALOG_KINDS].sort()).toEqual(["catalog_changed", "catalog_conflict", "catalog_cycle", "catalog_dangling", "catalog_ignored", "catalog_invalid"]);
  const FACTS: Record<string, Record<string, string | number>> = {
    catalog_changed: { project: "shop", hash: "ab".repeat(32), lines: 3 },
    catalog_invalid: { project: "shop", reason: "bad" },
    catalog_ignored: { project: "shop", count: 2 },
    catalog_dangling: { project: "shop", ref: "ghost" },
    catalog_cycle: { project: "shop", path: "a → b → a" },
    catalog_conflict: { project: "shop", name: "api", others: "x" },
  };
  for (const k of CATALOG_KINDS) {
    expect(CLASSED_KINDS.has(k), k).toBe(true);
    expect(attentionClass(k), k).toBe(k === "catalog_changed" || k === "catalog_conflict" ? "needs_you" : "housekeeping");
    for (const cat of [en, ar] as any[]) {
      expect(typeof cat.att.kind[k], k).toBe("string");
      expect(typeof cat.att.why[k], k).toBe("string");
    }
    const row: AttentionRow = { id: 7, project: "shop", folder: "/f", source: "catalog", kind: k, key: "k", title: `t ${k}`, severity: "normal", firstSeen: 0, lastSeen: 0, dismissed: false, facts: FACTS[k]! };
    const e = explainAttention(row);
    expect(e.badge).toBe(k);
    expect(reasonComplete(e), k).toBe(true);
    expect(whyEn(e, 1)).not.toContain("?");
    expect(badgeLabel(k)).not.toBe((en as any).att.kind.other);
  }
  for (const k of ["catalog_changed", "catalog_conflict"]) for (const cat of [en, ar] as any[]) expect(typeof cat.att.next[k]).toBe("string");
});

test("review 12: a tap on version 1's card is refused after version 2 arrives; v2 has its own card", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const [card] = open(r.ledger, "shop", "catalog_changed");
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: team-b\n"));
  commit(dir, "v2");
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: 1 }, card!.id, "accept", r.now());
  expect(res.ok).toBe(false);
  expect(r.ledger.acceptedCatalogs()).toEqual([]);
  const cards = open(r.ledger, "shop", "catalog_changed");
  expect(cards.length).toBe(1);
  expect(cards[0]!.id).not.toBe(card!.id);
  const res2 = await applyAttentionAction({ ledger: r.ledger, snoozeMs: 1 }, cards[0]!.id, "accept", r.now());
  expect(res2.ok).toBe(true);
  expect((r.ledger.acceptedCatalogs()[0]!.entry as { owner?: string }).owner).toBe("team-b");
});

test("review LOW: a revert to an already seen hash is a new waiting version with its own card", async () => {
  const { dir } = repo("shop", yaml("shop"));
  const r = rig();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const A = r.ledger.catalogVersions("shop")[0]!.hash;
  answerCatalog(r.ledger, { project: "shop", hash: A, how: "accept", by: "op", now: r.now() });
  writeFileSync(join(dir, "neo.yaml"), yaml("shop", "  owner: b\n"));
  commit(dir, "b");
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  const B = r.ledger.catalogVersions("shop")[0]!.hash;
  answerCatalog(r.ledger, { project: "shop", hash: B, how: "accept", by: "op", now: r.now() });
  writeFileSync(join(dir, "neo.yaml"), yaml("shop"));
  commit(dir, "revert to a");
  r.tick();
  await r.sync.step({ folder: dir, project: "shop", base: "main" });
  expect(r.ledger.catalogVersions("shop")[0]!.hash).toBe(A);
  const cards = open(r.ledger, "shop", "catalog_changed");
  expect(cards.length).toBe(1);
  expect((cards[0]!.facts as { hash: string }).hash).toBe(A);
  expect(answerCatalog(r.ledger, { project: "shop", hash: A, how: "accept", by: "op", now: r.now() }).ok).toBe(true);
  expect(r.ledger.acceptedCatalogs()[0]!.hash).toBe(A);
});

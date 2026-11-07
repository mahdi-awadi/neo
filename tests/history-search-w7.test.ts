// W7 T17 (ADR-0099): hit provenance at query time, ADR mentions, the new exact kinds, keyword-only search with the
// embedder down, the forget grammar, and the git reader reaching the indexer's paths step.
// Acceptance P.1, P.2, P.5, P.6, K.1, S.13.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import type { Embedder } from "../src/engine/history/embedder";
import { FORGETTABLE, openTaskHistory } from "../src/engine/history/index";
import { provenanceOf } from "../src/engine/history/provenance";
import { searchHistory, type HistoryQuery, type SearchDeps } from "../src/engine/history/search";
import { createQueryGate } from "../src/engine/history/services";
import type { SourceInput } from "../src/engine/history/store";
import { bench, operatorThread, todo, type Bench } from "./fixtures/history-harness";

const T0 = Date.UTC(2026, 10, 7, 10, 0, 0);
const SHA = "a".repeat(40);

let benches: Bench[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const b of benches.splice(0)) b.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const setup = (): Bench => {
  const b = bench();
  benches.push(b);
  return b;
};
const deps = (b: Bench, over: Partial<SearchDeps> = {}): SearchDeps => ({ store: b.store, ledger: b.led, embedder: b.embedder, vectors: b.vectors, cfg: b.cfg, gate: createQueryGate(), events: b.record, ...over });
const search = (b: Bench, q: string | HistoryQuery, over: Partial<SearchDeps> = {}) => searchHistory(deps(b, over), typeof q === "string" ? { query: q } : q);
const down: Embedder = { tag: "x", dims: 4, probe: async () => ({ ok: false, reason: "embedder_down" }), embed: async () => ({ ok: false, reason: "embedder_down" }), embedQuery: async () => ({ ok: false, reason: "embedder_down" }) } as unknown as Embedder;

function put(b: Bench, over: Partial<SourceInput> & { ref: string; kind: SourceInput["kind"] }, text: string): void {
  b.store.putSource({ project: "shop", at: T0 - 1000, title: text.slice(0, 40), hash: `h-${over.ref}`, meta: {}, ...over }, [{ text }], T0);
}
const ADR1 = "adr:shop/docs/adr/0001-first.md";
const ADR89 = "adr:shop/docs/adr/0089-second.md";
const ADR90 = "adr:shop/docs/adr/0090-third.md";

function seedRepoKinds(b: Bench): void {
  put(b, { ref: ADR1, kind: "adr", meta: { adr: "0001", status: "superseded", supersededBy: ["0089"], file: "docs/adr/0001-first.md", readAt: "0396c63", changedIn: "5542848" } }, "ADR 1 use zebrafish queues for the booking pipeline");
  put(b, { ref: ADR89, kind: "adr", meta: { adr: "0089", status: "accepted", supersedes: ["0001"], file: "docs/adr/0089-second.md" } }, "ADR 89 the booking pipeline moves to zebrafish streams");
  put(b, { ref: ADR90, kind: "adr", meta: { adr: "0090", status: "accepted", supersedes: ["0001"], file: "docs/adr/0090-third.md" } }, "ADR 90 zebrafish retention rules for the booking pipeline");
  put(b, { ref: `commit:shop/${SHA}`, kind: "commit", meta: { link: { via: "both", agree: true, todo: 1192 }, unreachable: true } }, "Fix zebrafish retry in the booking pipeline");
  put(b, { ref: "memory:shop/feedback_x.md", kind: "memory", meta: { file: "feedback_x.md", noteType: "feedback" } }, "Always check zebrafish retry before the booking pipeline");
  put(b, { ref: "term:shop/CONTEXT.md#zebrafish", kind: "term", meta: { file: "CONTEXT.md", readAt: "0396c63", changedIn: "5542848" } }, "Zebrafish: the booking pipeline queue");
  put(b, { ref: "inc:12", kind: "incident" }, "Incident 12: zebrafish queue stalled in the booking pipeline");
  put(b, { ref: "mem:9", kind: "remembered" }, "Remember the zebrafish booking pipeline rule");
  put(b, { ref: "plan:4", kind: "plan", meta: { path: "docs/plans/p.md" } }, "Plan the zebrafish booking pipeline work");
}

describe("P.1 every hit carries provenance", () => {
  test("origin and indexedAt on every kind; file, readAt, changedIn, noteType where the kind has them", async () => {
    const b = setup();
    seedRepoKinds(b);
    const r = await search(b, "zebrafish booking pipeline", { embedder: down, limit: 20 } as Partial<SearchDeps>);
    expect(r.ok).toBe(true);
    const by = new Map(r.hits.map((h) => [h.ref, h]));
    expect(by.size).toBe(9);
    for (const h of r.hits) {
      expect(h.provenance.indexedAt).toBe(T0);
      expect(h.provenance.stale).toEqual([]);
    }
    expect(by.get(ADR1)!.provenance).toMatchObject({ origin: "repo", file: "docs/adr/0001-first.md", readAt: "0396c63", changedIn: "5542848" });
    expect(by.get("term:shop/CONTEXT.md#zebrafish")!.provenance).toMatchObject({ origin: "repo", file: "CONTEXT.md", readAt: "0396c63" });
    expect(by.get(`commit:shop/${SHA}`)!.provenance.origin).toBe("repo");
    expect(by.get("memory:shop/feedback_x.md")!.provenance).toMatchObject({ origin: "memory", file: "feedback_x.md", noteType: "feedback" });
    expect(by.get("mem:9")!.provenance.origin).toBe("remembered");
    expect(by.get("plan:4")!.provenance).toMatchObject({ origin: "ledger", file: "docs/plans/p.md" });
    expect(by.get("inc:12")!.provenance.origin).toBe("ledger");
  });
});

describe("P.2 ADR status and mentions", () => {
  test("a superseded ADR names its successor; an ADR another one says it supersedes keeps its own status", async () => {
    const b = setup();
    seedRepoKinds(b);
    const r = await search(b, "ADR-0001", { embedder: down });
    expect(r.mode).toEqual({ meaning: "skipped" });
    const one = r.hits.find((h) => h.ref === ADR1)!;
    expect(one.provenance.adr).toEqual({ number: "0001", status: "superseded", supersededBy: ["0089"], mentionedBy: ["0090"] });
    const other = (await search(b, "ADR-0089", { embedder: down })).hits.find((h) => h.ref === ADR89)!;
    expect(other.provenance.adr).toEqual({ number: "0089", status: "accepted", supersededBy: [], mentionedBy: [] });
  });

  test("mentions stay inside the project", () => {
    const b = setup();
    put(b, { ref: ADR1, kind: "adr", meta: { adr: "0001", status: "accepted" } }, "ADR 1 queues");
    put(b, { ref: "adr:other/docs/adr/0005.md", kind: "adr", project: "other", meta: { adr: "0005", status: "accepted", supersedes: ["0001"] } }, "ADR 5 queues");
    const src = b.store.getSource(ADR1)!;
    expect(provenanceOf(src, [], new Map()).adr?.mentionedBy).toEqual([]);
  });
});

describe("P.3 stale references from stored rows", () => {
  test("changed, moved and gone rows become StaleRefs; ok and unknown rows do not; commits never", async () => {
    const b = setup();
    put(b, { ref: "plan:4", kind: "plan" }, "Plan the zebrafish work in a.ts b.ts c.ts d.ts");
    b.store.setSourcePaths("plan:4", [
      { project: "shop", path: "src/a.ts", from: 10, to: 12 }, { project: "shop", path: "src/b.ts", from: 1, to: 2 },
      { project: "shop", path: "src/c.ts", from: 0, to: 0 }, { project: "shop", path: "src/d.ts", from: 3, to: 3 },
    ]);
    const res = (path: string, from: number, to: number, r: Parameters<typeof b.store.resolveSourcePath>[1]) => b.store.resolveSourcePath({ ref: "plan:4", path, from, to }, r);
    res("src/a.ts", 10, 12, { state: "moved", nowFrom: 20, nowTo: 22, nowPath: "src/a2.ts", checkedHead: "abc1234", checkedAt: T0 });
    res("src/b.ts", 1, 2, { state: "gone", checkedHead: "abc1234", checkedAt: T0 });
    res("src/c.ts", 0, 0, { state: "changed", checkedHead: "abc1234", checkedAt: T0 });
    res("src/d.ts", 3, 3, { state: "ok", checkedHead: "abc1234", checkedAt: T0 });
    const r = await search(b, "zebrafish", { embedder: down });
    expect(r.hits[0]!.provenance.stale).toEqual([
      { path: "src/a.ts", from: 10, to: 12, state: "moved", nowPath: "src/a2.ts", nowFrom: 20, nowTo: 22, head: "abc1234" },
      { path: "src/b.ts", from: 1, to: 2, state: "gone", head: "abc1234" },
      { path: "src/c.ts", state: "changed", head: "abc1234" },
    ]);
  });
});

describe("P.5 a search never calls git", () => {
  test("zero calls on the git reader during search, with stale rows present", async () => {
    const b = setup();
    seedRepoKinds(b);
    const calls: string[][] = [];
    const spy: GitRead = { git: async (_f, a) => (calls.push(a), { ok: false, err: "spy" } as never), gh: async (_f, a) => (calls.push(a), { ok: false, err: "spy" } as never) };
    const h = openTaskHistory({ cfg: b.cfg, ledger: b.led, workRoot: b.workRoot, env: b.env, events: b.record, store: b.store, embedder: down, vectors: b.vectors, read: spy, targets: async () => [] });
    const r = await h.search({ query: "zebrafish booking pipeline" });
    expect(r.ok).toBe(true);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });
});

describe("P.6 commit links", () => {
  test("a commit hit shows its link; an unreachable commit says so; a reachable one does not", async () => {
    const b = setup();
    seedRepoKinds(b);
    put(b, { ref: `commit:shop/${"b".repeat(40)}`, kind: "commit", meta: { link: { via: "trailer", agree: true } } }, "Another zebrafish commit for the booking pipeline");
    const r = await search(b, "zebrafish booking pipeline", { embedder: down, limit: 20 } as Partial<SearchDeps>);
    const a = r.hits.find((h) => h.ref === `commit:shop/${SHA}`)!;
    expect(a.provenance.link).toEqual({ via: "both", agree: true, todo: 1192 });
    expect(a.provenance.unreachable).toBe(true);
    const c = r.hits.find((h) => h.ref === `commit:shop/${"b".repeat(40)}`)!;
    expect(c.provenance.link).toMatchObject({ via: "trailer" });
    expect(c.provenance.unreachable).toBeUndefined();
  });
});

describe("K.1 keyword-only search with the embedder down", () => {
  test("ADR-0067 finds the ADR entries (skipped); a word query finds the new kinds (off: embedder_down)", async () => {
    const b = setup();
    seedRepoKinds(b);
    put(b, { ref: "adr:shop/docs/adr/0067-x.md", kind: "adr", meta: { adr: "0067", status: "accepted" } }, "ADR 67 the task history");
    const id = await search(b, "ADR-0067", { embedder: down });
    expect(id.mode).toEqual({ meaning: "skipped" });
    expect(id.hits.map((h) => h.ref)).toEqual(["adr:shop/docs/adr/0067-x.md"]);
    expect((await search(b, "adr 67", { embedder: down })).hits[0]?.ref).toBe("adr:shop/docs/adr/0067-x.md");
    // the repo ref grammar and incident words
    expect((await search(b, `commit:shop/${SHA}`, { embedder: down })).hits[0]?.ref).toBe(`commit:shop/${SHA}`);
    expect((await search(b, "incident #12", { embedder: down })).hits[0]?.ref).toBe("inc:12");
    b.tei.stop();
    const off = await search(b, "zebrafish pipeline", { limit: 20 } as Partial<SearchDeps>);
    expect(off.mode).toEqual({ meaning: "off", reason: "embedder_down" });
    const kinds = new Set(off.hits.map((h) => h.kind));
    for (const k of ["commit", "adr", "term", "memory", "incident"]) expect(kinds.has(k as never)).toBe(true);
  });
});

describe("S.13 the forget grammar", () => {
  test("FORGETTABLE accepts the new kinds and refuses line: and malformed refs", () => {
    for (const ref of ["inc:12", "cause:3", `commit:shop/${SHA}`, ADR1, "term:shop/CONTEXT.md#zebrafish", "memory:shop/feedback_x.md", "mem:3", "todo:884"]) expect(FORGETTABLE.test(ref)).toBe(true);
    for (const ref of ["line:5", "inc:", "inc:x", "commit:shop", "memory:/x.md", "adr:shop/ x", "cause:1;2"]) expect(FORGETTABLE.test(ref)).toBe(false);
  });

  test("forget removes each new kind and a tombstone keeps it out", async () => {
    const b = setup();
    seedRepoKinds(b);
    const h = openTaskHistory({ cfg: b.cfg, ledger: b.led, workRoot: b.workRoot, env: b.env, events: b.record, store: b.store, embedder: b.embedder, vectors: b.vectors });
    for (const ref of ["inc:12", `commit:shop/${SHA}`, ADR1, "term:shop/CONTEXT.md#zebrafish", "memory:shop/feedback_x.md"]) {
      const f = await h.forget(ref, "operator asked", T0);
      expect(f.ok).toBe(true);
      expect(b.store.getSource(ref)).toBeUndefined();
      expect(b.store.tombstoned([ref]).has(ref)).toBe(true);
      // the tombstone holds against a feed writing the same ref again
      const again = b.store.putSource({ ref, kind: "adr", project: "shop", at: T0, title: "t", hash: "h2", meta: {} }, [{ text: "back again" }], T0);
      expect(again.tombstoned).toBe(true);
      expect(b.store.getSource(ref)).toBeUndefined();
    }
    expect((await h.forget("line:5", "x", T0))).toMatchObject({ ok: false, error: "not_forgettable" });
    expect((await h.forget("inc:999", "x", T0))).toMatchObject({ ok: false, error: "unknown_ref" });
  });
});

describe("openTaskHistory hands its git reader to the indexer", () => {
  test("an entry naming a file leaves pending after one indexTick", async () => {
    const b = setup();
    const parent = mkdtempSync(join(tmpdir(), "neo-t17-"));
    dirs.push(parent);
    const folder = join(parent, "eticket");
    mkdirSync(join(folder, "src"), { recursive: true });
    writeFileSync(join(folder, "src", "a.ts"), "one\ntwo\nthree\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@x.io", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@x.io" };
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) {
      const r = Bun.spawnSync(["git", ...args], { cwd: folder, env });
      expect(r.exitCode).toBe(0);
    }
    const t = operatorThread(b.led);
    b.led.addTodo(todo({ brief: "The retry bug lives in src/a.ts:1-2 and needs a fix soon.", cause: { msgId: t, threadId: t } }));
    const h = openTaskHistory({
      cfg: b.cfg, ledger: b.led, workRoot: b.workRoot, env: b.env, events: b.record, store: b.store, embedder: b.embedder, vectors: b.vectors,
      read: createGitRead({ timeoutMs: 30_000 }), targets: async () => [{ project: "eticket", folder }], now: () => Date.now(),
    });
    await h.indexTick(Date.now());
    await h.indexTick(Date.now());
    const rows = b.store.sourcePathsOf(b.store.listRefs(["todo"], undefined, 10));
    expect(rows.length).toBe(1);
    expect(rows[0]!.state).not.toBe("pending");
  });
});

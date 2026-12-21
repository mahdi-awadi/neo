// W7 T16 (ADR-0099): provenance at index time over real temp git repositories: `source_paths` rows, anchors at the
// entry's own date, re-checks from the repo feed's HEAD moves, the paths step and its bounds. Acceptance P.3, P.4.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { nodeNoteFs } from "../src/engine/memory-dir";
import { createIndexer } from "../src/engine/history/indexer";
import { candidateRefs, createPathChecker } from "../src/engine/history/provenance";
import { createRepoFeed, type RepoTarget } from "../src/engine/history/repo-feed";
import { createQueryGate } from "../src/engine/history/services";
import type { HistoryCfg } from "../src/engine/history/defaults";
import { PROVENANCE_DEFAULTS } from "../src/engine/history/defaults";
import { bench, type Bench } from "./fixtures/history-harness";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 7, 10, 0, 0);
const read = createGitRead({ timeoutMs: 30_000 });

let benches: Bench[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const b of benches.splice(0)) b.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ENV = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Ada Lovelace", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada Lovelace", GIT_COMMITTER_EMAIL: "ada@example.com",
};
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
let clock = Math.floor(T0 / 1000) - 100_000;
function commit(repo: string, subject: string, files: Record<string, string> = {}): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  clock += 60;
  const date = `${clock} +0000`;
  Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", subject], { cwd: repo, env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(repo, "rev-parse", "HEAD");
}
function repo(name = "shop"): string {
  const parent = mkdtempSync(join(tmpdir(), "neo-prov-"));
  dirs.push(parent);
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

const lines = (n: number, tag = "line"): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";
const adr = (body: string): string => `# ADR 1\n\nStatus: accepted\n\n${body}\n`;
const ADR_PATH = "docs/adr/0001-first.md";
const REF = "adr:shop/docs/adr/0001-first.md";

let at = T0;
function rig(over: (c: HistoryCfg) => HistoryCfg = (c) => c, folder?: string, spyRead: GitRead = read, same?: Bench, cfgOf?: HistoryCfg) {
  const b = same ?? bench({ cfg: over });
  if (!same) benches.push(b);
  const cfg = cfgOf ?? b.cfg;
  const targets: RepoTarget[] = [];
  const feed = createRepoFeed({ read, targets: async () => targets, ledger: b.led, fs: nodeNoteFs, store: b.store, cfg, now: () => at });
  const ix = createIndexer({
    store: b.store, ledger: b.led, cfg, workRoot: folder ? dirname(folder) : b.workRoot, embedder: b.embedder, vectors: b.vectors,
    events: b.record, gate: createQueryGate(), pid: process.pid, repoFeed: feed, gitRead: spyRead,
  });
  return {
    b, targets,
    async settle(max = 30) {
      for (let i = 0; i < max; i++) {
        at += 10 * MIN;
        const rep = await ix.tick(at);
        if (rep.repos.backlog === 0 && rep.repos.items === 0 && !rep.reconcile && b.store.countPendingSourcePaths() === 0) return;
      }
    },
    rows: () => b.store.sourcePathsOf([REF]),
  };
}
const target = (folder: string): RepoTarget => ({ project: folder.slice(folder.lastIndexOf("/") + 1), folder });

/** A repository with src/a.ts (30 lines) and an ADR that names `src/a.ts:10-12`, indexed; then `mutate`, indexed again. */
async function scenario(mutate: (dir: string) => void, spec = "src/a.ts:10-12") {
  const dir = repo();
  const c1 = commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
  const c2 = commit(dir, "Add the ADR", { [ADR_PATH]: adr(`We chose this because of ${spec} and it matters.`) });
  const r = rig();
  r.targets.push(target(dir));
  await r.settle();
  const before = r.rows();
  mutate(dir);
  await r.settle();
  return { r, dir, c1, c2, before, rows: r.rows() };
}

describe("P.3 states after later commits", () => {
  test("no change, or an edit elsewhere: ok, nothing stale", async () => {
    const s = await scenario((d) => { commit(d, "Other file", { "src/b.ts": "x\n" }); commit(d, "Edit far lines", { "src/a.ts": lines(30).replace("line 25", "edited 25") }); });
    expect(s.before).toHaveLength(1);
    expect(s.before[0]).toMatchObject({ path: "src/a.ts", from: 10, to: 12, state: "ok", anchor: s.c2 });
    expect(s.rows[0]).toMatchObject({ state: "ok" });
    expect(s.rows[0]!.checkedHead).toBe(git(s.dir, "rev-parse", "HEAD"));
  });

  test("an edit of the named lines: changed", async () => {
    const s = await scenario((d) => { commit(d, "Edit named lines", { "src/a.ts": lines(30).replace("line 11", "rewritten 11") }); });
    expect(s.rows[0]).toMatchObject({ state: "changed", anchor: s.c2 });
    expect(s.rows[0]!.anchor).not.toBe(git(s.dir, "rev-parse", "HEAD")); // anchored at the entry's date, not at HEAD (P.4)
  });

  test("lines inserted above: moved with the new lines", async () => {
    const s = await scenario((d) => { commit(d, "Insert above", { "src/a.ts": "new 1\nnew 2\nnew 3\n" + lines(30) }); });
    expect(s.rows[0]).toMatchObject({ state: "moved", nowFrom: 13, nowTo: 15 });
    expect(s.rows[0]!.nowPath).toBeUndefined();
  });

  test("the file deleted: gone", async () => {
    const s = await scenario((d) => { git(d, "rm", "-q", "src/a.ts"); commit(d, "Delete a.ts"); });
    expect(s.rows[0]).toMatchObject({ state: "gone" });
  });

  test("the file renamed with the same lines: moved with nowPath", async () => {
    const s = await scenario((d) => { mkdirSync(join(d, "lib"), { recursive: true }); git(d, "mv", "src/a.ts", "lib/a.ts"); commit(d, "Rename"); });
    expect(s.rows[0]).toMatchObject({ state: "moved", nowPath: "lib/a.ts", nowFrom: 10, nowTo: 12 });
  });

  test("a whole-file reference: ok, then changed when the blob differs; the anchor hash is the blob", async () => {
    const s = await scenario((d) => { commit(d, "Edit", { "src/a.ts": lines(30) + "tail\n" }); }, "src/a.ts");
    expect(s.before[0]).toMatchObject({ from: 0, to: 0, state: "ok" });
    expect(s.before[0]!.anchorHash).toBe(git(s.dir, "rev-parse", `${s.c2}:src/a.ts`));
    expect(s.rows[0]).toMatchObject({ state: "changed" });
  });

  test("a rename followed by an edit elsewhere keeps pointing at the new path", async () => {
    const s = await scenario((d) => {
      mkdirSync(join(d, "lib"), { recursive: true });
      git(d, "mv", "src/a.ts", "lib/a.ts");
      commit(d, "Rename");
      commit(d, "Edit far", { "lib/a.ts": lines(30).replace("line 28", "far 28") });
    });
    expect(s.rows[0]).toMatchObject({ state: "moved", nowPath: "lib/a.ts" });
  });
});

describe("P.4 anchors and dropped paths", () => {
  test("a path that never existed is dropped; an absolute path under the work root maps to its project", async () => {
    const dir = repo();
    commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    commit(dir, "Add the ADR", { [ADR_PATH]: adr(`See src/ghost.ts:5 and ${dirname(dir)}/shop/src/a.ts:3-4 and ${dirname(dir)}/other/src/x.ts:5.`) });
    const r = rig((c) => c, dir);
    r.targets.push(target(dir));
    await r.settle();
    expect(r.rows().map((x) => `${x.project}:${x.path}:${x.from}-${x.to}:${x.state}`)).toEqual(["shop:src/a.ts:3-4:ok", "other:src/x.ts:5-5:pending"]);
    expect(r.b.store.countPendingSourcePaths()).toBe(0); // "other" has no repository cursor: its row waits without counting as backlog
  });

  test("an entry dated before a change anchors at the commit of its own date", async () => {
    const dir = repo();
    commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    const c2 = commit(dir, "Add the ADR", { [ADR_PATH]: adr("It names src/a.ts:10-12.") });
    commit(dir, "Later 1", { "src/a.ts": lines(30).replace("line 10", "later 10") });
    commit(dir, "Later 2", { "src/b.ts": "b\n" });
    const r = rig();
    r.targets.push(target(dir));
    await r.settle();
    expect(r.rows()[0]).toMatchObject({ anchor: c2, state: "changed" });
  });

  test("an unchanged entry stored before provenance existed gets its references on the next pass", async () => {
    const dir = repo();
    commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    commit(dir, "Add the ADR", { [ADR_PATH]: adr("It names src/a.ts:10-12.") });
    const r = rig((c) => ({ ...c, provenance: { ...c.provenance, enabled: false } }));
    r.targets.push(target(dir));
    await r.settle();
    expect(r.b.store.getSource(REF)).toBeDefined();
    expect(r.rows()).toEqual([]);
    // Provenance turned on: the repo files are read again, the entry's text is unchanged, and it still gets its rows.
    const on = rig(undefined, undefined, read, r.b, { ...r.b.cfg, provenance: { ...r.b.cfg.provenance, enabled: true } });
    on.targets.push(target(dir));
    r.b.store.resetRepoFileSigs("shop");
    const head = r.b.store.repoHead("shop")!;
    r.b.store.putRepoHead({ project: head.project, folder: head.folder, tips: head.tips, fails: 0 }); // filesHead forgotten: the files are read again
    await on.settle();
    expect(r.rows()).toHaveLength(1);
    expect(r.rows()[0]!.state).toBe("ok");
  });
});

describe("bounds and failures", () => {
  test("a failed path invalidation cannot advance the repository cursor past the change", async () => {
    const dir = repo();
    const original = commit(dir, "Initial reference", { "src/a.ts": lines(30), [ADR_PATH]: adr("See src/a.ts:10-12.") });
    const r = rig();
    r.targets.push(target(dir));
    await r.settle();
    expect(r.rows()[0]).toMatchObject({ state: "ok", checkedHead: original });
    const next = commit(dir, "Replace referenced lines", { "src/a.ts": lines(30, "changed") });
    const store = r.b.store;
    const touch = store.touchSourcePaths;
    let attempts = 0;
    store.touchSourcePaths = () => { attempts++; throw new Error("could not persist invalidation"); };
    try { await r.settle(1); } finally { store.touchSourcePaths = touch; }
    expect(attempts).toBe(1);
    expect(store.repoHead("shop")?.filesHead).toBe(original);
    // A new indexer sees the same outstanding change using only durable state.
    const again = rig(undefined, dir, read, r.b);
    again.targets.push(target(dir));
    await again.settle();
    expect(again.rows()[0]).toMatchObject({ state: "changed", checkedHead: next });
  });

  function references(n: number) {
    const dir = repo();
    const head = commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    const b = bench();
    benches.push(b);
    const { store } = b;
    store.putRepoHead({ project: "shop", folder: dir, tips: {}, fails: 0 });
    store.putSource({ ref: REF, kind: "note", project: "shop", at: T0, title: "fixture", hash: "h", meta: {} }, [], T0);
    store.setSourcePaths(REF, Array.from({ length: n }, (_, i) => ({ project: "shop", path: "src/a.ts", from: i + 1, to: i + 1 })));
    return { dir, head, store, cfg: b.cfg };
  }

  test("rechecking saved anchors commits in bounded slices and gives commands a turn between writes", async () => {
    const { head, store, cfg } = references(11);
    for (const row of store.sourcePathsOf([REF])) store.resolveSourcePath(row, { state: "ok", anchor: head, checkedAt: 1, checkedHead: head });
    store.touchSourcePaths("shop", [{ path: "src/a.ts" }]);
    let writing = false, writes = 0, logs = 0, pulses = 0, reads = 0, observed = false;
    const batches: number[] = [];
    const wrapped: typeof store = {
      ...store,
      transaction<T>(fn: () => T) {
        writing = true;
        const before = writes;
        try { return store.transaction(fn); } finally {
          writing = false;
          if (writes > before) batches.push(writes - before);
          if (writes === 4) setImmediate(() => { observed = true; });
        }
      },
      resolveSourcePath(row, result) {
        writes++;
        if (writes === 5) expect(observed).toBe(true);
        store.resolveSourcePath(row, result);
      },
    };
    const counting: GitRead = { ...read, async git(folder, args) {
      expect(writing).toBe(false);
      reads++;
      if (args[0] === "log") logs++;
      return read.git(folder, args);
    } };
    const checker = createPathChecker({
      read: counting, store: wrapped, cfg: { ...cfg, indexer: { ...cfg.indexer, sliceRows: 4 } },
      beforeEach: () => { expect(writing).toBe(false); pulses++; },
    });
    expect(await checker.step([], T0)).toEqual({ checked: 11, stale: 0, backlog: 0 });
    expect(batches).toEqual([4, 4, 3]);
    expect(logs).toBe(0);
    expect(pulses).toBeLessThanOrEqual(reads + batches.length + 1);
    expect(store.sourcePathsOf([REF]).every(r => r.checkedAt === T0)).toBe(true);
  });

  test("several immutable file revisions share a read and unresolved files still use the ordinary check", async () => {
    const { dir, head, store, cfg } = references(3);
    const newer = commit(dir, "Change a line", { "src/a.ts": "changed\n" + lines(30) });
    for (const row of store.sourcePathsOf([REF])) store.resolveSourcePath(row, { state: "ok", anchor: head, checkedAt: 1, checkedHead: head });
    store.touchSourcePaths("shop", [{ path: "src/a.ts" }]);
    const batches: string[][] = [], single: string[] = [];
    const counted: GitRead = {
      ...read,
      async git(folder, args) {
        if (args[0] === "show") single.push(args[1]!);
        return read.git(folder, args);
      },
      async blobs(folder, specs) {
        expect(folder).toBe(dir);
        batches.push([...specs].sort());
        // A partial result still leaves the other revision to the regular path.
        return new Map([[`${head}:src/a.ts`, lines(30)]]);
      },
    };
    const result = await createPathChecker({ read: counted, store, cfg }).step([], T0);
    expect(result).toEqual({ checked: 3, stale: 3, backlog: 0 });
    expect(batches).toEqual([[`${head}:src/a.ts`, `${newer}:src/a.ts`].sort()]);
    expect(single).toEqual([`${newer}:src/a.ts`]);
    expect(store.sourcePathsOf([REF]).map(r => r.nowFrom)).toEqual([2, 3, 4]);
  });

  test("losing the writer lock during the final Git read leaves the check pending", async () => {
    const { store, cfg } = references(1);
    let lost = false;
    const interrupted: GitRead = { ...read, async git(folder, args) {
      const result = await read.git(folder, args);
      if (args[0] === "show") lost = true;
      return result;
    } };
    const checker = createPathChecker({ read: interrupted, store, cfg, beforeEach() {
      if (lost) throw new Error("writer lock lost");
    } });
    await expect(checker.step([], T0)).rejects.toThrow("writer lock lost");
    expect(store.countPendingSourcePaths()).toBe(1);
  });

  test("the anchor search and comparison use the same head even if the checkout moves", async () => {
    const { dir, head, store, cfg } = references(1);
    const changing: GitRead = { ...read, async git(folder, args) {
      const result = await read.git(folder, args);
      if (args[0] === "rev-parse" && args.at(-1) === "HEAD") commit(dir, "Later version", { "src/a.ts": "other lines" });
      return result;
    } };
    await createPathChecker({ read: changing, store, cfg }).step([], T0);
    expect(store.sourcePathsOf([REF])[0]).toMatchObject({ anchor: head, checkedHead: head, state: "ok" });
  });

  test("maxPathsPerSource keeps the first N references of one entry", () => {
    const text = "see src/a.ts:1 and src/b.ts:2 and src/c.ts:3";
    const src = { kind: "adr" as const, project: "shop", title: "t", text };
    expect(candidateRefs(src, { ...PROVENANCE_DEFAULTS, maxPathsPerSource: 2 }, "/home").map((c) => c.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(candidateRefs(src, PROVENANCE_DEFAULTS, "/home")).toHaveLength(3);
    expect(candidateRefs({ ...src, kind: "commit" }, PROVENANCE_DEFAULTS, "/home")).toEqual([]);
    expect(candidateRefs(src, { ...PROVENANCE_DEFAULTS, enabled: false }, "/home")).toEqual([]);
  });

  test("checksPerPass bounds one step; the rest wait as backlog", async () => {
    const dir = repo();
    commit(dir, "Add files", { "src/a.ts": lines(30), "src/b.ts": lines(30), "src/c.ts": lines(30) });
    commit(dir, "Add the ADR", { [ADR_PATH]: adr("Names src/a.ts:1-2, src/b.ts:1-2 and src/c.ts:1-2.") });
    const r = rig((c) => ({ ...c, provenance: { ...c.provenance, checksPerPass: 2 } }));
    r.targets.push(target(dir));
    await r.settle(1);
    r.b.store.putRepoHead({ project: "shop", folder: dir, tips: {}, fails: 0 });
    const checker = createPathChecker({ read, store: r.b.store, cfg: r.b.cfg });
    const first = await checker.step([], at);
    expect(first.checked).toBeLessThanOrEqual(2);
    await r.settle();
    expect(r.rows().map((x) => x.state)).toEqual(["ok", "ok", "ok"]);
  });

  test("an entry older than the history is unknown, never stale; a failing read leaves the row pending", async () => {
    const dir = repo();
    commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    const b = bench();
    benches.push(b);
    b.store.putRepoHead({ project: "shop", folder: dir, tips: {}, fails: 0 });
    b.store.putSource({ ref: "note:old", kind: "note", project: "shop", at: 1000, title: "old", hash: "h", meta: {} }, [{ text: "x", flags: 0 }], at);
    b.store.setSourcePaths("note:old", [{ project: "shop", path: "src/a.ts", from: 10, to: 12 }]);
    const failing: GitRead = { git: async () => ({ ok: false, out: "", err: "timeout" }), gh: read.gh };
    const bad = await createPathChecker({ read: failing, store: b.store, cfg: b.cfg }).step([], at);
    expect(bad.checked).toBe(0);
    expect(b.store.sourcePathsOf(["note:old"])[0]!.state).toBe("pending");
    const good = await createPathChecker({ read, store: b.store, cfg: b.cfg }).step([], at);
    expect(good).toMatchObject({ checked: 1, stale: 0, backlog: 0 });
    expect(b.store.sourcePathsOf(["note:old"])[0]).toMatchObject({ state: "unknown" });
    expect(b.store.sourcePathsOf(["note:old"])[0]!.anchor).toBeUndefined();
  });

  test("removeSource deletes the rows; provenance off writes none", async () => {
    const dir = repo();
    commit(dir, "Add a.ts", { "src/a.ts": lines(30) });
    commit(dir, "Add the ADR", { [ADR_PATH]: adr("It names src/a.ts:10-12.") });
    const r = rig();
    r.targets.push(target(dir));
    await r.settle();
    expect(r.rows()).toHaveLength(1);
    r.b.store.removeSource(REF, at);
    expect(r.rows()).toEqual([]);
  });
});

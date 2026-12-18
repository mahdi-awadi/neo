// W7 T15 (ADR-0099): the repo feed over real temp git repositories, the indexer's repo step, the weekly repo check,
// `repoTargets()` and the runtime wiring. Acceptance: S.6 (commits), S.7 (links), S.8 (unreachable), S.9 and S.14
// (ADRs at HEAD), S.10 (terms), S.11 (notes), S.12 (targets, failures, deleted repository).
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitRead } from "../src/engine/git-read";
import { safeFtsQuery } from "../src/engine/fts-query";
import { nodeNoteFs } from "../src/engine/memory-dir";
import { repoTargets } from "../src/engine/producers/scan";
import { findSecret } from "../src/engine/secret-patterns";
import { backlogDrains, startTaskHistory } from "../src/engine/history/runtime";
import { createIndexer, emptyIndexReport, type IndexReport } from "../src/engine/history/indexer";
import { normalize } from "../src/engine/history/normalize";
import { parseTerms } from "../src/engine/history/repo-parse";
import { commitLink, createRepoFeed, type RepoTarget } from "../src/engine/history/repo-feed";
import { createQueryGate } from "../src/engine/history/services";
import type { HistoryCfg } from "../src/engine/history/defaults";
import { bench, order, type Bench } from "./fixtures/history-harness";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 7, 10, 0, 0);
const read = createGitRead({ timeoutMs: 30_000 });

let benches: Bench[] = [];
let dirs: string[] = [];
afterEach(() => {
  for (const b of benches.splice(0)) b.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), `neo-repofeed-${prefix}-`));
  dirs.push(d);
  return d;
};
function setup(over: (c: HistoryCfg) => HistoryCfg = (c) => c): Bench {
  const b = bench({ cfg: over });
  benches.push(b);
  return b;
}

// ---- git helpers ----------------------------------------------------------------------------------------------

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
function commit(repo: string, subject: string, files: Record<string, string> = {}, ...paragraphs: string[]): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  clock += 60;
  const date = `${clock} +0000`;
  const msg = paragraphs.flatMap((p) => ["-m", p]);
  Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", subject, ...msg], { cwd: repo, env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(repo, "rev-parse", "HEAD");
}
function repo(name = "shop"): string {
  const dir = join(tmp("repo"), name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

// ---- the bench ------------------------------------------------------------------------------------------------

interface Rig {
  b: Bench;
  targets: RepoTarget[];
  tick(n?: number): Promise<IndexReport>;
  /** Passes until the repo step leaves nothing waiting. */
  settle(max?: number): Promise<IndexReport[]>;
}
let at = T0;
// Each tick advances ten minutes. Leave idle ticks between weekly-check
// simulations so settle() can observe an empty queue without a new reconcile.
const simulatedWeeklyCron = "0 * * * *";
function rig(b: Bench, targets: RepoTarget[], over: { now?: () => number; excludeBranchPrefix?: string } = {}): Rig {
  const r: Rig = {
    b, targets,
    async tick() {
      at += 10 * MIN;
      return ix.tick(at);
    },
    async settle(max = 30) {
      const out: IndexReport[] = [];
      for (let i = 0; i < max; i++) {
        const rep = await r.tick();
        out.push(rep);
        if (rep.repos.backlog === 0 && rep.repos.items === 0 && !rep.reconcile) break;
      }
      return out;
    },
  };
  const feed = createRepoFeed({ read, targets: async () => r.targets, ledger: b.led, fs: nodeNoteFs, store: b.store, cfg: b.cfg, now: over.now ?? (() => at), ...(over.excludeBranchPrefix ? { excludeBranchPrefix: over.excludeBranchPrefix } : {}) });
  const ix = createIndexer({
    store: b.store, ledger: b.led, cfg: b.cfg, workRoot: b.workRoot, embedder: b.embedder, vectors: b.vectors,
    events: b.record, gate: createQueryGate(), pid: process.pid, repoFeed: feed,
  });
  return r;
}
const target = (folder: string, memoryDir?: string): RepoTarget => ({ project: folder.slice(folder.lastIndexOf("/") + 1), folder, ...(memoryDir ? { memoryDir } : {}) });
const found = (b: Bench, q: string) => b.store.searchWords({ body: safeFtsQuery(normalize(q), { mode: "any" }) }, {}, 50).map((h) => h.ref);
const chunkText = (b: Bench, ref: string) => b.store.chunksOf(ref).map((c) => c.text).join("\n");

// ---- S.6 commits ----------------------------------------------------------------------------------------------

describe("S.6 commits", () => {
  test("one entry per non-merge commit, never more than itemsPerPass items a pass, no e-mail, committer time", async () => {
    const b = setup((c) => ({ ...c, repos: { ...c.repos, itemsPerPass: 2 } }));
    const dir = repo();
    const c1 = commit(dir, "Add the cart", { "src/cart.ts": "export const cart = 1;\n" }, "The cart holds seats until checkout, then frees them.");
    const c2 = commit(dir, "Free seats on cancel", { "src/seats.ts": "export const seats = 1;\n" });
    git(dir, "checkout", "-q", "-b", "feature", c1);
    const f1 = commit(dir, "Feature: discount codes", { "src/discount.ts": "export const d = 1;\n" });
    const f2 = commit(dir, "Feature: stackable discounts", { "src/discount2.ts": "export const d = 2;\n" });
    git(dir, "checkout", "-q", "main");
    Bun.spawnSync(["git", "merge", "-q", "--no-ff", "-m", "Merge feature into main", "feature"], { cwd: dir, env: ENV });
    const r = rig(b, [target(dir)]);
    const reports = await r.settle();
    for (const rep of reports) expect(rep.repos.items).toBeLessThanOrEqual(2);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    const refs = b.store.listRefs(["commit"], undefined, 100);
    expect(refs.sort()).toEqual([c1, c2, f1, f2].map((s) => `commit:shop/${s}`).sort());
    const text = chunkText(b, `commit:shop/${c1}`);
    expect(text).toContain("Add the cart");
    expect(text).toContain("The cart holds seats");
    expect(text).toContain(c1);
    expect(text).toContain("Ada Lovelace");
    expect(text).toContain("src/cart.ts");
    for (const ref of refs) expect(chunkText(b, ref)).not.toContain("example.com");
    expect(b.store.getSource(`commit:shop/${c1}`)?.at).toBe(Number(git(dir, "log", "-1", "--format=%ct", c1)) * 1000);
    expect(b.store.getSource(`commit:shop/${c1}`)?.project).toBe("shop");
    expect(found(b, "discount")).toContain(`commit:shop/${f1}`);
    expect(b.store.repoWalkCount("shop")).toBe(0);
  });

  test("merge commits are indexed when history.repos.merges is true", async () => {
    const b = setup((c) => ({ ...c, repos: { ...c.repos, merges: true } }));
    const dir = repo();
    commit(dir, "Base commit for the merge test", { "a.txt": "a\n" });
    git(dir, "checkout", "-q", "-b", "side");
    commit(dir, "Side work on a branch", { "b.txt": "b\n" });
    git(dir, "checkout", "-q", "main");
    commit(dir, "Main work after the branch", { "c.txt": "c\n" });
    Bun.spawnSync(["git", "merge", "-q", "--no-ff", "-m", "Merge side into main", "side"], { cwd: dir, env: ENV });
    const r = rig(b, [target(dir)]);
    await r.settle();
    expect(b.store.listRefs(["commit"], undefined, 100)).toHaveLength(4);
  });

  test("a second pass with nothing new does no work; a new commit is picked up at the next scan", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "First commit of the repo", { "a.txt": "a\n" });
    const r = rig(b, [target(dir)]);
    await r.settle();
    const again = await r.tick();
    expect(again.repos.items).toBe(0);
    const c2 = commit(dir, "Second commit arrives later", { "b.txt": "b\n" });
    const next = await r.tick();
    expect(next.repos.items).toBe(1);
    expect(b.store.getSource(`commit:shop/${c2}`)).toBeDefined();
  });
});

// ---- S.7 links ------------------------------------------------------------------------------------------------

describe("S.7 commit links", () => {
  const trailers = (todo: number) => `Neo-Trace: m4f2\nNeo-Todo: ${todo}\nNeo-Plan: none`;
  const row = (folder: string, sha: string, orderId: string, todoId?: number) => ({ folder, sha, orderId, ...(todoId !== undefined ? { todoId } : {}), committedAt: 600, at: 600 });

  test("trailer, run, both-agree and both-disagree; a row inserted after indexing relinks without new chunks", async () => {
    const b = setup();
    const dir = repo();
    const a = commit(dir, "Trailer only commit", { "a.txt": "a\n" }, "Body of the trailer commit.", trailers(12));
    const run = commit(dir, "Run row only commit", { "b.txt": "b\n" });
    const both = commit(dir, "Trailer and row agree", { "c.txt": "c\n" }, "Body text for agreeing.", trailers(12));
    const clash = commit(dir, "Trailer and row clash", { "d.txt": "d\n" }, "Body text for clashing.", trailers(12));
    const late = commit(dir, "Row arrives after indexing", { "e.txt": "e\n" });
    for (const id of ["o1", "o2", "o3", "o4"]) b.led.recordOrder(order({ id, folder: dir }));
    b.led.recordRunCommits([row(dir, run, "o1", 7), row(dir, both, "o2", 12), row(dir, clash, "o3", 99)]);
    const r = rig(b, [target(dir)]);
    await r.settle();
    const meta = (sha: string) => b.store.getSource(`commit:shop/${sha}`)!.meta;
    expect(meta(a).link).toEqual({ via: "trailer", agree: true, thread: parseInt("4f2", 36), todo: 12, plan: null });
    expect(meta(a)).toMatchObject({ todo: 12, thread: parseInt("4f2", 36) });
    expect(meta(run).link).toMatchObject({ via: "run", agree: true, todo: 7, order: "o1" });
    expect(meta(both).link).toMatchObject({ via: "both", agree: true, todo: 12 });
    expect(meta(clash).link).toMatchObject({ via: "both", agree: false, todo: 99 });
    expect(meta(late).link).toBeUndefined();
    expect(b.store.refsByMeta("todo", 12, 10)).toContain(`commit:shop/${a}`);

    const before = b.store.chunksOf(`commit:shop/${late}`);
    const embeds = b.embedCalls();
    b.led.recordRunCommits([row(dir, late, "o4", 5)]);
    await r.tick();
    expect(meta(late).link).toMatchObject({ via: "run", agree: true, todo: 5 });
    expect(b.store.chunksOf(`commit:shop/${late}`).map((c) => [c.id, c.textHash])).toEqual(before.map((c) => [c.id, c.textHash]));
    expect(b.embedCalls()).toBe(embeds);
  });

  test("commitLink: partial trailers are no link; a full set with a matching 8-hex order agrees", () => {
    const none = { trace: [], todo: [], order: [], plan: [] };
    expect(commitLink({ ...none, trace: ["m4f2"] }, [])).toEqual({});
    const rows = [{ folder: "/x", sha: "s", orderId: "abcdef0123456789", committedAt: 1, at: 1 }];
    const t = { trace: ["m4f2"], todo: [], order: ["abcdef01"], plan: ["none"] };
    expect(commitLink(t, rows).link).toMatchObject({ via: "both", agree: true, order: "abcdef0123456789" });
    expect(commitLink(t, []).link).toMatchObject({ via: "trailer", order: "abcdef01" });
    expect(commitLink({ ...t, order: ["11111111"] }, rows).link).toMatchObject({ via: "both", agree: false });
  });
});

describe("customer lane branches stay out of the history (firewall)", () => {
  test("a commit only on customer/<key> is never indexed; one on main and on customer/<key> is indexed once from main", async () => {
    const b = setup();
    const dir = repo();
    const base = commit(dir, "Base commit of the shop", { "a.txt": "a\n" });
    git(dir, "checkout", "-q", "-b", "customer/abc123", base);
    const secret = commit(dir, "Zebrafish customer complaint ticket", { "cust-file.txt": "x\n" });
    git(dir, "checkout", "-q", "main");
    const shared = commit(dir, "Shared fix on main", { "b.txt": "b\n" });
    git(dir, "branch", "-f", "customer/def456", shared);
    const r = rig(b, [target(dir)], { excludeBranchPrefix: "customer/" });
    await r.settle();
    const refs = b.store.listRefs(["commit"], undefined, 100);
    expect(refs.sort()).toEqual([base, shared].map((s) => `commit:shop/${s}`).sort());
    expect(refs).not.toContain(`commit:shop/${secret}`);
    expect(found(b, "zebrafish")).toEqual([]);
  });

  test("the weekly full list leaves them out too", async () => {
    const b = setup();
    const dir = repo();
    const base = commit(dir, "Base commit of the shop", { "a.txt": "a\n" });
    git(dir, "checkout", "-q", "-b", "customer/abc123", base);
    commit(dir, "Zebrafish customer complaint ticket", { "cust-file.txt": "x\n" });
    git(dir, "checkout", "-q", "main");
    const r = rig(b, [target(dir)], { excludeBranchPrefix: "customer/" });
    await r.settle();
    for (let i = 0; i < 3; i++) at += 8 * 24 * 60 * MIN, await r.settle();
    expect(b.store.listRefs(["commit"], undefined, 100)).toEqual([`commit:shop/${base}`]);
  });
});

// ---- S.8 unreachable ------------------------------------------------------------------------------------------

describe("S.8 commits no branch reaches", () => {
  test("dropped commits are archived and marked unreachable, stay searchable, and are restored when a branch reaches them again", async () => {
    const b = setup();
    const dir = repo();
    const c1 = commit(dir, "Keep this commit", { "a.txt": "a\n" });
    const c2 = commit(dir, "Zebra commit to drop", { "b.txt": "b\n" });
    const c3 = commit(dir, "Giraffe commit to drop", { "c.txt": "c\n" });
    const r = rig(b, [target(dir)]);
    await r.settle();
    git(dir, "update-ref", "refs/heads/main", c1);
    await r.tick();
    for (const sha of [c2, c3]) {
      const s = b.store.getSource(`commit:shop/${sha}`)!;
      expect(s.goneAt).toBeDefined();
      expect(s.meta.unreachable).toBe(true);
    }
    expect(b.store.getSource(`commit:shop/${c1}`)?.goneAt).toBeUndefined();
    expect(found(b, "zebra")).toContain(`commit:shop/${c2}`);
    git(dir, "update-ref", "refs/heads/main", c3);
    await r.settle();
    for (const sha of [c2, c3]) {
      const s = b.store.getSource(`commit:shop/${sha}`)!;
      expect(s.goneAt).toBeUndefined();
      expect(s.meta.unreachable).toBeUndefined();
    }
  });

  test("the weekly check archives what the full list no longer reaches and walks what is missing", async () => {
    const b = setup((c) => ({ ...c, reconcileCron: simulatedWeeklyCron }));
    const dir = repo();
    const c1 = commit(dir, "Weekly keep commit", { "a.txt": "a\n" });
    const c2 = commit(dir, "Weekly lost commit", { "b.txt": "b\n" });
    const r = rig(b, [target(dir)]);
    await r.settle();
    // The index lost c1, and a branch moved without the normal step noticing (its tips are already current).
    b.store.removeSource(`commit:shop/${c1}`, at);
    git(dir, "update-ref", "refs/heads/main", c1);
    b.store.putRepoHead({ ...b.store.repoHead("shop")!, tips: { "refs/heads/main": c1 } });
    for (let i = 0; i < 12 && b.store.getSource(`commit:shop/${c2}`)?.goneAt === undefined; i++) await r.tick();
    expect(b.store.getSource(`commit:shop/${c2}`)).toMatchObject({ goneAt: expect.any(Number), meta: { unreachable: true } });
    await r.settle();
    expect(b.store.getSource(`commit:shop/${c1}`)).toBeDefined(); // walked again
  }, 30_000);
});

// ---- S.9 / S.14 ADRs ------------------------------------------------------------------------------------------

describe("S.9 and S.14 ADRs at HEAD", () => {
  const adr = (n: string, status: string, body = "The decision text lives here.") => `# ADR ${n}\n\nStatus: ${status}\n\n${body}\n`;

  test("read at HEAD with status, number and provenance; an uncommitted edit is not indexed, its commit is; one blob change re-indexes one file", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Add ADRs", {
      "docs/adr/0001-first.md": adr("1", "accepted", "We use SQLite for the ledger."),
      "docs/adr/0002-second.md": adr("2", "superseded by ADR-0003", "Old way of queueing."),
      "docs/adr/0001-twin.md": adr("1 twin", "proposed", "Another ADR with the same number."),
      "src/readme.md": "# not an ADR\n",
    });
    const head = git(dir, "rev-parse", "HEAD");
    const r = rig(b, [target(dir)]);
    await r.settle();
    const first = b.store.getSource("adr:shop/docs/adr/0001-first.md")!;
    expect(first.kind).toBe("adr");
    expect(first.meta).toMatchObject({ adr: "0001", status: "accepted", file: "docs/adr/0001-first.md", readAt: head, changedIn: head });
    expect(first.title).toBe("ADR 1");
    expect(b.store.getSource("adr:shop/docs/adr/0002-second.md")?.meta).toMatchObject({ status: "superseded", supersededBy: ["0003"] });
    expect(b.store.getSource("adr:shop/docs/adr/0001-twin.md")?.meta.adr).toBe("0001"); // two files, one number, two entries
    expect(b.store.refsByMeta("adr", "0001", 10)).toHaveLength(2);
    expect(b.store.getSource("adr:shop/src/readme.md")).toBeUndefined();

    // S.14: the working tree edit is not read.
    writeFileSync(join(dir, "docs/adr/0001-first.md"), adr("1", "accepted", "UNCOMMITTEDWORD edit in the working tree."));
    await r.tick();
    expect(chunkText(b, "adr:shop/docs/adr/0001-first.md")).not.toContain("UNCOMMITTEDWORD");
    commit(dir, "Edit ADR 1", {});
    const edited = await r.tick();
    expect(chunkText(b, "adr:shop/docs/adr/0001-first.md")).toContain("UNCOMMITTEDWORD");
    expect(edited.sources.indexed).toBe(2); // the edited ADR and the commit that edited it
    expect(b.store.getSource("adr:shop/docs/adr/0002-second.md")!.indexedAt).toBeLessThan(b.store.getSource("adr:shop/docs/adr/0001-first.md")!.indexedAt);
    expect(b.store.getSource("adr:shop/docs/adr/0001-first.md")?.meta.readAt).toBe(git(dir, "rev-parse", "HEAD"));
  });

  test("a deleted ADR is archived; a renamed one archives the old path and indexes the new one", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Add ADRs", { "docs/adr/0001-first.md": adr("1", "accepted"), "docs/adr/0002-second.md": adr("2", "accepted", "Second decision body here.") });
    const r = rig(b, [target(dir)]);
    await r.settle();
    git(dir, "rm", "-q", "docs/adr/0002-second.md");
    git(dir, "mv", "docs/adr/0001-first.md", "docs/adr/0010-renamed.md");
    commit(dir, "Delete and rename", {});
    await r.tick();
    expect(b.store.getSource("adr:shop/docs/adr/0002-second.md")?.goneAt).toBeDefined();
    expect(b.store.getSource("adr:shop/docs/adr/0001-first.md")?.goneAt).toBeDefined();
    expect(b.store.getSource("adr:shop/docs/adr/0010-renamed.md")?.goneAt).toBeUndefined();
  });

  test("a tombstone holds against a file read", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Add ADR", { "docs/adr/0001-first.md": adr("1", "accepted") });
    b.store.addTombstone("adr:shop/docs/adr/0001-first.md", "forgotten", T0);
    const r = rig(b, [target(dir)]);
    await r.settle();
    expect(b.store.getSource("adr:shop/docs/adr/0001-first.md")).toBeUndefined();
  });
});

// ---- S.10 terms -----------------------------------------------------------------------------------------------

describe("S.10 terms", () => {
  const fixture = join(import.meta.dir, "fixtures/repo-parse/CONTEXT.md");

  test("a real CONTEXT.md gives its terms; one changed term is the only entry re-indexed; a removed term is archived", async () => {
    const b = setup();
    const dir = repo();
    mkdirSync(dir, { recursive: true });
    copyFileSync(fixture, join(dir, "CONTEXT.md"));
    commit(dir, "Add CONTEXT.md", {});
    const text = readFileSync(fixture, "utf8");
    const terms = parseTerms("CONTEXT.md", text);
    expect(terms.length).toBeGreaterThanOrEqual(250);
    const r = rig(b, [target(dir)]);
    await r.settle();
    const refs = b.store.listRefs(["term"], undefined, 10_000);
    expect(refs.length).toBeGreaterThanOrEqual(240);
    expect(refs).toContain(`term:shop/CONTEXT.md#${terms[0]!.slug}`);
    const firstRef = `term:shop/CONTEXT.md#${terms[0]!.slug}`;
    const lines = text.split("\n");
    const at0 = b.store.getSource(firstRef)!.at;
    const at1Ref = `term:shop/CONTEXT.md#${terms[1]!.slug}`;
    const at1 = b.store.getSource(at1Ref)!.at;

    // Change the second term, remove the third, and touch nothing else.
    lines[terms[1]!.line - 1] += " ZEBRAEDIT changed definition words.";
    const removed = terms[2]!;
    lines.splice(removed.line - 1, 1);
    writeFileSync(join(dir, "CONTEXT.md"), lines.join("\n"));
    commit(dir, "Edit one term, drop another", {});
    const rep = await r.tick();
    expect(rep.sources.indexed).toBe(2); // the changed term and the commit that changed it; no other term is written again
    expect(rep.chunks.added + rep.chunks.changed).toBeLessThanOrEqual(3);
    expect(chunkText(b, at1Ref)).toContain("ZEBRAEDIT");
    expect(b.store.getSource(at1Ref)!.at).toBeGreaterThan(at1);
    expect(b.store.getSource(firstRef)!.at).toBe(at0); // an unchanged term keeps its `at`
    expect(b.store.getSource(firstRef)!.meta.readAt).toBe(git(dir, "rev-parse", "HEAD")); // and its provenance moves with HEAD
    expect(b.store.getSource(`term:shop/CONTEXT.md#${removed.slug}`)?.goneAt).toBeDefined();
  }, 60_000);
});

// ---- S.11 notes -----------------------------------------------------------------------------------------------

describe("S.11 auto-memory notes", () => {
  const note = (desc: string, type: string, body: string) => `---\nname: n\ndescription: ${desc}\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;

  test("title from the description, noteType, no MEMORY.md, no symlink; a secret chunk is dropped and the title stays safe; a removed note is archived", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Init the repo", { "a.txt": "a\n" });
    const mem = tmp("mem");
    const outside = join(tmp("outside"), "secret.md");
    writeFileSync(outside, note("outside", "user", "This lives outside of the memory folder."));
    writeFileSync(join(mem, "MEMORY.md"), "- [Prefer small commits](small.md)\n");
    writeFileSync(join(mem, "small.md"), note("Prefer small commits", "feedback", "Commit small and often, one change per commit."));
    writeFileSync(join(mem, "plain.md"), "First line becomes the title\n\nSome body text for a note without front matter.\n");
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join(""); // built at run time: no key-shaped literal in the source
    expect(findSecret(key)).toBeTruthy();
    writeFileSync(join(mem, "leaky.md"), note(`the key is ${key}`, "reference", `The deploy key is ${key} and must not be shown anywhere.`));
    symlinkSync(outside, join(mem, "link.md"));
    const r = rig(b, [target(dir, mem)]);
    await r.settle();
    const small = b.store.getSource("memory:shop/small.md")!;
    expect(small.kind).toBe("memory");
    expect(small.title).toBe("Prefer small commits");
    expect(small.meta).toMatchObject({ noteType: "feedback", file: "small.md" });
    expect(b.store.getSource("memory:shop/plain.md")?.title).toBe("First line becomes the title");
    expect(b.store.getSource("memory:shop/plain.md")?.meta.noteType).toBe("unknown");
    expect(b.store.getSource("memory:shop/MEMORY.md")).toBeUndefined();
    expect(b.store.getSource("memory:shop/link.md")).toBeUndefined();
    const leaky = b.store.getSource("memory:shop/leaky.md");
    expect(leaky?.title ?? "memory leaky.md").not.toContain(key);
    if (leaky) expect(chunkText(b, "memory:shop/leaky.md")).not.toContain(key);

    unlinkSync(join(mem, "small.md"));
    await r.tick();
    const gone = b.store.getSource("memory:shop/small.md")!;
    expect(gone.goneAt).toBeDefined();
    expect(gone.meta.fileMissing).toBe(true);
  });

  test("the time of a note is whole milliseconds, even when the file time has a fraction", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Init the repo", { "a.txt": "a\n" });
    const mem = tmp("mem3");
    writeFileSync(join(mem, "timed.md"), note("Timed note", "user", "The file time of this note has a fraction."));
    utimesSync(join(mem, "timed.md"), 1789682880.1234567, 1789682880.1234567);
    expect(Number.isInteger(statSync(join(mem, "timed.md")).mtimeMs)).toBe(false); // the premise
    await rig(b, [target(dir, mem)]).settle();
    expect(b.store.getSource("memory:shop/timed.md")?.at).toBe(1789682880123);
  });

  test("a missing auto-memory folder is no error; an unchanged note is not read again", async () => {
    const b = setup();
    const dir = repo();
    commit(dir, "Init the repo", { "a.txt": "a\n" });
    const r = rig(b, [target(dir, join(tmp("none"), "absent"))]);
    const reps = await r.settle();
    expect(reps.every((x) => x.repos.failed === 0)).toBe(true);
    const mem = tmp("mem2");
    writeFileSync(join(mem, "x.md"), note("Stable note", "user", "Nothing here ever changes in this note."));
    r.targets = [target(dir, mem)];
    expect((await r.tick()).sources.indexed).toBe(1);
    expect((await r.tick()).sources.indexed).toBe(0);
  });
});

// ---- S.12 targets, failures, the deleted repository -----------------------------------------------------------

describe("S.12 failures and the deleted repository", () => {
  test("a failing repository keeps its entries and cursors, counts a failure and writes one history_repo_error per hour; the others go on", async () => {
    const b = setup();
    const good = repo("good");
    const bad = repo("bad");
    commit(good, "Good repo commit", { "a.txt": "a\n" });
    const badSha = commit(bad, "Bad repo commit before it breaks", { "a.txt": "a\n" });
    const r = rig(b, [target(good), target(bad)]);
    await r.settle();
    const tips = b.store.repoHead("bad")!.tips;
    expect(b.store.getSource(`commit:bad/${badSha}`)).toBeDefined();
    renameSync(bad, `${bad}-moved`);
    const newGood = commit(good, "Another good repo commit", { "b.txt": "b\n" });
    const first = await r.tick();
    expect(first.repos.failed).toBe(1);
    expect(b.store.getSource(`commit:good/${newGood}`)).toBeDefined();
    expect(b.store.getSource(`commit:bad/${badSha}`)?.goneAt).toBeUndefined();
    expect(b.store.repoHead("bad")).toMatchObject({ tips, fails: 1 });
    const errors = () => b.events.filter((e) => e.kind === "history_repo_error");
    expect(errors()).toHaveLength(1);
    expect(errors()[0]!.data).toMatchObject({ project: "bad", step: "tips" });
    await r.tick(); // 10 minutes later: still the same hour
    expect(b.store.repoHead("bad")!.fails).toBe(2);
    expect(errors()).toHaveLength(1);
    for (let i = 0; i < 6; i++) await r.tick(); // an hour later
    expect(errors().length).toBeGreaterThanOrEqual(2);
  });

  test("a deleted repository is archived at the weekly check, never deleted", async () => {
    const b = setup((c) => ({ ...c, reconcileCron: simulatedWeeklyCron }));
    const dir = repo();
    const sha = commit(dir, "Soon to be deleted repo", { "docs/adr/0001-x.md": "# ADR X\n\nStatus: accepted\n\nThe decision text lives here.\n" });
    const mem = tmp("mem3");
    writeFileSync(join(mem, "n.md"), "A note\n\nBody of the note that will outlive nothing.\n");
    const r = rig(b, [target(dir, mem)]);
    await r.settle();
    expect(b.store.listRefs(["commit", "adr", "memory"], undefined, 100)).toHaveLength(3);
    rmSync(dir, { recursive: true, force: true });
    r.targets = []; // repoTargets() no longer lists a folder that is gone
    const live = () => b.store.listRefs(["commit", "adr", "memory"], undefined, 100).length;
    for (let i = 0; i < 20 && live() > 0; i++) await r.tick();
    expect(b.store.listRefs(["commit", "adr", "memory"], undefined, 100)).toHaveLength(0);
    expect(b.store.getSource(`commit:shop/${sha}`)?.goneAt).toBeDefined();
  }, 30_000);
});

// ---- repoTargets ----------------------------------------------------------------------------------------------

describe("repoTargets", () => {
  test("tracked repositories with include/exclude and their auto-memory folder", async () => {
    const b = setup();
    const root = tmp("root");
    const mk = (n: string) => {
      const d = join(root, n);
      mkdirSync(d);
      git(d, "init", "-q", "-b", "main");
      commit(d, `Init ${n}`, { "a.txt": "a\n" });
      return d;
    };
    const [one, two] = [mk("one"), mk("two")];
    const neo = mk("neo");
    mkdirSync(join(root, "plain"));
    for (const [id, f] of [["a", one], ["b", two], ["c", join(root, "plain")]] as const) b.led.recordOrder(order({ id, folder: f }));
    const base = { ledger: b.led, read, workRoot: root, neoFolder: neo };
    const cfgDir = tmp("claude");
    const env = { CLAUDE_CONFIG_DIR: cfgDir };
    const all = await repoTargets({ ...base, repos: { include: [], exclude: [] }, env, home: "/nonexistent-home" });
    expect(all.map((t) => t.project)).toEqual(["neo", "one", "two"]);
    expect(all[1]).toEqual({ project: "one", folder: one, memoryDir: join(cfgDir, "projects", one.replace(/[^A-Za-z0-9]/g, "-"), "memory") });
    expect((await repoTargets({ ...base, repos: { include: ["one", "neo"], exclude: ["neo"] }, env, home: "/h" })).map((t) => t.project)).toEqual(["one"]);
    const off = await repoTargets({ ...base, repos: { include: ["two"], exclude: [] }, env: { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, home: "/h" });
    expect(off).toEqual([{ project: "two", folder: two }]);
  });
});

// ---- runtime wiring -------------------------------------------------------------------------------------------

describe("runtime wiring", () => {
  test("the git reader, the targets and prodTelemetry reach the seam", () => {
    const b = setup();
    let seen: Record<string, unknown> | undefined;
    const targets = async () => [] as RepoTarget[];
    const rt = startTaskHistory({
      cfg: b.cfg, ledger: b.led, workRoot: b.workRoot, env: {}, events: () => {}, alert: () => {}, read, targets, prodTelemetry: () => "redacted",
      open: (deps) => {
        seen = deps as unknown as Record<string, unknown>;
        return { search: async () => ({ ok: true, hits: [], mode: { meaning: "skipped" } }), remember: () => ({ ok: false, error: "x" }), indexTick: async () => emptyIndexReport(), forget: async () => ({ ok: false, chunks: 0, points: 0, pendingPoints: 0 }), status: () => ({ services: { embedder: { state: "off", since: 0 }, vectors: { state: "off", since: 0 } }, tags: [], pendingDeletes: 0 }), close: () => {} } as never;
      },
    });
    expect(seen?.read).toBe(read);
    expect(seen?.targets).toBe(targets);
    expect((seen?.prodTelemetry as () => string)()).toBe("redacted");
    rt.close();
  });

  test("a repo backlog or repo items keep the follow-up pass going", () => {
    const r = emptyIndexReport();
    expect(backlogDrains(r)).toBe(false);
    expect(backlogDrains({ ...r, repos: { scanned: 1, failed: 0, items: 5, backlog: 3 } })).toBe(true);
    expect(backlogDrains({ ...r, repos: { scanned: 1, failed: 0, items: 0, backlog: 3 } })).toBe(false); // nothing moved: no tight loop
  });
});

// P5 Task 5.2 (spec §7): the scan — which repos, both producers per project, the meta row, errors.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { listOpen, raise } from "../src/engine/attention";
import { runScan, trackedRepos, type ScanDeps } from "../src/engine/producers/scan";
import { readAttentionCfg } from "../src/engine/producers/engine";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import type { PrLink } from "../src/engine/pr-types";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const git = (dir: string, ...a: string[]) => spawnSync("git", ["-c", "commit.gpgsign=false", "-C", dir, ...a], { encoding: "utf8" });

function root(): string {
  const r = mkdtempSync(join(tmpdir(), "neo-scan-"));
  made.push(r);
  return r;
}
function repo(at: string, name: string): string {
  const dir = join(at, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}
const order = (folder: string) => ({ id: crypto.randomUUID(), source: "neo" as const, folder, task: "t", chatId: 1, createdAt: 1 });

/** Real git; gh answers "no GitHub remote" unless overridden. */
function reader(gh?: GitRead["gh"], git?: GitRead["git"]): GitRead {
  const real = createGitRead({ timeoutMs: 10_000 });
  return { git: git ?? real.git, gh: gh ?? (async () => ({ ok: false, out: "", err: "none of the git remotes configured for this repository point to a known GitHub host" })) };
}

function deps(work: string, over: Partial<ScanDeps> = {}): ScanDeps {
  const ledger = openLedger(":memory:");
  return { ledger, registry: createRegistry(), read: reader(), workRoot: work, neoFolder: join(work, "neo"), attention: readAttentionCfg(undefined), projects: {}, now: () => 10_000_000, ...over };
}

test("trackedRepos: repo roots the ledger has seen under workRoot, plus Neo; not sub-folders, linked worktrees or missing folders", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const neo = repo(w, "neo");
  mkdirSync(join(gold, "sub"));
  git(gold, "worktree", "add", "-q", "-b", "feat/x", join(w, "gold-x"));
  const d = deps(w);
  for (const f of [gold, join(gold, "sub"), join(w, "gold-x"), join(w, "gone"), "/elsewhere/repo"]) d.ledger.recordOrder(order(f));
  expect((await trackedRepos(d)).sort()).toEqual([gold, neo].sort());
});

test("runScan: git items per project, the todo's high dirty item resolves once the folder is clean, a meta row per project", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const d = deps(w);
  d.ledger.recordOrder(order(gold));
  raise(d.ledger, { project: "gold", folder: gold, source: "git", kind: "dirty", key: gold, severity: "high", title: "3 uncommitted files after todo #1" }, 1);
  writeFileSync(join(gold, "wip.txt"), "wip");
  await runScan(d);
  expect(listOpen(d.ledger, { now: 10_000_000 }).map((r) => [r.kind, r.severity])).toEqual([["dirty", "high"]]); // stays high
  git(gold, "add", "wip.txt");
  git(gold, "commit", "-q", "-m", "wip");
  await runScan(d);
  expect(listOpen(d.ledger, { now: 10_000_000 })).toEqual([]);
  expect(d.ledger.getMeta("gh:gold")?.value).toMatchObject({ lastScanAt: 10_000_000, github: false });
});

test("a gh failure changes no GitHub items, keeps the last good time, and records one github_scan_error per project per hour", async () => {
  const w = root();
  const gold = repo(w, "gold");
  let clock = 10_000_000;
  let down = false;
  const gh: GitRead["gh"] = async (_f, args) => {
    if (down) return { ok: false, out: "", err: "error connecting to api.github.com" };
    if (args[0] === "repo") return { ok: true, out: JSON.stringify({ nameWithOwner: "acme/gold", url: "u" }) };
    if (args[0] === "pr" && !args.includes("--search")) return { ok: true, out: JSON.stringify([{ number: 12, title: "Fees", url: "p12" }]) };
    return { ok: true, out: "[]" };
  };
  const d = deps(w, { read: reader(gh), now: () => clock });
  d.ledger.recordOrder(order(gold));
  await runScan(d);
  expect(listOpen(d.ledger, { now: clock }).map((r) => r.kind)).toEqual(["pr_open"]);
  down = true;
  clock += 60_000;
  await runScan(d);
  clock += 60_000;
  await runScan(d);
  expect(listOpen(d.ledger, { now: clock }).map((r) => r.kind)).toEqual(["pr_open"]); // nothing resolved
  expect(d.ledger.getMeta("gh:gold")?.value).toMatchObject({ lastGoodAt: 10_000_000, error: "error connecting to api.github.com" });
  expect(d.ledger.listEvents({ kind: "github_scan_error" })).toHaveLength(1);
});

test("a tracked repo that was deleted has its git and GitHub items resolved", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const d = deps(w);
  d.ledger.recordOrder(order(gold));
  writeFileSync(join(gold, "wip.txt"), "wip");
  await runScan(d);
  expect(listOpen(d.ledger, { now: 10_000_000 }).map((r) => r.kind)).toEqual(["dirty"]);
  rmSync(gold, { recursive: true, force: true });
  await runScan(d);
  expect(listOpen(d.ledger, { now: 10_000_000 })).toEqual([]);
});

// ---- W3 T15 (spec §3.9, §4): the scan's link step and the merge notice (L.4-L.6 wiring) ----
const prOn: PrCfg = { ...DEFAULT_PR_CFG, links: { enabled: true } };
const prJson = (n: number) => ({ number: n, title: `Fees ${n}`, url: `https://x/${n}`, headRefName: `feat/${n}`, headRefOid: `sha${n}`, baseRefName: "main", author: { login: "mahdi" }, isCrossRepository: false });

/** A fake gh for a repo `acme/gold` with the given open PRs; `view` answers `pr view` calls. */
function linkGh(open: number[], view: (args: string[]) => { ok: boolean; out: string; err?: string } | Promise<never>, calls: string[]): GitRead["gh"] {
  return async (_f, args) => {
    calls.push(args.join(" "));
    if (args[0] === "repo") return { ok: true, out: JSON.stringify({ nameWithOwner: "acme/gold", url: "u" }) };
    if (args[0] === "pr" && args[1] === "list" && !args.includes("--search")) return { ok: true, out: JSON.stringify(open.map(prJson)) };
    if (args[0] === "pr" && args[1] === "view") return view(args);
    return { ok: true, out: "[]" };
  };
}
const madeCommits = (d: ScanDeps, folder: string, id: string, head: string) => {
  d.ledger.recordOrder({ id, source: "neo", folder, task: "t", chatId: 1, createdAt: 5 });
  d.ledger.recordOutcome(id, "done", "s", 6);
  d.ledger.setOrderStart(id, { baseSha: "base" });
  d.ledger.setOrderEnd(id, { headSha: head });
};

test("L.1 wiring: with links on the scan links a PR whose commits include a Neo order's end HEAD", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const calls: string[] = [];
  const gh = linkGh([12], (a) => (a.join(" ") === "pr view 12 --json commits" ? { ok: true, out: JSON.stringify({ commits: [{ oid: "c1" }, { oid: "c2" }] }) } : { ok: false, out: "", err: "no" }), calls);
  // the order's own commit c2 (made long after the order started) is in the PR
  const real = createGitRead({ timeoutMs: 10_000 });
  const git: GitRead["git"] = async (f, a) => (a[0] === "log" && a[1] === "--no-merges" ? { ok: true, out: "c2 99999999999\n" } : real.git(f, a));
  const d = deps(w, { read: reader(gh, git), pr: () => prOn });
  madeCommits(d, gold, "o1", "c2");
  await runScan(d);
  const l = d.ledger.prLinkByPr("acme/gold", 12);
  expect(l).toMatchObject({ origin: "agent", project: "gold", orderId: "o1", state: "open" });
});

test("L.4 wiring: a linked PR missing from the open list is read once and its end sends one notice through the scan's notice", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const calls: string[] = [];
  const gh = linkGh([], (a) => (a.join(" ") === "pr view 12 --json state,mergedAt,closedAt,mergeCommit"
    ? { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-01T10:00:00Z", mergeCommit: { oid: "m1" } }) }
    : { ok: false, out: "", err: "no" }), calls);
  const notices: PrLink[] = [];
  const d = deps(w, { read: reader(gh), pr: () => prOn, notice: async (l) => { notices.push(l); return true; } });
  d.ledger.recordOrder(order(gold));
  d.ledger.upsertPrLink({ repo: "acme/gold", number: 12, project: "gold", folder: gold, origin: "adopted", title: "Fees", url: "u", headBranch: "feat/12", baseBranch: "main" }, 1);
  await runScan(d);
  await runScan(d);
  expect(d.ledger.prLinkByPr("acme/gold", 12)).toMatchObject({ state: "merged", mergeSha: "m1" });
  expect(notices).toHaveLength(1);
  expect(calls.filter((c) => c.startsWith("pr view 12"))).toHaveLength(1);
});

test("L.5 wiring: a closed link whose PR is open again is open again through the scan", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const gh = linkGh([12], (a) => (a.join(" ") === "pr view 12 --json state,mergedAt,closedAt,mergeCommit" ? { ok: true, out: JSON.stringify({ state: "OPEN" }) } : { ok: false, out: "", err: "no" }), []);
  const d = deps(w, { read: reader(gh), pr: () => prOn });
  d.ledger.recordOrder(order(gold));
  const l = d.ledger.upsertPrLink({ repo: "acme/gold", number: 12, project: "gold", folder: gold, origin: "adopted", title: "Fees", url: "u", headBranch: "feat/12", baseBranch: "main" }, 1);
  d.ledger.updatePrLink(l.id, { state: "closed", closedAt: 2, noticeClaimedAt: 3, noticeSentAt: 4 }, 2);
  await runScan(d);
  expect(d.ledger.prLinkById(l.id)).toMatchObject({ state: "open" });
  expect(d.ledger.prLinkById(l.id)!.noticeSentAt).toBeUndefined();
});

test("L.6: with links off (or no pr config) the scan makes no link and no gh call beyond today's reads", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const run = async (pr: ScanDeps["pr"]) => {
    const calls: string[] = [];
    const gh = linkGh([12], () => ({ ok: true, out: JSON.stringify({ commits: [{ oid: "c2" }] }) }), calls);
    const d = deps(w, { read: reader(gh), ...(pr ? { pr } : {}) });
    madeCommits(d, gold, "o1", "c2");
    d.ledger.upsertPrLink({ repo: "acme/gold", number: 99, project: "gold", folder: gold, origin: "adopted", title: "x", url: "u", headBranch: "h", baseBranch: "main" }, 1);
    await runScan(d);
    return { calls, links: d.ledger.prLinks({}).length };
  };
  const none = await run(undefined);
  const off = await run(() => DEFAULT_PR_CFG);
  for (const r of [none, off]) {
    expect(r.calls.filter((c) => c.startsWith("pr view"))).toEqual([]);
    expect(r.links).toBe(1); // only the one made by hand
  }
  expect(off.calls).toEqual(none.calls);
});

test("a fault in the link step is one scan-meta error line, never a scan failure; the other reads stay good", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const gh = linkGh([12], () => Promise.reject(new Error("pr view blew up")) as never, []);
  const d = deps(w, { read: reader(gh), pr: () => prOn });
  madeCommits(d, gold, "o1", "c2");
  await runScan(d);
  expect(listOpen(d.ledger, { now: 10_000_000 }).map((r) => r.kind)).toEqual(["pr_open"]);
  expect(d.ledger.getMeta("gh:gold")?.value).toMatchObject({ github: true, lastGoodAt: 10_000_000 });
  expect(String((d.ledger.getMeta("gh:gold")?.value as { error?: string }).error)).toContain("PR links");
});

test("a failed PR list read skips the link step (nothing is ended from a failed read)", async () => {
  const w = root();
  const gold = repo(w, "gold");
  const calls: string[] = [];
  const gh: GitRead["gh"] = async (_f, args) => {
    calls.push(args.join(" "));
    if (args[0] === "repo") return { ok: true, out: JSON.stringify({ nameWithOwner: "acme/gold", url: "u" }) };
    if (args[0] === "pr" && args[1] === "list" && !args.includes("--search")) return { ok: false, out: "", err: "boom" };
    return { ok: true, out: "[]" };
  };
  const d = deps(w, { read: reader(gh), pr: () => prOn });
  d.ledger.recordOrder(order(gold));
  d.ledger.upsertPrLink({ repo: "acme/gold", number: 12, project: "gold", folder: gold, origin: "adopted", title: "x", url: "u", headBranch: "h", baseBranch: "main" }, 1);
  await runScan(d);
  expect(calls.filter((c) => c.startsWith("pr view"))).toEqual([]);
  expect(d.ledger.prLinkByPr("acme/gold", 12)!.state).toBe("open");
});

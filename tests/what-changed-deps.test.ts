// W6 T16 (spec 4.6, AC 6.1.7): what_changed follows the project graph into the dependencies' same window.
import { test, expect, beforeAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger, DEPLOY_SEEN, type Ledger } from "../src/engine/ledger";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { DEFAULT_WHAT_CHANGED_CFG, type WhatChangedCfg } from "../src/engine/diagnose-cfg";
import { buildGraph, type AcceptedCatalog } from "../src/engine/project-graph";
import { whatChanged, renderWhatChanged, type WhatChanged, type WhatChangedDeps } from "../src/engine/what-changed";

setDefaultTimeout(60_000);
const DAY = 86_400_000;
const T0 = Date.now() - 20 * DAY;
const at = (n: number) => T0 + n * DAY;
const sh = (cwd: string, args: string[], when?: number) => {
  const iso = when === undefined ? undefined : new Date(when).toISOString();
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...(iso ? { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } : {}) },
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function mkRepo(prefix: string, commits: Array<[number, string]>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  sh(dir, ["init", "-q", "-b", "main"]);
  for (const [n, msg] of commits) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "f.txt"), `${msg}\n`);
    sh(dir, ["add", "-A"]);
    sh(dir, ["commit", "-q", "-m", msg], at(n));
  }
  return dir;
}

const entry = (name: string, dependsOn: string[] = []) => ({
  v: 1 as const, name, type: "service" as const, lifecycle: "production" as const, provides: [], consumes: [],
  dependsOn: dependsOn.map((n) => ({ kind: "component" as const, name: n })),
});
const acc = (project: string, folder: string, dependsOn: string[] = []): AcceptedCatalog =>
  ({ project, folder, hash: `h-${project}`, entry: entry(project, dependsOn), acceptedAt: 1 });

let app = "";
let lib = "";
let ledger: Ledger;
beforeAll(() => {
  app = mkRepo("wcd-app-", [[1, "app one"], [5, "app two"]]);
  lib = mkRepo("wcd-lib-", [[1, "lib old"], [3, "lib in window a"], [4, "lib in window b"], [9, "lib after window"]]);
  ledger = openLedger(":memory:");
  ledger.recordEvent(DEPLOY_SEEN, { folder: lib, data: { project: "lib", env: "prod", from: "aaaaaaa1", to: "bbbbbbb2" }, at: at(3.5) } as never);
  ledger.upsertIncidentFromSource({ fingerprint: "x", title: "lib down", count: 1, firstSeen: at(3.6), lastSeen: at(3.6), project: "lib", folder: lib, source: "tracker", env: "dev" }, at(3.6));
});

const graphOf = (entries: AcceptedCatalog[]) => buildGraph(entries, { projectExists: () => true });
const mk = (over: Partial<WhatChangedDeps> = {}, cfg: Partial<WhatChangedCfg> = {}): WhatChangedDeps => ({
  read: createGitRead({ timeoutMs: 10_000 }),
  ledger,
  cfg: { ...DEFAULT_WHAT_CHANGED_CFG, ...cfg },
  now: () => Date.now() + 60_000,
  graph: graphOf([acc("app", app, ["lib"]), acc("lib", lib)]),
  graphDepth: 1,
  ...over,
});
const run = async (d: WhatChangedDeps, extra: { dependencies?: boolean; project?: string } = {}): Promise<WhatChanged> => {
  const r = await whatChanged({ project: extra.project ?? "app", folder: app, since: new Date(at(2)).toISOString(), until: new Date(at(6)).toISOString(), ...(extra.dependencies === undefined ? {} : { dependencies: extra.dependencies }) }, d);
  if ("error" in r) throw new Error(r.error);
  return r;
};

test("6.1.7 the dependencies section: commits in the window only, deploy_seen with env, incidents", async () => {
  const w = await run(mk());
  expect(w.depSections?.map((s) => s.project)).toEqual(["lib"]);
  const s = w.depSections![0]!;
  expect(s.commits.map((c) => c.subject).sort()).toEqual(["lib in window a", "lib in window b"]);
  expect(s.deploys.map((x) => x.text).join("|")).toContain("prod");
  expect(s.incidents).toBe(1);
  const text = renderWhatChanged(w, 10_000);
  expect(text).toContain("Dependencies (in the same time)");
  expect(text).toContain("lib in window a");
  expect(text).not.toContain("lib after window");
  expect(text.indexOf("Engine events")).toBeLessThan(text.indexOf("Dependencies (in the same time)"));
});

test("6.1.7 dependencies:false, depth 0 and no graph entry give today's output byte for byte", async () => {
  const base = renderWhatChanged(await run(mk({ graph: undefined })), 10_000);
  expect(renderWhatChanged(await run(mk(), { dependencies: false }), 10_000)).toBe(base);
  expect(renderWhatChanged(await run(mk({ graphDepth: 0 })), 10_000)).toBe(base);
  expect(renderWhatChanged(await run(mk({ graph: graphOf([acc("lib", lib)]) })), 10_000)).toBe(base);
  expect(base).not.toContain("Dependencies (in the same time)");
});

test("commits are capped with 'and N more'", async () => {
  const w = await run(mk({}, { maxCommits: 1 }));
  expect(w.depSections![0]!.commits).toHaveLength(1);
  expect(w.depSections![0]!.moreCommits).toBe(1);
  expect(renderWhatChanged(w, 10_000)).toContain("and 1 more");
});

test("dependencies beyond the cap are counted and the output says so", async () => {
  const names = ["d1", "d2", "d3"];
  const g = graphOf([acc("app", app, names), ...names.map((n) => acc(n, lib))]);
  const w = await run(mk({ graph: g }, { maxEvents: 2 }));
  expect(w.depSections).toHaveLength(2);
  expect(w.moreDepProjects).toBe(1);
  expect(renderWhatChanged(w, 10_000)).toContain("1 more dependencies");
});

test("a failing dependency read is one note; the rest is still reported", async () => {
  const real = createGitRead({ timeoutMs: 10_000 });
  const read: GitRead = { gh: real.gh, git: (f, a) => (f === lib && a[0] === "log" ? Promise.resolve({ ok: false, out: "", err: "boom" }) : real.git(f, a)) };
  const w = await run(mk({ read }));
  const s = w.depSections![0]!;
  expect(s.commits).toHaveLength(0);
  expect(s.notes).toEqual(["commits: git read failed"]);
  expect(s.incidents).toBe(1);
});

test("a dependency folder that is not a repository is one note", async () => {
  const bare = mkdtempSync(join(tmpdir(), "wcd-bare-"));
  const w = await run(mk({ graph: graphOf([acc("app", app, ["lib"]), acc("lib", bare)]) }));
  expect(w.depSections![0]!.notes.length).toBe(1);
});

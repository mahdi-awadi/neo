import { test, expect, beforeAll, setDefaultTimeout } from "bun:test";

setDefaultTimeout(60_000); // many real git spawns; the host is often loaded
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger, DEPLOY_SEEN, type Ledger } from "../src/engine/ledger";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { DEFAULT_WHAT_CHANGED_CFG, type WhatChangedCfg } from "../src/engine/diagnose-cfg";
import {
  whatChanged, renderWhatChanged, packageJsonDeps, goModDeps, requirementsDeps, envExampleKeys,
  WHAT_CHANGED_TOOL, WHAT_CHANGED_DESCRIPTION, WHAT_CHANGED_ARGS, type WhatChanged, type WhatChangedDeps,
} from "../src/engine/what-changed";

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
const put = (dir: string, rel: string, body: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), body);
};

let repo = "";
let shas: string[] = [];
let ledger: Ledger;
const FOLDER_LEDGER = () => repo;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "wc-"));
  sh(repo, ["init", "-q", "-b", "main"]);
  const commit = (n: number, msg: string, files: Record<string, string>) => {
    for (const [p, b] of Object.entries(files)) put(repo, p, b);
    sh(repo, ["add", "-A"]);
    sh(repo, ["commit", "-q", "-m", msg], at(n));
    shas.push(sh(repo, ["rev-parse", "HEAD"]));
  };
  commit(1, "c1 base", {
    "package.json": JSON.stringify({ dependencies: { a: "1.0.0", b: "1.0.0" }, devDependencies: { d: "1.0.0" } }),
    "go.mod": "module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/x/y v1.0.0\n)\n",
    "bun.lock": "lock1\n",
    ".env.example": "KEEP=secretvalue1\nGONE=secretvalue2\n",
    "docker-compose.yml": "services: {}\n",
    "src/a.ts": "export const a = 1;\n",
  });
  commit(2, "c2 deps", {
    "package.json": JSON.stringify({ dependencies: { a: "1.1.0", c: "2.0.0" }, devDependencies: { d: "1.0.0" } }),
    "go.mod": "module x\n\ngo 1.22\n\nrequire (\n\tgithub.com/x/y v1.1.0\n\tgithub.com/x/z v0.1.0\n)\n",
  });
  commit(3, "c3 lock and env", {
    "bun.lock": "lock2\nmore\n",
    ".env.example": "KEEP=secretvalue1\nNEWKEY=secretvalue3\n",
  });
  commit(4, "c4 compose and migration", {
    "docker-compose.yml": "services:\n  web: {}\n",
    "db/migrations/001_init.sql": "create table t(id int);\n",
  });
  commit(5, "c5 code", { "src/a.ts": "export const a = 2;\n" });

  ledger = openLedger(":memory:");
  ledger.recordDeploySeen("p", repo, undefined, shas[1]!, at(2.5));
  ledger.recordDeploySeen("p", repo, shas[1]!, shas[3]!, at(4.5));
  ledger.setMeta("deploy:p", { sha: shas[3], branch: "main", at: at(4.6) }, at(4.6));
  ledger.recordEvent("update_run", { at: at(3.5), data: { trigger: "scheduled", items: 3 } });
  const lr = ledger.startLoopRun({ loop: "docs-sweep", folder: repo, how: "scheduled", mode: "worker", observe: false, startedAt: at(3.2), gate: "none" });
  ledger.endLoopRun(lr, { endedAt: at(3.3), outcome: "goal-met", totalTokens: 0 } as never);
  ledger.recordOrder({ id: "ord-ok", source: "neo", folder: repo, task: "t", chatId: -2, createdAt: at(3.1) });
  ledger.recordOutcome("ord-ok", "done", "s", at(3.2));
  ledger.setOrderEnd("ord-ok", { verdict: "ready", headSha: shas[2]! });
  ledger.recordOrder({ id: "ord-in-parent", source: "customer", folder: repo, task: "t", chatId: -3, createdAt: at(3.0) });
  ledger.recordOrder({ id: "ord-bad", source: "neo", folder: repo, task: "t", chatId: -2, createdAt: at(3.4) }, { parentOrderId: "ord-in-parent" });
  ledger.recordOutcome("ord-bad", "done", "s", at(3.5));
  ledger.setOrderEnd("ord-bad", { verdict: "ready", headSha: shas[3]! });
  ledger.recordToolAction({ orderId: "ord-ok", tool: "Bash", label: "bun install", verdict: "escalate", at: at(3.15), folder: repo });
  ledger.recordToolAction({ orderId: "ord-ok", tool: "Bash", label: "rm tmp", verdict: "auto", at: at(3.16), folder: repo });
  ledger.recordAutoApproval("ord-ok", "trusted");
  // a customer-driven lineage: its tool actions and its auto-approval reason must not reach an operator worker
  ledger.recordToolAction({ orderId: "ord-bad", tool: "CustomerTool", label: "send to cust@example.com", verdict: "escalate", at: at(3.45), folder: repo });
  ledger.recordAutoApproval("ord-bad", "customer said ok");
  ledger.upsertIncidentFromSource({ fingerprint: "f", title: "boom", count: 1, firstSeen: at(3.7), lastSeen: at(3.7), project: "p", folder: repo, source: "tracker", env: "dev" }, at(3.7));
});

const deps = (over: Partial<WhatChangedDeps> = {}, cfg: Partial<WhatChangedCfg> = {}): WhatChangedDeps => ({
  read: createGitRead({ timeoutMs: 10_000 }),
  ledger,
  cfg: { ...DEFAULT_WHAT_CHANGED_CFG, ...cfg },
  now: () => Date.now() + 60_000,
  ...over,
});
const ok = async (since: string, until?: string, d = deps()): Promise<WhatChanged> => {
  const r = await whatChanged({ project: "p", folder: FOLDER_LEDGER(), since, ...(until ? { until } : {}) }, d);
  if ("error" in r) throw new Error(r.error);
  return r;
};
const err = async (since: string, until?: string, d = deps(), project = "p") => {
  const r = await whatChanged({ project, folder: FOLDER_LEDGER(), since, ...(until ? { until } : {}) }, d);
  return "error" in r ? r.error : "";
};

// ---- 2.5.1 since forms ----
test("since a sha: commits after it up to HEAD, ledger window from its time", async () => {
  const w = await ok(shas[1]!.slice(0, 8));
  expect(w.commits.map((c) => c.subject)).toEqual(["c5 code", "c4 compose and migration", "c3 lock and env"]);
  expect(w.window.from.sha).toBe(shas[1]);
  expect(w.window.to.label).toBe("HEAD");
  expect(w.events.some((e) => e.kind === "update_run")).toBe(true);
  expect(w.events.some((e) => e.kind === DEPLOY_SEEN)).toBe(true);
  expect(w.repo).toBe(true);
});

test("since a sha with until a sha", async () => {
  const w = await ok(shas[0]!, shas[2]!);
  expect(w.commits.map((c) => c.subject)).toEqual(["c3 lock and env", "c2 deps"]);
  expect(w.events.some((e) => e.kind === "incident")).toBe(false);
});

test("since an ISO date: from the last commit before it", async () => {
  const w = await ok(new Date(at(2.2)).toISOString());
  expect(w.window.from.sha).toBe(shas[1]);
  expect(w.commits).toHaveLength(3);
});

test("since a date before the first commit: the empty tree, all commits", async () => {
  const w = await ok(new Date(at(0)).toISOString());
  expect(w.window.from.sha).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  expect(w.commits).toHaveLength(5);
  expect(w.dependencies.some((d) => d.name === "c" && d.to === "2.0.0")).toBe(true);
  expect(w.dependencies.some((d) => d.name === "a" && d.from === undefined && d.to === "1.1.0")).toBe(true);
});

test("last-deploy and previous-deploy", async () => {
  const last = await ok("last-deploy");
  expect(last.window.from.sha).toBe(shas[3]);
  expect(last.commits.map((c) => c.subject)).toEqual(["c5 code"]);
  const prev = await ok("previous-deploy");
  expect(prev.window.from.sha).toBe(shas[1]);
  expect(prev.window.to.sha).toBe(shas[3]);
  expect(prev.commits.map((c) => c.subject)).toEqual(["c4 compose and migration", "c3 lock and env"]);
});

test("until deployed", async () => {
  const w = await ok(shas[0]!, "deployed");
  expect(w.window.to.sha).toBe(shas[3]);
  expect(w.commits).toHaveLength(3);
});

test("until a date", async () => {
  const w = await ok(shas[0]!, new Date(at(3.2)).toISOString());
  expect(w.commits.map((c) => c.subject)).toEqual(["c3 lock and env", "c2 deps"]);
});

test("error cases return their text", async () => {
  expect(await err("deadbeef")).toMatch(/unknown commit/);
  expect(await err("zz")).toMatch(/since/);
  expect(await err("--output=/tmp/x")).toMatch(/since/);
  expect(await err(new Date(Date.now() + 5 * DAY).toISOString())).toMatch(/future/);
  expect(await err("2026-13-45")).toMatch(/since/);
  expect(await err("last-deploy", undefined, deps(), "nodeploy")).toBe("no deploy recorded for nodeploy");
  expect(await err("previous-deploy", undefined, deps(), "nodeploy")).toBe("no deploy recorded for nodeploy");
  const one = openLedger(":memory:");
  one.recordDeploySeen("p", repo, undefined, shas[1]!, at(2));
  expect(await err("previous-deploy", undefined, deps({ ledger: one }))).toMatch(/no previous deploy recorded for p/);
  expect(await err(shas[0]!, "deadbeef")).toMatch(/unknown commit/);
  expect(await err(shas[0]!, "nonsense")).toMatch(/until/);
});

// ---- 2.5.2 parsers ----
test("packageJsonDeps: added, removed, changed across all four maps", () => {
  const before = JSON.stringify({ dependencies: { a: "1", b: "1" }, devDependencies: { d: "1" }, peerDependencies: { p: "1" }, optionalDependencies: { o: "1" } });
  const after = JSON.stringify({ dependencies: { a: "2", c: "1" }, devDependencies: { d: "1", e: "1" }, peerDependencies: {}, optionalDependencies: { o: "1", q: "1" } });
  const rows = packageJsonDeps(before, after);
  expect(rows).toEqual(expect.arrayContaining([
    { file: "package.json", name: "a", from: "1", to: "2" },
    { file: "package.json", name: "b", from: "1" },
    { file: "package.json", name: "c", to: "1" },
    { file: "package.json", name: "e", to: "1" },
    { file: "package.json", name: "p", from: "1" },
    { file: "package.json", name: "q", to: "1" },
  ]));
  expect(rows).toHaveLength(6);
  expect(packageJsonDeps(undefined, "not json")).toEqual([]);
  expect(packageJsonDeps(undefined, JSON.stringify({ dependencies: { z: "1" } }))).toEqual([{ file: "package.json", name: "z", to: "1" }]);
});

test("goModDeps and requirementsDeps", () => {
  const b = "module x\n\nrequire (\n\ta/b v1.0.0\n\tc/d v1.0.0\n)\nrequire e/f v1.0.0\n";
  const a = "module x\n\nrequire (\n\ta/b v1.1.0\n\tg/h v0.1.0\n)\nrequire e/f v1.0.0\n";
  expect(goModDeps(b, a)).toEqual(expect.arrayContaining([
    { file: "go.mod", name: "a/b", from: "v1.0.0", to: "v1.1.0" },
    { file: "go.mod", name: "c/d", from: "v1.0.0" },
    { file: "go.mod", name: "g/h", to: "v0.1.0" },
  ]));
  expect(goModDeps(b, a)).toHaveLength(3);
  const rb = "flask==1.0\nrequests>=2.0\n# c\n-r other.txt\n";
  const ra = "flask==1.1\nnumpy>=1.0\n";
  expect(requirementsDeps(rb, ra)).toEqual(expect.arrayContaining([
    { file: "requirements.txt", name: "flask", from: "==1.0", to: "==1.1" },
    { file: "requirements.txt", name: "requests", from: ">=2.0" },
    { file: "requirements.txt", name: "numpy", to: ">=1.0" },
  ]));
  expect(requirementsDeps(rb, ra)).toHaveLength(3);
});

test("whatChanged reports dependency changes and lockfiles as numstat only", async () => {
  const w = await ok(shas[0]!);
  expect(w.dependencies).toEqual(expect.arrayContaining([
    { file: "package.json", name: "a", from: "1.0.0", to: "1.1.0" },
    { file: "package.json", name: "b", from: "1.0.0" },
    { file: "package.json", name: "c", to: "2.0.0" },
    { file: "go.mod", name: "github.com/x/y", from: "v1.0.0", to: "v1.1.0" },
    { file: "go.mod", name: "github.com/x/z", to: "v0.1.0" },
  ]));
  const lock = w.lockfiles.find((f) => f.path === "bun.lock");
  expect(lock).toMatchObject({ status: "M", added: 2, deleted: 1 });
});

// ---- 2.5.3 env + config ----
test("envExampleKeys: key names only", () => {
  expect(envExampleKeys("A=1\nB=2\n# c\n", "A=9\nC=3\nexport D=4\n")).toEqual({ added: ["C", "D"], removed: ["B"] });
});

test(".env.example shows key names, never values; config files are numstat only", async () => {
  const w = await ok(shas[0]!);
  expect(w.envKeys).toEqual({ added: ["NEWKEY"], removed: ["GONE"] });
  expect(w.config.map((f) => f.path)).toEqual(expect.arrayContaining([".env.example", "docker-compose.yml"]));
  const text = renderWhatChanged(w, 10_000);
  expect(text).toContain("NEWKEY");
  expect(text).not.toContain("secretvalue");
  expect(JSON.stringify(w)).not.toContain("secretvalue");
});

// ---- 2.5.4 migrations ----
test("migrations default to migrationGlobs", async () => {
  const w = await ok(shas[0]!);
  expect(w.migrations.map((f) => f.path)).toEqual(["db/migrations/001_init.sql"]);
});

test("migrations follow the accepted policy paths.migration", async () => {
  const led = { ...ledger, acceptedPolicy: () => ({ folder: repo, hash: "h", createdAt: 1, body: { paths: { migration: ["src/**"] } } }) } as unknown as Ledger;
  const w = await ok(shas[0]!, undefined, deps({ ledger: led }));
  expect(w.migrations.map((f) => f.path)).toEqual(["src/a.ts"]);
});

// ---- 2.5.5 events ----
test("ledger events of the window: deploys, updater, loops, approvals, dispatch ends, incidents; excluded lineage left out", async () => {
  const w = await ok(shas[0]!);
  const text = renderWhatChanged(w, 10_000);
  expect(text).toContain("deploy");
  expect(text).toContain("host");
  expect(text).toContain("docs-sweep");
  expect(text).toContain("Bash");
  expect(text).toContain("ord-ok");
  expect(text).not.toContain("ord-bad");
  expect(text).not.toContain("CustomerTool");
  expect(text).not.toContain("cust@example.com");
  expect(text).not.toContain("customer said ok");
  expect(text).toMatch(/1 incident/);
  for (const e of w.events) expect(e.at).toBeGreaterThanOrEqual(at(1));
});

test("events outside the window are not listed", async () => {
  const w = await ok(shas[3]!);
  expect(w.events.some((e) => e.kind === "update_run")).toBe(false);
});

// ---- 2.5.6 non-repo, caps, timeout ----
test("a non-repo folder returns the ledger part with a note", async () => {
  const plain = mkdtempSync(join(tmpdir(), "wc-plain-"));
  const r = await whatChanged({ project: "p", folder: plain, since: new Date(at(1)).toISOString() }, deps());
  if ("error" in r) throw new Error(r.error);
  expect(r.repo).toBe(false);
  expect(r.notes).toContain("not a git repository");
  expect(r.commits).toEqual([]);
});

test("maxCommits caps the list and says how many more", async () => {
  const w = await ok(new Date(at(0)).toISOString(), undefined, deps({}, { maxCommits: 2 }));
  expect(w.commits).toHaveLength(2);
  expect(w.moreCommits).toBe(3);
  expect(renderWhatChanged(w, 10_000)).toContain("[… 3 more]");
});

test("maxEvents caps the events", async () => {
  const w = await ok(shas[0]!, undefined, deps({}, { maxEvents: 1 }));
  expect(w.events).toHaveLength(1);
  expect(w.more.events).toBeGreaterThan(0);
});

test("maxChars cuts the text and says so", async () => {
  const w = await ok(new Date(at(0)).toISOString());
  const text = renderWhatChanged(w, 200);
  expect(text.length).toBeLessThanOrEqual(260);
  expect(text).toContain("(capped at 200 characters)");
  expect(renderWhatChanged(w, 100_000)).not.toContain("(capped at");
});

test("a git timeout adds a note and continues", async () => {
  const real = createGitRead({ timeoutMs: 10_000 });
  const slow: GitRead = {
    gh: real.gh,
    git: async (folder, args) => (args[0] === "diff" ? { ok: false, out: "", err: "timeout" } : real.git(folder, args)),
  };
  const w = await ok(shas[0]!, undefined, deps({ read: slow }));
  expect(w.commits.length).toBe(4);
  expect(w.dependencies).toEqual([]);
  expect(w.notes.some((n) => /timed out|timeout/.test(n))).toBe(true);
});

test("a throwing reader is a note, not a throw", async () => {
  const boom: GitRead = { gh: async () => ({ ok: false, out: "" }), git: async () => { throw new Error("spawn"); } };
  const r = await whatChanged({ project: "p", folder: repo, since: new Date(at(1)).toISOString() }, deps({ read: boom }));
  if ("error" in r) throw new Error(r.error);
  expect(r.notes.length).toBeGreaterThan(0);
});

test("a manifest over maxFileBytes is listed, not parsed", async () => {
  const w = await ok(shas[0]!, undefined, deps({}, { maxFileBytes: 10 }));
  expect(w.dependencies).toEqual([]);
  expect(w.notes.some((n) => n.includes("package.json") && /not parsed/.test(n))).toBe(true);
  expect(w.lockfiles.map((f) => f.path)).toContain("package.json");
});

// ---- tool surface ----
test("tool surface", () => {
  expect(WHAT_CHANGED_TOOL).toBe("what_changed");
  expect(WHAT_CHANGED_DESCRIPTION.length).toBeLessThanOrEqual(500);
  expect(WHAT_CHANGED_DESCRIPTION).toMatch(/last-deploy/);
  expect(Object.keys(WHAT_CHANGED_ARGS).sort()).toEqual(["project", "since", "until"]);
});

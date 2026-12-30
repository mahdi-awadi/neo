// ADR-0054/0056: the console can CONFIRM the running build is the latest integration branch.
// `latest` is "current" only from a successful check that found no gap; never by default.
import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { buildView, restartReport, bootFacts, type RestartDeps, type BuildCheck } from "../src/engine/producers/restart";
import { createRestartScan } from "../src/engine/producers/restart-scan";
import { createWebChannel } from "../src/engine/web-channel";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { NeoConfig } from "../src/config";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

function sh(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-C", dir, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}
function commit(dir: string, file: string, subject: string): void {
  writeFileSync(join(dir, file), subject);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", subject);
}
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "neo-fresh-"));
  made.push(dir);
  sh(dir, "init", "-q", "-b", "dev");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  commit(dir, "a.txt", "feat: first");
  return dir;
}
const deps = (dir: string, over: Partial<RestartDeps> = {}): RestartDeps =>
  ({ folder: dir, boot: { at: 1, ...bootFacts(dir)! }, branchPrefixes: ["fix/"], updates: [], integrationBranch: "dev", ...over });

test("restartReport: current only when the integration tip is inside the running build", () => {
  const dir = repo();
  const r = restartReport(deps(dir));
  expect(r).not.toBe("error");
  expect((r as { current?: true }).current).toBe(true);
  // tip is an ancestor of the boot head (integration branch moved back / boot is ahead)
  sh(dir, "branch", "other");
  commit(dir, "b.txt", "feat: second");
  const ahead = restartReport(deps(dir, { integrationBranch: "other" }));
  expect(ahead).not.toBe("error");
  expect((ahead as { current?: true }).current).toBe(true);
});

test("restartReport: never current with a gap, no integration branch or no boot", () => {
  const dir = repo();
  const d = deps(dir);
  commit(dir, "b.txt", "feat: second");
  const gap = restartReport(d) as { gap?: unknown; current?: true };
  expect(gap.gap).toBeDefined();
  expect(gap.current).toBeUndefined();
  const none = restartReport(deps(dir, { integrationBranch: undefined, boot: d.boot })) as { current?: true };
  expect(none.current).toBeUndefined();
  const missing = restartReport(deps(dir, { integrationBranch: "nope", boot: d.boot })) as { current?: true };
  expect(missing.current).toBeUndefined();
  expect(restartReport({ ...d, boot: undefined })).toBe("error");
});

test("restartReport: never current when the running build is no longer in the repo", () => {
  const dir = repo();
  const d = deps(dir);
  const gone = { ...d, boot: { ...d.boot!, headSha: "d".repeat(40) } };
  const r = restartReport(gone) as { drafts: { key: string }[]; current?: true };
  expect(r.drafts.some((x) => x.key === "live-code")).toBe(true);
  expect(r.current).toBeUndefined();
});

test("restart scan check(): undefined before a tick, set after a good one, cleared by an error", async () => {
  const dir = repo();
  const d = deps(dir);
  const scan = createRestartScan(() => d, () => {});
  try {
    expect(scan.check()).toBeUndefined();
    const before = Date.now();
    await scan.tick();
    const c = scan.check();
    expect(c?.current).toBe(true);
    expect(c?.checkedAt).toBeGreaterThanOrEqual(before);
    d.folder = mkdtempSync(join(tmpdir(), "neo-missing-repo-"));
    made.push(d.folder);
    await scan.tick();
    expect(scan.check()).toBeUndefined();
  } finally { scan.close(); }
  expect(scan.check()).toBeUndefined();
});

test("restart scan check(): a gap is reported, not current", async () => {
  const dir = repo();
  const d = deps(dir);
  commit(dir, "b.txt", "feat: second");
  const scan = createRestartScan(() => d, () => {});
  try {
    await scan.tick();
    expect(scan.check()?.current).toBeUndefined();
    expect(scan.check()?.gap?.commits).toBe(1);
  } finally { scan.close(); }
});

const build = { version: "0.1.0", sha: "d85b638", branch: "dev" };
test("buildView: behind, current and unknown; never current by default", () => {
  const gap = { running: "d85b638", branch: "dev", integration: "dev", commits: 3, days: 1, high: false, adrs: [] };
  expect(buildView(build, { gap, checkedAt: 5 })).toEqual({ ...build, latest: "behind", behind: 3, integration: "dev", checkedAt: 5 });
  expect(buildView(build, { current: true, checkedAt: 7 })).toEqual({ ...build, latest: "current", checkedAt: 7 });
  expect(buildView(build, undefined)).toEqual({ ...build, latest: "unknown" });
  expect(buildView(build, { checkedAt: 9 } as BuildCheck).latest).toBe("unknown");
});

test("the web-channel state carries build.latest from the same check", () => {
  const eng = {
    cfg: { workRoot: "/home", contextPolicy: { windowTokensByModel: {} }, providers: { ownWork: "subscription", customerWork: "gemini" } } as unknown as NeoConfig,
    ledger: openLedger(":memory:"), registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    start: (() => { throw new Error("unused"); }) as never,
  };
  const mk = (buildCheck?: () => BuildCheck | undefined) => createWebChannel({ engine: eng, chatId: 1, build, ...(buildCheck ? { buildCheck } : {}) });
  expect(mk().state().build).toMatchObject({ sha: "d85b638", latest: "unknown" });
  expect(mk(() => ({ current: true, checkedAt: 7 })).state().build).toMatchObject({ latest: "current", checkedAt: 7 });
});

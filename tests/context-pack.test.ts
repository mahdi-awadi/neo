// Plan P2 2.9 (ADR-0121): the context pack — facts only, no model call, out of git, never blocks a launch.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_PACK_PATH, gatherPackFacts, packTopic, renderContextPack, writeContextPack } from "../src/engine/context-pack";
import { LEADS_DEFAULTS } from "../src/engine/leads-cfg";
import type { HistoryQuery, HistoryResult } from "../src/engine/history/search";

const cfg = { ...LEADS_DEFAULTS.contextPack, enabled: true };
const g = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

function repo(): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "neo-pack-"));
  g(dir, "init", "-q");
  g(dir, "config", "user.email", "t@t");
  g(dir, "config", "user.name", "t");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  g(dir, "add", ".");
  g(dir, "commit", "-qm", "feat: importer a and b");
  const sha = g(dir, "rev-parse", "HEAD");
  mkdirSync(join(dir, ".neo"));
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({ version: 1, checks: [{ name: "unit", run: ["bun", "test"] }] }));
  g(dir, "add", ".");
  g(dir, "commit", "-qm", "chore: checks");
  return { dir, sha };
}

const hits = (sha: string): HistoryResult => ({
  ok: true, mode: { meaning: "skipped" },
  hits: [{ ref: "todo:1", kind: "todo", at: 1, title: "t", snippet: "s", commits: [sha], archived: false, via: ["words"], provenance: { origin: "ledger", indexedAt: 1, stale: [] } }],
});

test("packTopic takes the first non-empty line, flattened", () => {
  expect(packTopic("\n\n  Build the importer\nmore")).toBe("Build the importer");
});

test("the facts: paths from past orders' commits, last commits there, checks; the search never embeds", async () => {
  const { dir, sha } = repo();
  const seen: HistoryQuery[] = [];
  const f = await gatherPackFacts(dir, "p", "Build the importer", cfg, { search: async (q) => { seen.push(q); return hits(sha); }, notes: "- note #4: fix X\n" });
  expect(seen[0]).toMatchObject({ query: "Build the importer", project: "p", meaning: false });
  expect(f.paths).toEqual(["src/a.ts", "src/b.ts"]);
  expect(f.commits.map((c) => c.subject)).toEqual(["feat: importer a and b"]);
  expect(f.checks).toEqual(["unit: bun test"]);
  const text = renderContextPack(f, 6000);
  expect(text).toContain("- src/a.ts");
  expect(text).toContain("## Open project notes");
  expect(renderContextPack(f, 120).length).toBeLessThanOrEqual(120);
});

test("written in the run folder, out of git; a failing search or exclude never throws", async () => {
  const { dir, sha } = repo();
  const r = await writeContextPack(dir, "p", "Build the importer", cfg, { search: async () => hits(sha) });
  expect(r).toEqual({ path: CONTEXT_PACK_PATH });
  expect(readFileSync(join(dir, CONTEXT_PACK_PATH), "utf8")).toContain("src/a.ts");
  expect(g(dir, "status", "--porcelain")).toBe("");
  const boom = await writeContextPack(dir, "p", "x", cfg, { search: async () => { throw new Error("down"); } });
  expect(boom).toEqual({ path: CONTEXT_PACK_PATH });
  expect(await writeContextPack(dir, "p", "x", cfg, { exclude: () => ({ error: "no exclude" }) })).toEqual({ skipped: "no exclude" });
});

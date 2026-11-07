// The W7 end-to-end check (spec 2026-11-06-wcca-w7-index-the-why.md, D.3): runs the "index the why" flow on a
// temp git repository, a temp auto-memory folder and an in-memory ledger, and prints one PASS or FAIL line per
// check. Nothing here touches Neo's own ledger, history store or any project folder; the temp folder is removed
// at the end. Exit code 0 only when every check passes.
//
//   bun tools/history/w7-check.ts
//
// Checks: sources (ADR, term, commit, note), provenance (code refs and stale lines), run commits (ledger),
// trailers, a correction group to a valid rule proposal, and /memory health.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRuleProposal, correctionPattern, groupKey, reviewCandidates } from "../../src/engine/corrections";
import { createGitRead } from "../../src/engine/git-read";
import { findCodeRefs, lineWindowState } from "../../src/engine/history/code-refs";
import { COMMIT_LOG_FORMAT, parseAdr, parseCommitLog, parseMemoryNote, parseTerms } from "../../src/engine/history/repo-parse";
import { openLedger, type CorrectionRow } from "../../src/engine/ledger";
import { CORRECTIONS_DEFAULTS } from "../../src/engine/learn-cfg";
import { memoryHealth, nodeNoteFs } from "../../src/engine/memory-dir";
import { ownCommits } from "../../src/engine/run-commits";
import { checkTrailers, trailerLines, trailerSetFor } from "../../src/engine/trailers";

export const W7_CHECKS = ["sources", "provenance", "run-commits", "trailers", "corrections", "memory-health"] as const;
export type CheckName = (typeof W7_CHECKS)[number];
export interface CheckLine { name: string; ok: boolean; detail: string }

/** Test seams: break one fixture, or make one check throw. */
export interface W7Options { breakTrailers?: boolean; throwIn?: CheckName }

const NOW = Date.parse("2026-11-07T00:00:00Z");
const ORDER = "0123456789abcdef";

interface Fx {
  root: string; repo: string; memDir: string;
  first: string; head: string;
  opts: W7Options;
  ledger: ReturnType<typeof openLedger>;
  read: ReturnType<typeof createGitRead>;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
}

function build(root: string, opts: W7Options): Fx {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "docs", "adr"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "src", "a.ts"), ["one", "two", "three", "four"].join("\n") + "\n");
  writeFileSync(join(repo, "docs", "adr", "0001-first.md"), "# First choice\n\n**Status:** accepted (2026-11-01)\n\nWe chose X.\n");
  writeFileSync(join(repo, "CONTEXT.md"), "# Words\n\n## Section\n\n**Probe**:\nA word for the check. _Avoid_: test\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  const first = git(repo, ["rev-parse", "HEAD"]);
  const set = trailerSetFor({ threadId: 7, todoId: 42, orderId: ORDER, planId: undefined });
  writeFileSync(join(repo, "src", "a.ts"), ["one", "two", "THREE", "four"].join("\n") + "\n");
  git(repo, ["commit", "-q", "-am", "why: change line three", ...(opts.breakTrailers ? [] : trailerLines(set).flatMap((l) => ["--trailer", l]))]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const memDir = join(root, "memory");
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, "MEMORY.md"), ["- [One](one.md) first", "- [Two](two.md) second", "- [Three](three.md) third"].join("\n") + "\n");
  writeFileSync(join(memDir, "one.md"), "---\nname: one\ndescription: Always check first\nmetadata:\n  type: feedback\n---\nCheck before you ship.\n");
  return { root, repo, memDir, first, head, opts, ledger: openLedger(":memory:"), read: createGitRead({ timeoutMs: 15000 }) };
}

const pass = (name: string, detail: string): CheckLine => ({ name, ok: true, detail });
const fail = (name: string, detail: string): CheckLine => ({ name, ok: false, detail });
function need(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }

async function sources(f: Fx): Promise<string> {
  const adr = parseAdr("docs/adr/0001-first.md", git(f.repo, ["show", "HEAD:docs/adr/0001-first.md"]));
  need(adr.status === "accepted" && adr.number === "0001", `ADR parsed as ${adr.status}/${adr.number}`);
  const terms = parseTerms("CONTEXT.md", git(f.repo, ["show", "HEAD:CONTEXT.md"]));
  need(terms.some((t) => t.term === "Probe" && t.text.includes("_Avoid_")), "term Probe not found with its Avoid line");
  const log = await f.read.git(f.repo, ["log", "--no-merges", "--name-only", `--format=${COMMIT_LOG_FORMAT}`]);
  need(log.ok, "git log failed");
  const commits = parseCommitLog(log.out);
  need(commits.length === 2, `expected 2 commits, got ${commits.length}`);
  need(commits.every((c) => !c.author.includes("@")), "an author e-mail leaked");
  const note = parseMemoryNote("one.md", await Bun.file(join(f.memDir, "one.md")).text());
  need(note.type === "feedback" && note.description === "Always check first", "note front matter not parsed");
  return "ADR, term, 2 commits and a note parsed";
}

async function provenance(f: Fx): Promise<string> {
  const refs = findCodeRefs("see src/a.ts:3-3 for the reason", "repo", "/home");
  need(refs.length === 1 && refs[0]!.path === "src/a.ts" && refs[0]!.from === 3, "code ref not found");
  const lines = (rev: string): string[] => git(f.repo, ["show", `${rev}:src/a.ts`]).split("\n");
  const changed = lineWindowState(lines(f.first), lines("HEAD"), 3, 3);
  need(changed.state === "changed", `edited line is ${changed.state}`);
  const same = lineWindowState(lines(f.first), lines("HEAD"), 1, 2);
  need(same.state === "ok", `untouched lines are ${same.state}`);
  return "an edited line is stale, an untouched one is not";
}

async function runCommits(f: Fx): Promise<string> {
  const own = await ownCommits(f.read, f.repo, { start: f.first, end: f.head, since: 0 });
  need(own !== undefined && own.length === 1 && own[0]!.sha === f.head, "run commits not read");
  const rows = own.map((c) => ({ folder: f.repo, sha: c.sha, orderId: ORDER, todoId: 42, threadId: 7, committedAt: c.at, at: NOW }));
  need(f.ledger.recordRunCommits(rows) === 1, "row not recorded");
  need(f.ledger.recordRunCommits(rows) === 0, "a repeat recorded a second row");
  need(f.ledger.runCommitsOf(f.repo, [f.head]).length === 1, "row not read back");
  return "1 commit recorded once and read back";
}

async function trailers(f: Fx): Promise<string> {
  const own = await ownCommits(f.read, f.repo, { start: f.first, end: f.head, since: 0 });
  need(own !== undefined, "run commits not read");
  const res = checkTrailers(own, trailerSetFor({ threadId: 7, todoId: 42, orderId: ORDER }));
  need(res.ok.length === 1 && res.missing.length === 0, `trailers: ok ${res.ok.length}, missing ${res.missing.length}`);
  return "the run's commit carries the exact Neo trailers";
}

async function corrections(f: Fx): Promise<string> {
  const pattern = correctionPattern("Bash", { command: "git push origin main" }, f.repo);
  const key = groupKey({ kind: "deny", project: "repo", tool: "Bash", pattern });
  for (const at of [NOW - 2000, NOW - 1000]) f.ledger.recordCorrection({ kind: "deny", project: "repo", tool: "Bash", pattern, groupKey: key, at });
  const rows: CorrectionRow[] = f.ledger.correctionsSince(0);
  const groups = reviewCandidates(rows, [], CORRECTIONS_DEFAULTS, NOW);
  need(groups.length === 1 && groups[0]!.rows.length === 2, `expected 1 group of 2, got ${groups.length}`);
  const ids = rows.map((r) => r.id);
  const res = checkRuleProposal(
    { project: "repo", kind: "rule_line", rule: { file: ".claude/rules/push.md", text: "Never push without approval." }, why: "pushes were denied twice", evidence: ids },
    { cfg: CORRECTIONS_DEFAULTS, now: NOW, policyRules: false, rows: new Map(rows.map((r) => [r.id, r])), gateIds: new Set(ids), proposals: [], raisedThisRun: 0 },
  );
  need(res.ok, res.ok ? "" : `proposal refused: ${res.reason}`);
  return `2 denies grouped, proposal ${res.ok ? res.hash.slice(0, 8) : ""} valid`;
}

async function health(f: Fx): Promise<string> {
  const tight = memoryHealth(f.memDir, nodeNoteFs, { maxLines: 2, maxBytes: 25000, nearRatio: 0.9 });
  need(tight.index.state === "over" && tight.index.notLoadedLines === 1, `tight limit gives ${tight.index.state}`);
  need(tight.dangling.length === 2, `expected 2 dangling links, got ${tight.dangling.length}`);
  const roomy = memoryHealth(f.memDir, nodeNoteFs, { maxLines: 200, maxBytes: 25000, nearRatio: 0.9 });
  need(roomy.index.state === "ok", `roomy limit gives ${roomy.index.state}`);
  return "index over a tight limit, ok under the real one";
}

const RUN: Record<CheckName, (f: Fx) => Promise<string>> = {
  sources, provenance, "run-commits": runCommits, trailers, corrections, "memory-health": health,
};

/** Run every check on fresh fixtures. Never throws: a failing or throwing check is one failed line. */
export async function runW7Check(opts: W7Options = {}): Promise<CheckLine[]> {
  const root = mkdtempSync(join(tmpdir(), "w7-check-"));
  const lines: CheckLine[] = [];
  try {
    const fx = build(root, opts);
    for (const name of W7_CHECKS) {
      try {
        if (opts.throwIn === name) throw new Error("forced failure");
        lines.push(pass(name, await RUN[name](fx)));
      } catch (e) {
        lines.push(fail(name, (e as Error).message));
      }
    }
  } catch (e) {
    const done = new Set(lines.map((l) => l.name));
    for (const name of W7_CHECKS) if (!done.has(name)) lines.push(fail(name, `setup failed: ${(e as Error).message}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return lines;
}

export const formatLines = (lines: CheckLine[]): string[] => lines.map((l) => `${l.ok ? "PASS" : "FAIL"} ${l.name}: ${l.detail}`);

if (import.meta.main) {
  const lines = await runW7Check();
  for (const l of formatLines(lines)) console.log(l);
  process.exit(lines.every((l) => l.ok) ? 0 : 1);
}

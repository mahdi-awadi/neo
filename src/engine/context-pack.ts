/**
 * Plan P2 2.9 (ADR-0122): the context pack. Before a fresh own-work dispatch the engine writes
 * `.neo/scratch/context-pack.md` from facts only, so the lead and its planner skip their first search turns:
 *  - the files past orders on this topic touched (task history keyword search, no embedding, then `git show` of the
 *    commits those orders made),
 *  - the last commits on those files,
 *  - the open project notes (the notes block the brief already carries; never read twice),
 *  - the checks to run, from `.neo/checks.json`.
 * No model call. The folder is kept out of git through the local exclude file (never `.gitignore`); when that fails, no
 * pack is written. Any failure skips the pack: it never blocks a launch.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git as gitRead, type GitRunner } from "./git-read";
import { ensureLocalExclude } from "./git-local-exclude";
import { CHECKS_PATH, parseChecksFile } from "./verify-policy";
import type { HistoryQuery, HistoryResult } from "./history/search";
import type { LeadsCfg } from "./leads-cfg";
import { schemaFactLine, type SchemaFact } from "./source-record";

export const CONTEXT_PACK_PATH = ".neo/scratch/context-pack.md";
/** The local exclude line (anchored to the repository root). */
const EXCLUDE_LINE = "/.neo/scratch/";
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const TOPIC_MAX = 200;

export interface PackFacts {
  project: string;
  paths: string[];
  commits: Array<{ sha: string; subject: string }>;
  notes?: string;
  checks: string[];
  schemaFacts?: readonly SchemaFact[];
}

export interface PackDeps {
  /** Optional project schema readings generated for this dispatch. No source fetch in the pack. */
  schemaFacts?: readonly SchemaFact[];
  /** The task history search; absent = no history (no paths, no commits). */
  search?: (q: HistoryQuery) => Promise<HistoryResult>;
  git?: GitRunner;
  readText?: (path: string) => string | undefined;
  exists?: (path: string) => boolean;
  write?: (path: string, text: string) => void;
  exclude?: (folder: string, line: string) => { error: string } | undefined;
}

/** The search text: the brief's first line, flattened and cut. */
export function packTopic(task: string): string {
  const first = task.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return first.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, TOPIC_MAX).trim();
}

/** The commit shas the hits name: each hit's run commits, and a `commit:<project>/<sha>` ref itself. Order kept. */
function hitCommits(r: HistoryResult): string[] {
  const out: string[] = [];
  for (const h of r.hits) {
    for (const c of h.commits) out.push(c);
    const m = /^commit:[^/]+\/([0-9a-f]{7,40})$/i.exec(h.ref);
    if (m) out.push(m[1]!);
  }
  return [...new Set(out.filter((s) => SHA_RE.test(s)))];
}

/** The facts of the pack. Each source that fails gives nothing; never throws. */
export async function gatherPackFacts(
  folder: string, project: string, task: string, cfg: LeadsCfg["contextPack"], d: PackDeps & { notes?: string } = {},
): Promise<PackFacts> {
  const run = d.git ?? gitRead;
  const exists = d.exists ?? existsSync;
  const facts: PackFacts = { project, paths: [], commits: [], checks: [], ...(d.notes ? { notes: d.notes.trim() } : {}) };
  if (d.schemaFacts) facts.schemaFacts = d.schemaFacts.filter((f) => f.record?.project === project);
  const topic = packTopic(task);
  if (d.search && topic) {
    try {
      const r = await d.search({ query: topic, project, kinds: ["todo", "result", "commit"], limit: 10, meaning: false });
      const count = new Map<string, number>();
      for (const sha of r.ok ? hitCommits(r).slice(0, cfg.maxCommits) : []) {
        const names = run(folder, ["show", "--name-only", "--format=", "--no-renames", sha]);
        for (const p of (names ?? "").split("\n").map((l) => l.trim()).filter(Boolean)) count.set(p, (count.get(p) ?? 0) + 1);
      }
      facts.paths = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p).filter((p) => exists(join(folder, p))).slice(0, cfg.maxPaths);
    } catch { facts.paths = []; }
  }
  if (facts.paths.length) {
    const log = run(folder, ["log", `-n${cfg.maxCommits}`, "--format=%h %s", "--", ...facts.paths]);
    facts.commits = (log ?? "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const i = l.indexOf(" ");
      return i > 0 ? { sha: l.slice(0, i), subject: l.slice(i + 1) } : { sha: l, subject: "" };
    });
  }
  try {
    const text = (d.readText ?? ((p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined)))(join(folder, CHECKS_PATH));
    const parsed = text !== undefined ? parseChecksFile(text) : undefined;
    if (parsed && !("error" in parsed)) {
      facts.checks = parsed.checks.map((c) => `${c.name}: ${Array.isArray(c.run) ? c.run.join(" ") : c.run}`);
    }
  } catch { /* no checks */ }
  return facts;
}

/** The pack text. Pure. Cut at `maxChars` with a marker. */
export function renderContextPack(f: PackFacts, maxChars: number): string {
  const lines = [
    `# Context pack (Neo) — ${f.project}`,
    "Written by the engine from facts before this order started (no model call). It is a starting map, not an order: check it against the code.",
    "",
    "## Files past orders on this topic touched",
    ...(f.paths.length ? f.paths.map((p) => `- ${p}`) : ["- none found"]),
    "",
    "## Last commits on those files",
    ...(f.commits.length ? f.commits.map((c) => `- ${c.sha} ${c.subject}`) : ["- none"]),
    "",
    "## Checks to run (.neo/checks.json)",
    ...(f.checks.length ? f.checks.map((c) => `- ${c}`) : ["- none declared"]),
  ];
  const schemas = f.schemaFacts?.flatMap((s) => schemaFactLine(f.project, s));
  if (schemas?.length) lines.push("", "## Package schema evidence", ...schemas);
  if (f.notes) lines.push("", "## Open project notes", f.notes);
  const text = `${lines.join("\n")}\n`;
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 20))}\n… (cut)\n`;
}

/** Write the pack into the run folder. Returns the relative path, or why it was skipped. Never throws. */
export async function writeContextPack(
  folder: string, project: string, task: string, cfg: LeadsCfg["contextPack"], d: PackDeps & { notes?: string } = {},
): Promise<{ path: string } | { skipped: string }> {
  try {
    const ex = (d.exclude ?? ensureLocalExclude)(folder, EXCLUDE_LINE);
    if (ex) return { skipped: ex.error };
    const facts = await gatherPackFacts(folder, project, task, cfg, d);
    const target = join(folder, CONTEXT_PACK_PATH);
    (d.write ?? ((p: string, t: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); }))(target, renderContextPack(facts, cfg.maxChars));
    return { path: CONTEXT_PACK_PATH };
  } catch (e) {
    return { skipped: (e as Error).message };
  }
}

/** The brief line that names the pack (only when it was written). */
export const CONTEXT_PACK_LINE =
  `Context pack: ${CONTEXT_PACK_PATH} lists the files past orders on this topic touched, the last commits there, the open notes and the checks. Read it before you search, and give its path to the planner.`;

/** The planner's extra line when the pack exists (it does not see the lead's brief). */
export const PLANNER_PACK_LINE = `When the lead names ${CONTEXT_PACK_PATH}, read it first: it is the engine's map of the files, commits, notes and checks for this topic.`;

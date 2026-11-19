// The change gate (ADR-0114 T9, spec section 11). A commit that touches a watched worker surface must carry a
// replay comparison or an exemption. `checkCommit` is pure; the CLI reads git, the message, config.json and
// the ledger (plain read-only bun:sqlite: never openLedger, never a migration).
//
//   bun --no-env-file tools/change-gate.ts msg <message-file>     (the commit-msg hook: exit 1 blocks)
//   bun --no-env-file tools/change-gate.ts range <a>..<b>         (audit: prints, never blocks)
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readChangeGateCfg, readGoldenCfg, type ChangeGateMode } from "../src/engine/efficiency-cfg";
import { harnessKey, parseComparisonId } from "../src/engine/golden";

export interface Surface { name: string; globs: string[]; lines?: string }
export interface FileDiff { path: string; diff: string }
export interface GateInput { message: string; files: FileDiff[] }
/** `baseline` = some harness covers every golden entry of the cohort; `full` = their keys. */
export interface Coverage { cohort: string; baseline: boolean; full: string[] }
export interface GateResult { level: "pass" | "warn" | "block"; messages: string[] }

const PASS: GateResult = { level: "pass", messages: [] };
const MIN_REASON = 20;

const changedLines = (diff: string): string[] =>
  diff.split("\n").filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"));

function hits(input: GateInput, surfaces: Surface[]): { names: string[]; files: FileDiff[] } {
  const names = new Set<string>();
  const files: FileDiff[] = [];
  for (const f of input.files) {
    for (const s of surfaces) {
      if (!s.globs.some((g) => new Bun.Glob(g).match(f.path))) continue;
      if (s.lines && !changedLines(f.diff).some((l) => new RegExp(s.lines!).test(l))) continue;
      names.add(s.name);
      if (!files.includes(f)) files.push(f);
    }
  }
  return { names: [...names], files };
}

const trailers = (message: string, key: string): string[] =>
  message.split("\n").map((l) => new RegExp(`^${key}:\\s*(.+?)\\s*$`).exec(l)?.[1]).filter((v): v is string => v !== undefined);

export function checkCommit(input: GateInput, surfaces: Surface[], mode: ChangeGateMode, coverage: Coverage | undefined): GateResult {
  if (mode === "off") return PASS;
  const hit = hits(input, surfaces);
  if (hit.names.length === 0) return PASS;
  const what = `watched surface: ${hit.names.join(", ")}`;
  // A failure blocks only once a baseline exists and the mode is auto (spec section 11); else it warns.
  const fail = (why: string, fix: string): GateResult => ({
    level: mode === "auto" && coverage?.baseline ? "block" : "warn",
    messages: [`change gate: ${what}. ${why} ${fix}`],
  });
  const FIX = "Add `Replay-Compare: <cohort>@<harnessA>..<harnessB>` (message or staged ADR/spec), or `Replay-Exempt: removal | behind-knob <key> | not-worker-behaviour: <reason, 20+ chars>`.";

  const exempts = trailers(input.message, "Replay-Exempt");
  for (const ex of exempts) {
    if (ex === "removal") {
      if (hit.files.every((f) => changedLines(f.diff).every((l) => l.startsWith("-")))) return PASS;
      return fail("Replay-Exempt: removal, but a hunk adds lines.", "Remove the trailer or add a comparison.");
    }
    const knob = /^behind-knob\s+(\S+)$/.exec(ex)?.[1];
    if (knob) {
      const cfg = input.files.find((f) => f.path === "docs/CONFIG.md");
      if (cfg && changedLines(cfg.diff).some((l) => l.startsWith("+") && l.includes(knob))) return PASS;
      return fail(`Replay-Exempt: behind-knob ${knob}, but docs/CONFIG.md adds no line with that key.`, "Document the knob in docs/CONFIG.md.");
    }
    const reason = /^not-worker-behaviour:\s*(.*)$/.exec(ex)?.[1];
    if (reason !== undefined) {
      if (reason.trim().length >= MIN_REASON) return PASS;
      return fail(`The not-worker-behaviour reason is under ${MIN_REASON} characters.`, "Say why in 20 or more characters.");
    }
  }

  const ids = [
    ...trailers(input.message, "Replay-Compare"),
    ...input.files
      .filter((f) => /^docs\/(adr|superpowers\/specs)\/[^/]+\.md$/.test(f.path))
      .flatMap((f) => changedLines(f.diff).filter((l) => l.startsWith("+")).map((l) => /Replay-Compare:\s*(\S+)/.exec(l)?.[1]).filter((v): v is string => !!v)),
  ];
  if (ids.length === 0) return fail("No Replay-Compare or Replay-Exempt.", FIX);
  for (const id of ids) {
    const p = parseComparisonId(id);
    if (!p) return fail(`"${id}" is not a comparison id.`, "Use <cohort>@<harnessA>..<harnessB> from `tools/replay.ts compare`.");
    if (coverage && (p.cohort !== coverage.cohort || !coverage.full.includes(p.a) || !coverage.full.includes(p.b))) {
      return fail(`"${id}" names a harness without full coverage of ${coverage.cohort}.`, "Compare two harnesses that ran every golden entry.");
    }
    return PASS;
  }
  return PASS;
}

// ---- CLI side: git, config, ledger ---------------------------------------------------------------------------

/** Split a unified diff into per-file diffs (the new path names the file). */
export function splitDiff(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  for (const part of text.split(/^diff --git /m).slice(1)) {
    const path = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? /^a\/(\S+) b\//.exec(part)?.[1];
    if (path) out.push({ path, diff: part });
  }
  return out;
}

function git(repo: string, args: string[]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Full-coverage harnesses of the cohort, from the ledger read-only. Undefined = no ledger or not readable. */
export function readCoverage(ledgerPath: string, cohort: string): Coverage | undefined {
  if (!existsSync(ledgerPath)) return undefined;
  try {
    const db = new Database(ledgerPath, { readonly: true });
    try {
      const entries = (db.query("SELECT DISTINCT todo_id FROM replay_entries WHERE cohort = ? AND kind = 'golden'").all(cohort) as { todo_id: number }[]).map((r) => r.todo_id);
      if (entries.length === 0) return { cohort, baseline: false, full: [] };
      const rows = db.query("SELECT harness_sha, harness_cfg, todo_id FROM replay_runs WHERE cohort = ? AND grade IS NOT NULL").all(cohort) as { harness_sha: string; harness_cfg: string; todo_id: number }[];
      const byKey = new Map<string, Set<number>>();
      for (const r of rows) {
        const k = harnessKey(r.harness_sha, r.harness_cfg);
        (byKey.get(k) ?? byKey.set(k, new Set()).get(k)!).add(r.todo_id);
      }
      const full = [...byKey].filter(([, t]) => entries.every((e) => t.has(e))).map(([k]) => k);
      return { cohort, baseline: full.length > 0, full };
    } finally { db.close(); }
  } catch { return undefined; }
}

function readGateConfig(repo: string): { mode: ChangeGateMode; cohort: string } {
  let raw: { changeGate?: unknown; replay?: { golden?: unknown } } = {};
  try { raw = JSON.parse(readFileSync(join(repo, "config.json"), "utf8")); } catch { /* defaults */ }
  return { mode: readChangeGateCfg(raw.changeGate).mode, cohort: readGoldenCfg(raw.replay?.golden).cohort };
}

function show(r: GateResult, prefix = ""): void {
  for (const m of r.messages) console.error(prefix + (r.level === "block" ? "BLOCK " : "warn ") + m);
}

export function main(argv: string[]): number {
  const [cmd, arg] = argv;
  const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const surfaces = JSON.parse(readFileSync(join(repo, "tools/change-gate/surfaces.json"), "utf8")) as Surface[];
  const cfg = readGateConfig(repo);
  const ledger = process.env.NEO_LEDGER_PATH ?? join(repo, "data", "ledger.db");
  const coverage = cfg.mode === "off" ? undefined : readCoverage(ledger, cfg.cohort);
  if (cmd === "msg" && arg) {
    const message = readFileSync(arg, "utf8").split("\n").filter((l) => !l.startsWith("#")).join("\n");
    const files = splitDiff(git(repo, ["diff", "--cached", "-U0", "--no-color"]));
    const r = checkCommit({ message, files }, surfaces, cfg.mode, coverage);
    show(r);
    return r.level === "block" ? 1 : 0;
  }
  if (cmd === "range" && arg && arg.includes("..")) {
    console.log(`change gate audit (mode ${cfg.mode}, baseline ${coverage ? (coverage.baseline ? "yes" : "no") : "no readable ledger"})`);
    let flagged = 0;
    const commits = git(repo, ["rev-list", "--reverse", arg]).split("\n").filter(Boolean);
    for (const c of commits) {
      const message = git(repo, ["log", "-1", "--format=%B", c]);
      const files = splitDiff(git(repo, ["show", "--format=", "-U0", "--no-color", c]));
      const r = checkCommit({ message, files }, surfaces, cfg.mode, coverage);
      if (r.level !== "pass") { flagged++; console.log(`${c.slice(0, 8)} ${r.level}: ${r.messages.join(" ")}`); }
    }
    console.log(`${commits.length} commits, ${flagged} would not pass cleanly`);
    return 0;
  }
  console.error("usage: tools/change-gate.ts msg <file> | range <a>..<b>");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

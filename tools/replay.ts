// Replay cohorts from the command line (W4 T24, ADR-0090, spec §10.1). A cohort is a named set of past todos kept
// in the ledger; this tool builds and lists them and prints the report. It never runs a batch: a batch spends
// tokens, so it starts only from the admin `/replay run` and needs `replay.enabled`.
//
//   bun tools/replay.ts cohort add <name> <todoId>[:label] ... [--ledger <path>]
//   bun tools/replay.ts cohort list [--json] [--ledger <path>]
//   bun tools/replay.ts cohort remove <name> <todoId> ... [--ledger <path>]
//   bun tools/replay.ts golden add <cohort> <todoId> [--range <base>..<head>] [--size quick|standard|big] [--ledger <path>]
//   bun tools/replay.ts golden list <cohort> [--json] [--ledger <path>]
//   bun tools/replay.ts golden remove <cohort> <todoId> [--ledger <path>]
//   bun tools/replay.ts golden report <cohort> [--batch <id>] [--json] [--ledger <path>]
//   bun tools/replay.ts golden compare <cohort> <harnessA> <harnessB> [--json] [--ledger <path>]
//   bun tools/replay.ts report <name> [--batch <id>] [--json] [--ledger <path>]
//
// `golden` (ADR-0114 T6) proves a past todo's tests in clean worktrees and keeps the overlay under `verify.heldOut.root`;
// it needs ledger v31 and refuses an older one BEFORE the ledger is opened (opening would migrate). `golden list` never
// prints the order text.
// The tool never migrates: it refuses a ledger that is not at the code's newest version (start the engine first).
// `cohort list` and `report` open the ledger read-only. `cohort add` goes through `buildEntry` (the same facts the engine uses); a todo that lacks a verdict, a base or a
// policy is skipped with its reason and the exit code is 1. `report` is read-only. Labels: bug, feature,
// cross-service, no-defect, other (default other).
import { LEDGER_PATH, openLedger, type Ledger } from "../src/engine/ledger";
import { replayReportOf } from "../src/engine/commands";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { loadConfig } from "../src/config";
import { entryToGoldenRow, findSource, goldenFromRow, proveEntry, realProofDeps, storeOverlay, type GoldenEntry, type GoldenLedger, type ProofDeps } from "../src/engine/golden";
import { ORDER_SIZES, type OrderSize } from "../src/engine/order-size";
import type { ResolvedPolicy } from "../src/engine/verify-policy";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { readGoldenCfg } from "../src/engine/efficiency-cfg";
import { compareHarnesses, goldenReportOf, renderGolden } from "../src/engine/golden-report";
import { buildEntry, entryToRow, renderReport, REPLAY_LABELS, type ReplayLabel } from "../src/engine/replay";

const USAGE = [
  "usage: bun tools/replay.ts cohort add <name> <todoId>[:label] ... | cohort list [--json] | cohort remove <name> <todoId> ...",
  "       bun tools/replay.ts report <name> [--batch <id>] [--json]      (add --ledger <path> to use another ledger)",
].join("\n");
/** The label an entry gets when the operator names none. */
const DEFAULT_LABEL: ReplayLabel = "other";

export interface ToolArgs { words: string[]; ledgerPath: string; json: boolean; batch?: string; range?: string; size?: string }

export function parseArgs(argv: string[]): ToolArgs | { error: string } {
  const out: ToolArgs = { words: [], ledgerPath: LEDGER_PATH, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") out.json = true;
    else if (a === "--ledger" || a === "--batch" || a === "--range" || a === "--size") {
      const v = argv[++i];
      if (!v) return { error: `${a} needs a value. ${USAGE}` };
      if (a === "--ledger") out.ledgerPath = v;
      else if (a === "--batch") out.batch = v;
      else if (a === "--range") out.range = v;
      else out.size = v;
    } else if (a.startsWith("--")) return { error: `unknown flag ${a}. ${USAGE}` };
    else out.words.push(a);
  }
  return out;
}

export interface ToolDeps {
  ledger: Pick<Ledger, "putReplayEntry" | "replayEntries" | "removeReplayEntry" | "cohorts" | "replayRuns"> &
    Parameters<typeof buildEntry>[0];
  build?: typeof buildEntry;
  now?: () => number;
}
export interface ToolResult { code: number; out: string }

const fail = (out: string): ToolResult => ({ code: 1, out });
const isId = (s: string): boolean => /^\d+$/.test(s);

/** Run one tool command. Never throws: every failure is a result with exit code 1. */
export function runReplayTool(argv: string[], d: ToolDeps): ToolResult {
  const a = parseArgs(argv);
  if ("error" in a) return fail(a.error);
  const [cmd, sub, name, ...rest] = a.words;
  try {
    if (cmd === "cohort" && sub === "list") {
      const rows = d.ledger.cohorts();
      if (a.json) return { code: 0, out: JSON.stringify(rows, null, 2) };
      return { code: 0, out: rows.length ? rows.map((r) => `${r.cohort}: ${r.entries} ${r.entries === 1 ? "entry" : "entries"}`).join("\n") : "No cohorts." };
    }
    if (cmd === "cohort" && sub === "add") {
      if (!name || rest.length === 0) return fail(USAGE);
      const build = d.build ?? buildEntry;
      const now = (d.now ?? Date.now)();
      const lines: string[] = [];
      let skipped = 0;
      for (const spec of rest) {
        const [id, label = DEFAULT_LABEL] = spec.split(":");
        if (!isId(id!)) return fail(`"${spec}" is not <todoId>[:label]. ${USAGE}`);
        if (!(REPLAY_LABELS as readonly string[]).includes(label)) return fail(`unknown label "${label}" (${REPLAY_LABELS.join(", ")})`);
        const e = build(d.ledger, name, Number(id), label as ReplayLabel);
        if ("skip" in e) { skipped++; lines.push(`skipped #${id}: ${e.skip}`); continue; }
        d.ledger.putReplayEntry(entryToRow(e, now));
        lines.push(`added #${id} (${label}) to ${name}`);
      }
      return { code: skipped > 0 ? 1 : 0, out: lines.join("\n") };
    }
    if (cmd === "cohort" && sub === "remove") {
      if (!name || rest.length === 0 || !rest.every(isId)) return fail(USAGE);
      for (const id of rest) d.ledger.removeReplayEntry(name, Number(id));
      return { code: 0, out: `removed ${rest.length} from ${name}` };
    }
    if (cmd === "report" && sub && !name) {
      const report = replayReportOf(d.ledger, sub, a.batch);
      return { code: 0, out: a.json ? JSON.stringify(report, null, 2) : renderReport(report) };
    }
  } catch (e) {
    return fail(`replay tool failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return fail(USAGE);
}

/** Whether a command writes the ledger: `cohort add|remove` and `golden add|remove` do. */
export function writesLedger(words: string[]): boolean {
  return (words[0] === "cohort" || words[0] === "golden") && (words[1] === "add" || words[1] === "remove");
}

// ---------------------------------------------------------------------------------------------------------
// golden (ADR-0114 T6)

/** The first ledger version that has golden rows (replay_entries.kind, head_sha, overlay). */
export const GOLDEN_MIN_LEDGER = 31;
const GOLDEN_USAGE = "usage: bun tools/replay.ts golden add <cohort> <todoId> [--range <base>..<head>] [--size quick|standard|big] | golden list <cohort> [--json] | golden remove <cohort> <todoId> | golden report <cohort> [--batch <id>] [--json] | golden compare <cohort> <A> <B> [--json]";
const KEY_RE = /^\d+-[0-9a-f]{12}$/;

/** Why a golden command cannot use this ledger, read with plain read-only sqlite so nothing migrates. */
export function goldenLedgerProblem(path: string): string | undefined {
  let version: number;
  try {
    const db = new Database(path, { readonly: true });
    try { version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version; } finally { db.close(); }
  } catch (e) {
    return `cannot read the ledger version: ${e instanceof Error ? e.message : String(e)}`;
  }
  return version < GOLDEN_MIN_LEDGER ? `the ledger is at v${version}; golden needs v${GOLDEN_MIN_LEDGER} or newer (start the engine to migrate it)` : undefined;
}

export interface GoldenToolDeps {
  /** `verify.heldOut.root`: the overlay store lives under `<root>/.golden/`. */
  root: string;
  ledger: GoldenLedger & Pick<Ledger, "putGoldenEntry" | "goldenEntries" | "removeReplayEntry" | "acceptedPolicy" | "replayRuns" | "replaySpendGroups">;
  /** The proof seams for a project folder and its accepted policy. */
  proof: (folder: string, policy: ResolvedPolicy | undefined) => ProofDeps;
  now?: () => number;
}

/** `golden add|list|remove`. Never throws: every failure is a result with exit code 1. */
export async function runGoldenTool(argv: string[], d: GoldenToolDeps): Promise<ToolResult> {
  const a = parseArgs(argv);
  if ("error" in a) return fail(a.error);
  const [cmd, sub, cohort, todo] = a.words;
  if (cmd !== "golden" || !cohort) return fail(GOLDEN_USAGE);
  try {
    if (sub === "report" && a.words.length === 3) {
      const rep = goldenReportOf(d.ledger, cohort, a.batch);
      if (!rep) return fail(`no golden entries in ${cohort}`);
      return { code: 0, out: a.json ? JSON.stringify(rep, null, 2) : renderGolden(rep) };
    }
    if (sub === "compare" && a.words.length === 5) {
      const rep = goldenReportOf(d.ledger, cohort);
      if (!rep) return fail(`no golden entries in ${cohort}`);
      const c = compareHarnesses(rep, a.words[3]!, a.words[4]!);
      if ("problem" in c) return fail(`compare refused: ${c.problem}`);
      return { code: 0, out: a.json ? JSON.stringify(c, null, 2) : renderGolden(c) };
    }
    if (sub === "list" && a.words.length === 3) {
      const rows = d.ledger.goldenEntries(cohort).map(goldenFromRow).filter((e): e is GoldenEntry => e !== undefined).map((e) => ({
        id: e.todoId, size: e.size, baseClass: e.overlay.baseClass, testFiles: e.overlay.files.map((f) => f.path), symbols: e.overlay.symbols,
      }));
      if (a.json) return { code: 0, out: JSON.stringify(rows, null, 2) };
      return { code: 0, out: rows.length ? rows.map((r) => `#${r.id} ${r.size} ${r.baseClass} tests: ${r.testFiles.join(", ")} symbols: ${r.symbols.join(", ") || "-"}`).join("\n") : "No golden entries." };
    }
    if (sub === "remove" && a.words.length === 4 && todo && isId(todo)) {
      const row = d.ledger.goldenEntries(cohort).find((r) => r.todoId === Number(todo));
      if (!row) return fail(`no golden entry #${todo} in ${cohort}`);
      const key = goldenFromRow(row)?.overlay.key;
      d.ledger.removeReplayEntry(cohort, Number(todo));
      if (key && KEY_RE.test(key)) rmSync(join(d.root, ".golden", key), { recursive: true, force: true });
      return { code: 0, out: `removed #${todo} from ${cohort}` };
    }
    if (sub === "add" && a.words.length === 4 && todo && isId(todo)) {
      let named: { base: string; head: string } | undefined;
      if (a.range !== undefined) {
        const m = /^([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})$/.exec(a.range);
        if (!m) return fail(`--range must be <base>..<head> (hex shas). ${GOLDEN_USAGE}`);
        named = { base: m[1]!, head: m[2]! };
      }
      if (a.size !== undefined && !(ORDER_SIZES as readonly string[]).includes(a.size)) return fail(`--size must be one of ${ORDER_SIZES.join(", ")}`);
      const src = findSource(d.ledger, Number(todo), named);
      if ("reject" in src) return fail(`rejected #${todo}: ${src.reject}`);
      const stored = d.ledger.acceptedPolicy(src.folder);
      const policy = stored ? (stored.body as ResolvedPolicy) : undefined;
      if (!stored) return fail(`rejected #${todo}: no accepted policy for ${src.folder}; declare reproduce in .neo/checks.json`);
      const size = (a.size as OrderSize | undefined) ?? src.size;
      const proved = await proveEntry({ ...src, size }, d.proof(src.folder, policy));
      if ("reject" in proved) return fail(`rejected #${todo}: ${proved.reject}`);
      storeOverlay(d.root, proved.overlay, proved.bytes);
      const entry: GoldenEntry = {
        cohort, todoId: src.todoId, label: src.workKind, project: src.project, folder: src.folder, workKind: src.workKind, size,
        brief: src.brief, baseSha: src.baseSha, headSha: src.headSha, policyHash: stored.hash, verifyMode: "observe",
        orderIds: src.orderIds, how: src.how, overlay: proved.overlay,
      };
      d.ledger.putGoldenEntry(entryToGoldenRow(entry, (d.now ?? Date.now)()));
      return { code: 0, out: `added #${todo} to ${cohort}: ${size}, ${proved.overlay.baseClass}, key ${proved.overlay.key}` };
    }
  } catch (e) {
    return fail(`golden tool failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return fail(GOLDEN_USAGE);
}

/** Open the ledger for this command without migrating it: read-only unless the command writes. A ledger that is not at
 *  the code's newest version is refused (the error says to start the engine, which migrates). */
export function openToolLedger(a: ToolArgs, open: typeof openLedger = openLedger): Ledger {
  return open(a.ledgerPath, writesLedger(a.words) ? { noMigrate: true } : { readonly: true });
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(args.error);
    process.exit(1);
  }
  let ledger: Ledger;
  try {
    if (args.words[0] === "golden") {
      const problem = goldenLedgerProblem(args.ledgerPath);
      if (problem) throw new Error(problem);
    }
    ledger = openToolLedger(args);
  } catch (e) {
    console.error(`replay tool: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  let res: ToolResult;
  if (args.words[0] === "golden") {
    const cfg = loadConfig();
    const verify = cfg.verify ?? DEFAULT_VERIFY_CFG;
    const golden = cfg.replay?.golden ?? readGoldenCfg(undefined);
    res = await runGoldenTool(process.argv.slice(2), {
      root: verify.heldOut.root, ledger,
      proof: (folder, policy) => realProofDeps(folder, policy, verify, golden),
    });
  } else res = runReplayTool(process.argv.slice(2), { ledger });
  (res.code === 0 ? console.log : console.error)(res.out);
  process.exit(res.code);
}

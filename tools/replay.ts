// Replay cohorts from the command line (W4 T24, ADR-0090, spec §10.1). A cohort is a named set of past todos kept
// in the ledger; this tool builds and lists them and prints the report. It never runs a batch: a batch spends
// tokens, so it starts only from the admin `/replay run` and needs `replay.enabled`.
//
//   bun tools/replay.ts cohort add <name> <todoId>[:label] ... [--ledger <path>]
//   bun tools/replay.ts cohort list [--json] [--ledger <path>]
//   bun tools/replay.ts cohort remove <name> <todoId> ... [--ledger <path>]
//   bun tools/replay.ts report <name> [--batch <id>] [--json] [--ledger <path>]
//
// The tool never migrates: it refuses a ledger that is not at the code's newest version (start the engine first).
// `cohort list` and `report` open the ledger read-only. `cohort add` goes through `buildEntry` (the same facts the engine uses); a todo that lacks a verdict, a base or a
// policy is skipped with its reason and the exit code is 1. `report` is read-only. Labels: bug, feature,
// cross-service, no-defect, other (default other).
import { LEDGER_PATH, openLedger, type Ledger } from "../src/engine/ledger";
import { replayReportOf } from "../src/engine/commands";
import { buildEntry, entryToRow, renderReport, REPLAY_LABELS, type ReplayLabel } from "../src/engine/replay";

const USAGE = [
  "usage: bun tools/replay.ts cohort add <name> <todoId>[:label] ... | cohort list [--json] | cohort remove <name> <todoId> ...",
  "       bun tools/replay.ts report <name> [--batch <id>] [--json]      (add --ledger <path> to use another ledger)",
].join("\n");
/** The label an entry gets when the operator names none. */
const DEFAULT_LABEL: ReplayLabel = "other";

export interface ToolArgs { words: string[]; ledgerPath: string; json: boolean; batch?: string }

export function parseArgs(argv: string[]): ToolArgs | { error: string } {
  const out: ToolArgs = { words: [], ledgerPath: LEDGER_PATH, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") out.json = true;
    else if (a === "--ledger" || a === "--batch") {
      const v = argv[++i];
      if (!v) return { error: `${a} needs a value. ${USAGE}` };
      if (a === "--ledger") out.ledgerPath = v;
      else out.batch = v;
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

/** Whether a command writes the ledger: only `cohort add` and `cohort remove` do. */
export function writesLedger(words: string[]): boolean {
  return words[0] === "cohort" && (words[1] === "add" || words[1] === "remove");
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
    ledger = openToolLedger(args);
  } catch (e) {
    console.error(`replay tool: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const res = runReplayTool(process.argv.slice(2), { ledger });
  (res.code === 0 ? console.log : console.error)(res.out);
  process.exit(res.code);
}

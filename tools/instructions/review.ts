// Quarterly instructions review (spec 2026-12-10, Design F). Two subcommands:
//   check   goal of the loop: passes when docs/reviews/instructions-<YYYY>-Q<n>.md exists for the CURRENT
//           quarter (UTC). Exit 0 = yes; non-zero = one clear line on stderr.
//   inputs  what the review worker reads: repo CLAUDE.md, AGENTS.md, the rendered standing rules per size,
//           where docs-audit and memory-health findings are, ~/.claude/CLAUDE.md (flag only), MEMORY.md (read only).
// The pure functions take the clock and the paths, so tests need no Date.now(). It reads no secret file.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { sizedBrief } from "../../src/engine/brief-sections";
import { ORDER_SIZES } from "../../src/engine/order-size";

/** A file this small is printed whole; a larger one is listed by path and size only. */
const SMALL_FILE_BYTES = 16_000;
const MEMORY_REL = join(".claude", "projects", "-home-neo", "memory", "MEMORY.md");

export interface Quarter {
  year: number;
  quarter: 1 | 2 | 3 | 4;
}

/** The calendar quarter of an instant, in UTC (1 Jan 06:00 UTC is Q1 of the new year). */
export function quarterOf(at: Date): Quarter {
  return { year: at.getUTCFullYear(), quarter: (Math.floor(at.getUTCMonth() / 3) + 1) as Quarter["quarter"] };
}

export function reportName(at: Date): string {
  const { year, quarter } = quarterOf(at);
  return `instructions-${year}-Q${quarter}.md`;
}

export function reportPath(root: string, at: Date): string {
  return join(root, "docs", "reviews", reportName(at));
}

export interface CheckResult {
  ok: boolean;
  /** One line. */
  message: string;
}

/** Passes when this quarter's report exists and is not empty. */
export function checkReport(root: string, at: Date): CheckResult {
  try {
    if (statSync(reportPath(root, at)).size > 0) return { ok: true, message: `ok: ${reportName(at)} exists` };
  } catch {
    // missing: fall through
  }
  return { ok: false, message: `missing: docs/reviews/${reportName(at)} (the review report for this quarter)` };
}

function describeFile(label: string, path: string, note?: string): string {
  const head = `=== ${label}: ${path}${note ? ` (${note})` : ""} ===`;
  if (!existsSync(path)) return `${head}\n(missing)\n`;
  const size = statSync(path).size;
  if (size > SMALL_FILE_BYTES) return `${head}\n${size} bytes; read it with the Read tool\n`;
  return `${head}\n${size} bytes\n${readFileSync(path, "utf8")}\n`;
}

/** The text `inputs` prints. `root` is the repo, `home` the home folder (injected for tests). */
export function renderInputs(root: string, home: string = homedir()): string {
  const parts: string[] = [];
  parts.push(describeFile("repo CLAUDE.md", join(root, "CLAUDE.md")));
  parts.push(describeFile("repo AGENTS.md", join(root, "AGENTS.md")));
  for (const size of ORDER_SIZES) {
    const text = sizedBrief(size, "<the order>");
    parts.push(`=== standing rules: ${size} (rendered brief, ${text.length} chars) ===\n${text}\n`);
  }
  parts.push(
    "=== findings from the engine ===\n" +
      "docs-audit: the engine's docs-audit loop reports stale docs (src/engine/loops.ts, docs-audit); read its latest report in the ledger/console.\n" +
      "memory health: `memory_over_limit` flags MEMORY.md over its limit (console/health report).\n",
  );
  parts.push(describeFile("~/.claude/CLAUDE.md", join(home, ".claude", "CLAUDE.md"), "flag only: report issues, never edit"));
  parts.push(describeFile("MEMORY.md", join(home, MEMORY_REL), "read only"));
  return parts.join("\n");
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../..");
  const cmd = process.argv[2];
  if (cmd === "check") {
    const r = checkReport(root, new Date());
    if (r.ok) console.log(r.message);
    else console.error(r.message);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "inputs") {
    console.log(renderInputs(root));
  } else {
    console.error("usage: bun tools/instructions/review.ts check|inputs");
    process.exit(2);
  }
}

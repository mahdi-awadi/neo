// Read-only Claude transcript audit. No SDK calls, credentials, message text or tool payloads in the report.
// Includes direct Claude Code sessions as well as Neo sessions on this host; not a subscription billing meter.
// bun tools/claude-token-audit.ts [--projects ~/.claude/projects] [--since YYYY-MM-DD] [--json]
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join, relative } from "node:path";

interface Origin { project: string; helper: boolean }
interface Response extends Origin {
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  write1h: number;
  write5m: number;
}
export interface InputStats {
  responses: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  write1h: number;
  write5m: number;
  inputSide: number;
  cacheReadShare: number | null;
  contextP50: number | null;
  contextP90: number | null;
  contextMax: number | null;
  responsesOver200k: number;
  inputShareOver200k: number | null;
}
export interface ClaudeAudit {
  since: string;
  until: string;
  filesRead: number;
  malformedLines: number;
  invalidTimestamps: number;
  total: InputStats;
  byBucket: { main: InputStats; helper: InputStats };
  byProject: Record<string, InputStats>;
  byModel: Record<string, InputStats>;
}

const counters = ["input", "cacheRead", "cacheWrite", "write1h", "write5m"] as const;
const num = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const side = (r: Response): number => r.input + r.cacheRead + r.cacheWrite;

function stats(rows: Response[]): InputStats {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, write1h: 0, write5m: 0 };
  for (const r of rows) for (const k of counters) totals[k] += r[k];
  const contexts = rows.map(side).sort((a, b) => a - b);
  const inputSide = totals.input + totals.cacheRead + totals.cacheWrite;
  return {
    responses: rows.length, ...totals, inputSide,
    cacheReadShare: inputSide ? totals.cacheRead / inputSide : null,
    // Zero-based empirical quantiles; context is input + cache read + cache write, never output.
    contextP50: contexts[Math.floor(contexts.length * 0.5)] ?? null,
    contextP90: contexts[Math.floor(contexts.length * 0.9)] ?? null,
    contextMax: contexts.at(-1) ?? null,
    responsesOver200k: contexts.filter(n => n >= 200_000).length,
    inputShareOver200k: inputSide ? contexts.filter(n => n >= 200_000).reduce((a, b) => a + b, 0) / inputSide : null,
  };
}

/** Match the spend tally's deduplication rule: one model response can occupy several JSONL blocks.
 *  Globally deduplicate copies in forked/resumed transcripts too. Retain only counters and origin metadata.
 *  Output counts are deliberately excluded: streamed assistant output usage can be a placeholder. */
export function createClaudeAudit(since: number, until: number) {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) throw new Error("invalid audit window");
  const responses = new Map<string, Response>();
  let malformedLines = 0;
  let invalidTimestamps = 0;
  return {
    addLine(line: string, origin: Origin): void {
      if (!line.trim()) return;
      let raw: Record<string, unknown>;
      try { raw = obj(JSON.parse(line)); } catch { malformedLines++; return; }
      if (raw.type !== "assistant") return;
      const m = obj(raw.message);
      if (typeof m.id !== "string" || typeof m.model !== "string" || m.model === "<synthetic>" || !m.usage) return;
      const at = typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
      if (!Number.isFinite(at)) { invalidTimestamps++; return; }
      if (at < since || at > until) return;
      const u = obj(m.usage);
      const ttl = obj(u.cache_creation);
      const r: Response = {
        ...origin, model: m.model, input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens), write1h: num(ttl.ephemeral_1h_input_tokens), write5m: num(ttl.ephemeral_5m_input_tokens),
      };
      const key = JSON.stringify([m.model, m.id]);
      const previous = responses.get(key);
      if (previous) for (const k of counters) previous[k] = Math.max(previous[k], r[k]);
      else responses.set(key, r);
    },
    snapshot(): ClaudeAudit {
      const rows = [...responses.values()];
      const group = (key: "model" | "project"): Record<string, InputStats> => {
        const groups = new Map<string, Response[]>();
        for (const r of rows) {
          if (!groups.has(r[key])) groups.set(r[key], []);
          groups.get(r[key])!.push(r);
        }
        return Object.fromEntries([...groups].map(([k, rs]) => [k, stats(rs)] as const).sort((a, b) => b[1].inputSide - a[1].inputSide));
      };
      return {
        since: new Date(since).toISOString(), until: new Date(until).toISOString(), filesRead: 0,
        malformedLines, invalidTimestamps, total: stats(rows),
        byBucket: { main: stats(rows.filter(r => !r.helper)), helper: stats(rows.filter(r => r.helper)) },
        byProject: group("project"), byModel: group("model"),
      };
    },
  };
}

export async function scanClaudeAudit(root: string, since: number, until: number): Promise<ClaudeAudit> {
  const audit = createClaudeAudit(since, until);
  let filesRead = 0;
  // Known SDK layout only. No mtime shortcut: a restored transcript can have older filesystem times.
  // A read failure rejects the scan; incomplete coverage must not look like lower usage.
  for (const pattern of ["*/*.jsonl", "*/*/subagents/*.jsonl"]) {
    for await (const path of new Bun.Glob(pattern).scan({ cwd: root, absolute: true, followSymlinks: false })) {
      const parts = relative(root, path).split("/");
      const origin = { project: parts[0], helper: parts.length === 4 };
      const input = createReadStream(path, { encoding: "utf8" });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try { for await (const line of lines) audit.addLine(line, origin); }
      finally { lines.close(); input.destroy(); }
      filesRead++;
    }
  }
  return { ...audit.snapshot(), filesRead };
}

export function parseArgs(argv: string[], until = Date.now()) {
  let root = join(homedir(), ".claude", "projects");
  let since = until - 7 * 86_400_000;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--json") { json = true; continue; }
    if (flag !== "--projects" && flag !== "--since") throw new Error(`unknown flag: ${flag}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    if (flag === "--projects") root = value;
    else {
      since = Date.parse(value);
      if (!Number.isFinite(since) || since > until) throw new Error("--since needs a date at or before now");
    }
  }
  return { root, since, until, json };
}

if (import.meta.main) {
  try {
    const a = parseArgs(process.argv.slice(2));
    const r = await scanClaudeAudit(a.root, a.since, a.until);
    if (a.json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`Claude input audit ${r.since} to ${r.until} (${r.filesRead} files)`);
      console.log("All local Claude sessions, including direct CLI use. Input traffic, not subscription allowance; output excluded.");
      const pct = (n: number | null) => n === null ? "-" : `${(n * 100).toFixed(1)}%`;
      for (const [name, s] of [["total", r.total], ...Object.entries(r.byBucket), ...Object.entries(r.byProject)] as const) {
        console.log(`${name}: ${s.responses} responses; ${s.inputSide} input tokens; cache ${pct(s.cacheReadShare)}; context p50/p90 ${s.contextP50 ?? "-"}/${s.contextP90 ?? "-"}; input at >=200k ${pct(s.inputShareOver200k)}`);
      }
      console.log(`Skipped malformed lines: ${r.malformedLines}; invalid timestamps: ${r.invalidTimestamps}`);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

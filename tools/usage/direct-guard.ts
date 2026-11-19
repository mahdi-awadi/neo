// The optional direct guard (ADR-0113 §5 0.6, decision D1): a PreToolUse hook the OPERATOR installs in their own
// `~/.claude/settings.json` (Neo installs nothing; see docs/usage-meter.md). It refuses a `fork` helper when the main
// thread's context is at or over `usage.directGuard.forkContextTokens`, and says the cheap way: a brief file and a fresh
// helper on Sonnet or Opus. Off unless `usage.directGuard.enabled`. Any error means exit 0 and no output: the call goes
// through. It reads counters only from the transcript tail, never message text, and never `.env`.
//   hook:  bun --no-env-file <repo>/tools/usage/direct-guard.ts   (stdin: the PreToolUse input)
import { existsSync, openSync, closeSync, readSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseUsageLine } from "../claude-token-audit";
import { inputSide } from "../../src/engine/direct-meter";
import { readUsageCfg, type UsageCfg } from "../../src/engine/usage-cfg";
import { isForkCall } from "../../src/engine/fork-call";

/** How much of the transcript's end is read to find the newest main-thread response. */
const TAIL_BYTES = 2_000_000;

export interface GuardInput {
  env: Record<string, string | undefined>;
  cfg: UsageCfg["directGuard"];
  /** The PreToolUse input as parsed (any shape: it is checked here). */
  hook: unknown;
  /** The input side of the newest main-thread response, or undefined when unknown. */
  contextTokens: () => number | undefined;
}

/** The decision, pure: `{ deny }` carries the reason, `{}` lets the call go through. */
export function decideDirectGuard(i: GuardInput): { deny?: string } {
  if (!i.cfg.enabled) return {};
  if (i.env.NEO_WORKER === "1") return {};
  const entry = i.env.CLAUDE_CODE_ENTRYPOINT;
  if (entry !== undefined && entry !== "" && entry !== "cli") return {};
  const h = i.hook as { tool_name?: unknown; tool_input?: unknown } | null;
  if (!h || typeof h !== "object" || typeof h.tool_name !== "string") return {};
  if (isForkCall(h.tool_name, h.tool_input) !== "fork") return {};
  let tokens: number | undefined;
  try { tokens = i.contextTokens(); } catch { return {}; }
  if (tokens === undefined || tokens < i.cfg.forkContextTokens) return {};
  return {
    deny:
      `A fork copies this whole conversation (about ${tokens} tokens of context; the limit is ${i.cfg.forkContextTokens}). ` +
      `Write one brief file (facts, paths, the output format) and start a fresh helper on Sonnet or Opus whose prompt is the path of that file and its part. ` +
      `Set usage.directGuard.enabled to false in config.json to turn this check off.`,
  };
}

/** The input side of the newest main-thread response in the tail of a transcript; counters only. */
function contextFromTranscript(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, buf.length, start); } finally { closeSync(fd); }
  const lines = buf.toString("utf8").split("\n");
  if (start > 0) lines.shift(); // the first line may be cut
  for (let k = lines.length - 1; k >= 0; k--) {
    const l = parseUsageLine(lines[k]!);
    if (l && typeof l === "object" && !l.sidechain) return inputSide(l);
  }
  return undefined;
}

/** The hook's whole run: stdin text in, `{ code, stdout }` out. Always code 0. */
export function runDirectGuard(stdin: string, o: { env: Record<string, string | undefined>; config: string }): { code: number; stdout: string } {
  const none = { code: 0, stdout: "" };
  try {
    let usage: unknown;
    try { usage = (JSON.parse(readFileSync(o.config, "utf8")) as { usage?: unknown }).usage; } catch { return none; }
    const cfg = readUsageCfg(usage).directGuard;
    if (!cfg.enabled) return none;
    let hook: unknown;
    try { hook = JSON.parse(stdin); } catch { return none; }
    const path = (hook as { transcript_path?: unknown } | null)?.transcript_path;
    const r = decideDirectGuard({ env: o.env, cfg, hook, contextTokens: () => (typeof path === "string" ? contextFromTranscript(path) : undefined) });
    if (!r.deny) return none;
    return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.deny } }) };
  } catch {
    return none;
  }
}

if (import.meta.main) {
  const stdin = await Bun.stdin.text().catch(() => "");
  const out = runDirectGuard(stdin, { env: process.env, config: resolve(import.meta.dir, "../../config.json") });
  if (out.stdout) process.stdout.write(out.stdout);
  process.exit(out.code);
}

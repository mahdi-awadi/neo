// Read-only, explicitly scoped preload inventory. Never loads engine config, settings or credentials.
// bun --no-env-file tools/claude-preload-audit.ts --skills PATH --instruction PATH --memory PATH
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, parse, resolve, sep } from "node:path";
import { memoryHealth, nodeNoteFs } from "../src/engine/memory-dir";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";

export interface TextStats { bytes: number; characters: number; lines: number; estimatedTokens: number }
export interface PreloadInput { skillRoots?: string[]; instructions?: string[]; memories?: string[] }
type IssueReason = "refused" | "symlink" | "duplicate" | "unreadable" | "too-large" | "invalid-metadata";
interface Issue { path: string; reason: IssueReason }
const MEMORY_LIMITS = { maxLines: AUTO_MEMORY_DEFAULTS.indexMaxLines, maxBytes: AUTO_MEMORY_DEFAULTS.indexMaxBytes };
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const linesOf = (text: string) => text ? text.split("\n").slice(0, text.endsWith("\n") ? -1 : undefined) : [];
const stats = (text: string): TextStats => ({ bytes: Buffer.byteLength(text), characters: Array.from(text).length, lines: linesOf(text).length, estimatedTokens: Math.ceil(Array.from(text).length / 4) });

/** Reuse the engine's exact whole-line load boundary; no linked notes are read. */
export function loadedMemoryStats(text: string, limits = MEMORY_LIMITS): TextStats {
  const health = memoryHealth("/inventory", { ...nodeNoteFs, read: () => text, list: () => [] }, { ...limits, nearRatio: AUTO_MEMORY_DEFAULTS.nearRatio });
  const count = health.index.lines - health.index.notLoadedLines;
  const prefix = text.match(/[^\n]*\n|[^\n]+$/g)?.slice(0, count).join("") ?? "";
  return stats(prefix);
}

const forbidden = (path: string) => resolve(path).split(sep).some(p => /^(?:\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|settings(?:\.local)?\.json|config\.json|\.ssh|\.aws|\.gnupg)$/i.test(p));
function safeRead(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX_FILE_BYTES) throw new Error("not a bounded regular file");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export function auditPreload(input: PreloadInput, io: { read?: (path: string) => string } = {}) {
  const issues: Issue[] = [];
  const skills: Array<{ path: string; name: string; metadata: TextStats; availableOnDemand: TextStats }> = [];
  const instructions: Array<{ path: string; stats: TextStats }> = [];
  const memories: Array<{ path: string; full: TextStats; loaded: TextStats }> = [];
  const seen = new Set<string>();
  const seenDirectories = new Set<string>();
  const issue = (path: string, reason: IssueReason) => { issues.push({ path, reason }); };
  const checkPath = (path: string): boolean => {
    if (forbidden(path)) { issue(path, "refused"); return false; }
    let current = parse(resolve(path)).root;
    try {
      for (const part of resolve(path).slice(current.length).split(sep)) {
        current = join(current, part);
        if (lstatSync(current).isSymbolicLink()) { issue(path, "symlink"); return false; }
      }
      return true;
    } catch { issue(path, "unreadable"); return false; }
  };
  const read = (path: string): string | undefined => {
    if (!checkPath(path)) return;
    try {
      const s = lstatSync(path);
      if (!s.isFile()) { issue(path, "refused"); return; }
      if (s.size > MAX_FILE_BYTES) { issue(path, "too-large"); return; }
      const key = `${s.dev}:${s.ino}`;
      if (seen.has(key)) { issue(path, "duplicate"); return; }
      const text = (io.read ?? safeRead)(path);
      seen.add(key);
      return text;
    } catch { issue(path, "unreadable"); return; }
  };
  const walkSkills = (path: string, depth = 0): void => {
    if (!checkPath(path)) return;
    try {
      const s = lstatSync(path);
      if (!s.isDirectory() || depth > 16) { issue(path, "refused"); return; }
      const key = `${s.dev}:${s.ino}`;
      if (seenDirectories.has(key)) { issue(path, "duplicate"); return; }
      seenDirectories.add(key);
      for (const name of readdirSync(path).sort()) {
        const child = join(path, name);
        const cs = lstatSync(child);
        if (cs.isSymbolicLink()) { issue(child, "symlink"); continue; }
        if (cs.isDirectory()) { if (!forbidden(child)) walkSkills(child, depth + 1); continue; }
        if (name !== "SKILL.md") continue;
        const text = read(child);
        if (text === undefined) continue;
        let metadata: unknown;
        try { metadata = Bun.YAML.parse(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? ""); } catch { /* reported below */ }
        const m = metadata && typeof metadata === "object" ? metadata as Record<string, unknown> : {};
        if (typeof m.name !== "string" || typeof m.description !== "string" || !m.name.trim() || !m.description.trim()) { issue(child, "invalid-metadata"); continue; }
        skills.push({ path: child, name: m.name, metadata: stats(`${m.name}\n${m.description}`), availableOnDemand: stats(text) });
      }
    } catch { issue(path, "unreadable"); }
  };
  for (const root of input.skillRoots ?? []) walkSkills(resolve(root));
  for (const p of input.instructions ?? []) {
    const path = resolve(p);
    const rule = path.includes(`${sep}.claude${sep}rules${sep}`) && basename(path).endsWith(".md");
    if (!["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].includes(basename(path)) && !rule) { issue(path, "refused"); continue; }
    const text = read(path);
    if (text !== undefined) instructions.push({ path, stats: stats(text) });
  }
  for (const p of input.memories ?? []) {
    const path = resolve(p);
    if (basename(path) !== "MEMORY.md") { issue(path, "refused"); continue; }
    const text = read(path);
    if (text !== undefined) memories.push({ path, full: stats(text), loaded: loadedMemoryStats(text) });
  }
  const sum = (rows: TextStats[]) => rows.reduce((a, s) => ({ bytes: a.bytes + s.bytes, characters: a.characters + s.characters, lines: a.lines + s.lines, estimatedTokens: a.estimatedTokens + s.estimatedTokens }), stats(""));
  return {
    measuredAt: new Date().toISOString(), skills, instructions, memories, issues,
    totals: { skillMetadata: sum(skills.map(s => s.metadata)), skillsAvailableOnDemand: sum(skills.map(s => s.availableOnDemand)), instructions: sum(instructions.map(s => s.stats)), loadedMemory: sum(memories.map(s => s.loaded)) },
    memoryLimits: MEMORY_LIMITS,
    limitations: ["Character/4 estimates are heuristic, not actual SDK prompt tokens.", "Discovered cached skills are not proof of enabled or loaded skills; full bodies are available on demand, not guaranteed preload.", "Only explicit roots/files are inspected; settings, credentials, linked paths and linked memory notes are never read.", "MEMORY uses the engine default whole-line load limits; effective SDK settings and runtime additions are not observed.", "Duplicate regular files are counted once by device/inode; symlinks are skipped, including ancestor links. Files over 2 MiB and skill directories deeper than 16 are refused."],
  };
}

export function parsePreloadArgs(args: string[]): Required<PreloadInput> {
  const out: Required<PreloadInput> = { skillRoots: [], instructions: [], memories: [] };
  const keys = { "--skills": "skillRoots", "--instruction": "instructions", "--memory": "memories" } as const;
  for (let i = 0; i < args.length; i++) {
    const key = keys[args[i] as keyof typeof keys];
    const value = args[++i];
    if (!key || !value || value.startsWith("--")) throw new Error("Use explicit --skills PATH, --instruction PATH or --memory PATH inputs");
    out[key].push(value);
  }
  if (!Object.values(out).some(paths => paths.length)) throw new Error("At least one explicit input is required");
  return out;
}

if (import.meta.main) {
  try { console.log(JSON.stringify(auditPreload(parsePreloadArgs(process.argv.slice(2))), null, 2)); }
  catch { console.error("Preload audit requires explicit --skills PATH, --instruction PATH or --memory PATH inputs"); process.exitCode = 1; }
}

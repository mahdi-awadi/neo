/** Model-facing textual output bounds; execution, tool permissions and SDK wiring remain with the runner. */
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { git } from "./git-read";
import { ensureLocalExclude } from "./git-local-exclude";
import { splitCommands, walkBash } from "./bash-walk";
import { parseWorkerReadsCfg, type WorkerReadsCfg } from "./read-guard";

export interface WorkerToolOutputCfg {
  enabled: boolean;
  maxChars: number;
  testSuccessLines: boolean;
  artifactDir: string;
  /** Plan P2 2.8 (`read-guard.ts`): present only when `reads.enabled` is true, so the off shape is today's. */
  reads?: WorkerReadsCfg;
}
export const DEFAULT_WORKER_TOOL_OUTPUT: WorkerToolOutputCfg = {
  enabled: true, maxChars: 8000, testSuccessLines: false, artifactDir: ".neo/scratch/tool-results",
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
function safePath(path: string): boolean {
  return !!path.trim() && !/[\x00-\x1f\x7f]/.test(path) && !path.split(/[\\/]/).includes("..");
}
export function parseWorkerToolOutputCfg(value: unknown): WorkerToolOutputCfg {
  if (value === undefined) return { ...DEFAULT_WORKER_TOOL_OUTPUT };
  if (!record(value)) throw new Error("workerToolOutput must be an object");
  const cfg = { ...DEFAULT_WORKER_TOOL_OUTPUT, ...value };
  if (typeof cfg.enabled !== "boolean" || typeof cfg.testSuccessLines !== "boolean") throw new Error("workerToolOutput flags must be boolean");
  if (!Number.isInteger(cfg.maxChars) || cfg.maxChars < 4000 || cfg.maxChars > 128000) throw new Error("workerToolOutput.maxChars must be an integer from 4000 to 128000");
  if (typeof cfg.artifactDir !== "string" || !safePath(cfg.artifactDir)) throw new Error("workerToolOutput.artifactDir must be a safe directory path");
  const reads = parseWorkerReadsCfg((value as Record<string, unknown>).reads);
  return { enabled: cfg.enabled, maxChars: cfg.maxChars, testSuccessLines: cfg.testSuccessLines, artifactDir: cfg.artifactDir, ...(reads.enabled ? { reads } : {}) };
}

/** Add a native reporter option without evaluating or reserializing the shell. Ambiguous code is untouched. */
export function prepareTestCommand(command: string, cfg: WorkerToolOutputCfg): string {
  if (!cfg.enabled || cfg.testSuccessLines || /[`(){}#|]|<<|\\\n/.test(command)) return command;
  const edits: number[] = [];
  let cursor = 0;
  for (const segment of splitCommands(command)) {
    const start = command.indexOf(segment, cursor);
    if (start < 0) return command;
    cursor = start + segment.length;
    // Use the governor's command walker to establish identity, then require literal unambiguous
    // executable/subcommand tokens for offsets. Wrappers, expansions and quoted code stay untouched.
    let bunTest = false;
    walkBash(segment, "/", (s) => { bunTest = s.words[0] === "bun" && s.words[1] === "test"; return true; });
    if (!bunTest) continue;
    const prefix = /^(?:(?:[A-Za-z_]\w*=(?:[^\s'";|&<>]+|'[^']*'|"[^"$`]*")+)\s+)*(?:env\s+(?:(?:[A-Za-z_]\w*=(?:[^\s'";|&<>]+|'[^']*'|"[^"$`]*")+)\s+)*)?bun\s+test(?=\s|[<>]|$)/.exec(segment);
    if (!prefix || /\$/.test(prefix[0])) continue;
    // Existing option values, including explicit overrides, are never altered.
    if (segment.includes("--only-failures")) continue;
    edits.push(start + prefix[0].length);
  }
  let output = command;
  for (const at of edits.reverse()) output = output.slice(0, at) + " --only-failures" + output.slice(at);
  return output;
}

interface TextSlot { text: string; replace(text: string): void }
/** Known text slots only. Non-text metadata and attachments keep their original shape and order. */
function textualOutput(toolName: string, response: unknown): { output: unknown; slots: TextSlot[] } | undefined {
  if (!record(response)) return;
  // The SDK already retained these results. Keep its native receipt and original reference.
  if (typeof response.rawOutputPath === "string" || typeof response.persistedOutputPath === "string") return;
  if (toolName === "Bash" || toolName === "PowerShell") {
    // A start receipt is a task handle, not completed output. Never shorten or lose its identity.
    if (response.isImage === true || ["backgroundTaskId", "background_task_id", "task_id", "taskId"].some((k) => response[k] !== undefined)) return;
    const output = { ...response };
    const slots: TextSlot[] = [];
    for (const field of ["stdout", "stderr", "output"]) {
      const text = response[field];
      if (typeof text === "string") slots.push({ text, replace: (value) => { output[field] = value; } });
    }
    return slots.length ? { output, slots } : undefined;
  }
  if (/^mcp__[^_].*__.+/.test(toolName) && Array.isArray(response.content)) {
    const content = [...response.content];
    const slots: TextSlot[] = [];
    content.forEach((block, i) => {
      if (record(block) && block.type === "text" && typeof block.text === "string") {
        slots.push({ text: block.text, replace: (text) => { content[i] = { ...block, text }; } });
      }
    });
    return slots.length ? { output: { ...response, content }, slots } : undefined;
  }
}
function excerpt(text: string, max: number, marker: string): string | undefined {
  if (max < marker.length) return;
  const remaining = max - marker.length;
  // The one recovery marker is mandatory even when THIS slot fits its text allocation.
  if (text.length <= remaining) return text + marker;
  let head = Math.ceil(remaining / 2);
  let tail = text.length - Math.floor(remaining / 2);
  // Never split a UTF-16 surrogate pair at either excerpt edge.
  if (/[\uD800-\uDBFF]/.test(text[head - 1] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/.test(text[tail] ?? "")) tail++;
  return text.slice(0, head) + marker + text.slice(tail);
}
export type CompactedToolOutput = { changed: false } | { changed: true; output: unknown; original: string };
/** Artifact recovery must not create a chain of excerpts. Known paths are preserved regardless
 * of tool name; ambiguous shell reads stay full rather than guessing expanded filenames. */
function artifactRead(toolName: string, toolInput: unknown, cfg: WorkerToolOutputCfg, absoluteRoot?: string, cwd?: string): boolean {
  let input: string;
  try { input = JSON.stringify(toolInput) ?? ""; } catch { return true; }
  const path = cfg.artifactDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const relativeRoot = absoluteRoot && cwd ? relative(cwd, absoluteRoot) : undefined;
  if ((path && input.includes(path)) || (absoluteRoot && input.includes(absoluteRoot)) || (relativeRoot && input.includes(relativeRoot))) return true;
  if ((toolName === "Bash" || toolName === "PowerShell") && record(toolInput) && typeof toolInput.command === "string") {
    const command = toolInput.command;
    if (/(?:^|[\s;|&])(?:cat|head|tail|less|more|jq|sed|awk|Get-Content)(?=\s|$)/i.test(command) && /[$`]/.test(command)) return true;
  }
  return /^mcp__.*__read(?:_|$)/i.test(toolName) && /[$`]/.test(input);
}
export function compactToolOutput(toolName: string, toolInput: unknown, response: unknown, cfg: WorkerToolOutputCfg): CompactedToolOutput {
  if (artifactRead(toolName, toolInput, cfg)) return { changed: false };
  return compact(toolName, response, cfg, "\n[Output excerpt; full original retained in artifact]\n");
}
function compact(toolName: string, response: unknown, cfg: WorkerToolOutputCfg, marker: string): CompactedToolOutput {
  if (!cfg.enabled) return { changed: false };
  const shaped = textualOutput(toolName, response);
  if (!shaped || shaped.slots.reduce((n, s) => n + s.text.length, 0) <= cfg.maxChars) return { changed: false };
  // Allocate fairly among large fields, preserving short diagnostic fields in full first.
  const pending = new Set(shaped.slots);
  // One reference covers the complete original result, even when it contains hundreds of text
  // blocks. Repeating long paths per block could consume the entire result budget.
  const markedSlot = shaped.slots.reduce((largest, s) => s.text.length > largest.text.length ? s : largest);
  let remaining = cfg.maxChars - marker.length;
  if (remaining < 0) return { changed: false };
  while (pending.size) {
    const share = Math.floor(remaining / pending.size);
    const small = [...pending].filter((s) => s !== markedSlot && s.text.length <= share);
    if (!small.length) break;
    for (const slot of small) { remaining -= slot.text.length; pending.delete(slot); }
  }
  for (const slot of pending) {
    const budget = Math.floor(remaining / pending.size);
    const slotMarker = slot === markedSlot ? marker : "";
    const text = excerpt(slot.text, budget + slotMarker.length, slotMarker);
    if (text === undefined) return { changed: false };
    slot.replace(text);
    remaining -= text.length - slotMarker.length;
    pending.delete(slot);
  }
  try {
    return { changed: true, output: shaped.output, original: JSON.stringify(response) };
  } catch { return { changed: false }; }
}

/** Exclude only this literal artifact directory before a result can create worktree dirt or
 * enter git add -A. A failed Git query inside a known repository is never treated as non-repo. */
function ensureArtifactExcluded(root: string): void {
  let folder = root;
  for (;;) {
    try {
      const st = lstatSync(folder);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("Unsafe artifact directory ancestor");
      if (folder === root && ((st.mode & 0o777) !== 0o700 || (process.getuid && st.uid !== process.getuid()))) throw new Error("Existing artifact root is not private and engine-owned");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (dirname(folder) === folder) throw error;
      folder = dirname(folder);
    }
  }
  const repo = git(folder, ["rev-parse", "--show-toplevel"])?.trim();
  if (!repo) {
    for (let ancestor = folder;; ancestor = dirname(ancestor)) {
      try { lstatSync(join(ancestor, ".git")); throw new Error("Git metadata exists but repository is unreadable"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (dirname(ancestor) === ancestor) break;
    }
    return; // A non-repository still retains private recoverable artifacts.
  }
  const rel = relative(repo, root);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || rel.split(sep).includes(".git")) throw new Error("Artifact root cannot exclude the project");
  // Do not hide existing source files, including untracked work, under a custom artifact root.
  for (const args of [["ls-files", "--", rel], ["ls-files", "--others", "--exclude-standard", "--", rel]]) {
    const existing = git(repo, args);
    if (existing === undefined || existing.trim()) throw new Error("Artifact root contains source work or Git could not verify it");
  }
  const literal = rel.split(sep).map((part) => part.replace(/[\\*?[\]#! ]/g, "\\$&")).join("/");
  const failure = ensureLocalExclude(repo, `/${literal}/`);
  if (failure) throw new Error(failure.error);
  if (git(repo, ["check-ignore", "--no-index", "-q", "--", `${rel}/.neo-artifact-check`]) === undefined) throw new Error("Artifact directory is not ignored");
}

export interface ToolOutputArtifact { path: string; sha256: string; reference?: string }
/** Model-facing recovery handles resolve only through their bound launch registry, never a root/path supplied by a tool. */
export type WorkspaceOutputRead = { ok: true; reference: string; sha256: string; text: string; offset: number; nextOffset?: number; totalChars: number }
  | { ok: false; reason: "unknown_ref" | "invalid_range" | "unavailable" };
export interface WorkspaceOutputArtifacts {
  write(original: string): Promise<ToolOutputArtifact>;
  has(reference: string): boolean;
  read(reference: string, range?: { offset?: number; limit?: number }): Promise<WorkspaceOutputRead>;
}
const workspaceOutputScopes = new WeakMap<object, string>();
export function isWorkspaceOutputArtifacts(value: unknown, sdkCwd: string): value is WorkspaceOutputArtifacts {
  return value !== null && typeof value === "object" && workspaceOutputScopes.get(value) === sdkCwd;
}

/** Linux descriptor-anchored traversal prevents a swapped parent symlink redirecting artifact writes.
 * No tool-supplied identifier enters a filename; O_EXCL/O_NOFOLLOW prevents overwrite. */
export async function writeToolOutputArtifact(root: string, original: string): Promise<ToolOutputArtifact> {
  if (!isAbsolute(root) || !safePath(root)) throw new Error("Unsafe tool artifact root");
  ensureArtifactExcluded(root);
  return writeToolOutputArtifactFile(root, original);
}

/** Shared descriptor-anchored writer. Only the bound workspace registry bypasses repository
 * exclusion: its sibling root is engine-owned and intentionally outside project/SDK cwd. */
async function writeToolOutputArtifactFile(root: string, original: string): Promise<ToolOutputArtifact> {
  if (!isAbsolute(root) || !safePath(root)) throw new Error("Unsafe tool artifact root");
  const descriptors: number[] = [];
  let file: number | undefined;
  try {
    let dir = openSync(sep, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    descriptors.push(dir);
    for (const component of root.split(sep).filter(Boolean)) {
      const anchored = `/proc/self/fd/${dir}/${component}`;
      try { mkdirSync(anchored, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      dir = openSync(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      descriptors.push(dir);
      // Reject group/world-writable ancestors. Sticky system directories (notably /tmp)
      // retain their normal per-owner protection.
      const parent = fstatSync(dir);
      if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) throw new Error("Writable tool artifact ancestor");
    }
    const artifactDir = fstatSync(dir);
    if ((artifactDir.mode & 0o777) !== 0o700 || (process.getuid && artifactDir.uid !== process.getuid())) {
      throw new Error("Tool artifact directory must be private (0700) and owned by the engine");
    }
    const name = `${randomUUID()}.json`;
    file = openSync(`/proc/self/fd/${dir}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(file, original, "utf8");
    fsyncSync(file);
    fsyncSync(dir);
    const opened = fstatSync(dir);
    const current = lstatSync(root);
    if (!current.isDirectory() || current.dev !== opened.dev || current.ino !== opened.ino || realpathSync(root) !== resolve(root)) {
      throw new Error("Tool artifact directory changed while writing");
    }
    // This verifies pathname identity at completion. A later same-UID or ancestor-owner rename
    // remains possible; callers must retain artifacts in trusted directories during the run.
    return { path: resolve(root, name), sha256: createHash("sha256").update(original).digest("hex") };
  } finally {
    if (file !== undefined) closeSync(file);
    for (const fd of descriptors.reverse()) closeSync(fd);
  }
}

/** Pure per-launch registry construction. No filesystem/Git inspection occurs before its first
 * write. The SDK launch validates its neutral cwd/parent; tools receive only the opaque read side. */
export function createWorkspaceOutputArtifacts(sdkCwd: string, config: WorkerToolOutputCfg = DEFAULT_WORKER_TOOL_OUTPUT): WorkspaceOutputArtifacts {
  const cfg = parseWorkerToolOutputCfg(config);
  const root = resolve(dirname(sdkCwd), "tool-results", basename(sdkCwd));
  const entries = new Map<string, { path: string; sha256: string; bytes: number; chars: number; dev: number; ino: number }>();
  const registry: WorkspaceOutputArtifacts = Object.freeze({
    async write(original: string): Promise<ToolOutputArtifact> {
      if (!isAbsolute(sdkCwd) || !safePath(sdkCwd)) throw new Error("Unsafe workspace output scope");
      const artifact = await writeToolOutputArtifactFile(root, original);
      const stat = lstatSync(artifact.path);
      const reference = `neo-output:${randomUUID()}`;
      entries.set(reference, { ...artifact, bytes: Buffer.byteLength(original), chars: original.length, dev: stat.dev, ino: stat.ino });
      return { ...artifact, reference };
    },
    has(reference: string): boolean { return entries.has(reference); },
    async read(reference: string, range: { offset?: number; limit?: number } = {}): Promise<WorkspaceOutputRead> {
      const entry = entries.get(reference);
      if (!entry) return { ok: false, reason: "unknown_ref" };
      const offset = range.offset ?? 0, limit = range.limit ?? cfg.maxChars;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.chars || !Number.isSafeInteger(limit) || limit <= 0) {
        return { ok: false, reason: "invalid_range" };
      }
      const descriptors: number[] = [];
      let file: number | undefined;
      try {
        let dir = openSync(sep, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        descriptors.push(dir);
        for (const component of root.split(sep).filter(Boolean)) {
          dir = openSync(`/proc/self/fd/${dir}/${component}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          descriptors.push(dir);
          const stat = fstatSync(dir);
          if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) throw new Error("Unsafe artifact ancestor");
        }
        const directory = fstatSync(dir);
        if ((directory.mode & 0o777) !== 0o700 || (process.getuid && directory.uid !== process.getuid())) throw new Error("Unsafe artifact owner");
        file = openSync(`/proc/self/fd/${dir}/${basename(entry.path)}`, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = fstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size !== entry.bytes
          || (stat.mode & 0o777) !== 0o600 || (process.getuid && stat.uid !== process.getuid())) throw new Error("Artifact identity changed");
        const text = readFileSync(file, "utf8");
        if (createHash("sha256").update(text).digest("hex") !== entry.sha256 || text.length !== entry.chars) throw new Error("Artifact content changed");
        const current = lstatSync(root);
        if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino || realpathSync(root) !== root) throw new Error("Artifact root changed");
        if (/[\uDC00-\uDFFF]/.test(text[offset] ?? "") && /[\uD800-\uDBFF]/.test(text[offset - 1] ?? "")) return { ok: false, reason: "invalid_range" };
        let end = Math.min(text.length, offset + Math.min(limit, cfg.maxChars));
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[end] ?? "")) end--;
        if (end === offset && offset < text.length) return { ok: false, reason: "invalid_range" };
        return { ok: true, reference, sha256: entry.sha256, text: text.slice(offset, end), offset,
          ...(end < text.length ? { nextOffset: end } : {}), totalChars: text.length };
      } catch { return { ok: false, reason: "unavailable" }; }
      finally {
        if (file !== undefined) closeSync(file);
        for (const descriptor of descriptors.reverse()) closeSync(descriptor);
      }
    },
  });
  workspaceOutputScopes.set(registry, sdkCwd);
  return registry;
}

export interface WorkerToolOutputHookOptions {
  cwd: string;
  writeArtifact?: (root: string, original: string) => Promise<ToolOutputArtifact>;
  isArtifactRead?: (toolName: string, input: unknown) => boolean;
}

export function createWorkerToolOutputHook(config: WorkerToolOutputCfg, options: WorkerToolOutputHookOptions): HookCallback {
  const cfg = parseWorkerToolOutputCfg(config);
  const root = resolve(options.cwd, cfg.artifactDir);
  const writer = options.writeArtifact ?? writeToolOutputArtifact;
  return async (input, _id, { signal }) => {
    if (input.hook_event_name !== "PostToolUse" || signal.aborted) return {};
    // Ordinary profiles decline external roots. A registered engine writer selects its own
    // protected location and cannot be redirected by artifactDir or model input.
    const cwd = resolve(options.cwd);
    if (!(options.isArtifactRead && options.writeArtifact) && (root === cwd || !root.startsWith(cwd + sep))) return {};
    try {
      // A sealed registry is authoritative: arbitrary caller text resembling an artifact path
      // cannot bypass bounds. Ordinary profiles retain their existing path-based recovery rule.
      const recoveryRead = options.isArtifactRead
        ? options.isArtifactRead(input.tool_name, input.tool_input)
        : artifactRead(input.tool_name, input.tool_input, cfg, root, options.cwd);
      if (recoveryRead) return {};
      const candidate = options.isArtifactRead
        ? compact(input.tool_name, input.tool_response, cfg, "\n[Output excerpt; full original retained in artifact]\n")
        : compactToolOutput(input.tool_name, input.tool_input, input.tool_response, cfg);
      if (!candidate.changed) return {};
      const artifact = await writer(root, candidate.original);
      if (signal.aborted || !isAbsolute(artifact.path) || !safePath(artifact.path) || !/^[a-f0-9]{64}$/.test(artifact.sha256)) return {};
      if (artifact.reference !== undefined && !/^neo-output:[a-f0-9-]{36}$/.test(artifact.reference)) return {};
      const result = compact(input.tool_name, input.tool_response, cfg, `\n[Output excerpt. Full output: ${artifact.reference ?? artifact.path} (sha256: ${artifact.sha256})]\n`);
      if (!result.changed) return {};
      return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: result.output } };
    } catch { return {}; } // Lost artifact means no lossy rewrite; original SDK response remains authoritative.
  };
}

/** Awaitable verifier filesystem boundary. Supplying it replaces every canonical filesystem operation. */
import { readJunit, type JunitCounts } from "./reproduce";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeContractFile } from "./contracts";
import type { ResolvedPolicy } from "./verify-policy";
import type { Awaitable } from "./verify";

export type CaptureManifest = { text: string } | { problem: string };
export type CaptureFile = { bytes: Uint8Array; sha256: string; canonicalPath?: string } | { problem: string };
export interface VerifyFiles {
  restoreFrozenFiles(tree: string, policy: ResolvedPolicy, globs: readonly string[]): Awaitable<string[] | string>;
  writeContract(tree: string, relativePath: string, text: string): Awaitable<void>;
  overlayHeldOut(overlay: string, tree: string): Awaitable<void>;
  captureManifest(inbox: string, maxBytes: number): Awaitable<CaptureManifest>;
  captureFile(inbox: string, file: string, maxBytes: number): Awaitable<CaptureFile>;
  removeJunit(file: string): Awaitable<void>;
  readJunit(file: string, maxBytes: number): Awaitable<JunitCounts | "missing">;
  removeInbox(inbox: string): Awaitable<void>;
  existingFiles(tree: string, paths: readonly string[]): Awaitable<string[]>;
  captureFingerprint(inbox: string | undefined): Awaitable<string>;
}

/** Read at most the bound plus one byte, even when the file grows after stat. */
function boundedRead(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > maxBytes) throw new Error(`over the limit of ${maxBytes} bytes`);
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

function captureFingerprint(dir: string | undefined): string {
  if (!dir) return "";
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    let names: string[];
    try { names = readdirSync(d).sort(); } catch { return; }
    for (const n of names) {
      try {
        const st = statSync(join(d, n));
        if (st.isDirectory()) walk(join(d, n), `${rel}${n}/`);
        else out.push(`${rel}${n}:${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch { /* vanished */ }
    }
  };
  walk(dir, "");
  return out.join(",");
}
function restoreFrozenFiles(wt: string, policy: ResolvedPolicy, policyGlobs: readonly string[]): string[] | string {
  const root = resolve(wt);
  const changed: string[] = [];
  // A test config the run ADDED (any folder) must not steer the frozen checks: remove every match that is not frozen.
  const frozen = new Set(policy.files.map((f) => f.path));
  for (const g of policyGlobs) {
    try {
      for (const rel of new Bun.Glob(`**/${g}`).scanSync({ cwd: root, dot: true, onlyFiles: true })) {
        if (frozen.has(rel) || rel.startsWith(".git/") || rel.includes("node_modules/")) continue;
        unlinkSync(resolve(root, rel));
        changed.push(`-${rel}`);
      }
    } catch (e) {
      return `cannot remove an unfrozen policy file (${g}): ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  for (const f of policy.files) {
    const target = resolve(root, f.path);
    if (target !== root && !target.startsWith(root + sep)) return `policy file ${f.path} is outside the worktree`;
    try {
      const had = existsSync(target) ? readFileSync(target, "utf8") : undefined;
      if (had !== f.content) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, f.content);
        changed.push(f.path);
      }
    } catch (e) {
      return `cannot write policy file ${f.path}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return changed;
}

function inboxFile(inbox: string, file: string): { path: string } | { problem: string } {
  if (isAbsolute(file)) return { problem: `${file} is outside the inbox` };
  const root = realpathSync(inbox);
  const path = resolve(root, file);
  if (path !== root && !path.startsWith(root + sep)) return { problem: `${file} is outside the inbox` };
  if (!existsSync(path)) return { problem: `${file} does not exist` };
  const real = realpathSync(path);
  if (relative(root, real).startsWith("..") || isAbsolute(relative(root, real))) return { problem: `${file} is outside the inbox` };
  if (!lstatSync(real).isFile()) return { problem: `${file} is not a file` };
  return { path: real };
}


export const realVerifyFiles: VerifyFiles = {
  restoreFrozenFiles,
  writeContract: writeContractFile,
  overlayHeldOut: (overlay, tree) => { cpSync(overlay, tree, { recursive: true, force: true }); },
  captureManifest(inbox, maxBytes) {
    if (!existsSync(inbox)) return { problem: "no evidence folder" };
    const path = join(inbox, "captures.json");
    if (!existsSync(path)) return { problem: "captures.json is missing" };
    try {
      const file = inboxFile(inbox, "captures.json");
      if ("problem" in file) return file;
      return { text: boundedRead(file.path, maxBytes).toString("utf8") };
    }
    catch (e) { return { problem: `captures.json cannot be read: ${e instanceof Error ? e.message : String(e)}` }; }
  },
  captureFile(inbox, file, maxBytes) {
    try {
      const f = inboxFile(inbox, file);
      if ("problem" in f) return f;
      const size = statSync(f.path).size;
      if (size > maxBytes) return { problem: `${file} is ${size} bytes, over the limit of ${maxBytes} bytes` };
      const bytes = boundedRead(f.path, maxBytes);
      return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), canonicalPath: f.path };
    } catch (e) { return { problem: `${file} cannot be read: ${e instanceof Error ? e.message : String(e)}` }; }
  },
  removeJunit: (file) => { rmSync(file, { force: true }); },
  readJunit,
  removeInbox: (inbox) => { rmSync(inbox, { recursive: true, force: true }); },
  existingFiles: (tree, paths) => paths.filter((p) => existsSync(join(tree, p))),
  captureFingerprint,
};

// ADR-0104: raw committed trees for push Trivy. Ignore/export rules and checkout filters never
// choose publication bytes. This helper owns only a fresh output root; failures remove its work.
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface PushSnapshot { sha: string; path: string }
function git(repo: string, args: string[]): Buffer {
  const result = Bun.spawnSync(["git", "--no-replace-objects", "-C", repo, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return Buffer.from(result.stdout);
}

/** Explicit positive revisions determine tree coverage; historical exclusions never remove a tip. */
export function pushTips(repo: string, args: string[]): string[] {
  const tips = new Set<string>();
  let negative = false;
  for (const arg of args) {
    if (arg === "--not") { negative = !negative; continue; }
    if (arg === "--remotes" || arg.startsWith("--remotes=")) {
      if (!negative) throw new Error("--remotes cannot select an explicit publication subject");
      continue;
    }
    if (!arg || arg.startsWith("-")) throw new Error(`unsupported revision argument ${JSON.stringify(arg)}`);
    // Unlike rev-parse --revs-only, rev-list rejects unknown references instead of silently
    // dropping them. It is validation only; exclusions cannot hide a positive tip's tree.
    git(repo, ["rev-list", "--no-walk", arg, "--"]);
    const revisions = git(repo, ["rev-parse", "--revs-only", "--no-flags", arg]).toString().trim().split("\n").filter(Boolean);
    if (!revisions.length) throw new Error(`invalid revision ${JSON.stringify(arg)}`);
    for (const revision of revisions) {
      const excluded = revision.startsWith("^");
      const sha = git(repo, ["rev-parse", "--verify", `${excluded ? revision.slice(1) : revision}^{commit}`]).toString().trim();
      if (excluded === negative) tips.add(sha);
    }
  }
  if (!tips.size) throw new Error("no positive publication commits");
  return [...tips];
}

function text(bytes: Buffer, context: string): string {
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (value.includes("\0")) throw new Error(`NUL in ${context}`);
  return value;
}

function safeLinks(links: Map<string, string>): void {
  for (const name of links.keys()) {
    let pending: Array<string | { leave: string }> = name.split("/");
    const parts: string[] = [];
    const seen = new Set<string>();
    while (pending.length) {
      const part = pending.shift()!;
      if (typeof part !== "string") { seen.delete(part.leave); continue; }
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) throw new Error(`symlink escapes snapshot: ${JSON.stringify(name)}`);
        parts.pop(); continue;
      }
      const path = [...parts, part].join("/");
      const target = links.get(path);
      if (target === undefined) { parts.push(part); continue; }
      if (seen.has(path)) throw new Error(`cyclic snapshot symlink: ${JSON.stringify(name)}`);
      seen.add(path);
      if (target.startsWith("/")) throw new Error(`absolute snapshot symlink: ${JSON.stringify(path)}`);
      pending = [...target.split("/"), { leave: path }, ...pending];
    }
  }
}

/** root must not exist. No output is published until every requested tree is materialized. */
export function createPushSnapshots(repo: string, args: string[], root: string): PushSnapshot[] {
  const tips = pushTips(repo, args);
  const ownedRoot = resolve(root);
  mkdirSync(ownedRoot, { mode: 0o700 }); // never reuse or remove someone else's path
  try {
    const snapshots: PushSnapshot[] = [];
    for (const sha of tips) {
      const path = join(ownedRoot, sha);
      mkdirSync(path, { mode: 0o700 });
      const links = new Map<string, string>();
      const entries = git(repo, ["ls-tree", "-rz", "--full-tree", sha]);
      for (const record of entries.toString("binary").split("\0").filter(Boolean)) {
        const tab = record.indexOf("\t");
        if (tab < 0) throw new Error(`invalid tree entry at ${sha}`);
        const [mode, type, oid] = record.slice(0, tab).split(" ");
        const name = text(Buffer.from(record.slice(tab + 1), "binary"), "tree path");
        if (!name || name.startsWith("/") || name.split("/").some(p => !p || p === "." || p === "..")) throw new Error(`unsafe snapshot path: ${JSON.stringify(name)}`);
        if (type !== "blob" || !["100644", "100755", "120000"].includes(mode!)) throw new Error(`unsupported snapshot entry ${JSON.stringify(name)} (${mode} ${type})`);
        const blob = git(repo, ["cat-file", "blob", oid!]);
        if (mode === "120000") {
          const target = text(blob, "symlink target");
          if (!target) throw new Error(`empty snapshot symlink: ${JSON.stringify(name)}`);
          links.set(name, target);
        } else {
          mkdirSync(dirname(join(path, name)), { recursive: true });
          writeFileSync(join(path, name), blob, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
          chmodSync(join(path, name), mode === "100755" ? 0o755 : 0o644);
        }
      }
      safeLinks(links);
      // Links are created last so materialization never follows a committed link.
      for (const [name, target] of links) {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        symlinkSync(target, join(path, name));
      }
      snapshots.push({ sha, path });
    }
    return snapshots;
  } catch (error) {
    rmSync(ownedRoot, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    const [repo, root, ...args] = process.argv.slice(2);
    if (!repo || !root) throw new Error("usage: push-snapshots.ts <repo> <fresh-root> <revision arguments...>");
    for (const snapshot of createPushSnapshots(repo, args, root)) process.stdout.write(`${snapshot.sha}\0${snapshot.path}\0`);
  } catch (error) {
    console.error(`[security] BLOCK: publication snapshot: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

// Attempt-bound private Git reads. No host Git or private-checkout filesystem access.
import { randomUUID } from "node:crypto";
import { resolve, join, relative } from "node:path";
import type { VerifyGit, VerificationTreeMetadata } from "./verify";
import type { VerifyCfg } from "./verify-cfg";
import { CHECKS_PATH, parseChecksFile, resolvePolicy, type PolicyRead } from "./verify-policy";
import type { CommitFinishGit } from "./commit-finish";
import type { ContainerResult, MainContainerOperation, WorkspaceGitRequest } from "./main-check-executor";
import { runUnderLease, type WorkspaceOperationLease, type WorkspaceOperationLock } from "./main-workspace-resources";
import type { WorkspaceResourceAttempt } from "./main-workspace-types";

export interface MainWorkspaceGitDeps<Owner extends { rootTodoId: number } = WorkspaceResourceAttempt> {
  attempt: Owner;
  path: string;
  scratchRoot: string;
  canonicalRepoKey: string;
  cfg: VerifyCfg;
  lock: WorkspaceOperationLock;
  isCurrent(attempt: Owner): boolean;
  runOperation(operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult>;
  writePatch(patch: string): Promise<{ path: string; cleanup(): Promise<void> }>;
}
const sha = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const safe = (p: string) => p !== "" && !p.startsWith("/") && !p.includes("\0") && !p.split("/").some(s => s === "" || s === "." || s === "..");
/** Engine diff selectors address Git objects, never filesystem roots. Preserve the producers'
 * root selector and positive/exclusion glob magic while rejecting traversal and foreign magic. */
function pathspecs(paths: string[], maxBytes: number): boolean {
  let bytes = 0;
  for (const spec of paths) {
    bytes += Buffer.byteLength(spec) + 1;
    if (bytes > maxBytes) return false;
    const body = spec.replace(/^:\((?:exclude,glob|glob)\)/, "");
    if (!body || body.startsWith(":") || body.startsWith("/") || body.includes("\0") || body.split("/").includes("..")) return false;
  }
  return true;
}
function fields(text: string): string[] {
  if (!text.endsWith("\0")) throw Error("incomplete Git framing");
  return text.slice(0, -1).split("\0");
}
function statusParts(parts: string[], start = 0, stopAtEmpty = false): { paths: string[]; next: number } {
  const out = new Set<string>(); let i = start;
  for (; i < parts.length; i++) {
    const row = parts[i]!;
    if (stopAtEmpty && row === "") return { paths: [...out], next: i + 1 };
    if (row[2] !== " " || !(/^[ MADRCUT]{2}$/.test(row.slice(0, 2)) || row.startsWith("?? ") || row.startsWith("!! ")) || row.slice(0, 2) === "  " || !safe(row.slice(3))) throw Error("invalid Git status");
    out.add(row.slice(3));
    if (/[RC]/.test(row.slice(0, 2))) { const old = parts[++i]; if (!old || !safe(old)) throw Error("incomplete Git rename"); out.add(old); }
  }
  if (stopAtEmpty) throw Error("missing Git status delimiter");
  return { paths: [...out], next: i };
}
function dirty(text: string): string[] { return text === "" ? [] : statusParts(fields(text)).paths; }

export interface RegisteredWorkspaceTree {
  readonly path: string;
  readonly key: string;
  readonly revision: string;
  readonly state: "ready" | "uncertain";
  readonly metadata?: Readonly<VerificationTreeMetadata>;
}

export function createMainWorkspaceGit<Owner extends { rootTodoId: number } = WorkspaceResourceAttempt>(deps: MainWorkspaceGitDeps<Owner>): {
  git: VerifyGit; policyAtHead(folder: string, revision: string): Promise<PolicyRead>;
  refreshFacts(lease?: WorkspaceOperationLease): Promise<void>; commitFinishGit: CommitFinishGit;
  registeredTrees(): readonly Readonly<RegisteredWorkspaceTree>[];
  resolveTree(folder: string): Readonly<{ treeKey?: string }>;
  fileInventory(folder: string, mode?: "all" | "untracked", lease?: WorkspaceOperationLease): Promise<readonly string[]>;
  numstat(folder: string, base: string, lease?: WorkspaceOperationLease): Promise<string>;
} {
  const attempt = Object.freeze({ ...deps.attempt });
  const path = resolve(deps.path), scratchRoot = join(resolve(deps.scratchRoot), "trees"), repoKey = deps.canonicalRepoKey;
  // This declared producer root is only an alias. Returned paths and executor keys always
  // belong to scratch/trees; the alias supplies no host filesystem access or new root authority.
  const heldOutRoot = resolve(deps.cfg.heldOut.root, ".work");
  const verificationRoot = resolve(deps.cfg.worktreeRoot);
  const trees = new Map<string, Readonly<RegisteredWorkspaceTree>>();
  const baselinePaths = new Set<string>();
  let snapshot: { head: string; headline: string; paths: string[]; ignored: boolean; hashes: Map<string, string> } | undefined;
  const current = () => deps.isCurrent(attempt);
  function tree(folder: string): { treeKey?: string } {
    if (!current()) throw Error("stale private Git attempt");
    const folderPath = resolve(folder);
    if (folderPath === path) return {};
    const entry = trees.get(folderPath); if (!entry || entry.state !== "ready") throw Error("unregistered or uncertain private Git folder");
    return Object.freeze({ treeKey: entry.key });
  }
  async function read(request: WorkspaceGitRequest, lease?: WorkspaceOperationLease, exits = [0]): Promise<ContainerResult> {
    if (!current()) throw Error("stale private Git attempt");
    const r = await deps.runOperation({ kind: "git", request }, lease);
    if (!current() || !exits.includes(r.exit ?? -1) || r.truncated || r.timedOut || r.spawnError || Buffer.byteLength(r.stdout) > deps.cfg.gitMaxBytes) throw Error("private Git unavailable");
    return r;
  }
  async function text(folder: string, request: WorkspaceGitRequest): Promise<string> { return (await read({ ...request, ...tree(folder) })).stdout; }
  async function inventory(folder: string, revision: string): Promise<Set<string>> {
    if (!sha(revision)) throw Error("invalid revision");
    const raw = await text(folder, { kind: "treeEntries", revision }); const out = new Set<string>();
    for (const row of raw === "" ? [] : fields(raw)) {
      const m = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(row);
      if (!m || !safe(m[4]!) || out.has(m[4]!) || (m[1] === "160000") !== (m[2] === "commit")) throw Error("invalid Git inventory");
      out.add(m[4]!);
    }
    return out;
  }
  async function blob(folder: string, revision: string, p: string, entries: Set<string>): Promise<string | undefined> {
    if (!safe(p)) throw Error("invalid blob path");
    const raw = await text(folder, { kind: "blob", revision, path: p });
    if (raw === "absent\0" && !entries.has(p)) return undefined;
    if (!raw.startsWith("present\0") || !entries.has(p)) throw Error("private blob unavailable");
    return raw.slice(8);
  }
  const git: VerifyGit = {
    async head(folder) { try { const s = await text(folder, { kind: "head" }); return /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/.test(s) ? s.trim() : undefined; } catch { return undefined; } },
    async dirtyOwn(folder) { try { return dirty(await text(folder, { kind: "dirty" })).filter(p => !deps.cfg.scratchGlobs.some(g => new Bun.Glob(g).match(p))); } catch { return undefined; } },
    async diff(folder, base, head, paths, full) { try { if (!sha(base) || !sha(head) || (paths !== undefined && !pathspecs(paths, deps.cfg.gitMaxBytes))) return undefined; return await text(folder, { kind: "diff", base, head, ...(paths ? { paths: [...paths] } : {}), ...(full !== undefined ? { full } : {}) }); } catch { return undefined; } },
    async isAncestor(folder, base, head) { try { if (!sha(base) || !sha(head)) return false; const r = await read({ kind: "ancestor", base, head, ...tree(folder) }, undefined, [0, 1]); return r.exit === 0 && r.stdout === ""; } catch { return false; } },
    async show(folder, revision, p) { try { return await blob(folder, revision, p, await inventory(folder, revision)); } catch { return undefined; } },
    async worktreeAdd(folder, revision, root, _key, classification) {
      try {
        if (resolve(folder) !== path || (resolve(root) !== scratchRoot && resolve(root) !== heldOutRoot && resolve(root) !== verificationRoot) || !sha(revision)) throw Error("invalid scratch binding"); tree(folder);
        const metadata = classification === undefined ? undefined : Object.freeze({...classification});
        if(metadata && (!(metadata.purpose==='reproduction'||metadata.purpose==='held-out'||metadata.purpose==='verification-public') || metadata.purpose==='verification-public' && (typeof metadata.reviewedOrderId!=='string'||!metadata.reviewedOrderId)))throw Error('Invalid tree classification');
        const key = `verify-${randomUUID()}`; const target = join(scratchRoot, key);
        // Register before dispatch so uncertain creation remains removable through the exact key.
        const preparing = Object.freeze({ path: target, key, revision, metadata, state: "uncertain" as const });
        trees.set(target, preparing);
        try { await read({ kind: "prepareTree", revision, key }); }
        catch {
          if (trees.get(target) === preparing) {
            try {
              await read({ kind: "removeTree", key });
              if (trees.get(target) === preparing) trees.delete(target);
            } catch { /* uncertain ownership remains registered */ }
          }
          throw Error("private scratch creation failed");
        }
        // Removal may have taken ownership while preparation waited on the shared queue.
        // Never turn its uncertain cleanup evidence back into a usable tree.
        if (trees.get(target) !== preparing) throw Error("private scratch preparation superseded");
        trees.set(target, Object.freeze({ path: target, key, revision, metadata, state: "ready" }));
        return { path: target };
      } catch { return { error: "private scratch preparation unavailable" }; }
    },
    async worktreeRemove(folder, target) {
      try {
        if (resolve(folder) !== path || !current()) return false;
        const entry = trees.get(resolve(target)); if (!entry) return false;
        const removing = Object.freeze({ ...entry, state: "uncertain" as const });
        trees.set(entry.path, removing);
        await read({ kind: "removeTree", key: entry.key });
        if (trees.get(entry.path) === removing) trees.delete(entry.path);
        return true;
      } catch { return false; }
    },
    async apply(folder, patch) {
      let input: Awaited<ReturnType<MainWorkspaceGitDeps["writePatch"]>> | undefined, applied = false;
      try { const key = tree(folder).treeKey; if (!key || Buffer.byteLength(patch) > deps.cfg.gitMaxBytes) return false; input = await deps.writePatch(patch); await read({ kind: "applyPatch", key, patchFile: input.path }); applied = true; }
      catch { applied = false; }
      finally { if (input) { try { await input.cleanup(); } catch { applied = false; } } }
      return applied;
    },
  };
  async function policyAtHead(folder: string, revision: string): Promise<PolicyRead> {
    try {
      const entries = await inventory(folder, revision), map = new Map<string, string | undefined>();
      let total = 0;
      const load = async (p: string) => {
        if (map.has(p)) return map.get(p);
        if (map.size >= deps.cfg.gitMaxBytes) throw Error("policy inventory limit");
        const s = await blob(folder, revision, p, entries);
        if (s !== undefined) { total += Buffer.byteLength(s); if (Buffer.byteLength(s) > deps.cfg.policyFileMaxBytes || total > deps.cfg.gitMaxBytes) throw Error("policy byte limit"); }
        map.set(p, s); return s;
      };
      const checks = await load(CHECKS_PATH);
      if (checks !== undefined) {
        const parsed = parseChecksFile(checks);
        if (!("error" in parsed)) {
          await load("package.json");
          for (const p of parsed.dependsOn ?? []) await load(p);
          for (const p of entries) if (deps.cfg.policyFiles.some(g => new Bun.Glob(g).match(p))) await load(p);
        }
      }
      return resolvePolicy(folder, revision, {
        show(_f, _r, p) { if (!map.has(p)) throw Error("uncollected policy blob"); return map.get(p); },
        ls(_f, _r, globs) { return [...entries].filter(p => globs.some(g => new Bun.Glob(g).match(p))); },
      }, deps.cfg);
    } catch { return { kind: "invalid", error: "private policy evidence unavailable" }; }
  }
  async function refreshFacts(lease?: WorkspaceOperationLease): Promise<void> {
    snapshot = undefined;
    try {
      const collect = async (lease: WorkspaceOperationLease) => {
        tree(path);
        const observed = dirty((await read({ kind: "dirty" }, lease)).stdout);
        const requested = new Set([...baselinePaths, ...observed]);
        const raw = fields((await read({ kind: "facts", paths: [...requested].sort() }, lease)).stdout);
        if (raw[0] !== "/workspace" || !sha(raw[1] ?? "") || !/^[a-f0-9]{7,64} [^\0\r\n]*$/.test(raw[2] ?? "")) throw Error("invalid facts identity");
        const status = statusParts(raw, 3, true), ignored = raw[status.next];
        if (ignored !== "0" && ignored !== "1") throw Error("invalid ignored fact");
        const hashes = new Map<string, string>();
        for (let i = status.next + 1; i < raw.length; i += 2) {
          const p = raw[i]!, hash = raw[i + 1];
          if (!safe(p) || !requested.has(p) || hashes.has(p) || (hash !== "missing" && !sha(hash ?? ""))) throw Error("invalid fingerprint fact");
          hashes.set(p, hash!);
        }
        if (hashes.size !== requested.size || status.paths.some(p => !requested.has(p))) throw Error("incomplete facts");
        if (!current()) throw Error("stale facts");
        for (const p of requested) baselinePaths.add(p);
        snapshot = { head: raw[1]!, headline: raw[2]!, paths: status.paths, ignored: ignored === "0", hashes };
      };
      if (lease === undefined) await deps.lock.withLease(attempt.rootTodoId, collect);
      else {
        // Validate without holding a child operation across the individually leased Git calls.
        await runUnderLease(deps.lock, attempt.rootTodoId, lease, async () => {});
        await collect(lease);
      }
    } catch { snapshot = undefined; }
  }
  const bound = (folder: string) => current() && resolve(folder) === path;
  const commitFinishGit: CommitFinishGit = {
    status: folder => bound(folder) && snapshot ? [...snapshot.paths] : undefined,
    root: folder => bound(folder) && snapshot ? path : undefined,
    head: folder => bound(folder) ? snapshot?.head : undefined,
    headLine: folder => bound(folder) ? snapshot?.headline : undefined,
    repoKey: () => repoKey,
    fingerprint(file) { const p = relative(path, resolve(file)); if (!safe(p) || !current()) return "private-unavailable"; baselinePaths.add(p); return snapshot?.hashes.get(p) ?? "private-unavailable"; },
    ignored: folder => bound(folder) && snapshot ? snapshot.ignored : false,
    inRepo: () => true,
  };
  return {
    git, policyAtHead, refreshFacts, commitFinishGit,
    registeredTrees: () => Object.freeze([...trees.values()]),
    resolveTree: folder => Object.freeze(tree(folder)),
    async fileInventory(folder, mode, lease) {
      const raw = (await read({ kind: "fileInventory", ...(mode === undefined ? {} : { mode }), ...tree(folder) }, lease)).stdout;
      const paths = raw === "" ? [] : fields(raw);
      if (paths.some(p => !safe(p))) throw Error("invalid file inventory framing");
      return Object.freeze([...new Set(paths)]);
    },
    async numstat(folder, base, lease) {
      if (!sha(base)) throw Error("invalid numstat revision");
      return (await read({ kind: "numstat", base, ...tree(folder) }, lease)).stdout;
    },
  };
}

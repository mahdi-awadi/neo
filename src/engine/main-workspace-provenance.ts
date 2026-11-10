// Engine-only, closed GitRead adapter for the existing ownCommits/trailer producer.
// This is not a model tool and never opens private source metadata on the host.
import { isAbsolute, resolve } from "node:path";
import type { GitRead, GitResult } from "./git-read";
import { COMMIT_LOG_FORMAT } from "./history/repo-parse";
import type { ContainerResult, MainContainerOperation } from "./main-check-executor";
import type { WorkspaceOperationLease } from "./main-workspace-resources";
import type { RunCommitsSource } from "./run-commits";

export interface MainWorkspaceProvenanceDeps<Owner extends object> {
  owner: Owner;
  path: string;
  canonicalRepoKey: string;
  maxOutputBytes: number;
  isCurrent(owner: Readonly<Owner>): boolean;
  /** The same executor bound to this exact owner by the composition root. */
  runOperation(operation: MainContainerOperation, lease?: WorkspaceOperationLease): Promise<ContainerResult>;
}
const sha = (s: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const absolute = (s: string) => typeof s === "string" && isAbsolute(s) && resolve(s) === s && !/[\0\r\n]/.test(s);
export function createMainWorkspaceProvenance<Owner extends object>(deps: MainWorkspaceProvenanceDeps<Owner>): {
  read: GitRead; source: RunCommitsSource;
} {
  if (!deps.owner || !absolute(deps.path) || !absolute(deps.canonicalRepoKey)
    || !Number.isSafeInteger(deps.maxOutputBytes) || deps.maxOutputBytes <= 0
    || typeof deps.isCurrent !== "function" || typeof deps.runOperation !== "function") throw Error("complete private provenance authority required");
  const owner = Object.freeze({ ...deps.owner });
  const path = deps.path, repoKey = deps.canonicalRepoKey, limit = deps.maxOutputBytes;
  const isCurrent = deps.isCurrent, runOperation = deps.runOperation;
  const current = () => isCurrent(owner);
  function folder(folder: string): void {
    if (!current() || folder !== path) throw Error("private provenance source unavailable");
  }
  async function operation(request: Extract<MainContainerOperation, { kind: "git" }>["request"]): Promise<string> {
    folder(path);
    const r = await runOperation({ kind: "git", request });
    if (!current() || r.exit !== 0 || r.truncated || r.timedOut || r.spawnError || Buffer.byteLength(r.stdout) > limit) throw Error("private provenance read unavailable");
    return r.stdout;
  }
  const refused = (): GitResult => ({ ok: false, out: "", err: "unsupported private provenance read" });
  const read: GitRead = {
    async git(folderPath, args) {
        try {
          folder(folderPath);
          if (!Array.isArray(args) || (args.length !== 5 && args.length !== 7)
            || args[0] !== "log" || args[1] !== "--no-merges" || args[2] !== "--name-only" || args[3] !== `--format=${COMMIT_LOG_FORMAT}`
            || (args.length === 7 && (args[5] !== "--not" || args[6] !== "--remotes"))) return refused();
          const ends = args[4]!.split("..");
          if (ends.length !== 2 || !sha(ends[0]!) || !sha(ends[1]!)) return refused();
          const out = await operation({ kind: "commitLog", start: ends[0]!, end: ends[1]!, ...(args.length === 7 ? { notPushed: true } : {}) });
          if (!current()) return refused();
          return { ok: true, out };
        } catch { return refused(); }
      },
    async gh() { return refused(); },
  };
  return { read, source: {
    read, isCurrent: current,
    repoKey(folderPath) { folder(folderPath); return repoKey; },
    async head(folderPath) {
      folder(folderPath);
      const head = (await operation({ kind: "head" })).trim();
      if (!current() || !sha(head)) throw Error("invalid private provenance head");
      return head;
    },
  } };
}

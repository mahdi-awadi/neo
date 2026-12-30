// The engine's own tiny client for the codebase-memory MCP server + the "ensure indexed" guard
// dispatch runs before a worker starts. The engine has no AI, but it CAN speak MCP: the governor
// denies subagents index_repository/list_projects, so a dispatched worker can never self-index —
// the main/engine side must guarantee the index. Two layers: a thin stdio JSON-RPC adapter (real
// IO, not unit-tested) and makeIndexer (the tested orchestration). It checks on EVERY dispatch and
// refreshes when the repo's HEAD moved, because the binary rebuilds a project's DB on any change and
// can lose it in a crash; it hands dispatch the exact project name (ADR-0028).
// Spec: docs/superpowers/specs/2026-07-21-dispatch-mandatory-codebase-memory-design.md
import { engineTimeouts, limitMs, startLimitTimer } from "./limits";
import { DEFAULT_RUN_COMMAND_CFG } from "./run-command";
import { discoverGit } from "./git-read";
import { realpathSync } from "node:fs";
import { constants, getPriority, setPriority } from "node:os";
import { resolve } from "node:path";
import type { NeoConfig } from "../config";

/** A project as codebase-memory's list_projects reports it (only the fields we match on). */
export interface CmProject {
  name: string;
  root_path: string;
}

/** The low-level calls the indexer needs — injectable so the orchestration is testable without a
 *  live MCP server. */
export interface CodebaseMemoryClient {
  listProjects(): Promise<CmProject[]>;
  indexRepository(repoPath: string): Promise<void>;
}

/** What ensureIndexed hands dispatch: the exact codebase-memory project name for the folder, or none
 *  when no index could be made (the worker then reads files). */
export interface IndexResult {
  project?: string;
  /** The listed map could not be confirmed against a stable HEAD. */
  unverified?: true;
}

/** Best-effort indexing before dispatch. Returning a project name confirms index availability. */
export interface CodebaseMemoryIndexer {
  /** Checks codebase-memory on every call: indexes a missing folder, refreshes one whose HEAD moved
   *  since the engine last indexed it, and returns the project name. Best-effort: NEVER throws — on
   *  any failure it logs and resolves (with no project when there is no index at all), so a dispatch
   *  is never blocked by indexing. `onFirstIndex` fires only when THIS call builds a missing index
   *  (dispatch uses it for the operator "indexing…" line); a refresh is quiet. */
  ensureIndexed(folder: string, onFirstIndex?: () => void | Promise<void>): Promise<IndexResult>;
}

/** Where the engine remembers the HEAD it last indexed each folder at (durable: the ledger's meta). */
export interface IndexStore {
  get(folder: string): string | undefined;
  set(folder: string, head: string): void;
}

/** The folder's committed state — its HEAD sha — or undefined when it is not a git repo. The index is a
 *  map of committed code; a worker reads its own uncommitted work directly. */
export async function gitHead(folder: string, timeoutMs: number = engineTimeouts().revParseMs): Promise<string | undefined> {
  const sha = (await discoverGit(folder, "head", timeoutMs))?.trim() ?? "";
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : undefined;
}

/** Newline-delimited JSON-RPC 2.0 op timeouts. */
export const CM_LIST_TIMEOUT_MS_DEFAULT = 15_000;
export const CM_INDEX_TIMEOUT_MS_DEFAULT = 0; // 0 = no limit
/** How long a dispatch waits for the index before it starts without it (22 Nov: eticket-v3 sat "preparing" for 10 h). */
export const CM_DISPATCH_WAIT_MS_DEFAULT = 150;

/** `p`, or `{}` once `ms` have passed. `p` itself keeps running and its in-flight entry stays until it ends. */
function boundedWait(p: Promise<IndexResult>, ms: number, onGiveUp: () => void): Promise<IndexResult> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { onGiveUp(); resolve({}); }, ms);
    void p.then((r) => { clearTimeout(timer); resolve(r); }, () => { clearTimeout(timer); resolve({}); });
  });
}

/** Canonicalise a folder path for comparison/caching (symlink- and trailing-slash-insensitive). */
function canonical(folder: string): string {
  try {
    return realpathSync(resolve(folder));
  } catch {
    return resolve(folder);
  }
}

/** The tested core: on every call, look the folder up in codebase-memory; index it when missing,
 *  refresh it when its HEAD moved since the engine last indexed it (the binary's own file hashes make
 *  an unchanged repo cheap), and return the exact project name. Concurrent calls for one folder share
 *  one run. There is deliberately no "already indexed" cache: the binary can lose a DB after the
 *  first check (it rebuilds the whole DB on any change), so a cached "yes" went stale for every later
 *  dispatch until a restart. */
export function makeIndexer(
  client: CodebaseMemoryClient,
  opts: { log?: (msg: string) => void; store?: IndexStore; fingerprint?: (folder: string) => string | undefined | Promise<string | undefined>; waitMs?: number } = {},
): CodebaseMemoryIndexer {
  const waitMs = opts.waitMs ?? CM_DISPATCH_WAIT_MS_DEFAULT;
  const log = opts.log ?? (() => {});
  const memory = new Map<string, string>();
  const store: IndexStore = opts.store ?? { get: (f) => memory.get(f), set: (f, v) => void memory.set(f, v) };
  const fingerprint = opts.fingerprint ?? gitHead;
  const readHead = (path: string) => Promise.resolve().then(() => fingerprint(path)).catch(() => undefined);
  const inFlight = new Map<string, Promise<IndexResult>>();
  const nameOf = (projects: CmProject[], path: string) => projects.find((p) => canonical(p.root_path) === path)?.name;
  // Share an overlapping read, never a completed result. Confirmation after a
  // build always asks the server again, even if a warm lookup is in flight.
  let listing: Promise<CmProject[]> | undefined;
  const inspect = async (path: string, afterWait: boolean) => {
    const read = afterWait ? client.listProjects() :
      (listing ??= client.listProjects().finally(() => { listing = undefined; }));
    const [projects, head] = await Promise.all([
      read,
      readHead(path),
    ]);
    return { name: nameOf(projects, path), head };
  };
  // Rebuilds can use several GiB each. Serialize only those operations. A
  // ready project and its HEAD check stay independent of the rebuild queue.
  let tail: Promise<void> | undefined;
  const rebuild = async (build: (waited: boolean) => Promise<IndexResult>) => {
    const previous = tail;
    const slot = Promise.withResolvers<void>();
    tail = slot.promise;
    try {
      if (previous) await previous;
      return await build(!!previous);
    } finally {
      if (tail === slot.promise) tail = undefined;
      slot.resolve();
    }
  };

  const run = async (path: string, onFirstIndex?: () => void | Promise<void>): Promise<IndexResult> => {
    let name: string | undefined;
    try {
      // Independent reads. Give a warm index a chance within the launch budget.
      let head: string | undefined;
      const fresh = async (afterWait = false) => {
        ({name, head} = await inspect(path, afterWait));
        return name && head !== undefined && store.get(path) === head;
      };
      if (await fresh()) return { project: name };
      if (name && head === undefined) return { project: name, unverified: true };
      return await rebuild(async waited => {
        // A checkout or an external index may have changed while waiting.
        if (waited && await fresh(true)) return { project: name };
        if (name && head === undefined) return { project: name, unverified: true };
        if (!name && onFirstIndex) {
          // A lost chat receipt must never keep the rebuild slot or this
          // folder's in-flight entry forever.
          const notice = Promise.resolve().then(onFirstIndex).then(() => ({}));
          await boundedWait(notice, waitMs > 0 ? Math.min(waitMs, CM_DISPATCH_WAIT_MS_DEFAULT) : CM_DISPATCH_WAIT_MS_DEFAULT,
            () => log("codebase-memory: proceeding while the first-index notice is pending"));
        }
        log(`codebase-memory: ${name ? "refreshing" : "indexing"} ${path}${head ? ` at ${head.slice(0, 12)}` : ""}`);
        // A failed or partial rebuild can replace the prior map even if HEAD later returns.
        if (store.get(path)) store.set(path, "");
        await client.indexRepository(path);
        const after = nameOf(await client.listProjects(), path);
        if (!after) throw new Error("index_repository finished but the project is not listed");
        if (!head || await readHead(path) !== head) return { project: after, unverified: true };
        store.set(path, head);
        log(`codebase-memory: indexed ${path} as ${after}`);
        return { project: after };
      });
    } catch (e) {
      // Only a confirmed build is cached. Later dispatches retry when HEAD is known.
      const msg = e instanceof Error ? e.message : String(e);
      log(`codebase-memory: ensureIndexed(${path}) failed${name ? " — existing map unverified" : " — proceeding without index"}: ${msg}`);
      return name ? { project: name, unverified: true } : {};
    }
  };

  return {
    ensureIndexed(folder, onFirstIndex) {
      const path = canonical(folder);
      let p = inFlight.get(path);
      if (!p) {
        p = run(path, onFirstIndex).finally(() => inFlight.delete(path));
        inFlight.set(path, p);
      }
      return waitMs > 0 ? boundedWait(p, waitMs, () => log(`codebase-memory: ${path} still indexing after ${waitMs} ms — the dispatch goes on without it`)) : p;
    },
  };
}

/** One MCP tools/call over a freshly-spawned stdio server: initialize → initialized → call →
 *  parse result.content[0].text → kill. Rejects on JSON-RPC error, tool isError, bad JSON, or
 *  timeout. */
async function callTool(
  bin: string,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  killGraceMs: number,
  schedule: typeof startLimitTimer,
): Promise<string> {
  const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  // Give interactive work precedence under CPU contention. Only the newly
  // spawned rebuild gets a lower priority. List reads stay on the launch path.
  if (name === "index_repository" && process.platform === "linux" && proc.pid > 0) {
    try {
      const { PRIORITY_LOW, PRIORITY_BELOW_NORMAL } = constants.priority;
      setPriority(proc.pid, Math.min(PRIORITY_LOW, getPriority(proc.pid) + PRIORITY_BELOW_NORMAL));
    } catch { /* The process may already be gone, or the host may restrict scheduling. */ }
  }
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Promise.withResolvers<never>();
  let stopping = false, rebuilding = false, forced = false;
  const timeoutError = () => new Error(`timed out after ${timeoutMs}ms${forced ? " plus the rebuild grace period" : ""}`);
  let drain: ReturnType<typeof setTimeout> | undefined;
  // Only signal this client's subprocess handle. Never target a PID by
  // name, a worker's MCP server or a process group.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { proc.kill("SIGTERM"); } catch { /* already gone */ }
  };
  const force = () => {
    forced = true;
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  };
  const timer = schedule(timeoutMs, () => {
    stop();
    if (!rebuilding) return deadline.reject(timeoutError());
    // A rebuild can finish writing its index after TERM. Allow two more
    // intervals to drain, then release the shared slot even if stdout
    // never closes. Zero disables the operation deadline altogether.
    drain = schedule(2 * timeoutMs, () => {
      force();
      deadline.reject(timeoutError());
    });
  });
  const send = (obj: unknown) => {
    proc.stdin.write(JSON.stringify(obj) + "\n");
    proc.stdin.flush();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const waitFor = async (id: number): Promise<any> => {
    for (;;) {
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg.id === id) return msg;
          } catch {
            /* skip non-JSON log lines the server may print */
          }
        }
        nl = buf.indexOf("\n");
      }
      const { value, done } = await reader.read();
      if (done) throw stopping ? timeoutError() : new Error("stream closed before response");
      buf += dec.decode(value, { stream: true });
    }
  };
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "neo-engine", version: "1.0.0" } },
    });
    await Promise.race([waitFor(1), deadline.promise]);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
    rebuilding = name === "index_repository";
    const res = await Promise.race([waitFor(2), deadline.promise]);
    if (res.error) throw new Error(res.error?.message ?? "mcp error");
    if (res.result?.isError) throw new Error(res.result?.content?.[0]?.text ?? "tool error");
    return res.result?.content?.[0]?.text ?? "";
  } finally {
    if (timer) clearTimeout(timer);
    if (drain) clearTimeout(drain);
    void reader.cancel().catch(() => {});
    try { void Promise.resolve(proc.stdin.end()).catch(() => {}); } catch { /* pipe closed */ }
    if (!forced) {
      stop();
      // Do not delay a completed request while a one-shot server exits.
      const cleanup = schedule(killGraceMs, force);
      if (cleanup) {
        const clear = () => clearTimeout(cleanup);
        void proc.exited.then(clear, clear);
      }
    }
  }
}

/** Stdio MCP client for the configured codebase-memory binary. */
export function stdioCodebaseMemoryClient(
  bin: string,
  opts: { listTimeoutMs?: number; indexTimeoutMs?: number; killGraceMs?: number } = {},
  schedule = startLimitTimer,
): CodebaseMemoryClient {
  const listTimeoutMs = opts.listTimeoutMs ?? CM_LIST_TIMEOUT_MS_DEFAULT;
  const indexTimeoutMs = opts.indexTimeoutMs ?? CM_INDEX_TIMEOUT_MS_DEFAULT;
  const killGraceMs = limitMs(opts.killGraceMs) ?? DEFAULT_RUN_COMMAND_CFG.killGraceMs;
  return {
    async listProjects() {
      const text = await callTool(bin, "list_projects", {}, listTimeoutMs, killGraceMs, schedule);
      const parsed = JSON.parse(text) as { projects?: CmProject[] };
      return parsed.projects ?? [];
    },
    async indexRepository(repoPath) {
      await callTool(bin, "index_repository", { repo_path: repoPath }, indexTimeoutMs, killGraceMs, schedule);
    },
  };
}

/** The ledger-backed store of the HEAD each folder was last indexed at — survives a restart, so a
 *  restart does not force a re-index of every project. */
export function ledgerIndexStore(ledger: { getMeta(key: string): { value: unknown } | undefined; setMeta(key: string, value: unknown, at: number): void }): IndexStore {
  const key = (folder: string) => `cbm:${folder}`;
  return {
    get: (folder) => {
      const v = ledger.getMeta(key(folder))?.value;
      return typeof v === "string" ? v : undefined;
    },
    set: (folder, head) => ledger.setMeta(key(folder), head, Date.now()),
  };
}

/** Process-lifetime indexer for the configured binary, memoised by bin so its in-flight runs are
 *  shared across every dispatch. Returns undefined when no binary is configured → dispatch skips
 *  the step (matching the worker, which also gets no codebase-memory MCP in that case). */
const sharedByBin = new Map<string, CodebaseMemoryIndexer>();
export function sharedCodebaseMemoryIndexer(cfg: NeoConfig, store?: IndexStore): CodebaseMemoryIndexer | undefined {
  const bin = cfg.codebaseMemoryBin;
  if (!bin) return undefined;
  let ix = sharedByBin.get(bin);
  if (!ix) {
    ix = makeIndexer(stdioCodebaseMemoryClient(bin, {
      indexTimeoutMs: cfg.codebaseMemoryIndexTimeoutMs, listTimeoutMs: cfg.codebaseMemoryListTimeoutMs,
      killGraceMs: cfg.runCommand?.killGraceMs,
    }), {
      log: (m) => console.log(`  ${m}`),
      ...(store ? { store } : {}),
    });
    sharedByBin.set(bin, ix);
  }
  return ix;
}

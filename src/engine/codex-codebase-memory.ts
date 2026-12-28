// The one Neo-owned external Codex MCP capability: queries of the engine-prepared project index.
// Never derive authority from ambient/user MCP definitions. Native Codex owns stdio and tool filtering.
import type { Order } from "../types";
import type { RunDeps } from "./session-runner";
import { soloEnabled } from "./solo-worker";
import { effectiveWorkerNetwork, requiresReadOnlyWorker } from "./worker-network";
import { codexOwnWorkPolicy } from "./codex-own-work";

export const CODEBASE_MEMORY_READ_TOOLS = Object.freeze([
  "search_graph", "search_code", "get_architecture", "get_code_snippet", "trace_path", "query_graph", "detect_changes",
]);

const PATHS = new Set(["dispatch", "project", "company", "loop"]);

/** A finite native manifest, or no grant. Index creation/deletion and future upstream tools stay unavailable. */
export function codexCodebaseMemory(order: Pick<Order, "source">, deps: RunDeps) {
  const command = deps.codebaseMemoryBin?.trim();
  if (!command || order.source !== "neo" || !PATHS.has(deps.workerPath ?? "") || deps.mainWorkspace || deps.lane ||
      soloEnabled() || effectiveWorkerNetwork(order, deps) === "restricted" || requiresReadOnlyWorker(deps) ||
      (deps.codexSandboxMode !== undefined && deps.codexSandboxMode !== "workspace-write" && !codexOwnWorkPolicy(order, deps).fullAccess)) return undefined;
  return {
    "codebase-memory": {
      command,
      args: [] as string[],
      enabled_tools: [...CODEBASE_MEMORY_READ_TOOLS],
      tools: Object.fromEntries(CODEBASE_MEMORY_READ_TOOLS.map(name => [name, { approval_mode: "approve" }])),
    },
  };
}

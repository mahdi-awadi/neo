// Deliberately separate from daemon and worker tools. Only "read" can perform network I/O.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { connectionIdentity, schemaHash } from "../../src/engine/connections";
import { openConnectionStore } from "../../src/engine/connection-store";
import { connectionSolo, readConnection } from "../../src/engine/connection-client";

const invalid = { ok: false, reason: "invalid" };
export function input(path?: string) {
  if (!path && process.stdin.isTTY) throw Error("Use protected stdin");
  const fd = path ? openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : 0;
  const bytes = Buffer.alloc((path ? 256 * 1024 : 64 * 1024) + 1);
  try {
    if (path && !fstatSync(fd).isFile()) throw Error("Invalid file");
    let n = 0;
    while (n < bytes.length) {
      const got = readSync(fd, bytes, n, bytes.length - n, null);
      if (!got) return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n)));
      n += got;
    }
    throw Error("Input too large");
  } finally { bytes.fill(0); if (path) closeSync(fd); }
}

// Only enums or a count reach the terminal. The response is untrusted even on a pinned connection.
const state = z.enum(["ok", "pending", "ready", "healthy", "unhealthy", "success", "failure", "failed", "completed", "cancelled"]);
function summary(body: unknown) {
  if (Array.isArray(body)) return { items: body.length };
  const fields = z.object({ status: state.optional(), state: state.optional() }).safeParse(body).data;
  return { state: fields?.state ?? fields?.status ?? "unknown" };
}

async function run(args: string[]) {
  const explicit = args[0] === "--store-dir";
  const dir = explicit ? args[1] : undefined;
  if (explicit && !dir) return invalid;
  const [command, ...params] = args.slice(explicit ? 2 : 0);
  if (command === "hash" && params.length === 1 && params[0]) return { ok: true, schemaHash: schemaHash(input(params[0])) };
  if (!command || !["configure", "rotate", "read", "revoke", "list", "audit"].includes(command)) return invalid;
  const store = openConnectionStore(dir, { readOnly: command === "list" || command === "audit" });
  try {
    if (command === "configure" && params.length === 1 && params[0]) return store.configure(input(params[0]));
    if (command === "list" && !params.length) return { ok: true, connections: store.list() };
    if (command === "audit" && !params.length) return { ok: true, activity: store.activity() };
    const [project, environment, name, action] = params;
    const scope = connectionIdentity.parse({ project, environment, name });
    if (command === "revoke" && params.length === 3) return store.revoke(scope);
    const revision = Number(params.at(-1));
    if (!Number.isSafeInteger(revision) || revision <= 0) return invalid;
    if (command === "rotate" && params.length === 4) return store.rotate(scope, revision, input());
    if (command === "read" && params.length === 5) {
      const entry = store.get(scope);
      const op = entry?.connection.actions.find(a => a.name === action);
      if (!op || entry?.revision !== revision) return { ok: false, reason: "stale" };
      const result = await readConnection(store, { ...scope, revision, action: op.name, schemaHash: op.schemaHash }, { solo: connectionSolo() });
      return result.ok ? { ok: true, ...summary(result.body) } : result;
    }
    return invalid;
  } finally { store.close(); }
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2)).catch(() => invalid);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

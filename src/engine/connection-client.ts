// Operator reads only. No worker-selected URL, arguments, headers, command or redirect.
// Bind one reviewed operation to one settings revision and one vetted numeric destination.
import { lookup } from "node:dns/promises";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { connectionRequest, inspectConnection, schemaHash, type ConnectionRequest } from "./connections";
import type { ConnectionStore, ReadFailure } from "./connection-store";
import { isPublicResearchAddress } from "./main-workspace-fetch";
import { readSoloConfig } from "./solo";

export function connectionSolo(dir = process.cwd()) {
  const path = join(dir, "config.json");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return false;
  if (!file.isFile() || file.size > 1024 * 1024) throw Error("Invalid config.json");
  const cfg = z.object({ solo: z.unknown().optional() }).parse(JSON.parse(readFileSync(path, "utf8")));
  return readSoloConfig(cfg.solo).enabled;
}

export type ConnectionTransport = (url: string, init: BunFetchRequestInit) => Promise<Response>;
interface Options {
  solo: boolean;
  /** Trusted application seams for tests. Neither can be set in stored project settings. */
  resolve?: (host: string) => Promise<string[]>;
  transport?: ConnectionTransport;
}
const request = connectionRequest.extend({ revision: z.number().int().positive() });
const maxBytes = 256 * 1024;
const protocol = "2025-06-18";
const json = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]);
const tool = z.object({
  name: z.string(), inputSchema: z.object({ type: z.literal("object"), required: z.array(z.string()).max(0).optional() }),
  annotations: z.object({ readOnlyHint: z.literal(true), destructiveHint: z.literal(false).optional() }),
});
const textResult = z.strictObject({
  content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.string() })]), isError: z.literal(false).optional(),
});
class Blocked extends Error {
  constructor(public reason: ReadFailure) { super(reason); }
}
function requireRead(condition: unknown, reason: ReadFailure = "invalid"): asserts condition {
  if (!condition) throw new Blocked(reason);
}
async function bounded(response: Response) {
  requireRead(!response.redirected && response.status === 200);
  requireRead(!response.headers.has("content-encoding") || response.headers.get("content-encoding") === "identity");
  requireRead(/^application\/(?:[\w.-]+\+)?json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get("content-type") ?? ""));
  requireRead(Number(response.headers.get("content-length")) <= maxBytes);
  const reader = response.body?.getReader();
  requireRead(reader);
  const bytes: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireRead(size <= maxBytes);
      bytes.push(value);
    }
  } finally { reader.releaseLock(); }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes, size));
  return json.parse(JSON.parse(text));
}

/** Returns untrusted JSON exclusively to the calling host adapter. Never render it as instructions,
 * send it to a worker, or log raw results. The CLI projects only a bounded state and item count. */
export async function readConnection(store: ConnectionStore, input: ConnectionRequest & { revision: number }, options: Options) {
  const parsed = request.safeParse(input).data;
  if (!parsed) return { ok: false as const, reason: "invalid" };
  const { revision, ...r } = parsed;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    requireRead(options.solo === false, "denied");
    const entry = store.get(r);
    requireRead(entry && entry.revision === revision, "stale");
    const c = entry.connection;
    requireRead(inspectConnection(c, r).ok, "denied");
    const a = c.actions.find(action => action.name === r.action)!;
    const mcp = a.method === "MCP" && a.access === "read";
    requireRead(mcp || a.method === "GET", "denied");
    const host = new URL(c.endpoint).hostname;
    requireRead(c.endpoint === "https://" + host && !/\.(?:internal|localhost|local|lan|home|onion|arpa)$/.test(host), "unsafe");
    // Ambient proxies and debug logs could expose the operation or its Authorization header.
    if (!options.transport) requireRead(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && !Object.keys(process.env).some(k =>
      /^(?:https?_proxy|all_proxy|bun_verbose_fetch|sslkeylogfile)$/i.test(k) && !!process.env[k]), "unsafe");
    requireRead(store.ready(entry), "credential");
    const resolve = options.resolve ?? (async host => (await lookup(host, { all: true })).map(x => x.address));
    const addresses = await Promise.race([resolve(host), new Promise<never>((_, reject) =>
      abort.signal.addEventListener("abort", () => reject(new Blocked("unavailable")), { once: true }))]);
    requireRead(addresses.length && addresses.length <= 32 && addresses.every(isPublicResearchAddress), "unsafe");
    const address = addresses[0]!;
    const url = "https://" + (address.includes(":") ? "[" + address + "]" : address) + (mcp ? "/mcp" : a.path);
    let session: string | null = null;
    async function send(rpc?: { id?: number; method: string; params?: unknown }) {
      requireRead(!abort.signal.aborted && !options.solo, "denied");
      const grant = store.reserve({ connection: c, revision }, r.action);
      if (!grant.ok) throw new Blocked(grant.reason === "readonly" ? "denied" : grant.reason === "backoff" ? "rate" : grant.reason);
      const headers: Record<string, string> = {
        Host: host, Accept: "application/json", "Accept-Encoding": "identity",
        "User-Agent": "Neo/1.0",
      };
      grant.authorize(headers);
      if (rpc) {
        headers.Accept = "application/json, text/event-stream";
        headers["Content-Type"] = "application/json";
        if (rpc.method !== "initialize") headers["MCP-Protocol-Version"] = protocol;
        if (session) headers["Mcp-Session-Id"] = session;
      }
      const transport: ConnectionTransport = options.transport ?? fetch;
      const response = await transport(url, {
        headers, method: rpc ? "POST" : "GET", redirect: "manual", credentials: "omit", signal: abort.signal,
        keepalive: false, decompress: false, verbose: false, tls: { serverName: host, rejectUnauthorized: true },
        ...(rpc ? { body: JSON.stringify({ jsonrpc: "2.0", ...rpc }) } : {}),
      });
      try {
        requireRead(response.status !== 429 && response.status < 500, "backoff");
        const returned = response.headers.get("Mcp-Session-Id");
        if (rpc?.method === "initialize") {
          requireRead(!returned || /^[\x21-\x7e]{1,256}$/.test(returned));
          session = returned;
        } else if (rpc && returned) requireRead(session === returned);
        if (rpc && rpc.id === undefined) {
          requireRead(response.status === 202);
          return;
        }
        const body = await bounded(response);
        requireRead(!grant.echoes(body), "unsafe");
        requireRead(!abort.signal.aborted && store.ready({ connection: c, revision }), "stale");
        if (!rpc) return body;
        const reply = z.strictObject({ jsonrpc: z.literal("2.0"), id: z.number(), result: z.unknown() }).parse(body);
        requireRead(reply.id === rpc.id);
        if (rpc.method !== "tools/call") return reply.result;
        const result = textResult.parse(reply.result);
        const decoded = json.parse(JSON.parse(result.content[0].text));
        requireRead(!grant.echoes(decoded), "unsafe");
        return decoded;
      } finally { void response.body?.cancel().catch(() => {}); }
    }
    let body: unknown;
    if (mcp) {
      const server = z.object({ protocolVersion: z.literal(protocol), capabilities: z.object({ tools: z.object({}) }),
        serverInfo: z.object({ name: z.string(), version: z.string() }) }).parse(await send({
        id: 1, method: "initialize", params: { protocolVersion: protocol, capabilities: {}, clientInfo: { name: "neo", version: "1.0.0" } },
      }));
      requireRead(server.serverInfo.name === c.provider && server.serverInfo.version === c.version);
      await send({ method: "notifications/initialized" });
      const list = z.strictObject({ tools: z.array(z.unknown()).max(128) }).parse(await send({ id: 2, method: "tools/list", params: {} }));
      const expected = c.actions.filter(x => x.method === "MCP");
      requireRead(expected.length === list.tools.length);
      const names = new Set<string>();
      for (const descriptor of list.tools) {
        const { name } = tool.parse(descriptor);
        requireRead(!names.has(name) && expected.some(x => x.path === name && x.schemaHash === schemaHash(descriptor)));
        names.add(name);
      }
      body = await send({ id: 3, method: "tools/call", params: { name: a.path, arguments: {} } });
    } else body = await send();
    store.record(r, revision, "completed");
    return { ok: true as const, body };
  } catch (error) {
    const reason = abort.signal.aborted ? "backoff" : error instanceof Blocked ? error.reason : "unavailable";
    try { store.record(r, revision, reason); } catch { /* storage failure cannot authorize another request */ }
    return { ok: false as const, reason };
  } finally { clearTimeout(timer); abort.abort(); }
}

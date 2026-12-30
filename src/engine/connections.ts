// Shared contracts and the offline rehearsal. A live read also needs a current
// connection-store grant and the independent transport checks in connection-client.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./deploy-manifest";
import { findSecret } from "./secret-patterns";

export const schemaHash = (schema: unknown) => createHash("sha256").update(canonicalJson(schema)).digest("hex");
const id = z.string().max(128).regex(/^[A-Za-z0-9][\w.-]*$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_./:-]*$/);
const identity = z.object({ project: id, environment: z.enum(["dev", "staging", "production"]), name: id });
export type Identity = z.infer<typeof identity>;
const key = (c: Identity) => canonicalJson([c.project, c.environment, c.name]);
const request = identity.extend({ action: id, schemaHash: hash }).strict();
export type ConnectionRequest = z.infer<typeof request>;

const action = z.strictObject({
  name: id, scope, schemaHash: hash, costMicros: z.number().int().nonnegative(),
  method: z.enum(["GET", "POST", "MCP"]), path: z.string().max(512),
  // An MCP tool is treated as a write unless the operator pins it as read-only.
  access: z.enum(["read", "write"]).optional(),
}).refine(a => a.method === "MCP" ? id.safeParse(a.path).success
  : a.access === undefined && /^(?:\/[A-Za-z0-9_-][\w.:-]*)+\/?$/.test(a.path));
export type ConnectionAction = z.infer<typeof action>;

const localBinary = /^stdio:sha256:[a-f0-9]{64}$/;
// Static syntax check only. This does not establish that DNS resolves to a public address.
const origin = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const settings = identity.extend({
  provider: id, account: id, endpoint: z.string().max(261),
  credentialRef: z.string().max(128).regex(/^[A-Z][A-Z0-9_]*$/).refine(name => !findSecret(name)),
  version: z.string().max(64).regex(/^v?\d+(?:[.-]\d+)*(?:[a-z]\d+)?$/),
  scopes: z.array(scope).min(1).max(128), actions: z.array(action).min(1).max(128),
  maxCallsPerMinute: z.number().int().positive().max(60_000), maxCostMicros: z.number().int().nonnegative(),
}).strict().refine(c => (localBinary.test(c.endpoint) ? c.actions.every(a => a.method === "MCP")
  : origin.test(c.endpoint) && !/\.(localhost|local|internal)$/.test(c.endpoint))
  && new Set(c.actions.map(a => a.name)).size === c.actions.length
  && c.actions.every(a => c.scopes.includes(a.scope) && a.costMicros <= c.maxCostMicros));
export type Connection = z.infer<typeof settings>;
export { settings as connectionSettings, identity as connectionIdentity, request as connectionRequest };
type Denied = { ok: false; reason: string };
const refuse = (reason: string): Denied => ({ ok: false, reason });
const allowed = { ok: true } as const;

/** Static check only. A match is not a grant to run a tool or perform a write. */
export function inspectConnection(connection: unknown, input: unknown, solo = false) {
  if (solo) return refuse("solo");
  const c = settings.safeParse(connection).data, r = request.safeParse(input).data;
  if (!c || !r) return refuse("invalid");
  if (key(c) !== key(r)) return refuse("scope");
  const a = c.actions.find(x => x.name === r.action);
  if (!a) return refuse("action");
  if (a.schemaHash !== r.schemaHash) return refuse("schema");
  return allowed;
}

interface RehearsalDeps {
  /** Synthetic credentials only. No environment lookup and no injection into workers. */
  credential(ref: string): { value: string; scopes: string[] } | undefined;
  solo?: boolean;
  now?: () => number;
}
const cursorToken = z.string().max(128).regex(/^[A-Za-z0-9_-]+$/);
const recording = z.strictObject({
  status: z.number().int().min(100).max(599), elapsedMs: z.number().nonnegative(),
  body: z.string(), cursor: cursorToken.optional(),
});
type Adapter = "claude" | "codex";
interface Pending {
  connection: Connection;
  request: ConnectionRequest;
  adapter: Adapter;
  fingerprint: string;
  effect?: string;
  approved: boolean;
}
const response = z.strictObject({
  state: z.enum(["ok", "failed", "pending"]),
  nextCursor: cursorToken.optional(),
});
function parse(body: string) {
  if (typeof body !== "string" || Buffer.byteLength(body) > 32_768) return;
  try { return response.safeParse(JSON.parse(body)).data; } catch { return; }
}

/** One in-memory rehearsal. The host owns configure/revoke/approve. Recorded pages are untrusted.
 * All limits, replay memory and quarantine apply for this rehearsal only. No retries or live I/O. */
export function createConnectionRehearsal(deps: RehearsalDeps) {
  const now = deps.now ?? Date.now;
  const configs = new Map<string, Connection>();
  const pending = new Map<number, Pending>(), seen = new Set<string>(), uncertain = new Set<number>();
  const budgets = new Map<string, { calls: number[]; cost: number; retryAt: number }>();
  const trail: { at: number; connection: string; verdict: string; ticket?: number; adapter?: Adapter }[] = [];
  let next = 1;
  function log(scope: string, verdict: string, ticket?: number, adapter?: Adapter) {
    trail.push({ at: now(), connection: schemaHash(scope), verdict, ticket, adapter });
  }
  function deny(scope: string, reason: string, ticket?: number, adapter?: Adapter) {
    log(scope, reason, ticket, adapter);
    return refuse(reason);
  }
  function authorize(c: Connection, a: ConnectionAction) {
    try {
      const token = deps.credential(c.credentialRef);
      if (token?.value && token.scopes.includes(a.scope)) return schemaHash(token.value);
    } catch { /* Fail closed without exporting resolver messages. */ }
  }
  function enqueue(bound: string, input: unknown, adapter: Adapter, effectId?: string) {
    const r = request.safeParse(input).data;
    if (!r || (adapter !== "claude" && adapter !== "codex")) return deny("", "invalid");
    const k = key(r);
    if (k !== bound) return deny(bound, "scope", undefined, adapter);
    const c = configs.get(k);
    if (!c) return deny(k, "disabled", undefined, adapter);
    const check = inspectConnection(c, r, deps.solo);
    if (!check.ok) return deny(k, check.reason, undefined, adapter);
    const a = c.actions.find(a => a.name === r.action)!;
    const review = a.method === "POST" || (a.method === "MCP" && a.access !== "read");
    if (review && !id.safeParse(effectId).success) return deny(k, "effect", undefined, adapter);
    const effect = review ? schemaHash([k, r.action, effectId]) : undefined;
    if (effect && seen.has(effect)) return deny(k, "duplicate", undefined, adapter);
    const fingerprint = authorize(c, a);
    if (!fingerprint) return deny(k, "credential", undefined, adapter);
    const ticket = next++;
    pending.set(ticket, { connection: c, request: r, adapter, fingerprint, effect, approved: !review });
    log(k, "queued", ticket, adapter);
    return { ok: true as const, ticket, review };
  }
  function run(ticket: number, pages: unknown) {
    const job = pending.get(ticket);
    if (!job) return deny("", "unknown", ticket);
    pending.delete(ticket);
    const k = key(job.request), c = configs.get(k);
    const fail = (reason: string) => deny(k, reason, ticket, job.adapter);
    // Each successful configure creates a new object, including re-enabling the same settings.
    if (c !== job.connection) return fail("revoked");
    const check = inspectConnection(c, job.request, deps.solo);
    if (!check.ok) return fail(check.reason);
    if (!job.approved) return fail("review");
    if (job.effect && seen.has(job.effect)) return fail("duplicate");
    const a = c.actions.find(a => a.name === job.request.action)!;
    if (authorize(c, a) !== job.fingerprint) return fail("rotated");
    if (!Array.isArray(pages) || !pages.length || pages.length > (a.method === "GET" ? 8 : 1)) return fail("pages");
    const budget = budgets.get(k) ?? { calls: [] as number[], cost: 0, retryAt: 0 };
    budgets.set(k, budget);
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) return fail("clock");
    if (budget.retryAt > at) return fail("backoff");
    budget.calls = budget.calls.filter(t => t > at - 60_000);
    const cursors = new Set<string>(), states: string[] = [];
    let cursor: string | undefined;
    for (const raw of pages) {
      const page = recording.safeParse(raw).data;
      if (!page) return fail("invalid");
      if (page.cursor !== cursor || (states.length && !cursor)) return fail("cursor");
      if (budget.calls.length >= c.maxCallsPerMinute) return fail("rate");
      if (a.costMicros > c.maxCostMicros - budget.cost) return fail("cost");
      budget.calls.push(at);
      budget.cost += a.costMicros;
      if (job.effect) seen.add(job.effect);
      // Treat any inconclusive write as unresolved. Only safe, bounded fields can leave here.
      const result = page.status === 200 && page.elapsedMs <= 10_000 ? parse(page.body) : undefined;
      if (!result || (result.nextCursor && a.method !== "GET")) {
        if (job.effect) {
          uncertain.add(ticket);
          return fail("quarantined");
        }
        if (page.status === 429 || page.status >= 500 || page.elapsedMs > 10_000) {
          budget.retryAt = at + 60_000;
          return fail("backoff");
        }
        return fail("response");
      }
      states.push(result.state);
      cursor = result.nextCursor;
      if (cursor && cursors.has(cursor)) return fail("cursor");
      if (cursor) cursors.add(cursor);
    }
    if (cursor) return fail("incomplete");
    log(k, "completed", ticket, job.adapter);
    return { ok: true as const, pages: states.length, states };
  }
  return {
    configure(raw: unknown) {
      const c = settings.safeParse(raw).data;
      if (!c) return deny("", "invalid");
      const k = key(c);
      if ([...configs].some(([other, x]) => other !== k && x.credentialRef === c.credentialRef)) return deny(k, "scope");
      configs.set(k, c);
      log(k, "configured");
      return allowed;
    },
    revoke(scope: Identity) {
      const k = key(scope);
      configs.delete(k);
      log(k, "revoked");
    },
    // The host selects one scope before exposing this handle. A worker cannot select a
    // different registered project by supplying a valid request for that other project.
    worker(scope: Identity, adapter: Adapter) {
      const bound = key(scope);
      return { enqueue: (input: unknown, effectId?: string) => enqueue(bound, input, adapter, effectId) };
    },
    run,
    approve(ticket: number) {
      const job = pending.get(ticket);
      if (!job || !job.effect || job.connection !== configs.get(key(job.request))) return deny("", "unknown", ticket);
      job.approved = true;
      log(key(job.request), "approved", ticket, job.adapter);
      return allowed;
    },
    activity: () => structuredClone(trail),
    quarantined: () => [...uncertain],
  };
}

/** GitHub and Meta X-Hub-Signature-256. Verify original UTF-8 bytes before parsing the payload. */
export function verifySignedBody(body: string, signature: string, secret: string) {
  if (!secret || typeof body !== "string" || Buffer.byteLength(body) > 32_768
    || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(Buffer.from(signature.slice(7), "hex"), expected);
}

const completion = z.object({
  action: z.literal("completed"),
  repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  workflow_run: z.object({
    id: z.number().int().positive(), run_attempt: z.number().int().positive(),
    updated_at: z.iso.datetime(), conclusion: z.enum(["success", "failure", "cancelled"]),
  }),
});

/** Intake exercise only. The timestamp, repository and attempt all come from the signed body.
 * Unsigned delivery headers cannot authorize a replay. No title, log or URL is forwarded. */
export function createWorkflowRehearsal(d: { repo: string; secret: string; now: () => number }) {
  const seen = new Set<string>();
  return {
    receive(body: string, signature: string) {
      if (!verifySignedBody(body, signature, d.secret)) return refuse("signature");
      let payload;
      try { payload = completion.safeParse(JSON.parse(body)).data; } catch { return refuse("invalid"); }
      if (!payload || payload.repository.full_name !== d.repo) return refuse("invalid");
      const run = payload.workflow_run, age = d.now() - Date.parse(run.updated_at);
      if (!Number.isFinite(age) || Math.abs(age) > 300_000) return refuse("stale");
      const delivery = canonicalJson([run.id, run.run_attempt]);
      if (seen.has(delivery)) return refuse("duplicate");
      if (seen.size >= 500) return refuse("capacity");
      seen.add(delivery);
      return { ok: true as const, runId: run.id, attempt: run.run_attempt, conclusion: run.conclusion };
    },
  };
}

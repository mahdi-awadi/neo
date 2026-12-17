// ADR 0134. A device gets a short-lived grant for one project and narrow, single-use
// challenges. No persistent token, SDK, general console session or deploy endpoint.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Challenge, MobileDecision, MobileProject, MobileView, Paired } from "../../contracts/ui";
import type { Ledger, DecisionRow } from "./ledger";
import type { SessionStore } from "./web-session";
import type { AdminStore } from "./admin";
import type { CardActions } from "./card-actions";
import { WEB_CHAT } from "./chats";
import { hasOwnCardEditor, textAnswerRefusal } from "./decision-settle";
import { findSecret } from "./secret-patterns";
import { isLoopDecision } from "./ask-operator-tool";
import { parseEngineMarker } from "./engine-decisions";

type Source = MobileProject & { folder: string; decisions: Array<{ id: string }>; verification?: { id: number } };
interface Dependencies {
  ledger: Ledger;
  sessions: SessionStore;
  cards: CardActions;
  admin: Pick<AdminStore, "isAdmin">;
  projects(): Source[] | Promise<Source[]>;
  now(): number;
  readOnly?(): boolean;
}
interface Grant { binding: string; owner: number; project: string; expiresAt: number }
interface Pending { id: string; stamp: string; option: number; hash: string; expiresAt: number }
interface Device extends Grant { pending?: Pending }

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/).refine(v => !findSecret(v));
const count = z.number().int().nonnegative();
const shape = z.object({
  name, health: z.enum(["ok", "attention", "down", "unknown"]),
  revision: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
  queued: count, passed: count, failed: count, clients: z.array(name).max(100),
});
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const pair = z.strictObject({ code: z.string().regex(/^[\w-]{24}$/) });
const choice = z.strictObject({ id, option: z.number().int().min(0), stamp: z.string().regex(/^[a-f0-9]{64}$/) });
const answer = z.strictObject({ challenge: z.string().regex(/^[\w-]{43}$/) });
const empty = z.strictObject({});
const key = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = (bytes = 32) => randomBytes(bytes).toString("base64url");
const reply = (status: number, body: object = { ok: status === 200 }) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });

async function body(req: Request): Promise<unknown> {
  if (req.method !== "POST" || !req.body) throw 400;
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") ?? "")) throw 415;
  if (Number(req.headers.get("content-length")) > 4096) throw 413;
  const reader = req.body.getReader();
  const bytes = new Uint8Array(4096);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > bytes.length) { void reader.cancel().catch(() => {}); throw 413; }
    bytes.set(value, offset);
    offset += value.byteLength;
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset))); }
  catch { throw 400; }
}

export function createCompanion(d: Dependencies) {
  let generation = 0;
  const codes = new Map<string, Grant & { sessionEnd: number }>();
  const devices = new Map<string, Device>();
  const valid = (g?: Grant): g is Grant => !!g && g.expiresAt > d.now() && d.admin.isAdmin(g.owner);
  const audit = (event: "paired" | "revoked" | "answered" | "disconnected") =>
    d.ledger.recordEvent("companion", { at: d.now(), data: { event } });
  function prune() {
    for (const [k, g] of codes) if (!valid(g)) codes.delete(k);
    for (const [k, g] of devices) if (!valid(g)) devices.delete(k);
  }
  async function project(target: string) {
    const rows = (await d.projects()).filter(p => p.name === target);
    if (rows.length !== 1) return;
    const source = rows[0]!;
    const summary = shape.safeParse(source).data;
    if (!summary || !source.folder?.startsWith("/") || !Array.isArray(source.decisions)) return;
    return { summary, binding: key(source.folder), visible: new Set(source.decisions.map(x => x.id)), proof: source.verification?.id };
  }
  // Never forward engine, plan, loop, customer, resume or parked-work questions.
  function eligible(row: DecisionRow, p: MobileProject, proof?: number): MobileDecision | undefined {
    if (row.status !== "open" || row.kind !== "decision" || row.tainted || row.project !== p.name ||
        row.folder !== undefined || row.sessionId || row.spec || isLoopDecision(row) || !row.orderId || parseEngineMarker(row.orderId) ||
        !row.options || row.options.length < 2 || row.options.length > 10 ||
        !id.safeParse(row.id).success || hasOwnCardEditor(row.question) || textAnswerRefusal(row, d.ledger) ||
        d.ledger.todosWaitingOn(row.id).length) return;
    const order = d.ledger.orderById(row.orderId);
    if (!order || order.source !== "neo") return;
    if (new Set(row.options.map(s => s.trim().normalize("NFC"))).size !== row.options.length) return;
    const strings = [row.question, ...row.options];
    if (strings.some(t => typeof t !== "string" || !t.trim() || t.length > 512 || findSecret(t) || /[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/.test(t))) return;
    const stamp = key(JSON.stringify([p, proof, row.id, row.orderId, row.createdAt, ...strings]));
    return { id: row.id, question: row.question, options: row.options, stamp };
  }
  async function admin(req: Request, owner: number, session: string): Promise<Response> {
    const url = new URL(req.url);
    const generationAtStart = generation;
    const authorized = () => generation === generationAtStart && d.admin.isAdmin(owner) && d.sessions.verify(session, Math.floor(d.now()/1000)) === owner &&
      d.sessions.csrfOk(session, req.headers.get("x-neo-csrf"));
    if (url.search || !authorized()) return reply(403);
    const data = await body(req);
    if (url.pathname === "/api/companion/revoke" && empty.safeParse(data).success && authorized()) {
      generation++;
      codes.clear();
      devices.clear();
      audit("revoked");
      return reply(200);
    }
    if (url.pathname !== "/api/companion/code") return reply(404);
    const input = z.strictObject({ project: name }).safeParse(data).data;
    const target = input && await project(input.project);
    if (!input || !target) return reply(404);
    if (!authorized()) return reply(403);
    prune();
    if (codes.size + devices.size >= 32) return reply(429);
    // The verified session payload is uid.exp.hmac, in seconds. Never keep the cookie.
    const expiresAt = Math.min(d.now() + 900_000, Number(session.split(".")[1]) * 1000);
    if (!Number.isSafeInteger(expiresAt)) return reply(403);
    const code = secret(18);
    const deadline = Math.min(expiresAt, d.now() + 90_000);
    codes.set(key(code), { owner, binding: target.binding, project: input.project, expiresAt: deadline, sessionEnd: expiresAt });
    return reply(200, { code, expiresAt: deadline });
  }

  async function device(req: Request): Promise<Response> {
    const { pathname, search } = new URL(req.url);
    if (search || req.headers.has("cookie") || req.headers.has("origin") || req.headers.has("sec-fetch-site")) return reply(403);
    prune();
    if (pathname === "/companion/pair") {
      const data = pair.safeParse(await body(req)).data;
      if (!data) return reply(400);
      const digest = key(data.code);
      const grant = codes.get(digest);
      codes.delete(digest);
      if (!grant || !valid(grant)) return reply(401);
      const snapshot = generation;
      const target = await project(grant.project);
      if (generation !== snapshot || !valid(grant) || target?.binding !== grant.binding) return reply(401);
      const token = secret();
      const expiresAt = grant.sessionEnd;
      audit("paired");
      devices.set(key(token), { binding: grant.binding, project: grant.project, owner: grant.owner, expiresAt });
      return reply(200, { token, expiresAt } satisfies Paired);
    }
    const match = /^Bearer ([\w-]{43})$/.exec(req.headers.get("authorization") ?? "");
    if (!match) return reply(401);
    const hash = key(match[1]!);
    const grant = devices.get(hash);
    if (!valid(grant)) return reply(401);
    const current = () => valid(grant) && devices.get(hash) === grant;
    const view = pathname === "/companion/view" && req.method === "GET";
    if (!view && !["/companion/disconnect", "/companion/challenge", "/companion/answer"].includes(pathname)) return reply(404);
    const data = view ? undefined : await body(req);
    if (!current()) return reply(401);
    if (pathname === "/companion/disconnect") {
      if (!empty.safeParse(data).success) return reply(400);
      devices.delete(hash);
      audit("disconnected");
      return reply(200);
    }

    // Consume before awaiting the view. A concurrent request cannot reuse this challenge.
    const submitted = pathname === "/companion/answer";
    const saved = grant.pending;
    if (submitted) {
      const parsed = answer.safeParse(data).data;
      if (!parsed || !saved || key(parsed.challenge) !== saved.hash) return reply(409);
      delete grant.pending;
    }
    const record = await project(grant.project);
    if (!current()) return reply(401);
    if (!record || record.binding !== grant.binding) return reply(409);
    const { summary: p, visible, proof } = record;
    const readOnly = d.readOnly?.() ?? false;
    if (!view && readOnly) return reply(403);
    if (view) {
      const decisions = readOnly ? [] : d.ledger.openDecisionsFor(p.name, "", 100).flatMap(row => visible.has(row.id) ? eligible(row, p, proof) ?? [] : []).slice(0, 20);
      return reply(200, { v: 1, project: p, decisions, expiresAt: grant.expiresAt } satisfies MobileView);
    }
    const selected = submitted ? saved : choice.safeParse(data).data;
    if (!selected) return reply(400);
    const row = d.ledger.decisionById(selected.id);
    const dec = row && visible.has(row.id) && eligible(row, p, proof);
    if (!dec || selected.stamp !== dec.stamp || selected.option >= dec.options.length) return reply(409);
    if (!submitted) {
      const challenge = secret();
      const expiresAt = Math.min(grant.expiresAt, d.now() + 60_000);
      grant.pending = { ...selected, hash: key(challenge), expiresAt };
      return reply(200, { challenge, expiresAt, project: p.name, revision: p.revision, question: dec.question,
        answer: dec.options[selected.option]!, failed: p.failed } satisfies Challenge);
    }
    if (!saved || saved.expiresAt <= d.now()) return reply(409);
    const result = await d.cards.apply({ kind: "decision", id: dec.id, answer: { option: selected.option } },
      { surface: "web", operatorId: grant.owner, chatId: WEB_CHAT });
    if (!result.ok) return reply(409);
    audit("answered");
    return reply(200);
  }

  const failed = (err: unknown) => reply(typeof err === "number" && [400,413,415].includes(err) ? err : 503);
  return { admin: (...args: Parameters<typeof admin>) => admin(...args).catch(failed),
    device: (req: Request) => device(req).catch(failed) };
}

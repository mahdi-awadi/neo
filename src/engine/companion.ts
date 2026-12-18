// ADR 0134. A device gets a short-lived grant for one project and narrow, single-use
// challenges. No persistent token, SDK, general console session or deploy endpoint.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Challenge, MobileDecision, MobileEvidence, MobileProject, MobileView, Paired } from "../../contracts/ui";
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
interface Device extends Grant { pending?: Pending; review?: symbol }

const sha = /^[a-f0-9]{40}$/;
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/).refine(v => !findSecret(v));
const count = z.number().int().nonnegative();
const shape = z.object({
  name, health: z.enum(["ok", "attention", "down", "unknown"]),
  revision: z.string().regex(sha).optional(),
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

// The operator may publish counts from a separate bounded Git read. Never run
// commands on the basis of a phone request, or forward paths, logs or excerpts.
const diffRecord = z.strictObject({
  verification: count, head: z.string().regex(sha), base: z.string().regex(sha),
  files: count, added: count, removed: count, binary: count,
}).refine(v => v.binary <= v.files);
const checkName = (s: string) => /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _()-]{0,119}$/u.test(s) && !findSecret(s);

function evidenceFor(ledger: Ledger, source: Source, p: MobileProject) {
  const id = source.verification?.id;
  const evidence: MobileEvidence = { target: "dev", result: "unavailable", failedChecks: [] };
  if (id === undefined) return { evidence, orderId: undefined };
  const v = ledger.verificationById(id);
  if (!p.revision || !v || v.project !== p.name || v.headSha !== p.revision || v.folder !== source.folder ||
      !["pass", "fail", "blocked", "unavailable"].includes(v.result)) return;
  const order = ledger.orderById(v.orderId), facts = ledger.orderFacts(v.orderId);
  if (!order || order.source !== "neo" || order.folder !== source.folder ||
      facts.headSha !== p.revision || facts.verificationId !== v.id) return;
  const checks = v.evidence.filter(e => !e.private && ["check", "contract", "migration", "acceptance"].includes(e.kind));
  const failed = checks.filter(e => e.ok !== true);
  if (failed.length !== p.failed || checks.length - failed.length !== p.passed) return;
  evidence.verification = v.id;
  evidence.checkedAt = v.endedAt;
  evidence.result = v.result;
  evidence.failedChecks = failed.slice(0, 40).map(e => e.name).filter(checkName).slice(0, 8);
  const latest = ledger.listEvents({ kind: "companion_diff", orderId: v.orderId, limit: 1 })[0];
  const data = diffRecord.safeParse(latest?.data).data;
  if (data && data.verification === v.id && data.head === p.revision && data.base === v.baseSha &&
      (!facts.baseSha || facts.baseSha === data.base)) {
    const { base, files, added, removed, binary } = data;
    evidence.diff = { base, files, added, removed, binary };
  }
  return { evidence, orderId: v.orderId };
}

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
  const codes = new Map<string, Grant & { sessionEnd: number; pairing?: boolean }>();
  const devices = new Map<string, Device>();
  const valid = (g?: Grant): g is Grant => !!g && g.expiresAt > d.now() && d.admin.isAdmin(g.owner);
  const audit = (event: "paired" | "revoked" | "answered" | "disconnected", decision?: string) =>
    d.ledger.recordEvent("companion", { at: d.now(), data: { event,
      ...(decision ? { scope: "answer", decisionHash: key(decision) } : {}) } });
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
    const proof = evidenceFor(d.ledger, source, summary);
    if (!proof) return;
    return { summary, binding: key(source.folder), visible: new Set(source.decisions.map(x => x.id)), proof };
  }
  // Never forward engine, plan, loop, customer, resume or parked-work questions.
  function eligible(row: DecisionRow, p: MobileProject, proof: NonNullable<ReturnType<typeof evidenceFor>>, binding: string): MobileDecision | undefined {
    if (row.status !== "open" || row.kind !== "decision" || row.tainted || row.project !== p.name ||
        row.folder !== undefined || row.sessionId || row.spec || isLoopDecision(row) || !row.orderId || parseEngineMarker(row.orderId) ||
        !row.options || row.options.length < 2 || row.options.length > 10 ||
        !id.safeParse(row.id).success || hasOwnCardEditor(row.question) || textAnswerRefusal(row, d.ledger) ||
        d.ledger.todosWaitingOn(row.id).length) return;
    const order = d.ledger.orderById(row.orderId);
    if (!p.revision || !order || order.source !== "neo" || key(order.folder) !== binding ||
        (proof.orderId && proof.orderId !== order.id)) return;
    const facts = d.ledger.orderFacts(order.id);
    if (facts.headSha !== p.revision || facts.verificationId !== proof.evidence.verification) return;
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
      if (!grant || grant.pairing || !valid(grant)) return reply(401);
      // Reserve the slot while checking the project. A concurrent caller
      // cannot redeem this code or allocate its slot to another device.
      grant.pairing = true;
      try {
        const target = await project(grant.project);
        if (codes.get(digest) !== grant || !valid(grant) || target?.binding !== grant.binding) return reply(401);
        const token = secret();
        const expiresAt = grant.sessionEnd;
        audit("paired");
        devices.set(key(token), { binding: grant.binding, project: grant.project, owner: grant.owner, expiresAt });
        return reply(200, { token, expiresAt } satisfies Paired);
      } finally {
        if (codes.get(digest) === grant) codes.delete(digest);
      }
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
    const selected = submitted ? saved : view ? undefined : choice.safeParse(data).data;
    if (!view && !selected) return reply(400);
    // A replacement choice supersedes any pending review on this device,
    // including an earlier request still waiting for its evidence.
    if (!view && !submitted) {
      grant.review = Symbol();
      delete grant.pending;
    }
    const review = grant.review;
    const record = await project(grant.project);
    if (!current()) return reply(401);
    if (!view && review !== grant.review) return reply(409);
    if (!record || record.binding !== grant.binding) return reply(409);
    const { summary: p, visible, proof } = record;
    const readOnly = d.readOnly?.() ?? false;
    if (!view && readOnly) return reply(403);
    if (view) {
      const decisions = readOnly ? [] : d.ledger.openDecisionsFor(p.name, "", 100).flatMap(row => visible.has(row.id) ? eligible(row, p, proof, grant.binding) ?? [] : []).slice(0, 20);
      return reply(200, { v: 2, evidence: proof.evidence, project: p, decisions, expiresAt: grant.expiresAt } satisfies MobileView);
    }
    if (!selected) return reply(400);
    const row = d.ledger.decisionById(selected.id);
    const dec = row && visible.has(row.id) && eligible(row, p, proof, grant.binding);
    if (!p.revision || !dec || selected.stamp !== dec.stamp || selected.option >= dec.options.length) return reply(409);
    if (!submitted) {
      const challenge = secret();
      const expiresAt = Math.min(grant.expiresAt, d.now() + 60_000);
      grant.pending = { ...selected, hash: key(challenge), expiresAt };
      return reply(200, { challenge, expiresAt, scope: "answer", id: dec.id, stamp: dec.stamp,
        option: selected.option, evidence: proof.evidence, project: p.name, revision: p.revision, question: dec.question,
        answer: dec.options[selected.option]!, failed: p.failed } satisfies Challenge);
    }
    if (!saved || saved.expiresAt <= d.now()) return reply(409);
    const result = await d.cards.apply({ kind: "decision", id: dec.id, answer: { option: selected.option } },
      { surface: "web", operatorId: grant.owner, chatId: WEB_CHAT });
    if (!result.ok) return reply(409);
    audit("answered", dec.id);
    return reply(200);
  }

  const failed = (err: unknown) => reply(typeof err === "number" && [400,413,415].includes(err) ? err : 503);
  return { admin: (...args: Parameters<typeof admin>) => admin(...args).catch(failed),
    device: (req: Request) => device(req).catch(failed) };
}

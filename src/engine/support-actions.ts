import { z } from "zod";
import type { SupportAccess } from "./support-access";
import { MAX_SUPPORT_GRANT_MINUTES, supportRole } from "./support-access";
import { SupportError } from "./support-errors";
import { decodeSupportMedia, readSupportJson, SUPPORT_INGRESS_BYTES, supportMediaDownload } from "./support-intake";
import { currentSupportScope, questionDigest, scopedSupport, supportEngineeringLink, supportOutcome,
  type SupportOutcome, type SupportProofDeps } from "./support-proof";
import { supportDigest, supportId } from "./support-read";
import { supportTriage } from "./support-triage";
import type { SupportAcceptance, SupportCase, SupportOperator, SupportStore } from "./support-types";

const revision = z.int().positive();
const text = z.string().trim().min(1).max(16_384);
const basic = { revision };
const staged = { ...basic, requestId: supportId, body: text };
const regularBodyLimit = 96 * 1024;
const caseActions = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("assign"), ...basic, customerId: supportId, project: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/) }),
  z.strictObject({ action: z.literal("triage"), ...basic, triage: supportTriage }),
  z.strictObject({ action: z.literal("group"), ...basic, duplicateId: supportId, duplicateRevision: revision }),
  z.strictObject({ action: z.literal("attach"), ...basic, requestId: supportId, media: z.unknown() }),
  z.strictObject({ action: z.literal("link"), ...basic, taskId: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/) }),
  z.strictObject({ action: z.literal("accept"), ...basic, answer: text.optional(), evidenceDigest: supportDigest.optional() }),
  z.strictObject({ action: z.literal("stage"), ...staged }),
  z.strictObject({ action: z.literal("approve"), ...basic, requestId: supportId, version: revision,
    digest: supportDigest, acceptanceDigest: supportDigest }),
  z.strictObject({ action: z.literal("reopen"), ...basic, unlink: z.literal(true).optional() }),
  z.strictObject({ action: z.literal("grant"), ...basic, subject: supportId, role: supportRole,
    ttlMinutes: z.int().min(1).max(MAX_SUPPORT_GRANT_MINUTES) }),
]);
const staffActions = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("propose-triage"), ...basic, triage: supportTriage }),
  z.strictObject({ action: z.literal("propose-draft"), ...staged }),
]);
type AdminAction = z.infer<typeof caseActions>;
type StaffAction = z.infer<typeof staffActions>;

const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
export function supportJson(value: unknown, status = 200) {
  return Response.json(value, { status, headers });
}
const errors = { invalid: 400, "too-large": 413, media: 400, "not-found": 404, stale: 409, scope: 409, busy: 409, held: 409 };
export function supportRefusal(error: unknown) {
  if (error instanceof SupportError) return supportJson({ ok: false, code: error.code }, errors[error.code]);
  return supportJson({ ok: false, code: "unavailable" }, 503);
}
const reject = (status: number) => supportJson({ ok: false }, status);
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (!result.success) throw new SupportError("invalid");
  return result.data;
};

function paging(url: URL, fallback: number, max: number) {
  const entries = [...url.searchParams.keys()];
  if (new Set(entries).size !== entries.length || entries.some(p => p !== "limit" && p !== "cursor")) throw new SupportError("invalid");
  const requested = url.searchParams.get("limit");
  if (requested !== null && (!/^\d{1,3}$/.test(requested) || Number(requested) < 1 || Number(requested) > max)) {
    throw new SupportError("invalid");
  }
  return [requested === null ? fallback : Number(requested), url.searchParams.get("cursor") ?? undefined] as const;
}

interface Deps extends SupportProofDeps {
  store: SupportStore;
  grants?: SupportAccess;
  owner(id: number): boolean;
}

function currentAcceptance(record: SupportCase, outcome: SupportOutcome): SupportAcceptance | null {
  const saved = record.acceptance;
  if (!saved) return null;
  if (saved.kind === "question") {
    return outcome.state === "review-answer" && saved.answer && saved.digest === questionDigest(record, saved.answer) ? saved : null;
  }
  const exact = outcome.state === (saved.kind === "engineering" ? "verified-dev" : "observed-recovery");
  return exact && "digest" in outcome && saved.digest === outcome.digest ? saved : null;
}

function review(record: SupportCase, outcome: SupportOutcome, change: Extract<AdminAction, { action: "accept" }>): SupportAcceptance {
  if (outcome.state === "review-answer" && change.answer && !change.evidenceDigest) {
    return { kind: "question", digest: questionDigest(record, change.answer), answer: change.answer };
  }
  if ((outcome.state === "verified-dev" || outcome.state === "observed-recovery") &&
      !change.answer && change.evidenceDigest === outcome.digest) {
    return { kind: outcome.state === "verified-dev" ? "engineering" : "recovery", digest: outcome.digest };
  }
  throw new SupportError("held");
}

function sameOrigin(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && (site !== "none" || req.method !== "GET")) return false;
  const origin = req.headers.get("origin");
  if (origin === null || origin === new URL(req.url).origin) return true;
  // Bun sees HTTP behind the configured HTTPS edge. Retain the request Host;
  // no forwarded host can enlarge the same-origin boundary.
  const url = new URL(req.url);
  return url.protocol === "http:" && req.headers.get("x-forwarded-proto") === "https" && origin === "https://" + url.host;
}

function supportChange(d: Deps, owner: number, actor: SupportOperator, record: SupportCase, change: AdminAction) {
  const { store } = d;
  const { id, revision } = record;
  if (change.revision !== revision) throw new SupportError("stale");
  if (change.action === "assign") {
    const scope = currentSupportScope(d, change.project);
    if (!scope) throw new SupportError("scope");
    return store.assign(actor, id, revision, { project: scope.project, folder: scope.folder, checkout: scope.stamp, customerId: change.customerId });
  }
  if (!record.scope || !scopedSupport(d, record.scope)) throw new SupportError("scope");
  switch (change.action) {
    case "triage":
      return store.triage(actor, id, revision, change.triage);
    case "group":
      return store.group(actor, id, revision, change.duplicateId, change.duplicateRevision);
    case "attach":
      return store.attach(actor, id, revision, change.requestId, decodeSupportMedia(change.media));
    case "grant": {
      const issued = d.grants?.issue(owner, id, record.scope, change.subject, change.role, change.ttlMinutes, d.now());
      if (!issued) throw new SupportError("held");
      return issued;
    }
    case "link": {
      const link = supportEngineeringLink(d, record, change.taskId);
      if (!link) throw new SupportError("held");
      return store.mutate(actor, id, revision, { action: "link", link });
    }
    case "accept": {
      const outcome = supportOutcome(d, record);
      if (currentAcceptance(record, outcome)) throw new SupportError("held");
      return store.mutate(actor, id, revision, { action: "accept", acceptance: review(record, outcome, change) });
    }
    case "approve":
      if (currentAcceptance(record, supportOutcome(d, record))?.digest !== change.acceptanceDigest) throw new SupportError("held");
      return store.mutate(actor, id, revision, { action: "approve", requestId: change.requestId, digest: change.digest,
        version: change.version, acceptanceDigest: change.acceptanceDigest });
    case "stage":
      return store.mutate(actor, id, revision, { action: "stage", requestId: change.requestId, body: change.body });
    case "reopen":
      return store.mutate(actor, id, revision, { action: "reopen", unlink: change.unlink });
  }
}

export function createSupportRoutes(d: Deps) {
  async function admin(req: Request, owner: number, authorized: () => boolean) {
    if (!sameOrigin(req) || !authorized()) return reject(403);
    const url = new URL(req.url);
    const { pathname: path, search } = url;
    const actor = { role: "operator", id: String(owner) } as const;
    const caseRoute = /^\/api\/support\/cases\/([^/]+)(?:\/(media)(?:\/([^/]+))?)?$/.exec(path);
    try {
      if (req.method === "GET") {
        if (path === "/api/support/cases") return supportJson(d.store.list(...paging(url, 30, 100)));
        if (path === "/api/support/audit" && !search) {
          const totals = d.store.audit();
          return supportJson({ ...totals, grants: d.grants?.summary(d.now()) ?? null });
        }
        if (!caseRoute) return reject(404);
        const id = parse(supportId, caseRoute[1]);
        const record = d.store.get(id);
        if (!record) return reject(404);
        if (caseRoute[2]) {
          if (!caseRoute[3] || search || !record.scope || !scopedSupport(d, record.scope)) return reject(404);
          const bytes = d.store.media(id, record.scope, parse(supportId, caseRoute[3]));
          return bytes ? supportMediaDownload(bytes) : reject(404);
        }
        const options = paging(url, 10, 20);
        const outcome = supportOutcome(d, record);
        const acceptance = currentAcceptance(record, outcome);
        const sources = outcome.state === "scope-changed" ? { items: [], next: null } : d.store.sources(id, ...options);
        for (const source of sources.items) {
          if (source.reply?.approval && source.reply.approval.acceptanceDigest !== acceptance?.digest) delete source.reply.approval;
        }
        return supportJson({ case: { ...record, acceptance }, outcome, sources, staffEnabled: !!d.grants });
      }
      if (req.method !== "POST" || search) return reject(404);
      if (path === "/api/support/adopt") {
        const { inboxId } = parse(z.strictObject({ inboxId: supportId }), await readSupportJson(req, 1024));
        return authorized() ? supportJson(d.store.adopt(actor, inboxId)) : reject(403);
      }
      if (path === "/api/support/grants/revoke") {
        const { id } = parse(z.strictObject({ id: supportId }), await readSupportJson(req, 1024));
        if (!authorized()) return reject(403);
        return d.grants?.revoke(id, owner, d.now()) ? supportJson({ ok: true }) : reject(404);
      }
      if (!caseRoute || caseRoute[3]) return reject(404);
      const id = parse(supportId, caseRoute[1]);
      const upload = caseRoute[2] === "media";
      const change = parse(caseActions, await readSupportJson(req, upload ? SUPPORT_INGRESS_BYTES : regularBodyLimit));
      if ((change.action === "attach") !== upload) return reject(400);
      if (!authorized()) return reject(403);
      const record = d.store.get(id);
      if (!record) return reject(404);
      const result = supportChange(d, owner, actor, record, change);
      return supportJson("revision" in result ? { id: result.id, revision: result.revision } : result);
    } catch (error) {
      return supportRefusal(error);
    }
  }

  async function staff(req: Request) {
    const grants = d.grants;
    if (!grants || (req.method !== "GET" && req.method !== "POST")) return reject(404);
    const url = new URL(req.url);
    const id = supportId.safeParse(/^\/support\/staff\/([^/]+)$/.exec(url.pathname)?.[1]).data;
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token || !id || req.headers.has("cookie")) return reject(401);
    const current = (grant: NonNullable<ReturnType<SupportAccess["find"]>>) => {
      if (grant.caseId !== id || !d.owner(grant.owner)) return;
      const record = d.store.get(id);
      if (record?.scope && grants.matches(grant, id, record.scope) && scopedSupport(d, record.scope)) return record;
    };
    try {
      const initial = grants.find(token, d.now());
      const record = initial && current(initial);
      if (!record) return reject(401);
      if (req.method === "GET") {
        const page = d.store.sources(id, ...paging(url, 20, 50));
        return supportJson({ id, revision: record.revision, role: initial.role, project: record.scope!.project,
          suggestion: record.suggestion, kind: record.triage?.kind ?? null, priority: record.triage?.priority ?? null,
          sources: { next: page.next, items: page.items.map(source => ({
            id: source.id, channel: source.channel, receivedAt: source.receivedAt, mediaCount: source.media.length,
          })) } });
      }
      if (initial.role !== "triager") return reject(403);
      if (url.search) return reject(400);
      const change: StaffAction = parse(staffActions, await readSupportJson(req, regularBodyLimit));
      return grants.whileCurrent(token, d.now, grant => {
        if (grant.role !== "triager" || !current(grant) || grant.expiresAt <= d.now()) return reject(401);
        const actor = { role: "triager", id: grant.subject } as const;
        const { revision, ...mutation } = change;
        const updated = d.store.mutate(actor, id, revision, mutation);
        return supportJson({ id, revision: updated.revision });
      }) ?? reject(401);
    } catch (error) {
      return supportRefusal(error);
    }
  }

  return { admin, staff };
}
